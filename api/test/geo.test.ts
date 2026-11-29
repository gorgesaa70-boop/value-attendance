// Pure geofence / location-decision tests (no database): node --test runs them with or without TEST_PG_URL.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assessLocation, legacyPlace, officeSignedDistanceM, pointInPolygon, signedDistanceToPolygonM, strictPlace, trackingPlace,
  validatePolygon, type LocationPolicy, type Office,
} from '../src/lib/geo.ts';

const V = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'geo-vectors.json'), 'utf8'));
const square = V.square as { lat: number; lng: number }[];
const policy: LocationPolicy = { maxAccuracyM: 50, boundaryToleranceM: 0, maxAgeSeconds: 60, maxClockSkewSeconds: 120,
  maxNetworkDelaySeconds: 45, requireFixTime: true, mode: 'enforce' };
const monitor: LocationPolicy = { ...policy, requireFixTime: false, mode: 'monitor' };
const polyOffice: Office = { lat: 30.00018, lng: 31.000208, radius_m: 30, polygon: square };
const circleOffice: Office = { lat: 30.00018, lng: 31.000208, radius_m: 30, polygon: null };
const now = new Date('2026-11-28T08:00:00Z');
const fresh = (lat: number, lng: number, accuracyM = 10, ageS = 3, extra: Record<string, unknown> = {}) =>
  ({ lat, lng, accuracyM, fixAt: new Date(now.getTime() - ageS * 1000), clientAt: now, schema: 2, mocked: false, mockDetection: 'clean' as const, ...extra });
const A = (e: any, p: LocationPolicy = policy, at: Date = now) => assessLocation(e, [polyOffice], p, at);
const CENTRE = [30.00018, 31.000208] as const; // ~20 m from every side of the 40 m square
const NEAR_EDGE = [30.000045, 31.000208] as const; // inside, 5 m from the south side
const OUT5 = [29.999955, 31.000208] as const; // 5 m outside the south side

test('point in polygon: shared vectors (inside / boundary / outside)', () => {
  for (const p of V.points) assert.equal(pointInPolygon(p, square), p.expect, p.name);
});

test('boundary counts as inside, consistently', () => {
  assert.equal(signedDistanceToPolygonM({ lat: 30.0, lng: 31.000208 }, square), 0);
  // the boundary itself: inside only when the accuracy circle is within the tolerance
  assert.equal(A(fresh(30.0, 31.000208, 10)).status, 'uncertain');
  assert.equal(A(fresh(30.0, 31.000208, 10), { ...policy, boundaryToleranceM: 10 }).status, 'inside');
});

test('invalid polygons are refused with their reason', () => {
  for (const c of V.invalid) {
    const r = validatePolygon(c.polygon);
    assert.equal(r.ok, false, c.name);
    if (!r.ok) assert.equal(r.reason, c.reason, c.name);
  }
});

test('valid polygon: closing vertex dropped, area computed', () => {
  const r = validatePolygon([...square, square[0]]);
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(r.vertices.length, 4);
    assert.ok(r.areaM2 > 1500 && r.areaM2 < 1700, `area ${r.areaM2}`); // ≈ 40 m × 40 m
  }
});

test('an office with an invalid stored polygon falls back to its circle', () => {
  const broken: Office = { ...circleOffice, polygon: [{ lat: 30, lng: 31 }] as any };
  assert.equal(officeSignedDistanceM({ lat: 30.00018, lng: 31.000208 }, broken), -30);
});

test('the place rule: shared vectors (app/test/geo_test.dart runs the same file)', () => {
  const P = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'place-vectors.json'), 'utf8'));
  for (const x of P.strict) assert.deepEqual(strictPlace(x.d, x.acc, x.maxAcc, x.tol), x.reason ? { status: x.status, reason: x.reason } : { status: x.status }, x.name);
  for (const x of P.legacy) assert.deepEqual(legacyPlace(x.d, x.acc), x.reason ? { status: x.status, reason: x.reason } : { status: x.status }, x.name);
});

