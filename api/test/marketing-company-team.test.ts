import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { harness, cast, type Harness } from './helpers.ts';
import { forgetCompanyOtp } from '../src/modules/company-payouts.ts';

/**
 * 105 — a marketing company's team accounts: the company's own sign-in (its general manager) and more accounts, each with
 * its own sign-in and a role. A «manager» sees what the company sees; a «media_buyer» works the campaigns and the leads
 * but never sees the agreement (%, monthly fee, contract), the payments and their codes, nor the money notifications.
 */
const OTP = readFileSync(new URL('../../db/proposed/084_marketing_company_payment_otp.sql', import.meta.url), 'utf8');
let h: Harness; let c: Awaited<ReturnType<typeof cast>>;
let co = ''; let other = ''; let tCo = '';
const PW = 'Start#2026x';
const NEW = 'Mine#2026yy';

async function signIn(identifier: string, password: string, deviceId = 'device-team-0000000000000000001') {
  return h.call(null, 'POST', '/auth/login', { identifier, password, deviceId });
}
/** a team account signs in for the first time and sets its own password */
async function firstSignIn(identifier: string, deviceId?: string) {
  const l = await signIn(identifier, PW, deviceId);
  assert.equal(l.status, 200, JSON.stringify(l.body));
  assert.equal(l.body.mustChangePassword, true, 'a new account changes its first password');
  const ch = await h.call(l.body.token, 'POST', '/auth/change-password', { currentPassword: PW, newPassword: NEW });
  assert.equal(ch.status, 200, JSON.stringify(ch.body));
  return l.body.token as string;
}

before(async () => {
  h = await harness('2026-03-10T08:00:00Z', { preRelease: true }); c = await cast(h);
  await h.db.tx(async (q) => { await q.query(OTP); });
  forgetCompanyOtp();
  const r = await h.call(c.t.owner, 'POST', '/marketing-companies', { name: 'ميديا تيم', kind: 'fixed', monthlyFee: 900 });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  co = r.body.company.id;
  const o = await h.call(c.t.owner, 'POST', '/marketing-companies', { name: 'شركة تانية', kind: 'commission', defaultPct: 1 });
  other = o.body.company.id;
  assert.equal((await h.call(c.t.owner, 'PATCH', `/leads/partners/${co}/login`, { email: 'boss@media.test', password: PW })).status, 200);
  await h.db.query(`UPDATE marketing_companies SET must_change_password = false WHERE id = $1`, [co]);
  const l = await signIn('boss@media.test', PW, 'device-boss-00000000000000000001');
  assert.equal(l.status, 200, JSON.stringify(l.body));
  tCo = l.body.token;
});
after(async () => { await h.close(); });

let buyerId = ''; let tBuyer = ''; let tMgr = ''; let mgrId = '';

test('the office adds a media buyer; the company\'s own sign-in adds a manager; sign-ins are unique', async () => {
  const b = await h.call(c.t.owner, 'POST', `/marketing-companies/${co}/users`, { name: 'أحمد ميديا', role: 'media_buyer', phone: '01012345678', password: PW });
  assert.equal(b.status, 200, JSON.stringify(b.body));
  buyerId = b.body.user.id;
  assert.equal(b.body.user.role, 'media_buyer');
  assert.equal((await h.call(c.t.e1, 'POST', `/marketing-companies/${co}/users`, { name: 'x y', role: 'manager', email: 'x@y.test', password: PW })).status, 403, 'not the office');
  // the same sign-in twice (or a company's own / an employee's) is refused
  const dup = await h.call(c.t.owner, 'POST', `/marketing-companies/${other}/users`, { name: 'تاني', role: 'manager', phone: '+20 10 1234 5678', password: PW });
  assert.equal(dup.status, 409, JSON.stringify(dup.body));
  assert.equal((await h.call(c.t.owner, 'POST', `/marketing-companies/${other}/users`, { name: 'تاني', role: 'manager', email: 'boss@media.test', password: PW })).status, 409);
  assert.equal((await h.call(c.t.owner, 'POST', `/marketing-companies/${co}/users`, { name: 'غلط', role: 'owner', email: 'z@media.test', password: PW })).status, 400, 'roles: manager / media_buyer');
  const m = await h.call(tCo, 'POST', '/partner/team', { name: 'منى المدير', role: 'manager', email: 'mona@media.test', password: PW });
  assert.equal(m.status, 200, JSON.stringify(m.body));
  mgrId = m.body.user.id;
  const list = await h.call(c.t.owner, 'GET', `/marketing-companies/${co}/users`);
  assert.deepEqual(list.body.users.map((u: any) => u.name).sort(), ['أحمد ميديا', 'منى المدير'].sort());
  assert.ok(!JSON.stringify(list.body).includes('password_hash'));
});

