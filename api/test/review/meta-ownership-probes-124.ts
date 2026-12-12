// The §21 ownership probes (meta-ownership-probes.ts, the 123 model) carried to the 124 model, same scenarios and the same
// intent. What changed: an ad account is HELD only when a company SELECTS it (an access row Meta reports is not a claim);
// ownership is a portfolio the office VERIFIED (relation «owned»), never membership or a role; a contested account is
// decided by the office (ad_account_reassigned). Each probe asserts the correct behaviour, so a failure is a finding.
// Run: TEST_PG_URL=postgres://... node --import tsx --test test/review/meta-ownership-probes-124.ts
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { harness, cast, regrantAppRole, type Harness } from '../helpers.ts';
import { migrate } from '../../src/migrate-core.ts';

/**
 * SECOND INDEPENDENT REVIEW — PROBES (not part of the CI suite: outside test/*.test.ts; run explicitly).
 * Every probe asserts what the CORRECT behaviour would be; a failing probe is a review finding
 * (docs/MULTI_AGENCY_META_REVIEW.md, section 21). Fake Meta only.
 *
 * Fixture copied from test/meta-agency-ownership.test.ts (findings F-1 and F-2 (docs/MULTI_AGENCY_META_REVIEW.md), migration 123:
 *   F-1 — a company never removes or overwrites a CRM lead mapping of the office or of another company; a refused link is
 *         a reviewable conflict, nothing is changed, historical attribution stays;
 *   F-2 — an ad account is held by ONE company, decided by verified ownership (a Business Portfolio that owns it beats
 *         partner access) and, between equal ranks, by the earlier claim — under database locks, so simultaneous
 *         discoveries are decided, not failed; claims end on withdrawal (disconnect, deauthorization) or when Meta no
 *         longer grants access, never because a token expired or a request failed.
 * Meta is an in-memory FAKE (nothing reaches the network): these tests prove VALUNIVO's rules, not Meta's behaviour.
 */
const realFetch = globalThis.fetch;
const KEYS = ['SECRETS_KEY', 'META_APP_ID', 'META_APP_SECRET', 'META_OAUTH_REDIRECT_URI', 'META_APP_SECRETS'] as const;
const saved: Record<string, string | undefined> = {};
const APP = '1234567890'; const SECRET = 'app-secret-0123456789abcdef';
const ALL = ['pages_show_list', 'pages_read_engagement', 'pages_manage_metadata', 'pages_manage_ads', 'leads_retrieval', 'ads_management', 'business_management', 'ads_read'];

// ------------------------------------------------------------------ the fake Meta
interface Identity { userId: string; valid: boolean; businesses: string[]; owned: string[]; client: string[]; personal: string[]; expiresAt: number; ownedBy?: Record<string, string[]> }
const ids: Record<string, Identity> = {};
const codes = new Map<string, string>();
const objects = new Map<string, any>();   // Meta campaigns / ad sets / ads: { type, id, account, parent, ...fields }
let failNext: RegExp | null = null;       // the next matching request fails the way a temporary Meta outage does
const can = (tok: string, acct: string) => { const i = ids[tok]; return !!i && i.valid && [...i.owned, ...i.client, ...i.personal, ...Object.values(i.ownedBy ?? {}).flat()].includes(acct); };
const tok = (n: string) => `TOKEN_${n}_long_lived_0123456789`;
const TA = tok('A'); const TB = tok('B'); const TC = tok('C'); const TD = tok('D');