test('the place rule (same semantics as app/lib/core/geo.dart): inside / outside / uncertain', () => {
  // d = signed distance to the boundary (≤ 0 inside), acc = accuracy radius
  assert.deepEqual(strictPlace(-20, 10, 50, 0), { status: 'inside' });                                         // circle inside
  assert.deepEqual(strictPlace(-5, 10, 50, 0), { status: 'uncertain', reason: 'location_uncertain' });          // circle crosses
  assert.deepEqual(strictPlace(-5, 10, 50, 5), { status: 'inside' });                                           // within tolerance
  assert.deepEqual(strictPlace(-20, 60, 50, 0), { status: 'uncertain', reason: 'accuracy_insufficient' });      // too weak
  assert.deepEqual(strictPlace(5, 150, 50, 0), { status: 'uncertain', reason: 'accuracy_insufficient' });       // 5 m out, ±150 m
  assert.deepEqual(strictPlace(5, 10, 50, 0), { status: 'uncertain', reason: 'location_uncertain' });           // 5 m out, ±10 m
  assert.deepEqual(strictPlace(30, 10, 50, 0), { status: 'outside', reason: 'outside_office' });                // circle outside
  assert.deepEqual(strictPlace(500, 300, 50, 0), { status: 'outside', reason: 'outside_office' });              // far, weak: still outside
  // today's rule, corrected: never «outside» while the circle reaches the office
  assert.deepEqual(legacyPlace(5, 150), { status: 'uncertain', reason: 'location_uncertain' });
  assert.deepEqual(legacyPlace(-1, 150), { status: 'inside' });
  assert.deepEqual(legacyPlace(-1, 201), { status: 'uncertain', reason: 'accuracy_insufficient' });
});

test('enforce: inside with good accuracy → inside; inside with poor accuracy → uncertain, never accepted', () => {
  const v = A(fresh(...CENTRE, 10));
  assert.deepEqual([v.status, v.method, v.mock], ['inside', 'polygon', 'clean']);
  assert.deepEqual([A(fresh(...CENTRE, 120)).status, A(fresh(...CENTRE, 120)).reason], ['uncertain', 'accuracy_insufficient']);
  assert.deepEqual([A(fresh(...NEAR_EDGE, 15)).status, A(fresh(...NEAR_EDGE, 15)).reason], ['uncertain', 'location_uncertain']);
});

test('outside with good accuracy → outside; outside with poor accuracy → uncertain (not «outside», not accepted)', () => {
  assert.equal(A(fresh(29.9997, 31.000208, 10)).reason, 'outside_office'); // ~33 m out
  const v = A(fresh(...OUT5, 150));
  assert.deepEqual([v.status, v.reason], ['uncertain', 'accuracy_insufficient']);
  const m = A(fresh(...OUT5, 150), monitor);
  assert.deepEqual([m.status, m.reason], ['uncertain', 'location_uncertain'], 'monitor mode: same correction');
});

test('monitor mode: today\'s acceptance decides, the new verdict is recorded beside it', () => {
  const v = A(fresh(...NEAR_EDGE, 150), monitor);
  assert.equal(v.status, 'inside', 'today: centre inside and accuracy ≤ 200 m is accepted');
  assert.equal(v.strict.status, 'uncertain');
  assert.ok(v.signals.includes('strict_uncertain'));
  assert.equal(A(fresh(...CENTRE, 250), monitor).reason, 'accuracy_insufficient');
});