test('a team member signs in with his own sign-in and role; the company\'s own sign-in keeps working', async () => {
  tBuyer = await firstSignIn('01012345678', 'device-buyer-0000000000000000001');
  tMgr = await firstSignIn('MONA@media.test', 'device-mona-00000000000000000001');
  const me = await h.call(tBuyer, 'GET', '/me');
  assert.equal(me.status, 200, JSON.stringify(me.body));
  assert.deepEqual([me.body.employee.partner_role, me.body.employee.user_name, me.body.employee.can_finance, me.body.employee.can_manage_team],
    ['media_buyer', 'أحمد ميديا', false, false]);
  assert.equal((await h.call(tMgr, 'GET', '/me')).body.employee.partner_role, 'manager');
  assert.equal((await h.call(tCo, 'GET', '/me')).body.employee.partner_role, 'owner');
  assert.equal((await signIn('01012345678', 'Wrong#2026xx')).status, 401);
});

test('a media buyer: campaigns and leads yes; the agreement, the contract, the payments and their codes never', async () => {
  // the company's agreement
  const prof = (await h.call(tBuyer, 'GET', '/partner/profile')).body.profile;
  assert.deepEqual([prof.defaultPct, prof.monthlyFee, prof.contractDate], [null, null, null]);
  assert.equal(prof.me.role, 'media_buyer'); assert.equal(prof.me.canFinance, false);
  // the agreement is the company's own sign-in's only — a manager doesn't see it either
  const mgr = (await h.call(tMgr, 'GET', '/partner/profile')).body.profile;
  assert.deepEqual([mgr.defaultPct, mgr.monthlyFee, mgr.contractDate, mgr.me.canSeeAgreement], [null, null, null, false]);
  assert.equal((await h.call(tMgr, 'GET', '/partner/files/contract')).status, 403);
  const own = (await h.call(tCo, 'GET', '/partner/profile')).body.profile;
  assert.equal(own.monthlyFee, 900, 'the company\'s own sign-in sees its agreement');
  assert.equal(own.me.canSeeAgreement, true);
  assert.equal((await h.call(tBuyer, 'GET', '/partner/files/contract')).status, 403);
  // its work
  assert.equal((await h.call(tBuyer, 'GET', '/partner/meta')).status, 200);
  assert.equal((await h.call(tBuyer, 'GET', '/partner/dashboard')).status, 200);
  assert.equal((await h.call(tBuyer, 'GET', '/partner/leads')).status, 200);
  // a payment to the company waiting for its code (from before the signed-voucher change): the manager gets it, the
  // media buyer neither sees it nor its notification
  const pid = (await h.db.query(`INSERT INTO cash_expenses (cashbox, amount_egp, category, reason, beneficiary, occurred_at, recorded_by, status, payment_method, marketing_company_id)
       VALUES ('hr', 900, 'شركة تسويق', 'راتب', 'ميديا تيم', now(), $1, 'awaiting_otp', 'cash', $2) RETURNING id`, [c.ids.hr, co])).rows[0].id;
  await h.db.query(`INSERT INTO partner_notifications (company_id, key, type, title, body, entity, entity_id, created_at)
       VALUES ($1, $2, 'payment_otp', 'راتب: 900 جنيه — مستني تأكيدك', 'افتح التطبيق', 'cash_expense', $3, now())`, [co, `payment:${pid}`, pid]);
  assert.deepEqual((await h.call(tBuyer, 'GET', '/partner/payments')).body.payments, []);
  assert.equal((await h.call(tBuyer, 'POST', `/partner/payments/${pid}/code`, {})).status, 403);
  const bn = (await h.call(tBuyer, 'GET', '/notifications')).body;
  assert.ok(!bn.notifications.some((n: any) => n.type === 'payment_otp' || n.entity === 'cash_expense'), 'no money notification');
  const mine = (await h.call(tMgr, 'GET', '/partner/payments')).body.payments;
  assert.equal(mine.length, 1);
  const k = await h.call(tMgr, 'POST', `/partner/payments/${pid}/code`, {});
  assert.equal(k.status, 200); assert.match(k.body.code, /^\d{4}$/);
  assert.ok((await h.call(tMgr, 'GET', '/notifications')).body.notifications.some((n: any) => n.type === 'payment_otp'));
  // the team and the company's own sign-in / logo are not his
  assert.equal((await h.call(tBuyer, 'GET', '/partner/team')).status, 403);
  assert.equal((await h.call(tBuyer, 'POST', '/partner/team', { name: 'حد', role: 'manager', email: 'h@media.test', password: PW })).status, 403);
  assert.equal((await h.call(tBuyer, 'PATCH', '/partner/account', { name: 'اسم تاني' })).status, 403);
  assert.equal((await h.call(tMgr, 'PATCH', '/partner/account', { name: 'اسم تاني' })).status, 403, 'the company\'s own sign-in only');
});

