// SQL meter: counts rows read/written per DO event, like Cloudflare bills
// them. Always on (the inbox's daily read cap uses it); with DEV_MODE=1 it also
// logs "[meter] <label> read=<n> written=<n>".
//
// Rows can be counted for someone: `as(who, fn)` runs a synchronous piece of
// work, and every query made inside it is marked with `who` (a sender whose
// request made the inbox read). `flush` then also says how many rows were
// read for each. Only synchronous work can be marked this way: after an
// `await` other requests have run in between, so a handler marks each of its
// synchronous parts again. Whichever event flushes, the marks stay right.

export interface Metered {
  sql: SqlStorage;
  flush: (label: string) => { read: number; written: number; by: Map<string, number> };
  /** Runs `fn` (synchronous) with its queries counted for `who`; null: for nobody (the owner's own work). */
  as: <T>(who: string | null, fn: () => T) => T;
}

export function meteredSql(sql: SqlStorage, env: Env): Metered {
  const log = String(env.DEV_MODE) === '1';
  let cursors: { c: SqlStorageCursor<Record<string, SqlStorageValue>>; who: string | null }[] = [];
  let current: string | null = null;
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
  return {
    sql: wrapped,
    as(who, fn) {
      const before = current;
      current = who;
      try {
        return fn();
      } finally {
        current = before;
      }
    },
    flush(label: string) {
      let r = 0;
      let w = 0;
      const by = new Map<string, number>();
      for (const { c, who } of cursors) {
        r += c.rowsRead;
        w += c.rowsWritten;
        if (who !== null && c.rowsRead) by.set(who, (by.get(who) ?? 0) + c.rowsRead);
      }
      cursors = [];
      if (log && (r || w)) console.log(`[meter] ${label} read=${r} written=${w}`);
      return { read: r, written: w, by };
    },
  };
}
