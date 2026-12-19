import { test, before, after } from 'node:test';
import pg from 'pg';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { harness, cast, regrantAppRole, inDomain, type Harness } from './helpers.ts';
import { migrate } from '../src/migrate-core.ts';
import { pinTo } from '../src/split/outbox.ts';

/**
 * The agency Meta workflow of migration 124 (docs/MULTI_AGENCY_META.md), end to end, in the order an agency lives it:
 * connect its own Meta → select Value brand pages → select its ad account → create its VALUNIVO campaign (an existing
 * project and channel) → the Meta campaign is created IN ADS MANAGER (here: put into the fake Meta directly) → associate
 * it → VALUNIVO reads leads, budgets, spend, start, status, stop and running periods.
 *
 * MOCKED: Meta is an in-memory fake behind the real code paths (OAuth exchange, debug_token, Graph reads) using Meta's
 * documented request / answer shapes. Nothing here reaches Meta, and nothing here claims the real Meta API behaves this
 * way. The fake REFUSES nothing VALUNIVO writes but RECORDS every non-GET request, and the last test proves the only
 * writes were the leadgen page subscriptions and the disconnect (no campaign, budget, status or ad change).
 */
const realFetch = globalThis.fetch;
const KEYS = ['SECRETS_KEY', 'META_APP_ID', 'META_APP_SECRET', 'META_OAUTH_REDIRECT_URI', 'META_APP_SECRETS'] as const;
const saved: Record<string, string | undefined> = {};
const APP = '1234567890'; const SECRET = 'app-secret-0123456789abcdef';
const ALL = ['pages_show_list', 'pages_read_engagement', 'pages_manage_metadata', 'pages_manage_ads', 'leads_retrieval', 'ads_management', 'business_management', 'ads_read'];

// ------------------------------------------------------------------ the fake Meta (read only from VALUNIVO's side)
interface Identity { userId: string; granted: string[]; valid: boolean; businesses: string[]; owned: Record<string, string[]>; client: string[];
  ownedPages: Record<string, string[]>; clientPages: string[]; pageAdmin: string[]; expiresAt: number }
const ids: Record<string, Identity> = {};
const codes = new Map<string, string>();
const objects = new Map<string, any>();   // id → { type, account, parent, ...fields } — what the agencies built in Ads Manager
const writes: { method: string; path: string }[] = [];
const leads = new Map<string, any>();
const insights = new Map<string, any[]>();   // campaign id → daily rows
let failOnce: { re: RegExp; code: number; message: string; status?: number } | null = null;
const TA = 'TOKEN_A_long_lived_0123456789'; const TB = 'TOKEN_B_long_lived_0123456789';
const pageTokenOf = (page: string, holder: string) => `PAGE-${page}-${holder}-pagetoken0123`;
const accounts = (i: Identity) => [...Object.values(i.owned).flat(), ...i.client];
const canAccount = (tok: string, acct: string) => { const i = ids[tok]; return !!i && accounts(i).includes(acct); };
const pageOf = (tok: string) => /^PAGE-(\d+)-\w+-pagetoken0123$/.exec(tok)?.[1] ?? null;
const shape = (o: any) => ({ ...o, account_id: o.account, adset_id: o.type === 'ad' ? o.parent : undefined, campaign_id: o.type === 'adset' ? o.parent : undefined });

before(() => {
  for (const k of KEYS) saved[k] = process.env[k];
  delete process.env.META_APP_SECRETS;
  Object.assign(process.env, { SECRETS_KEY: Buffer.alloc(32, 7).toString('base64'), META_APP_ID: APP, META_APP_SECRET: SECRET,
    META_OAUTH_REDIRECT_URI: 'https://api.example.com/public/meta/oauth/callback' });
  globalThis.fetch = (async (url: any, init: any) => {
    const u = new URL(String(url));
    if (u.hostname !== 'graph.facebook.com') return realFetch(url, init);
    const j = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { 'content-type': 'application/json' } });
    const err = (code: number, message: string, s = 400) => j({ error: { code, message } }, s);
    const path = u.pathname.replace(/^\/v[0-9]+\.0\//, '');
    const tok = u.searchParams.get('access_token') ?? '';
    const method = String(init?.method ?? 'GET');
    if (method !== 'GET' && !path.startsWith('oauth/')) writes.push({ method, path });
    if (failOnce && failOnce.re.test(`${method} ${path}`)) { const f = failOnce; failOnce = null; return err(f.code, f.message, f.status ?? 400); }
    if (path === 'oauth/access_token' && u.searchParams.get('code')) {
      const long = codes.get(u.searchParams.get('code')!);
      if (!long) return err(100, 'This authorization code has been used.');
      codes.delete(u.searchParams.get('code')!);
      return j({ access_token: `SHORT-${long}` });
    }
    if (path === 'oauth/access_token') return j({ access_token: String(u.searchParams.get('fb_exchange_token')).replace(/^SHORT-/, ''), expires_in: 5_184_000 });
    if (path === 'debug_token') {
      const i = ids[u.searchParams.get('input_token') ?? ''];
      return j({ data: i ? { is_valid: i.valid, app_id: APP, type: 'USER', user_id: i.userId, expires_at: i.expiresAt, scopes: i.granted } : { is_valid: false } });
    }
    const me = ids[tok];
    if (path === 'me/permissions' && method === 'DELETE') { if (me) me.valid = false; return j({ success: true }); }
    if (path === 'me/permissions' && me) return j({ data: ALL.map((p) => ({ permission: p, status: me.granted.includes(p) ? 'granted' : 'declined' })) });
    if (me && !me.valid) return err(190, 'Error validating access token');
    const acct = (a: string) => ({ account_id: a, id: `act_${a}`, name: `Ads ${a}`, currency: 'EGP', timezone_name: 'Africa/Cairo', account_status: 1 });
    if (path === 'me/businesses' && me) return j({ data: me.businesses.map((b) => ({ id: b, name: `Biz ${b}`, verification_status: 'verified' })) });
    let m = /^(\d+)\/(owned_ad_accounts|client_ad_accounts|pending_client_ad_accounts|owned_pages|client_pages)$/.exec(path);
    if (m && me) {
      const b = m[1];
      if (m[2] === 'owned_ad_accounts') return j({ data: (me.owned[b] ?? []).map(acct) });
      if (m[2] === 'client_ad_accounts') return j({ data: b === me.businesses[0] ? me.client.map(acct) : [] });
      if (m[2] === 'pending_client_ad_accounts') return j({ data: [] });
      if (m[2] === 'owned_pages') return j({ data: (me.ownedPages[b] ?? []).map((p) => ({ id: p, name: `Page ${p}` })) });
      return j({ data: b === me.businesses[0] ? me.clientPages.map((p) => ({ id: p, name: `Page ${p}` })) : [] });
    }
    if (path === 'me/adaccounts' && me) return j({ data: [] });
    if (path === 'me/accounts' && me) return j({ data: me.pageAdmin.map((p) => ({ id: p, name: `Page ${p}`, access_token: pageTokenOf(p, me.userId), tasks: ['ADVERTISE', 'ANALYZE'] })) });
    m = /^(\d+)\/subscribed_apps$/.exec(path);
    if (m) return pageOf(tok) === m[1] ? j({ success: true }) : err(200, 'Permissions error');
    m = /^act_(\d+)\/campaigns$/.exec(path);
    if (m) {
      if (!canAccount(tok, m[1])) return err(10, 'Application does not have permission for this action');
      return j({ data: [...objects.values()].filter((o) => o.type === 'campaign' && o.account === m![1]).map(shape) });
    }
    m = /^(\d+)\/(adsets|ads|leads|insights)$/.exec(path);
    if (m) {
      const o = objects.get(m[1]);
      if (!o || !canAccount(tok, o.account)) return err(100, 'Unsupported get request. Object does not exist or cannot be loaded due to missing permissions');
      if (m[2] === 'leads') {
        // cursor paging as Meta answers it (limit / after; paging.next only while pages are left)
        const all = [...leads.values()].filter((l) => l.ad_id === m![1]);
        const lim = Number(u.searchParams.get('limit') ?? 25); const from = Number(u.searchParams.get('after') ?? 0);
        const page = all.slice(from, from + lim); const more = from + lim < all.length;
        return j({ data: page, paging: { cursors: { after: String(from + lim) }, ...(more ? { next: 'https://graph.facebook.com/next' } : {}) } });
      }
      if (m[2] === 'insights') return j({ data: insights.get(m[1]) ?? [] });
      // as Meta: ARCHIVED / DELETED objects are listed only when effective_status asks for them
      const want = u.searchParams.get('effective_status');
      const asked: string[] | null = want ? JSON.parse(want) : null;
      const listed = (x: any) => asked ? asked.includes(x.effective_status) : !['ARCHIVED', 'DELETED'].includes(x.effective_status);
      const kids = [...objects.values()].filter((x) => (m![2] === 'adsets' ? x.type === 'adset' && x.parent === m![1]
        : x.type === 'ad' && objects.get(x.parent)?.parent === m![1]) && listed(x));
      return j({ data: kids.map(shape) });
    }
    m = /^(\d+)$/.exec(path);
    if (m) {
      const l = leads.get(m[1]);
      if (l) return pageOf(tok) === l.page || (me && me.pageAdmin.includes(l.page)) ? j(l) : err(10, 'Permission');
      const o = objects.get(m[1]);
      if (!o || !canAccount(tok, o.account)) return err(100, 'Unsupported get request');
      return j(shape(o));
    }
    return err(100, `unexpected ${method} ${path}`);
  }) as typeof fetch;
});

