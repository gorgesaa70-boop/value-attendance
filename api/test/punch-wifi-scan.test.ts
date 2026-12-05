// 2026-12-02: at a punch the office Wi-Fi heard LOUDLY in the phone's fresh scan covers a weak / bounced indoor GPS fix
// (as being connected to it did) — never a fake one; a faint or stale scan does not. A try the phone stopped itself is
// recorded on the evidence list. A computer / a browser does not feed the shift follow-up; a phone's app version is kept.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { harness, cast, regrantAppRole, type Harness } from './helpers.ts';
import { appUserAgent, appVersionOf, notAPhone, versionFromUserAgent } from '../src/lib/client-platform.ts';

let h: Harness; let c: Awaited<ReturnType<typeof cast>>; let office: string;
const OFFICE = { lat: 30.0286, lng: 31.4085 };
const NET = { lat: 30.031051, lng: 31.4085 }; // ~270 m: where a bounced indoor fix lands
const AP = 'a4:2b:b0:11:22:33';
const at = (iso: string) => { h.now.value = new Date(iso); };
const fix = (p: { lat: number; lng: number }, acc: number, extra: Record<string, unknown> = {}) => ({ ...p, accuracyM: acc,
  fixAt: new Date(h.now.value.getTime() - 3000).toISOString(), deviceTime: h.now.value.toISOString(), locationSchema: 3,
  mocked: false, mockDetection: 'clean', ...extra });
const heard = (rssi: number, ageSec = 5) => ({ wifiSeen: [{ bssid: AP, rssi, ageSec }] });

before(async () => {
  h = await harness('2026-03-11T07:00:00Z'); c = await cast(h);
  office = (await h.db.query(`INSERT INTO work_locations (name, lat, lng, radius_m) VALUES ('المكتب', $1, $2, 30) RETURNING id`, [OFFICE.lat, OFFICE.lng])).rows[0].id;
  await h.call(c.t.owner, 'PATCH', '/settings', { trackingEnabled: true, trackingStaleMinutes: 0, awayMarginM: 50, checkinReminderMinutes: 0 });
  assert.equal((await h.call(c.t.owner, 'PATCH', `/work-locations/${office}`, { wifi: [{ bssid: AP, ssid: 'VALUE GROUP' }] })).status, 200);
  await h.db.query(`UPDATE company_settings SET gps_required = true`);
  await h.db.query(readFileSync(new URL('../../db/proposed/099_gps_location_policy.sql', import.meta.url), 'utf8'));
  await regrantAppRole(h);
  assert.equal((await h.call(c.t.owner, 'PATCH', '/attendance/location-policy', { locationPolicyMode: 'enforce', locationMaxAccuracyM: 30 })).status, 200);
});
after(async () => { await h.close(); });

test('the pure rules: not a phone, the app version', () => {
  assert.equal(notAPhone({ label: 'كمبيوتر DESKTOP-1 (Windows)', browser: false, platform: undefined }), true);
  assert.equal(notAPhone({ label: 'متصفح chrome (Win32)', browser: false, platform: undefined }), true);
  assert.equal(notAPhone({ label: 'Redmi 2409', browser: true, platform: undefined }), true, 'a browser Origin');
  assert.equal(notAPhone({ label: null, browser: false, platform: 'windows' }), true);
  assert.equal(notAPhone({ label: 'OPPO CPH2565', browser: false, platform: 'android' }), false);
  assert.equal(notAPhone({ label: null, browser: false, platform: undefined }), false, 'an older phone app');
  assert.deepEqual(['1.0.257+257', '1.0.257', 'x', '1.0', 42].map(appVersionOf), ['1.0.257+257', '1.0.257', null, null, null]);
  assert.equal(versionFromUserAgent(appUserAgent('1.0.257+257')), '1.0.257+257');
  assert.equal(versionFromUserAgent('Dart/3.5 (dart:io)'), null);
});

