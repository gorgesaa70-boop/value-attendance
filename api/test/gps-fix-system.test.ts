// The attendance location system (2026-11-30): the phone sends how it got the fix (readings kept, spread, settled,
// approximate, frozen); the server records it on the punch's evidence and, under «enforce», refuses an approximate
// location and a fake-looking one (frozen readings, or an impossible jump from the person's last known place).
// «monitor» records the same signals as review flags and decides exactly as before.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { harness, cast, regrantAppRole, type Harness } from './helpers.ts';
import { jumpSpeedKmh } from '../src/modules/attendance-location.ts';

const sql = (n: string) => readFileSync(new URL(`../../db/proposed/${n}`, import.meta.url), 'utf8');
let h: Harness; let c: Awaited<ReturnType<typeof cast>>;
const IN = { lat: 30.00018, lng: 31.000208 };
const at = (iso: string) => { h.now.value = new Date(iso); };
const fix = (p: { lat: number; lng: number }, extra: Record<string, unknown> = {}) => {
  const tap = h.now.value;
  return { ...p, accuracyM: 10, fixAt: new Date(tap.getTime() - 3000).toISOString(), deviceTime: tap.toISOString(),
    locationSchema: 3, mocked: false, mockDetection: 'clean', fixSamples: 5, fixSpreadM: 3.2, fixStable: true, ...extra };
};
const reason = (r: any) => r.body?.error?.details?.reason;
const lastEvent = async (emp: string) => (await h.db.query(
  `SELECT state, flags, location_check FROM attendance_events WHERE employee_id = $1 ORDER BY server_received_at DESC, created_at DESC LIMIT 1`, [emp])).rows[0];

before(async () => {
  h = await harness('2026-03-10T08:00:00Z'); c = await cast(h);
  await h.db.query(`UPDATE company_settings SET gps_required = true`);
  assert.equal((await h.call(c.t.hr, 'POST', '/work-locations', { name: 'المكتب', lat: IN.lat, lng: IN.lng, radiusM: 60 })).status, 201);
  await h.db.query(sql('099_gps_location_policy.sql'));
  await regrantAppRole(h);
});
after(async () => { await h.close(); });

test('the phone gets the rules it checks against: offices, accuracy limit, mode, the server clock', async () => {
  const r = await h.call(c.t.e1, 'GET', '/attendance/today');
  assert.equal(r.status, 200);
  const p = r.body.locationPolicy;
  assert.equal(p.mode, 'monitor');
  assert.equal(p.gpsRequired, true);
  assert.equal(p.offices.length, 1);
  assert.equal(p.offices[0].radiusM, 60);
  assert.ok(typeof p.maxAccuracyM === 'number');
  assert.equal(r.body.serverTime, h.now.value.toISOString());
});

test('monitor: the fix evidence is recorded; unstable / approximate / frozen are review flags only', async () => {
  at('2026-03-10T08:05:00Z');
  const r = await h.call(c.t.e1, 'POST', '/attendance/check-in', fix(IN, { fixStable: false, fixSpreadM: 14, fixFrozen: true }));
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const ev = await lastEvent(c.ids.e1);
  assert.deepEqual([ev.location_check.samples, ev.location_check.spreadM, ev.location_check.stable, ev.location_check.frozen],
    [5, 14, false, true]);
  assert.ok(ev.flags.includes('location_unstable'));
  assert.ok(ev.flags.includes('location_frozen'));
});

test('enforce: an approximate location and frozen readings are refused, a good settled fix is accepted', async () => {
  const p = await h.call(c.t.owner, 'PATCH', '/attendance/location-policy', { locationPolicyMode: 'enforce', locationMaxAccuracyM: 30 });
  assert.equal(p.status, 200, JSON.stringify(p.body));
  at('2026-03-11T08:05:00Z');
  const a = await h.call(c.t.e2, 'POST', '/attendance/check-in', fix(IN, { approximate: true }));
  assert.deepEqual([a.status, reason(a)], [422, 'approximate_location']);
  assert.match(a.body.error.message, /الموقع الدقيق/);
  const f = await h.call(c.t.e2, 'POST', '/attendance/check-in', fix(IN, { fixFrozen: true }));
  assert.deepEqual([f.status, reason(f)], [422, 'location_suspicious']);
  const ok = await h.call(c.t.e2, 'POST', '/attendance/check-in', fix(IN));
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
});

test('enforce: a check-out 120 km away 20 minutes after an accepted punch is an impossible jump', async () => {
  at('2026-03-11T08:25:00Z');
  const far = { lat: IN.lat + 1.08, lng: IN.lng }; // ~120 km north
  const r = await h.call(c.t.e2, 'POST', '/attendance/check-out', fix(far));
  assert.deepEqual([r.status, reason(r)], [422, 'location_suspicious'], JSON.stringify(r.body));
  assert.ok(r.body.error.details.jumpKmh > 300);
  // the same place hours later is a normal trip
  at('2026-03-11T13:30:00Z');
  const ok = await h.call(c.t.e2, 'POST', '/attendance/check-out', fix(far));
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
});

test('jump speed: only beyond 3 km and within 6 hours', () => {
  const now = new Date('2026-03-11T10:00:00Z');
  const e = { lat: 30, lng: 31, accuracyM: 10, mocked: false };
  assert.equal(jumpSpeedKmh(e, null, now), null);
  assert.equal(jumpSpeedKmh(e, { lat: 30.01, lng: 31, at: new Date('2026-03-11T09:59:00Z') }, now), null); // ~1.1 km
  assert.equal(jumpSpeedKmh(e, { lat: 31, lng: 31, at: new Date('2026-03-11T02:00:00Z') }, now), null);    // 8 h ago
  const v = jumpSpeedKmh(e, { lat: 30.5, lng: 31, at: new Date('2026-03-11T09:30:00Z') }, now)!;          // ~55.6 km / 0.5 h
  assert.ok(v > 100 && v < 120, String(v));
});
