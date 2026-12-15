import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { harness, cast, type Harness } from './helpers.ts';
import { seal } from '../src/lib/secretbox.ts';
import { metaHeartbeat } from '../src/modules/meta-heartbeat.ts';

/**
 * 2026-12-15: the owner's minute heartbeat (POST /backup/sweep) is the scheduler for the Meta passes, because GitHub runs
 * this repository's schedules hours late or not at all. Same claims as the GitHub knock: no pass runs twice, no lead twice.
 */
let h: Harness; let c: Awaited<ReturnType<typeof cast>>;
const realFetch = globalThis.fetch;
const TOKEN = 'heartbeat-token-0123456789abcdef';
let metaLeads: any[] = []; let graphCalls = 0;
const saved = { SECRETS_KEY: process.env.SECRETS_KEY, BACKUP_TOKEN: process.env.BACKUP_TOKEN };
const lead = (id: string, phone: string) => ({ id, campaign_id: '777', campaign_name: 'Meta 777', form_id: '9001', created_time: '2026-11-25T09:00:00+0000',
  field_data: [{ name: 'full_name', values: [`عميل ${id}`] }, { name: 'phone_number', values: [phone] }] });
const beat = () => h.call(null, 'POST', '/backup/sweep', {}, { 'x-backup-token': TOKEN });
const minutes = (n: number) => { h.now.value = new Date(h.now.value.getTime() + n * 60_000); };
const metaLeadCount = async () => (await h.db.query(`SELECT count(*)::int n FROM leads WHERE meta_lead_id IS NOT NULL`)).rows[0].n;

before(async () => {
  process.env.SECRETS_KEY = Buffer.alloc(32, 4).toString('base64');
  process.env.BACKUP_TOKEN = TOKEN;
  h = await harness('2026-11-25T10:00:30Z'); c = await cast(h);
  await h.db.query(`UPDATE employees SET position_key = 'admin_officer' WHERE id = $1`, [c.ids.acc]);
  const pid = (await h.call(c.t.owner, 'POST', '/exclusive/projects', { name: 'مشروع النبض', ownerName: 'أ. سامي', ownerPhone: '0100' })).body.project.id;
  const ch = (await h.call(c.t.acc, 'GET', '/leads/meta')).body.channels[0].id;
  await h.call(c.t.acc, 'POST', '/leads/campaigns', { name: 'حملة النبض', channelId: ch, projectId: pid });
  const campaign = (await h.db.query(`SELECT id FROM lead_campaigns WHERE name = 'حملة النبض'`)).rows[0].id;
  await h.db.query(`UPDATE lead_campaigns SET form_assignees = $2, meta_campaign_ids = '{777}' WHERE id = $1`, [campaign, [c.ids.e1]]);
  await h.db.query(`INSERT INTO integrations (source, active) VALUES ('meta', true) ON CONFLICT (source) DO UPDATE SET active = true`);
  await h.db.query(`INSERT INTO meta_pages (page_id, name, access_token, subscribed) VALUES ('1001', 'Value Group', $1, true)`, [seal('PAGE-A')]);
  metaLeads = [lead('7001', '01077770001'), lead('7002', '01077770002')];
  globalThis.fetch = (async (url: any, init: any) => {
    const u = new URL(String(url));
    if (u.hostname !== 'graph.facebook.com') return realFetch(url, init);
    graphCalls++;
    const j = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { 'content-type': 'application/json' } });
    const path = u.pathname.replace(/^\/v[0-9]+\.0\//, '');
    if (path === '1001/leadgen_forms') return j({ data: [{ id: '9001' }] });
    if (path === '9001/leads') return j({ data: metaLeads });
    return j({ data: [] });
  }) as typeof fetch;
});
after(async () => {
  globalThis.fetch = realFetch;
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  await h.close();
});

test('the heartbeat needs the token; without it nothing is pulled from Meta', async () => {
  const r = await h.call(null, 'POST', '/backup/sweep', {});
  assert.equal(r.status, 401);
  assert.equal(graphCalls, 0);
  assert.equal(await metaLeadCount(), 0);
});

test('the heartbeat pulls the linked campaign\'s leads; the next minutes do not repeat the pass; the same leads never come twice', async () => {
  const r = await beat();
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body, { ok: true }, 'the heartbeat answer is unchanged (no Meta detail, no token)');
  assert.equal(await metaLeadCount(), 2);
  const syncedAt = (await h.db.query(`SELECT meta_sync_at FROM integrations WHERE source = 'meta'`)).rows[0].meta_sync_at;
  assert.ok(syncedAt, 'the lead pass claimed its slot');
  minutes(1);
  assert.equal((await beat()).status, 200);
  assert.equal(String((await h.db.query(`SELECT meta_sync_at FROM integrations WHERE source = 'meta'`)).rows[0].meta_sync_at), String(syncedAt),
    'inside 5 minutes the lead pass is not claimed again');
  minutes(31);
  metaLeads = [...metaLeads, lead('7003', '01077770003')];
  assert.equal((await beat()).status, 200);
  assert.equal(await metaLeadCount(), 3, 'only the new lead is added');
  const dup = (await h.db.query(`SELECT count(*) - count(DISTINCT meta_lead_id) AS d FROM leads WHERE meta_lead_id IS NOT NULL`)).rows[0].d;
  assert.equal(Number(dup), 0);
});

test('the GitHub knock and the heartbeat share one claim: right after a heartbeat pass the knock answers «recent»', async () => {
  minutes(31);
  assert.equal((await beat()).status, 200);
  const k = await h.call(null, 'POST', '/integrations/meta/sync/run', {}, { 'x-backup-token': TOKEN });
  assert.equal(k.status, 200);
  assert.equal(k.body.ran, false);
  assert.equal(k.body.reason, 'recent');
});

test('Meta down: the heartbeat still answers 200 (attendance sweep unaffected) and loses nothing', async () => {
  minutes(31);
  const before = await metaLeadCount();
  const prev = globalThis.fetch;
  globalThis.fetch = (async (url: any, init: any) => {
    if (new URL(String(url)).hostname === 'graph.facebook.com') throw new TypeError('fetch failed');
    return realFetch(url, init);
  }) as typeof fetch;
  try {
    const r = await beat();
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { ok: true });
  } finally { globalThis.fetch = prev; }
  assert.equal(await metaLeadCount(), before);
  minutes(31);
  metaLeads = [...metaLeads, lead('7004', '01077770004')];
  assert.equal((await beat()).status, 200);
  assert.equal(await metaLeadCount(), before + 1, 'the next pass after the outage catches up');
});

test('one Meta job per minute: with the lead pass recent, the heartbeat moves on to the next pass (never two heavy ones)', async () => {
  minutes(1);
  const out = await metaHeartbeat(h.db, h.now.value);
  assert.notEqual(out.job, 'leads');
});
