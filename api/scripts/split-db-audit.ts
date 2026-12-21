/**
 * The database-side audit of the 4-database split (src/split/db-audit.ts) on a throwaway database that holds the whole
 * production schema: every file of db/migrations, the proposed files production also has, and 122 / 123.
 *   TEST_PG_URL=postgres://… npx tsx scripts/split-db-audit.ts            (prints the findings as JSON lines)
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { createDb } from '../src/db.ts';
import { migrate, MIGRATIONS_DIR } from '../src/migrate-core.ts';
import { PRODUCTION_PROPOSED, SPLIT_DIR } from '../src/split/tool.ts';
import { readCatalogue, audit, acceptedReason } from '../src/split/db-audit.ts';

const ADMIN = process.env.TEST_PG_URL ?? 'postgres://postgres:dev@127.0.0.1:5433/postgres';
const name = 'split_audit_' + randomBytes(4).toString('hex');
const adm = createDb(ADMIN, 1);
await adm.query(`CREATE DATABASE ${name}`);
const u = new URL(ADMIN); u.pathname = '/' + name;
const db = createDb(u.toString(), 2);
try {
  await migrate(db, MIGRATIONS_DIR);
  for (const f of [...PRODUCTION_PROPOSED, '125_r2_only_refs.sql', '122_archive_instead_of_delete.sql', '123_split_outbox.sql']) await db.query(readFileSync(join(SPLIT_DIR, '..', f), 'utf8'));
  const found = audit(await readCatalogue(db));
  for (const f of found) console.log(JSON.stringify({ ...f, accepted: acceptedReason(f) }));
  console.error(`${found.length} findings, ${found.filter((f) => !acceptedReason(f)).length} not accepted`);
} finally { await db.end(); await adm.query(`DROP DATABASE ${name}`); await adm.end(); }
