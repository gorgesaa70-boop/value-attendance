// The return from a permission / visit checks in (2026-12-01, owner): an employee back in the office who had not
// checked in yet today is checked in at the return, with the return's own location check (GPS + the office Wi-Fi);
// the app also returns by itself when the phone joins the office Wi-Fi (via «wifi»).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { harness, cast, type Harness } from './helpers.ts';

let h: Harness; let c: Awaited<ReturnType<typeof cast>>; let office: string;
// 2026-03-10 Tue, Cairo = UTC+2, shift 10:00
const OFFICE = { lat: 30.0286, lng: 31.4085 };
const AP = 'a4:2b:b0:11:22:33';
const at = (iso: string) => { h.now.value = new Date(iso); };
const attendance = async (emp: string) => (await h.db.query(`SELECT check_in_at FROM attendance WHERE employee_id = $1 AND work_date = '2026-03-10'`, [emp])).rows;

before(async () => {
  h = await harness('2026-03-10T06:00:00Z'); c = await cast(h);
  office = (await h.db.query(`INSERT INTO work_locations (name, lat, lng, radius_m) VALUES ('المكتب', $1, $2, 100) RETURNING id`, [OFFICE.lat, OFFICE.lng])).rows[0].id;
  await h.call(c.t.owner, 'PATCH', '/settings', { trackingEnabled: true, awayMarginM: 50, checkinReminderMinutes: 0, trackingStaleMinutes: 0 });
  assert.equal((await h.call(c.t.owner, 'PATCH', `/work-locations/${office}`, { wifi: [{ bssid: AP, ssid: 'Value' }] })).status, 200);
});
after(async () => { await h.close(); });

async function approvedOuting(tok: string, kind: 'permission' | 'visit', ret: string) {
  const r = await h.call(tok, 'POST', '/outings', { kind, expectedReturn: ret, reason: 'مشوار قبل الحضور' });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const d = await h.call(c.t.hr, 'POST', `/outings/${r.body.outing.id}/decision`, { decision: 'approve' });
  assert.equal(d.status, 200, JSON.stringify(d.body));
  return r.body.outing.id as string;
}

test('a permission before check-in: «I am back» from the office checks in at the return', async () => {
  at('2026-03-10T06:30:00Z'); // 08:30
  await approvedOuting(c.t.e1, 'permission', '11:00');
  assert.equal((await attendance(c.ids.e1)).length, 0);
  at('2026-03-10T08:40:00Z'); // 10:40, back
  const r = await h.call(c.t.e1, 'POST', '/outings/return', { ...OFFICE, accuracyM: 10 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.checkedIn, true);
  assert.equal(r.body.attendance.checkIn, '2026-03-10T08:40:00.000Z');
  assert.equal((await attendance(c.ids.e1)).length, 1);
  const audit = (await h.db.query(`SELECT after FROM audit_log WHERE action = 'attendance.check_in' AND actor_id = $1`, [c.ids.e1])).rows;
  assert.equal(audit[0].after.via, 'outing_return');
});

test('already checked in: the return does not check in again', async () => {
  at('2026-03-10T09:00:00Z');
  await approvedOuting(c.t.e1, 'visit', '13:00');
  at('2026-03-10T09:30:00Z');
  const r = await h.call(c.t.e1, 'POST', '/outings/return', { ...OFFICE, accuracyM: 10 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.checkedIn, r.body.checkIn], [false, 'already']);
  assert.equal((await attendance(c.ids.e1)).length, 1);
});

test('the phone joined the office Wi-Fi: the app returns by itself, and checks in', async () => {
  at('2026-03-10T07:00:00Z');
  await approvedOuting(c.t.e2, 'visit', '12:00');
  at('2026-03-10T08:10:00Z');
  const wrong = await h.call(c.t.e2, 'POST', '/outings/return', { ...OFFICE, accuracyM: 10, via: 'wifi', wifiBssid: '11:22:33:44:55:66' });
  assert.deepEqual([wrong.status, wrong.body.error?.details?.reason], [422, 'not_office_wifi']);
  const r = await h.call(c.t.e2, 'POST', '/outings/return', { lat: OFFICE.lat + 0.0025, lng: OFFICE.lng, accuracyM: 60, via: 'wifi', wifiBssid: AP });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.via, r.body.checkedIn], ['wifi', true]);
  const how = (await h.db.query(`SELECT after FROM audit_log WHERE action = 'outing.returned' AND actor_id = $1 ORDER BY id DESC LIMIT 1`, [c.ids.e2])).rows[0];
  assert.equal(how.after.how, 'wifi');
});

test('a selfie is required: returned, not checked in — the app asks for the check-in', async () => {
  await h.db.query(`UPDATE employees SET selfie_required = true WHERE id = $1`, [c.ids.e3]);
  at('2026-03-10T07:00:00Z');
  await approvedOuting(c.t.e3, 'permission', '11:00');
  at('2026-03-10T08:20:00Z');
  const r = await h.call(c.t.e3, 'POST', '/outings/return', { ...OFFICE, accuracyM: 10 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.checkedIn, r.body.checkIn], [false, 'selfie_required']);
  assert.equal((await attendance(c.ids.e3)).length, 0);
});
