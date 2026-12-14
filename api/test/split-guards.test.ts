import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { harness, cast, type Harness } from './helpers.ts';
import { createDb, type Db } from '../src/db.ts';
import { createDbs, poolMax, type Dbs } from '../src/db-split.ts';
import { createRouterDb, CrossDatabaseError, route, tableRefs } from '../src/db-router.ts';
import { DOMAINS, TABLE_DOMAIN, type Domain } from '../src/db-domains.ts';
import { placement } from '../src/split/layout.ts';
import { fileDomain, FILE_DOMAIN } from '../src/split/file-domains.ts';
import { readCatalogue, audit, acceptedReason } from '../src/split/db-audit.ts';
import { R2Client } from '../src/lib/r2.ts';
import { setFileStorageForTests, storeFile, readFileBytes, fileHealth } from '../src/lib/files.ts';
import { sideRead, drainAll } from '../src/split/outbox.ts';
import { notify } from '../src/modules/notify.ts';
import { defineCommand } from '../src/split/commands.ts';
import { cloneSchema, prepare, copy, SPLIT_DIR, PRODUCTION_PROPOSED, RUNTIME_GRANTS_FILE, type Targets } from '../src/split/tool.ts';

/**
 * The guards of the 4-database split, on four REAL prepared databases (clone → prepare → copy of a migrated single
 * database, exactly as the tool does it):
 *   - the ownership registry (split_placements) in every database says what layout.ts says;
 *   - the runtime role cannot read a table its database does not hold: "permission denied", never an empty result;
 *     a connection with more rights is refused at start;
 *   - the statement router refuses a statement / transaction that needs two databases (comma joins, USING, quoted names);
 *   - the database-side audit (triggers and the functions they reach) finds nothing unaccepted in any of the four;
 *   - R2 file records land in the database of their category; another category is refused there;
 *   - Value Aqar's feed (116) is the same in the split as in one database;
 *   - 1 connection per database is enough: a transaction never waits for a second connection of its own pool.
 */
const ADMIN = process.env.TEST_PG_URL ?? 'postgres://postgres:dev@127.0.0.1:5433/postgres';
const urlOf = (name: string, user?: string) => {
  const u = new URL(ADMIN); u.pathname = '/' + name;
  if (user) { u.username = user; u.password = 'split-guards'; }
  return u.toString();
};
const admin = async (sql: string) => { const c = createDb(ADMIN, 1); try { await c.query(sql); } finally { await c.end(); } };
const ROLE = 'valunivo_app';

let h: Harness; let ids: Record<string, string>;
const names = {} as Record<Domain, string>;
const targets = {} as Targets;
let dbs: Dbs; let router: Db;
const ref: Record<string, string> = {};

const objects = new Map<string, { data: Uint8Array; type: string; sha: string }>();
const fakeFetch = (async (url: string, init: RequestInit) => {
  const key = new URL(url).pathname; const hd = init.headers as Record<string, string>;
  if (init.method === 'PUT') { objects.set(key, { data: new Uint8Array(init.body as Uint8Array), type: hd['content-type'], sha: hd['x-amz-meta-sha256'] }); return new Response(null, { status: 200, headers: { etag: '"e"' } }); }
  const o = objects.get(key);
  if (!o) return new Response(null, { status: 404 });
  if (init.method === 'HEAD') return new Response(null, { status: 200, headers: { 'content-length': String(o.data.length), 'content-type': o.type, 'x-amz-meta-sha256': o.sha } });
  return new Response(o.data as unknown as BodyInit, { status: 200, headers: { 'content-type': o.type } });
}) as unknown as typeof fetch;

/** a unit adopted from Value Aqar in a project (realestate) */
const adopted = async (q: Db, unitNo: string, ext: string) =>
  (await q.query(`INSERT INTO ex_inventory (project_id, unit_no, unit_price, active, external_ref) VALUES ($1, $2, 1000000, true, $3) RETURNING id`,
    [ref.project, unitNo, `valueaqar:${ext}`])).rows[0].id as string;
