// GPS attendance policy (proposed 099) on top of the attendance evidence of 096, on a throw-away database: the office
// outline (validated, admin-only); monitor (today's acceptance decides, the strict verdict is recorded on the SAME
// attendance_events row) and enforce (the strict verdict decides); fix time and phone clock against the server clock;
// mock evidence; check-out never blocked by the office; tracking never calls a weak or overlapping reading an exit.
// Before 099 the punch behaves exactly as before (first test).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { harness, cast, regrantAppRole, type Harness } from './helpers.ts';

const sql = (n: string) => readFileSync(new URL(`../../db/proposed/${n}`, import.meta.url), 'utf8');
let h: Harness; let c: Awaited<ReturnType<typeof cast>>;
let officeId = '';
// a synthetic ≈ 40 m square (test coordinates)
const SQUARE = [{ lat: 30.0, lng: 31.0 }, { lat: 30.0, lng: 31.000416 }, { lat: 30.00036, lng: 31.000416 }, { lat: 30.00036, lng: 31.0 }];
const IN = { lat: 30.00018, lng: 31.000208 };          // ≈ 20 m from every side
const NEAR_EDGE = { lat: 30.000045, lng: 31.000208 };  // inside, 5 m from the south side
const OUT5 = { lat: 29.999955, lng: 31.000208 };       // 5 m outside the south side
const OUT300 = { lat: 29.9975, lng: 31.000208 };       // ≈ 280 m outside
const at = (iso: string) => { h.now.value = new Date(iso); };
/** a new-build reading: the fix taken `ageS` s before the tap; the tap `sentAgoS` s before the server receives it */
const fix = (p: { lat: number; lng: number }, accuracyM = 10, ageS = 3, extra: Record<string, unknown> = {}, sentAgoS = 0) => {
  const tap = new Date(h.now.value.getTime() - sentAgoS * 1000);
  return { ...p, accuracyM, fixAt: new Date(tap.getTime() - ageS * 1000).toISOString(), deviceTime: tap.toISOString(),
    locationSchema: 2, mocked: false, mockDetection: 'clean', ...extra };
};
const reason = (r: any) => r.body?.error?.details?.reason;
const lastEvent = async (employeeId: string) => (await h.db.query(
  `SELECT state, refusal, flags, fix_time, location_check FROM attendance_events WHERE employee_id = $1 ORDER BY server_received_at DESC, created_at DESC LIMIT 1`, [employeeId])).rows[0];

before(async () => {
  h = await harness('2026-03-10T08:00:00Z'); c = await cast(h);
  await h.db.query(`UPDATE company_settings SET gps_required = true`);
  const r = await h.call(c.t.hr, 'POST', '/work-locations', { name: 'المكتب الرئيسي', lat: IN.lat, lng: IN.lng, radiusM: 60 });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  officeId = r.body.location.id;
});
after(async () => { await h.close(); });

test('before 099: the punch works exactly as before and the policy endpoints say the migration is pending', async () => {
  at('2026-03-10T08:01:00Z');
  const ok = await h.call(c.t.e3, 'POST', '/attendance/check-in', fix(IN, 30));
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  const ev = await h.db.query(`SELECT * FROM attendance_events WHERE employee_id = $1`, [c.ids.e3]);
  assert.equal(ev.rows[0].state, 'accepted');
  assert.ok(!('location_check' in ev.rows[0]), 'no 099 column yet');
  // today's rule: accuracy > 200 m refused, centre outside refused
  assert.equal((await h.call(c.t.e1, 'POST', '/attendance/check-in', fix(IN, 250))).status, 422);
  assert.equal((await h.call(c.t.e1, 'POST', '/attendance/check-in', fix(OUT300, 10))).status, 422);
  assert.equal(reason(await h.call(c.t.owner, 'PATCH', '/attendance/location-policy', { locationPolicyMode: 'enforce' })), 'not_installed');
  assert.equal(reason(await h.call(c.t.hr, 'PATCH', `/work-locations/${officeId}`, { polygon: SQUARE })), 'not_installed');
  // install 099 for the rest of the file
  await h.db.query(sql('099_gps_location_policy.sql'));
  await regrantAppRole(h);
  const s = (await h.db.query(`SELECT location_policy_mode, location_max_accuracy_m, location_boundary_tolerance_m, location_require_fix_time FROM company_settings`)).rows[0];
  assert.deepEqual(s, { location_policy_mode: 'monitor', location_max_accuracy_m: 200, location_boundary_tolerance_m: 0, location_require_fix_time: false },
    'the defaults reproduce today: monitor, 200 m, no tolerance, fix time not required');
  const off = (await h.db.query(`SELECT polygon FROM work_locations`)).rows[0];
  assert.equal(off.polygon, null, 'the office keeps its circle');
});

