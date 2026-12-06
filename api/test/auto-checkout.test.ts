// 104 — automatic check-out (2026-12-02, owner): when on, an employee still checked in after the shift is followed for
// the configured time (null = to the day's end), and his confirmed exit from the office records his check-out at the
// time he left — no exit alarm, no incident after the shift. Off by default.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { harness, cast, type Harness } from './helpers.ts';
import { shiftEligibility } from '../src/lib/attendance-policy.ts';

let h: Harness; let c: Awaited<ReturnType<typeof cast>>;
// 2026-03-11 Wed, Cairo = UTC+2, default shift 10:00–18:00 (08:00–16:00Z)
const OFFICE = { lat: 30.0286, lng: 31.4085 };
const FAR = { lat: 30.0386, lng: 31.4085 }; // ~1.1 km
const at = (iso: string) => { h.now.value = new Date(iso); };
// 2026-12-06: a departure is proven (the check-out recorded) by a fresh, working scan that does not hear the office
const AP = '02:aa:bb:cc:dd:01';
const gone = { wifiScan: { status: 'ok', fresh: 5, ageSec: 2 } };
const ping = async (tok: string, p: { lat: number; lng: number }, acc = 10, extra: Record<string, unknown> = {}) => {
  const r = await h.call(tok, 'POST', '/tracking/ping', { ...p, accuracyM: acc, platform: 'android', ...extra });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
};
const outAt = async (emp: string) =>
  (await h.db.query(`SELECT check_out_at FROM attendance WHERE employee_id = $1 AND work_date = '2026-03-11'`, [emp])).rows[0]?.check_out_at as Date | null;
const notes = async (emp: string, type: string) =>
  (await h.db.query(`SELECT count(*)::int AS n FROM notifications WHERE type = $2 AND (recipient_id = $1 OR entity_id::text = $1::text)`, [emp, type])).rows[0].n as number;

before(async () => {
  h = await harness('2026-03-11T07:30:00Z'); c = await cast(h);
  const office = (await h.db.query(`INSERT INTO work_locations (name, lat, lng, radius_m) VALUES ('المكتب', $1, $2, 100) RETURNING id`, [OFFICE.lat, OFFICE.lng])).rows[0].id;
  await h.call(c.t.owner, 'PATCH', '/settings', { trackingEnabled: true, trackingStaleMinutes: 0, awayMarginM: 50, checkinReminderMinutes: 0 });
  assert.equal((await h.call(c.t.owner, 'PATCH', `/work-locations/${office}`, { wifi: [{ bssid: AP, ssid: 'NET' }] })).status, 200);
  at('2026-03-11T08:05:00Z');
  for (const t of [c.t.e1, c.t.e2, c.t.e3]) assert.equal((await h.call(t, 'POST', '/attendance/check-in', {})).status, 201);
  at('2026-03-11T08:10:00Z');
  for (const t of [c.t.e1, c.t.e2, c.t.e3]) await ping(t, OFFICE);
});
after(async () => { await h.close(); });

test('the rule (pure): followed after the shift only when on, checked in, and within the window', () => {
  const base = { isoDow: 3, weekendDays: [5], holiday: false, onLeave: false, shiftStart: '10:00', shiftEnd: '18:00', checkedIn: true, checkedOut: false };
  assert.equal(shiftEligibility({ ...base, nowMinutes: 18 * 60 + 10 }).eligible, false, 'off: the shift end stops it');
  const on = shiftEligibility({ ...base, nowMinutes: 18 * 60 + 10, afterShiftMinutes: Infinity });
  assert.deepEqual([on.eligible, on.afterShift, on.endsInMinutes], [true, true, 24 * 60 - (18 * 60 + 10)]);
  assert.equal(shiftEligibility({ ...base, nowMinutes: 20 * 60 + 1, afterShiftMinutes: 120 }).eligible, false, 'past the window');
  assert.equal(shiftEligibility({ ...base, nowMinutes: 18 * 60 + 10, afterShiftMinutes: Infinity, checkedOut: true }).eligible, false);
  const inShift = shiftEligibility({ ...base, nowMinutes: 17 * 60, afterShiftMinutes: Infinity });
  assert.deepEqual([inShift.eligible, inShift.afterShift, inShift.endsInMinutes], [true, undefined, 60]);
});