/** what an agency builds in Meta Ads Manager (never through VALUNIVO) */
function adsManager(c: { id: string; account: string; name: string; status?: string; start: string; stop?: string; created: string; daily?: number; lifetime?: number;
  adset: string; page: string; adsetDaily?: number; adsetLifetime?: number; ad: string }) {
  objects.set(c.id, { type: 'campaign', id: c.id, account: c.account, name: c.name, objective: 'OUTCOME_LEADS', status: c.status ?? 'ACTIVE', effective_status: c.status ?? 'ACTIVE',
    start_time: c.start, stop_time: c.stop, created_time: c.created, updated_time: c.created, daily_budget: c.daily ? String(c.daily) : undefined,
    lifetime_budget: c.lifetime ? String(c.lifetime) : undefined });
  objects.set(c.adset, { type: 'adset', id: c.adset, account: c.account, parent: c.id, name: `${c.name} / set`, status: 'ACTIVE', effective_status: 'ACTIVE',
    promoted_object: { page_id: c.page }, daily_budget: c.adsetDaily ? String(c.adsetDaily) : undefined, lifetime_budget: c.adsetLifetime ? String(c.adsetLifetime) : undefined });
  objects.set(c.ad, { type: 'ad', id: c.ad, account: c.account, parent: c.adset, name: `${c.name} / ad`, status: 'ACTIVE', effective_status: 'ACTIVE' });
}
function metaChange(id: string, fields: Record<string, unknown>) {
  Object.assign(objects.get(id), fields, { updated_time: new Date(Date.parse(objects.get(id).updated_time) + 60_000).toISOString() });
}
let leadSeq = 77000;
function metaLead(ad: string, phone: string, name: string, page = '5001') {
  const ado = objects.get(ad); const set = objects.get(ado.parent);
  const id = String(++leadSeq);
  leads.set(id, { id, page, ad_id: ad, adset_id: set.id, campaign_id: set.parent, form_id: '88001', created_time: '2026-12-12T09:30:00+0000',
    field_data: [{ name: 'full_name', values: [name] }, ...(phone ? [{ name: 'phone_number', values: [phone] }] : [])] });
  return id;
}

// ------------------------------------------------------------------ the office, two agencies, the project and channel
let h: Harness; let c: Awaited<ReturnType<typeof cast>>;
const PASS = 'Start#2026x';
const A: any = {}; const B: any = {};
let project = ''; let channel = '';
async function company(name: string, phone: string) {
  const id = (await h.call(c.t.owner, 'POST', '/marketing-companies', { name, kind: 'commission', defaultPct: 1 })).body.company.id;
  assert.equal((await h.call(c.t.owner, 'PATCH', `/leads/partners/${id}/login`, { phone, password: PASS })).status, 200);
  await h.db.query(`UPDATE marketing_companies SET must_change_password = false, device_lock = false WHERE id = $1`, [id]);
  const lg = await h.call(null, 'POST', '/auth/login', { identifier: phone, password: PASS, deviceId: `agency-${phone}-0000` });
  assert.equal(lg.status, 200, JSON.stringify(lg.body));
  return { id, t: lg.body.token as string };
}
async function member(co: string, role: 'manager' | 'media_buyer', phone: string) {
  const u = await h.call(c.t.owner, 'POST', `/marketing-companies/${co}/users`, { name: `${role} ${phone.slice(-3)}`, role, phone, password: PASS });
  assert.equal(u.status, 200, JSON.stringify(u.body));
  await h.db.query(`UPDATE marketing_company_users SET must_change_password = false WHERE id = $1`, [u.body.user.id]);
  const lg = await h.call(null, 'POST', '/auth/login', { identifier: phone, password: PASS, deviceId: `agency-${phone}-0000` });
  assert.equal(lg.status, 200, JSON.stringify(lg.body));
  return { id: u.body.user.id as string, t: lg.body.token as string };
}
/** a read of crm's own per-database rows (its audit log): the router's default for those is core (TEST_SPLIT=1) */
const crmRead = (sql: string, v: unknown[]) => inDomain(h, 'crm', sql, v);
const call = (t: string | null, method: string, path: string, body?: unknown) => h.call(t, method, path, body);
const assetId = async (co: string, kind: string, ext: string) => (await h.db.query(`SELECT id FROM meta_assets WHERE company_id = $1 AND kind = $2 AND external_id = $3`, [co, kind, ext])).rows[0]?.id;
const at = (iso: string) => { h.now.value = new Date(iso); };
const summary = async (t: string, id: string) => { const r = await call(t, 'GET', `/partner/meta-ads/campaigns/${id}`); assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body.campaign; };
const sync = async (t: string) => { const r = await call(t, 'POST', '/partner/meta-ads/sync', {}); assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };
const leadRow = async (metaId: string) => (await h.db.query(`SELECT * FROM leads WHERE meta_lead_id = $1`, [metaId])).rows[0];
const counts = async () => (await h.db.query(`SELECT (SELECT count(*)::int FROM commission_projects) AS projects, (SELECT count(*)::int FROM lead_channels) AS channels`)).rows[0];

before(async () => {
  h = await harness('2026-12-12T10:00:00Z'); c = await cast(h);
  await migrate(h.db); await regrantAppRole(h);
  await h.db.query(`UPDATE employees SET position_key = 'admin_officer' WHERE id = $1`, [c.ids.acc]);
  Object.assign(A, await company('وكالة أ', '01200000501'));
  Object.assign(B, await company('وكالة ب', '01200000602'));
  A.mgr = await member(A.id, 'manager', '01200000511');
  A.buyer = await member(A.id, 'media_buyer', '01200000522');
  B.mgr = await member(B.id, 'manager', '01200000611');
  project = (await h.call(c.t.owner, 'POST', '/exclusive/projects', { name: 'مشروع النيل', ownerName: 'أ. سامي', ownerPhone: '0100' })).body.project.id;
  channel = (await h.db.query(`SELECT id FROM lead_channels WHERE name = 'فيسبوك'`)).rows[0].id;
  // Value's pages: 5001 «Value Group», 5002 «Value Square» — both agencies manage them as client pages; 5099 is A's own page.
  // A: its portfolio 7001 owns ad account 3001, and also reaches 3002 (a client's); a second portfolio 7003 of A owns a Value
  // page (5002 — it must never become «owned» by A). B: its 7002 owns 3101 — and Meta ALSO gives B access to A's 3001.
  ids[TA] = { userId: '81001', granted: ALL, valid: true, businesses: ['7001', '7003'], owned: { '7001': ['3001'] }, client: ['3002'],
    ownedPages: { '7001': ['5099'], '7003': ['5002'] }, clientPages: ['5001'], pageAdmin: ['5001', '5002', '5099'], expiresAt: 1_900_000_000 };
  ids[TB] = { userId: '82002', granted: ALL, valid: true, businesses: ['7002'], owned: { '7002': ['3101'] }, client: ['3001'],
    ownedPages: {}, clientPages: ['5001'], pageAdmin: ['5001'], expiresAt: 1_900_000_000 };
});
after(async () => {
  globalThis.fetch = realFetch;
  for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  await h.close();
});

async function connect(t: string, code: string, token: string) {
  const s = await call(t, 'POST', '/partner/meta-ads/connection/start', {});
  assert.equal(s.status, 200, JSON.stringify(s.body));
  const state = new URL(s.body.url).searchParams.get('state')!;
  codes.set(code, token);
  return h.call(null, 'GET', `/public/meta/oauth/callback?code=${code}&state=${encodeURIComponent(state)}`);
}

// ================================================================== 1. connection
test('1. two agencies connect their own, different Meta identities; tokens are sealed and never returned', async () => {
  assert.equal((await call(A.buyer.t, 'POST', '/partner/meta-ads/connection/start', {})).status, 403, 'a media buyer does not connect Meta');
  assert.equal((await connect(A.mgr.t, 'CODE-A-000000001', TA)).status, 200);
  assert.equal((await connect(B.mgr.t, 'CODE-B-000000001', TB)).status, 200);
  const rows = (await h.db.query(`SELECT company_id, access_token, status FROM meta_connections ORDER BY company_id`)).rows;
  assert.equal(rows.length, 2);
  for (const r of rows) { assert.equal(r.status, 'active'); assert.match(r.access_token, /^enc:v1:/); assert.ok(!r.access_token.includes('TOKEN_')); }
  const st = await call(A.buyer.t, 'GET', '/partner/meta-ads/connection');
  assert.equal(st.status, 200); assert.equal(st.body.connected, true);
  assert.ok(!JSON.stringify(st.body).includes('TOKEN_') && !JSON.stringify(st.body).includes('enc:v1'));
  assert.deepEqual(Object.keys(st.body.can).sort(), ['assets.assign', 'campaign.import', 'campaign.link', 'connection.manage', 'insights.view']);
  assert.equal(st.body.policy, undefined, 'no publishing policy any more');
  assert.equal((await h.db.query(`SELECT access_token FROM integrations WHERE source = 'meta'`)).rows[0]?.access_token ?? null, null, 'the office token is untouched');
});

