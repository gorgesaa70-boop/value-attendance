// The 4-database split tool (phase 3 of «خطة تقسيم فاليو نيفو على 4 قواعد بيانات»). See tools/split/README.md.
//   cd api && npx tsx ../tools/split/split.mts <targets|schema|prepare|copy|verify|verify-after-switch|orphans|reverse-dry|reverse|verify-reverse|migrate-dry|migrate>
//   «targets»: read-only preflight — which endpoint / database / role / server each URL reaches (no secret printed).
//   «migrate-dry»: read-only — the migrations «migrate» would apply to each database.
// SPLIT_PIN_FILE (optional; the workflow always sets it): JSON naming the ONLY endpoint + database each URL may reach and the
//   endpoints none may (production), and optionally its user and port (a Supabase pooler host is shared by all projects;
//   the user names the project). Any other URL, or a pooled one, is refused before a connection is opened.
// The source is always opened read-only (default_transaction_read_only=on, for pg_dump too) and checked to be so.
// Connections (owner / migration role; never printed):
//   SPLIT_SOURCE_URL                     the single database (a Neon BRANCH of valunivo-attendance-eu while testing)
//   SPLIT_URL_CORE, _CRM, _FINANCE, _REALESTATE   the four databases
// Every mode that writes needs SPLIT_CONFIRM=yes; «reverse» (it writes into the single database) also needs
// SPLIT_CONFIRM_REVERSE=yes. Output: aggregate figures only (tables, counts, digests) — never a row.
import { readFileSync } from 'node:fs';
import { createDb, type Db } from '../../api/src/db.ts';
import { DOMAINS, type Domain } from '../../api/src/db-domains.ts';
import { cloneSchema, prepare, copy, verify, orphans, reverse, verifyReverse, migrateSplit, pendingMigrations, type Targets } from '../../api/src/split/tool.ts';

const mode = process.argv[2] ?? '';
const flags = new Set(process.argv.slice(3));
const MODES = ['targets', 'schema', 'prepare', 'copy', 'verify', 'verify-after-switch', 'orphans', 'reverse-dry', 'reverse', 'verify-reverse', 'migrate-dry', 'migrate'];
if (!MODES.includes(mode)) { console.error(`usage: split.mts <${MODES.join('|')}> [--apply-deletes]`); process.exit(2); }

const VAR: Record<Domain, string> = { core: 'SPLIT_URL_CORE', crm: 'SPLIT_URL_CRM', finance: 'SPLIT_URL_FINANCE', realestate: 'SPLIT_URL_REALESTATE' };
const env = (k: string) => { const v = process.env[k]; if (!v) { console.error(`${k} is not set`); process.exit(2); } return v; };
const needsSource = !['orphans', 'migrate-dry', 'migrate'].includes(mode);
const sourceUrl = needsSource ? env('SPLIT_SOURCE_URL') : '';
const urls = Object.fromEntries(DOMAINS.map((d) => [d, env(VAR[d])])) as Record<Domain, string>;

// the same database twice is always a mistake (a variable pasted into two places)
const hostDb = (u: string) => { const x = new URL(u); return `${x.hostname}/${x.pathname.slice(1)}`; };
const seen = new Map<string, string>();
for (const [k, u] of [['SPLIT_SOURCE_URL', sourceUrl] as const, ...DOMAINS.map((d) => [VAR[d], urls[d]] as const)]) {
  if (!u) continue;
  const h = hostDb(u);
  if (seen.has(h)) { console.error(`${k} and ${seen.get(h)} point at the same database — refused`); process.exit(2); }
  seen.set(h, k);
}
// pinned endpoints: the URL's host (ep-…, never the -pooler host) and database must be exactly the pinned ones
const endpointOf = (u: string) => new URL(u).hostname.split('.')[0];
interface Pin { endpoint: string; database: string; user?: string; port?: string }
if (process.env.SPLIT_PIN_FILE) {
  const pin = JSON.parse(readFileSync(process.env.SPLIT_PIN_FILE, 'utf8')) as { forbidden: string[]; source: Pin } & Record<Domain, Pin>;
  for (const [k, u, want] of [['SPLIT_SOURCE_URL', sourceUrl, pin.source] as const, ...DOMAINS.map((d) => [VAR[d], urls[d], pin[d]] as const)]) {
    if (!u) continue;
    const ep = endpointOf(u); const db = new URL(u).pathname.slice(1);
    if (ep.endsWith('-pooler')) { console.error(`${k}: a pooled host — use the direct (unpooled) one; refused`); process.exit(2); }
    if (pin.forbidden.some((f) => ep === f || ep.startsWith(`${f}-`))) { console.error(`${k} points at a FORBIDDEN endpoint (production) — refused`); process.exit(2); }
    if (ep !== want.endpoint || db !== want.database) { console.error(`${k} is ${ep}/${db}, not the pinned ${want.endpoint}/${want.database} — refused`); process.exit(2); }
    if (want.user && decodeURIComponent(new URL(u).username) !== want.user) { console.error(`${k}: not the pinned user ${want.user} — refused`); process.exit(2); }
    if (want.port && (new URL(u).port || '5432') !== want.port) { console.error(`${k}: not the pinned port ${want.port} — refused`); process.exit(2); }
  }
  console.log(`pinned targets: all ${needsSource ? 5 : 4} URLs match ${process.env.SPLIT_PIN_FILE}`);
}
/** the same URL with default_transaction_read_only=on (libpq and node-postgres both read «options») */
const readOnlyUrl = (u: string) => {
  const x = new URL(u);
  x.searchParams.set('options', `${x.searchParams.get('options') ?? ''} -c default_transaction_read_only=on`.trim());
  // URLSearchParams writes a space as «+», which neither libpq nor node-postgres reads back as a space
  return x.toString().replace(/options=[^&]*/, (o) => o.replace(/\+/g, '%20'));
};
const sourceRo = sourceUrl ? readOnlyUrl(sourceUrl) : '';
const writes = ['schema', 'prepare', 'copy', 'reverse', 'migrate'].includes(mode);
if (writes && process.env.SPLIT_CONFIRM !== 'yes') { console.error(`«${mode}» writes: set SPLIT_CONFIRM=yes (only with the owner's approval)`); process.exit(2); }
if (mode === 'reverse' && process.env.SPLIT_CONFIRM_REVERSE !== 'yes') { console.error('«reverse» writes into the single database: set SPLIT_CONFIRM_REVERSE=yes as well'); process.exit(2); }

