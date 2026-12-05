// 2026-12-05 — «location too far» for almost everyone at check-in (app 1.0.278, after PR #57 / 106).
// Production evidence (read-only): three phones inside the office, hearing its router at −52…−72 dBm in
// a 0 s old scan, sent a «precise» location of 14–35 m at the SAME point ~1.9 km away — different
// phones, identical coordinates, flipping back to the office within minutes: Android's network (Wi-Fi) location, which
// places the office routers 1.9 km away. PR #57's guard took that point for a precise GPS fix contradicting the Wi-Fi,
// dropped the Wi-Fi, refused the punch «outside_office» and marked the real routers as «heard far away».
// The rule now (check-in AND the shift follow-up): only a fresh satellite (GNSS) fix can contradict the office Wi-Fi.
// These tests run the real HTTP API on a real PostgreSQL database, from the request body the app sends to the stored
// evidence row.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { harness, cast, regrantAppRole, type Harness } from './helpers.ts';
import { gnssFixOf, scanReportOf, wifiDisagreement } from '../src/lib/office-wifi.ts';

let h: Harness; let c: Awaited<ReturnType<typeof cast>>; let office: string;
// an office like production's (fictional coordinates): its centre, 32 m circle and saved outline
const OFFICE = { lat: 30.0286, lng: 31.4085 };
const POLYGON = [{ lat: 30.02847, lng: 31.40843 }, { lat: 30.02861, lng: 31.40833 }, { lat: 30.02874, lng: 31.40855 }, { lat: 30.02858, lng: 31.40867 }];
const PHANTOM = { lat: 30.0437, lng: 31.3992 }; // ~1.9 km: where the network location puts the office routers
const ROUTER = 'a4:2b:b0:11:22:33', ROUTER5 = 'a4:2b:b0:11:22:34';
const at = (iso: string) => { h.now.value = new Date(iso); };
const body = (p: { lat: number; lng: number }, acc: number, extra: Record<string, unknown> = {}) => ({ ...p, accuracyM: acc,
  fixAt: new Date(h.now.value.getTime() - 2000).toISOString(), deviceTime: h.now.value.toISOString(), locationSchema: 3,
  fixSamples: 3, fixSpreadM: 2, fixStable: true, mocked: false, mockDetection: 'clean', ...extra });
const seen = (rssi: number, ageSec = 0, bssid = ROUTER) => ({ wifiSeen: [{ bssid, rssi, ageSec }] });
const scan = (status: string, fresh: number | null, ageSec: number | null) =>
  ({ wifiScan: { status, ...(fresh === null ? {} : { fresh }), ...(ageSec === null ? {} : { ageSec }) } });
const lastEvent = async (emp: string) => (await h.db.query(`SELECT state, refusal, flags, location_check FROM attendance_events
  WHERE employee_id = $1 AND step = 'check_in' ORDER BY server_received_at DESC LIMIT 1`, [emp])).rows[0];
const aps = async () => (await h.db.query(`SELECT wifi_networks FROM work_locations WHERE id = $1`, [office])).rows[0].wifi_networks as any[];
const reason = (r: { body: any }) => r.body?.error?.details?.reason;
let day = 9;
/** a fresh day (one check-in per employee per day) */
const nextDay = () => {
  do day++; while ([5, 6].includes(new Date(`2026-03-${String(day).padStart(2, '0')}T12:00:00Z`).getUTCDay())); // not Fri / Sat
  at(`2026-03-${String(day).padStart(2, '0')}T07:05:00Z`);
};
/** a few seconds later (each attempt its own row, in order) */
const later = (s = 5) => { h.now.value = new Date(h.now.value.getTime() + s * 1000); };

before(async () => {
  h = await harness('2026-03-09T07:00:00Z'); c = await cast(h);
  office = (await h.db.query(`INSERT INTO work_locations (name, lat, lng, radius_m) VALUES ('المكتب الرئيسي', $1, $2, 32) RETURNING id`, [OFFICE.lat, OFFICE.lng])).rows[0].id;
  await h.call(c.t.owner, 'PATCH', '/settings', { trackingEnabled: true, trackingStaleMinutes: 0, awayMarginM: 50, checkinReminderMinutes: 0 });
  assert.equal((await h.call(c.t.owner, 'PATCH', `/work-locations/${office}`,
    { wifi: [{ bssid: ROUTER, ssid: 'OFFICE NET' }, { bssid: ROUTER5, ssid: 'OFFICE NET' }] })).status, 200);
  await h.db.query(`UPDATE company_settings SET gps_required = true`);
  await h.db.query(readFileSync(new URL('../../db/proposed/099_gps_location_policy.sql', import.meta.url), 'utf8'));
  await regrantAppRole(h);
  await h.db.query(`UPDATE work_locations SET polygon = $2::jsonb WHERE id = $1`, [office, JSON.stringify(POLYGON)]);
  // production runs «enforce»
  assert.equal((await h.call(c.t.owner, 'PATCH', '/attendance/location-policy', { locationPolicyMode: 'enforce', locationMaxAccuracyM: 30 })).status, 200);
});
after(async () => { await h.close(); });

