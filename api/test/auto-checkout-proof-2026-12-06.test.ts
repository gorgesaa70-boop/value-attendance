// 2026-12-06 — the automatic check-out after the scheduled shift end (104), hardened:
//  • never before the shift end (an exit in the shift is the alarm, the record stays open), followed after it;
//  • the check-out is recorded only when the departure is PROVEN (departureProof, Wi-Fi first): a fresh, working scan
//    that does not hear the office + a location outside. A stale / failed / switched-off / missing scan, a weak or
//    uncertain location, the office heard faintly, the network echo: the record stays open, the follow-up keeps going;
//  • it is recorded at the time he actually left (the first outside reading of that departure), not at the time it was
//    proven or synced; back inside in between = that departure is forgotten;
//  • once: replays, retries and simultaneous readings check out once, tell him once; manual check-out is unchanged and
//    an auto check-out is distinguishable (its event flags + its audit, with what proved it and whether it came offline);
//  • a reading kept offline and synced late checks out at its own time, marked offline; an older day's open record is
//    never touched.
// Real HTTP API on a real PostgreSQL database. Synthetic coordinates and addresses only.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { harness, cast, type Harness } from './helpers.ts';
import { departureProof } from '../src/lib/office-wifi.ts';

let h: Harness; let c: Awaited<ReturnType<typeof cast>>;
// default shift 10:00–18:00 Cairo (08:00–16:00Z); 11, 12, 15, 16 March 2026 are working days
const OFFICE = { lat: 10.0, lng: 20.0 };
const FAR = { lat: 10.0100, lng: 20.0 }; // ~1.1 km
const AP = '02:aa:bb:cc:dd:01';
const heard = { wifiSeen: [{ bssid: AP, rssi: -55, ageSec: 3 }], wifiScan: { status: 'ok', fresh: 6, ageSec: 3 } };
const faint = { wifiSeen: [{ bssid: AP, rssi: -88, ageSec: 3 }], wifiScan: { status: 'ok', fresh: 6, ageSec: 3 } };
const gone = { wifiScan: { status: 'ok', fresh: 5, ageSec: 2 } };   // a fresh working scan: the office not heard
const stale = { wifiScan: { status: 'stale', fresh: 0, ageSec: 400 } };
const wifiOff = { wifiScan: { status: 'wifi_off' } };
const at = (iso: string) => { h.now.value = new Date(iso); };
type Who = 'e1' | 'e2' | 'e3' | 'solo';
const ping = (who: Who, p: { lat: number; lng: number }, acc: number, extra: Record<string, unknown> = {}) =>
  h.call(c.t[who], 'POST', '/tracking/ping', { ...p, accuracyM: acc, platform: 'android', ...extra });
const ok = async (who: Who, p: { lat: number; lng: number }, acc: number, extra: Record<string, unknown> = {}) => {
  const r = await ping(who, p, acc, extra);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
};
const rec = async (who: Who, day: string) => (await h.db.query(`SELECT * FROM attendance WHERE employee_id = $1 AND work_date = $2`, [c.ids[who], day])).rows[0];
const outAt = async (who: Who, day: string) => { const r = await rec(who, day); return r?.check_out_at ? new Date(r.check_out_at).toISOString() : null; };
// all scoped to one day's attendance record
const autoEvents = async (who: Who, day: string) => (await h.db.query(`SELECT * FROM attendance_events WHERE employee_id = $1 AND step = 'check_out'
  AND 'auto_checkout' = ANY(flags) AND (used_time AT TIME ZONE 'Africa/Cairo')::date = $2::date ORDER BY server_received_at`, [c.ids[who], day])).rows;
const autoAudits = async (who: Who, day: string) => (await h.db.query(`SELECT l.after AS meta FROM audit_log l JOIN attendance a ON a.id::text = l.entity_id
  WHERE l.action = 'attendance.auto_check_out' AND a.employee_id = $1 AND a.work_date = $2`, [c.ids[who], day])).rows;
// the automatic check-out's notice is about that day's record; other notices: all of his
const notes = async (who: Who, type: string, day: string) => (await h.db.query(`SELECT count(*)::int AS n FROM notifications n
  WHERE n.type = $2 AND n.recipient_id = $1 AND ($2 <> 'auto_check_out' OR n.entity_id::text =
    (SELECT id::text FROM attendance WHERE employee_id = $1 AND work_date = $3))`, [c.ids[who], type, day])).rows[0].n as number;