// ================================================================== 2. pages
test('2. each agency selects eligible Value pages (shared pages allowed); other pages are not selectable; a Value page is never «owned» by an agency', async () => {
  for (const [p, name] of [['5001', 'Value Group'], ['5002', 'Value Square']]) {
    const r = await call(c.t.acc, 'POST', '/integrations/meta/brand-pages', { pageId: p, name, brand: name });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  }
  assert.equal((await call(A.t, 'POST', '/integrations/meta/brand-pages', { pageId: '5099', name: 'x' })).status, 403, 'an agency does not decide what is a Value page');
  for (const x of [A, B]) { const r = await call(x.mgr.t, 'POST', '/partner/meta-ads/discover', {}); assert.equal(r.status, 200, JSON.stringify(r.body)); }
  const as = (await call(A.buyer.t, 'GET', '/partner/meta-ads/assets')).body;
  assert.deepEqual(as.brandPages.map((p: any) => [p.pageId, p.reachable, p.selected]), [['5001', true, false], ['5002', true, false]]);
  const own = as.assets.find((a: any) => a.kind === 'page' && a.externalId === '5099');
  assert.equal(own.selectable, false, 'the agency\'s own page is not a Value page');
  const v2 = as.assets.find((a: any) => a.kind === 'page' && a.externalId === '5002');
  assert.equal(v2.relation, 'brand', 'a Value page in A\'s portfolio is still Value\'s');
  // A declares portfolio 7003 (which holds a Value page) as its own: refused; 7001: pending until the office verifies it
  const bad = await call(A.mgr.t, 'POST', '/partner/meta-ads/portfolios', { businessId: '7003' });
  assert.equal(bad.status, 400); assert.equal(bad.body.error.details.reason, 'brand_portfolio');
  assert.equal((await call(A.mgr.t, 'POST', '/partner/meta-ads/portfolios', { businessId: '7002' })).status, 400, 'a portfolio its Meta does not reach');
  assert.equal((await call(A.mgr.t, 'POST', '/partner/meta-ads/portfolios', { businessId: '7001' })).body.status, 'pending');
  const pf = (await call(c.t.acc, 'GET', '/integrations/meta/portfolios?status=pending')).body.portfolios;
  assert.equal(pf.length, 1);
  assert.equal((await call(c.t.acc, 'POST', `/integrations/meta/portfolios/${pf[0].id}/decide`, { decision: 'verified', note: 'عقد الوكالة' })).status, 200);
  // page selection: only Value pages, only the agency's own asset rows
  const p5099 = await assetId(A.id, 'page', '5099');
  const r0 = await call(A.mgr.t, 'PUT', '/partner/meta-ads/pages', { assetIds: [p5099] });
  assert.equal(r0.status, 400); assert.equal(r0.body.error.details.reason, 'not_brand_page');
  assert.equal((await call(A.buyer.t, 'PUT', '/partner/meta-ads/pages', { assetIds: [] })).status, 403, 'a media buyer does not choose pages');
  const rA = await call(A.mgr.t, 'PUT', '/partner/meta-ads/pages', { assetIds: [await assetId(A.id, 'page', '5001'), await assetId(A.id, 'page', '5002')] });
  assert.equal(rA.status, 200, JSON.stringify(rA.body));
  assert.ok(rA.body.subscribed.every((s: any) => s.ok), 'subscribed to leadgen with the page token');
  assert.equal((await call(B.mgr.t, 'PUT', '/partner/meta-ads/pages', { assetIds: [await assetId(A.id, 'page', '5001')] })).status, 400, 'not B\'s asset row');
  assert.equal((await call(B.mgr.t, 'PUT', '/partner/meta-ads/pages', { assetIds: [await assetId(B.id, 'page', '5001')] })).status, 200, 'the same Value page for B too');
});

// ================================================================== 3. ad accounts
test('3. each agency selects its own ad account; an account another agency selected is refused and recorded, never taken over', async () => {
  const a3001 = await assetId(A.id, 'ad_account', '3001');
  assert.equal((await call(A.buyer.t, 'POST', `/partner/meta-ads/ad-accounts/${a3001}/select`, {})).status, 403);
  const sel = await call(A.mgr.t, 'POST', `/partner/meta-ads/ad-accounts/${a3001}/select`, {});
  assert.equal(sel.status, 200, JSON.stringify(sel.body));
  assert.equal(sel.body.asset.relation, 'owned', 'in A\'s office-verified portfolio');
  const b3001 = await assetId(B.id, 'ad_account', '3001');
  const taken = await call(B.mgr.t, 'POST', `/partner/meta-ads/ad-accounts/${b3001}/select`, {});
  assert.equal(taken.status, 409); assert.equal(taken.body.error.details.reason, 'ad_account_in_use');
  assert.ok(!JSON.stringify(taken.body).includes(A.id) && !JSON.stringify(taken.body).includes('وكالة أ'), 'the other agency is not named');
  assert.equal((await h.db.query(`SELECT count(*)::int n FROM meta_ownership_conflicts WHERE kind = 'ad_account_claim' AND external_id = '3001' AND status = 'open'`)).rows[0].n, 1);
  const bAssets = (await call(B.mgr.t, 'GET', '/partner/meta-ads/assets')).body.assets;
  const b1 = bAssets.find((a: any) => a.externalId === '3001');
  assert.deepEqual([b1.relation, b1.selected, b1.selectedElsewhere], ['access', false, true], 'B\'s access to A\'s account is access, not ownership');
  assert.equal((await call(B.mgr.t, 'POST', `/partner/meta-ads/ad-accounts/${await assetId(B.id, 'ad_account', '3101')}/select`, {})).status, 200);
  // the order of discovery changes nothing: B discovering again keeps A as the one that selected 3001
  await call(B.mgr.t, 'POST', '/partner/meta-ads/discover', {});
  assert.equal((await h.db.query(`SELECT company_id FROM meta_assets WHERE kind = 'ad_account' AND external_id = '3001' AND selected`)).rows[0].company_id, A.id);
});

// ================================================================== 4. VALUNIVO campaigns
test('4. each agency creates its VALUNIVO campaign on an existing project and channel, with its page(s) and ad account — nothing new is created', async () => {
  const before0 = await counts();
  // the form's choices: existing projects and channels, and only the company's OWN selected ad account(s) and Value page(s)
  const optA = (await call(A.t, 'GET', '/partner/campaigns/options')).body;
  assert.ok(optA.projects.some((x: any) => x.id === project) && optA.channels.some((x: any) => x.id === channel));
  assert.deepEqual(optA.adAccounts.map((x: any) => x.id), ['3001'], 'B\'s account is not offered to A');
  assert.deepEqual(optA.pages.map((x: any) => x.id).sort(), ['5001', '5002'], 'the Value pages A selected — never 5099, not a Value page');
  assert.deepEqual((await call(B.t, 'GET', '/partner/campaigns/options')).body.pages.map((x: any) => x.id), ['5001'], 'B selected only 5001');
  assert.deepEqual((await call(B.t, 'GET', '/partner/campaigns/options')).body.adAccounts.map((x: any) => x.id), ['3101']);
  const bad = await call(A.t, 'POST', '/partner/campaigns', { name: 'حملة غلط', projectId: project, channelId: channel, metaAdAccountId: '3101' });
  assert.equal(bad.status, 400, 'an ad account A did not select');
  assert.equal((await call(A.t, 'POST', '/partner/campaigns', { name: 'حملة غلط', projectId: project, channelId: channel, metaPageIds: ['5099'] })).status, 400, 'not a Value page');
  const ra = await call(A.t, 'POST', '/partner/campaigns', { name: 'النيل — أ', projectId: project, channelId: channel, metaAdAccountId: 'act_3001', metaPageIds: ['5001'] });
  assert.equal(ra.status, 201, JSON.stringify(ra.body));
  assert.deepEqual([ra.body.campaign.metaAdAccountId, ra.body.campaign.metaPageIds], ['3001', ['5001']]);
  A.lc = ra.body.campaign.id;
  const rb = await call(B.t, 'POST', '/partner/campaigns', { name: 'النيل — ب', projectId: project, channelId: channel, metaAdAccountId: '3101', metaPageIds: ['5001'] });
  assert.equal(rb.status, 201, JSON.stringify(rb.body));
  B.lc = rb.body.campaign.id;
  assert.deepEqual(await counts(), before0, 'no project or channel was created');
  const lc = (await h.db.query(`SELECT marketing_company_id, project_id, channel_id FROM lead_campaigns WHERE id = $1`, [A.lc])).rows[0];
  assert.deepEqual([lc.marketing_company_id, lc.project_id, lc.channel_id], [A.id, project, channel]);
});

