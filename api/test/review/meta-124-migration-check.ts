import pg from 'pg';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createDb } from '../../src/db.ts';
import { migrate } from '../../src/migrate-core.ts';
// Migration 124 check: fresh apply, apply on a 123 database with data, the documented rollback, re-apply.
// Run from api/: TEST_PG_URL=postgres://... node --import tsx test/review/meta-124-migration-check.ts
const ADMIN = process.env.TEST_PG_URL ?? 'postgres://postgres:dev@127.0.0.1:5432/postgres';
const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const DIR = `${ROOT}db/migrations`;
const F = '124_meta_read_sync_scope.sql';
const a = new pg.Pool({ connectionString: ADMIN, max: 1 });
const fresh = async (name: string) => { await a.query(`DROP DATABASE IF EXISTS ${name}`); await a.query(`CREATE DATABASE ${name}`); return createDb(Object.assign(new URL(ADMIN), { pathname: `/${name}` }).toString()); };
const sql124 = readFileSync(`${DIR}/${F}`, 'utf8');
const doc = readFileSync(`${ROOT}docs/MULTI_AGENCY_META.md`, 'utf8');
const rollback = doc.split('### Rollback of 124')[1].split('```sql')[1].split('```')[0];
const idx = async (db: any) => (await db.query(`SELECT indexname FROM pg_indexes WHERE tablename = 'meta_assets' AND indexname LIKE 'meta_assets_ad_account%' ORDER BY 1`)).rows.map((r: any) => r.indexname);
{
  const db = await fresh('mig124_fresh');
  const applied = await migrate(db, DIR);
  assert.ok(applied.includes(F));
  await db.query(sql124);
  console.log('fresh: all', applied.length, 'migrations incl. 124; 124 re-run OK; index:', (await idx(db)).join(','));
  console.log('fresh: bytea columns on meta* tables =', (await db.query(`SELECT count(*)::int n FROM information_schema.columns WHERE table_schema='public' AND data_type='bytea' AND table_name LIKE 'meta%'`)).rows[0].n);
  await db.end();
}
{
  const db = await fresh('mig124_existing');
  await migrate(db, DIR, { skip: (f) => f === F });
  const emp = (await db.query(`INSERT INTO employees (code, full_name, role_key, password_hash) VALUES ('MIG1', 'Owner', 'owner', 'x') RETURNING id`)).rows[0].id;
  await db.query(`INSERT INTO meta_pages (page_id, name, access_token, added_by) VALUES ('5001', 'Value Group', 'enc:x', $1)`, [emp]);
  const co = (await db.query(`INSERT INTO marketing_companies (name, kind, created_by) VALUES ('Agency X', 'commission', $1) RETURNING id`, [emp])).rows[0].id;
  const co2 = (await db.query(`INSERT INTO marketing_companies (name, kind, created_by) VALUES ('Agency Y', 'commission', $1) RETURNING id`, [emp])).rows[0].id;
  const conn = (await db.query(`INSERT INTO meta_connections (company_id, status) VALUES ($1, 'active') RETURNING id`, [co])).rows[0].id;
  const conn2 = (await db.query(`INSERT INTO meta_connections (company_id, status) VALUES ($1, 'active') RETURNING id`, [co2])).rows[0].id;
  const acct = (await db.query(`INSERT INTO meta_assets (company_id, connection_id, kind, external_id, access) VALUES ($1,$2,'ad_account','3001','OWNED') RETURNING id`, [co, conn])).rows[0].id;
  await db.query(`INSERT INTO meta_assets (company_id, connection_id, kind, external_id, access) VALUES ($1,$2,'ad_account','3001','UNAVAILABLE')`, [co2, conn2]);
  const page = (await db.query(`INSERT INTO meta_assets (company_id, connection_id, kind, external_id, access) VALUES ($1,$2,'page','5001','AGENCY_ACCESS') RETURNING id`, [co, conn])).rows[0].id;
  const pr = (await db.query(`SELECT id FROM commission_projects LIMIT 1`)).rows[0]?.id
    ?? (await db.query(`INSERT INTO commission_projects (name, sales_pct, manager_pct, company_pct, total_pct, created_by) VALUES ('Project One', 1, 1, 1, 3, $1) RETURNING id`, [emp])).rows[0].id;
  await db.query(`INSERT INTO meta_project_assets (company_id, project_id, asset_id) VALUES ($1,$2,$3)`, [co, pr, page]);
  const lc = (await db.query(`INSERT INTO lead_campaigns (name, marketing_company_id, meta_campaign_ids) VALUES ('CRM X', $1, '{41001}') RETURNING id`, [co])).rows[0].id;
  // a duplicate mapping from before 124 (the office's campaign maps the same id): left alone, listed for review
  const lcOffice = (await db.query(`INSERT INTO lead_campaigns (name, meta_campaign_ids) VALUES ('Office', '{41001}') RETURNING id`)).rows[0].id;
  await db.query(`INSERT INTO meta_ad_campaigns (company_id, ad_account_id, lead_campaign_id, meta_campaign_id, origin, lifecycle, name)
      VALUES ($1,$2,$3,'41001','imported','ACTIVE','C')`, [co, acct, lc]);
  const before = JSON.stringify((await db.query(`SELECT * FROM meta_ad_campaigns`)).rows);
  assert.deepEqual(await migrate(db, DIR), [F]);
  const sel = (await db.query(`SELECT company_id, kind, selected FROM meta_assets ORDER BY kind, company_id = $1 DESC`, [co])).rows;
  assert.deepEqual(sel.map((r: any) => [r.company_id === co ? 'X' : 'Y', r.kind, r.selected]), [['X', 'ad_account', true], ['Y', 'ad_account', false], ['X', 'page', true]]);
  assert.deepEqual((await db.query(`SELECT page_id FROM meta_brand_pages`)).rows.map((r: any) => r.page_id), ['5001'], 'seeded from the office pages');
  const after = (await db.query(`SELECT * FROM meta_ad_campaigns`)).rows[0];
  for (const k of ['meta_start_time', 'meta_stop_time', 'page_ids', 'leads_synced_at', 'insights_through', 'insights_from', 'lifecycle_checked_at']) delete after[k];
  assert.equal(JSON.stringify([after]), before, 'existing campaign rows unchanged');
  assert.deepEqual((await db.query(`SELECT meta_campaign_ids FROM lead_campaigns WHERE id = $1`, [lcOffice])).rows[0].meta_campaign_ids, ['41001'], 'pre-124 duplicate untouched');
  await assert.rejects(db.query(`UPDATE lead_campaigns SET meta_campaign_ids = '{41001,41002}' WHERE id = (SELECT id FROM lead_campaigns WHERE name = 'Office')`).then(async () => {
    // adding 41002 is fine; re-adding an id another campaign maps is not
    await db.query(`INSERT INTO lead_campaigns (name, meta_campaign_ids) VALUES ('Third', '{41002}')`);
  }), /already feeds another/);
  console.log('existing (123 with data) → 124: holder selected, other UNAVAILABLE not selected, project page selected, brand pages seeded, rows unchanged, old duplicate untouched, new duplicate refused');
  await db.query(sql124); console.log('existing: 124 re-run OK');
  // data written under 124 that the rollback must keep consistent: B gets access too (two OWNED/AGENCY rows for 3001)
  await db.query(`UPDATE meta_assets SET access = 'AGENCY_ACCESS' WHERE company_id = $1 AND kind = 'ad_account'`, [co2]);
  await db.query(`UPDATE meta_assets SET release_reason = 'deselected', released_at = now() WHERE id = $1`, [page]);
  await db.query(rollback);
  assert.deepEqual(await idx(db), ['meta_assets_ad_account_claim']);
  const acc = (await db.query(`SELECT company_id, access FROM meta_assets WHERE kind = 'ad_account' ORDER BY access`)).rows;
  assert.deepEqual(acc.map((r: any) => [r.company_id === co ? 'X' : 'Y', r.access]), [['X', 'OWNED'], ['Y', 'UNAVAILABLE']], 'the selecting company keeps the claim');
  assert.equal((await db.query(`SELECT count(*)::int n FROM schema_migrations WHERE name = $1`, [F])).rows[0].n, 0);
  assert.equal((await db.query(`SELECT count(*)::int n FROM meta_ad_campaigns`)).rows[0].n, 1, 'rollback keeps the records');
  assert.equal((await db.query(`SELECT count(*)::int n FROM information_schema.columns WHERE table_name = 'leads' AND column_name = 'meta_ad_account_id'`)).rows[0].n, 0);
  // what only 124 held is kept in the rollback copies (R2-8)
  assert.deepEqual((await db.query(`SELECT page_id FROM meta_brand_pages_rollback_124`)).rows.map((r: any) => r.page_id), ['5001']);
  assert.deepEqual((await db.query(`SELECT tbl, count(*)::int n FROM meta_124_columns_rollback_124 GROUP BY 1 ORDER BY 1`)).rows.map((r: any) => [r.tbl, r.n]),
    [['meta_ad_campaigns', 1], ['meta_assets', 2]], 'the two selections (X\'s account, X\'s page — kept with its selected_at) and the campaign row');
  assert.ok((await db.query(`SELECT 1 FROM information_schema.tables WHERE table_name IN ('meta_campaign_runs_rollback_124', 'meta_company_portfolios_rollback_124')`)).rows.length === 2);
  console.log('documented rollback of 124 OK; claim index restored:', (await idx(db)).join(','));
  assert.deepEqual(await migrate(db, DIR), [F]);
  console.log('124 re-applied after rollback OK; index:', (await idx(db)).join(','));
  await db.end();
}
for (const n of ['mig124_fresh', 'mig124_existing']) await a.query(`DROP DATABASE ${n}`);
await a.end();
