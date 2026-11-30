import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRouterDb, route, CrossDatabaseError } from '../src/db-router.ts';
import { createDbs } from '../src/db-split.ts';
import type { Db, Q } from '../src/db.ts';

/** Phase 1: the router sends each statement to its database and refuses anything that would span two. */
function fakeDbs(identity: Record<string, string> = {}) {
  const log: string[] = [];
  const make = (name: string): Db => ({
    query: async (t) => {
      // the identity check (once, before the first statement): each database says which one it is
      if (/split_identity/.test(t)) return { rows: [{ domain: identity[name] ?? name }] as any[], rowCount: 1 };
      log.push(`${name}: ${t}`); return { rows: [], rowCount: 0 };
    },
    async tx(fn) {
      log.push(`${name}: BEGIN`);
      try { const out = await fn({ query: async (t: string) => { log.push(`${name}: ${t}`); return { rows: [], rowCount: 0 }; } } as Q); log.push(`${name}: COMMIT`); return out; }
      catch (e) { log.push(`${name}: ROLLBACK`); throw e; }
    },
    end: async () => {},
  });
  return { log, dbs: createDbs({ core: 'c', crm: 'r', finance: 'f', realestate: 'e' }, (u) => make({ c: 'core', r: 'crm', f: 'finance', e: 'realestate' }[u]!)) };
}

test('route: domains, replicas and per-database tables', () => {
  assert.deepEqual(route('SELECT * FROM cash_receipts r JOIN employees e ON e.id = r.created_by').domains, ['finance'], 'replica read floats');
  assert.deepEqual(route('SELECT * FROM unit_sales u JOIN sale_installments i ON i.sale_id = u.id').domains, ['finance']);
  assert.deepEqual(route('SELECT * FROM cash_receipts r JOIN ex_units u ON u.id = r.ex_unit_id').domains, ['finance'], 'unit catalogue replica read floats');
  assert.deepEqual(route('UPDATE developers SET name = name').domains, ['realestate'], 'project catalogue writes belong to realestate');
  assert.deepEqual(route('SELECT * FROM cash_receipts r JOIN leads l ON l.id = r.lead_id').domains, ['crm', 'finance']);
  assert.deepEqual(route(`UPDATE employees SET full_name = $1 WHERE id = $2`).domains, ['core'], 'replica writes belong to core');
  assert.deepEqual(route(`INSERT INTO audit_log (actor) VALUES ($1)`).domains, [], 'per-database table floats');
  assert.equal(route('SELECT 1').floating, true);
});

test('single-database mode: everything on core, unchanged', async () => {
  const { dbs } = fakeDbs();
  assert.equal(createRouterDb(dbs, false), dbs.core);
});

test('split: statements go to their database; a two-database statement is refused and sent nowhere', async () => {
  const { dbs, log } = fakeDbs(); const db = createRouterDb(dbs, true);
  await db.query('SELECT * FROM leads');
  await db.query('SELECT * FROM cash_receipts');
  await assert.rejects(db.query('SELECT * FROM cash_receipts r JOIN leads u ON true'), CrossDatabaseError);
  assert.deepEqual(log, ['crm: SELECT * FROM leads', 'finance: SELECT * FROM cash_receipts']);
});

test('split: a transaction stays on one database; mixing rolls the whole of it back', async () => {
  const { dbs, log } = fakeDbs(); const db = createRouterDb(dbs, true);
  await db.tx(async (q) => {
    await q.query('SELECT * FROM role_permissions');                // auth check (replica) before anything else
    await q.query('INSERT INTO cash_receipts (x) VALUES (1)');
    await q.query('INSERT INTO audit_log (x) VALUES (1)');          // per-database: same database as the money row
  });
  assert.deepEqual(log.filter((l) => l.startsWith('finance')), ['finance: BEGIN', 'finance: INSERT INTO cash_receipts (x) VALUES (1)', 'finance: INSERT INTO audit_log (x) VALUES (1)', 'finance: COMMIT']);
  log.length = 0;
  await assert.rejects(db.tx(async (q) => {
    await q.query('INSERT INTO cash_receipts (x) VALUES (2)');
    await q.query('UPDATE developers SET name = name');
  }), CrossDatabaseError);
  assert.deepEqual(log, ['finance: BEGIN', 'finance: INSERT INTO cash_receipts (x) VALUES (2)', 'finance: ROLLBACK'], 'nothing half written');
});

test('split: a transaction that WROTE on core cannot continue on another database', async () => {
  const { dbs } = fakeDbs(); const db = createRouterDb(dbs, true);
  await assert.rejects(db.tx(async (q) => {
    await q.query(`INSERT INTO audit_log (x) VALUES (1)`);   // written where the tx started (core)
    await q.query(`INSERT INTO leads (x) VALUES (1)`);
  }), CrossDatabaseError);
});

test('split: a connection string pointing at the wrong database is refused before any statement', async () => {
  const { dbs, log } = fakeDbs({ crm: 'finance' });          // DATABASE_URL_CRM set to the finance database
  const db = createRouterDb(dbs, true, { afterCommit: async () => {} });
  await assert.rejects(db.query('SELECT * FROM leads'), /DATABASE_URL_CRM points at the finance database/);
  await assert.rejects(db.tx(async (q) => { await q.query('INSERT INTO cash_receipts (x) VALUES (1)'); }), /DATABASE_URL_CRM/);
  assert.deepEqual(log, [], 'nothing was sent anywhere');
});

test('split: notify() in a finance transaction becomes an outbox event of that transaction, delivered after the commit', async () => {
  const { dbs, log } = fakeDbs(); const drained: string[] = [];
  const db = createRouterDb(dbs, true, { afterCommit: async (d) => { drained.push(d); } });
  const { notify } = await import('../src/modules/notify.ts');
  await db.tx(async (q) => {
    await q.query('INSERT INTO cash_receipts (x) VALUES (1)');
    await notify(q, { to: 'e1', type: 'cash', title: 't', dedupeKey: 'k' });
  });
  assert.deepEqual(log.map((l) => l.replace(/\s+/g, ' ').slice(0, 60)), ['finance: BEGIN', 'finance: INSERT INTO cash_receipts (x) VALUES (1)',
    'finance: INSERT INTO outbox (kind, payload, pending) VALUES ', 'finance: COMMIT']);
  assert.deepEqual(drained, ['finance'], 'the relay runs once, after the commit');
  // rolled back → the event goes with it, and no relay
  drained.length = 0;
  await assert.rejects(db.tx(async (q) => {
    await q.query('INSERT INTO cash_receipts (x) VALUES (2)');
    await notify(q, { to: 'e1', type: 'cash', title: 't', dedupeKey: 'k2' });
    throw new Error('boom');
  }), /boom/);
  assert.deepEqual(drained, []);
});

test('split: writing a replicated row (owner database) triggers the relay; reading one does not', async () => {
  const { dbs } = fakeDbs(); const drained: string[] = [];
  const db = createRouterDb(dbs, true, { afterCommit: async (d) => { drained.push(d); } });
  await db.query('SELECT * FROM employees');
  assert.deepEqual(drained, []);
  await db.query('UPDATE employees SET full_name = $1 WHERE id = $2', ['x', 'y']);
  await db.tx(async (q) => { await q.query('UPDATE developers SET name = name'); });
  assert.deepEqual(drained, ['core', 'realestate']);
});