test('office outline: owner / administrative officer only (HR with attendance.config is refused); invalid shapes refused and never stored; audited', async () => {
  assert.equal((await h.call(c.t.e1, 'PATCH', `/work-locations/${officeId}`, { polygon: SQUARE })).status, 403);
  assert.equal((await h.call(c.t.hr, 'PATCH', `/work-locations/${officeId}`, { polygon: SQUARE })).status, 403, 'attendance.config alone is not enough');
  const bow = await h.call(c.t.owner, 'PATCH', `/work-locations/${officeId}`, { polygon: [SQUARE[0], SQUARE[2], SQUARE[1], SQUARE[3]] });
  assert.deepEqual([bow.status, reason(bow)], [400, 'polygon_self_intersecting']);
  assert.equal(reason(await h.call(c.t.owner, 'PATCH', `/work-locations/${officeId}`, { polygon: SQUARE.slice(0, 2) })), 'polygon_too_few');
  assert.equal((await h.db.query(`SELECT polygon FROM work_locations`)).rows[0].polygon, null);
  // a name change does not touch the outline
  await h.call(c.t.hr, 'PATCH', `/work-locations/${officeId}`, { name: 'المكتب' });
  assert.equal((await h.db.query(`SELECT polygon FROM work_locations`)).rows[0].polygon, null);
  const ok = await h.call(c.t.owner, 'PATCH', `/work-locations/${officeId}`, { polygon: SQUARE });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const row = (await h.db.query(`SELECT polygon, polygon_updated_by FROM work_locations`)).rows[0];
  assert.equal(row.polygon.length, 4); assert.equal(row.polygon_updated_by, c.ids.owner);
  assert.ok((await h.db.query(`SELECT 1 FROM audit_log WHERE action = 'location.update' AND after->'polygon' IS NOT NULL`)).rows.length);
  const cfg = await h.call(c.t.e1, 'GET', '/tracking/config');
  assert.equal(cfg.body.offices[0].polygon.length, 4, 'the phone gets the outline');
});

test('monitor: today\'s acceptance decides; the strict verdict and the fix time are recorded on the same evidence row', async () => {
  at('2026-03-11T08:04:00Z');
  const r = await h.call(c.t.e1, 'POST', '/attendance/check-in', fix(NEAR_EDGE, 150));
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const ev = await lastEvent(c.ids.e1);
  assert.equal(ev.state, 'accepted');
  assert.ok(ev.fix_time instanceof Date);
  assert.equal(ev.location_check.mode, 'monitor'); assert.equal(ev.location_check.decidedBy, 'legacy');
  assert.equal(ev.location_check.method, 'polygon'); assert.equal(ev.location_check.officeId, officeId);
  assert.equal(ev.location_check.legacy, 'inside');
  assert.equal(ev.location_check.strict, 'uncertain', 'the strict rule would ask for a better reading');
  assert.ok(ev.flags.includes('location_uncertain') && ev.flags.includes('strict_differs'), String(ev.flags));
  // still today's rule: a centre outside is refused, a reading worse than 200 m is refused — and recorded
  const o = await h.call(c.t.e2, 'POST', '/attendance/check-in', fix(OUT300, 10));
  assert.deepEqual([o.status, reason(o)], [422, 'outside_office']);
  assert.match(o.body.error.message, /برة نطاق المكتب/);
  const oe = await lastEvent(c.ids.e2);
  assert.equal(oe.state, 'refused'); assert.equal(oe.location_check.strict, 'outside');
  const w = await h.call(c.t.e2, 'POST', '/attendance/check-in', fix(IN, 250));
  assert.deepEqual([w.status, reason(w)], [422, 'accuracy_insufficient']);
  assert.ok((await lastEvent(c.ids.e2)).flags.includes('location_weak'), 'a weak reading is weak, never «outside»');
  // stale fix / wrong phone clock: only flagged in monitor (the record gets the server's time anyway)
  const st = await h.call(c.t.e2, 'POST', '/attendance/check-in', fix(IN, 10, 600));
  assert.equal(st.status, 201, JSON.stringify(st.body));
  assert.ok((await lastEvent(c.ids.e2)).flags.includes('location_stale'));
});

