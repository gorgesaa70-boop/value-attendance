// Phase 2 final: under GPS «enforce» BOTH punches need a valid, fresh, precise, non-mocked GPS reading. Check-in is also
// tied to the office; check-out never is (outside the office is fine). «monitor» (the default) is unchanged.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { harness, cast, regrantAppRole, type Harness } from './helpers.ts';

const sql = (n: string) => readFileSync(new URL(`../../db/proposed/${n}`, import.meta.url), 'utf8');
let h: Harness; let c: Awaited<ReturnType<typeof cast>>;
const IN = { lat: 30.00018, lng: 31.000208 };
const OUT300 = { lat: 29.9975, lng: 31.000208 };
const at = (iso: string) => { h.now.value = new Date(iso); };
const fix = (p: { lat: number; lng: number }, accuracyM = 10, ageS = 3, extra: Record<string, unknown> = {}) => {
  const tap = h.now.value;
  return { ...p, accuracyM, fixAt: new Date(tap.getTime() - ageS * 1000).toISOString(), deviceTime: tap.toISOString(),
    locationSchema: 2, mocked: false, mockDetection: 'clean', ...extra };
};
const reason = (r: any) => r.body?.error?.details?.reason;
const openDay = async (emp: string) => (await h.db.query(`SELECT check_out_at FROM attendance WHERE employee_id = $1 ORDER BY check_in_at DESC LIMIT 1`, [emp])).rows[0];
const lastEvent = async (emp: string) => (await h.db.query(
  `SELECT step, state, location_check FROM attendance_events WHERE employee_id = $1 ORDER BY server_received_at DESC, created_at DESC LIMIT 1`, [emp])).rows[0];
const BAD: [string, (p: { lat: number; lng: number }) => Record<string, unknown>, number, string][] = [
  ['missing GPS', () => ({}), 400, 'location_required'],
  ['stale fix', (p) => fix(p, 10, 600), 422, 'location_stale'],
  ['inaccurate fix', (p) => fix(p, 50), 422, 'accuracy_insufficient'],
  ['mocked location', (p) => fix(p, 10, 3, { mocked: true, mockDetection: 'mocked' }), 422, 'mock_location'],
];

before(async () => {
  h = await harness('2026-03-10T08:00:00Z'); c = await cast(h);
  await h.db.query(`UPDATE company_settings SET gps_required = true`);
  assert.equal((await h.call(c.t.hr, 'POST', '/work-locations', { name: 'المكتب', lat: IN.lat, lng: IN.lng, radiusM: 60 })).status, 201);
  await h.db.query(sql('099_gps_location_policy.sql'));
  await regrantAppRole(h);
});
after(async () => { await h.close(); });

test('monitor (default): check-out without GPS is accepted exactly as before', async () => {
  at('2026-03-10T08:05:00Z');
  assert.equal((await h.call(c.t.e1, 'POST', '/attendance/check-in', fix(IN, 10))).status, 201);
  at('2026-03-10T16:00:00Z');
  const r = await h.call(c.t.e1, 'POST', '/attendance/check-out', {});
  assert.equal(r.status, 200, JSON.stringify(r.body));
});

test('enforce: check-in refuses missing / stale / inaccurate / mocked GPS and a valid fix outside; a valid fix inside is accepted', async () => {
  const p = await h.call(c.t.owner, 'PATCH', '/attendance/location-policy', { locationPolicyMode: 'enforce', locationMaxAccuracyM: 30 });
  assert.equal(p.status, 200, JSON.stringify(p.body));
  at('2026-03-11T08:05:00Z');
  for (const [name, body, status, why] of BAD) {
    const r = await h.call(c.t.e2, 'POST', '/attendance/check-in', body(IN));
    assert.deepEqual([r.status, reason(r)], [status, why], `check-in, ${name}: ${JSON.stringify(r.body)}`);
  }
  assert.equal(reason(await h.call(c.t.e2, 'POST', '/attendance/check-in', fix(OUT300, 10))), 'outside_office', 'check-in is tied to the office');
  assert.equal((await h.db.query(`SELECT count(*)::int n FROM attendance WHERE employee_id = $1`, [c.ids.e2])).rows[0].n, 0, 'nothing recorded');
  const ok = await h.call(c.t.e2, 'POST', '/attendance/check-in', fix(IN, 10));
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  assert.equal((await lastEvent(c.ids.e2)).location_check.decidedBy, 'strict');
});

test('enforce: check-out refuses missing / stale / inaccurate / mocked GPS (the day stays open); a valid fix is accepted even outside the office', async () => {
  at('2026-03-11T16:00:00Z');
  for (const [name, body, status, why] of BAD) {
    const r = await h.call(c.t.e2, 'POST', '/attendance/check-out', body(OUT300));
    assert.deepEqual([r.status, reason(r)], [status, why], `check-out, ${name}: ${JSON.stringify(r.body)}`);
    assert.equal((await openDay(c.ids.e2)).check_out_at, null, `${name}: not checked out`);
  }
  const ev = await lastEvent(c.ids.e2);
  assert.deepEqual([ev.step, ev.state, ev.location_check.decidedBy], ['check_out', 'refused', 'evidence']);
  const ok = await h.call(c.t.e2, 'POST', '/attendance/check-out', fix(OUT300, 10));
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.ok((await openDay(c.ids.e2)).check_out_at, 'checked out from outside the office');
  const acc = await lastEvent(c.ids.e2);
  assert.deepEqual([acc.state, acc.location_check.strict, acc.location_check.decidedBy], ['accepted', 'outside', 'evidence']);
});

test('enforce with a correct fix but a wrong phone clock beyond the skew limit is refused for its evidence, never as «offline» (D1 kept)', async () => {
  at('2026-03-12T08:05:00Z');
  const r = await h.call(c.t.e3, 'POST', '/attendance/check-in', { ...fix(IN, 10), deviceTime: new Date(h.now.value.getTime() - 15 * 60_000).toISOString() });
  assert.equal(reason(r), 'device_clock_mismatch');
  assert.notEqual(reason(r), 'offline_not_allowed');
  await h.call(c.t.owner, 'PATCH', '/attendance/location-policy', { locationPolicyMode: 'monitor' });
});