// ================================================================== 5. association
test('5. the Meta campaigns built in Ads Manager are found and associated; mismatches and other agencies are refused', async () => {
  adsManager({ id: '41001', account: '3001', name: 'Nile A', start: '2026-12-10T08:00:00+0000', created: '2026-12-01T12:00:00+0000', daily: 50000,
    adset: '42001', page: '5001', ad: '43001' });
  adsManager({ id: '41002', account: '3001', name: 'Own page A', start: '2026-12-10T08:00:00+0000', created: '2026-12-01T12:00:00+0000', daily: 10000,
    adset: '42002', page: '5099', ad: '43002' });
  adsManager({ id: '41101', account: '3101', name: 'Nile B', start: '2026-12-11T00:00:00+0000', stop: '2026-12-13T00:00:00+0000', created: '2026-12-05T12:00:00+0000',
    adset: '42101', page: '5001', adsetLifetime: 1200000, ad: '43101' });
  const a3001 = await assetId(A.id, 'ad_account', '3001');
  const rem = await call(A.buyer.t, 'GET', `/partner/meta-ads/accounts/${a3001}/remote-campaigns`);
  assert.equal(rem.status, 200, JSON.stringify(rem.body));
  assert.deepEqual(rem.body.campaigns.map((x: any) => [x.metaCampaignId, x.state]).sort(), [['41001', 'new'], ['41002', 'new']]);
  assert.equal((await call(B.mgr.t, 'GET', `/partner/meta-ads/accounts/${await assetId(B.id, 'ad_account', '3001')}/remote-campaigns`)).status, 400,
    'B cannot read campaigns of an account it did not select');
  assert.equal((await call(A.buyer.t, 'POST', '/partner/meta-ads/import', { adAccountId: a3001, metaCampaignIds: ['41001'], leadCampaignId: A.lc })).status, 403,
    'a media buyer imports but does not associate');
  const imp = await call(A.mgr.t, 'POST', '/partner/meta-ads/import', { adAccountId: a3001, metaCampaignIds: ['41001', '41002'], leadCampaignId: A.lc });
  assert.equal(imp.status, 200, JSON.stringify(imp.body));
  assert.deepEqual(imp.body.linked.map((x: any) => [x.metaCampaignId, x.ok, x.reason ?? null]), [['41001', true, null], ['41002', false, 'page_mismatch']]);
  A.camp = (await h.db.query(`SELECT id FROM meta_ad_campaigns WHERE company_id = $1 AND meta_campaign_id = '41001'`, [A.id])).rows[0].id;
  assert.deepEqual((await h.db.query(`SELECT meta_campaign_ids FROM lead_campaigns WHERE id = $1`, [A.lc])).rows[0].meta_campaign_ids, ['41001']);
  // B: import, then associate with PATCH …/link; B cannot associate A's Meta campaign, by any route
  const b3101 = await assetId(B.id, 'ad_account', '3101');
  assert.equal((await call(B.mgr.t, 'POST', '/partner/meta-ads/import', { adAccountId: b3101 })).status, 200);
  B.camp = (await h.db.query(`SELECT id FROM meta_ad_campaigns WHERE company_id = $1 AND meta_campaign_id = '41101'`, [B.id])).rows[0].id;
  const l = await call(B.mgr.t, 'PATCH', `/partner/meta-ads/campaigns/${B.camp}/link`, { leadCampaignId: B.lc });
  assert.equal(l.status, 200, JSON.stringify(l.body));
  assert.equal(l.body.campaign.linkedCampaign.id, B.lc);
  assert.equal((await call(B.mgr.t, 'PATCH', `/partner/meta-ads/campaigns/${A.camp}/link`, { leadCampaignId: B.lc })).status, 404);
  assert.equal((await call(B.mgr.t, 'PATCH', `/partner/meta-ads/campaigns/${B.camp}/link`, { leadCampaignId: A.lc })).status, 400, 'not B\'s VALUNIVO campaign');
  const legacy = await call(B.t, 'PATCH', `/leads/campaigns/${B.lc}/partner`, { metaCampaignIds: ['41101', '41001'] });
  assert.equal(legacy.status, 409, JSON.stringify(legacy.body));
  assert.equal(legacy.body.error.details.reason, 'lead_mapping_conflict');
  assert.deepEqual((await h.db.query(`SELECT meta_campaign_ids FROM lead_campaigns WHERE id = $1`, [A.lc])).rows[0].meta_campaign_ids, ['41001'], 'A\'s mapping untouched');
  assert.deepEqual((await h.db.query(`SELECT meta_campaign_ids FROM lead_campaigns WHERE id = $1`, [B.lc])).rows[0].meta_campaign_ids, ['41101']);
  // the database itself refuses a second mapping, whatever writes it
  await assert.rejects(h.db.query(`UPDATE lead_campaigns SET meta_campaign_ids = '{41001}' WHERE id = $1`, [B.lc]), /lead_campaigns_meta_campaign_unique|Meta campaign/);
});

// ================================================================== 6, 7. leads
test('FZ-03: an Ad ID is linked only by whoever holds it — a company its own synced ad, the office never an ad a company holds', async () => {
  // the ads are synced in the agencies' accounts (43001 on A's 3001, 43101 on B's)
  assert.equal(Number((await h.db.query(`SELECT count(DISTINCT meta_ad_id) FROM meta_ads WHERE meta_ad_id IN ('43001', '43101')`)).rows[0].count), 2);
  const adsOf = async (lc: string) => (await h.db.query(`SELECT meta_ad_ids FROM lead_campaigns WHERE id = $1`, [lc])).rows[0].meta_ad_ids ?? [];
  const beforeB = await adsOf(B.lc);
  // B writes A's ad on its own campaign: its Click-to-WhatsApp leads would be routed to B
  const stolen = await call(B.t, 'PATCH', `/leads/campaigns/${B.lc}/partner`, { metaAdIds: ['43001'] });
  assert.equal(stolen.status, 409, JSON.stringify(stolen.body));
  assert.equal(stolen.body.error.details.reason, 'meta_ad_held_by_company');
  assert.ok(!JSON.stringify(stolen.body).includes(A.id), 'B is not told who holds it');
  assert.deepEqual(await adsOf(B.lc), beforeB, 'a refusal writes nothing');
  // B's own ad: accepted; A's own ad on A's campaign: accepted
  const own = await call(B.t, 'PATCH', `/leads/campaigns/${B.lc}/partner`, { metaAdIds: ['43101'] });
  assert.equal(own.status, 200, JSON.stringify(own.body));
  assert.deepEqual(await adsOf(B.lc), ['43101']);
  const ownA = await call(A.t, 'PATCH', `/leads/campaigns/${A.lc}/partner`, { metaAdIds: ['43001'] });
  assert.equal(ownA.status, 200, JSON.stringify(ownA.body));
  // saving again what is already there is not a new link (the screens send the list with every save)
  assert.equal((await call(B.t, 'PATCH', `/leads/campaigns/${B.lc}/partner`, { metaAdIds: ['43101'] })).status, 200);
  // the companies unlink their ads (removing is never refused): what is left is the ownership rule alone
  assert.equal((await call(A.t, 'PATCH', `/leads/campaigns/${A.lc}/partner`, { metaAdIds: [] })).status, 200);
  assert.equal((await call(B.t, 'PATCH', `/leads/campaigns/${B.lc}/partner`, { metaAdIds: [] })).status, 200);
  // the office: an ad a company holds — even linked nowhere — is refused on an office campaign; an ad nobody holds (its own account) is free
  const lc = (await h.db.query(`SELECT project_id, channel_id FROM lead_campaigns WHERE id = $1`, [A.lc])).rows[0];
  const held = await call(c.t.acc, 'POST', '/leads/campaigns', { name: 'حملة مكتب FZ-03', channelId: lc.channel_id, projectId: lc.project_id, metaAdIds: ['43101'] });
  assert.equal(held.status, 409, JSON.stringify(held.body));
  assert.equal(held.body.error.details.reason, 'meta_ad_held_by_company');
  assert.equal((await h.db.query(`SELECT count(*)::int AS n FROM lead_campaigns WHERE name = 'حملة مكتب FZ-03'`)).rows[0].n, 0, 'refused = not created');
  const free = await call(c.t.acc, 'POST', '/leads/campaigns', { name: 'حملة مكتب FZ-03', channelId: lc.channel_id, projectId: lc.project_id, metaAdIds: ['49998'] });
  assert.equal(free.status, 201, JSON.stringify(free.body));
});

