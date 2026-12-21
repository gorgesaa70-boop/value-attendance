import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { createDb } from '../src/db.ts';
import { migrate, MIGRATIONS_DIR } from '../src/migrate-core.ts';

/**
 * The R2-only release set (ledger §9.3) promoted on top of production's history: schema_migrations is keyed by the full
 * file name, so main's 122–124 (Meta) are neither skipped nor re-applied, and the branch's 124_file_backfill /
 * 125_r2_only_refs run once, in name order, after them.
 */
const ADMIN = process.env.TEST_PG_URL ?? 'postgres://postgres:dev@127.0.0.1:5433/postgres';
const PROPOSED = join(MIGRATIONS_DIR, '..', 'proposed');
const RELEASE = ['124_file_backfill.sql', '125_r2_only_refs.sql'];
/** the order up to 125 (migrations of main after it — 129… — are not this test's subject) */
const upTo125 = (xs: string[]) => xs.filter((f) => f < '126');

test('R2-only release set on top of production history: keyed by file name, applied once, Meta 122–124 untouched', async () => {
  const admin = createDb(ADMIN, 1);
  const name = 'mig_order_' + randomBytes(4).toString('hex');
  await admin.query(`CREATE DATABASE ${name}`);
  const u = new URL(ADMIN); u.pathname = '/' + name;
  const db = createDb(u.toString(), 1);
  const dir = mkdtempSync(join(tmpdir(), 'va-mig-'));
  try {
    // production today: every file of db/migrations (…121, Meta 122–124)
    const prod = await migrate(db);
    assert.deepEqual(upTo125(prod).slice(-3), ['122_multi_agency_meta.sql', '123_meta_agency_ownership.sql', '124_meta_read_sync_scope.sql']);
    const key = (await db.query(`SELECT a.attname FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
                                  WHERE i.indrelid = 'schema_migrations'::regclass AND i.indisprimary`)).rows.map((r) => r.attname);
    assert.deepEqual(key, ['name']);   // the identity is the full file name
    const metaAt = (await db.query(`SELECT name, applied_at FROM schema_migrations WHERE name LIKE '12%' ORDER BY name`)).rows;

    // the release: the two files promoted next to production's migrations
    cpSync(MIGRATIONS_DIR, dir, { recursive: true });
    for (const f of RELEASE) cpSync(join(PROPOSED, f), join(dir, f));
    assert.deepEqual(readdirSync(dir).filter((f) => /^12[2-5]_/.test(f)).sort(),
      ['122_multi_agency_meta.sql', '123_meta_agency_ownership.sql', '124_file_backfill.sql', '124_meta_read_sync_scope.sql', '125_r2_only_refs.sql']);
    assert.deepEqual(await migrate(db, dir), RELEASE);           // only the two new ones
    assert.deepEqual(await migrate(db, dir), []);                // never twice
    const after = (await db.query(`SELECT name, applied_at FROM schema_migrations WHERE name LIKE '12%' AND name = ANY($1) ORDER BY name`,
      [metaAt.map((r) => r.name)])).rows;
    assert.deepEqual(after, metaAt);                             // Meta rows unchanged (not re-applied)
    for (const t of ['file_backfill', 'project_form_images', 'app_doc_images', 'meta_connections', 'meta_campaign_runs'])
      assert.equal((await db.query(`SELECT to_regclass($1) IS NOT NULL AS ok`, ['public.' + t])).rows[0].ok, true, t);
  } finally {
    await db.end(); rmSync(dir, { recursive: true, force: true });
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); await admin.end();
  }
});

test('a fresh database applies the promoted set in name order (124_file_backfill before 124_meta…, 125 last)', async () => {
  const admin = createDb(ADMIN, 1);
  const name = 'mig_fresh_' + randomBytes(4).toString('hex');
  await admin.query(`CREATE DATABASE ${name}`);
  const u = new URL(ADMIN); u.pathname = '/' + name;
  const db = createDb(u.toString(), 1);
  const dir = mkdtempSync(join(tmpdir(), 'va-mig-'));
  try {
    cpSync(MIGRATIONS_DIR, dir, { recursive: true });
    for (const f of RELEASE) cpSync(join(PROPOSED, f), join(dir, f));
    const all = await migrate(db, dir);
    assert.deepEqual(upTo125(all).slice(-5), ['122_multi_agency_meta.sql', '123_meta_agency_ownership.sql', '124_file_backfill.sql', '124_meta_read_sync_scope.sql', '125_r2_only_refs.sql']);
  } finally {
    await db.end(); rmSync(dir, { recursive: true, force: true });
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); await admin.end();
  }
});
