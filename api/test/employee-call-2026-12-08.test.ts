import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { harness, cast, insertEmployee, regrantAppRole, PW, type Harness } from './helpers.ts';
import { forgetPrefsTable } from '../src/modules/notify.ts';
import { RING_TYPES, SELF_RING_TYPES } from '../src/lib/fcm.ts';
import { categoryOf } from '../src/lib/notification-categories.ts';

/**
 * 2026-12-08 (owner): «ابدأ عملك الآن» is never rung automatically. The general manager, the administrative officer and
 * the sales manager (his team only) tap the employee in «الموظفين دلوقتي» and the employee's phone rings like a call with
 * the message they chose.
 */
let h: Harness; let c: Awaited<ReturnType<typeof cast>>;
let gm: string; let gmTok: string;
const OFFICE = { lat: 30.0286, lng: 31.4085 };
const at = (iso: string) => { h.now.value = new Date(iso); };
const calls = async (to: string) => (await h.db.query(
  `SELECT type, title, body, entity_id FROM notifications WHERE recipient_id = $1 AND type = 'manager_call' ORDER BY created_at, id`, [to])).rows;

before(async () => {
  h = await harness('2026-03-10T08:00:00Z', { migrationsExcept: [] }); c = await cast(h);
  // «إعدادات الإشعارات» (094) installed, as in production
  await h.db.tx(async (q) => { await q.query(readFileSync(new URL('../../db/proposed/094_shift_attendance_policies.sql', import.meta.url), 'utf8')); });
  await regrantAppRole(h); forgetPrefsTable();
  await h.db.query(`INSERT INTO work_locations (name, lat, lng, radius_m) VALUES ('المكتب', $1, $2, 100)`, [OFFICE.lat, OFFICE.lng]);
  await h.db.query(`UPDATE employees SET device_lock = false WHERE id = $1`, [c.ids.e1]);
  // the accountant holds the «مسؤول إداري» position
  await h.db.query(`UPDATE employees SET position_key = 'admin_officer' WHERE id = $1`, [c.ids.acc]);
  // a general manager (role «manager»)
  gm = await insertEmployee(h.db, { code: 'GM1', name: 'المدير العام', role: 'manager' });
  gmTok = await h.login('GM1', PW);
  await h.call(c.t.owner, 'PATCH', '/settings', { trackingEnabled: true, trackingStaleMinutes: 20 });
});
after(async () => { await h.close(); });

test('manager_call rings the employee (data-only ring push); it follows «الحضور والانصراف»', () => {
  assert.ok(SELF_RING_TYPES.has('manager_call'));
  assert.ok(RING_TYPES.has('manager_call'));
  assert.equal(categoryOf('manager_call'), 'attendance', '2026-12-08: nothing is mandatory — «الحضور والانصراف» off silences it');
});

test('the general manager rings an employee with «ابدأ عملك الآن» by default', async () => {
  at('2026-03-10T08:05:00Z');
  const r = await h.call(gmTok, 'POST', `/employees/${c.ids.e1}/call`, {});
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const n = await calls(c.ids.e1);
  assert.equal(n.length, 1);
  assert.equal(n[0].body, 'ابدأ عملك الآن');
  assert.equal(n[0].title, 'المدير العام');
  assert.equal(n[0].entity_id, gm);
  const log = (await h.db.query(`SELECT actor_id, after FROM audit_log WHERE action = 'employee.call' AND entity_id = $1`, [c.ids.e1])).rows;
  assert.equal(log.length, 1);
  assert.equal(log[0].actor_id, gm);
  assert.equal(log[0].after.role, 'general_manager');
});

test('a second tap in the same minute rings nothing; the next minute rings again', async () => {
  at('2026-03-10T08:05:30Z');
  const r = await h.call(gmTok, 'POST', `/employees/${c.ids.e1}/call`, { message: 'تاني' });
  assert.equal(r.status, 429);
  assert.equal((await calls(c.ids.e1)).length, 1);
  at('2026-03-10T08:06:01Z');
  assert.equal((await h.call(gmTok, 'POST', `/employees/${c.ids.e1}/call`, { message: 'تاني' })).status, 201);
  assert.equal((await calls(c.ids.e1)).length, 2);
});

test('the administrative officer rings anyone with his own words', async () => {
  at('2026-03-10T08:10:00Z');
  const r = await h.call(c.t.acc, 'POST', `/employees/${c.ids.e3}/call`, { message: '  تعالى المكتب   حالًا ' });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const n = await calls(c.ids.e3);
  assert.equal(n.at(-1).body, 'تعالى المكتب حالًا');
});

test('the sales manager rings his own team only', async () => {
  at('2026-03-10T08:12:00Z');
  assert.equal((await h.call(c.t.sm1, 'POST', `/employees/${c.ids.e2}/call`, { message: 'ابدأ عملك الآن' })).status, 201);
  assert.equal((await h.call(c.t.sm1, 'POST', `/employees/${c.ids.e3}/call`, {})).status, 403, 'another team');
  assert.equal((await h.call(c.t.sm1, 'POST', `/employees/${c.ids.solo}/call`, {})).status, 403, 'no team');
});

