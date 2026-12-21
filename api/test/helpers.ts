import { createServer, type Server } from 'node:http';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { createDb, type Db, type Q } from '../src/db.ts';
import { migrate } from '../src/migrate-core.ts';
import { buildRouter } from '../src/app.ts';
import { createHandler } from '../src/http/router.ts';
import { hashPassword } from '../src/auth/password.ts';
import { traceDb } from '../src/lib/domain-trace.ts';
import { fileStorageChosenForTests, setFileStorageForTests } from '../src/lib/files.ts';
import { fakeR2, type FakeR2 } from './fake-r2.ts';
import { createDbs, type Dbs } from '../src/db-split.ts';
import { createRouterDb } from '../src/db-router.ts';
import { DOMAINS, type Domain } from '../src/db-domains.ts';
import { prepare as splitPrepare, copy as splitCopy } from '../src/split/tool.ts';
import { pinTo } from '../src/split/outbox.ts';

/**
 * Every test file gets its own real PostgreSQL database, cloned from a migrated template.
 * TEST_PG_URL must point at a server where the user may CREATE DATABASE (never production).
 */
const ADMIN_URL = process.env.TEST_PG_URL ?? 'postgres://postgres:dev@127.0.0.1:5433/postgres';
import { readdirSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { MIGRATIONS_DIR } from '../src/migrate-core.ts';
// template name changes whenever a migration changes, so a stale template is never reused
/**
 * TEST_EXTRA_MIGRATIONS (optional, comma-separated file names of db/proposed): applied to the template after
 * db/migrations — runs the WHOLE suite on top of a prepared migration (e.g. 105 archive-instead-of-delete) without
 * moving it into db/migrations. Part of the template name, so templates with and without it never mix.
 */
const PROPOSED_DIR = join(MIGRATIONS_DIR, '..', 'proposed');
export const EXTRA_MIGRATIONS = (process.env.TEST_EXTRA_MIGRATIONS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
/**
 * R2-only file storage (owner policy 2026-12-12): the default test database has the file schema — 091 (applied by the
 * R2 release), the proposed 125 (the references the R2-only code needs) and 126 (the database itself refuses file
 * content in Postgres: the whole suite proves no route writes any) — and an in-memory R2 behind the real signed client
 * (fake-r2.ts), because an upload without R2 is refused (503), never written to Postgres.
 */
export const R2_ONLY_MIGRATIONS = ['125_r2_only_refs.sql', '126_r2_only_enforce.sql'];
/**
 * Two templates. 'current' (the default): production as it is now — every file of db/migrations, then the R2-only
 * references (125). 'pre' (harness(…, { preRelease: true })): production before the 2026-11-23 release, for the suites
 * that apply those releases themselves; it has no file storage (091 needs 088), so an upload there is refused (503).
 */
type Shape = 'current' | 'pre';
const tplName = (shape: Shape) => 'hr_tpl_' + createHash('sha256').update(shape + '|' + readdirSync(MIGRATIONS_DIR).sort()
  .map((f) => f + readFileSync(join(MIGRATIONS_DIR, f), 'utf8'))
  .concat([...(shape === 'current' ? R2_ONLY_MIGRATIONS : []), ...EXTRA_MIGRATIONS].map((f) => 'proposed:' + f + readFileSync(join(PROPOSED_DIR, f), 'utf8'))).join('|')).digest('hex').slice(0, 10);
const TEMPLATES: Record<Shape, string> = { current: tplName('current'), pre: tplName('pre') };
/** 125 on a database that has 091 (a suite's own pre-release database without 091 stays as it is) */
async function applyR2Only(db: Db) {
  if (!(await db.query(`SELECT to_regclass('public.file_objects') IS NOT NULL AS ok`)).rows[0].ok) return;
  for (const f of R2_ONLY_MIGRATIONS) await db.query(readFileSync(join(PROPOSED_DIR, f), 'utf8'));
}

async function admin<T>(fn: (c: InstanceType<typeof pg.Pool>) => Promise<T>, url = ADMIN_URL): Promise<T> {
  const p = new pg.Pool({ connectionString: url, max: 1 });
  try { return await fn(p); } finally { await p.end(); }
}

/**
 * CREATE DATABASE (… TEMPLATE t): on Neon the compute's own agent may hold a short session on a database just created,
 * so a clone of it is refused for a moment (55006) — retried for up to 2 minutes; anywhere else the first try succeeds.
 * (The Neon templates also refuse new connections once built: ALLOW_CONNECTIONS false.)
 */
async function createDatabase(name: string, template?: string, url = ADMIN_URL) {
  for (let i = 0; ; i++) {
    try { await admin((p) => p.query(`CREATE DATABASE ${name}${template ? ` TEMPLATE ${template}` : ''}`), url); return; }
    catch (e: any) { if (e?.code !== '55006' || i >= 120) throw e; await new Promise((r) => setTimeout(r, 1000)); }
  }
}

/**
 * TEST_SPLIT_PG_URL_CRM / _FINANCE / _REALESTATE (optional, TEST_SPLIT=1 only): that domain's database on its own server —
 * the Neon run puts the four on the four Neon test projects, as the split runs (core stays on TEST_PG_URL). Without them
 * all four are on TEST_PG_URL, as before.
 */
const SPLIT_ADMIN = Object.fromEntries(DOMAINS.map((d) => [d, d === 'core' ? ADMIN_URL
  : (process.env[`TEST_SPLIT_PG_URL_${d.toUpperCase()}`] || ADMIN_URL)])) as Record<Domain, string>;
const REMOTE_SPLIT = DOMAINS.some((d) => SPLIT_ADMIN[d] !== ADMIN_URL);
/**
 * The template with no rows, on one server (REMOTE_SPLIT): built once per server (an advisory lock across test files).
 * No superuser there (Neon refuses session_replication_role), so the user triggers are switched off for the TRUNCATE
 * by the owner instead — the clones then need no emptying.
 */
const emptyReady = new Map<string, Promise<string>>();
function emptyTemplate(url: string, shape: Shape): Promise<string> {
  const name = TEMPLATES[shape] + '_e', key = url + '|' + name;
  if (!emptyReady.has(key)) emptyReady.set(key, (async () => {
    const p = new pg.Pool({ connectionString: url, max: 1 });
    const c = await p.connect();
    try {
      await c.query(`SELECT pg_advisory_lock(424243)`);
      if (!(await c.query(`SELECT 1 FROM pg_database WHERE datname = $1`, [name])).rowCount) {
        await createDatabase(name, undefined, url);
        const u = new URL(url); u.pathname = '/' + name;
        const db = createDb(u.toString());
        try {
          if (shape === 'current') { await migrate(db, MIGRATIONS_DIR); await applyR2Only(db); }
          else await migrate(db, MIGRATIONS_DIR, { skip: (f) => PRE_RELEASE.includes(f) });
          for (const f of EXTRA_MIGRATIONS) await db.query(readFileSync(join(PROPOSED_DIR, f), 'utf8'));
          await db.tx(async (q) => {
            const ts = (await q.query(`SELECT quote_ident(tablename) AS t FROM pg_tables WHERE schemaname = 'public'
              AND tablename NOT IN ('schema_migrations', 'schema_migration_rollbacks')`)).rows.map((r: any) => r.t);
            for (const t of ts) await q.query(`ALTER TABLE ${t} DISABLE TRIGGER USER`);
            if (ts.length) await q.query(`TRUNCATE ${ts.join(', ')} CASCADE`);
            for (const t of ts) await q.query(`ALTER TABLE ${t} ENABLE TRIGGER USER`);
          });
        } catch (e) {
          await db.end().catch(() => {});
          await c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
          throw e;
        } finally { await db.end().catch(() => {}); }
        // nothing connects to it again (Neon's own agent included), so a clone never finds it busy
        await c.query(`ALTER DATABASE ${name} WITH ALLOW_CONNECTIONS false`);
      }
      await c.query(`SELECT pg_advisory_unlock(424243)`);
    } finally { c.release(); await p.end(); }
    return name;
  })());
  return emptyReady.get(key)!;
}

const templateReady: Partial<Record<Shape, Promise<void>>> = {};
async function ensureTemplate(shape: Shape) {
  const TEMPLATE = TEMPLATES[shape];
  templateReady[shape] ??= (async () => {
    const p = new pg.Pool({ connectionString: ADMIN_URL, max: 1 });
    const c = await p.connect();
    try {
      await c.query(`SELECT pg_advisory_lock(424242)`);
      const exists = await c.query(`SELECT 1 FROM pg_database WHERE datname = $1`, [TEMPLATE]);
      if (!exists.rowCount) {
        await c.query(`CREATE DATABASE ${TEMPLATE}`);
        const u = new URL(ADMIN_URL); u.pathname = '/' + TEMPLATE;
        const db = createDb(u.toString());
        try {
          if (shape === 'current') {
            await migrate(db, MIGRATIONS_DIR);
            await applyR2Only(db);
          } else {
            // the suites that test 066 / 083–087 apply them themselves (release-migrations.test.ts runs the whole
            // db/migrations the way the deploy does)
            await migrate(db, MIGRATIONS_DIR, { skip: (f) => PRE_RELEASE.includes(f) });
          }
          // most suites create employees without files; the documents suite turns this back on
          await db.query(`UPDATE company_settings SET require_employee_documents = false, gps_required = false,
            payroll_auto_deductions = false, deduction_mode = 'per_minute'`); // suites that test the office check turn it on
          for (const f of EXTRA_MIGRATIONS) await db.query(readFileSync(join(PROPOSED_DIR, f), 'utf8'));
        } catch (e) {
          // never leave a half-built template behind (the next run would reuse it)
          await db.end().catch(() => {});
          await c.query(`DROP DATABASE IF EXISTS ${TEMPLATE}`);
          throw e;
        } finally { await db.end().catch(() => {}); }
        if (REMOTE_SPLIT) await c.query(`ALTER DATABASE ${TEMPLATE} WITH ALLOW_CONNECTIONS false`);
      }
      await c.query(`SELECT pg_advisory_unlock(424242)`);
    } finally { c.release(); await p.end(); }
  })();
  return templateReady[shape];
}

/** the migrations the 2026-11-23 release moved from db/proposed into db/migrations (each also stays in db/proposed) */
export const RELEASE_2026_11_23 = ['066_fine_grained_permissions.sql', '083_financial_year_closing.sql', '084_marketing_company_payment_otp.sql',
  '085_financial_integrity.sql', '086_expense_classification.sql', '087_brokerage_deals.sql',
  '088_brokerage_listings.sql', '089_brokerage_deal_lead.sql'];
/** the R2 release (owner-approved D1 / D3 / D4, 2026-11-25): file storage (needs 088) */
export const RELEASE_R2 = ['091_r2_file_objects.sql'];
/** the brokerage commission handover (owner request 2026-11-25): not in the template either; suites apply it */
export const RELEASE_HANDOVER = ['090_brokerage_handover.sql'];
/** the shift attendance policies (PR #22, production 2026-11-26): not in the template either; suites apply it */
export const RELEASE_094 = ['094_shift_attendance_policies.sql'];
/** the Value Aqar import (112: brokerage_listings.external_ref, partner_agent_links) needs 088, which the template leaves out */
export const RELEASE_112 = ['112_valueaqar_listings_agents.sql'];
/** what the 'pre' template leaves out (production before the 2026-11-23 release) */
export const PRE_RELEASE = [...RELEASE_2026_11_23, ...RELEASE_R2, ...RELEASE_HANDOVER, ...RELEASE_094, ...RELEASE_112];

/** the migrations 091 (file storage) needs and 091 itself, in the runner's order: 087 → 088 → 091 */
export const FILE_STORAGE_CHAIN = ['087_brokerage_deals.sql', '088_brokerage_listings.sql', ...RELEASE_R2];
/**
 * A 'pre' database (preRelease) that must take uploads: the file storage only (087 → 088 → 091 through the real runner,
 * recorded in schema_migrations, then 125). R2-only: without it an upload is refused (503) — never stored in Postgres.
 */
export async function installFileStorage(h: { db: Db }, chain: string[] = FILE_STORAGE_CHAIN) {
  await migrate(h.db, MIGRATIONS_DIR, { skip: (f) => !chain.includes(f) });
  await applyR2Only(h.db);
}

/**
 * Test fixtures only: rows AS PRODUCTION HOLDS THEM from before R2-only (bytes inline, images embedded in HTML) — the
 * R2-only triggers of 126 are lifted for [fn] on the admin connection, then put back whatever happens. Never in the API.
 */
export async function legacyRows<T>(h: { db: Db }, fn: (q: Q) => Promise<T>): Promise<T> {
  return h.db.tx(async (q) => {
    const trg = (await q.query(`SELECT g.tgname, c.relname FROM pg_trigger g JOIN pg_class c ON c.oid = g.tgrelid
      WHERE NOT g.tgisinternal AND g.tgfoid = to_regproc('r2_only_refuse')`)).rows as { tgname: string; relname: string }[];
    for (const t of trg) await q.query(`ALTER TABLE "${t.relname}" DISABLE TRIGGER "${t.tgname}"`);
    const out = await fn(q);
    for (const t of trg) await q.query(`ALTER TABLE "${t.relname}" ENABLE TRIGGER "${t.tgname}"`);
    return out;
  });
}

/**
 * Test fixtures only: payroll sheets AS PRODUCTION HOLDS THEM from before 093 (an approved sheet and its lines written
 * directly, as older versions did) — the 093 guards are lifted for this one statement on the admin connection, then
 * put back. Never in the API.
 */
export async function legacySheet(h: { db: Db }, sql: string, params: unknown[] = []) {
  return h.db.tx(async (q) => {
    const trg = (await q.query(`SELECT g.tgname, c.relname FROM pg_trigger g JOIN pg_class c ON c.oid = g.tgrelid
      WHERE NOT g.tgisinternal AND g.tgname IN ('payroll_batches_guard', 'payroll_batch_lines_guard')`)).rows as { tgname: string; relname: string }[];
    for (const t of trg) await q.query(`ALTER TABLE "${t.relname}" DISABLE TRIGGER "${t.tgname}"`);
    const out = await q.query(sql, params);
    for (const t of trg) await q.query(`ALTER TABLE "${t.relname}" ENABLE TRIGGER "${t.tgname}"`);
    return out;
  });
}

export interface Harness {
  db: Db; base: string; now: { value: Date }; server: Server; dbName: string;
  /** the in-memory R2 the harness installed (null when the suite chose its own storage) */
  r2: FakeR2 | null;
  /** the four databases (split harness only): direct connections, for checks of where a row physically is */
  split?: Dbs;
  call: (token: string | null, method: string, path: string, body?: unknown, extra?: Record<string, string>) => Promise<{ status: number; body: any; headers: Headers; raw: Buffer }>;
  login: (identifier: string, password: string) => Promise<string>;
  close: () => Promise<void>;
}

/**
 * opts.migrationsExcept (optional): instead of the shared template, a fresh database with EVERY file of db/migrations
 * applied in the runner's own order except the named ones — e.g. production's state before a release
 * (data-reset-092-compat.test.ts: everything up to 091, not 092). Same settings as the template. Default: the template.
 * opts.preRelease: the 'pre' template (production before the 2026-11-23 release, no file storage).
 */
export async function harness(startIso = '2026-03-10T08:00:00Z', opts: { migrationsExcept?: string[]; preRelease?: boolean; split?: boolean } = {}): Promise<Harness> {
  const dbName = 'hr_t_' + randomBytes(6).toString('hex');
  const u = new URL(ADMIN_URL); u.pathname = '/' + dbName;
  let db: Db;
  if (opts.migrationsExcept) {
    const except = opts.migrationsExcept;
    await admin((p) => p.query(`CREATE DATABASE ${dbName}`));
    db = createDb(u.toString());
    await migrate(db, MIGRATIONS_DIR, { skip: (f) => except.includes(f) });
    await applyR2Only(db);
    await db.query(`UPDATE company_settings SET require_employee_documents = false, gps_required = false,
      payroll_auto_deductions = false, deduction_mode = 'per_minute'`);
    // the same prepared migrations as the template (the whole suite runs on top of them, these suites included)
    for (const f of EXTRA_MIGRATIONS) await db.query(readFileSync(join(PROPOSED_DIR, f), 'utf8'));
  } else {
    const shape: Shape = opts.preRelease ? 'pre' : 'current';
    await ensureTemplate(shape);
    await createDatabase(dbName, TEMPLATES[shape]);
    db = createDb(u.toString());
  }
  // TEST_SPLIT=1: the same suite on the 4-database split — four clones of the template emptied, «prepare» (the real
  // layouts), «copy» from this database, then the API and h.db go through the split router (SPLIT_ENABLED as in staging)
  let split: { dbs: Dbs; names: [string, string][] } | null = null;
  if (opts.split || process.env.TEST_SPLIT === '1') {
    if (opts.migrationsExcept) throw new Error('TEST_SPLIT=1 needs the template (no migrationsExcept)');
    split = await splitOf(db, dbName, opts.preRelease ? 'pre' : 'current');
    db = createRouterDb(split.dbs, true, { leastPrivilege: false });
  }
  const now = { value: new Date(startIso) };
  // R2-only: the in-memory R2 unless the suite chose its storage itself (setFileStorageForTests before or after this)
  let r2: FakeR2 | null = null;
  if (!fileStorageChosenForTests()) { r2 = fakeR2(); setFileStorageForTests(r2.client); }
  // TEST_APP_ROLE=1: the API under test connects as a least-privilege runtime role (the production valunivo_app grants,
  // WITHOUT CREATE); test setup / assertions keep the admin connection (h.db)
  const appDb = process.env.TEST_APP_ROLE === '1' && !split ? await appRoleDb(dbName) : null;
  // TEST_DOMAIN_TRACE=<file>: records which of the 4 databases each statement / transaction of the API touches
  const apiDb = process.env.TEST_DOMAIN_TRACE ? traceDb(appDb ?? db, process.env.TEST_DOMAIN_TRACE) : (appDb ?? db);
  const router = buildRouter({ db: apiDb, clock: () => now.value });
  const server = createServer(createHandler(router, { corsOrigins: ['http://ok.test'], log: (o) => console.error(o) }));
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', () => res()));
  const port = (server.address() as any).port;
  const base = `http://127.0.0.1:${port}`;
  const call = async (token: string | null, method: string, path: string, body?: unknown, extra: Record<string, string> = {}) => {
    const headers: Record<string, string> = { ...extra };
    if (token) headers.authorization = `Bearer ${token}`;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const raw = Buffer.from(await res.arrayBuffer());
    let parsed: any = null;
    if ((res.headers.get('content-type') ?? '').includes('json')) parsed = JSON.parse(raw.toString('utf8'));
    return { status: res.status, body: parsed, headers: res.headers, raw };
  };
  const login = async (identifier: string, password: string) => {
    const r = await call(null, 'POST', '/auth/login', { identifier, password, deviceId: dev(identifier) });
    if (r.status !== 200) throw new Error(`login ${identifier} failed: ${r.status} ${JSON.stringify(r.body)}`);
    return r.body.token as string;
  };
  return {
    db, base, now, server, dbName, call, login, r2, split: split?.dbs,
    close: async () => {
      await new Promise<void>((res) => server.close(() => res()));
      await db.end();   // split: the router's end() closes the four pools
      await appDb?.end();
      if (split) { for (const [n, url] of split.names) await admin((p) => p.query(`DROP DATABASE IF EXISTS ${n} WITH (FORCE)`), url); }
      await admin((p) => p.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`));
    },
  };
}

/**
 * A statement in one domain's database (TEST_SPLIT=1: a per-database table such as action_otps or audit_log, or DDL a
 * test puts next to that domain's table, is otherwise placed on core). One database: just the statement.
 */
export function inDomain(h: { db: Db }, d: Domain, sql: string, v?: unknown[]) {
  return h.db.tx(async (q) => { await pinTo(q, d); return q.query(sql, v); });
}

/** four empty clones of the template, prepared and filled from `source` exactly as the Neon drill does (prepare → copy) */
async function splitOf(source: Db, dbName: string, shape: Shape): Promise<{ dbs: Dbs; names: [string, string][] }> {
  // the runtime role is not created here (split-guards.test.ts owns it, with a login, in parallel): «prepare» skips its grants
  const urls = {} as Record<Domain, string>; const targets = {} as Record<Domain, Db>; const names: [string, string][] = [];
  for (const d of DOMAINS) {
    const n = `${dbName}_${d}`, server = SPLIT_ADMIN[d]; names.push([n, server]);
    await createDatabase(n, REMOTE_SPLIT ? await emptyTemplate(server, shape) : TEMPLATES[shape], server);
    const u = new URL(server); u.pathname = '/' + n; urls[d] = u.toString(); targets[d] = createDb(urls[d], 2);
    if (REMOTE_SPLIT) continue;   // cloned from the empty template
    // a fresh clone: the template's rows go (the copy brings the source's); its own triggers stay out of the way
    await targets[d].tx(async (q) => {
      await q.query(`SET LOCAL session_replication_role = replica`);
      const ts = (await q.query(`SELECT quote_ident(tablename) AS t FROM pg_tables WHERE schemaname = 'public'
        AND tablename NOT IN ('schema_migrations', 'schema_migration_rollbacks')`)).rows.map((r: any) => r.t);
      if (ts.length) await q.query(`TRUNCATE ${ts.join(', ')} CASCADE`);
    });
  }
  try { await splitPrepare(targets); await splitCopy(source, targets); } finally { for (const d of DOMAINS) await targets[d].end(); }
  await source.end();
  return { dbs: createDbs(urls, (u) => createDb(u, 4)), names };
}

/** the tables the API itself deletes from (src/** "DELETE FROM …"): the only DELETE grants the runtime role gets */
export const RUNTIME_DELETE_TABLES = ['web_push_subscriptions', 'role_permissions', 'push_tokens', 'holidays', 'employee_permissions',
  'employee_documents', 'notifications', 'employee_devices', 'deals', 'tracking_pings', 'payroll_batch_lines', 'meta_pages',
  'marketing_company_files', 'lead_targets', 'lead_routes', 'lead_attachments', 'ex_unit_files', 'evaluations', 'attendance_selfies',
  // proposed 086 (expense groups / categories): granted once the table exists — as db/roles/valunivo_app_least_privilege.sql
  'expense_group_categories',
  // «إنجاز» a repeated lead (leads.ts duplicate-resolve): the repeat — or the original — goes with its own records
  'leads', 'lead_actions', 'lead_checkins', 'lead_logs', 'lead_referrals', 'lead_requests', 'lead_whatsapp',
  // a stopped WhatsApp business number deleted from its card (its conversations and media rows with it; 134 grants it)
  'whatsapp_numbers', 'whatsapp_conversations', 'whatsapp_media'];
  // (122's meta_project_assets / meta_ad_sets: no longer deleted from since 124 — no campaign builder, no project assets)
const APP_ROLE = 'va_app_test', APP_PW = 'app-role-test-only';
/** DELETE on the runtime tables that exist now (idempotent) — like rerunning the role script after a migration */
async function grantRuntimeDeletes(q: { query: (sql: string) => Promise<unknown> }) {
  for (const t of RUNTIME_DELETE_TABLES) await q.query(`DO $$ BEGIN IF to_regclass('public.${t}') IS NOT NULL THEN EXECUTE 'GRANT DELETE ON ${t} TO ${APP_ROLE}'; END IF; END $$`);
}
/** after a test applies a (proposed) migration: the runtime role gets the grants the role script gives in production */
export async function regrantAppRole(h: { db: Db }) {
  if (process.env.TEST_APP_ROLE === '1') await grantRuntimeDeletes(h.db);
}
async function appRoleDb(dbName: string): Promise<Db> {
  await admin(async (p) => {
    await p.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${APP_ROLE}') THEN
      CREATE ROLE ${APP_ROLE} LOGIN PASSWORD '${APP_PW}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS; END IF;
      -- test files run in parallel: another one may create the role between the check and the CREATE
      EXCEPTION WHEN unique_violation OR duplicate_object THEN NULL; END $$`);
  });
  const u = new URL(ADMIN_URL); u.pathname = '/' + dbName;
  const own = new pg.Pool({ connectionString: u.toString(), max: 1 });
  try {
    await own.query(`GRANT CONNECT ON DATABASE ${dbName} TO ${APP_ROLE}`);
    await own.query(`GRANT USAGE ON SCHEMA public TO ${APP_ROLE}`);
    await own.query(`REVOKE CREATE ON SCHEMA public FROM ${APP_ROLE}`);
    await own.query(`GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA public TO ${APP_ROLE}`);
    await own.query(`REVOKE UPDATE ON audit_log FROM ${APP_ROLE}`);
    await own.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${APP_ROLE}`);
    // as in production (ALTER DEFAULT PRIVILEGES FOR ROLE neondb_owner): tables the owner adds later are usable too
    await own.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE ON TABLES TO ${APP_ROLE}`);
    await own.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO ${APP_ROLE}`);
    await grantRuntimeDeletes(own);
  } finally { await own.end(); }
  const a = new URL(u.toString()); a.username = APP_ROLE; a.password = APP_PW;
  return createDb(a.toString());
}

export const PW = 'Passw0rd!x';
/** Stable fake device id per account (device binding is on by default). */
export const dev = (identifier: string) => `testdevice-${identifier.toUpperCase()}`.padEnd(16, '0');

/** Insert an employee directly (bootstrap) with a known password and no forced change. */
export async function insertEmployee(db: Db, f: { code: string; name?: string; role: string; jobTitle?: string; teamId?: string | null; managerId?: string | null; joining?: string }) {
  const hash = await hashPassword(PW);
  const r = await db.query(`INSERT INTO employees (code, full_name, role_key, job_title, team_id, sales_manager_id, joining_date, password_hash, must_change_password, device_lock)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,false,$3 <> 'owner') RETURNING id`,
    [f.code, f.name ?? f.code, f.role, f.jobTitle ?? '', f.teamId ?? null, f.managerId ?? null, f.joining ?? '2026-01-01', hash]);
  await db.query(`INSERT INTO leave_balances (employee_id, year) VALUES ($1, 2026)`, [r.rows[0].id]);
  return r.rows[0].id as string;
}

/** Standard cast: owner, HR, accountant, two sales managers with teams, three sales employees. */
export async function cast(h: Harness) {
  const owner = await insertEmployee(h.db, { code: 'OWNER', name: 'المالك', role: 'owner' });
  const hr = await insertEmployee(h.db, { code: 'HR1', name: 'مديرة الموارد البشرية', role: 'hr_manager' });
  const acc = await insertEmployee(h.db, { code: 'ACC1', name: 'المحاسب', role: 'accountant' });
  const sm1 = await insertEmployee(h.db, { code: 'SM1', name: 'مدير فريق أ', role: 'sales_manager', jobTitle: 'مدير مبيعات' });
  const sm2 = await insertEmployee(h.db, { code: 'SM2', name: 'مدير فريق ب', role: 'sales_manager', jobTitle: 'مدير مبيعات' });
  const teamA = (await h.db.query(`INSERT INTO teams (name, manager_id) VALUES ('فريق أ', $1) RETURNING id`, [sm1])).rows[0].id;
  const teamB = (await h.db.query(`INSERT INTO teams (name, manager_id) VALUES ('فريق ب', $1) RETURNING id`, [sm2])).rows[0].id;
  const e1 = await insertEmployee(h.db, { code: 'E1', name: 'موظف ١', role: 'sales_employee', jobTitle: 'مستشار عقاري', teamId: teamA });
  const e2 = await insertEmployee(h.db, { code: 'E2', name: 'موظف ٢', role: 'sales_employee', jobTitle: 'مستشار عقاري', teamId: teamA });
  const e3 = await insertEmployee(h.db, { code: 'E3', name: 'موظف ٣', role: 'sales_employee', jobTitle: 'مستشار عقاري', teamId: teamB });
  const solo = await insertEmployee(h.db, { code: 'SOLO', name: 'بدون مدير', role: 'sales_employee', jobTitle: 'مستشار عقاري' });
  const t: Record<string, string> = {};
  for (const [k, code] of [['owner', 'OWNER'], ['hr', 'HR1'], ['acc', 'ACC1'], ['sm1', 'SM1'], ['sm2', 'SM2'], ['e1', 'E1'], ['e2', 'E2'], ['e3', 'E3'], ['solo', 'SOLO']]) {
    t[k] = await h.login(code, PW);
  }
  return { ids: { owner, hr, acc, sm1, sm2, e1, e2, e3, solo, teamA, teamB }, t };
}

/**
 * F-1 (owner decision 2026-11-26): an advance / work expense is paid only against its approved request. A confirmed
 * request for a test payment (decided by `decidedBy`, e.g. the owner), month 'YYYY-MM'.
 */
export async function approvedRequest(h: { db: Db }, employeeId: string, kind: 'advance' | 'work_expense', amount: number, month: string, decidedBy: string) {
  return (await h.db.query(`INSERT INTO advance_requests (employee_id, kind, period, amount_egp, status, created_by, decided_by, decided_at)
                            VALUES ($1,$2,$3::date,$4,'confirmed',$1,$5,now()) RETURNING id`, [employeeId, kind, `${month}-01`, amount, decidedBy])).rows[0].id as string;
}

/**
 * A payment confirmed the way the app does it now (no more «تم الاستلام»): the recipient's app gets the 4-digit code,
 * the person who paid enters it. Returns the verify answer (or the code request's, when that failed).
 */
export async function confirmPayout(h: Harness, recipientToken: string, payerToken: string, payoutId: string) {
  const c = await h.call(recipientToken, 'POST', `/payouts/${payoutId}/code`, {});
  if (c.status !== 200) return c;
  return h.call(payerToken, 'POST', `/payouts/${payoutId}/verify`, { code: c.body.code });
}

/**
 * A reservation / contract / sale's client is ALWAYS an existing lead (the client is never typed): turns a body written
 * with clientName / clientPhone (and a hand-picked marketingCompanyId) into one with a fresh lead of that name and phone,
 * assigned to `assignee` — on a campaign of that marketing company when one was given (the source is then automatic).
 */
let leadSeq = 0;
export async function asLead(h: { db: Db }, assignee: string, body: Record<string, any>) {
  // a unit sale names them buyerName / buyerPhone
  const { clientName: cn, clientPhone: cp, buyerName, buyerPhone, marketingCompanyId, ...rest } = body;
  const clientName = cn ?? buyerName; const clientPhone = cp ?? buyerPhone;
  leadSeq++;
  const typed = String(clientPhone ?? '').trim();
  const phone = typed.length >= 5 ? typed : `0105${String(5000000 + leadSeq)}`; // a lead's phone is at least 5 characters
  const digits = phone.replace(/\D/g, '');
  let campaign: string | null = null;
  if (marketingCompanyId) {
    campaign = (await h.db.query(`INSERT INTO lead_campaigns (name, project_id, marketing_company_id) VALUES ($1, $2, $3) RETURNING id`,
      [`حملة اختبار ${leadSeq}`, typeof rest.projectId === 'string' ? rest.projectId : null, marketingCompanyId])).rows[0].id;
  }
  const l = await h.db.query(`INSERT INTO leads (full_name, phone, phone_norm, project_id, campaign_id, assigned_to, assigned_at, stage)
                              VALUES ($1, $2, $3, $4, $5, $6, now(), 'interested') RETURNING id`,
    [String(clientName ?? `عميل ${leadSeq}`), phone, digits, typeof rest.projectId === 'string' ? rest.projectId : null, campaign, assignee]);
  return { ...rest, leadId: l.rows[0].id as string };
}