test('the pure rules: only a fresh satellite fix contradicts the Wi-Fi; the scan report', () => {
  assert.equal(wifiDisagreement(null, { acc: 20, distanceM: 1885 }), 'fused_unverified', 'the fused location alone');
  assert.equal(wifiDisagreement({ acc: 12, distanceM: 1885 }, { acc: 20, distanceM: 1885 }), 'gnss');
  assert.equal(wifiDisagreement({ acc: 12, distanceM: 20 }, { acc: 20, distanceM: 1885 }), 'fused_unverified', 'the satellite fix is at the office');
  assert.equal(wifiDisagreement({ acc: 80, distanceM: 1885 }, { acc: 150, distanceM: 1885 }), 'none', 'an imprecise satellite fix contradicts nothing');
  assert.equal(wifiDisagreement(null, { acc: 20, distanceM: 40 }), 'none');
  assert.equal(gnssFixOf({ lat: 30, lng: 29, accuracyM: 10, ageSec: 61 }), null, 'stale');
  assert.equal(gnssFixOf({ lat: 30, lng: 29, accuracyM: 10 }), null, 'no age');
  assert.deepEqual(gnssFixOf({ lat: 30, lng: 29, accuracyM: 10, ageSec: 3 }), { lat: 30, lng: 29, acc: 10, ageS: 3 });
  assert.deepEqual(scanReportOf({ status: 'failed' }), { status: 'failed', heard: null, ageS: null });
  assert.deepEqual(scanReportOf({ fresh: 7, ageSec: 0 }), { status: 'ok', heard: 7, ageS: 0 }, 'an older build (no status)');
  assert.deepEqual(scanReportOf({ fresh: 0, ageSec: 900 }), { status: 'stale', heard: 0, ageS: 900 }, 'an older build, old results');
  assert.deepEqual(scanReportOf(undefined), { status: 'not_reported', heard: null, ageS: null });
});

test('[1] production replay: not connected, router heard loudly, fused location at the 1.9 km phantom → checked in by the Wi-Fi', async () => {
  nextDay();
  // the exact production 1.0.278 body shape (12-05): no satellite fix in it
  const r = await h.call(c.t.e1, 'POST', '/attendance/check-in', body(PHANTOM, 27.2, { ...seen(-59), ...scan('ok', 7, 0) }));
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const ev = await lastEvent(c.ids.e1);
  assert.equal(ev.state, 'accepted');
  const lc = ev.location_check;
  assert.deepEqual(lc.decision, { source: 'wifi_scan', reason: 'office_wifi_fused_location_disagrees', state: 'INSIDE_PROBABLE', qualifiers: ['GNSS_UNAVAILABLE'] });
  assert.equal(lc.wifiVia, 'scan');
  assert.deepEqual([lc.wifi.scan, lc.wifi.scanAgeS, lc.wifi.heard, lc.wifi.officeDetected, lc.wifi.bestRssi, lc.wifi.connected, lc.wifi.conflict, lc.wifi.gnss],
    ['ok', 0, 7, true, -59, false, 'fused_unverified', null]);
  assert.ok(lc.distanceM > 1800, 'the distance is still recorded for the review');
  assert.ok(ev.flags.includes('wifi_gps_disagree') && ev.flags.includes('office_wifi'), JSON.stringify(ev.flags));
  for (const w of await aps()) assert.equal(w.farSeen, undefined, 'the real routers are NOT marked as travelling');
});

test('[2] connected to the office router (fused location at the phantom) → checked in, source = connected', async () => {
  const r = await h.call(c.t.e2, 'POST', '/attendance/check-in', body(PHANTOM, 20, { wifiBssid: ROUTER5, ...scan('ok', 5, 2) }));
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const lc = (await lastEvent(c.ids.e2)).location_check;
  assert.equal(lc.decision.source, 'wifi_connected');
  assert.deepEqual([lc.wifi.connected, lc.wifi.via], [true, 'connected']);
});

test('[3] a fresh scan that does NOT hear the office + the phantom location → refused outside, and the record says why', async () => {
  const r = await h.call(c.t.e3, 'POST', '/attendance/check-in', body(PHANTOM, 20, scan('ok', 7, 0)));
  assert.equal(r.status, 422, JSON.stringify(r.body));
  assert.equal(reason(r), 'outside_office');
  const ev = await lastEvent(c.ids.e3);
  assert.deepEqual([ev.state, ev.refusal], ['refused', 'outside_office']);
  assert.deepEqual(ev.location_check.decision, { source: 'gps', reason: 'outside_office', state: 'OUTSIDE_CONFIRMED', qualifiers: ['GNSS_UNAVAILABLE'] });
  assert.deepEqual([ev.location_check.wifi.scan, ev.location_check.wifi.heard, ev.location_check.wifi.officeDetected], ['ok', 7, false]);
});

