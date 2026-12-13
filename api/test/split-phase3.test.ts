import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { harness, cast, type Harness } from './helpers.ts';
import { createDb, type Db } from '../src/db.ts';
import { createDbs, type Dbs } from '../src/db-split.ts';
import { createRouterDb } from '../src/db-router.ts';
import { DOMAINS, type Domain } from '../src/db-domains.ts';
import { drainAll, pinTo } from '../src/split/outbox.ts';
import { notify } from '../src/modules/notify.ts';
import { placement } from '../src/split/layout.ts';
import {
  cloneSchema, prepare, copy, verify, orphans, reverse, verifyReverse, migrateSplit, describeLayout, layoutFile, SPLIT_DIR, PRODUCTION_PROPOSED, type Targets,
} from '../src/split/tool.ts';

/**
 * Phase 3 of the 4-database split, end to end on a local PostgreSQL: the single database (with data in every domain,
 * links across domains, a self-reference, files, numbering) is cloned into FOUR empty databases, prepared, copied and
 * verified; the four then run in split mode; whatever is written after the "switch" is copied back into the single
 * one so going back loses nothing.
 */
const ADMIN = process.env.TEST_PG_URL ?? 'postgres://postgres:dev@127.0.0.1:5433/postgres';
const urlOf = (name: string) => { const u = new URL(ADMIN); u.pathname = '/' + name; return u.toString(); };
const admin = async (sql: string) => { const c = createDb(ADMIN, 1); try { await c.query(sql); } finally { await c.end(); } };

let h: Harness; let ids: Record<string, string>;
const names = {} as Record<Domain, string>;
const targets = {} as Targets;
let dbs: Dbs; let router: Db;
const ref: Record<string, string> = {};