const reserve = async (q: Db, unitNo: string, inv: string) =>
  (await q.query(`INSERT INTO ex_units (project_id, unit_no, client_name, unit_price, deposit_amount, sales_id, total_pct, contract_pct, sales_pct, manager_pct, inventory_id)
     VALUES ($1, $2, 'عميل', 1000000, 50000, $3, 5, 3, 0.2, 0.1, $4) RETURNING id`, [ref.project, unitNo, ids.e1, inv])).rows[0].id as string;
/** the same sequence of reservations, run on `q` (one database, or the router over the four) */
async function dealSequence(q: Db, ext: string, tag: string) {
  const inv = await adopted(q, `${tag}-1`, ext);
  const a = await reserve(q, `${tag}-1`, inv);
  await q.query(`UPDATE ex_units SET status = 'reserved' WHERE id = $1`, [a]);                 // the same state: not repeated
  await q.query(`UPDATE ex_units SET status = 'cancelled' WHERE id = $1`, [a]);                // free again
  const b = await reserve(q, `${tag}-1`, inv);                                                  // reserved again
  await q.query(`UPDATE ex_units SET status = 'contracted', payment_type = 'cash', down_payment = 1000000, contracted_by = $2 WHERE id = $1`, [b, ids.owner]);
  await q.query(`UPDATE ex_units SET status = 'cancelled' WHERE id = $1`, [b]);                // nothing holds it (the copy of ex_units says so)
}
const feed = async (q: Db, ext: string) =>
  (await q.query(`SELECT kind, state, data FROM partner_changes WHERE ref = $1 ORDER BY id`, [`valueaqar:${ext}`])).rows;