test('6/7. leads of each Meta campaign reach the right CRM campaign, project and channel with full attribution — once', async () => {
  const la = metaLead('43001', '01012345601', 'عميل أ1');
  const la2 = metaLead('43001', '01012345602', 'عميل أ2');
  const lb = metaLead('43101', '01012345611', 'عميل ب1');
  // A's first lead arrives by webhook (read with a page token), the rest by the agencies' own pulls
  const hook = { object: 'page', entry: [{ id: '5001', changes: [{ field: 'leadgen', value: { leadgen_id: la, page_id: '5001' } }] }] };
  const w = await h.call(null, 'POST', '/public/hooks/meta', hook);
  assert.equal(w.status, 200, JSON.stringify(w.body)); assert.equal(w.body.added, 1);
  const sa = await sync(A.buyer.t); const sb = await sync(B.mgr.t);
  assert.equal(sa.ok, true); assert.equal(sb.ok, true);
  assert.equal(sa.complete, true, JSON.stringify(sa)); assert.equal(sb.complete, true, JSON.stringify(sb));
  for (const [id, x, lc, ad, adset, cmp, acct] of [[la, A, A.lc, '43001', '42001', '41001', '3001'], [la2, A, A.lc, '43001', '42001', '41001', '3001'],
    [lb, B, B.lc, '43101', '42101', '41101', '3101']] as const) {
    const l = await leadRow(id);
    assert.ok(l, `lead ${id} stored`);
    assert.deepEqual([l.campaign_id, l.project_id, l.channel_id, l.attributed_company_id, l.meta_campaign_id, l.meta_adset_id, l.meta_ad_id, l.meta_ad_account_id],
      [lc, project, channel, x.id, cmp, adset, ad, acct]);
  }
  assert.equal((await leadRow(la)).meta_page_id, '5001', 'the webhook knows the page');
  // 7: the webhook again, and both pulls again: nothing new
  assert.equal((await h.call(null, 'POST', '/public/hooks/meta', hook)).body.added, 0);
  await sync(A.buyer.t); await sync(B.mgr.t);
  assert.equal((await h.db.query(`SELECT count(*)::int n FROM leads WHERE meta_lead_id IS NOT NULL`)).rows[0].n, 3);
  // each agency sees its own only
  const sA = await summary(A.buyer.t, A.camp);
  assert.equal(sA.leads.count, 2);
  assert.equal((await call(B.mgr.t, 'GET', `/partner/meta-ads/campaigns/${A.camp}`)).status, 404);
  assert.ok(!(await call(B.mgr.t, 'GET', '/partner/leads')).body.leads.some((x: any) => x.campaignId === A.lc));
});

// ================================================================== 8. budget and spend
test('8. budgets (daily / lifetime, campaign / ad set level, minor unit) and spend (Meta-reported, its period) stay distinct; nothing is changed on Meta', async () => {
  insights.set('41001', [
    { campaign_id: '41001', date_start: '2026-12-10', date_stop: '2026-12-10', account_currency: 'EGP', impressions: '1000', spend: '120.50' },
    { campaign_id: '41001', date_start: '2026-12-11', date_stop: '2026-12-11', account_currency: 'EGP', impressions: '900', spend: '80.00' }]);
  insights.set('41101', [{ campaign_id: '41101', date_start: '2026-12-11', date_stop: '2026-12-11', account_currency: 'EGP', impressions: '500', spend: '45.25' }]);
  await sync(A.buyer.t); await sync(B.mgr.t);
  const a = await summary(A.buyer.t, A.camp);
  assert.deepEqual(a.budget.daily, { minor: 50000, amount: 500 });
  assert.equal(a.budget.lifetime, null); assert.equal(a.budget.level, 'campaign'); assert.equal(a.budget.currency, 'EGP');
  assert.deepEqual(a.spend.byCurrency, [{ currency: 'EGP', amount: 200.5, daysReported: 2 }]);
  assert.deepEqual([a.spend.from, a.spend.through, a.spend.complete], ['2026-12-10', '2026-12-11', true]);
  const b = await summary(B.mgr.t, B.camp);
  assert.equal(b.budget.daily, null); assert.equal(b.budget.lifetime, null); assert.equal(b.budget.level, 'ad_set');
  assert.deepEqual(b.budget.adSets.map((s: any) => [s.daily, s.lifetime]), [[null, { minor: 1200000, amount: 12000 }]]);
  assert.deepEqual(b.spend.byCurrency, [{ currency: 'EGP', amount: 45.25, daysReported: 1 }]);
  // Meta changed the budget in Ads Manager: VALUNIVO follows, it never sets one
  metaChange('41001', { daily_budget: '75000' });
  await sync(A.buyer.t);
  assert.deepEqual((await summary(A.buyer.t, A.camp)).budget.daily, { minor: 75000, amount: 750 });
});

// ================================================================== 9. start and status
test('9. the start is Meta\'s start_time (not the creation time) and the status follows Meta', async () => {
  const a = await summary(A.buyer.t, A.camp);
  assert.deepEqual(a.start, { at: '2026-12-10T08:00:00.000Z', basis: 'meta_start_time' });
  assert.equal(a.createdOnMeta, '2026-12-01T12:00:00.000Z');
  assert.deepEqual([a.status.effectiveStatus, a.status.running, a.stop], ['ACTIVE', true, null]);
  assert.deepEqual(a.runs, [{ startedAt: '2026-12-10T08:00:00.000Z', startBasis: 'meta_start_time', stoppedAt: null, stopBasis: null, stopStatus: null }]);
  const b = await summary(B.mgr.t, B.camp);
  assert.equal(b.start.at, '2026-12-11T00:00:00.000Z'); assert.equal(b.scheduledStop, '2026-12-13T00:00:00.000Z');
});

// ================================================================== 10, 11. stop and duration
test('10/11. a stop gets a reliable record (Meta\'s stop_time when it ended by schedule, else the observation, marked); the duration excludes stopped time', async () => {
  at('2026-12-13T10:00:00Z');
  metaChange('41001', { status: 'PAUSED', effective_status: 'PAUSED' });   // paused in Ads Manager — Meta gives no time for that
  await sync(A.buyer.t); await sync(B.mgr.t);
  const a = await summary(A.buyer.t, A.camp);
  assert.equal(a.status.running, false);
  assert.deepEqual(a.stop, { at: '2026-12-13T10:00:00.000Z', basis: 'observed', status: 'PAUSED' });
  assert.equal(a.operating.days, 3.08); assert.equal(a.operating.approximate, true, 'the stop is an observation'); assert.equal(a.operating.running, false);
  const b = await summary(B.mgr.t, B.camp);   // ended by its schedule (stop_time passed, still ACTIVE on Meta)
  assert.deepEqual([b.status.running, b.stop.at, b.stop.basis], [false, '2026-12-13T00:00:00.000Z', 'meta_stop_time']);
  // Meta's start and stop bound it (2 days), but VALUNIVO first read it on 12-12, a day after its start: a pause before
  // that would not have been seen, so the length is not exact (review 2026-12-12; it was reported exact before)
  assert.deepEqual([b.operating.days, b.operating.approximate], [2, true]);
  // time passing while stopped adds nothing
  at('2026-12-14T10:00:00Z'); await sync(A.buyer.t);
  assert.equal((await summary(A.buyer.t, A.camp)).operating.days, 3.08);
});

// ================================================================== 12. resume
test('12. a resumed campaign opens a new period; the earlier period is kept exactly', async () => {
  const before0 = (await summary(A.buyer.t, A.camp)).runs[0];
  metaChange('41001', { status: 'ACTIVE', effective_status: 'ACTIVE' });
  await sync(A.buyer.t);
  at('2026-12-15T10:00:00Z'); await sync(A.buyer.t);
  const a = await summary(A.buyer.t, A.camp);
  assert.equal(a.runs.length, 2);
  assert.deepEqual(a.runs[0], before0, 'history untouched');
  assert.deepEqual([a.runs[1].startedAt, a.runs[1].startBasis, a.runs[1].stoppedAt], ['2026-12-14T10:00:00.000Z', 'observed', null]);
  assert.deepEqual([a.status.running, a.stop, a.operating.days, a.operating.running], [true, null, 4.08, true]);
  assert.equal(a.start.at, '2026-12-10T08:00:00.000Z', 'the start stays the first start');
});

// ================================================================== 14. failures
test('14. a failed or partial pass never advances the lead checkpoint, so no lead is lost', async () => {
  const cp = async () => (await h.db.query(`SELECT leads_synced_at FROM meta_ad_campaigns WHERE id = $1`, [A.camp])).rows[0].leads_synced_at?.toISOString() ?? null;
  const cp0 = await cp();
  at('2026-12-15T11:00:00Z');
  const l1 = metaLead('43001', '01012345603', 'عميل أثناء العطل');
  failOnce = { re: /^GET 43001\/leads$/, code: 2, message: 'An unexpected error has occurred. Please retry your request later.', status: 500 };
  const s1 = await sync(A.buyer.t);
  assert.equal(s1.complete, false);
  assert.equal(await cp(), cp0, 'checkpoint not moved');
  assert.equal(await leadRow(l1), undefined);
  // the ads could not be read this pass: the leads step does not conclude either
  failOnce = { re: /^GET 41001\/ads$/, code: 2, message: 'temporary', status: 500 };
  at('2026-12-15T11:05:00Z');
  const s2 = await sync(A.buyer.t);
  assert.equal(s2.complete, false); assert.equal(await cp(), cp0);
  // next good pass: the lead arrives, the checkpoint moves
  at('2026-12-15T11:10:00Z');
  const s3 = await sync(A.buyer.t);
  assert.equal(s3.complete, true, JSON.stringify(s3));
  assert.ok(await leadRow(l1));
  assert.equal(await cp(), '2026-12-15T11:10:00.000Z');
  // a lead Meta sent without a phone: reported, the checkpoint still moves (it can never be stored)
  metaLead('43001', '', 'بدون رقم');
  at('2026-12-15T11:15:00Z');
  const s4 = await sync(A.buyer.t);
  assert.equal(s4.leadsRejected, 1); assert.equal(await cp(), '2026-12-15T11:15:00.000Z');
});

