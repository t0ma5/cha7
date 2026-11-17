// Dev-only SQL meter: counts rows read/written per DO event, like Cloudflare
// bills them. Enabled with DEV_MODE=1; logs "[meter] <label> read=<n> written=<n>".

export function meteredSql(sql: SqlStorage, env: Env): { sql: SqlStorage; flush: (label: string) => void } {
  if (String(env.DEV_MODE) !== '1') return { sql, flush: () => {} };
  let cursors: SqlStorageCursor<Record<string, SqlStorageValue>>[] = [];
  const wrapped = new Proxy(sql, {
    get(target, prop, recv) {
      if (prop === 'exec') {
        return (query: string, ...bindings: unknown[]) => {
          const c = target.exec(query, ...(bindings as SqlStorageValue[]));
          cursors.push(c);
          return c;
        };
      }
      const v = Reflect.get(target, prop, recv);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  return {
    sql: wrapped,
    flush(label: string) {
      let r = 0;
      let w = 0;
      for (const c of cursors) {
        r += c.rowsRead;
        w += c.rowsWritten;
      }
      cursors = [];
      if (r || w) console.log(`[meter] ${label} read=${r} written=${w}`);
    },
  };
}
