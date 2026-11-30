import { appendFileSync } from 'node:fs';
import type { Db, Q } from '../db.ts';
import { TABLE_DOMAIN } from '../db-domains.ts';
import { route, LOCKS, PER_DB_REF } from '../db-router.ts';
import { markSplit, drain, WRITES_OUTBOX, SPLIT_Q, type SplitMark } from '../split/outbox.ts';
import { singleDbs } from '../db-split.ts';

/**
 * Test-only diagnostics (TEST_DOMAIN_TRACE=<file>): wraps a Db and appends one JSON line per statement outside a
 * transaction and per transaction, with the domains of the tables it touched and the module that ran it. Finds the
 * work that crosses databases at run time — what a static scan of the SQL cannot see (helpers, audit, notifications).
 */
const REF = /\b(?:from|join|into|update|table|truncate)\s+(?:only\s+)?(?:public\.)?([a-z_][a-z0-9_]*)/gi;
export function tablesOf(sql: string): string[] {
  const s = new Set<string>(); let m: RegExpExecArray | null; REF.lastIndex = 0;
  while ((m = REF.exec(sql))) { const t = m[1].toLowerCase(); if (TABLE_DOMAIN.has(t)) s.add(t); }
  return [...s];
}
function caller(): string {
  const st = (new Error().stack ?? '').split('\n').map((l) => l.trim());
  const f = st.find((l) => /src\/(modules|auth|lib)\//.test(l) && !/domain-trace/.test(l));
  return f ? f.replace(/^at\s+/, '').replace(/.*\/src\//, 'src/').replace(/\)$/, '') : '?';
}
export function traceDb(db: Db, file: string): Db {
  const write = (o: object) => appendFileSync(file, JSON.stringify(o) + '\n');
  const record = (tables: string[], kind: string, where: string) => {
    const domains = [...new Set(tables.map((t) => TABLE_DOMAIN.get(t)!))].sort();
    if (tables.length) write({ kind, where, domains, tables: [...new Set(tables)].sort() });
  };
  // what the split router would do (db-router.ts): refused = it would refuse this statement / transaction
  const WR = /^\s*(?:with\b[\s\S]*?\)\s*)?(insert|update|delete|truncate|merge)\b/i;
  // with the outbox of proposed 106 in the test database, the trace also EMULATES the split's notifications: notify()
  // inside a non-core transaction writes an outbox event and the relay delivers it after the commit, as in split mode
  let outbox: Promise<boolean> | null = null;
  const hasOutbox = () => (outbox ??= db.query<{ ok: boolean }>(`SELECT to_regclass('public.outbox') IS NOT NULL AS ok`).then((r) => r.rows[0].ok));
  const deliver = async (q: Q, n: any) => (await import('../modules/notify.ts')).notify(q, n);
  // a statement placed on a named database (atDomain / sideRead(…, on)): recorded, never flagged as unplaced
  const placed: Q = { query: async (t: string, v?: unknown[]) => { record(tablesOf(t), 'stmt', caller()); return db.query(t, v); } } as Q;
  const self: Db = {
    async query(t, v) {
      const r = route(t); const where = caller();
      if (r.domains.length > 1) write({ kind: 'refused-stmt', where, domains: r.domains, sql: t.replace(/\s+/g, ' ').slice(0, 200) });
      // a per-database table outside a transaction, with no database named (atDomain): the router would send it to core
      else if (!r.domains.length && PER_DB_REF.test(t) && !/split_identity|to_regclass/.test(t))
        write({ kind: 'refused-stmt', where, domains: ['per-db-unplaced'], sql: t.replace(/\s+/g, ' ').slice(0, 200) });
      record(tablesOf(t), 'stmt', where);
      const res = await db.query(t, v);
      if (emulating && WRITES_OUTBOX.test(t)) {
        const d = await drain(singleDbs(db), 'core', deliver);
        if (d.failed) write({ kind: 'outbox-failed', where, errors: d.errors });
      }
      return res;
    },
    async tx(fn) {
      const seen: string[] = []; const where = caller();
      let dom: string | null = null; let wrote = false; let locked = false; let refused: string | null = null; let at = ''; let emitted = false;
      const emulate = await hasOutbox();
      const out = await db.tx(async (q: Q) => fn(((x: Q) => (emulate ? markSplit(x, { domain: () => dom as any, side: () => self, on: () => placed,
        pin: async (d) => {
          if (refused) return;
          if (dom === null) { if ((wrote || locked) && d !== 'core') { refused = (locked && !wrote ? 'lock:' : 'tx:') + 'core+' + d; at = caller(); } dom = d; }
          else if (dom !== d) { refused = 'tx:' + dom + '+' + d; at = caller(); }
        } }) : x))({ query: (t: string, v?: unknown[]) => {
        if (WRITES_OUTBOX.test(t)) emitted = true;
        seen.push(...tablesOf(t));
        const r = route(t);
        if (!refused) {
          if (r.domains.length > 1) { refused = 'stmt:' + r.domains.join('+'); at = caller(); }
          else if (r.domains[0]) {
            if (dom === null) { if ((wrote || locked) && r.domains[0] !== 'core') { refused = (locked && !wrote ? 'lock:' : 'tx:') + 'core+' + r.domains[0]; at = caller(); } dom = r.domains[0]; }
            else if (dom !== r.domains[0]) { refused = 'tx:' + dom + '+' + r.domains[0]; at = caller(); }
          }
          if (WR.test(t)) wrote = true;
          if (LOCKS.test(t) || (!r.domains.length && PER_DB_REF.test(t))) locked = true;
        }
        return q.query(t, v);
      } } as Q)));
      if (emitted) {
        const r = await drain(singleDbs(db), (dom ?? 'core') as any, deliver);
        if (r.failed) write({ kind: 'outbox-failed', where, errors: r.errors });
      }
      if (refused) write({ kind: 'refused-tx', where, at, why: refused });
      record(seen, 'tx', where);
      return out;
    },
    end: () => db.end(),
  };
  // outside a transaction too, once the outbox is known to be there: atDomain / sideRead place statements by name
  let emulating = false;
  void hasOutbox().then((v) => { emulating = v; }, () => {});
  const outside: SplitMark = { domain: () => null, side: () => self, on: () => placed, pin: async () => {} };
  Object.defineProperty(self, SPLIT_Q, { get: () => (emulating ? outside : undefined) });
  return self;
}