const startDay = async (day: string, who: Who[]) => {
  at(`${day}T08:05:00Z`);
  for (const w of who) assert.equal((await h.call(c.t[w], 'POST', '/attendance/check-in', {})).status, 201);
  at(`${day}T08:10:00Z`);
  for (const w of who) await ok(w, OFFICE, 10, heard);
};

before(async () => {
  h = await harness('2026-03-11T07:30:00Z'); c = await cast(h);
  const office = (await h.db.query(`INSERT INTO work_locations (name, lat, lng, radius_m) VALUES ('O', $1, $2, 100) RETURNING id`, [OFFICE.lat, OFFICE.lng])).rows[0].id;
  await h.call(c.t.owner, 'PATCH', '/settings', { trackingEnabled: true, trackingStaleMinutes: 0, awayMarginM: 50, checkinReminderMinutes: 0 });
  assert.equal((await h.call(c.t.owner, 'PATCH', `/work-locations/${office}`, { wifi: [{ bssid: AP, ssid: 'NET' }] })).status, 200);
  assert.equal((await h.call(c.t.owner, 'PATCH', '/settings', { autoCheckoutEnabled: true, autoCheckoutWindowMinutes: null })).status, 200);
});
after(async () => { await h.close(); });

test('departureProof (pure): Wi-Fi first; never a missing scan, the echo, the fused location alone or a fake location', () => {
  const base = { mocked: false, evidence: 'outside' as const, echo: false, state: 'OUTSIDE_CONFIRMED' as const, officeHasWifi: true, gnss: null, marginM: 50 };
  assert.equal(departureProof(base), 'office_wifi_absent');
  for (const state of ['WIFI_UNAVAILABLE', 'LOCATION_UNCERTAIN', 'INSIDE_PROBABLE', 'REVIEW_REQUIRED'] as const) {
    assert.equal(departureProof({ ...base, state }), null, state);
  }
  assert.equal(departureProof({ ...base, echo: true }), null, 'the network echo');
  assert.equal(departureProof({ ...base, mocked: true }), null, 'a fake location');
  assert.equal(departureProof({ ...base, evidence: null }), null, 'no outside evidence');
  // an office without registered Wi-Fi: a fresh, precise GPS-provider fix outside, next to a reported location outside
  const noWifi = { ...base, officeHasWifi: false, state: 'OUTSIDE_CONFIRMED' as const };
  assert.equal(departureProof(noWifi), null, 'the reported (fused) location alone is not proof');
  assert.equal(departureProof({ ...noWifi, gnss: { acc: 8, distanceM: 900 } }), 'gnss');
  assert.equal(departureProof({ ...noWifi, gnss: { acc: 80, distanceM: 900 } }), null, 'imprecise');
  assert.equal(departureProof({ ...noWifi, gnss: { acc: 30, distanceM: 60 } }), null, 'within margin + accuracy');
});

test('manual check-out after the shift is unchanged, and is never taken for an automatic one', async () => {
  await startDay('2026-03-11', ['e1', 'e2', 'e3']);
  at('2026-03-11T16:10:00Z');
  const r = await h.call(c.t.e1, 'POST', '/attendance/check-out', {});
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const ev = (await h.db.query(`SELECT flags FROM attendance_events WHERE employee_id = $1 AND step = 'check_out'`, [c.ids.e1])).rows;
  assert.equal(ev.length, 1);
  assert.ok(!(ev[0].flags ?? []).includes('auto_checkout'));
  at('2026-03-11T16:20:00Z');
  assert.equal((await ping('e1', FAR, 10, gone)).status, 409, 'checked out: not followed any more');
  assert.equal((await autoAudits('e1', '2026-03-11')).length, 0);
  assert.equal(await outAt('e1', '2026-03-11'), '2026-03-11T16:10:00.000Z');
});

