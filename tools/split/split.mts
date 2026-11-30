// The 4-database split tool (phase 3 of «خطة تقسيم فاليو نيفو على 4 قواعد بيانات»). See tools/split/README.md.
//   cd api && npx tsx ../tools/split/split.mts <schema|prepare|copy|verify|verify-after-switch|orphans|reverse-dry|reverse|verify-reverse|migrate>
// Connections (owner / migration role; never printed):
//   SPLIT_SOURCE_URL                     the single database (a Neon BRANCH of valunivo-attendance-eu while testing)
//   SPLIT_URL_CORE, _CRM, _FINANCE, _REALESTATE   the four databases
// Every mode that writes needs SPLIT_CONFIRM=yes; «reverse» (it writes into the single database) also needs
// SPLIT_CONFIRM_REVERSE=yes. Output: aggregate figures only (tables, counts, digests) — never a row.
import { createDb, type Db } from '../../api/src/db.ts';
import { DOMAINS, type Domain } from '../../api/src/db-domains.ts';
import { cloneSchema, prepare, copy, verify, orphans, reverse, verifyReverse, migrateSplit, type Targets } from '../../api/src/split/tool.ts';

const mode = process.argv[2] ?? '';
const flags = new Set(process.argv.slice(3));
const MODES = ['schema', 'prepare', 'copy', 'verify', 'verify-after-switch', 'orphans', 'reverse-dry', 'reverse', 'verify-reverse', 'migrate'];
if (!MODES.includes(mode)) { console.error(`usage: split.mts <${MODES.join('|')}> [--apply-deletes]`); process.exit(2); }

const VAR: Record<Domain, string> = { core: 'SPLIT_URL_CORE', crm: 'SPLIT_URL_CRM', finance: 'SPLIT_URL_FINANCE', realestate: 'SPLIT_URL_REALESTATE' };
const env = (k: string) => { const v = process.env[k]; if (!v) { console.error(`${k} is not set`); process.exit(2); } return v; };
const needsSource = mode !== 'orphans' && mode !== 'migrate';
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
const writes = ['schema', 'prepare', 'copy', 'reverse', 'migrate'].includes(mode);
if (writes && process.env.SPLIT_CONFIRM !== 'yes') { console.error(`«${mode}» writes: set SPLIT_CONFIRM=yes (only with the owner's approval)`); process.exit(2); }
if (mode === 'reverse' && process.env.SPLIT_CONFIRM_REVERSE !== 'yes') { console.error('«reverse» writes into the single database: set SPLIT_CONFIRM_REVERSE=yes as well'); process.exit(2); }

const source: Db | null = sourceUrl ? createDb(sourceUrl, 2) : null;
const targets = Object.fromEntries(DOMAINS.map((d) => [d, createDb(urls[d], 2)])) as Targets;
const log = (s: string) => console.log(s);
const print = (o: unknown) => console.log(JSON.stringify(o, null, 2));
let failed = false;
try {
  switch (mode) {
    case 'schema': await cloneSchema(source!, targets, { source: sourceUrl, targets: urls }, log); break;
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