before(() => {
  for (const k of KEYS) saved[k] = process.env[k];
  delete process.env.META_APP_SECRETS;
  Object.assign(process.env, { SECRETS_KEY: Buffer.alloc(32, 9).toString('base64'), META_APP_ID: APP, META_APP_SECRET: SECRET,
    META_OAUTH_REDIRECT_URI: 'https://api.example.com/public/meta/oauth/callback' });
  globalThis.fetch = (async (url: any, init: any) => {
    const u = new URL(String(url));
    if (u.hostname !== 'graph.facebook.com') return realFetch(url, init);
    const j = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { 'content-type': 'application/json' } });
    const err = (code: number, message: string, s = 400) => j({ error: { code, message } }, s);
    const path = u.pathname.replace(/^\/v[0-9]+\.0\//, '');
    const t = u.searchParams.get('access_token') ?? '';
    const method = String(init?.method ?? 'GET');
    if (failNext && failNext.test(`${method} ${path}`)) { failNext = null; return err(2, 'An unexpected error has occurred. Please retry your request later.', 500); }
    if (path === 'oauth/access_token' && u.searchParams.get('code')) {
      const long = codes.get(u.searchParams.get('code')!);
      if (!long) return err(100, 'This authorization code has been used.');
      codes.delete(u.searchParams.get('code')!);
      return j({ access_token: `SHORT-${long}` });
    }
    if (path === 'oauth/access_token') return j({ access_token: String(u.searchParams.get('fb_exchange_token')).replace(/^SHORT-/, ''), expires_in: 5_184_000 });
    if (path === 'debug_token') {
      const i = ids[u.searchParams.get('input_token') ?? ''];
      return j({ data: i ? { is_valid: i.valid, app_id: APP, type: 'USER', user_id: i.userId, expires_at: i.expiresAt, scopes: ALL } : { is_valid: false } });
    }
    const me = ids[t];
    if (path === 'me/permissions' && method === 'DELETE') { if (me) me.valid = false; return j({ success: true }); }
    if (path === 'me/permissions' && me) return j({ data: ALL.map((p) => ({ permission: p, status: 'granted' })) });
    if (me && !me.valid) return err(190, 'Error validating access token');
    const acct = (a: string, owner?: string) => ({ account_id: a, id: `act_${a}`, name: `Ads ${a}`, currency: 'EGP', timezone_name: 'Africa/Cairo', account_status: 1,
      ...(owner ? { business: { id: owner } } : {}) });
    if (path === 'me/businesses' && me) return j({ data: me.businesses.map((b) => ({ id: b, name: `Biz ${b}`, verification_status: 'verified' })) });
    let m = /^(\d+)\/(owned_ad_accounts|client_ad_accounts|pending_client_ad_accounts|owned_pages|client_pages)$/.exec(path);
    if (m && me) {
      const first = me.businesses[0] === m[1];
      if (m[2] === 'owned_ad_accounts') return j({ data: [...(first ? me.owned : []), ...(me.ownedBy?.[m[1]] ?? [])].map((a) => acct(a, m![1])) });
      if (m[2] === 'client_ad_accounts') return j({ data: first ? me.client.map((a) => acct(a)) : [] });
      return j({ data: [] });
    }
    if (path === 'me/adaccounts' && me) return j({ data: me.personal.map((a) => acct(a)) });
    if (path === 'me/accounts' && me) return j({ data: [] });
    m = /^act_(\d+)\/campaigns$/.exec(path);
    if (m) {
      if (!can(t, m[1])) return err(10, 'Application does not have permission for this action');
      return j({ data: [...objects.values()].filter((o) => o.type === 'campaign' && o.account === m![1]) });
    }
    m = /^(\d+)\/(adsets|ads)$/.exec(path);
    if (m) {
      const o = objects.get(m[1]);
      if (!o || !can(t, o.account)) return err(100, 'Unsupported get request');
      return j({ data: [...objects.values()].filter((x) => (m![2] === 'adsets' ? x.type === 'adset' && x.parent === m![1]
        : x.type === 'ad' && objects.get(x.parent)?.parent === m![1])).map((x) => ({ ...x, adset_id: x.type === 'ad' ? x.parent : undefined })) });
    }
    m = /^(\d+)$/.exec(path);
    if (m) {
      const o = objects.get(m[1]);
      if (!o || !can(t, o.account)) return err(100, 'Unsupported get request');
      if (method === 'POST') { Object.assign(o, Object.fromEntries(new URLSearchParams(String(init.body)))); return j({ success: true }); }
      return j({ ...o, account_id: o.account });
    }
    return err(100, `unexpected ${method} ${path}`);
  }) as typeof fetch;
});

