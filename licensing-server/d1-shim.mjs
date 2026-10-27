// A tiny stand-in for Cloudflare D1 on top of Node's built-in SQLite, so the Worker's real code can run (and be
// tested) on a laptop. Same calls the Worker uses: prepare(sql).bind(...).run() / first() / all().
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';

export function createD1(file = ':memory:') {
  const db = new DatabaseSync(file);
  db.exec(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
  return {
    prepare(sql) {
      const st = db.prepare(sql);
      let args = [];
      const q = {
        bind(...a) { args = a.map(v => (v === undefined ? null : v)); return q; },
        async run() { const r = st.run(...args); return { meta: { changes: r.changes, last_row_id: Number(r.lastInsertRowid) } }; },
        async first() { return st.get(...args) ?? null; },
        async all() { return { results: st.all(...args) }; },
      };
      return q;
    },
    close() { db.close(); },
  };
}