test('nobody else may ring: HR, a salesman, the employee himself; a too-long message is refused', async () => {
  at('2026-03-10T08:14:00Z');
  assert.equal((await h.call(c.t.hr, 'POST', `/employees/${c.ids.e1}/call`, {})).status, 403);
  assert.equal((await h.call(c.t.e2, 'POST', `/employees/${c.ids.e1}/call`, {})).status, 403);
  assert.equal((await h.call(gmTok, 'POST', `/employees/${gm}/call`, {})).status, 403);
  assert.equal((await h.call(gmTok, 'POST', `/employees/${c.ids.e1}/call`, { message: 'x'.repeat(121) })).status, 400);
  assert.equal((await h.call(gmTok, 'POST', `/employees/not-a-uuid/call`, {})).status, 404);
});

test('«الموظفين دلوقتي»: the caller is told he can ring; the sales manager sees his team only', async () => {
  const sm = await h.call(c.t.sm1, 'GET', '/dashboard/presence');
  assert.equal(sm.status, 200, JSON.stringify(sm.body));
  assert.equal(sm.body.presence.canCall, true);
  assert.equal(sm.body.team, true);
  assert.deepEqual(sm.body.presence.rows.map((x: any) => x.id).sort(), [c.ids.e1, c.ids.e2].sort());
  const ao = await h.call(c.t.acc, 'GET', '/dashboard/presence');
  assert.equal(ao.body.presence.canCall, true);
  assert.ok(ao.body.presence.rows.length > 3);
  const hr = await h.call(c.t.hr, 'GET', '/dashboard/presence');
  assert.equal(hr.status, 200);
  assert.equal(hr.body.presence.canCall, false, 'HR sees the box but does not ring');
  assert.equal((await h.call(c.t.e1, 'GET', '/dashboard/presence')).status, 403);
  const own = await h.call(c.t.owner, 'GET', '/dashboard/owner?view=employees');
  assert.equal(own.body.presence.canCall, true);
});

test('never automatic: a check-in on one phone and a silent second phone ring nothing', async () => {
  const signIn = async (deviceId: string) => (await h.call(null, 'POST', '/auth/login', { identifier: 'E1', password: PW, deviceId })).body.token as string;
  const phoneA = await signIn('phone-a-000000000001');
  const phoneB = await signIn('phone-b-000000000002');
  await h.call(phoneA, 'POST', '/me/push-token', { token: 'tokenA'.padEnd(40, 'a'), platform: 'android' });
  await h.call(phoneB, 'POST', '/me/push-token', { token: 'tokenB'.padEnd(40, 'b'), platform: 'android' });
  at('2026-03-10T08:20:00Z');
  assert.equal((await h.call(phoneA, 'POST', '/attendance/check-in', {})).status, 201);
  for (const t of ['08:21', '08:26', '08:31', '08:36', '08:41', '08:46', '08:51']) {
    at(`2026-03-10T${t}:00Z`);
    await h.call(phoneA, 'POST', '/tracking/ping', { lat: OFFICE.lat, lng: OFFICE.lng, accuracyM: 10 });
  }
  await h.call(c.t.hr, 'GET', '/tracking/live'); // runs the sweep
  const auto = (await h.db.query(`SELECT type, body FROM notifications WHERE recipient_id = $1
    AND (type IN ('checkin_other_phone', 'tracking_phone_off') OR body = 'ابدأ عملك الآن') AND type <> 'manager_call'`, [c.ids.e1])).rows;
  assert.deepEqual(auto, []);
  assert.equal((await h.db.query(`SELECT count(*)::int AS n FROM audit_log WHERE action IN ('tracking.phone_nudged', 'tracking.checkin_call')`)).rows[0].n, 0);
});

test('an employee who turned off «الحضور والانصراف» is not rung; the sender is told why', async () => {
  at('2026-03-10T09:30:00Z');
  const off = await h.call(c.t.e2, 'PUT', '/me/notification-preferences', { categories: [{ key: 'attendance', enabled: false }] });
  assert.equal(off.status, 200, JSON.stringify(off.body));
  const before = (await calls(c.ids.e2)).length;
  const r = await h.call(gmTok, 'POST', `/employees/${c.ids.e2}/call`, {});
  assert.equal(r.status, 422);
  assert.equal(r.body.error.details.reason, 'muted');
  assert.equal((await calls(c.ids.e2)).length, before);
  assert.equal((await h.call(c.t.e2, 'PUT', '/me/notification-preferences', { categories: [{ key: 'attendance', enabled: true }] })).status, 200);
  assert.equal((await h.call(gmTok, 'POST', `/employees/${c.ids.e2}/call`, {})).status, 201);
});
