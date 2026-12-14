import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { harness, insertEmployee, type Harness } from './helpers.ts';
import { createDb, type Db } from '../src/db.ts';
import { createDbs, type Dbs } from '../src/db-split.ts';
import { createRouterDb, CrossDatabaseError } from '../src/db-router.ts';
import { DOMAINS, type Domain } from '../src/db-domains.ts';
import { drain, drainAll, installSplitTriggers, outboxStatus, resyncReplica, verifyReplicas, checkIdentity } from '../src/split/outbox.ts';
import { notify } from '../src/modules/notify.ts';

/**
 * Phase 1 step 1 on FOUR real databases (each a clone of the migrated template + proposed 123, set up as one domain):
 * replica copies follow their owner, copies are read-only, notifications from a finance transaction reach core exactly
 * once and only if the transaction committed, and a broken event never blocks the others.
 */
const M106 = readFileSync(new URL('../../db/proposed/123_split_outbox.sql', import.meta.url), 'utf8');
const hs = {} as Record<Domain, Harness>;
let dbs: Dbs; let db: Db;
const deliver = (q: any, n: any) => notify(q, n);

before(async () => {
  for (const d of DOMAINS) {
    hs[d] = await harness();
    await hs[d].db.query(M106);
    await installSplitTriggers(hs[d].db, d);
  }
  const url = (d: Domain) => { const u = new URL(process.env.TEST_PG_URL ?? 'postgres://postgres:dev@127.0.0.1:5433/postgres'); u.pathname = '/' + hs[d].dbName; return u.toString(); };
  dbs = createDbs({ core: url('core'), crm: url('crm'), finance: url('finance'), realestate: url('realestate') }, (u) => createDb(u, 4));
  db = createRouterDb(dbs, true, { leastPrivilege: false });   // the suite connects as the owner; split-guards.test.ts checks the runtime role
  // the copies as the switch-time copy leaves them: the owner's secrets replaced by stand-ins (split/replicas.ts REPLICA_REDACT) —
  // the four clones of one template otherwise start with core's own media_secret in every database
  for (const d of ['crm', 'finance', 'realestate'] as Domain[]) await resyncReplica(dbs, 'company_settings', d);
});
after(async () => { await dbs.end(); for (const d of DOMAINS) await hs[d].close(); });

const nameIn = async (d: Domain, id: string) => (await hs[d].db.query(`SELECT full_name FROM employees WHERE id = $1`, [id])).rows[0]?.full_name;

test('an employee added / renamed on core appears in the copy of every other database right after the commit', async () => {
  const id = await insertEmployee(db, { code: 'SPL1', name: 'أحمد', role: 'sales_employee' });
  for (const d of ['crm', 'finance', 'realestate'] as Domain[]) assert.equal(await nameIn(d, id), 'أحمد', d);
  await db.tx(async (q) => { await q.query(`UPDATE employees SET full_name = 'أحمد علي' WHERE id = $1`, [id]); });
  for (const d of ['crm', 'finance', 'realestate'] as Domain[]) assert.equal(await nameIn(d, id), 'أحمد علي', d);
  assert.ok((await verifyReplicas(dbs)).every((r) => r.same), 'every copy equals its owner');
});

test('a permission removed on core is removed from the copies (composite key)', async () => {
  const id = (await hs.core.db.query(`SELECT id FROM employees WHERE code = 'SPL1'`)).rows[0].id;
  const perm = (await hs.core.db.query(`SELECT key FROM permissions ORDER BY key LIMIT 1`)).rows[0].key;
  await db.query(`INSERT INTO employee_permissions (employee_id, perm_key, allow) VALUES ($1, $2, true)`, [id, perm]);
  const has = async (d: Domain) => (await hs[d].db.query(`SELECT 1 FROM employee_permissions WHERE employee_id = $1 AND perm_key = $2`, [id, perm])).rowCount;
  assert.equal(await has('finance'), 1);
  await db.query(`DELETE FROM employee_permissions WHERE employee_id = $1 AND perm_key = $2`, [id, perm]);
  for (const d of ['crm', 'finance', 'realestate'] as Domain[]) assert.equal(await has(d), 0, d);
});

