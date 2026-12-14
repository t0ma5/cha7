// Row meter: counts rows read/written per DO event, like Cloudflare bills
// them. Always on (the inbox's daily read cap uses it); with DEV_MODE=1 it also
// logs "[meter] <label> read=<n> written=<n>".
//
// Counted: every SQL query (the cursor's own rowsRead/rowsWritten) and every
// call of the synchronous KV API, which is kept in a hidden SQLite table and
// billed the same way: get = 1 row read (found or not), put = 1 row written,
// delete = 1 row written, list = 1 row read per entry handed out.
// Setting an alarm is billed as one row written too: the object says so itself
// (`wrote`), since the alarm API is not wrapped here.
//
// Rows can be counted for someone: `as(who, fn)` runs a synchronous piece of
// work, and every query or KV call made inside it is marked with `who` (a
// sender whose request made the inbox read). `flush` then also says how many
// rows were read for each. Only synchronous work can be marked this way: after
// an `await` other requests have run in between, so a handler marks each of its
// synchronous parts again. Whichever event flushes, the marks stay right.

export interface Metered {
  sql: SqlStorage;
  kv: SyncKvStorage;
  /** Rows since the last flush. With `note` the line is logged (DEV_MODE) even when both are 0, the note after it. */
  flush: (label: string, note?: string) => { read: number; written: number; by: Map<string, number> };
  /**
   * DEV_MODE only, and only a log line: the rows counted since the last flush
   * (work done after an event's flush, or in an event that never flushes).
   * They stay counted for the next flush, whose log line leaves them out, so
   * no row is logged twice and none goes missing when the DO is evicted first.
   */
  tail: (label: string) => void;
  /** Runs `fn` (synchronous) with its queries counted for `who`; null: for nobody (the owner's own work). */
  as: <T>(who: string | null, fn: () => T) => T;
  /** Rows written outside SQL and KV (a `setAlarm` is one). */
  wrote: (n?: number) => void;
}

export function meteredSql(sql: SqlStorage, kv: SyncKvStorage, env: Env): Metered {
  const log = String(env.DEV_MODE) === '1';
  let cursors: { c: SqlStorageCursor<Record<string, SqlStorageValue>>; who: string | null }[] = [];
  let current: string | null = null;
  // KV calls since the last flush.
  let kvRead = 0;
  let kvWritten = 0;
  let kvBy = new Map<string, number>();
  // Already logged by `tail` since the last flush.
  let tailRead = 0;
  let tailWritten = 0;
  const kvReadFor = (who: string | null) => {
    kvRead++;
    if (who !== null) kvBy.set(who, (kvBy.get(who) ?? 0) + 1);
  };
  const wrapped = new Proxy(sql, {
    get(target, prop, recv) {
      if (prop === 'exec') {
        return (query: string, ...bindings: unknown[]) => {
          const c = target.exec(query, ...(bindings as SqlStorageValue[]));
          cursors.push({ c, who: current });
          return c;
        };
      }
      const v = Reflect.get(target, prop, recv);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  const wrappedKv: SyncKvStorage = {
    get<T = unknown>(key: string): T | undefined {
      kvReadFor(current);
      return kv.get<T>(key);
    },
    put<T>(key: string, value: T): void {
      kvWritten++;
      kv.put(key, value);
    },
    delete(key: string): boolean {
      kvWritten++;
      return kv.delete(key);
    },
    list<T = unknown>(options?: SyncKvListOptions): Iterable<[string, T]> {
      const who = current;
      const inner = kv.list<T>(options);
      return {
        *[Symbol.iterator]() {
          for (const entry of inner) {
            kvReadFor(who);
            yield entry;
          }
        },
      };
    },
  };
  const pending = () => {
    let r = kvRead;
    let w = kvWritten;
    for (const { c } of cursors) {
      r += c.rowsRead;
      w += c.rowsWritten;
    }
    return { r, w };
  };
  return {
    sql: wrapped,
    kv: wrappedKv,
    as(who, fn) {
      const before = current;
      current = who;
      try {
        return fn();
      } finally {
        current = before;
      }
    },
    wrote(n = 1) {
      kvWritten += n;
    },
    tail(label: string) {
      if (!log) return;
      const { r, w } = pending();
      if (r > tailRead || w > tailWritten) console.log(`[meter] ${label} read=${r - tailRead} written=${w - tailWritten}`);
      tailRead = r;
      tailWritten = w;
    },
    flush(label: string, note?: string) {
      const { r, w } = pending();
      const by = kvBy;
      for (const { c, who } of cursors) if (who !== null && c.rowsRead) by.set(who, (by.get(who) ?? 0) + c.rowsRead);
      cursors = [];
      kvRead = kvWritten = 0;
      kvBy = new Map();
      const lr = Math.max(0, r - tailRead);
      const lw = Math.max(0, w - tailWritten);
      tailRead = tailWritten = 0;
      if (log && (lr || lw || note !== undefined)) console.log(`[meter] ${label} read=${lr} written=${lw}${note ? ` ${note}` : ''}`);
      return { read: r, written: w, by };
    },
  };
}
