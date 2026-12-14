import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { harness, insertEmployee, type Harness } from './helpers.ts';
import { createDb, type Db } from '../src/db.ts';
import { createDbs, type Dbs } from '../src/db-split.ts';
import { createRouterDb } from '../src/db-router.ts';
import { DOMAINS, type Domain } from '../src/db-domains.ts';
import { drain, drainAll, installSplitTriggers, verifyReplicas, pinTo, resyncReplica } from '../src/split/outbox.ts';
import { notify } from '../src/modules/notify.ts';

/**
 * Reliability of the 4-database split on real PostgreSQL (each database a clone of the migrated template + 123):
 * a dropped connection, an exhausted pool, a copy that lags (relay down), concurrent money changes, and the relay
 * interrupted between delivery and its bookkeeping. Connection counts are MEASURED in pg_stat_activity, not assumed.
 */
const M123 = readFileSync(new URL('../../db/proposed/123_split_outbox.sql', import.meta.url), 'utf8');
const BASE = process.env.TEST_PG_URL ?? 'postgres://postgres:dev@127.0.0.1:5433/postgres';
const hs = {} as Record<Domain, Harness>;
let dbs: Dbs; let db: Db; let quiet: Db; let admin: InstanceType<typeof pg.Client>; let owner: string;
const POOL = 2;
const deliver = (q: any, n: any) => notify(q, n);
const url = (d: Domain) => { const u = new URL(BASE); u.pathname = '/' + hs[d].dbName; return u.toString(); };

before(async () => {
  for (const d of DOMAINS) { hs[d] = await harness(); await hs[d].db.query(M123); await installSplitTriggers(hs[d].db, d); }
  dbs = createDbs({ core: url('core'), crm: url('crm'), finance: url('finance'), realestate: url('realestate') }, (u) => createDb(u, POOL));
  db = createRouterDb(dbs, true, { leastPrivilege: false });
  quiet = createRouterDb(dbs, true, { leastPrivilege: false, afterCommit: async () => {} });   // the relay down
  admin = new pg.Client({ connectionString: BASE }); await admin.connect();
  // the copies as the switch-time copy leaves them (template clones start with core's own media_secret everywhere)
  for (const d of ['crm', 'finance', 'realestate'] as Domain[]) await resyncReplica(dbs, 'company_settings', d);
  owner = await insertEmployee(db, { code: 'REL1', name: 'موظف', role: 'sales_employee' });   // reaches the three copies
});
after(async () => { await admin.end(); await dbs.end(); for (const d of DOMAINS) await hs[d].close(); });

/** backends the pools of `dbs` hold right now, per database (application_name is pg's default: '' — the harness's own
 *  connections are counted too, so the figure is an upper bound of the router's) */
const backends = async () => {
  const r = await admin.query(`SELECT datname, count(*)::int AS n FROM pg_stat_activity WHERE datname = ANY($1) GROUP BY 1`, [DOMAINS.map((d) => hs[d].dbName)]);
  return Object.fromEntries(DOMAINS.map((d) => [d, r.rows.find((x: any) => x.datname === hs[d].dbName)?.n ?? 0])) as Record<Domain, number>;
};
const receipt = (q: { query: Db['query'] }, amt: string) => q.query(`INSERT INTO cash_receipts (kind, amount_egp, cashbox, actual_recipient_id, payer_name, purpose, recorded_by)
    VALUES ('installment', $1, 'office', $2, 'عميل', 'قسط', $2) RETURNING id`, [amt, owner]);

test('pool exhaustion: 40 transactions over the four with 2 connections per database all finish; measured connections stay bounded', async () => {
  const base = await backends();
  let peak = { ...base };
  const sampler = setInterval(async () => {
    const b = await backends().catch(() => null); if (!b) return;
    for (const d of DOMAINS) peak[d] = Math.max(peak[d], b[d]);
  }, 5);
  const started = Date.now();
  await Promise.all(Array.from({ length: 40 }, (_, i) => db.tx(async (q) => {
    const d = DOMAINS[i % 4];
    if (d === 'finance') await receipt(q, '1.00');
    else if (d === 'core') await q.query(`SELECT count(*) FROM attendance`);
    else if (d === 'crm') await q.query(`SELECT count(*) FROM leads`);
    else await q.query(`SELECT count(*) FROM ex_inventory`);
    await q.query(`SELECT pg_sleep(0.01)`);
  })));
  clearInterval(sampler);
  const ms = Date.now() - started;
  // each database: the harness's own pool + the router's pool (POOL) + nothing else
  for (const d of DOMAINS) assert.ok(peak[d] - base[d] <= POOL, `${d}: ${base[d]} → peak ${peak[d]} (router pool ${POOL})`);
  console.log(`# measured: baseline ${JSON.stringify(base)} peak ${JSON.stringify(peak)} — 40 tx in ${ms} ms, router pool ${POOL}/database`);
  assert.equal((await hs.finance.db.query(`SELECT count(*)::int AS n FROM cash_receipts WHERE amount_egp = 1.00`)).rows[0].n, 10);
});