test('a genuine departure after the shift end: checked out at that time, flagged automatic, with its proof; told once', async () => {
  at('2026-03-11T16:20:00Z');
  assert.equal((await ok('e2', OFFICE, 10, heard)).tracking, true, 'still inside after the end: still followed, nothing recorded');
  assert.equal(await outAt('e2', '2026-03-11'), null);
  at('2026-03-11T16:30:00Z');
  const r = await ok('e2', FAR, 10, gone);
  assert.deepEqual([r.tracking, r.reason, r.checkedOutAt], [false, 'auto_checked_out', '2026-03-11T16:30:00.000Z']);
  assert.equal(await outAt('e2', '2026-03-11'), '2026-03-11T16:30:00.000Z');
  const [ev] = await autoEvents('e2', '2026-03-11');
  assert.deepEqual([ev.state, ev.offline, ev.flags], ['accepted', false, ['auto_checkout', 'proof:office_wifi_absent']]);
  const [au] = await autoAudits('e2', '2026-03-11');
  assert.deepEqual([au.meta.proof, au.meta.offline], ['office_wifi_absent', false]);
  assert.equal(await notes('e2', 'auto_check_out', '2026-03-11'), 1);
  assert.equal(await notes('e2', 'unauthorized_exit_self', '2026-03-11'), 0, 'no exit alarm after the shift');
});

test('a departure before the shift end: the alarm, the record stays open until the end; then checked out at the time he left', async () => {
  at('2026-03-11T15:00:00Z'); // 17:00
  const r = await ok('e3', FAR, 10, gone);
  assert.equal(r.state, false, 'the exit, in the shift');
  assert.ok(await notes('e3', 'unauthorized_exit_self', '2026-03-11') >= 1, 'the in-shift exit alarm is unchanged');
  at('2026-03-11T15:40:00Z');
  assert.equal((await ok('e3', FAR, 10, gone)).tracking, true);
  assert.equal(await outAt('e3', '2026-03-11'), null, 'never checked out before the shift end');
  at('2026-03-11T16:01:00Z'); // 18:01
  const after = await ok('e3', FAR, 10, gone);
  assert.equal(after.reason, 'auto_checked_out');
  assert.equal(await outAt('e3', '2026-03-11'), '2026-03-11T15:00:00.000Z', 'the time he actually left');
  assert.ok(new Date((await autoEvents('e3', '2026-03-11'))[0].server_received_at) >= new Date('2026-03-11T16:00:00Z'), 'recorded after the end');
});

test('an uncertain location after the shift (weak fix, the office heard faintly): the record stays open, still followed', async () => {
  await startDay('2026-03-12', ['e1', 'e2', 'e3']);
  at('2026-03-12T16:10:00Z');
  assert.equal((await ok('e1', FAR, 400, gone)).tracking, true, 'a weak fix proves nothing');
  at('2026-03-12T16:15:00Z');
  assert.equal((await ok('e1', FAR, 30, faint)).tracking, true, 'the office still heard faintly');
  assert.equal(await outAt('e1', '2026-03-12'), null);
  assert.equal((await autoAudits('e1', '2026-03-12')).length, 0);
});

test('Wi-Fi unavailable (stale scan, Wi-Fi off, no scan report, failed scan): never a check-out; once proven, at the time he left', async () => {
  at('2026-03-12T16:10:00Z');
  const first = await ok('e2', FAR, 10, stale);
  assert.equal(first.tracking, true);
  at('2026-03-12T16:15:00Z');
  assert.equal((await ok('e2', FAR, 10, wifiOff)).tracking, true);
  at('2026-03-12T16:20:00Z');
  assert.equal((await ok('e2', FAR, 10)).tracking, true, 'an older app: no scan report');
  at('2026-03-12T16:22:00Z');
  assert.equal((await ok('e2', FAR, 10, { wifiScan: { status: 'failed' } })).tracking, true, 'Android refused the scan');
  assert.equal(await outAt('e2', '2026-03-12'), null, 'kept open while uncertain');
  at('2026-03-12T16:25:00Z');
  assert.equal((await ok('e2', FAR, 10, gone)).reason, 'auto_checked_out');
  assert.equal(await outAt('e2', '2026-03-12'), '2026-03-12T16:10:00.000Z', 'the departure, not the proof');
});

test('back inside in between: an unproven departure is forgotten — the next one is the time he left', async () => {
  at('2026-03-12T16:10:00Z');
  await ok('e3', FAR, 10, stale);
  at('2026-03-12T16:20:00Z');
  assert.equal((await ok('e3', OFFICE, 10, heard)).state, true);
  at('2026-03-12T16:40:00Z');
  assert.equal((await ok('e3', FAR, 10, gone)).reason, 'auto_checked_out');
  assert.equal(await outAt('e3', '2026-03-12'), '2026-03-12T16:40:00.000Z');
});