before(async () => {
  h = await harness('2026-12-11T08:00:00Z', { migrationsExcept: [] });
  for (const f of PRODUCTION_PROPOSED) {
    await h.db.query(readFileSync(join(SPLIT_DIR, '..', f), 'utf8'));
    await h.db.query(`INSERT INTO schema_migrations (name) VALUES ($1) ON CONFLICT DO NOTHING`, [f]);
  }
  ({ ids } = await cast(h));
  ref.project = (await h.db.query(`INSERT INTO commission_projects (name, kind, total_pct, sales_pct, manager_pct, company_pct, created_by)
      VALUES ('مشروع الحراسة', 'marketing', 2, 1, 0, 1, $1) RETURNING id`, [ids.owner])).rows[0].id;
  await admin(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${ROLE}') THEN CREATE ROLE ${ROLE} LOGIN PASSWORD 'split-guards'; END IF; END $$`);
  for (const d of DOMAINS) {
    names[d] = `splitg_${d}_${randomBytes(4).toString('hex')}`;
    await admin(`CREATE DATABASE ${names[d]}`);
    targets[d] = createDb(urlOf(names[d]), 3);
  }
  const urls = { source: urlOf(h.dbName), targets: Object.fromEntries(DOMAINS.map((d) => [d, urlOf(names[d])])) as Record<Domain, string> };
  await cloneSchema(h.db, targets, urls);
  // the table grants are production's (cloneSchema runs db/roles/valunivo_app_least_privilege.sql); the database
  // grant is per database, as on the Neon targets
  for (const d of DOMAINS) await targets[d].query(`GRANT CONNECT ON DATABASE ${names[d]} TO ${ROLE}`);
  await prepare(targets);
  await copy(h.db, targets);
  dbs = createDbs(Object.fromEntries(DOMAINS.map((d) => [d, urlOf(names[d])])) as Record<Domain, string>, (u) => createDb(u, 3));
  router = createRouterDb(dbs, true, { leastPrivilege: false });
  setFileStorageForTests(new R2Client({ accountId: 'a'.repeat(32), accessKeyId: 'AKID', secretAccessKey: 'SECRET', bucket: 'valunivo-files', jurisdiction: 'eu' }, fakeFetch));
});

after(async () => {
  setFileStorageForTests(undefined);
  await dbs?.end();
  for (const d of DOMAINS) { await targets[d]?.end(); await admin(`DROP DATABASE IF EXISTS ${names[d]} WITH (FORCE)`); }
  await h.close();
});

test('the ownership registry: split_placements in every database is exactly layout.ts, for every table', async () => {
  for (const d of DOMAINS) {
    const rows = (await targets[d].query(`SELECT table_name, placement, owner_domain FROM split_placements`)).rows;
    const tables = (await targets[d].query(`SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p')`)).rows.map((r) => r.relname);
    assert.equal(rows.length, tables.length, `${d}: one row per table`);
    for (const r of rows) {
      assert.equal(r.placement, placement(r.table_name, d), `${d}.${r.table_name}`);
      if (r.placement !== 'per-db') assert.equal(r.owner_domain, TABLE_DOMAIN.get(r.table_name) ?? null, `${d}.${r.table_name} owner`);
    }
    // 107–121: the tables that had no database
    const at = Object.fromEntries(rows.map((r) => [r.table_name, r.placement]));
    for (const [t, owner] of [['app_doc_issues', 'core'], ['campaign_spend_reports', 'finance'], ['project_form_documents', 'finance'],
      ['lead_imports', 'crm'], ['partner_changes', 'realestate'], ['partner_agent_links', 'realestate']] as const) {
      if (at[t] === undefined) continue;   // a table of a migration this schema does not have
      assert.equal(at[t], d === owner ? 'own' : 'absent', `${d}.${t}`);
    }
    assert.equal(at.lead_campaigns, d === 'crm' ? 'own' : 'replica', `${d}.lead_campaigns`);
    assert.equal(at.file_objects, 'per-db');
  }
});

test('the runtime role: a table its database does not hold is "permission denied", never empty; a wider role is refused at start', async () => {
  const app = Object.fromEntries(DOMAINS.map((d) => [d, createDb(urlOf(names[d], ROLE), 2)])) as Record<Domain, Db>;
  try {
    // finance holds the money, not the leads: reading leads there fails loudly instead of returning nothing
    await assert.rejects(app.finance.query(`SELECT count(*) FROM leads`), /permission denied for table leads/);
    await assert.rejects(app.crm.query(`SELECT count(*) FROM cash_receipts`), /permission denied for table cash_receipts/);
    await assert.rejects(app.core.query(`SELECT * FROM project_form_documents LIMIT 1`), /permission denied/);
    // what the database holds (own, copies, its own bookkeeping) stays readable
    assert.ok((await app.finance.query(`SELECT count(*)::int AS n FROM cash_receipts`)).rows.length === 1);
    assert.ok((await app.finance.query(`SELECT count(*)::int AS n FROM employees`)).rows[0].n > 0, 'directory copy');
    assert.equal((await app.finance.query(`SELECT domain FROM split_identity`)).rows[0].domain, 'finance');
    assert.ok((await app.crm.query(`SELECT count(*)::int AS n FROM split_placements`)).rows[0].n > 100);
    // the API started with the owner's connection (it can read everything): refused before any request runs
    const wide = createRouterDb(dbs, true);
    await assert.rejects(wide.query(`SELECT 1 FROM employees LIMIT 1`), /its role can read \d+ table\(s\) the (core|crm|finance|realestate) database does not hold/);
    // the same API with the runtime role: starts and works
    const appDbs = createDbs(Object.fromEntries(DOMAINS.map((d) => [d, urlOf(names[d], ROLE)])) as Record<Domain, string>, (u) => createDb(u, 2));
    try {
      const ok = createRouterDb(appDbs, true);
      assert.ok((await ok.query(`SELECT count(*)::int AS n FROM leads`)).rows[0].n >= 0);
      assert.ok((await ok.query(`SELECT count(*)::int AS n FROM cash_receipts`)).rows[0].n >= 0);
    } finally { await appDbs.end(); }
  } finally { for (const d of DOMAINS) await app[d].end(); }
});

test('the runtime role: exactly production\'s grants on what a database holds, nothing on the rest, nothing administrative', async () => {
  const grants = readFileSync(RUNTIME_GRANTS_FILE, 'utf8');
  // the GRANT DELETE list only (the first FOREACH array); main's 124 adds a REVOKE DELETE list after it in the same block
  const grantList = grants.split('FOREACH t IN ARRAY')[1].split('LOOP')[0];
  const deletable = new Set([...grantList.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]).filter((t) => TABLE_DOMAIN.has(t)));
  assert.ok(deletable.has('leads') && deletable.has('notifications') && deletable.size >= 27, 'the DELETE list is read from the roles file');
  const hidden = new Set(['archived_rows', 'archive_restores', 'split_soft_refs', 'split_copy_log']);
  const readOnly = new Set(['split_placements', 'split_identity']);
  for (const d of DOMAINS) {
    const rows = (await targets[d].query<{ t: string; s: boolean; i: boolean; u: boolean; del: boolean; other: boolean }>(
      `SELECT c.relname AS t, has_table_privilege($1, c.oid, 'SELECT') AS s, has_table_privilege($1, c.oid, 'INSERT') AS i,
              has_table_privilege($1, c.oid, 'UPDATE') AS u, has_table_privilege($1, c.oid, 'DELETE') AS del,
              has_table_privilege($1, c.oid, 'TRUNCATE') OR has_table_privilege($1, c.oid, 'REFERENCES') OR has_table_privilege($1, c.oid, 'TRIGGER') AS other
         FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p', 'v')`, [ROLE])).rows;
    assert.ok(rows.length > 140, `${d}: tables`);
    for (const r of rows) {
      const where = `${d}.${r.t}`;
      assert.equal(r.other, false, `${where}: no TRUNCATE / REFERENCES / TRIGGER`);
      const absent = TABLE_DOMAIN.has(r.t) && placement(r.t, d) === 'absent';
      if (absent || hidden.has(r.t)) { assert.deepEqual([r.s, r.i, r.u, r.del], [false, false, false, false], `${where}: nothing`); continue; }
      if (readOnly.has(r.t)) { assert.deepEqual([r.s, r.i, r.u, r.del], [true, false, false, false], `${where}: read-only`); continue; }
      assert.equal(r.s && r.i, true, `${where}: SELECT, INSERT`);
      assert.equal(r.u, r.t !== 'audit_log', `${where}: UPDATE (never audit_log)`);
      // a read-only copy: the relay deletes there as the runtime role (rows its owner no longer has); the copy's guard
      // refuses any other write — checked below as the role itself
      const replica = TABLE_DOMAIN.has(r.t) && placement(r.t, d) === 'replica';
      assert.equal(r.del, deletable.has(r.t) || replica, `${where}: DELETE only on the API's list and on the copies`);
    }
    const role = (await targets[d].query(`SELECT rolsuper OR rolcreatedb OR rolcreaterole OR rolbypassrls OR rolreplication AS admin FROM pg_roles WHERE rolname = $1`, [ROLE])).rows[0];
    assert.equal(role.admin, false, `${d}: no administrative attribute`);
    assert.equal((await targets[d].query(`SELECT has_schema_privilege($1, 'public', 'CREATE') AS c`, [ROLE])).rows[0].c, false, `${d}: no CREATE in public`);
  }
  // and as the role itself: the identity cannot be rewritten, a table off the DELETE list cannot be emptied
  const fin = createDb(urlOf(names.finance, ROLE), 1);
  try {
    await assert.rejects(fin.query(`UPDATE split_identity SET domain = 'crm'`), /permission denied for table split_identity/);
    await assert.rejects(fin.query(`DELETE FROM cash_receipts WHERE false`), /permission denied for table cash_receipts/);
    // DELETE is granted on a copy for the relay only: outside a relay transaction the guard refuses it
    await assert.rejects(fin.query(`DELETE FROM employees WHERE false`), /replica_read_only/);
    await assert.rejects(fin.query(`UPDATE audit_log SET action = action WHERE false`), /permission denied for table audit_log/);
    await assert.rejects(fin.query(`CREATE TABLE public.probe (x int)`), /permission denied for schema public/);
  } finally { await fin.end(); }
});