// ------------------------------------------------------------------ the companies (three agencies) and the office
let h: Harness; let c: Awaited<ReturnType<typeof cast>>;
const PASS = 'Start#2026x';
const A: any = {}; const B: any = {}; const C: any = {}; const D: any = {};
let project = ''; let channel = '';
async function company(name: string, phone: string) {
  const id = (await h.call(c.t.owner, 'POST', '/marketing-companies', { name, kind: 'commission', defaultPct: 1 })).body.company.id;
  assert.equal((await h.call(c.t.owner, 'PATCH', `/leads/partners/${id}/login`, { phone, password: PASS })).status, 200);
  await h.db.query(`UPDATE marketing_companies SET must_change_password = false, device_lock = false WHERE id = $1`, [id]);
  const lg = await h.call(null, 'POST', '/auth/login', { identifier: phone, password: PASS, deviceId: `agency-${phone}-0000` });
  assert.equal(lg.status, 200, JSON.stringify(lg.body));
  return { id, t: lg.body.token as string };
}
let codeSeq = 0;
async function connect(co: any, token: string) {
  const s = await h.call(co.t, 'POST', '/partner/meta-ads/connection/start', {});
  assert.equal(s.status, 200, JSON.stringify(s.body));
  const state = new URL(s.body.url).searchParams.get('state')!;
  const code = `CODE-OWN-${String(++codeSeq).padStart(8, '0')}`;
  codes.set(code, token);
  const r = await h.call(null, 'GET', `/public/meta/oauth/callback?code=${code}&state=${encodeURIComponent(state)}`);
  assert.equal(r.status, 200, r.raw?.toString());
}
const discover = async (co: any) => h.call(co.t, 'POST', '/partner/meta-ads/discover', {});
const asset = async (co: any, ext: string) => (await h.db.query(`SELECT * FROM meta_assets WHERE company_id = $1 AND kind = 'ad_account' AND external_id = $2`, [co.id, ext])).rows[0];
const holderOf = async (ext: string) => (await h.db.query(`SELECT company_id FROM meta_assets WHERE kind = 'ad_account' AND external_id = $1
    AND selected`, [ext])).rows.map((r) => r.company_id);
/** the company selects one of its ad accounts (the 124 claim) — the response is returned, refusals included */
const select = async (co: any, ext: string) => h.call(co.t, 'POST', `/partner/meta-ads/ad-accounts/${(await asset(co, ext)).id}/select`, {});
/** how the server says the account relates to the company: brand / owned (a portfolio the office verified) / access */
const relation = async (co: any, ext: string) => ((await h.call(co.t, 'GET', '/partner/meta-ads/assets')).body.assets as any[])
  .find((a) => a.kind === 'ad_account' && a.externalId === ext)?.relation;
const conflicts = async (kind: string, ext: string) => (await h.db.query(`SELECT * FROM meta_ownership_conflicts WHERE kind = $1 AND external_id = $2 ORDER BY first_seen_at`, [kind, ext])).rows;
const mapping = async (lc: string) => (await h.db.query(`SELECT meta_campaign_ids FROM lead_campaigns WHERE id = $1`, [lc])).rows[0].meta_campaign_ids;
const lcFor = async (co: any, name: string) => {
  const r = await h.call(co.t, 'POST', '/partner/campaigns', { name, projectId: project });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.campaign.id as string;
};
const officeLc = async (name: string, metaIds: string[]) => {
  const r = await h.call(c.t.acc, 'POST', '/leads/campaigns', { name, channelId: channel, projectId: project });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  await h.db.query(`UPDATE lead_campaigns SET meta_campaign_ids = $2 WHERE id = $1`, [r.body.campaign.id, metaIds]);
  return r.body.campaign.id as string;
};
const metaCampaign = (id: string, account: string) => {
  objects.set(id, { type: 'campaign', id, account, name: `Campaign ${id}`, objective: 'OUTCOME_LEADS', status: 'ACTIVE', effective_status: 'ACTIVE',
    updated_time: '2026-12-01T00:00:00+0000' });
  objects.set(`${id}1`, { type: 'adset', id: `${id}1`, account, parent: id, name: `Set ${id}`, status: 'ACTIVE', effective_status: 'ACTIVE' });
  objects.set(`${id}2`, { type: 'ad', id: `${id}2`, account, parent: `${id}1`, name: `Ad ${id}`, status: 'ACTIVE', effective_status: 'ACTIVE' });
};
const signed = (userId: string) => {
  const payload = Buffer.from(JSON.stringify({ algorithm: 'HMAC-SHA256', user_id: userId, issued_at: 1_765_000_000 })).toString('base64url');
  return `${createHmac('sha256', SECRET).update(payload).digest('base64url')}.${payload}`;
};