test('the setting: off by default; on with a window (null = to the day\'s end); a bad window is refused', async () => {
  const s0 = (await h.call(c.t.owner, 'GET', '/settings')).body.settings;
  assert.deepEqual([s0.auto_checkout_enabled, s0.auto_checkout_window_minutes], [false, null]);
  assert.equal((await h.call(c.t.owner, 'PATCH', '/settings', { autoCheckoutEnabled: true, autoCheckoutWindowMinutes: 10 })).status, 400);
  const r = await h.call(c.t.owner, 'PATCH', '/settings', { autoCheckoutEnabled: true, autoCheckoutWindowMinutes: null });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.settings.auto_checkout_enabled, r.body.settings.auto_checkout_window_minutes], [true, null]);
  assert.equal((await h.call(c.t.e1, 'PATCH', '/settings', { autoCheckoutEnabled: false })).status, 403);
});

test('left a little before the end (an exit in the shift): after the end the check-out is the time he left', async () => {
  at('2026-03-11T15:58:00Z'); // 17:58
  const r = await ping(c.t.e3, FAR);
  assert.equal(r.state, false, 'a strong reading far away: the exit, in the shift');
  at('2026-03-11T16:05:00Z'); // 18:05
  const after = await ping(c.t.e3, FAR, 10, gone);
  assert.deepEqual([after.tracking, after.reason], [false, 'auto_checked_out']);
  assert.equal(new Date((await outAt(c.ids.e3))!).toISOString(), '2026-03-11T15:58:00.000Z');
});

test('after the shift: still followed; inside = nothing; his exit = his check-out at that time, no alarm', async () => {
  at('2026-03-11T16:10:00Z'); // 18:10
  const cfg = (await h.call(c.t.e1, 'GET', '/tracking/config')).body;
  assert.deepEqual([cfg.enabled, cfg.afterShift], [true, true]);
  const stay = await ping(c.t.e1, OFFICE);
  assert.equal(stay.tracking, true);
  assert.equal(await outAt(c.ids.e1), null);
  const exitsBefore = await notes(c.ids.e1, 'unauthorized_exit');
  at('2026-03-11T16:40:00Z'); // 18:40
  const left = await ping(c.t.e1, FAR, 10, gone);
  assert.deepEqual([left.tracking, left.reason], [false, 'auto_checked_out']);
  assert.equal(new Date((await outAt(c.ids.e1))!).toISOString(), '2026-03-11T16:40:00.000Z');
  assert.equal(await notes(c.ids.e1, 'unauthorized_exit'), exitsBefore, 'no exit alarm after the shift');
  assert.equal(await notes(c.ids.e1, 'auto_check_out'), 1, 'he is told');
  const ev = (await h.db.query(`SELECT state, step, flags FROM attendance_events WHERE employee_id = $1 ORDER BY server_received_at DESC LIMIT 1`, [c.ids.e1])).rows[0];
  assert.deepEqual([ev.state, ev.step, ev.flags.includes('auto_checkout')], ['accepted', 'check_out', true]);
  // the phone stops: the next reading is refused as «not in a shift»
  assert.equal((await h.call(c.t.e1, 'POST', '/tracking/ping', { ...FAR, accuracyM: 10 })).status, 409);
});

test('the window ends it; switched off, the shift end stops the follow-up as before', async () => {
  assert.equal((await h.call(c.t.owner, 'PATCH', '/settings', { autoCheckoutWindowMinutes: 120 })).status, 200);
  at('2026-03-11T17:55:00Z'); // 19:55 — within 2 h
  assert.equal((await h.call(c.t.e2, 'GET', '/tracking/config')).body.enabled, true);
  at('2026-03-11T18:05:00Z'); // 20:05 — past it
  assert.equal((await h.call(c.t.e2, 'GET', '/tracking/config')).body.enabled, false);
  at('2026-03-11T16:30:00Z');
  assert.equal((await h.call(c.t.owner, 'PATCH', '/settings', { autoCheckoutEnabled: false })).status, 200);
  const cfg = (await h.call(c.t.e2, 'GET', '/tracking/config')).body;
  assert.deepEqual([cfg.enabled, cfg.reason], [false, 'shift_ended']);
  const r = await ping(c.t.e2, FAR);
  assert.equal(r.tracking, false);
  assert.equal(await outAt(c.ids.e2), null, 'never checked out by itself when off');
});