test('the router: a statement or transaction needing two databases is refused, never answered from one of them', async () => {
  // the parser sees comma joins, USING, quoted / schema-qualified names, and not names inside strings or comments
  assert.deepEqual(tableRefs(`SELECT * FROM leads l, cash_receipts r WHERE r.lead_id = l.id`).map((x) => x.table).sort(), ['cash_receipts', 'leads']);
  assert.deepEqual(tableRefs(`DELETE FROM lead_notes n USING "public"."cash_expenses" x WHERE n.id = x.id`).map((x) => x.table).sort(), ['cash_expenses', 'lead_notes']);
  assert.deepEqual(tableRefs(`SELECT 'FROM cash_receipts' AS s FROM leads -- JOIN cash_expenses`).map((x) => x.table), ['leads']);
  assert.deepEqual(route(`SELECT * FROM leads l, cash_receipts r`).domains.sort(), ['crm', 'finance']);
  await assert.rejects(router.query(`SELECT count(*) FROM leads l, cash_receipts r WHERE r.lead_id = l.id`), CrossDatabaseError);
  await assert.rejects(router.query(`SELECT count(*) FROM leads WHERE id IN (SELECT lead_id FROM cash_receipts)`), CrossDatabaseError);
  // a transaction that wrote in crm cannot move to finance (its write and the next statement would be two commits)
  await assert.rejects(router.tx(async (q) => {
    await q.query(`UPDATE leads SET notes = notes WHERE false`);
    await q.query(`UPDATE cash_receipts SET notes = notes WHERE false`);
  }), CrossDatabaseError);
  // a lock on a copy, then the owner's table: refused (the lock would have been on the wrong database)
  await assert.rejects(router.tx(async (q) => {
    await q.query(`SELECT id FROM ex_units LIMIT 1 FOR UPDATE`);
    await q.query(`UPDATE cash_receipts SET notes = notes WHERE false`);
  }), CrossDatabaseError);
});