test('check-in: the office Wi-Fi heard loudly covers a bounced indoor fix; faint, stale or with a fake location it does not', async () => {
  at('2026-03-11T08:05:00Z');
  assert.equal((await h.call(c.t.e2, 'POST', '/attendance/check-in', fix(NET, 60, heard(-82)))).status, 422, 'faint: refused');
  assert.equal((await h.call(c.t.e2, 'POST', '/attendance/check-in', fix(NET, 60, heard(-50, 900)))).status, 422, 'a 15-minute-old scan: refused');
  assert.equal((await h.call(c.t.e2, 'POST', '/attendance/check-in', fix(OFFICE, 10, { ...heard(-45), mocked: true, mockDetection: 'mocked' }))).status, 422, 'fake: refused');
  assert.equal((await h.call(c.t.e2, 'POST', '/attendance/check-in', fix(NET, 60, { wifiSeen: [{ bssid: '11:22:33:44:55:66', rssi: -40, ageSec: 2 }] }))).status, 422,
    'a neighbour\'s network: refused');
  const okIn = await h.call(c.t.e2, 'POST', '/attendance/check-in', fix(NET, 60, heard(-58)));
  assert.equal(okIn.status, 201, JSON.stringify(okIn.body));
  const ev = (await h.db.query(`SELECT flags, location_check FROM attendance_events WHERE employee_id = $1 AND state = 'accepted' ORDER BY server_received_at DESC LIMIT 1`, [c.ids.e2])).rows[0];
  assert.ok(ev.flags.includes('office_wifi'));
  assert.deepEqual([ev.location_check.wifiOffice, ev.location_check.wifiVia], ['المكتب', 'scan']);
});

test('2026-12-03: the office Wi-Fi never covers a precise SATELLITE fix far away (an access point that travels — a phone hotspot)', async () => {
  at('2026-03-11T08:05:30Z');
  const FAR = { lat: OFFICE.lat + 0.0171, lng: OFFICE.lng }; // ~1.9 km
  // 2026-12-05: the contradiction is the phone's own fresh GNSS fix (the fused location indoors comes from the Wi-Fi)
  const r = await h.call(c.t.e3, 'POST', '/attendance/check-in', fix(FAR, 20, { ...heard(-45), gnss: { ...FAR, accuracyM: 12, ageSec: 4 } }));
  assert.equal(r.status, 422, JSON.stringify(r.body));
  assert.equal(r.body.error?.details?.reason ?? r.body.details?.reason ?? 'outside_office', 'outside_office');
});

test('a try the phone stopped itself is on the evidence list (recording only)', async () => {
  at('2026-03-11T08:06:00Z');
  const r = await h.call(c.t.e3, 'POST', '/attendance/attempts', { step: 'check_in', state: 'outside', ...NET, accuracyM: 60, distanceM: 120, wifiHeard: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.recorded, true);
  const ev = (await h.db.query(`SELECT state, refusal, flags, accuracy_m FROM attendance_events WHERE employee_id = $1 ORDER BY server_received_at DESC LIMIT 1`, [c.ids.e3])).rows[0];
  assert.deepEqual([ev.state, ev.refusal, Number(ev.accuracy_m)], ['refused', 'phone_outside', 60]);
  for (const f of ['phone_check', 'office_wifi_heard', 'distance_120m']) assert.ok(ev.flags.includes(f), f);
  assert.equal((await h.db.query(`SELECT count(*)::int AS n FROM attendance WHERE employee_id = $1`, [c.ids.e3])).rows[0].n, 0, 'no attendance');
  assert.equal((await h.call(c.t.e3, 'POST', '/attendance/attempts', { step: 'lunch', state: 'outside' })).status, 400);
});

test('the shift follow-up: a computer / a browser is not followed; a phone\'s app version is kept', async () => {
  at('2026-03-11T08:10:00Z');
  assert.equal((await h.call(c.t.e1, 'POST', '/attendance/check-in', fix(NET, 60, heard(-60)))).status, 201);
  at('2026-03-11T08:12:00Z');
  const pc = await h.call(c.t.e1, 'POST', '/tracking/ping', { ...NET, accuracyM: 300, platform: 'windows' });
  assert.equal(pc.status, 200, JSON.stringify(pc.body));
  assert.deepEqual([pc.body.tracking, pc.body.reason], [false, 'not_a_phone']);
  assert.equal((await h.db.query(`SELECT count(*)::int AS n FROM tracking_pings WHERE employee_id = $1`, [c.ids.e1])).rows[0].n, 0, 'nothing kept');
  const phone = await h.call(c.t.e1, 'POST', '/tracking/ping', { ...OFFICE, accuracyM: 10, platform: 'android', app: '1.0.257+257' });
  assert.equal(phone.status, 200, JSON.stringify(phone.body));
  assert.notEqual(phone.body.tracking, false);
  const ua = (await h.db.query(`SELECT s.user_agent FROM sessions s WHERE s.employee_id = $1 ORDER BY s.last_seen_at DESC NULLS LAST LIMIT 1`, [c.ids.e1])).rows[0].user_agent;
  assert.equal(ua, 'VALUNIVO/1.0.257+257 android');
});