before(async () => {
  h = await harness('2026-12-12T10:00:00Z'); c = await cast(h);
  await migrate(h.db); await regrantAppRole(h);
  Object.assign(A, await company('وكالة أ', '01200000501'));
  Object.assign(B, await company('وكالة ب', '01200000602'));
  Object.assign(C, await company('وكالة ج', '01200000703'));
  Object.assign(D, await company('وكالة د', '01200000804'));
  project = (await h.call(c.t.owner, 'POST', '/exclusive/projects', { name: 'مشروع الملكية', ownerName: 'أ. سامي', ownerPhone: '0100' })).body.project.id;
  await h.db.query(`UPDATE employees SET position_key = 'admin_officer' WHERE id = $1`, [c.ids.acc]);
  channel = (await h.db.query(`SELECT id FROM lead_channels WHERE active ORDER BY sort, name LIMIT 1`)).rows[0].id;
  // A: its own portfolio 7501 owns 3001 and 4200 / 4210; partner access to the client accounts 3800, 3810, 3900.
  // B: its own portfolio 7502; ITS EMPLOYEE IS ALSO A MEMBER of the client's portfolio 7900, which owns 3800 / 3810;
  //    and the employee has a role on 3900, a personal ad account (no portfolio) that is not the employee's own.
  // D: its own portfolio 7504; its employee is also a member of A's portfolio 7501 (e.g. a former A employee).
  ids[TA] = { userId: '91001', valid: true, businesses: ['7501'], owned: ['3001', '4200', '4210'], client: ['3800', '3810', '3900'], personal: [], expiresAt: 1_900_000_000 };
  ids[TB] = { userId: '92002', valid: true, businesses: ['7502', '7900'], owned: ['3101'], client: [], personal: ['3900'], expiresAt: 1_900_000_000,
    ownedBy: { '7900': ['3800', '3810'] } };
  ids[TC] = { userId: '93003', valid: true, businesses: ['7503'], owned: ['3301'], client: [], personal: [], expiresAt: 1_900_000_000 };
  ids[TD] = { userId: '94004', valid: true, businesses: ['7504', '7501'], owned: ['3401'], client: [], personal: [], expiresAt: 1_900_000_000,
    ownedBy: { '7501': ['4200', '4210'] } };
});
after(async () => {
  globalThis.fetch = realFetch;
  for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  await h.close();
});


const hideFrom = (t: string, acct: string) => { const i = ids[t]; i.client = i.client.filter((x) => x !== acct); i.owned = i.owned.filter((x) => x !== acct);
  i.personal = i.personal.filter((x) => x !== acct); for (const k of Object.keys(i.ownedBy ?? {})) i.ownedBy![k] = i.ownedBy![k].filter((x) => x !== acct); };
const lead = async (metaCampaignId: string, n: number) => {
  const { takeMetaLead } = await import('../../src/modules/meta_sync.ts');
  const r = await takeMetaLead(h.db, { id: `99${metaCampaignId}${n}`, campaign_id: metaCampaignId, field_data: [{ name: 'full_name', values: ['Probe'] },
    { name: 'phone_number', values: [`0109${metaCampaignId.slice(-4)}${n}${n}`] }] }, new Date(), { source: 'meta_webhook', pageId: null });
  const l = (await h.db.query(`SELECT campaign_id, attributed_company_id FROM leads WHERE meta_lead_id = $1`, [`99${metaCampaignId}${n}`])).rows[0];
  return { r, ...l };
};

// ================================================================== F-2 probes
test('PROBE F2-1 a client portfolio the agency employee is merely a member of is NOT the agency\'s own (A first, then B)', async () => {
  const tA = ids[TA].client; ids[TA].client = ['3800', '3900'];
  hideFrom(TB, '3810'); hideFrom(TD, '4210');
  const ownA = [...ids[TA].owned]; ids[TA].owned = ownA.filter((x) => x !== '4210');
  await connect(A, TA);
  ids[TA].owned = ownA;
  for (const x of ['3800', '3900', '3001', '4200']) assert.equal((await select(A, x)).status, 200, `A selects ${x}`);
  assert.deepEqual(await holderOf('3800'), [A.id]);
  await connect(B, TB);
  const sb = await select(B, '3800');
  const b = await asset(B, '3800');
  console.log('F2-1 B 3800:', b.access, await relation(B, '3800'), b.owner_business_id, '| B select:', sb.status, '| holder:', (await holderOf('3800'))[0] === A.id ? 'A' : 'B');
  ids[TA].client = tA;
  assert.equal(sb.status, 409, 'B cannot take the account A selected');
  assert.notEqual(await relation(B, '3800'), 'owned', 'membership of the client\'s portfolio must not be recorded as the agency\'s ownership');
  assert.deepEqual(await holderOf('3800'), [A.id], 'B (a member of the client\'s portfolio) must not displace A\'s legitimate partner access');
});