// ================================================================== lead paging (review 2026-12-12)
test('an ad with more than 1000 leads in its window: every page is read, every lead arrives, the checkpoint moves', async () => {
  const n0 = Number((await h.db.query(`SELECT count(*) FROM leads WHERE meta_campaign_id = '41001'`)).rows[0].count);
  const made: string[] = [];
  // META_BENCH_LEADS (optional, the Neon measurement): how many leads; the default 1050 is the review's case
  const N = Number(process.env.META_BENCH_LEADS || 1050), perPass: number[] = [];
  // META_BENCH_STATS_URLS (optional, a local profile): servers with pg_stat_statements — reset here, the busiest statements printed at the end
  const statUrls = (process.env.META_BENCH_STATS_URLS ?? '').split(',').filter(Boolean);
  for (const u of statUrls) { const p = new pg.Pool({ connectionString: u, max: 1 }); await p.query('SELECT pg_stat_statements_reset()'); await p.end(); }
  const t0 = performance.now();
  for (let i = 0; i < N; i++) made.push(metaLead('43001', `0115${String(i).padStart(7, '0')}`, `عميل كثير ${i}`));
  try {
  at('2026-12-15T11:20:00Z');
  let s = await sync(A.buyer.t);
  let added = s.leadsAdded, passes = 1; perPass.push(s.leadsAdded);
  // a manual pass has a time budget: on a slow runner (or with the split's relay after each commit, ≈2× per lead) it
  // may stop before the 1050th lead. It then never moves the checkpoint, and the next pass continues — every pass makes
  // progress, nothing is lost, nothing is taken twice (counted below). A fast runner: one pass, as before.
  // the lead checkpoint moves only once every lead of the window is in; a later stage of the same pass (insights) may still
  // run out of time and leave the PASS incomplete — then the next pass finds nothing new (2026-12-14, PG16 runner)
  let cpMoved = s.leadCheckpointsAdvanced > 0;
  while (!s.complete && passes < Number(process.env.META_BENCH_MAX_PASSES || 30)) {
    if (cpMoved) assert.equal(added, N, 'the lead checkpoint moved only after every lead arrived');
    else assert.ok(s.leadsAdded > 0, 'every pass makes progress until the checkpoint moves');
    s = await sync(A.buyer.t); added += s.leadsAdded; passes++; perPass.push(s.leadsAdded);
    cpMoved ||= s.leadCheckpointsAdvanced > 0;
  }
  const ms = performance.now() - t0;
  // one round trip to each database the sync uses (the runner's distance to it), to read msPerLead against
  const rtt = async (q: { query: (t: string) => Promise<unknown> }) => {
    const t = performance.now(); for (let i = 0; i < 20; i++) await q.query('SELECT 1'); return +((performance.now() - t) / 20).toFixed(1);
  };
  console.error('[meta-bench] ' + JSON.stringify({ split: process.env.TEST_SPLIT === '1', leads: N, passes, perPass,
    rttMs: h.split ? { core: await rtt(h.split.core), crm: await rtt(h.split.crm) } : { single: await rtt(h.db) },
    seconds: +(ms / 1000).toFixed(1), msPerLead: +(ms / N).toFixed(1), leadsPerSecond: +(N * 1000 / ms).toFixed(1) }));
  for (const u of statUrls) {
    const p = new pg.Pool({ connectionString: u, max: 1 });
    const r = (await p.query(`SELECT calls, round(total_exec_time::numeric, 1) AS ms, left(regexp_replace(query, '\\s+', ' ', 'g'), 110) AS q
      FROM pg_stat_statements WHERE query NOT LIKE '%pg_stat_statements%' ORDER BY calls DESC LIMIT 25`)).rows;
    console.error(`[meta-bench-stats] ${new URL(u).port}: ${r.reduce((a, x) => a + Number(x.calls), 0)} calls in top 25\n` + r.map((x) => `  ${x.calls}\t${x.ms}ms\t${x.q}`).join('\n'));
    await p.end();
  }
  assert.equal(s.complete, true, JSON.stringify(s));
  assert.equal(added, N, 'leads past the 10th page arrive too');
  const n1 = Number((await h.db.query(`SELECT count(*) FROM leads WHERE meta_campaign_id = '41001'`)).rows[0].count);
  assert.equal(n1 - n0, N);
  assert.ok(await leadRow(made.at(-1)!), 'the last page\'s lead is in the CRM');
  const cp = (await h.db.query(`SELECT leads_synced_at FROM meta_ad_campaigns WHERE id = $1`, [A.camp])).rows[0].leads_synced_at.toISOString();
  assert.equal(cp, '2026-12-15T11:20:00.000Z');
  // the next pass reads them again (the fake ignores the time filter) and adds none: no duplicates
  at('2026-12-15T11:25:00Z');
  assert.equal((await sync(A.buyer.t)).leadsAdded, 0);
  } finally { for (const id of made) leads.delete(id); }
});

// ================================================================== ad sets and archived ads (review §23.4)
test('every ad set paused in Ads Manager (the campaign still ACTIVE): the period closes, observed; un-pausing one opens a new period', async () => {
  const before = (await summary(A.buyer.t, A.camp)).runs.length;
  at('2026-12-15T12:00:00Z');
  objects.get('42001').status = 'PAUSED'; objects.get('42001').effective_status = 'PAUSED';   // the campaign's own status does not change
  await sync(A.buyer.t);
  let a = await summary(A.buyer.t, A.camp);
  assert.deepEqual([a.status.effectiveStatus, a.status.delivery, a.status.running], ['ACTIVE', 'ADSETS_PAUSED', false]);
  assert.deepEqual(a.stop, { at: '2026-12-15T12:00:00.000Z', basis: 'observed', status: 'ADSETS_PAUSED' });
  assert.equal(a.runs.length, before);
  const days = a.operating.days;
  at('2026-12-15T18:00:00Z'); await sync(A.buyer.t);
  assert.equal((await summary(A.buyer.t, A.camp)).operating.days, days, 'paused ad sets add no operating time');
  objects.get('42001').status = 'ACTIVE'; objects.get('42001').effective_status = 'ACTIVE';
  at('2026-12-15T19:00:00Z'); await sync(A.buyer.t);
  a = await summary(A.buyer.t, A.camp);
  assert.deepEqual([a.status.delivery, a.status.running, a.runs.length], ['ACTIVE', true, before + 1]);
  assert.deepEqual([a.runs.at(-1).startedAt, a.runs.at(-1).startBasis], ['2026-12-15T19:00:00.000Z', 'observed']);
});

test('an ad archived in Ads Manager before VALUNIVO first read it: it is listed and its leads arrive', async () => {
  objects.set('43009', { type: 'ad', id: '43009', account: '3001', parent: '42001', name: 'Nile A / archived ad', status: 'ARCHIVED', effective_status: 'ARCHIVED' });
  const l = metaLead('43009', '01012345690', 'عميل إعلان مؤرشف');
  try {
    at('2026-12-15T19:10:00Z');
    const s = await sync(A.buyer.t);
    assert.equal(s.complete, true, JSON.stringify(s));
    const ad = (await h.db.query(`SELECT effective_status FROM meta_ads WHERE meta_ad_id = '43009'`)).rows[0];
    assert.equal(ad?.effective_status, 'ARCHIVED');
    const row = await leadRow(l);
    assert.ok(row, 'the archived ad\'s lead is in the CRM');
    assert.equal(row.meta_campaign_id, '41001');
  } finally { leads.delete(l); }
});

// ================================================================== association history
test('a changed association moves only future leads; leads already received keep their campaign and attribution', async () => {
  const lc2 = await call(A.t, 'POST', '/partner/campaigns', { name: 'النيل — أ (2)', projectId: project, channelId: channel, metaAdAccountId: '3001', metaPageIds: ['5001'] });
  assert.equal(lc2.status, 201);
  const old = (await h.db.query(`SELECT id, campaign_id, attributed_company_id FROM leads WHERE meta_campaign_id = '41001' ORDER BY id`)).rows;
  assert.equal((await call(A.mgr.t, 'PATCH', `/partner/meta-ads/campaigns/${A.camp}/link`, { leadCampaignId: lc2.body.campaign.id })).status, 200);
  assert.deepEqual((await h.db.query(`SELECT meta_campaign_ids FROM lead_campaigns WHERE id = $1`, [A.lc])).rows[0].meta_campaign_ids, []);
  const after0 = (await h.db.query(`SELECT id, campaign_id, attributed_company_id FROM leads WHERE meta_campaign_id = '41001' ORDER BY id`)).rows;
  assert.deepEqual(after0, old);
  const n = metaLead('43001', '01012345604', 'بعد النقل');
  at('2026-12-15T12:00:00Z'); await sync(A.buyer.t);
  assert.equal((await leadRow(n)).campaign_id, lc2.body.campaign.id);
  // the VALUNIVO campaign's ad account cannot be changed under an associated Meta campaign
  const ch = await call(A.t, 'PATCH', `/partner/campaigns/${lc2.body.campaign.id}`, { metaAdAccountId: null, metaPageIds: ['5002'] });
  assert.equal(ch.status, 409); assert.equal(ch.body.error.details.reason, 'associated_mismatch');
  A.lc2 = lc2.body.campaign.id;
});

