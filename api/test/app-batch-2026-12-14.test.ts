import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { harness, cast, type Harness } from './helpers.ts';

/**
 * Owner requests 2026-12-14 (129): a marketing company's «مودريتور» (no money, no team); a team account on more than one
 * device, each new one approved like an employee's phone; «شركات التسويق» for the administrative officer; the numbers
 * of «لوحة السيلز» open their own leads (?activity=…).
 */
let h: Harness; let c: Awaited<ReturnType<typeof cast>>;
let co = ''; let modId = '';
const PW = 'Start#2026x', NEW = 'Mine#2026yy';
const signIn = (identifier: string, password: string, deviceId: string) => h.call(null, 'POST', '/auth/login', { identifier, password, deviceId });

before(async () => {
  h = await harness('2026-12-14T10:00:00Z'); c = await cast(h);
  const r = await h.call(c.t.owner, 'POST', '/marketing-companies', { name: 'شركة المودريتور', kind: 'fixed', monthlyFee: 900 });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  co = r.body.company.id;
  await h.db.query(`UPDATE marketing_companies SET device_lock = true WHERE id = $1`, [co]);
});
after(async () => { await h.close(); });

test('a moderator: its own sign-in and role, never the money nor the team', async () => {
  const m = await h.call(c.t.owner, 'POST', `/marketing-companies/${co}/users`, { name: 'سارة مودريتور', role: 'moderator', email: 'sara@mod.test', password: PW });
  assert.equal(m.status, 200, JSON.stringify(m.body));
  modId = m.body.user.id;
  const l = await signIn('sara@mod.test', PW, 'device-mod-a-000000000000000001');
  assert.equal(l.status, 200, JSON.stringify(l.body));
  assert.equal((await h.call(l.body.token, 'POST', '/auth/change-password', { currentPassword: PW, newPassword: NEW })).status, 200);
  const t = (await signIn('sara@mod.test', NEW, 'device-mod-a-000000000000000001')).body.token;
  const me = (await h.call(t, 'GET', '/me')).body.employee;
  assert.deepEqual([me.partner_role, me.can_finance, me.can_manage_team], ['moderator', false, false]);
  assert.equal((await h.call(t, 'GET', '/partner/team')).status, 403, 'no team');
});

test('a team account on a second device: it asks, the office approves, both devices work; a refused one stays refused', async () => {
  const b = await signIn('sara@mod.test', NEW, 'device-mod-b-000000000000000002');
  assert.equal(b.status, 403);
  assert.equal(b.body.error.details.reason, 'device_pending', JSON.stringify(b.body));
  const list = await h.call(c.t.owner, 'GET', `/marketing-companies/${co}/users/${modId}/devices`);
  assert.equal(list.status, 200, JSON.stringify(list.body));
  const pending = list.body.devices.find((d: any) => d.status === 'pending');
  assert.ok(pending, 'the request is listed');
  assert.equal((await h.call(c.t.owner, 'GET', `/marketing-companies/${co}/users`)).body.users[0].pendingDevice, 'جهاز');
  assert.equal((await h.call(c.t.owner, 'POST', `/marketing-companies/${co}/users/${modId}/devices/${pending.id}/approve`, {})).status, 200);
  assert.equal((await signIn('sara@mod.test', NEW, 'device-mod-b-000000000000000002')).status, 200, 'the new device');
  assert.equal((await signIn('sara@mod.test', NEW, 'device-mod-a-000000000000000001')).status, 200, 'the first one still');
  // a third one, refused
  assert.equal((await signIn('sara@mod.test', NEW, 'device-mod-c-000000000000000003')).status, 403);
  const p3 = (await h.call(c.t.owner, 'GET', `/marketing-companies/${co}/users/${modId}/devices`)).body.devices.find((d: any) => d.status === 'pending');
  assert.equal((await h.call(c.t.owner, 'POST', `/marketing-companies/${co}/users/${modId}/devices/${p3.id}/reject`, {})).status, 200);
  const c3 = await signIn('sara@mod.test', NEW, 'device-mod-c-000000000000000003');
  assert.equal(c3.body.error.details.reason, 'device_rejected');
});

test('«شركات التسويق» for the administrative officer (marketing.companies)', async () => {
  await h.db.query(`UPDATE employees SET position_key = 'admin_officer' WHERE id = $1`, [c.ids.acc]);
  const tAcc = c.t.acc;
  const users = await h.call(tAcc, 'GET', `/marketing-companies/${co}/users`);
  assert.equal(users.status, 200, JSON.stringify(users.body));
  const list = await h.call(tAcc, 'GET', '/marketing-companies');
  assert.equal(list.status, 200, JSON.stringify(list.body));
  assert.equal(list.body.canManage, true);
  assert.equal((await h.call(c.t.e1, 'GET', `/marketing-companies/${co}/users`)).status, 403, 'a salesman does not');
});

test('the numbers of «لوحة السيلز» open their leads: ?activity=created / calls', async () => {
  const l = await h.call(c.t.owner, 'POST', '/leads', { fullName: 'عميل النهارده', phone: '01055556666', projectLater: true, assignees: [c.ids.e1] });
  assert.ok([200, 201].includes(l.status), JSON.stringify(l.body));
  const q = async (activity: string) => (await h.call(c.t.owner, 'GET', `/leads?activity=${activity}&size=100`)).body.leads.map((x: any) => x.fullName);
  assert.ok((await q('created')).includes('عميل النهارده'), 'created today');
  assert.ok(!(await q('calls')).includes('عميل النهارده'), 'no call yet');
  assert.ok((await q('bogus')).includes('عميل النهارده'), 'an unknown activity filters nothing');
});