test('PROBE F2-2 the same client account discovered in the opposite order (B first, then A)', async () => {
  ids[TB].ownedBy!['7900'].push('3810');
  await discover(B);
  await discover(A);
  const sb = await select(B, '3810'); const sa = await select(A, '3810');
  const holder = (await holderOf('3810'))[0];
  console.log('F2-2 3810 holder:', holder === A.id ? 'A' : holder === B.id ? 'B' : holder, '| selects B/A:', sb.status, sa.status, '| B relation:', await relation(B, '3810'));
  // neither is recorded as the owner; the first explicit selection holds, the second is refused and recorded for the office
  assert.notEqual(await relation(B, '3810'), 'owned');
  assert.deepEqual([sb.status, sa.status], [200, 409]);
  assert.ok((await conflicts('ad_account_claim', '3810')).some((x) => x.claimant_company_id === A.id), 'the refused claim is recorded');
});

test('PROBE F2-3 a role on someone else\'s personal ad account is NOT ownership', async () => {
  const b = await asset(B, '3900');
  const sb = await select(B, '3900');
  console.log('F2-3 B 3900:', b?.access, await relation(B, '3900'), '| B select:', sb.status, '| holder:', (await holderOf('3900'))[0] === A.id ? 'A' : 'B');
  assert.notEqual(await relation(B, '3900'), 'owned', 'me/adaccounts without a business proves a role, not ownership by the connected person');
  assert.equal(sb.status, 409);
  assert.deepEqual(await holderOf('3900'), [A.id]);
});

