// Production-equivalent drill source (2026-12-14): brings the pinned drill SOURCE (a Neon test branch, never production)
// to production's schema with the real runner (db/migrations — production's 122–124 Meta migrations included), then adds
// the synthetic Meta rows of drill-meta-seed.sql. Refused unless SPLIT_SOURCE_URL is exactly the pinned source endpoint
// and database (and never the forbidden production endpoint). Output: migration names and row counts only.
//   cd api && SPLIT_CONFIRM=yes SPLIT_PIN_FILE=… SPLIT_SOURCE_URL=… npx tsx ../tools/split/prep-source.mts
import { readFileSync } from 'node:fs';
import { createDb } from '../../api/src/db.ts';
import { migrate } from '../../api/src/migrate-core.ts';

const url = process.env.SPLIT_SOURCE_URL ?? '', pinFile = process.env.SPLIT_PIN_FILE ?? '';
if (!url || !pinFile || process.env.SPLIT_CONFIRM !== 'yes') { console.error('SPLIT_SOURCE_URL, SPLIT_PIN_FILE and SPLIT_CONFIRM=yes are required'); process.exit(2); }
const pin = JSON.parse(readFileSync(pinFile, 'utf8'));
const u = new URL(url), ep = u.hostname.split('.')[0], dbName = u.pathname.slice(1);
if (pin.forbidden.some((f: string) => ep === f || ep.startsWith(`${f}-`))) { console.error('a FORBIDDEN endpoint (production) — refused'); process.exit(2); }
if (ep !== pin.source.endpoint || dbName !== pin.source.database) { console.error(`${ep}/${dbName} is not the pinned source — refused`); process.exit(2); }

const db = createDb(url, 2);
try {
  const before = Number((await db.query(`SELECT count(*) FROM schema_migrations`)).rows[0].count);
  const applied = await migrate(db);
  const seed = new URL('./drill-meta-seed.sql', import.meta.url);
  await db.query(readFileSync(seed, 'utf8'));
  const after = Number((await db.query(`SELECT count(*) FROM schema_migrations`)).rows[0].count);
  const meta = (await db.query(`SELECT c.relname AS t, (xpath('/row/n/text()', query_to_xml(format('SELECT count(*) AS n FROM public.%I', c.relname), false, true, '')))[1]::text::int AS n
    FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND c.relname LIKE 'meta\\_%' ORDER BY 1`)).rows;
  console.log(JSON.stringify({ migrationsBefore: before, applied, migrationsAfter: after,
    last: (await db.query(`SELECT name FROM schema_migrations ORDER BY name DESC LIMIT 3`)).rows.map((r) => r.name), metaRows: meta }, null, 2));
} finally { await db.end(); }