// ================================================================== 13. isolation and the office's decisions
test('13. one agency cannot read, change or claim another\'s assets or mappings; the office decides a contested ad account', async () => {
  const aAcct = await assetId(A.id, 'ad_account', '3001');
  assert.equal((await call(B.mgr.t, 'POST', `/partner/meta-ads/ad-accounts/${aAcct}/select`, {})).status, 404);
  assert.equal((await call(B.mgr.t, 'POST', `/partner/meta-ads/ad-accounts/${aAcct}/deselect`, {})).body.changed, false);
  assert.equal((await h.db.query(`SELECT selected FROM meta_assets WHERE id = $1`, [aAcct])).rows[0].selected, true);
  const list = (await call(B.mgr.t, 'GET', '/partner/meta-ads/campaigns')).body.campaigns;
  assert.deepEqual(list.map((x: any) => x.metaCampaignId), ['41101']);
  assert.equal((await call(B.mgr.t, 'GET', `/partner/meta-ads/reports?campaignId=${A.camp}`)).body.rows.length, 0);
  assert.equal((await call(B.t, 'PATCH', `/partner/campaigns/${A.lc}`, { name: 'مسروقة' })).status, 404);
  // the office: conflicts are listed for it; it gives 3001 to B with a reason — A's selection ends, history stays
  const cf = (await call(c.t.acc, 'GET', '/integrations/meta/ownership-conflicts')).body.conflicts.find((x: any) => x.kind === 'ad_account_claim');
  assert.ok(cf);
  assert.equal((await call(B.mgr.t, 'GET', '/integrations/meta/ownership-conflicts')).status, 403);
  assert.equal((await call(c.t.acc, 'POST', `/integrations/meta/ownership-conflicts/${cf.id}/resolve`, { decision: 'ad_account_reassigned' })).status, 400, 'a reason is required');
  const leadsBefore = (await h.db.query(`SELECT id, campaign_id, attributed_company_id, meta_ad_account_id FROM leads WHERE meta_campaign_id = '41001' ORDER BY id`)).rows;
  const rs = await call(c.t.acc, 'POST', `/integrations/meta/ownership-conflicts/${cf.id}/resolve`, { decision: 'ad_account_reassigned', note: 'العميل نقل الحساب لوكالة ب' });
  assert.equal(rs.status, 200, JSON.stringify(rs.body));
  const sel = (await h.db.query(`SELECT company_id, release_reason FROM meta_assets WHERE kind = 'ad_account' AND external_id = '3001' ORDER BY selected DESC`)).rows;
  assert.deepEqual(sel.map((x) => x.company_id), [B.id, A.id]); assert.equal(sel[1].release_reason, 'office_decision');
  assert.equal((await h.db.query(`SELECT external_access FROM meta_ad_campaigns WHERE id = $1`, [A.camp])).rows[0].external_access, 'lost');
  assert.deepEqual((await h.db.query(`SELECT id, campaign_id, attributed_company_id, meta_ad_account_id FROM leads WHERE meta_campaign_id = '41001' ORDER BY id`)).rows, leadsBefore,
    'leads keep their campaign and attribution');
  // A's mapping to its VALUNIVO campaign is not handed over by itself: B's association would be refused until the office transfers it
  assert.equal((await call(B.mgr.t, 'POST', '/partner/meta-ads/import', { adAccountId: await assetId(B.id, 'ad_account', '3001'), metaCampaignIds: ['41001'],
    leadCampaignId: B.lc })).body.linked[0].ok, false);
});

// ================================================================== the office's report and brand pages
test('office: every agency\'s campaigns read only; retiring a Value page ends its selections', async () => {
  const r = await call(c.t.acc, 'GET', '/integrations/meta/campaign-report?current=false');
  assert.equal(r.status, 200);
  assert.ok(r.body.campaigns.some((x: any) => x.company.id === A.id) && r.body.campaigns.some((x: any) => x.company.id === B.id));
  assert.ok(!JSON.stringify(r.body).includes('TOKEN_'));
  assert.equal((await call(A.t, 'GET', '/integrations/meta/campaign-report')).status, 403);
  assert.equal((await call(c.t.acc, 'PATCH', '/integrations/meta/brand-pages/5002', { active: false })).status, 200);
  assert.equal((await h.db.query(`SELECT count(*)::int n FROM meta_assets WHERE kind = 'page' AND external_id = '5002' AND selected`)).rows[0].n, 0);
});

// ================================================================== out of scope
test('the advertising-management routes are gone: VALUNIVO does not create, publish, pause or budget Meta campaigns', async () => {
  for (const [m, p] of [['POST', '/partner/meta-ads/campaigns'], ['PUT', `/partner/meta-ads/campaigns/${A.camp}`], ['POST', `/partner/meta-ads/campaigns/${A.camp}/publish`],
    ['POST', `/partner/meta-ads/campaigns/${A.camp}/submit`], ['POST', `/partner/meta-ads/campaigns/${A.camp}/approve`], ['POST', `/partner/meta-ads/campaign/${A.camp}/status`],
    ['PATCH', `/partner/meta-ads/adset/${A.camp}/live`], ['PATCH', '/partner/meta-ads/policy'], ['GET', '/partner/meta-ads/projects']] as const) {
    assert.equal((await call(A.t, m, p, m === 'GET' ? undefined : {})).status, 404, `${m} ${p}`);
  }
  const allowed = writes.filter((w) => !(w.method === 'POST' && /^\d+\/subscribed_apps$/.test(w.path)) && !(w.method === 'DELETE' && w.path === 'me/permissions'));
  assert.deepEqual(allowed, [], 'the only writes to Meta were leadgen page subscriptions');
});

// ================================================================== 15. the rest of the CRM
test('15. campaigns, projects, channels and leads without Meta work as before', async () => {
  const off = await call(c.t.acc, 'POST', '/leads/campaigns', { name: 'حملة المكتب', channelId: channel, projectId: project });
  assert.equal(off.status, 201, JSON.stringify(off.body));
  assert.equal((await call(c.t.acc, 'PATCH', `/leads/campaigns/${off.body.campaign.id}`, { name: 'حملة المكتب 2' })).status, 200);
  const man = await call(A.t, 'POST', '/partner/leads', { campaignId: A.lc, fullName: 'عميل يدوي', phone: '01099990001' });
  assert.equal(man.status, 201, JSON.stringify(man.body));
  const l = (await h.db.query(`SELECT campaign_id, project_id, channel_id, attribution_source FROM leads WHERE full_name = 'عميل يدوي'`)).rows[0];
  assert.deepEqual([l.campaign_id, l.project_id, l.channel_id], [A.lc, project, channel]);
  const pc = await call(A.t, 'POST', '/partner/campaigns', { name: 'بدون Meta', projectId: project });
  assert.equal(pc.status, 201); assert.deepEqual([pc.body.campaign.metaAdAccountId, pc.body.campaign.metaPageIds], [null, []]);
});

// ================================================================== connection lifecycle and concurrency (ported from the 122 / 123 suites)
const C: any = {};
const TC = 'TOKEN_C_long_lived_0123456789';
const conn = async (co: string) => (await h.db.query(`SELECT * FROM meta_connections WHERE company_id = $1`, [co])).rows[0];
const signed = (userId: string) => {
  const payload = Buffer.from(JSON.stringify({ algorithm: 'HMAC-SHA256', user_id: userId, issued_at: 1_765_000_000 })).toString('base64url');
  return `${createHmac('sha256', SECRET).update(payload).digest('base64url')}.${payload}`;
};

test('OAuth: a declined dialog, a forged state, a missing permission and a replayed state keep nothing', async () => {
  Object.assign(C, await company('وكالة ج', '01200000703'));
  ids[TC] = { userId: '83003', granted: ALL, valid: true, businesses: ['7004'], owned: {}, client: ['3700'], ownedPages: {}, clientPages: [], pageAdmin: [], expiresAt: 1_900_000_000 };
  ids[TB].client = ['3001', '3700'];
  const s0 = await call(C.t, 'POST', '/partner/meta-ads/connection/start', {});
  const st0 = new URL(s0.body.url).searchParams.get('state')!;
  assert.ok(!s0.body.url.includes(SECRET));
  assert.equal((await h.call(null, 'GET', `/public/meta/oauth/callback?error=access_denied&state=${encodeURIComponent(st0)}`)).status, 400);
  assert.equal(await conn(C.id), undefined);
  const s1 = await call(C.t, 'POST', '/partner/meta-ads/connection/start', {});
  const [payload, sig] = new URL(s1.body.url).searchParams.get('state')!.split('.');
  const forged = Buffer.from(Buffer.from(payload, 'base64url').toString().replace(C.id, A.id)).toString('base64url');
  codes.set('CODE-C-FORGED-001', TC);
  assert.equal((await h.call(null, 'GET', `/public/meta/oauth/callback?code=CODE-C-FORGED-001&state=${encodeURIComponent(`${forged}.${sig}`)}`)).status, 400);
  ids[TC].granted = ALL.filter((x) => x !== 'leads_retrieval');
  assert.equal((await connect(C.t, 'CODE-C-NOLEADS-01', TC)).status, 400, 'leads_retrieval is required');
  assert.equal(await conn(C.id), undefined);
  ids[TC].granted = ALL;
  const s2 = await call(C.t, 'POST', '/partner/meta-ads/connection/start', {});
  const st2 = new URL(s2.body.url).searchParams.get('state')!;
  codes.set('CODE-C-000000001', TC);
  assert.equal((await h.call(null, 'GET', `/public/meta/oauth/callback?code=CODE-C-000000001&state=${encodeURIComponent(st2)}`)).status, 200);
  codes.set('CODE-C-REPLAY-001', TC);
  assert.equal((await h.call(null, 'GET', `/public/meta/oauth/callback?code=CODE-C-REPLAY-001&state=${encodeURIComponent(st2)}`)).status, 400, 'single use');
  assert.equal((await conn(C.id)).status, 'active');
});

