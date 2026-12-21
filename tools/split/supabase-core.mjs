// Copies the core database (Neon, PG18) into Supabase (PG17): schema, rows, roles and grants, then compares both.
//   node --env-file=.env.supabase tools/split/supabase-core.mjs <check|copy|verify> [--replace]
// check  : read-only; who and what both connections reach.
// copy   : one transaction on Supabase (all or nothing). The target must be empty; --replace rebuilds its public schema.
// verify : read-only comparison of catalog and rows.
// The source is ALWAYS a READ ONLY, REPEATABLE READ transaction. No secret and no row is ever printed.
// .env.supabase (gitignored): NEON_CORE_URL, SUPABASE_SESSION_URL, SUPABASE_PASSWORD, SUPABASE_CA_FILE, APP_DB_PASSWORD (copy only)
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
const pg = createRequire(new URL('../../api/package.json', import.meta.url))('pg');

const SOURCE_ENDPOINT = 'ep-odd-cloud-bhz3q2he';
const TARGET_REF = 'qutpgxvdkbynjnttaury';
const DB = 'valunivo_core';
const APP_ROLE = 'valunivo_app';
const LOGIN_ROLE = 'valunivo_app_v4';

const mode = process.argv[2];
const replace = process.argv.includes('--replace');
const die = (m) => { console.error(m); process.exit(1); };
if (!['check', 'copy', 'verify'].includes(mode)) die('usage: supabase-core.mjs <check|copy|verify> [--replace]');
const env = (k) => process.env[k]?.trim() || die(`${k} is empty in .env.supabase`);
const id = (s) => '"' + String(s).replace(/"/g, '""') + '"';
const lit = (s) => "'" + String(s).replace(/'/g, "''") + "'";

function parse(k) { try { return new URL(env(k).replace('[YOUR-PASSWORD]', 'x')); } catch { die(`${k} is not a valid connection string`); } }
const s = parse('NEON_CORE_URL');
const t = parse('SUPABASE_SESSION_URL');
if (!s.hostname.startsWith(SOURCE_ENDPOINT) || !s.hostname.endsWith('.neon.tech') || s.pathname !== `/${DB}`)
  die(`NEON_CORE_URL must reach ${SOURCE_ENDPOINT} / ${DB}`);
if (s.hostname.split('.')[0].endsWith('-pooler')) die('NEON_CORE_URL: turn «Connection pooling» off and copy again');
if (!t.hostname.endsWith('.pooler.supabase.com') || t.port !== '5432' || t.username !== `postgres.${TARGET_REF}`)
  die(`SUPABASE_SESSION_URL must be the «Session pooler» string (port 5432) of project ${TARGET_REF}`);

const common = { application_name: 'valunivo-core-copy', connectionTimeoutMillis: 20000 };
const src = new pg.Client({ ...common, host: s.hostname, port: Number(s.port || 5432), database: DB,
  user: decodeURIComponent(s.username), password: decodeURIComponent(s.password), ssl: { rejectUnauthorized: true } });
const dst = new pg.Client({ ...common, host: t.hostname, port: 5432, database: DB,
  user: t.username, password: env('SUPABASE_PASSWORD'), ssl: { ca: readFileSync(env('SUPABASE_CA_FILE'), 'utf8'), rejectUnauthorized: true } });
// every value travels as the text PostgreSQL prints, untouched by JavaScript
const raw = { getTypeParser: () => (v) => v };
const rows = async (c, text, values) => (await c.query(text, values)).rows;
const arr = async (c, text) => (await c.query({ text, rowMode: 'array', types: raw })).rows;

const NS = `'public'::regnamespace`;
const NOT_EXT = (cls, oid) => `NOT EXISTS (SELECT 1 FROM pg_depend e WHERE e.classid = '${cls}'::regclass AND e.objid = ${oid} AND e.deptype = 'e')`;

async function tableCols(c) {
  const r = await rows(c, `SELECT c.relname AS t, a.attname AS col, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS nn,
      a.attidentity::text AS ident, a.attgenerated::text AS gen, pg_get_expr(d.adbin, d.adrelid) AS def
    FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
    LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE c.relnamespace = ${NS} AND c.relkind = 'r' ORDER BY c.relname COLLATE "C", a.attnum`);
  const m = new Map();
  for (const x of r) { if (!m.has(x.t)) m.set(x.t, []); m.get(x.t).push(x); }
  return m;
}

/** rows + digest per table; independent of row order and of the server's collation; NULL and '' stay different */
async function digests(c, cols) {
  const out = new Map();
  for (const [name, cs] of cols) {
    const list = cs.map((x) => `x.${id(x.col)}::text`).join(', ');
    const [r] = await rows(c, `SELECT count(*)::text AS n, coalesce(md5(string_agg(h, '' ORDER BY h COLLATE "C")), '-') AS d
      FROM (SELECT md5(ROW(${list})::text) AS h FROM public.${id(name)} x) q`);
    out.set(name, r);
  }
  return out;
}
async function sequences(c) {
  const out = new Map();
  const names = await rows(c, `SELECT relname FROM pg_class WHERE relkind = 'S' AND relnamespace = ${NS} ORDER BY relname COLLATE "C"`);
  for (const { relname } of names) {
    const [v] = await rows(c, `SELECT last_value::text AS l, is_called AS c FROM public.${id(relname)}`);
    out.set(relname, v);
  }
  return out;
}

async function compare() {
  const problems = [];
  const a = await digests(src, await tableCols(src)), b = await digests(dst, await tableCols(dst));
  let n = 0;
  for (const [name, x] of a) {
    const y = b.get(name); n += Number(x.n);
    if (!y) problems.push(`table ${name}: missing`);
    else if (x.n !== y.n || x.d !== y.d) problems.push(`table ${name}: ${x.n} rows vs ${y.n}, content ${x.d === y.d ? 'same' : 'DIFFERENT'}`);
  }
  for (const name of b.keys()) if (!a.has(name)) problems.push(`table ${name}: extra on Supabase`);
  const sa = await sequences(src), sb = await sequences(dst);
  for (const [k, v] of sa) if (JSON.stringify(v) !== JSON.stringify(sb.get(k))) problems.push(`sequence ${k}: differs`);
  const fp = readFileSync(new URL('./catalog-fingerprint.sql', import.meta.url), 'utf8')
    // the owner's defaults only: Neon's own cloud_admin has entries Supabase cannot have
    .replace("defaclnamespace='public'::regnamespace", "defaclnamespace='public'::regnamespace AND defaclrole=current_user::regrole");
  const fa = await rows(src, fp), fb = new Map((await rows(dst, fp)).map((r) => [r.k, r]));
  console.log(`rows: ${a.size} tables, ${n} rows; sequences: ${sa.size}`);
  for (const r of fa) {
    const o = fb.get(r.k);
    const same = o && String(o.n) === String(r.n) && o.h === r.h;
    console.log(`catalog ${r.k}: ${r.n} vs ${o?.n ?? 0} ${same ? 'same' : 'DIFFERENT'}`);
    if (!same) problems.push(`catalog ${r.k}: differs`);
  }
  return problems;
}

async function copy() {
  const pw = env('APP_DB_PASSWORD');
  if (!/^[\x21-\x7e]{24,}$/.test(pw)) die("APP_DB_PASSWORD: at least 24 characters, no spaces, no Arabic");
  const run = (q, v) => dst.query(q, v);
  const [{ n }] = await rows(dst, `SELECT count(*)::int AS n FROM pg_class WHERE relnamespace = ${NS}`);
  if (n && !replace) die(`the target already holds ${n} objects; run again with --replace to rebuild it`);
  if (n) await run('DROP SCHEMA public CASCADE; CREATE SCHEMA public; GRANT USAGE ON SCHEMA public TO PUBLIC');
  await run('SET LOCAL check_function_bodies = off');
  // Supabase's default (0) prints floats with 15 digits; Neon prints them exactly (GPS positions)
  await run(`ALTER DATABASE ${DB} SET extra_float_digits = 1`);
  await run('CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA public');

  // sequences first (defaults use them); identity ones are made by their column
  const seqs = await rows(src, `SELECT c.relname AS name, format_type(q.seqtypid, NULL) AS type, q.seqstart::text AS st, q.seqincrement::text AS inc,
      q.seqmin::text AS mn, q.seqmax::text AS mx, q.seqcache::text AS ca, q.seqcycle AS cy, o.t, o.col, o.deptype
    FROM pg_class c JOIN pg_sequence q ON q.seqrelid = c.oid
    LEFT JOIN LATERAL (SELECT r.relname AS t, a.attname AS col, d.deptype::text AS deptype FROM pg_depend d JOIN pg_class r ON r.oid = d.refobjid
      JOIN pg_attribute a ON a.attrelid = r.oid AND a.attnum = d.refobjsubid
      WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype IN ('a', 'i') LIMIT 1) o ON true
    WHERE c.relnamespace = ${NS} ORDER BY 1`);
  const opts = (q) => `START WITH ${q.st} INCREMENT BY ${q.inc} MINVALUE ${q.mn} MAXVALUE ${q.mx} CACHE ${q.ca} ${q.cy ? '' : 'NO '}CYCLE`;
  for (const q of seqs) if (q.deptype !== 'i') await run(`CREATE SEQUENCE public.${id(q.name)} AS ${q.type} ${opts(q)}`);

  // functions: before the tables (defaults and generated columns call them); the ones that need a table's type wait
  let waiting = (await rows(src, `SELECT pg_get_functiondef(p.oid) AS def FROM pg_proc p WHERE p.pronamespace = ${NS}
      AND p.prokind IN ('f', 'p') AND ${NOT_EXT('pg_proc', 'p.oid')} ORDER BY p.oid`)).map((r) => r.def);
  const functions = async (last) => {
    const left = [];
    for (const def of waiting) {
      await run('SAVEPOINT f');
      try { await run(def); await run('RELEASE SAVEPOINT f'); }
      catch (e) { if (last) throw e; await run('ROLLBACK TO SAVEPOINT f'); left.push(def); }
    }
    waiting = left;
  };
  await functions(false);

  const cols = await tableCols(src);
  for (const [name, cs] of cols) {
    const parts = cs.map((c) => {
      let x = `${id(c.col)} ${c.type}`;
      if (c.ident) {
        const q = seqs.find((z) => z.deptype === 'i' && z.t === name && z.col === c.col);
        x += ` GENERATED ${c.ident === 'a' ? 'ALWAYS' : 'BY DEFAULT'} AS IDENTITY (SEQUENCE NAME public.${id(q.name)} ${opts(q)})`;
      } else if (c.gen === 's') x += ` GENERATED ALWAYS AS (${c.def}) STORED`;
      else if (c.gen) throw new Error(`${name}.${c.col}: a generated column PG17 does not have`);
      else if (c.def) x += ` DEFAULT ${c.def}`;
      return x + (c.nn ? ' NOT NULL' : '');
    });
    await run(`CREATE TABLE public.${id(name)} (${parts.join(', ')})`);
  }
  await functions(true);
  for (const q of seqs) if (q.deptype === 'a') await run(`ALTER SEQUENCE public.${id(q.name)} OWNED BY public.${id(q.t)}.${id(q.col)}`);
  console.log(`schema: ${cols.size} tables, ${seqs.length} sequences`);

  // rows, before any constraint or trigger exists
  let total = 0;
  for (const [name, cs] of cols) {
    const w = cs.filter((c) => !c.gen);
    const data = await arr(src, `SELECT ${w.map((c) => `${id(c.col)}::text`).join(', ')} FROM public.${id(name)}`);
    for (let i = 0; i < data.length; i += 500) {
      const part = data.slice(i, i + 500);
      await run(`INSERT INTO public.${id(name)} (${w.map((c) => id(c.col)).join(', ')}) OVERRIDING SYSTEM VALUE
        SELECT ${w.map((c, k) => `u.c${k}::${c.type}`).join(', ')} FROM unnest(${w.map((_, k) => `$${k + 1}::text[]`).join(', ')}) AS u(${w.map((_, k) => `c${k}`).join(', ')})`,
        w.map((_, k) => part.map((r) => r[k])));
    }
    total += data.length;
  }
  for (const [name, v] of await sequences(src)) await run(`SELECT setval(${lit(`public.${id(name)}`)}::regclass, $1::bigint, $2)`, [v.l, v.c]);
  console.log(`data: ${total} rows`);

  // keys and checks, plain indexes, foreign keys, views, triggers
  const cons = await rows(src, `SELECT c.relname AS t, k.conname AS name, k.contype::text AS ty, pg_get_constraintdef(k.oid) AS def FROM pg_constraint k
    JOIN pg_class c ON c.oid = k.conrelid WHERE c.relnamespace = ${NS} AND k.contype IN ('p', 'u', 'x', 'c', 'f')
    ORDER BY array_position(ARRAY['p','u','x','c','f'], k.contype::text), c.relname, k.conname`);
  const addCon = (k) => run(`ALTER TABLE public.${id(k.t)} ADD CONSTRAINT ${id(k.name)} ${k.def}`);
  for (const k of cons) if (k.ty !== 'f') await addCon(k);
  for (const r of await rows(src, `SELECT pg_get_indexdef(i.indexrelid) AS def FROM pg_index i JOIN pg_class c ON c.oid = i.indrelid
    WHERE c.relnamespace = ${NS} AND c.relkind = 'r' AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conindid = i.indexrelid AND k.contype IN ('p', 'u', 'x'))`)) await run(r.def);
  for (const k of cons) if (k.ty === 'f') await addCon(k);
  for (const v of await rows(src, `SELECT relname AS name, pg_get_viewdef(oid) AS def FROM pg_class WHERE relnamespace = ${NS} AND relkind = 'v' ORDER BY oid`))
    await run(`CREATE VIEW public.${id(v.name)} AS ${v.def}`);
  for (const g of await rows(src, `SELECT c.relname AS t, g.tgname AS name, g.tgenabled::text AS en, pg_get_triggerdef(g.oid) AS def FROM pg_trigger g
    JOIN pg_class c ON c.oid = g.tgrelid WHERE c.relnamespace = ${NS} AND NOT g.tgisinternal ORDER BY c.relname, g.tgname`)) {
    await run(g.def);
    const state = { D: 'DISABLE', A: 'ENABLE ALWAYS', R: 'ENABLE REPLICA' }[g.en];
    if (state) await run(`ALTER TABLE public.${id(g.t)} ${state} TRIGGER ${id(g.name)}`);
  }

  // roles and exactly the source's privileges
  const have = new Set((await rows(dst, `SELECT rolname FROM pg_roles`)).map((r) => r.rolname));
  if (!have.has(APP_ROLE)) await run(`CREATE ROLE ${APP_ROLE} NOLOGIN`);
  if (!have.has(LOGIN_ROLE)) await run(`CREATE ROLE ${LOGIN_ROLE} LOGIN INHERIT`);
  await run(`ALTER ROLE ${LOGIN_ROLE} PASSWORD ${lit(pw)}`);
  await run(`GRANT ${APP_ROLE} TO ${LOGIN_ROLE}`);
  await run(`REVOKE ALL ON DATABASE ${DB} FROM PUBLIC; GRANT CONNECT ON DATABASE ${DB} TO ${APP_ROLE}`);
  await run(`REVOKE ALL ON SCHEMA public FROM PUBLIC; GRANT USAGE ON SCHEMA public TO ${APP_ROLE}`);
  await run(`REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC, ${APP_ROLE}; REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC, ${APP_ROLE}`);
  for (const g of await rows(src, `SELECT c.relname AS t, c.relkind::text AS k, NULL AS col, string_agg(a.privilege_type, ', ') AS p
      FROM pg_class c, aclexplode(c.relacl) a WHERE c.relnamespace = ${NS} AND c.relkind IN ('r', 'v', 'S') AND a.grantee = '${APP_ROLE}'::regrole GROUP BY 1, 2
    UNION ALL SELECT c.relname, 'r', at.attname, string_agg(a.privilege_type, ', ') FROM pg_class c JOIN pg_attribute at ON at.attrelid = c.oid, aclexplode(at.attacl) a
      WHERE c.relnamespace = ${NS} AND a.grantee = '${APP_ROLE}'::regrole GROUP BY 1, at.attname`)) {
    const p = g.col ? g.p.split(', ').map((x) => `${x} (${id(g.col)})`).join(', ') : g.p;
    await run(`GRANT ${p} ON ${g.k === 'S' ? 'SEQUENCE' : 'TABLE'} public.${id(g.t)} TO ${APP_ROLE}`);
  }
  for (const f of await rows(src, `SELECT p.oid::regprocedure::text AS sig,
      EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0) AS pub, EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = '${APP_ROLE}'::regrole) AS app
    FROM pg_proc p WHERE p.pronamespace = ${NS} AND p.proacl IS NOT NULL AND ${NOT_EXT('pg_proc', 'p.oid')}`)) {
    if (!f.pub) await run(`REVOKE ALL ON FUNCTION ${f.sig} FROM PUBLIC`);
    if (f.app) await run(`GRANT EXECUTE ON FUNCTION ${f.sig} TO ${APP_ROLE}`);
  }
  await run(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE ON TABLES TO ${APP_ROLE};
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO ${APP_ROLE}`);
}

try {
  await src.connect().catch((e) => { throw new Error(`Neon: ${e.message}`); });
  await dst.connect().catch((e) => { throw new Error(`Supabase: ${e.message}`); });
  await src.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  await dst.query(mode === 'copy' ? 'BEGIN' : 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  for (const c of [src, dst]) await c.query(`SET LOCAL TimeZone = 'UTC'; SET LOCAL extra_float_digits = 1; SET LOCAL statement_timeout = '10min'; SET LOCAL search_path = public`);
  for (const [name, c] of [['Neon', src], ['Supabase', dst]]) {
    const [r] = await rows(c, `SELECT current_database() AS db, current_user AS me, current_setting('server_version') AS v, current_setting('transaction_read_only') AS ro,
      (SELECT datcollate || '/' || datlocprovider::text FROM pg_database WHERE datname = current_database()) AS loc,
      (SELECT count(*)::int FROM pg_class WHERE relnamespace = ${NS} AND relkind = 'r') AS tables`);
    console.log(`${name}: ${r.db} as ${r.me}, PostgreSQL ${r.v}, locale ${r.loc}, read only ${r.ro}, ${r.tables} tables`);
  }
  if (mode === 'copy') await copy();
  if (mode !== 'check') {
    const problems = await compare();
    const data = problems.filter((p) => !p.startsWith('catalog'));
    if (data.length && mode === 'copy') throw new Error(`rows differ, nothing kept:\n${data.join('\n')}`);
    console.log(problems.length ? `TO REVIEW:\n${problems.join('\n')}` : 'ALL THE SAME');
    if (problems.length) process.exitCode = 3;
  }
  if (mode === 'copy') { await dst.query('COMMIT'); console.log('committed'); }
} catch (e) {
  console.error(`FAILED (nothing kept on Supabase): ${e.message}${e.where ? `\n  at: ${String(e.where).slice(0, 200)}` : ''}`);
  process.exitCode = 1;
} finally {
  await src.end().catch(() => {}); await dst.end().catch(() => {});
}