test('the database side: no trigger or function in any of the four needs a table that database lacks (accepted ones listed)', async () => {
  for (const d of DOMAINS) {
    const found = audit(await readCatalogue(targets[d]), d);
    const open = found.filter((f) => !acceptedReason(f));
    assert.deepEqual(open, [], `${d}: ${JSON.stringify(open, null, 1)}`);
  }
  // finance: 116's trigger that wrote realestate's tables is replaced by the forward through the outbox
  const tg = (await targets.finance.query(`SELECT tgname FROM pg_trigger WHERE tgrelid = 'ex_units'::regclass AND NOT tgisinternal`)).rows.map((r) => r.tgname);
  assert.ok(!tg.includes('va_deal_changed') && tg.includes('aa_split_va_deal_forward'), tg.join());
  // realestate keeps its own 116 triggers (inventory, projects, listings)
  const re = (await targets.realestate.query(`SELECT tgname FROM pg_trigger WHERE tgrelid = 'ex_inventory'::regclass AND NOT tgisinternal`)).rows.map((r) => r.tgname);
  assert.ok(re.includes('va_inventory_changed'));
});

test('R2: a file record lives in the database of its category; another category is refused there; reads find it', async () => {
  const pdf = Buffer.concat([Buffer.from('%PDF-1.4 '), Buffer.alloc(200, 5)]);
  const leadFile = await storeFile(router, { category: 'lead_attachment', bytes: pdf, mime: 'application/pdf', name: 'a.pdf', createdBy: null });
  const receipt = await storeFile(router, { category: 'receipt_attachment', bytes: pdf, mime: 'application/pdf', name: 'r.pdf', createdBy: null });
  const selfie = await storeFile(router, { category: 'attendance_selfie', bytes: Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(50, 1)]), mime: 'image/jpeg', name: 's.jpg', createdBy: null });
  const where = async (id: string) => {
    const out: Domain[] = [];
    for (const d of DOMAINS) if ((await targets[d].query(`SELECT 1 FROM file_objects WHERE id = $1`, [id])).rowCount) out.push(d);
    return out;
  };
  assert.deepEqual(await where(leadFile!), ['crm']);
  assert.deepEqual(await where(receipt!), ['finance']);
  assert.deepEqual(await where(selfie!), ['core']);
  assert.equal(fileDomain('listing_photo'), 'realestate');
  assert.equal(Object.keys(FILE_DOMAIN).length, 19, '16 + wallet_attachment, form_image, doc_image (125)');
  assert.equal(fileDomain('wallet_attachment'), 'core', 'with its table (wallet_attachments is core)');
  // read back through the router from its own database (SHA-256 checked by readFileBytes)
  assert.deepEqual(await readFileBytes(router, null, leadFile, 'lead_attachment'), pdf);
  // the wrong category for the id: not this row's file
  await assert.rejects(readFileBytes(router, null, leadFile, 'receipt_attachment'), /Not found/);
  // a record of another category written straight into a database is refused there
  await assert.rejects(targets.finance.query(`INSERT INTO file_objects (client_ref, bucket, object_key, category, original_name, mime, size_bytes, sha256, upload_expires_at)
      VALUES (gen_random_uuid(), 'b', 'k/x', 'lead_attachment', 'x', 'application/pdf', 1, repeat('a', 64), now())`), /file_not_in_this_database: lead_attachment/);
  // a row links its file in the same database and transaction (091's ref_count), in crm
  const lead = (await router.query(`INSERT INTO leads (full_name, phone, phone_norm) VALUES ('عميل ملف', '01055550000', '01055550000') RETURNING id`)).rows[0].id;
  await router.query(`INSERT INTO lead_attachments (lead_id, file_name, mime, size_bytes, data_file_id) VALUES ($1, 'a.pdf', 'application/pdf', $2, $3)`, [lead, pdf.length, leadFile]);
  assert.equal((await targets.crm.query(`SELECT ref_count FROM file_objects WHERE id = $1`, [leadFile])).rows[0].ref_count, 1);
  // health sums the four
  const hl = await fileHealth(router) as any;
  assert.equal(hl.counts.linked, 1);
});