test('time against the server clock: fresh / stale / future / wrong phone clock / slow network', () => {
  const at = (fixAgo: number, sentAgo = 0, schema = 2) => ({ ...fresh(...CENTRE), schema,
    fixAt: new Date(now.getTime() - fixAgo * 1000), clientAt: new Date(now.getTime() - sentAgo * 1000) });
  assert.equal(A(at(5, 1)).status, 'inside');
  const st = A(at(90, 1));
  assert.deepEqual([st.status, st.reason, st.ageSeconds], ['stale', 'location_stale', 89]);
  assert.deepEqual([A(at(-200, 0)).status, A(at(-200, 0)).reason], ['invalid', 'location_time_invalid']);            // fix in the future
  assert.equal(A({ ...at(0, 0), fixAt: new Date(now.getTime() + 30_000) }).reason, 'location_time_invalid');           // taken after sending
  const ahead = { ...at(5, 0), fixAt: new Date(now.getTime() + 3 * 3600_000 - 5000), clientAt: new Date(now.getTime() + 3 * 3600_000) };
  assert.deepEqual([A(ahead).status, A(ahead).reason], ['invalid', 'device_clock_mismatch'], 'a phone 3 h ahead is told to fix its clock');
  const behind = { ...at(5, 0), fixAt: new Date(now.getTime() - 3 * 3600_000 - 5000), clientAt: new Date(now.getTime() - 3 * 3600_000) };
  assert.equal(A(behind).reason, 'device_clock_mismatch', 'the device clock alone never proves freshness');
  const slow = A(at(70, 60));
  assert.deepEqual([slow.status, slow.reason, slow.clockSkewSeconds], ['stale', 'submission_delayed', -60]);
  assert.equal(A(at(28, 20)).status, 'inside', 'a normal network delay is accepted');
  // a phone slightly off (40 s) with a fresh reading is fine
  const off = { ...at(0, 0), fixAt: new Date(now.getTime() + 40_000 - 3000), clientAt: new Date(now.getTime() + 40_000) };
  assert.equal(A(off).status, 'inside');
});

test('missing / inconsistent metadata: new build without times refused; old build only while the company allows it', () => {
  assert.equal(A({ ...fresh(...CENTRE), fixAt: null }).reason, 'location_time_missing');
  assert.equal(A({ ...fresh(...CENTRE), clientAt: null }).reason, 'location_time_missing');
  const old = { lat: CENTRE[0], lng: CENTRE[1], accuracyM: 10, mocked: false };
  const m = A(old, monitor);
  assert.deepEqual([m.status, m.mock], ['inside', 'not_reported']);
  assert.ok(m.signals.includes('unverified_client'));
  assert.equal(A(old, { ...monitor, requireFixTime: true }).reason, 'app_update_required');
  assert.equal(A(old, policy).reason, 'app_update_required', 'enforce never accepts an unverified client');
  assert.equal(A({ ...fresh(...CENTRE), accuracyM: -1 }).reason, 'location_invalid');
  assert.equal(A({ ...fresh(...CENTRE), lat: 0, lng: 0 }).reason, 'location_invalid');
  assert.equal(A({ ...fresh(...CENTRE), lat: NaN }).reason, 'location_invalid');
});

test('mock: a confirmed indicator is refused first; «unavailable» and «not reported» are recorded, never fraud', () => {
  const v = A(fresh(...CENTRE, 10, 3, { mocked: true, mockDetection: 'mocked' }));
  assert.deepEqual([v.status, v.reason, v.mock], ['refused', 'mock_location', 'mocked']);
  assert.equal(A(fresh(...CENTRE, 10, 3, { mocked: false, mockDetection: 'mocked' })).reason, 'mock_location');
  const u = A(fresh(...CENTRE, 10, 3, { mockDetection: 'unavailable' }));
  assert.deepEqual([u.status, u.mock], ['inside', 'unavailable']);
  assert.ok(A(fresh(...CENTRE, 0)).signals.includes('accuracy_zero'));
});

test('circle office keeps working (no polygon configured)', () => {
  const C = (e: any) => assessLocation(e, [circleOffice], policy, now);
  assert.equal(C(fresh(...CENTRE)).method, 'circle');
  assert.equal(C(fresh(...CENTRE)).status, 'inside');
  assert.equal(C(fresh(30.00018, 31.0046)).status, 'outside');
});

test('tracking: weak fix is unknown; within the margin is inside; outside only beyond margin + accuracy', () => {
  assert.equal(trackingPlace({ lat: 30.00018, lng: 31.0046, accuracyM: 300 }, [polyOffice], 20, 200).place, null);
  assert.equal(trackingPlace({ lat: 29.99995, lng: 31.000208, accuracyM: 10 }, [polyOffice], 20, 200).place, 'inside'); // 5.6 m out, margin 20
  assert.equal(trackingPlace({ lat: 29.99975, lng: 31.000208, accuracyM: 10 }, [polyOffice], 20, 200).place, null); // 27.8 m: beyond the margin, within margin + accuracy
  assert.equal(trackingPlace({ lat: 30.00018, lng: 31.0046, accuracyM: 30 }, [polyOffice], 20, 200).place, 'outside');
});