test('[4] inaccurate GPS indoors (150 m) + the router heard loudly → checked in by the Wi-Fi', async () => {
  nextDay();
  const r = await h.call(c.t.e1, 'POST', '/attendance/check-in', body({ lat: OFFICE.lat + 0.0009, lng: OFFICE.lng }, 150, { ...seen(-66), ...scan('ok', 8, 1) }));
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.deepEqual((await lastEvent(c.ids.e1)).location_check.decision, { source: 'wifi_scan', reason: 'office_wifi_gps_insufficient', state: 'INSIDE_CONFIRMED', qualifiers: ['GNSS_UNAVAILABLE'] });
});

test('[5] accurate GPS inside the office, no Wi-Fi evidence → checked in by the GPS', async () => {
  const r = await h.call(c.t.e2, 'POST', '/attendance/check-in', body(OFFICE, 6, scan('wifi_off', null, null)));
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const lc = (await lastEvent(c.ids.e2)).location_check;
  assert.deepEqual(lc.decision, { source: 'gps', reason: 'gps_inside', state: 'INSIDE_PROBABLE', qualifiers: ['WIFI_UNAVAILABLE', 'GNSS_UNAVAILABLE'] });
  assert.equal(lc.wifi.scan, 'wifi_off');
});

test('[6] accurate satellite fix far away + the «office» Wi-Fi heard → refused (conflict investigated, AP remembered); fused-only far without Wi-Fi → refused', async () => {
  const FAR = { lat: OFFICE.lat + 0.02, lng: OFFICE.lng };
  const r = await h.call(c.t.e3, 'POST', '/attendance/check-in',
    body(FAR, 15, { ...seen(-50), ...scan('ok', 4, 0), gnss: { ...FAR, accuracyM: 9, ageSec: 2 } }));
  assert.equal(r.status, 422, JSON.stringify(r.body));
  assert.equal(reason(r), 'outside_office');
  const lc = (await lastEvent(c.ids.e3)).location_check;
  assert.equal(lc.wifi.conflict, 'gnss');
  assert.equal(lc.wifi.gnss.accuracyM, 9);
  assert.ok(lc.wifi.gnss.distanceM > 2000);
  // the punch is refused in one transaction: nothing about the access point is kept from a refused punch (as before)
  nextDay();
  const g = await h.call(c.t.e3, 'POST', '/attendance/check-in', body(FAR, 12, scan('ok', 6, 0)));
  assert.equal(g.status, 422);
  assert.equal(reason(g), 'outside_office');
});

test('[7] stale scan results (the router last heard 400 s ago) + the phantom location → not a proof of presence: refused', async () => {
  const r = await h.call(c.t.e1, 'POST', '/attendance/check-in', body(PHANTOM, 20, { ...seen(-55, 400), ...scan('stale', 0, 400) }));
  assert.equal(r.status, 422, JSON.stringify(r.body));
  const lc = (await lastEvent(c.ids.e1)).location_check;
  assert.deepEqual([lc.wifi.scan, lc.wifi.officeDetected, lc.wifi.via], ['stale', false, null]);
});

test('[7b] a stale satellite fix (120 s) cannot contradict a fresh loud router: checked in', async () => {
  const r = await h.call(c.t.e1, 'POST', '/attendance/check-in',
    body(PHANTOM, 20, { ...seen(-55), ...scan('ok', 7, 0), gnss: { ...PHANTOM, accuracyM: 8, ageSec: 120 } }));
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal((await lastEvent(c.ids.e1)).location_check.wifi.gnss, null);
});

test('[7c] the router heard only faintly (−85 dBm) + the phantom location → not enough at a punch: refused', async () => {
  const r = await h.call(c.t.e2, 'POST', '/attendance/check-in', body(PHANTOM, 20, { ...seen(-85), ...scan('ok', 7, 0) }));
  assert.equal(r.status, 422, JSON.stringify(r.body));
  const lc = (await lastEvent(c.ids.e2)).location_check;
  assert.deepEqual([lc.wifi.officeDetected, lc.wifi.bestRssi, lc.wifi.via], [true, -85, null]);
});