test('Value Aqar (116): reservations in finance give realestate the same feed as one database', async () => {
  await dealSequence(h.db, 'single-1', 'S');            // the single database (116's own trigger)
  await dealSequence(router, 'split-1', 'X');           // the four (forward → outbox → realestate)
  const one = await feed(h.db, 'single-1'), four = await feed(targets.realestate, 'split-1');
  assert.deepEqual(one.map((x) => x.state), ['reserved', 'available', 'reserved', 'sold', 'available']);
  assert.deepEqual(four, one);
  assert.equal((await targets.finance.query(`SELECT count(*)::int AS n FROM outbox WHERE pending <> '{}'`)).rows[0].n, 0, 'everything delivered');
  // the inbox makes delivery exactly-once: the same command applied again changes nothing
  const ev = (await targets.finance.query(`SELECT id, payload FROM outbox WHERE kind = 'command' AND payload ->> 'name' = 'valueaqar.unit_deal' ORDER BY id DESC LIMIT 1`)).rows[0];
  assert.ok(ev);
  assert.ok((await targets.realestate.query(`SELECT 1 FROM inbox_processed WHERE source = 'finance' AND outbox_id = $1`, [ev.id])).rowCount === 1);
  // delivered a second time (as after a relay crash between the apply and the outbox update): applied once only
  await targets.finance.query(`UPDATE outbox SET pending = '{realestate}', delivered_at = NULL WHERE id = $1`, [ev.id]);
  await drainAll(dbs, (q, n) => notify(q, n as any));
  assert.deepEqual(await feed(targets.realestate, 'split-1'), one, 'no duplicate change');
  assert.equal((await targets.finance.query(`SELECT pending FROM outbox WHERE id = $1`, [ev.id])).rows[0].pending.length, 0);
});

