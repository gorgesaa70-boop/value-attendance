// Writes db/proposed/split/<domain>/001_layout.sql for the 4 databases (the split's layout, phase 3).
// Needs a database migrated to the current schema: DATABASE_URL, or a throwaway one built here from db/migrations
// with TEST_PG_URL (an admin connection to a local PostgreSQL). Never point it at production: it only reads, but the
// throwaway mode creates and drops a database named split_gen_<random>.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { createDb } from '../src/db.ts';
import { migrate } from '../src/migrate-core.ts';
import { DOMAINS } from '../src/db-domains.ts';
import { describeLayout, layoutFile, SPLIT_DIR, PRODUCTION_PROPOSED } from '../src/split/tool.ts';
import { readFileSync } from 'node:fs';

let url = process.env.DATABASE_URL;
let cleanup = async () => {};
if (!url) {
  const admin = process.env.TEST_PG_URL;
  if (!admin) { console.error('set DATABASE_URL (a migrated database) or TEST_PG_URL (local admin)'); process.exit(2); }
  const name = 'split_gen_' + randomBytes(4).toString('hex');
  const a = createDb(admin, 1); await a.query(`CREATE DATABASE ${name}`);
  const u = new URL(admin); u.pathname = '/' + name; url = u.toString();
  const db = createDb(url, 1); await migrate(db);
  // production's schema: db/migrations + what it applied from db/proposed, recorded the same way
  for (const f of PRODUCTION_PROPOSED) {
    await db.query(readFileSync(join(SPLIT_DIR, '..', f), 'utf8'));
    await db.query(`INSERT INTO schema_migrations (name) VALUES ($1) ON CONFLICT DO NOTHING`, [f]);
  }
  for (const f of ['125_r2_only_refs.sql', '122_archive_instead_of_delete.sql', '123_split_outbox.sql']) await db.query(readFileSync(join(SPLIT_DIR, '..', f), 'utf8'));
  await db.end();
  cleanup = async () => { await a.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); await a.end(); };
}
const db = createDb(url!, 1);
try {
  for (const d of DOMAINS) {
    mkdirSync(join(SPLIT_DIR, d), { recursive: true });
    writeFileSync(join(SPLIT_DIR, d, '001_layout.sql'), layoutFile(d, await describeLayout(db, d)));
    console.log(`wrote db/proposed/split/${d}/001_layout.sql`);
  }
} finally { await db.end(); await cleanup(); }