before(async () => {
  h = await harness('2026-03-10T08:00:00Z', { migrationsExcept: [] });   // every migration, as production has them
  // the schema production has (2026-11-30): db/migrations + 099 / 100 applied from db/proposed
  for (const f of PRODUCTION_PROPOSED) {
    await h.db.query(readFileSync(join(SPLIT_DIR, '..', f), 'utf8'));
    await h.db.query(`INSERT INTO schema_migrations (name) VALUES ($1) ON CONFLICT DO NOTHING`, [f]);
  }
  ({ ids } = await cast(h));
  // data in every domain, with links that will cross two databases
  await h.db.query(`UPDATE employees SET sales_manager_id = $1 WHERE id = $2`, [ids.sm1, ids.e1]);            // self-reference
  const co = (await h.db.query(`INSERT INTO marketing_companies (name, kind, created_by) VALUES ('شركة', 'commission', $1) RETURNING id`, [ids.owner])).rows[0].id;
  const camp = (await h.db.query(`INSERT INTO lead_campaigns (name, marketing_company_id) VALUES ('حملة', $1) RETURNING id`, [co])).rows[0].id;
  // secrets the read-only copies must not receive (split/replicas.ts REPLICA_REDACT)
  await h.db.query(`UPDATE marketing_companies SET login_email = 'co@x.test', password_hash = 'scrypt$secret-co' WHERE id = $1`, [co]);
  await h.db.query(`UPDATE lead_campaigns SET form_token = 'tok-secret-1', meta_form_id = 'form-9', meta_campaign_ids = '{m1,m2}', meta_synced_at = now() WHERE id = $1`, [camp]);
  await h.db.query(`UPDATE employees SET iban = 'EG00SECRET', bank_name = 'بنك', account_number = '123', account_holder = 'x' WHERE id = $1`, [ids.e1]);
  ref.lead = (await h.db.query(`INSERT INTO leads (full_name, phone, phone_norm, campaign_id) VALUES ('عميل', '01011112222', '01011112222', $1) RETURNING id`, [camp])).rows[0].id;
  // a comment and a reply to it: the reply has no stage, only its parent — CHECK (parent_id IS NOT NULL OR stage IS NOT NULL)
  // holds for the finished row, not for the first pass that writes the self-reference NULL (the Neon drill, 2026-12-13)
  ref.action = (await h.db.query(`INSERT INTO lead_actions (lead_id, stage, comment, by_id) VALUES ($1, 'no_answer', 'مردّش', $2) RETURNING id`, [ref.lead, ids.e1])).rows[0].id;
  await h.db.query(`INSERT INTO lead_actions (lead_id, parent_id, comment, by_id) VALUES ($1, $2, 'كلّمه تاني', $3)`, [ref.lead, ref.action, ids.sm1]);
  ref.deal = (await h.db.query(`INSERT INTO brokerage_deals (kind, property, owner_name, client_name, price_egp, arrangement, owner_commission_egp,
      contributor_id, closer_id, proposed_by, lead_id) VALUES ('rental', 'شقة', 'مالك', 'مستأجر', 10000, 'owner_month', 10000, $1, $1, $1, $2) RETURNING id`, [ids.e1, ref.lead])).rows[0].id;
  ref.project = (await h.db.query(`INSERT INTO commission_projects (name, kind, total_pct, sales_pct, manager_pct, company_pct, created_by)
      VALUES ('مشروع', 'marketing', 2, 1, 0, 1, $1) RETURNING id`, [ids.owner])).rows[0].id;
  await h.db.query(`INSERT INTO ex_units (project_id, unit_no, client_name, unit_price, deposit_amount, sales_id, total_pct, contract_pct, sales_pct,
      manager_pct, status, payment_type, down_payment, contracted_by, mk_company_id, mk_pct, lead_id)
      VALUES ($1, 'U1', 'عميل', 300000, 10000, $2, 2, 2, 1, 0, 'contracted', 'cash', 300000, $3, $4, 1, $5)`, [ref.project, ids.e1, ids.owner, co, ref.lead]);
  await h.db.query(`INSERT INTO form_counters (prefix, last) VALUES ('laptop-receipt-', 7) ON CONFLICT (prefix) DO UPDATE SET last = 7`);
  await h.db.query(`INSERT INTO audit_log (action, entity, entity_id) SELECT 'test', 'employees', id::text FROM employees LIMIT 3`);
  await h.db.query(`SELECT nextval('cash_ref_seq')`);
  // the runtime role exists in production and on Neon (a group role): here too, so «prepare» grants and revokes as there
  await admin(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'valunivo_app') THEN CREATE ROLE valunivo_app NOLOGIN; END IF;
    EXCEPTION WHEN unique_violation OR duplicate_object THEN NULL; END $$`);
  // four empty databases
  for (const d of DOMAINS) {
    names[d] = `split3_${d}_${randomBytes(4).toString('hex')}`;
    await admin(`CREATE DATABASE ${names[d]}`);
    targets[d] = createDb(urlOf(names[d]), 3);
  }
});

after(async () => {
  await dbs?.end();
  for (const d of DOMAINS) { await targets[d]?.end(); await admin(`DROP DATABASE IF EXISTS ${names[d]} WITH (FORCE)`); }
  await h.close();
});

const urls = () => ({ source: urlOf(h.dbName), targets: Object.fromEntries(DOMAINS.map((d) => [d, urlOf(names[d])])) as Record<Domain, string> });
const count = async (q: Db, t: string) => Number((await q.query(`SELECT count(*)::int AS n FROM ${t}`)).rows[0].n);

test('schema + prepare: four structural clones, each placed as its domain; no foreign key left between two databases', async () => {
  // a database in use is never prepared: the single database itself given as the crm target is refused, untouched
  const wrong = { ...targets, crm: h.db } as Targets;
  const before = (await h.db.query(`SELECT count(*)::int AS n FROM schema_migrations`)).rows[0].n;
  await assert.rejects(prepare(targets), /the core database has no schema yet/);
  await cloneSchema(h.db, targets, urls());
  await assert.rejects(prepare(wrong), /the crm database is not a fresh clone \(\d+ table\(s\) hold rows/);
  for (const d of DOMAINS) assert.equal(await (await import('../src/split/tool.ts')).identity(targets[d]), null, `${d}: nothing installed before the refusal`);
  assert.equal((await h.db.query(`SELECT to_regclass('public.split_identity') IS NULL AS ok`)).rows[0].ok, true, 'nothing installed');
  assert.equal((await h.db.query(`SELECT count(*)::int AS n FROM schema_migrations`)).rows[0].n, before);
  await prepare(targets);
  for (const d of DOMAINS) {
    assert.equal((await targets[d].query(`SELECT domain FROM split_identity`)).rows[0].domain, d);
    // the same migrations as the single database, plus the split's own
    const mig = (await targets[d].query(`SELECT name FROM schema_migrations`)).rows.map((r) => r.name);
    for (const m of (await h.db.query(`SELECT name FROM schema_migrations`)).rows.map((r) => r.name)) assert.ok(mig.includes(m), `${d}: ${m}`);
    for (const f of ['122_archive_instead_of_delete.sql', '123_split_outbox.sql', 'split/000_split_layout.sql', `split/${d}/001_layout.sql`, 'split/002_replica_delete_grant.sql']) assert.ok(mig.includes(f), `${d}: ${f}`);
    // the relay writes the read-only copies as the runtime role — upsert AND delete (the Neon staging run of 2026-12-13
    // failed every batch on «permission denied for table teams»); a table this database does not hold stays closed
    const priv = (await targets[d].query(`SELECT p.table_name AS t, p.placement AS pl,
        has_table_privilege('valunivo_app', format('public.%I', p.table_name), 'INSERT') AS i,
        has_table_privilege('valunivo_app', format('public.%I', p.table_name), 'UPDATE') AS u,
        has_table_privilege('valunivo_app', format('public.%I', p.table_name), 'DELETE') AS del,
        has_table_privilege('valunivo_app', format('public.%I', p.table_name), 'SELECT') AS s
      FROM split_placements p WHERE p.placement IN ('replica', 'absent') AND to_regclass(format('public.%I', p.table_name)) IS NOT NULL`)).rows;
    for (const r of priv.filter((x) => x.pl === 'replica')) assert.ok(r.i && r.u && r.del, `${d}.${r.t}: the relay cannot write the copy`);
    for (const r of priv.filter((x) => x.pl === 'absent')) assert.ok(!r.s && !r.i && !r.del, `${d}.${r.t}: an absent table is open to the runtime role`);
    // what SQL softened is exactly what the code computed (two independent implementations agree)
    const desc = await describeLayout(h.db, d);
    // compared as sets in one order (the server's collation must not decide the order)
    const soft = (await targets[d].query(`SELECT child_table || '.' || constraint_name AS k FROM split_soft_refs`)).rows.map((r) => r.k).sort();
    assert.deepEqual(soft, desc.softened.map((s) => `${s.table}.${s.constraint}`).sort(), d);
  }
  // finance: the sale record's link to the lead (crm) and to files (core) are soft references now
  const fin = (await targets.finance.query(`SELECT child_table, parent_table, parent_domain FROM split_soft_refs WHERE reason = 'other_database'`)).rows;
  assert.ok(fin.some((r) => r.child_table === 'ex_units' && r.parent_table === 'leads' && r.parent_domain === 'crm'));
  assert.ok(fin.some((r) => r.child_table === 'brokerage_deals' && r.parent_table === 'leads'));
  // a second prepare changes nothing; a second schema clone is refused
  await prepare(targets);
  await assert.rejects(cloneSchema(h.db, targets, urls()), /only an empty database is accepted/);
});

test('the generated layout files are up to date (npm run split:gen)', async () => {
  for (const d of DOMAINS) {
    const file = readFileSync(join(SPLIT_DIR, d, '001_layout.sql'), 'utf8');
    assert.equal(file, layoutFile(d, await describeLayout(h.db, d)), `db/proposed/split/${d}/001_layout.sql is out of date: npm run split:gen`);
  }
});

test('copy fills every database from the single one; verify finds them equal; a second copy is refused', async () => {
  const r = await copy(h.db, targets);
  assert.ok(r.length > 50);
  const rep = await verify(h.db, targets);
  assert.ok(rep.ok, JSON.stringify({ ...rep, tables: rep.tables.filter((t) => !t.same) }));
  // each table where it belongs
  assert.equal(await count(targets.crm, 'leads'), 1);
  assert.equal(await count(targets.crm, `lead_actions WHERE parent_id = '${ref.action}' AND stage IS NULL`), 1, 'the reply, linked to its comment');
  assert.equal(await count(targets.crm, `pg_constraint WHERE conname = 'lead_actions_check' AND convalidated`), 1, 'the check is back, validated');
  assert.equal(await count(targets.finance, 'leads'), 0);
  assert.equal(await count(targets.finance, 'ex_units'), 1);
  assert.equal(await count(targets.crm, 'ex_units'), 1, 'read-only copy of the sale record');
  assert.equal(await count(targets.finance, 'employees'), await count(h.db, 'employees'), 'directory copy');
  assert.equal((await targets.core.query(`SELECT sales_manager_id FROM employees WHERE id = $1`, [ids.e1])).rows[0].sales_manager_id, ids.sm1);
  assert.equal((await targets.core.query(`SELECT last FROM form_counters WHERE prefix = 'laptop-receipt-'`)).rows[0].last, 7);
  assert.equal(await count(targets.finance, 'form_counters'), 0);
  // numbering continues where the single database stopped; each database's audit log has its own id range
  const nxt = async (q: Db, s: string) => BigInt((await q.query(`SELECT nextval('${s}')::text AS v`)).rows[0].v);
  const src = BigInt((await h.db.query(`SELECT last_value::text AS v FROM cash_ref_seq`)).rows[0].v);
  assert.ok((await nxt(targets.finance, 'cash_ref_seq')) > src);
  assert.ok((await nxt(targets.crm, 'audit_log_id_seq')) >= 1_000_000_000_000_000n);
  assert.ok((await nxt(targets.finance, 'audit_log_id_seq')) >= 2_000_000_000_000_000n);
  assert.ok((await nxt(targets.core, 'audit_log_id_seq')) < 1_000_000_000_000_000n);
  // the copies hold stand-ins for the owner's secrets; the owners hold them as the single database did (verify above compared both)
  const one = async (q: Db, sql: string) => (await q.query(sql)).rows[0];
  const srcSecret = (await one(h.db, `SELECT media_secret FROM company_settings`)).media_secret;
  assert.equal((await one(targets.core, `SELECT media_secret FROM company_settings`)).media_secret, srcSecret);
  for (const d of ['crm', 'finance', 'realestate'] as Domain[]) {
    assert.equal((await one(targets[d], `SELECT media_secret FROM company_settings`)).media_secret, '!replica', d);
    assert.equal(await count(targets[d], `employees WHERE password_hash <> '!replica' OR iban IS NOT NULL OR account_number IS NOT NULL OR photo IS NOT NULL`), 0, d);
  }
  for (const d of ['core', 'finance', 'realestate'] as Domain[]) {
    assert.deepEqual(await one(targets[d], `SELECT form_token, meta_form_id, meta_campaign_ids, meta_synced_at FROM lead_campaigns`),
      { form_token: null, meta_form_id: null, meta_campaign_ids: [], meta_synced_at: null }, d);
    assert.equal((await one(targets[d], `SELECT password_hash FROM marketing_companies`)).password_hash, '!replica', d);
  }
  assert.equal((await one(targets.crm, `SELECT form_token FROM lead_campaigns`)).form_token, 'tok-secret-1');
  assert.equal((await one(targets.crm, `SELECT password_hash FROM marketing_companies`)).password_hash, 'scrypt$secret-co');
  assert.equal((await one(targets.core, `SELECT iban FROM employees WHERE id = '${ids.e1}'`)).iban, 'EG00SECRET');
  await assert.rejects(copy(h.db, targets), /only empty tables are filled/);
});

test('split mode on the four: replicas follow, a soft reference across databases works, wrong-database writes refused', async () => {
  dbs = createDbs(Object.fromEntries(DOMAINS.map((d) => [d, urlOf(names[d])])) as Record<Domain, string>, (u) => createDb(u, 3));
  router = createRouterDb(dbs, true, { leastPrivilege: false });   // the suite connects as the owner; split-guards.test.ts checks the runtime role
  // a lead (crm) and a sale record pointing at it (finance) — no foreign key between them any more
  const camp = (await targets.crm.query(`SELECT id FROM lead_campaigns LIMIT 1`)).rows[0].id;
  ref.lead2 = (await router.query(`INSERT INTO leads (full_name, phone, phone_norm, campaign_id) VALUES ('عميل ٢', '01022223333', '01022223333', $1) RETURNING id`, [camp])).rows[0].id;
  await router.query(`UPDATE ex_units SET lead_id = $1 WHERE unit_no = 'U1'`, [ref.lead2]);
  assert.equal((await targets.crm.query(`SELECT lead_id FROM ex_units WHERE unit_no = 'U1'`)).rows[0].lead_id, ref.lead2, 'the copy followed');
  // an employee renamed in core reaches the three copies
  await router.query(`UPDATE employees SET full_name = 'موظف واحد' WHERE id = $1`, [ids.e1]);
  for (const d of ['crm', 'finance', 'realestate'] as Domain[])
    assert.equal((await targets[d].query(`SELECT full_name FROM employees WHERE id = $1`, [ids.e1])).rows[0].full_name, 'موظف واحد', d);
  // a write straight into the wrong database is refused, whatever the connection
  await assert.rejects(targets.finance.query(`INSERT INTO leads (full_name, phone, phone_norm) VALUES ('x', '0100', '0100')`), /not_in_this_database: leads lives in the crm database/);
  await assert.rejects(targets.finance.query(`TRUNCATE meta_insights_daily`), /not_in_this_database: meta_insights_daily lives in the crm database/);
  await assert.rejects(targets.finance.query(`UPDATE employees SET full_name = 'x'`), /replica_read_only/);
  // a delete that cascades into an empty table of another database is not refused (row guard, not statement guard):
  // a sale record deleted in finance (ex_unit_files, realestate, cascades from it) — archived, and gone from the copies
  const u2 = (await router.query(`INSERT INTO ex_units (project_id, unit_no, client_name, unit_price, deposit_amount, sales_id, total_pct, contract_pct,
      sales_pct, manager_pct, status, payment_type, down_payment) VALUES ($1, 'U2', 'عميل', 100000, 5000, $2, 2, 2, 1, 0, 'reserved', 'cash', 100000)
      RETURNING id`, [ref.project, ids.e1])).rows[0].id;
  assert.equal((await targets.realestate.query(`SELECT count(*)::int AS n FROM ex_units WHERE id = $1`, [u2])).rows[0].n, 1);
  await router.query(`DELETE FROM ex_units WHERE id = $1`, [u2]);
  assert.equal((await targets.realestate.query(`SELECT count(*)::int AS n FROM ex_units WHERE id = $1`, [u2])).rows[0].n, 0);
  assert.equal((await targets.finance.query(`SELECT count(*)::int AS n FROM archived_rows WHERE table_name = 'ex_units'`)).rows[0].n, 1);
  assert.ok((await verify(h.db, targets, { afterSwitch: true })).ok);
});

test('the orphan check finds a soft reference whose row does not exist', async () => {
  assert.deepEqual(await orphans(targets), []);
  await targets.finance.query(`UPDATE brokerage_deals SET lead_id = $1 WHERE id = $2`, [randomUUID(), ref.deal]);
  const o = await orphans(targets);
  assert.deepEqual(o.map((x) => `${x.domain}.${x.table}→${x.parent}:${x.missing}`), ['finance.brokerage_deals→leads:1']);
  await targets.finance.query(`UPDATE brokerage_deals SET lead_id = $1 WHERE id = $2`, [ref.lead, ref.deal]);
  assert.deepEqual(await orphans(targets), []);
});

test('reverse: what was written after the switch goes back into the single database — nothing lost, nothing deleted', async () => {
  // more writes after the switch: a new employee (core), an audit row in crm, a changed sale record
  const before = await count(h.db, 'leads');
  await targets.crm.query(`INSERT INTO audit_log (action, entity, entity_id) VALUES ('t', 'leads', 'x')`);
  const dry = await reverse(h.db, targets, { dryRun: true });
  const changed = (t: string) => dry.tables.filter((x) => x.table === t).reduce((s, x) => s + x.inserted + x.updated, 0);
  assert.equal(changed('leads'), 1, 'the new lead');
  assert.ok(changed('employees') >= 1, 'the renamed employee');
  assert.ok(changed('ex_units') >= 1, 'the sale record now points at the new lead');
  assert.equal(changed('audit_log'), 1, 'crm\'s own audit row (its own id range)');
  assert.equal(await count(h.db, 'leads'), before, 'a dry run writes nothing');
  assert.equal((await verifyReverse(h.db, targets)).ok, false);
  const r = await reverse(h.db, targets);
  assert.ok(r.applied);
  assert.equal(await count(h.db, 'leads'), before + 1);
  assert.equal((await h.db.query(`SELECT full_name FROM employees WHERE id = $1`, [ids.e1])).rows[0].full_name, 'موظف واحد');
  assert.equal((await h.db.query(`SELECT lead_id FROM ex_units WHERE unit_no = 'U1'`)).rows[0].lead_id, ref.lead2);
  assert.ok((await verifyReverse(h.db, targets)).ok, 'the single database holds everything the four do');
  // the old database numbers after the highest number the four handed out
  const leadRef = BigInt((await targets.crm.query(`SELECT last_value::text AS v FROM lead_ref_seq`)).rows[0].v);
  assert.ok(BigInt((await h.db.query(`SELECT last_value::text AS v FROM lead_ref_seq`)).rows[0].v) >= leadRef);
  // a row deleted in the four after the switch is only reported; deleting it needs the archive in the old database
  await router.query(`UPDATE ex_units SET lead_id = $1 WHERE unit_no = 'U1'`, [ref.lead]);
  await router.query(`DELETE FROM leads WHERE id = $1`, [ref.lead2]);
  assert.equal((await targets.crm.query(`SELECT count(*)::int AS n FROM archived_rows WHERE table_name = 'leads'`)).rows[0].n, 1, 'archived in crm (122)');
  const again = await reverse(h.db, targets, { dryRun: true });
  assert.equal(again.tables.find((t) => t.table === 'leads' && t.domain === 'crm')!.deleted, 1);
  await reverse(h.db, targets);
  assert.equal(await count(h.db, 'leads'), before + 1, 'not deleted in the single database unless asked');
  if ((await h.db.query(`SELECT to_regclass('public.archived_rows') IS NOT NULL AS ok`)).rows[0].ok) {
    // the single database has the archive (122): the delete is applied there too, the row archived first
    await reverse(h.db, targets, { applyDeletes: true });
    assert.equal(await count(h.db, 'leads'), before);
    // two archived copies: crm's own (copied back with crm's archive) and the one the single database made just now
    assert.equal((await h.db.query(`SELECT count(*)::int AS n FROM archived_rows WHERE table_name = 'leads' AND row_key->>'id' = $1`, [ref.lead2])).rows[0].n, 2);
  } else {
    await assert.rejects(reverse(h.db, targets, { applyDeletes: true }), /needs the archive \(122\)/);
    assert.equal(await count(h.db, 'leads'), before + 1);
  }
});

test('rollback drill: money, an edit and an undelivered event after the switch — reverse waits for the event, then loses and doubles nothing', async () => {
  // the relay is down for this router: events stay in the outbox (what a crash between commit and delivery leaves)
  const quiet = createRouterDb(dbs, true, { leastPrivilege: false, afterCommit: async () => {} });
  const sum = async (q: Db) => (await q.query(`SELECT count(*)::int AS n, coalesce(sum(amount_egp), 0)::text AS s FROM cash_receipts`)).rows[0];
  const priceOf = async (q: Db) => (await q.query(`SELECT unit_price::text AS p FROM ex_units WHERE unit_no = 'U1'`)).rows[0].p;
  await quiet.tx(async (q) => {
    await pinTo(q, 'finance');
    for (const amt of ['1234.56', '99.99', '0.01'])
      await q.query(`INSERT INTO cash_receipts (kind, amount_egp, cashbox, actual_recipient_id, payer_name, purpose, recorded_by)
                     VALUES ('installment', $1, 'office', $2, 'عميل دفع', 'قسط بعد التحويل', $2)`, [amt, ids.owner]);
    await q.query(`UPDATE ex_units SET unit_price = 300001.25 WHERE unit_no = 'U1'`);
    await notify(q, { to: ids.hr, type: 'cash_receipt', title: 'إيصال بعد التحويل', dedupeKey: 'drill-n1' });
  });
  const fin = await sum(targets.finance);
  // 1. not at rest: the notification exists only as an event in finance's outbox — reverse refuses to apply
  const dry = await reverse(h.db, targets, { dryRun: true });
  assert.deepEqual(dry.pendingOutbox.map((p) => [p.domain, p.commands]), [['finance', 1]]);
  await assert.rejects(reverse(h.db, targets), /undelivered events in finance \(1\)/);
  assert.equal((await verifyReverse(h.db, targets)).ok, false);
  // 2. deliver, then reverse
  await drainAll(dbs, (q, n) => notify(q, n));
  assert.deepEqual((await reverse(h.db, targets, { dryRun: true })).pendingOutbox.filter((p) => p.commands), []);
  await reverse(h.db, targets);
  assert.ok((await verifyReverse(h.db, targets)).ok);
  // money to the piastre, the edit, the notification — once each
  assert.deepEqual(await sum(h.db), fin);
  assert.equal(await priceOf(h.db), await priceOf(targets.finance));
  assert.equal(await priceOf(h.db), '300001.25');
  assert.equal((await h.db.query(`SELECT count(*)::int AS n FROM notifications WHERE dedupe_key = 'drill-n1'`)).rows[0].n, 1);
  // 3. a second reverse (a retried run) finds nothing to do and doubles nothing
  const again = await reverse(h.db, targets);
  assert.equal(again.tables.reduce((s, t) => s + t.inserted + t.updated, 0), 0);
  assert.deepEqual(await sum(h.db), fin);
  // 4. the receipt numbers go on after the highest one handed out in finance
  const hi = BigInt((await targets.finance.query(`SELECT max(ref_no)::text AS v FROM cash_receipts`)).rows[0].v);
  assert.ok(BigInt((await h.db.query(`SELECT nextval('cash_ref_seq')::text AS v`)).rows[0].v) > hi);
});

test('the split migration runner: migrations and layout again, idempotent; a swapped connection is refused', async () => {
  await migrateSplit(targets);
  for (const d of DOMAINS) {
    const r = (await targets[d].query(`SELECT split_apply_layout($1, $2::jsonb) AS r`, [d, JSON.stringify((await import('../src/split/layout.ts')).layoutJson())])).rows[0].r;
    assert.equal(r.softened, 0, `${d}: nothing left to soften`);
    assert.equal(r.guarded, 0, `${d}: guards already in place (no lock on every deploy)`);
  }
  const swapped = { ...targets, crm: targets.finance, finance: targets.crm } as Targets;
  await assert.rejects(migrateSplit(swapped), /the crm connection points at the finance database/);
});

test('no file of db/proposed/split deletes data (no DROP TABLE / DROP COLUMN / DELETE / TRUNCATE outside comments)', () => {
  const files: string[] = [];
  const walk = (p: string) => { for (const f of readdirSync(p)) { const x = join(p, f); if (statSync(x).isDirectory()) walk(x); else if (f.endsWith('.sql')) files.push(x); } };
  walk(SPLIT_DIR);
  assert.ok(files.length >= 5);
  for (const f of files) {
    const code = readFileSync(f, 'utf8').split('\n').map((l) => l.replace(/--.*$/, '')).join('\n')
      .replace(/\$layout\$[\s\S]*?\$layout\$/g, '');
    for (const bad of [/\bDROP\s+TABLE\b/i, /\bDROP\s+COLUMN\b/i, /\bDELETE\s+FROM\b/i, /\bTRUNCATE\b(?!\s+ON\b)/i])
      assert.doesNotMatch(code.replace(/BEFORE\s+TRUNCATE|AFTER\s+TRUNCATE|OR\s+TRUNCATE|'TRUNCATE'/gi, ''), bad, `${f}: ${bad}`);
  }
});

test('every table has a place in each database, and the tables a database holds are exactly own + copies + its own bookkeeping', async () => {
  for (const d of DOMAINS) {
    const desc = await describeLayout(targets[d], d);
    assert.equal(desc.own.length + desc.replicas.length + desc.absent.length + desc.perDb.length, (await targets[d].query(
      `SELECT count(*)::int AS n FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r'`)).rows[0].n);
    assert.ok(desc.own.every((t) => placement(t, d) === 'own'));
  }
});

test('notifications from a finance transaction on the four reach core once', async () => {
  const to = ids.hr;
  await router.tx(async (q) => {
    await q.query(`SELECT 1 FROM cash_receipts LIMIT 1`);
    await notify(q, { to, type: 'cash_receipt', title: 'بعد التحويل', dedupeKey: 'phase3-n1' });
  });
  await drainAll(dbs, (q, n) => notify(q, n));
  assert.equal((await targets.core.query(`SELECT count(*)::int AS n FROM notifications WHERE dedupe_key = 'phase3-n1'`)).rows[0].n, 1);
});