test('pools: 1 connection per database is enough — a transaction never waits for a second connection of its own database', async () => {
  assert.equal(poolMax({}, 1), 10, 'one database: as before');
  assert.equal(poolMax({}, 4), 5, 'the split: 4 × 5 = 20 per instance');
  assert.equal(poolMax({ DB_POOL_MAX: '3' }, 4), 3);
  const tiny = createDbs(Object.fromEntries(DOMAINS.map((d) => [d, urlOf(names[d])])) as Record<Domain, string>, (u) => createDb(u, 1));
  const r = createRouterDb(tiny, true, { leastPrivilege: false });
  const touch = defineCommand<{ id: string }>('test.guards_touch_lead', 'crm', async (q, { id }) => {
    await q.query(`UPDATE leads SET notes = coalesce(notes, '') || '.' WHERE id = $1`, [id]);
  });
  const lead = (await r.query(`SELECT id FROM leads LIMIT 1`)).rows[0].id;
  try {
    // 6 at once: each locks a finance row, reads crm beside it, sends a command to crm, commits; the relay follows
    const run = () => r.tx(async (q) => {
      await q.query(`SELECT id FROM cash_receipts LIMIT 1 FOR UPDATE`);
      await sideRead(q, `SELECT full_name FROM leads WHERE id = $1`, [lead]);
      await touch(q, { id: lead });
    });
    const all = Promise.all(Array.from({ length: 6 }, run));
    const timeout = new Promise((_, no) => setTimeout(() => no(new Error('pool deadlock: waited 20 s')), 20_000));
    await Promise.race([all, timeout]);
    assert.ok(((await targets.crm.query(`SELECT notes FROM leads WHERE id = $1`, [lead])).rows[0].notes ?? '').endsWith('......'));
  } finally { await tiny.end(); }
});

test('the relay: a command that fails holds back the later ones (in order); once it succeeds both apply, once', async () => {
  let broken = true;
  const first = defineCommand<{ id: string }>('test.guards_first', 'crm', async (q, { id }) => {
    if (broken) throw new Error('crm said no');
    await q.query(`UPDATE leads SET notes = coalesce(notes, '') || 'A' WHERE id = $1`, [id]);
  });
  const second = defineCommand<{ id: string }>('test.guards_second', 'crm', async (q, { id }) => {
    await q.query(`UPDATE leads SET notes = coalesce(notes, '') || 'B' WHERE id = $1`, [id]);
  });
  const lead = (await router.query(`INSERT INTO leads (full_name, phone, phone_norm, notes) VALUES ('ترتيب', '01066660000', '01066660000', '') RETURNING id`)).rows[0].id;
  await router.tx(async (q) => {
    await q.query(`SELECT id FROM cash_receipts LIMIT 1 FOR UPDATE`);   // a finance transaction
    await first(q, { id: lead });
    await second(q, { id: lead });
  });
  const notes = async () => (await targets.crm.query(`SELECT notes FROM leads WHERE id = $1`, [lead])).rows[0].notes;
  assert.equal(await notes(), '', 'neither applied: the second waits for the first');
  const errs = (await targets.finance.query(`SELECT last_error FROM outbox WHERE delivered_at IS NULL AND payload ->> 'name' LIKE 'test.guards_%' ORDER BY id`)).rows.map((r) => r.last_error);
  assert.match(errs[0], /crm said no/);
  assert.match(errs[1], /waiting for #\d+/);
  broken = false;
  await drainAll(dbs, (q, n) => notify(q, n as any));
  assert.equal(await notes(), 'AB', 'in order, once each');
  await drainAll(dbs, (q, n) => notify(q, n as any));
  assert.equal(await notes(), 'AB');
});