test('a dropped connection: the statement on it fails, the next one gets a fresh connection; a transaction cut mid-way leaves nothing', async () => {
  const kill = () => admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()
                                     AND backend_type = 'client backend' AND query NOT ILIKE '%pg_stat_activity%'`, [hs.finance.dbName]);
  await db.query(`SELECT count(*) FROM cash_receipts`);           // a pooled connection to finance exists
  const before = (await hs.finance.db.query(`SELECT count(*)::int AS n FROM cash_receipts`)).rows[0].n;
  // a transaction killed between its two writes: neither stays
  await assert.rejects(db.tx(async (q) => {
    await pinTo(q, 'finance');
    await receipt(q, '7.77');
    await kill();
    await receipt(q, '7.78');
  }));
  // the harness's own pool lost its connections too: reconnect through a fresh client
  const c = new pg.Client({ connectionString: url('finance') }); await c.connect();
  assert.equal((await c.query(`SELECT count(*)::int AS n FROM cash_receipts`)).rows[0].n, before, 'all or nothing');
  await c.end();
  // the router recovers by itself: within two attempts a statement runs (a dead idle client is dropped by the pool)
  let ok = false; const errors: string[] = [];
  for (let i = 0; i < 3 && !ok; i++) {
    try { await db.query(`SELECT count(*) FROM cash_receipts`); ok = true; } catch (e) { errors.push((e as Error).message); }
  }
  assert.ok(ok, errors.join(' | '));
  console.log(`# measured: after the kill the router needed ${errors.length} failed statement(s) before a fresh connection (${errors.join(' | ') || '-'})`);
  await db.tx(async (q) => { await pinTo(q, 'finance'); await receipt(q, '7.79'); });
});

test('a copy that lags (relay down): the owner is right at once, the copy catches up on the next drain, and a read on its own goes to the owner', async () => {
  const id = owner;
  await quiet.query(`UPDATE employees SET full_name = 'اسم جديد' WHERE id = $1`, [id]);
  assert.notEqual((await dbs.of('finance').query(`SELECT full_name FROM employees WHERE id = $1`, [id])).rows[0].full_name, 'اسم جديد', 'copy behind');
  assert.equal((await db.query(`SELECT full_name FROM employees WHERE id = $1`, [id])).rows[0].full_name, 'اسم جديد', 'standalone read at the owner');
  const lag = (await verifyReplicas(dbs)).filter((r) => !r.same).map((r) => `${r.table}@${r.copy}`);
  assert.ok(lag.includes('employees@finance'), lag.join());
  await drainAll(dbs, deliver);
  assert.ok((await verifyReplicas(dbs)).every((r) => r.same));
});

test('concurrent money changes on one row: 30 transactions under FOR UPDATE, no lost update, exact to the piastre', async () => {
  const id = (await db.tx(async (q) => { await pinTo(q, 'finance'); return (await receipt(q, '100.00')).rows[0].id; }));
  const results = await Promise.allSettled(Array.from({ length: 30 }, () => db.tx(async (q) => {
    await pinTo(q, 'finance');
    const cur = (await q.query(`SELECT amount_egp::text AS a FROM cash_receipts WHERE id = $1 FOR UPDATE`, [id])).rows[0].a;
    await q.query(`SELECT pg_sleep(0.002)`);
    await q.query(`UPDATE cash_receipts SET amount_egp = $2::numeric + 0.01 WHERE id = $1`, [id, cur]);
  })));
  const failed = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
  if (failed.length === 30 && /posted|لا يمكن|cannot|immutable|financial/i.test(String(failed[0].reason?.message))) {
    // 085 forbids editing a posted amount: the same proof with the receipts' notes (a text column)
    console.log(`# note: amounts of posted receipts are immutable (${failed[0].reason.message}) — lost-update check on notes instead`);
    await Promise.all(Array.from({ length: 30 }, (_, i) => db.tx(async (q) => {
      await pinTo(q, 'finance');
      const cur = (await q.query(`SELECT notes FROM cash_receipts WHERE id = $1 FOR UPDATE`, [id])).rows[0].notes;
      await q.query(`UPDATE cash_receipts SET notes = $2 WHERE id = $1`, [id, cur + 'x']);
    })));
    assert.equal((await hs.finance.db.query(`SELECT length(notes)::int AS n FROM cash_receipts WHERE id = $1`, [id])).rows[0].n, 30);
    return;
  }
  assert.equal(failed.length, 0, failed.map((f) => f.reason?.message).join(' | '));
  assert.equal((await hs.finance.db.query(`SELECT amount_egp::text AS a FROM cash_receipts WHERE id = $1`, [id])).rows[0].a, '100.30');
});

test('the relay cut after the target committed but before the source marked it: the retry delivers nothing twice (inbox)', async () => {
  await quiet.tx(async (q) => { await pinTo(q, 'finance'); await receipt(q, '3.00'); await notify(q, { to: owner, type: 'cash_receipt', title: 'مرة واحدة', dedupeKey: 'rel-once' }); });
  const ev = (await dbs.of('finance').query(`SELECT id FROM outbox WHERE delivered_at IS NULL AND kind <> 'replica' ORDER BY id DESC LIMIT 1`)).rows[0];
  assert.ok(ev);
  await drain(dbs, 'finance', deliver);
  // as if the source's bookkeeping had been lost: the event is undelivered again
  await dbs.of('finance').query(`UPDATE outbox SET pending = '{core}', delivered_at = NULL WHERE id = $1`, [ev.id]);
  await drain(dbs, 'finance', deliver);
  assert.equal((await hs.core.db.query(`SELECT count(*)::int AS n FROM notifications WHERE dedupe_key = 'rel-once'`)).rows[0].n, 1);
  assert.equal((await dbs.of('finance').query(`SELECT delivered_at IS NOT NULL AS d FROM outbox WHERE id = $1`, [ev.id])).rows[0].d, true);
});

test('outbox order: events of one database are applied in the order they were written', async () => {
  for (let i = 1; i <= 5; i++) await quiet.query(`UPDATE employees SET full_name = $2 WHERE id = $1`, [owner, `ترتيب ${i}`]);
  await drainAll(dbs, deliver);
  for (const d of ['crm', 'finance', 'realestate'] as Domain[])
    assert.equal((await dbs.of(d).query(`SELECT full_name FROM employees WHERE id = $1`, [owner])).rows[0].full_name, 'ترتيب 5', d);
});