test('the unit catalogue follows realestate (another owner)', async () => {
  const before = (await verifyReplicas(dbs)).filter((r) => r.table === 'ex_units');
  assert.ok(before.length === 3 && before.every((r) => r.same));
  const by = (await hs.core.db.query(`SELECT id FROM employees WHERE code = 'SPL1'`)).rows[0].id;
  const pid = (await db.query(`INSERT INTO commission_projects (name, total_pct, sales_pct, manager_pct, company_pct, created_by)
    VALUES ('مشروع التقسيم', 3, 1, 0.5, 1.5, $1) RETURNING id`, [by])).rows[0].id;
  for (const d of ['core', 'crm', 'finance'] as Domain[])
    assert.equal((await hs[d].db.query(`SELECT name FROM commission_projects WHERE id = $1`, [pid])).rows[0]?.name, 'مشروع التقسيم', d);
  assert.ok((await verifyReplicas(dbs)).every((r) => r.same));
});

test('a copy is read-only: a direct write in finance is refused, and the router never sends it there', async () => {
  await assert.rejects(hs.finance.db.query(`UPDATE employees SET full_name = 'x'`), /replica_read_only: employees is a read-only copy here; it is written only in the core database/);
  await assert.rejects(hs.core.db.query(`DELETE FROM ex_units`), /replica_read_only: ex_units/);
  await assert.rejects(db.tx(async (q) => {
    await q.query(`UPDATE cash_receipts SET notes = notes WHERE false`);   // wrote on finance
    await q.query(`UPDATE employees SET full_name = 'x'`);
  }), CrossDatabaseError);
});

test('notify() in a finance transaction: delivered to core after the commit, never when it rolled back, never twice', async () => {
  const to = (await hs.core.db.query(`SELECT id FROM employees WHERE code = 'SPL1'`)).rows[0].id;
  const count = async (k: string) => (await hs.core.db.query(`SELECT count(*)::int AS n FROM notifications WHERE dedupe_key = $1`, [k])).rows[0].n;
  await db.tx(async (q) => {
    await q.query(`SELECT 1 FROM cash_receipts LIMIT 1`);       // the transaction is on finance
    await notify(q, { to, type: 'cash_receipt', title: 'وصل جديد', dedupeKey: 'split-n1' });
    assert.equal(await count('split-n1'), 0, 'not in core before the commit');
  });
  assert.equal(await count('split-n1'), 1, 'in core right after the commit');
  await assert.rejects(db.tx(async (q) => {
    await q.query(`SELECT 1 FROM cash_receipts LIMIT 1`);
    await notify(q, { to, type: 'cash_receipt', title: 'وصل', dedupeKey: 'split-n2' });
    throw new Error('rolled back');
  }), /rolled back/);
  await drainAll(dbs, deliver);
  assert.equal(await count('split-n2'), 0, 'a rolled-back change never notifies');
  // the relay stopped after core committed but before finance recorded it: the event is still pending in finance
  const ev = (await hs.finance.db.query(`INSERT INTO outbox (kind, payload, pending) VALUES ('notify', $1, '{core}') RETURNING id`,
    [JSON.stringify({ to, type: 'cash_receipt', title: 'مرة واحدة', dedupeKey: 'split-n3' })])).rows[0].id;
  await drain(dbs, 'finance', deliver);
  await hs.finance.db.query(`UPDATE outbox SET delivered_at = NULL, pending = '{core}' WHERE id = $1`, [ev]);   // as if never marked
  await drain(dbs, 'finance', deliver);
  assert.equal(await count('split-n3'), 1, 'applied exactly once (inbox_processed)');
});

test('events delivered out of order still converge to the owner’s current row', async () => {
  const id = (await hs.core.db.query(`SELECT id FROM employees WHERE code = 'SPL1'`)).rows[0].id;
  // two changes; the newer event is delivered first, the older one later — the copy ends at the owner's current value
  await hs.core.db.query(`UPDATE employees SET full_name = 'الأول' WHERE id = $1`, [id]);
  await hs.core.db.query(`UPDATE employees SET full_name = 'الأخير' WHERE id = $1`, [id]);
  const evs = (await hs.core.db.query(`SELECT id FROM outbox WHERE delivered_at IS NULL ORDER BY id`)).rows.map((r) => r.id);
  assert.ok(evs.length >= 2);
  await hs.core.db.query(`UPDATE outbox SET delivered_at = now() WHERE id = $1`, [evs[0]]);    // hold the older one back
  await drain(dbs, 'core', deliver);
  assert.equal(await nameIn('finance', id), 'الأخير');
  await hs.core.db.query(`UPDATE outbox SET delivered_at = NULL WHERE id = $1`, [evs[0]]);
  await drain(dbs, 'core', deliver);
  assert.equal(await nameIn('finance', id), 'الأخير', 'the late, older event re-reads the owner: no step back');
});