test('concurrent selections of one ad account: exactly one company selects it, the other is refused and recorded — never a database error', async () => {
  await call(C.t, 'POST', '/partner/meta-ads/discover', {});
  await call(B.mgr.t, 'POST', '/partner/meta-ads/discover', {});
  const [rb, rc] = await Promise.all([
    call(B.mgr.t, 'POST', `/partner/meta-ads/ad-accounts/${await assetId(B.id, 'ad_account', '3700')}/select`, {}),
    call(C.t, 'POST', `/partner/meta-ads/ad-accounts/${await assetId(C.id, 'ad_account', '3700')}/select`, {})]);
  assert.deepEqual([rb.status, rc.status].sort(), [200, 409], JSON.stringify([rb.body, rc.body]));
  assert.equal((await h.db.query(`SELECT count(*)::int n FROM meta_assets WHERE kind = 'ad_account' AND external_id = '3700' AND selected`)).rows[0].n, 1);
  assert.equal((await h.db.query(`SELECT count(*)::int n FROM meta_ownership_conflicts WHERE external_id = '3700' AND status = 'open'`)).rows[0].n, 1);
  // a selection being written by another transaction is waited for (per-account lock), then refused
  const winner = rb.status === 200 ? B : C; const loser = winner === B ? C : B;
  await h.db.query(`UPDATE meta_assets SET selected = false WHERE kind = 'ad_account' AND external_id = '3700'`);
  let pending: Promise<any> | null = null;
  await h.db.tx(async (q) => {
    await pinTo(q, 'crm');   // the API takes this lock in crm (split mode); one database: nothing to do
    await q.query(`SELECT pg_advisory_xact_lock(hashtextextended('meta_ad_account:' || '3700', 0))`);
    await q.query(`UPDATE meta_assets SET selected = true WHERE company_id = $1 AND kind = 'ad_account' AND external_id = '3700'`, [winner.id]);
    const t = loser === B ? B.mgr.t : C.t;
    pending = call(t, 'POST', `/partner/meta-ads/ad-accounts/${await assetId(loser.id, 'ad_account', '3700')}/select`, {});
    await new Promise((r) => setTimeout(r, 300));
  });
  const late = await pending!;
  assert.equal(late.status, 409, JSON.stringify(late.body)); assert.equal(late.body.error.details.reason, 'ad_account_in_use');
  C.winner = winner;
});

test('access Meta withdrew (a complete discovery) ends the selection; a failing or rate-limited discovery changes nothing', async () => {
  const w = C.winner; const tok = w === B ? TB : TC; const t = w === B ? B.mgr.t : C.t;
  failOnce = { re: /^GET me\/businesses$/, code: 17, message: 'User request limit reached' };
  assert.equal((await call(t, 'POST', '/partner/meta-ads/discover', {})).status, 429);
  assert.equal((await h.db.query(`SELECT selected FROM meta_assets WHERE company_id = $1 AND external_id = '3700'`, [w.id])).rows[0].selected, true);
  ids[tok].client = ids[tok].client.filter((x) => x !== '3700');
  const d = await call(t, 'POST', '/partner/meta-ads/discover', {});
  assert.equal(d.status, 200); assert.equal(d.body.complete, true);
  const a = (await h.db.query(`SELECT access, selected, release_reason FROM meta_assets WHERE company_id = $1 AND external_id = '3700'`, [w.id])).rows[0];
  assert.deepEqual([a.access, a.selected, a.release_reason], ['REVOKED', false, 'access_removed']);
});

test('a Meta campaign deleted in Ads Manager is marked «lost» on the next sync; its record and leads stay', async () => {
  objects.delete('41101');
  at('2026-12-15T13:00:00Z');
  await sync(B.mgr.t);
  assert.equal((await h.db.query(`SELECT external_access FROM meta_ad_campaigns WHERE id = $1`, [B.camp])).rows[0].external_access, 'lost');
  assert.equal((await h.db.query(`SELECT count(*)::int n FROM leads WHERE meta_campaign_id = '41101'`)).rows[0].n, 1);
});

test('token lifecycle: an expired token stops use; a revoked one is cleared; reconnecting restores the one connection', async () => {
  await h.db.query(`UPDATE meta_connections SET token_expires_at = '2026-12-01T00:00:00Z' WHERE company_id = $1`, [B.id]);
  assert.equal((await call(B.mgr.t, 'POST', '/partner/meta-ads/sync', {})).status, 409);
  assert.equal((await conn(B.id)).status, 'expired');
  assert.equal((await connect(B.mgr.t, 'CODE-B-RECONNECT-1', TB)).status, 200);
  assert.equal((await conn(B.id)).status, 'active');
  assert.equal((await h.db.query(`SELECT count(*)::int n FROM meta_connections WHERE company_id = $1`, [B.id])).rows[0].n, 1);
  ids[TB].valid = false;
  const ck = await call(B.mgr.t, 'POST', '/partner/meta-ads/connection/check', {});
  assert.equal(ck.body.status, 'revoked'); assert.equal((await conn(B.id)).access_token, null);
  ids[TB].valid = true;
  assert.equal((await connect(B.mgr.t, 'CODE-B-RECONNECT-2', TB)).status, 200);
});

test('deauthorization and data deletion stop only that Meta person\'s connections and end their selections; business records stay', async () => {
  const leadsB = (await h.db.query(`SELECT count(*)::int n FROM leads WHERE attributed_company_id = $1`, [B.id])).rows[0].n;
  const r = await h.call(null, 'POST', '/public/meta/deauthorize', { signed_request: signed('82002') });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await conn(B.id)).status, 'revoked'); assert.equal((await conn(B.id)).access_token, null);
  assert.equal((await conn(C.id)).status, 'active', 'another agency keeps working');
  assert.equal((await h.db.query(`SELECT count(*)::int n FROM meta_assets WHERE company_id = $1 AND (selected OR page_token IS NOT NULL)`, [B.id])).rows[0].n, 0);
  assert.equal((await h.db.query(`SELECT count(*)::int n FROM leads WHERE attributed_company_id = $1`, [B.id])).rows[0].n, leadsB);
  const del = await h.call(null, 'POST', '/public/meta/data-deletion', { signed_request: signed('81001') });
  assert.equal(del.status, 200);
  assert.equal((await conn(A.id)).status, 'revoked');
  assert.ok((await h.db.query(`SELECT count(*)::int n FROM meta_ad_campaigns WHERE company_id = $1`, [A.id])).rows[0].n >= 2, 'campaign records stay');
});

test('disconnect ends the agency\'s selections and keeps its records and audit; the office has a read-only view and the reconciliation report', async () => {
  const dc = await call(C.t, 'POST', '/partner/meta-ads/connection/disconnect', {});
  assert.equal(dc.status, 200, JSON.stringify(dc.body));
  assert.equal((await h.db.query(`SELECT count(*)::int n FROM meta_assets WHERE company_id = $1 AND selected`, [C.id])).rows[0].n, 0);
  assert.ok((await crmRead(`SELECT 1 FROM audit_log WHERE action = 'meta_agency.disconnected' AND after->>'company' = $1`, [C.id])).rows.length);
  const v = await call(c.t.acc, 'GET', `/marketing-companies/${A.id}/meta`);
  assert.equal(v.status, 200, JSON.stringify(v.body));
  assert.ok(!JSON.stringify(v.body).includes('enc:v1') && !JSON.stringify(v.body).includes('TOKEN_'));
  assert.ok(Array.isArray(v.body.campaigns) && v.body.portfolios.length === 1);
  assert.equal((await call(c.t.e1, 'GET', `/marketing-companies/${A.id}/meta`)).status, 403);
  assert.equal((await call(A.t, 'GET', `/marketing-companies/${A.id}/meta`)).status, 403);
  const rec = await call(c.t.acc, 'GET', '/integrations/meta/reconciliation');
  assert.equal(rec.status, 200, JSON.stringify(rec.body));
  assert.ok(rec.body.campaigns.some((x: any) => x.metaCampaignId === '41101'));
  assert.equal((await call(A.t, 'GET', '/integrations/meta/reconciliation')).status, 403);
});