test('managing the team: a manager never locks himself out; turned off / new password → that account only signs out', async () => {
  assert.equal((await h.call(tMgr, 'PATCH', `/partner/team/${mgrId}`, { active: false })).status, 403);
  assert.equal((await h.call(tMgr, 'PATCH', `/partner/team/${mgrId}`, { role: 'media_buyer' })).status, 403);
  // another company's account is not found
  const x = await h.call(c.t.owner, 'POST', `/marketing-companies/${other}/users`, { name: 'برّه', role: 'manager', email: 'out@other.test', password: PW });
  assert.equal(x.status, 200, JSON.stringify(x.body));
  assert.equal((await h.call(tMgr, 'PATCH', `/partner/team/${x.body.user.id}`, { active: false })).status, 404);
  // the media buyer is turned off: he is signed out, the others are not
  const off = await h.call(tMgr, 'PATCH', `/partner/team/${buyerId}`, { active: false });
  assert.equal(off.status, 200, JSON.stringify(off.body));
  assert.equal((await h.call(tBuyer, 'GET', '/partner/meta')).status, 401);
  assert.equal((await signIn('01012345678', NEW, 'device-buyer-0000000000000000001')).status, 403, 'deactivated');
  assert.equal((await h.call(tMgr, 'GET', '/partner/meta')).status, 200);
  assert.equal((await h.call(tCo, 'GET', '/partner/meta')).status, 200);
  // back on with a new first password (office) → signs in again and must change it
  assert.equal((await h.call(c.t.owner, 'PATCH', `/marketing-companies/${co}/users/${buyerId}`, { active: true, password: PW })).status, 200);
  tBuyer = await firstSignIn('01012345678', 'device-buyer-0000000000000000001');
  // the company's own password changes: its own other sessions end, its team keeps theirs
  const second = await signIn('boss@media.test', PW, 'device-boss-00000000000000000001'); // (its linked phone, signed in twice)
  assert.equal(second.status, 200);
  assert.equal((await h.call(tCo, 'POST', '/auth/change-password', { currentPassword: PW, newPassword: NEW })).status, 200);
  assert.equal((await h.call(second.body.token, 'GET', '/partner/meta')).status, 401);
  assert.equal((await h.call(tBuyer, 'GET', '/partner/meta')).status, 200);
  // the company's sign-in turned off by the office closes its team's too
  assert.equal((await h.call(c.t.owner, 'PATCH', `/marketing-companies/${co}/profile`, { loginActive: false })).status, 200);
  assert.equal((await h.call(tMgr, 'GET', '/partner/meta')).status, 401);
  assert.equal((await signIn('mona@media.test', NEW, 'device-mona-00000000000000000001')).status, 403);
});