test('a broken event is kept with its error and never blocks the others; status shows it', async () => {
  await hs.core.db.query(`INSERT INTO outbox (kind, payload, pending) VALUES ('replica', '{"table":"no_such_table","keys":[]}', '{finance}')`);
  const id = (await hs.core.db.query(`SELECT id FROM employees WHERE code = 'SPL1'`)).rows[0].id;
  await db.query(`UPDATE employees SET full_name = 'بعد العطل' WHERE id = $1`, [id]);
  assert.equal(await nameIn('finance', id), 'بعد العطل', 'the good event went through');
  const st = await outboxStatus(dbs);
  assert.equal(st.core!.failing, 1);
  assert.match(st.core!.lastError ?? '', /finance: replica event for unknown table no_such_table/);
  await hs.core.db.query(`UPDATE outbox SET delivered_at = now(), pending = '{}' WHERE payload->>'table' = 'no_such_table'`);
});

test('verify finds a copy that drifted; resync repairs it from the owner', async () => {
  await hs.crm.db.tx(async (q) => {
    await q.query(`SELECT set_config('valunivo.replica_apply', 'on', true)`);
    await q.query(`UPDATE employees SET full_name = 'خطأ' WHERE code = 'SPL1'`);
  });
  const bad = (await verifyReplicas(dbs)).filter((r) => !r.same);
  assert.deepEqual(bad.map((r) => `${r.table}@${r.copy}`), ['employees@crm']);
  await resyncReplica(dbs, 'employees', 'crm');
  assert.ok((await verifyReplicas(dbs)).every((r) => r.same));
});

test('a follow-up command from a finance transaction is applied in crm once, after the commit; never after a rollback', async () => {
  const { partnerNotify } = await import('../src/modules/company-payouts.ts');
  const by = (await hs.core.db.query(`SELECT id FROM employees WHERE code = 'SPL1'`)).rows[0].id;
  const co = (await db.query(`INSERT INTO marketing_companies (name, kind, created_by) VALUES ('شركة التقسيم', 'fixed', $1) RETURNING id`, [by])).rows[0].id;
  assert.equal((await hs.finance.db.query(`SELECT name FROM marketing_companies WHERE id = $1`, [co])).rows[0]?.name, 'شركة التقسيم', 'the company reached finance');
  const inCrm = async (k: string) => (await hs.crm.db.query(`SELECT count(*)::int AS n FROM partner_notifications WHERE company_id = $1 AND key = $2`, [co, k])).rows[0].n;
  await db.tx(async (q) => {
    await q.query(`SELECT 1 FROM cash_expenses LIMIT 1`);
    await partnerNotify(q, { companyId: co, key: 'k1', type: 'payment_otp', title: 't', body: '', entity: 'cash_expense', entityId: co });
    assert.equal(await inCrm('k1'), 0, 'not before the commit');
  });
  assert.equal(await inCrm('k1'), 1);
  await assert.rejects(db.tx(async (q) => {
    await q.query(`SELECT 1 FROM cash_expenses LIMIT 1`);
    await partnerNotify(q, { companyId: co, key: 'k2', type: 'payment_otp', title: 't', body: '', entity: 'cash_expense', entityId: co });
    throw new Error('rolled back');
  }), /rolled back/);
  await drainAll(dbs, deliver);
  assert.equal(await inCrm('k2'), 0);
  assert.deepEqual(Object.values(await outboxStatus(dbs)).map((x) => x!.pending), [0, 0, 0, 0], 'nothing left waiting');
});

test('a connection string pointing at another database stops the split before anything runs', async () => {
  const swapped = createDbs({ core: url2('core'), crm: url2('finance'), finance: url2('finance'), realestate: url2('realestate') }, (u) => createDb(u, 1));
  try {
    await assert.rejects(checkIdentity(swapped), /DATABASE_URL_CRM points at the finance database/);
    const r = createRouterDb(swapped, true, { leastPrivilege: false });
    await assert.rejects(r.query(`SELECT 1 FROM leads`), /DATABASE_URL_CRM/);
  } finally { await swapped.end(); }
  // installing a database as another domain is refused too
  await assert.rejects(installSplitTriggers(hs.crm.db, 'finance'), /this database is crm, not finance/);
});
function url2(d: Domain) { const u = new URL(process.env.TEST_PG_URL ?? 'postgres://postgres:dev@127.0.0.1:5433/postgres'); u.pathname = '/' + hs[d].dbName; return u.toString(); }

