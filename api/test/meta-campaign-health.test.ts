// 2026-12-02: the Meta campaigns list puts the running ones first, and each linked Meta campaign is checked live — read by
// the connected account (with its name and state) and how many leads it brought, or Meta's refusal shown with its reason
// (instead of a sync that silently finds nothing). Meta is faked; nothing reaches the network; no token in any answer.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { harness, cast, type Harness } from './helpers.ts';
import { seal } from '../src/lib/secretbox.ts';
import { campaignRank } from '../src/modules/integrations.ts';

let h: Harness; let c: Awaited<ReturnType<typeof cast>>;
const realFetch = globalThis.fetch;
const savedKey = process.env.SECRETS_KEY;
const TOKEN = 'EAAofficeTOKEN0123456789abcdef';

before(async () => {
  process.env.SECRETS_KEY = Buffer.alloc(32, 9).toString('base64');
  h = await harness('2026-12-02T06:00:00Z'); c = await cast(h);
  await h.db.query(`INSERT INTO integrations (source, access_token, active) VALUES ('meta', $1, true)
                    ON CONFLICT (source) DO UPDATE SET access_token = EXCLUDED.access_token, active = true`, [seal(TOKEN)]);
  await h.db.query(`INSERT INTO lead_campaigns (name, meta_campaign_ids) VALUES ('Readable', '{111}'), ('Foreign', '{222}')`);
  await h.db.query(`INSERT INTO leads (full_name, phone, phone_norm, meta_campaign_id) VALUES ('عميل أول', '01000000001', '201000000001', '111'),
                    ('عميل تاني', '01000000002', '201000000002', '111')`);
  globalThis.fetch = (async (url: any, init: any) => {
    const u = new URL(String(url));
    if (u.hostname !== 'graph.facebook.com') return realFetch(url, init);
    assert.equal(u.searchParams.get('access_token'), TOKEN);
    const j = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { 'content-type': 'application/json' } });
    const path = u.pathname.replace(/^\/v[0-9]+\.0\//, '');
    if (path === 'me/adaccounts') return j({ data: [{ name: 'Value Ads', campaigns: { data: [
      { id: '303', name: 'Old', effective_status: 'ARCHIVED' }, { id: '202', name: 'Paused one', effective_status: 'PAUSED' },
      { id: '111', name: 'Running B', effective_status: 'ACTIVE' }, { id: '101', name: 'Running A', effective_status: 'ACTIVE' },
    ] } }] });
    if (path === '111') return j({ id: '111', name: 'Running B', effective_status: 'ACTIVE' });
    if (path === '111/ads') return j({ data: [{ id: '5' }] });
    if (path === '222') return j({ error: { message: `Unsupported get request. Object with ID '222' does not exist, cannot be loaded due to missing permissions (token ${TOKEN})`, code: 100 } }, 400);
    return j({ error: { message: `unexpected ${path}` } }, 400);
  }) as typeof fetch;
});
after(async () => {
  globalThis.fetch = realFetch;
  if (savedKey === undefined) delete process.env.SECRETS_KEY; else process.env.SECRETS_KEY = savedKey;
  await h.close();
});

test('the rank: running, then paused / pending, then archived / deleted', () => {
  assert.deepEqual(['ACTIVE', 'PAUSED', 'CAMPAIGN_PAUSED', 'IN_PROCESS', 'ARCHIVED', 'DELETED', ''].map(campaignRank), [0, 1, 1, 1, 2, 2, 1]);
});

test('the Meta campaigns: the running ones first, each with its state', async () => {
  const r = await h.call(c.t.owner, 'GET', '/integrations/meta/campaigns');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.campaigns.map((x: any) => [x.id, x.status]), [['101', 'ACTIVE'], ['111', 'ACTIVE'], ['202', 'PAUSED'], ['303', 'ARCHIVED']]);
});

test('each linked Meta campaign: read with its leads, or the refusal with Meta\'s reason (never the token)', async () => {
  const r = await h.call(c.t.owner, 'GET', '/integrations/meta/campaigns/health');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const by = Object.fromEntries(r.body.campaigns.map((x: any) => [x.id, x]));
  assert.deepEqual([by['111'].ok, by['111'].name, by['111'].status, by['111'].leads], [true, 'Running B', 'ACTIVE', 2]);
  assert.equal(by['222'].ok, false);
  assert.equal(by['222'].leads, 0);
  assert.match(by['222'].error, /missing permissions/);
  assert.ok(!JSON.stringify(r.body).includes(TOKEN), 'no token in the answer');
});

test('only for who sets up the leads', async () => {
  assert.equal((await h.call(c.t.e1, 'GET', '/integrations/meta/campaigns/health')).status, 403);
});