// «reverse» is the one mode that writes into the single database; every other mode reads it only
const source: Db | null = sourceUrl ? createDb(mode === 'reverse' ? sourceUrl : sourceRo, 2) : null;
const targets = Object.fromEntries(DOMAINS.map((d) => [d, createDb(mode === 'targets' ? readOnlyUrl(urls[d]) : urls[d], 2)])) as Targets;
const log = (s: string) => console.log(s);
const print = (o: unknown) => console.log(JSON.stringify(o, null, 2));
let failed = false;
try {
  if (source && mode !== 'reverse') {
    const ro = (await source.query<{ v: string }>(`SELECT current_setting('default_transaction_read_only') AS v`)).rows[0].v;
    if (ro !== 'on') throw new Error('the source connection is not read-only — refused');
  }
  switch (mode) {
    case 'targets': {
      const rows = [];
      for (const [name, q, u] of [['source', source, sourceUrl] as const, ...DOMAINS.map((d) => [d, targets[d], urls[d]] as const)]) {
        if (!q) continue;
        const r = (await q.query(`SELECT current_database() AS db, current_user AS "user", current_setting('server_version') AS version,
            current_setting('default_transaction_read_only') AS read_only,
            (SELECT count(*)::int FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r') AS tables,
            (SELECT count(*)::int FROM pg_roles WHERE rolname IN ('valunivo_app', 'valunivo_app_v3')) AS runtime_roles,
            to_regclass('public.schema_migrations') IS NOT NULL AS has_migrations`)).rows[0];
        rows.push({ name, endpoint: endpointOf(u), ...r });
      }
      print(rows); break;
    }
    case 'schema': await cloneSchema(source!, targets, { source: sourceRo, targets: urls }, log); break;
    case 'prepare': await prepare(targets, log); break;
    case 'copy': { const r = await copy(source!, targets, log); print({ tables: r.length, rows: r.reduce((s, x) => s + x.rows, 0) }); break; }
    case 'verify': case 'verify-after-switch': {
      const r = await verify(source!, targets, { afterSwitch: mode === 'verify-after-switch' });
      print({ ok: r.ok, tablesCompared: r.tables.length, differing: r.tables.filter((t) => !t.same), unexpected: r.unexpected,
        sequencesBehind: r.sequencesBehind, orphans: r.orphans, crossing: r.crossing });
      failed = !r.ok; break;
    }
    case 'orphans': { const r = await orphans(targets); print({ ok: !r.length, orphans: r }); failed = !!r.length; break; }
    case 'reverse-dry': case 'reverse': {
      const r = await reverse(source!, targets, { dryRun: mode === 'reverse-dry', applyDeletes: flags.has('--apply-deletes') });
      print({ applied: r.applied, changed: r.tables.filter((t) => t.inserted || t.updated || t.deleted), sequencesRaised: r.sequencesRaised });
      break;
    }
    case 'verify-reverse': { const r = await verifyReverse(source!, targets); print(r); failed = !r.ok; break; }
    case 'migrate-dry': print(await pendingMigrations(targets)); break;
    case 'migrate': await migrateSplit(targets, log); break;
  }
} catch (e: any) {
  console.error(`split ${mode} failed: ${e?.message ?? e}`);
  failed = true;
} finally {
  await source?.end();
  for (const d of DOMAINS) await targets[d].end();
}
process.exit(failed ? 1 : 0);