test('PROBE F2-4 the agency\'s OWN account wins whatever the order when another agency\'s employee is a member of its portfolio', async () => {
  // 4220: a NEW account of A's portfolio 7501, seen by D (a member of 7501) BEFORE A has discovered it at all
  ids[TD].ownedBy!['7501'].push('4220');
  await connect(D, TD);
  assert.equal((await select(D, '4200')).status, 409, 'A selected 4200 first: D cannot take it');
  assert.equal((await select(D, '4220')).status, 200, 'D is first to select 4220');
  const firstHolder = (await holderOf('4220'))[0];
  ids[TA].owned.push('4220');
  await discover(A);
  // the real owner asks for it: refused (never taken automatically) and recorded; the office decides with a reason
  const sa = await select(A, '4220');
  assert.equal(sa.status, 409);
  const claim = (await conflicts('ad_account_claim', '4220')).find((x) => x.claimant_company_id === A.id && x.status === 'open');
  assert.ok(claim, 'A\'s claim is recorded for the office');
  const res = await h.call(c.t.acc, 'POST', `/integrations/meta/ownership-conflicts/${claim.id}/resolve`, { decision: 'ad_account_reassigned', note: 'A\'s own portfolio 7501' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const h4210 = (await holderOf('4220'))[0];
  const h4200 = (await holderOf('4200'))[0];
  const conf = (await h.db.query(`SELECT kind, claimant_company_id = $1 AS a_claimant FROM meta_ownership_conflicts WHERE external_id = '4220'`, [A.id])).rows;
  console.log('F2-4 4200 (A first) holder:', h4200 === A.id ? 'A' : 'D', '| 4220 after D only:', firstHolder === D.id ? 'D' : firstHolder,
    '| 4220 (D first, A second) holder:', h4210 === A.id ? 'A' : 'D', '| A 4220:', (await asset(A, '4220')).access, await relation(A, '4220'),
    '| D 4220:', (await asset(D, '4220')).access, await relation(D, '4220'), '| conflicts:', JSON.stringify(conf));
  assert.equal(h4200, A.id); assert.equal(h4210, A.id, 'whatever the order, the owner gets it — by the office\'s recorded decision');
});

test('PROBE F2-5 ambiguous ownership stays pending / review-required instead of being classified as owned', async () => {
  // nobody's portfolio is verified yet: every account is «access», for A and D alike
  assert.deepEqual([await relation(A, '4200'), await relation(D, '4200')], ['access', 'access']);
  // A declares 7501 as its own; until the office verifies it, nothing changes; after, A's accounts there are «owned» and D's stay «access»
  assert.equal((await h.call(A.t, 'POST', '/partner/meta-ads/portfolios', { businessId: '7501' })).status, 200);
  assert.equal(await relation(A, '4200'), 'access', 'pending is not owned');
  const dClaim = await h.call(D.t, 'POST', '/partner/meta-ads/portfolios', { businessId: '7501' });
  const pf = (await h.call(c.t.acc, 'GET', '/integrations/meta/portfolios', undefined)).body.portfolios as any[];
  const mine = pf.find((p) => p.company.id === A.id && p.businessId === '7501');
  assert.equal((await h.call(c.t.acc, 'POST', `/integrations/meta/portfolios/${mine.id}/decide`, { decision: 'verified' })).status, 200);
  const dRow = pf.find((p) => p.company.id === D.id && p.businessId === '7501');
  const dVerify = dRow ? await h.call(c.t.acc, 'POST', `/integrations/meta/portfolios/${dRow.id}/decide`, { decision: 'verified' }) : null;
  console.log('F2-5 relations A/D 4200:', await relation(A, '4200'), await relation(D, '4200'), '| D declares 7501:', dClaim.status, '| office verifying it for D too:', dVerify?.status);
  assert.equal(await relation(A, '4200'), 'owned');
  assert.equal(await relation(D, '4200'), 'access', 'membership is never ownership');
  assert.notEqual(dVerify?.status, 200, 'one portfolio is verified for one company only');
});

test('PROBE F2-6 an expired holder keeps its claim (correct) — and the office has a way to release a stale claim', async () => {
  // C has no claim; A holds 3001. A's token expires: still held (correct). Is there an office path to release it?
  await h.db.query(`UPDATE meta_connections SET token_expires_at = '2026-12-01T00:00:00Z' WHERE company_id = $1`, [A.id]);
  await h.call(A.t, 'POST', '/partner/meta-ads/sync', {});
  assert.deepEqual(await holderOf('3001'), [A.id], 'expiry does not release');
  // A's token is expired; D asks for 4200 (D's employee reaches it): refused, recorded; the office can reassign it
  assert.equal((await select(D, '4200')).status, 409);
  const conflict = (await h.db.query(`SELECT id FROM meta_ownership_conflicts WHERE kind = 'ad_account_claim' AND external_id = '4200' AND status = 'open' LIMIT 1`)).rows[0];
  assert.ok(conflict, 'the claim is recorded');
  const noReason = await h.call(c.t.acc, 'POST', `/integrations/meta/ownership-conflicts/${conflict.id}/resolve`, { decision: 'ad_account_reassigned' });
  assert.equal(noReason.status, 400, 'a reassignment needs a reason');
  const r = await h.call(c.t.acc, 'POST', `/integrations/meta/ownership-conflicts/${conflict.id}/resolve`, { decision: 'ad_account_reassigned', note: 'probe: stale claim' });
  const released = r.status === 200 && (await holderOf('4200'))[0] === D.id;
  // put it back the same way, so the probes below start where §21's did
  await connect(A, TA);
  assert.equal((await select(A, '4200')).status, 409);
  const back = (await h.db.query(`SELECT id FROM meta_ownership_conflicts WHERE kind = 'ad_account_claim' AND external_id = '4200' AND status = 'open' LIMIT 1`)).rows[0];
  assert.equal((await h.call(c.t.acc, 'POST', `/integrations/meta/ownership-conflicts/${back.id}/resolve`, { decision: 'ad_account_reassigned', note: 'probe: back' })).status, 200);
  assert.ok(released, 'no administrative decision can release or reassign a disputed ad-account claim');
});

test('PROBE F2-7 revoked access releases only that company\'s claim on that account', async () => {
  const before = (await h.db.query(`SELECT company_id, external_id, access FROM meta_assets WHERE kind = 'ad_account' AND company_id <> $1 ORDER BY 1, 2`, [A.id])).rows;
  const tA = [...ids[TA].owned]; ids[TA].owned = ids[TA].owned.filter((x) => x !== '4200');
  const r = await discover(A); assert.equal(r.body.complete, true);
  ids[TA].owned = tA;
  assert.deepEqual([(await asset(A, '4200')).access, (await asset(A, '4200')).selected, (await asset(A, '4200')).release_reason], ['REVOKED', false, 'access_removed']);
  assert.deepEqual([(await asset(A, '3001')).access, (await asset(A, '3001')).selected], ['OWNED', true], 'other claims untouched');
  const after = (await h.db.query(`SELECT company_id, external_id, access FROM meta_assets WHERE kind = 'ad_account' AND company_id <> $1 ORDER BY 1, 2`, [A.id])).rows;
  assert.deepEqual(after, before, 'other companies untouched');
  await discover(A);
});

// ================================================================== F-1 probes (legacy paths)
test('PROBE F1-1 the legacy company picker (PATCH /leads/campaigns/:id/partner) cannot take another agency\'s Meta campaign', async () => {
  // C imports its Meta campaign 51001 WITHOUT linking it to a CRM campaign yet
  metaCampaign('51001', '3301');
  await connect(C, TC);
  assert.equal((await select(C, '3301')).status, 200);
  const imp = await h.call(C.t, 'POST', '/partner/meta-ads/import', { adAccountId: (await asset(C, '3301')).id });
  assert.equal(imp.body.imported, 1);
  // A points its own CRM campaign at C's Meta campaign through the older «الربط» screen
  const lcA = await lcFor(A, 'حملة أ - الربط القديم');
  const r = await h.call(A.t, 'PATCH', `/leads/campaigns/${lcA}/partner`, { metaCampaignIds: ['51001'] });
  const l = await lead('51001', 1);
  console.log('F1-1 legacy picker status:', r.status, '| lead of C\'s campaign attributed to:', l.attributed_company_id === A.id ? 'A' : l.attributed_company_id === C.id ? 'C' : l.attributed_company_id);
  // and C can no longer link its own campaign
  const lcC = await lcFor(C, 'حملة ج');
  const row = (await h.db.query(`SELECT id FROM meta_ad_campaigns WHERE company_id = $1 AND meta_campaign_id = '51001'`, [C.id])).rows[0];
  const cl = await h.call(C.t, 'PATCH', `/partner/meta-ads/campaigns/${row.id}/link`, { leadCampaignId: lcC });
  console.log('F1-1 C linking its own campaign afterwards:', cl.status);
  assert.notEqual(r.status, 200, 'a company must not map a Meta campaign another company holds');
  assert.notEqual(l.attributed_company_id, A.id);
});

test('PROBE F1-2 an office CRM edit does not silently remove an agency\'s mapping (no conflict, no reason)', async () => {
  metaCampaign('52001', '3301');
  const lcC = await lcFor(C, 'حملة ج 2');
  const imp = await h.call(C.t, 'POST', '/partner/meta-ads/import', { adAccountId: (await asset(C, '3301')).id, leadCampaignId: lcC, metaCampaignIds: ['52001'] });
  assert.equal(imp.status, 200, JSON.stringify(imp.body));
  assert.deepEqual(await mapping(lcC), ['52001']);
  const office = await officeLc('حملة المكتب - تعديل', []);
  const r = await h.call(c.t.acc, 'PATCH', `/leads/campaigns/${office}`, { metaCampaignIds: ['52001'] });
  const conflictsRecorded = (await h.db.query(`SELECT count(*)::int n FROM meta_ownership_conflicts WHERE external_id = '52001'`)).rows[0].n;
  console.log('F1-2 office edit status:', r.status, '| agency mapping now:', JSON.stringify(await mapping(lcC)), '| office mapping:', JSON.stringify(await mapping(office)), '| conflicts recorded:', conflictsRecorded);
  assert.deepEqual(await mapping(lcC), ['52001'], 'the agency\'s mapping must not vanish without an explicit, reasoned ownership decision');
});

test('PROBE F1-3 an office edit of a CRM campaign\'s company does not silently move an agency\'s future leads', async () => {
  metaCampaign('53001', '3301');
  const lcC = await lcFor(C, 'حملة ج 3');
  assert.equal((await h.call(C.t, 'POST', '/partner/meta-ads/import', { adAccountId: (await asset(C, '3301')).id, leadCampaignId: lcC, metaCampaignIds: ['53001'] })).status, 200);
  const r = await h.call(c.t.acc, 'PATCH', `/leads/campaigns/${lcC}`, { companyId: A.id });
  const l = await lead('53001', 2);
  console.log('F1-3 office companyId change status:', r.status, '| lead of C\'s Meta campaign attributed to:', l.attributed_company_id === A.id ? 'A' : l.attributed_company_id === C.id ? 'C' : l.attributed_company_id);
  assert.equal(l.attributed_company_id, C.id, 'C\'s Meta campaign\'s leads must not move to A by a CRM edit that ignores meta_ad_campaigns');
});

// ================================================================== concurrency probes
test('PROBE CC-1 office mapping and agency link at the same moment cannot leave one Meta campaign mapped to two owners', async () => {
  metaCampaign('54001', '3301');
  const lcC = await lcFor(C, 'حملة ج 4');
  const office = await officeLc('حملة المكتب - تزامن', []);
  // the agency link in flight (its lock taken, its append not yet committed) while the office saves the same Meta campaign
  let officeCall: Promise<any> | null = null;
  await h.db.tx(async (q) => {
    await q.query(`SELECT pg_advisory_xact_lock(hashtextextended('meta_campaign_link:' || '54001', 0))`);
    await q.query(`UPDATE lead_campaigns SET meta_campaign_ids = array_append(meta_campaign_ids, '54001') WHERE id = $1`, [lcC]);
    officeCall = h.call(c.t.acc, 'PATCH', `/leads/campaigns/${office}`, { metaCampaignIds: ['54001'] });
    await new Promise((r) => setTimeout(r, 400));
  });
  const r = await officeCall!;
  const holders = (await h.db.query(`SELECT id FROM lead_campaigns WHERE '54001' = ANY(meta_campaign_ids)`)).rows.map((x) => x.id === lcC ? 'agency C' : x.id === office ? 'office' : x.id);
  console.log('CC-1 office status:', r.status, '| CRM campaigns mapping 54001:', JSON.stringify(holders));
  assert.equal(holders.length, 1, 'one Meta campaign → one CRM campaign');
});

test('PROBE CC-2 two companies using the legacy picker at the same moment cannot both map the same Meta campaign', async () => {
  const lcA = await lcFor(A, 'حملة أ - تزامن'); const lcD = await lcFor(D, 'حملة د - تزامن');
  const [ra, rd] = await Promise.all([
    h.call(A.t, 'PATCH', `/leads/campaigns/${lcA}/partner`, { metaCampaignIds: ['55001'] }),
    h.call(D.t, 'PATCH', `/leads/campaigns/${lcD}/partner`, { metaCampaignIds: ['55001'] }),
  ]);
  const holders = (await h.db.query(`SELECT id FROM lead_campaigns WHERE '55001' = ANY(meta_campaign_ids)`)).rows.length;
  console.log('CC-2 statuses:', ra.status, rd.status, '| CRM campaigns mapping 55001:', holders);
  assert.ok(holders <= 1);
});

test('PROBE CC-3 deterministic: a legacy-picker mapping committed while an agency link is in flight', async () => {
  metaCampaign('56001', '3301');
  const lcC = await lcFor(C, 'حملة ج 5'); const lcA = await lcFor(A, 'حملة أ 5');
  let call: Promise<any> | null = null;
  await h.db.tx(async (q) => {
    await q.query(`SELECT pg_advisory_xact_lock(hashtextextended('meta_campaign_link:' || '56001', 0))`);
    await q.query(`UPDATE lead_campaigns SET meta_campaign_ids = array_append(meta_campaign_ids, '56001') WHERE id = $1`, [lcC]);
    call = h.call(A.t, 'PATCH', `/leads/campaigns/${lcA}/partner`, { metaCampaignIds: ['56001'] });
    await new Promise((r) => setTimeout(r, 400));
  });
  const r = await call!;
  const holders = (await h.db.query(`SELECT id FROM lead_campaigns WHERE '56001' = ANY(meta_campaign_ids)`)).rows.length;
  console.log('CC-3 legacy picker status:', r.status, '| CRM campaigns mapping 56001:', holders);
  assert.equal(holders, 1);
});