test('copies never hold the owner secrets; a read on its own reaches the owner (partner sign-in, public campaign form, media links)', async () => {
  const { route } = await import('../src/db-router.ts');
  const ownerId = (await hs.core.db.query(`SELECT id FROM employees ORDER BY created_at LIMIT 1`)).rows[0].id;
  const co = (await db.query(`INSERT INTO marketing_companies (name, kind, created_by, login_email, password_hash)
                                VALUES ('شركة سر', 'commission', $1, 'secret@x.test', 'scrypt$co-hash') RETURNING id`, [ownerId])).rows[0].id;
  const pr = (await db.query(`INSERT INTO commission_projects (name, kind, total_pct, sales_pct, manager_pct, company_pct, created_by)
                                VALUES ('مشروع سر', 'marketing', 2, 1, 0, 1, $1) RETURNING id`, [ownerId])).rows[0].id;
  const camp = (await db.query(`INSERT INTO lead_campaigns (name, marketing_company_id, project_id, form_token, meta_form_id, meta_campaign_ids)
                                  VALUES ('حملة سر', $1, $2, 'tok-sync-1', 'mf-1', '{mc1}') RETURNING id`, [co, pr])).rows[0].id;
  await db.query(`UPDATE employees SET iban = 'EG11SYNC' WHERE id = $1`, [ownerId]);
  // the relay delivered every change, with the stand-ins
  for (const d of ['core', 'finance', 'realestate'] as Domain[]) {
    const c = (await hs[d].db.query(`SELECT form_token, meta_form_id, meta_campaign_ids FROM lead_campaigns WHERE id = $1`, [camp])).rows[0];
    assert.deepEqual(c, { form_token: null, meta_form_id: null, meta_campaign_ids: [] }, d);
    assert.equal((await hs[d].db.query(`SELECT password_hash FROM marketing_companies WHERE id = $1`, [co])).rows[0].password_hash, '!replica', d);
  }
  for (const d of ['crm', 'finance', 'realestate'] as Domain[]) {
    assert.equal((await hs[d].db.query(`SELECT iban FROM employees WHERE id = $1`, [ownerId])).rows[0].iban, null, d);
    assert.equal((await hs[d].db.query(`SELECT media_secret FROM company_settings`)).rows[0].media_secret, '!replica', d);
  }
  assert.ok((await verifyReplicas(dbs)).every((r) => r.same), 'copies equal their owner, compared through the same stand-ins');
  // routing: the owner whose secrets the statement may need
  assert.deepEqual(route(`SELECT password_hash FROM marketing_companies WHERE login_email = $1`).secretOwners, ['crm']);
  assert.deepEqual(route(`SELECT c.* FROM lead_campaigns c LEFT JOIN commission_projects p ON p.id = c.project_id`).secretOwners, ['crm']);
  // partner sign-in (auth.ts, a statement on its own): the real hash, from crm
  const login = (await db.query(`SELECT id, password_hash, failed_logins FROM marketing_companies
                                   WHERE password_hash IS NOT NULL AND lower(login_email) = lower($1) LIMIT 1`, ['secret@x.test'])).rows[0];
  assert.equal(login.password_hash, 'scrypt$co-hash');
  // the public campaign form (leads2.ts formCampaign): the token is only at crm, joined with realestate's project
  const form = (await db.query(`SELECT c.*, p.name AS project_name FROM lead_campaigns c LEFT JOIN commission_projects p ON p.id = c.project_id
                                  WHERE c.form_token = $1 AND c.active`, ['tok-sync-1'])).rows[0];
  assert.equal(form?.id, camp); assert.equal(form.project_name, 'مشروع سر');
  // employee self-service bank details: core
  assert.equal((await db.query(`SELECT iban FROM employees WHERE id = $1`, [ownerId])).rows[0].iban, 'EG11SYNC');
  // a media link signed inside a finance transaction uses core's secret, never the stand-in
  const { signedMediaPath, verifyMedia } = await import('../src/lib/media.ts');
  const path = await db.tx(async (q) => { await q.query(`SELECT 1 FROM cash_receipts LIMIT 1`); return signedMediaPath(q, 'photo', ownerId, ownerId); });
  const u = new URL('http://x' + path);
  assert.equal(await verifyMedia(hs.core.db, 'photo', ownerId, u.searchParams.get('exp'), u.searchParams.get('v'), u.searchParams.get('sig')), ownerId);
});