test('[8][9] a failed scan / Wi-Fi off is recorded as such — the refusal is the GPS\'s own reason, never «the Wi-Fi says outside»', async () => {
  nextDay();
  const weak = { lat: OFFICE.lat + 0.0009, lng: OFFICE.lng };
  const f = await h.call(c.t.e1, 'POST', '/attendance/check-in', body(weak, 150, scan('failed', null, null)));
  assert.equal(f.status, 422);
  assert.equal(reason(f), 'accuracy_insufficient');
  assert.equal((await lastEvent(c.ids.e1)).location_check.wifi.scan, 'failed');
  later();
  const o = await h.call(c.t.e1, 'POST', '/attendance/check-in', body(weak, 150, scan('wifi_off', null, null)));
  assert.equal(o.status, 422);
  assert.equal(reason(o), 'accuracy_insufficient');
  assert.equal((await lastEvent(c.ids.e1)).location_check.wifi.scan, 'wifi_off');
  // the same employee inside with a good fix and a failed scan: accepted — the scan failure never blocks
  later();
  const ok = await h.call(c.t.e1, 'POST', '/attendance/check-in', body(OFFICE, 8, scan('failed', null, null)));
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
});

test('[10] no location permission: the phone sends no location → «location required», nothing about Wi-Fi decides', async () => {
  const r = await h.call(c.t.e2, 'POST', '/attendance/check-in', { deviceTime: h.now.value.toISOString(), ...seen(-55), ...scan('no_permission', null, null) });
  assert.equal(r.status, 400, JSON.stringify(r.body));
  assert.equal(reason(r), 'location_required');
});

test('the shift follow-up uses the same rule: the phantom location + the loud router = inside, routers not marked; a satellite fix far = conflict', async () => {
  // e1 is checked in today ([8][9])
  at(`2026-03-${String(day).padStart(2, '0')}T08:00:00Z`);
  const p = await h.call(c.t.e1, 'POST', '/tracking/ping', { ...PHANTOM, accuracyM: 20, platform: 'android', ...seen(-55), wifiScan: { fresh: 7, ageSec: 14 } });
  assert.equal(p.status, 200, JSON.stringify(p.body));
  assert.deepEqual([p.body.inside, p.body.presence, p.body.wifi], [true, 'inside_confirmed', 'strong']);
  assert.equal(p.body.evidenceWhy, 'office_wifi_scan:fused_far');
  for (const w of await aps()) assert.equal(w.farSeen, undefined);
  at(`2026-03-${String(day).padStart(2, '0')}T08:10:00Z`);
  const FAR = { lat: OFFICE.lat + 0.02, lng: OFFICE.lng };
  const q = await h.call(c.t.e1, 'POST', '/tracking/ping', { ...FAR, accuracyM: 10, platform: 'android', ...seen(-55),
    wifiScan: { fresh: 7, ageSec: 0 }, gnss: { ...FAR, accuracyM: 10, ageSec: 1 } });
  assert.equal(q.status, 200);
  assert.equal(q.body.wifi, 'conflict');
  assert.equal((await aps()).find((w) => w.bssid === ROUTER).farSeen.length, 1, 'only an independent satellite fix marks it');
  // the ping row keeps its diagnosis and never a BSSID
  const rows = (await h.db.query(`SELECT to_jsonb(t) AS r FROM tracking_pings t WHERE employee_id = $1 ORDER BY at`, [c.ids.e1])).rows.map((x) => x.r);
  for (const r of rows) for (const v of Object.values(r)) if (typeof v === 'string') assert.ok(!/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(v));
});

test('a try the phone stopped itself keeps the scan\'s fate, the office signal and whether a satellite fix was there', async () => {
  later(30);
  const r = await h.call(c.t.e2, 'POST', '/attendance/attempts', { step: 'check_in', state: 'outside', ...PHANTOM, accuracyM: 20,
    distanceM: 1885, wifiHeard: true, wifiScan: { status: 'ok', fresh: 7, ageSec: 0 }, wifiBestRssi: -59, gnss: false });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const ev = (await h.db.query(`SELECT flags FROM attendance_events WHERE employee_id = $1 AND refusal = 'phone_outside' ORDER BY server_received_at DESC LIMIT 1`, [c.ids.e2])).rows[0];
  for (const f of ['office_wifi_heard', 'wifi_scan_ok', 'wifi_rssi_-59', 'distance_1885m']) assert.ok(ev.flags.includes(f), f);
  assert.ok(!ev.flags.includes('gnss_fix'));
});

test('privacy: no punch evidence stores a BSSID or a network name', async () => {
  const rows = (await h.db.query(`SELECT location_check::text AS t, flags::text AS f FROM attendance_events`)).rows;
  for (const r of rows) {
    assert.ok(!/([0-9a-f]{2}:){5}[0-9a-f]{2}/.test(r.t ?? ''), 'no address in location_check');
    assert.ok(!(r.t ?? '').includes('OFFICE NET'), 'no network name');
  }
});