test('confirmed mock location: refused in both modes; unknown mock status is flagged, not refused', async () => {
  at('2026-03-12T08:10:00Z');
  const m = await h.call(c.t.e1, 'POST', '/attendance/check-in', fix(IN, 10, 3, { mocked: true, mockDetection: 'mocked' }));
  assert.deepEqual([m.status, reason(m)], [422, 'mock_location']);
  assert.ok((await lastEvent(c.ids.e1)).flags.includes('mock_reported'));
  const u = await h.call(c.t.e1, 'POST', '/attendance/check-in', { ...fix(IN, 10), mockDetection: undefined, mocked: undefined });
  assert.equal(u.status, 201, JSON.stringify(u.body));
  const ev = await lastEvent(c.ids.e1);
  assert.equal(ev.location_check.mock, 'not_reported'); assert.ok(ev.flags.includes('mock_unknown'));
});

test('policy: its own endpoint (owner / administrative officer — see gps-kpi-governance.test.ts), validated, audited; enforce only when sent', async () => {
  assert.equal((await h.call(c.t.e1, 'PATCH', '/attendance/location-policy', { locationPolicyMode: 'enforce' })).status, 403);
  assert.equal(reason(await h.call(c.t.owner, 'PATCH', '/settings', { locationPolicyMode: 'enforce' })), 'location_policy_endpoint', 'not a general setting');
  assert.equal((await h.call(c.t.owner, 'PATCH', '/attendance/location-policy', { locationPolicyMode: 'strict' })).status, 400);
  assert.equal((await h.call(c.t.owner, 'PATCH', '/attendance/location-policy', { locationMaxAccuracyM: 5 })).status, 400);
  assert.equal((await h.call(c.t.owner, 'PATCH', '/attendance/location-policy', { locationBoundaryToleranceM: 500 })).status, 400);
  // another settings change leaves the policy exactly as it is
  await h.call(c.t.owner, 'PATCH', '/settings', { breakMinutes: 30 });
  assert.equal((await h.db.query(`SELECT location_policy_mode FROM company_settings`)).rows[0].location_policy_mode, 'monitor');
  const r = await h.call(c.t.owner, 'PATCH', '/attendance/location-policy', { locationPolicyMode: 'enforce', locationMaxAccuracyM: 50, locationMaxAgeSeconds: 60 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.policy.mode, 'enforce'); assert.equal(r.body.policy.requireFixTime, false, 'never switched on by itself');
  const log = (await h.db.query(`SELECT before, after FROM audit_log WHERE action = 'attendance.location_policy_update' ORDER BY at DESC LIMIT 1`)).rows[0];
  assert.deepEqual([log.before.mode, log.after.mode], ['monitor', 'enforce']);
});

test('enforce: inside / outside / unclear / stale / impossible times / clock drift each have their own answer', async () => {
  at('2026-03-15T08:20:00Z');
  assert.equal(reason(await h.call(c.t.e1, 'POST', '/attendance/check-in', fix(NEAR_EDGE, 15))), 'location_uncertain', 'the circle crosses the boundary');
  assert.equal(reason(await h.call(c.t.e1, 'POST', '/attendance/check-in', fix(IN, 80))), 'accuracy_insufficient');
  assert.equal(reason(await h.call(c.t.e1, 'POST', '/attendance/check-in', fix(OUT5, 3))), 'outside_office', 'the whole circle is outside');
  assert.equal(reason(await h.call(c.t.e1, 'POST', '/attendance/check-in', fix(OUT5, 30))), 'location_uncertain', 'a wide circle 5 m out is never «outside»');
  assert.equal(reason(await h.call(c.t.e1, 'POST', '/attendance/check-in', fix(IN, 10, 120))), 'location_stale');
  assert.equal(reason(await h.call(c.t.e1, 'POST', '/attendance/check-in', fix(IN, 10, -60))), 'location_time_invalid', 'a fix taken after the tap');
  assert.equal(reason(await h.call(c.t.e1, 'POST', '/attendance/check-in', fix(IN, 10, 3, {}, -400))), 'device_clock_mismatch', 'a phone clock in the future');
  assert.equal(reason(await h.call(c.t.e1, 'POST', '/attendance/check-in', { ...fix(IN, 10), fixAt: undefined })), 'location_time_missing');
  const ref = await lastEvent(c.ids.e1);
  assert.equal(ref.state, 'refused'); assert.equal(ref.location_check.decidedBy, 'strict');
  // an old build (no fix time, no schema) is told to update while enforce is on
  assert.equal(reason(await h.call(c.t.e1, 'POST', '/attendance/check-in', { ...IN, accuracyM: 10 })), 'app_update_required');
  const ok = await h.call(c.t.e1, 'POST', '/attendance/check-in', fix(IN, 10));
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  assert.equal((await lastEvent(c.ids.e1)).location_check.strict, 'inside');
});

test('check-out is never blocked by the office, even outside and in enforce; its reading is still recorded', async () => {
  at('2026-03-15T16:30:00Z');
  const r = await h.call(c.t.e1, 'POST', '/attendance/check-out', fix(OUT300, 15));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const ev = await lastEvent(c.ids.e1);
  assert.equal(ev.state, 'accepted'); assert.equal(ev.location_check.decidedBy, 'evidence', 'enforce: the reading is checked, never the office'); assert.equal(ev.location_check.strict, 'outside');
  // back to monitor (the rollout default) for the rest
  await h.call(c.t.owner, 'PATCH', '/attendance/location-policy', { locationPolicyMode: 'monitor' });
});

test('in-shift tracking: a weak or overlapping reading is never an exit; only a whole circle beyond the office is', async () => {
  at('2026-03-16T08:05:00Z');
  assert.equal((await h.call(c.t.e2, 'POST', '/attendance/check-in', fix(IN, 10))).status, 201);
  const ping = (p: { lat: number; lng: number }, acc: number) => h.call(c.t.e2, 'POST', '/tracking/ping', { ...p, accuracyM: acc });
  const state = async () => (await h.db.query(`SELECT inside FROM tracking_pings WHERE employee_id = $1 ORDER BY at DESC LIMIT 1`, [c.ids.e2])).rows[0]?.inside ?? null;
  at('2026-03-16T09:00:00Z'); await ping(OUT5, 30);
  assert.notEqual(await state(), false, 'a circle that still reaches the office: unknown, never «outside»');
  at('2026-03-16T09:05:00Z'); await ping(OUT300, 250);
  assert.notEqual(await state(), false, 'a weak fix: unknown');
  const exits = await h.db.query(`SELECT count(*)::int n FROM audit_log WHERE action = 'tracking.unauthorized_exit' AND actor_id = $1`, [c.ids.e2]);
  assert.equal(exits.rows[0].n, 0, 'no exit alarm from weak / overlapping readings');
});