test('duplicates: a replayed reading, later readings and two simultaneous ones → one check-out, one event, one notice', async () => {
  await startDay('2026-03-15', ['e1', 'e2']);
  at('2026-03-15T16:30:00Z');
  assert.equal((await ok('e1', FAR, 10, gone)).reason, 'auto_checked_out');
  assert.equal((await ping('e1', FAR, 10, gone)).status, 409, 'the same reading again');
  at('2026-03-15T16:35:00Z');
  assert.equal((await ping('e1', FAR, 10, gone)).status, 409);
  assert.deepEqual([(await autoEvents('e1', '2026-03-15')).length, (await autoAudits('e1', '2026-03-15')).length, await notes('e1', 'auto_check_out', '2026-03-15')], [1, 1, 1]);
  // two readings of his at the same moment (two callbacks / a retry racing the first)
  at('2026-03-15T16:40:00Z');
  const both = await Promise.all([ping('e2', FAR, 10, gone), ping('e2', FAR, 10, gone)]);
  assert.ok(both.some((r) => r.status === 200 && r.body.reason === 'auto_checked_out'), JSON.stringify(both.map((r) => r.body)));
  assert.deepEqual([(await autoEvents('e2', '2026-03-15')).length, (await autoAudits('e2', '2026-03-15')).length, await notes('e2', 'auto_check_out', '2026-03-15')], [1, 1, 1]);
  assert.equal(await outAt('e2', '2026-03-15'), '2026-03-15T16:40:00.000Z');
});

test('delayed sync: readings kept offline check out at their own time, marked offline; a replay adds nothing', async () => {
  await startDay('2026-03-16', ['e1', 'e2', 'solo']);
  // e1 left at 18:20 with no internet: two readings kept on the phone, sent at 19:30
  at('2026-03-16T17:30:00Z');
  const q1 = { offlineAt: '2026-03-16T16:20:00.000Z', ...gone }, q2 = { offlineAt: '2026-03-16T16:25:00.000Z', ...gone };
  assert.equal((await ok('e1', FAR, 10, q1)).reason, 'auto_checked_out');
  assert.equal((await ping('e1', FAR, 10, q2)).status, 409, 'the next kept reading: already checked out');
  assert.equal(await outAt('e1', '2026-03-16'), '2026-03-16T16:20:00.000Z');
  assert.equal((await rec('e1', '2026-03-16')).check_out_offline, true);
  const [ev] = await autoEvents('e1', '2026-03-16');
  assert.equal(ev.offline, true);
  assert.equal(new Date(ev.used_time).toISOString(), '2026-03-16T16:20:00.000Z');
  assert.equal(new Date(ev.server_received_at).toISOString(), '2026-03-16T17:30:00.000Z', 'when it reached the server');
  const [au] = await autoAudits('e1', '2026-03-16');
  assert.deepEqual([au.meta.offline, au.meta.receivedAt], [true, '2026-03-16T17:30:00.000Z']);
  // the phone sends its queue again (a retry): nothing more
  for (const b of [q1, q2]) assert.equal((await ping('e1', FAR, 10, b)).status, 409);
  assert.deepEqual([(await autoEvents('e1', '2026-03-16')).length, await notes('e1', 'auto_check_out', '2026-03-16')], [1, 1]);
  // e2: a kept reading older than what the server already knows (he is inside now) is history only
  at('2026-03-16T16:40:00Z');
  await ok('e2', OFFICE, 10, heard);
  at('2026-03-16T16:45:00Z');
  await ok('e2', FAR, 10, { offlineAt: '2026-03-16T16:30:00.000Z', ...gone });
  assert.equal(await outAt('e2', '2026-03-16'), null);
});

test('an older day\'s open record is never closed by today\'s follow-up', async () => {
  // an open record of an earlier day (never checked out)
  await h.db.query(`INSERT INTO attendance (employee_id, work_date, schedule_start, schedule_end, late_grace_minutes, early_grace_minutes,
                      overtime_enabled, overtime_min_minutes, check_in_at, original_check_in_at)
                    VALUES ($1, '2026-03-12', '10:00', '18:00', 0, 0, false, 0, '2026-03-12T08:00:00Z', '2026-03-12T08:00:00Z')`, [c.ids.solo]);
  at('2026-03-16T16:50:00Z');
  assert.equal((await ok('solo', FAR, 10, gone)).reason, 'auto_checked_out');
  assert.equal(await outAt('solo', '2026-03-16'), '2026-03-16T16:50:00.000Z');
  assert.equal(await outAt('solo', '2026-03-12'), null, 'the old open record is untouched');
});
