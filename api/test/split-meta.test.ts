import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { harness, cast, type Harness } from './helpers.ts';
import { TABLE_DOMAIN, DOMAINS, type Domain } from '../src/db-domains.ts';
import { placement } from '../src/split/layout.ts';
import { REPLICA_OWNER } from '../src/split/replicas.ts';

/**
 * The 15 tables of the multi-agency Meta migrations (main's 122–124) on the 4-database split (prepared with the real
 * layouts, filled by «copy», the API behind the split router): crm owns them, the other three databases refuse any
 * write, their foreign keys to employees / commission_projects resolve through crm's read-only copies, and the router
 * puts every statement on crm. The workflows themselves run under split with TEST_SPLIT=1 (api-ci «Meta under split»).
 */
const META = ['meta_connections', 'meta_oauth_states', 'meta_businesses', 'meta_assets', 'meta_project_assets', 'meta_ad_campaigns',
  'meta_ad_sets', 'meta_ad_creatives', 'meta_ads', 'meta_agency_insights_daily', 'meta_sync_jobs', 'meta_ownership_conflicts',
  'meta_brand_pages', 'meta_company_portfolios', 'meta_campaign_runs'];
let h: Harness; let c: Awaited<ReturnType<typeof cast>>;
before(async () => { h = await harness('2026-12-12T10:00:00Z', { split: true }); c = await cast(h); });
after(async () => { await h.close(); });

const count = async (d: Domain, t: string, where = 'true', v: unknown[] = []) =>
  Number((await h.split!.of(d).query(`SELECT count(*)::int AS n FROM ${t} WHERE ${where}`, v)).rows[0].n);

test('the 15 Meta tables: crm owns each, no copy anywhere, absent (write-refused) in core / finance / realestate', async () => {
  for (const t of META) {
    assert.equal(TABLE_DOMAIN.get(t), 'crm', t);
    assert.equal(REPLICA_OWNER.has(t), false, `${t} is not copied to other databases`);
    for (const d of DOMAINS) assert.equal(placement(t, d), d === 'crm' ? 'own' : 'absent', `${t} in ${d}`);
  }
  // the layout installed in each database says the same (split_placements)
  for (const d of DOMAINS) {
    const rows = (await h.split!.of(d).query(`SELECT table_name AS t, placement AS p FROM split_placements WHERE table_name = ANY($1)`, [META])).rows;
    assert.equal(rows.length, META.length, d);
    for (const r of rows) assert.equal(r.p, d === 'crm' ? 'own' : 'absent', `${d}.${r.t}`);
  }
});

test('Meta rows go to crm through the router; foreign keys reach employees and projects through crm\'s copies', async () => {
  // a project (realestate) and a marketing company (crm), as the API makes them
  const project = (await h.call(c.t.owner, 'POST', '/exclusive/projects', { name: 'مشروع ميتا', ownerName: 'أ. سامي', ownerPhone: '0100' })).body.project.id;
  const co = (await h.call(c.t.owner, 'POST', '/marketing-companies', { name: 'وكالة تقسيم', kind: 'commission', defaultPct: 1 })).body.company.id;
  assert.equal(await count('crm', 'commission_projects', 'id = $1', [project]), 1, 'the project reached crm\'s copy');
  // the Meta chain, written through the router (the API's own connection): connection → asset → project asset → campaign → run
  const conn = (await h.db.query(`INSERT INTO meta_connections (company_id, status) VALUES ($1, 'active') RETURNING id`, [co])).rows[0].id;
  const asset = (await h.db.query(`INSERT INTO meta_assets (company_id, connection_id, kind, external_id, access) VALUES ($1, $2, 'ad_account', '3900', 'OWNED')
    RETURNING id`, [co, conn])).rows[0].id;
  await h.db.query(`INSERT INTO meta_project_assets (company_id, project_id, asset_id) VALUES ($1, $2, $3)`, [co, project, asset]);
  await h.db.tx(async (q) => {
    await q.query(`UPDATE meta_assets SET selected = true WHERE id = $1`, [asset]);
    await q.query(`UPDATE meta_connections SET updated_at = now() WHERE id = $1`, [conn]);
  });
  for (const [t, id] of [['meta_connections', conn], ['meta_assets', asset]] as const) {
    assert.equal(await count('crm', t, 'id = $1', [id]), 1, `${t} in crm`);
    for (const d of ['core', 'finance', 'realestate'] as Domain[]) assert.equal(await count(d, t), 0, `${t} not in ${d}`);
  }
  assert.equal(await count('crm', 'meta_project_assets', 'project_id = $1', [project]), 1);
  assert.equal(await count('crm', 'meta_assets', 'id = $1 AND selected', [asset]), 1);
  // reads through the router come from crm
  assert.equal((await h.db.query(`SELECT count(*)::int n FROM meta_assets a JOIN meta_connections x ON x.id = a.connection_id WHERE a.company_id = $1`, [co])).rows[0].n, 1);
});

test('a write into a Meta table straight on another database is refused, whatever the connection', async () => {
  const co = (await h.split!.crm.query(`SELECT id FROM marketing_companies LIMIT 1`)).rows[0].id;
  for (const d of ['core', 'finance', 'realestate'] as Domain[]) {
    await assert.rejects(h.split!.of(d).query(`INSERT INTO meta_connections (company_id) VALUES ($1)`, [co]), /not_in_this_database: meta_connections lives in the crm database/, d);
    await assert.rejects(h.split!.of(d).query(`TRUNCATE meta_campaign_runs`), /not_in_this_database: meta_campaign_runs lives in the crm database/, d);
  }
});

