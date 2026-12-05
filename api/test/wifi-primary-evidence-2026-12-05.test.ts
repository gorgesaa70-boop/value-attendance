// 2026-12-05 — the registered office Wi-Fi BSSID is the primary attendance evidence, the location fix the second.
// One reading of the evidence (attendanceState) for the punch and the background follow-up:
//   INSIDE_CONFIRMED / INSIDE_PROBABLE / OUTSIDE_CONFIRMED / LOCATION_UNCERTAIN / WIFI_UNAVAILABLE / REVIEW_REQUIRED,
//   with GNSS_UNAVAILABLE / WIFI_UNAVAILABLE as qualifiers. It labels the evidence; what is accepted is unchanged.
// Matching is by BSSID only (never the network name); only registered access points count; a failed / stale / off scan
// is never evidence of being outside; one employee alone never untrusts an access point for everybody.
// Real HTTP API on a real PostgreSQL database. Fictional coordinates, addresses and network names only.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { harness, cast, regrantAppRole, type Harness } from './helpers.ts';
import { attendanceState, observerTag, type StateEvidence } from '../src/lib/office-wifi.ts';

let h: Harness; let c: Awaited<ReturnType<typeof cast>>; let office: string;
const OFFICE = { lat: 30.0286, lng: 31.4085 };
const NEAR = { lat: OFFICE.lat + 0.0009, lng: OFFICE.lng }; // ~100 m: an imprecise indoor fix
const PHANTOM = { lat: 30.0437, lng: 31.3992 };            // ~1.9 km: the network location's idea of the routers
const HOME = { lat: 30.0736, lng: 31.4085 };               // ~5 km
const AP1 = 'a4:2b:b0:11:22:33', AP2 = 'a4:2b:b0:11:22:34', MESH = 'a4:2b:b0:11:22:35';
const NEIGHBOUR = '5c:aa:bb:cc:dd:ee';
const at = (iso: string) => { h.now.value = new Date(iso); };
const body = (p: { lat: number; lng: number }, acc: number, extra: Record<string, unknown> = {}) => ({ ...p, accuracyM: acc,
  fixAt: new Date(h.now.value.getTime() - 2000).toISOString(), deviceTime: h.now.value.toISOString(), locationSchema: 3,
  fixSamples: 3, fixSpreadM: 2, fixStable: true, mocked: false, mockDetection: 'clean', ...extra });
const scan = (status: string, fresh: number | null = 6, ageSec: number | null = 0) =>
  ({ wifiScan: { status, ...(fresh === null ? {} : { fresh }), ...(ageSec === null ? {} : { ageSec }) } });
const lastEvent = async (emp: string, step = 'check_in') => (await h.db.query(`SELECT state, refusal, flags, location_check FROM attendance_events
  WHERE employee_id = $1 AND step = $2 ORDER BY server_received_at DESC LIMIT 1`, [emp, step])).rows[0];
const reason = (r: { body: any }) => r.body?.error?.details?.reason;
let day = 9;
const nextDay = () => {
  do day++; while ([5, 6].includes(new Date(`2026-03-${String(day).padStart(2, '0')}T12:00:00Z`).getUTCDay()));
  at(`2026-03-${String(day).padStart(2, '0')}T07:05:00Z`);
};
const later = (s = 5) => { h.now.value = new Date(h.now.value.getTime() + s * 1000); };
const checkIn = async (who: 'e1' | 'e2' | 'e3', b: Record<string, unknown>) => {
  later();
  const r = await h.call(c.t[who], 'POST', '/attendance/check-in', b);
  const ev = await lastEvent(c.ids[who]);
  return { r, ev, lc: ev?.location_check, d: ev?.location_check?.decision };
};

before(async () => {
  h = await harness('2026-03-09T07:00:00Z'); c = await cast(h);
  office = (await h.db.query(`INSERT INTO work_locations (name, lat, lng, radius_m) VALUES ('O', $1, $2, 32) RETURNING id`, [OFFICE.lat, OFFICE.lng])).rows[0].id;
  await h.call(c.t.owner, 'PATCH', '/settings', { trackingEnabled: true, trackingStaleMinutes: 0, awayMarginM: 50, checkinReminderMinutes: 0 });
  // three registered access points: two radios of one router and a mesh node
  assert.equal((await h.call(c.t.owner, 'PATCH', `/work-locations/${office}`,
    { wifi: [{ bssid: AP1, ssid: 'OFFICE NET' }, { bssid: AP2, ssid: 'OFFICE NET' }, { bssid: MESH, ssid: 'OFFICE NET' }] })).status, 200);
  await h.db.query(`UPDATE company_settings SET gps_required = true`);
  await h.db.query(readFileSync(new URL('../../db/proposed/099_gps_location_policy.sql', import.meta.url), 'utf8'));
  await regrantAppRole(h);
  assert.equal((await h.call(c.t.owner, 'PATCH', '/attendance/location-policy', { locationPolicyMode: 'enforce', locationMaxAccuracyM: 30 })).status, 200);
});
after(async () => { await h.close(); });

// ------------------------------------------------------------------------------------------- the matrix on its own
test('decision matrix (pure): Wi-Fi first, GNSS second, never «outside» from a missing scan', () => {
  const e = (x: Partial<StateEvidence>): StateEvidence => ({ mocked: false, conflict: 'none', wifi: null, scan: 'ok', gnss: null, gps: null, ...x });
  const st = (x: Partial<StateEvidence>) => attendanceState(e(x));
  assert.deepEqual(st({ wifi: 'connected', scan: 'failed' }), { state: 'INSIDE_CONFIRMED', qualifiers: ['GNSS_UNAVAILABLE'] }, 'connected: a failed scan is irrelevant');
  assert.equal(st({ wifi: 'strong', gps: 'outside' }).state, 'INSIDE_CONFIRMED', 'loud office BSSID, the fused location imprecise / near');
  assert.equal(st({ wifi: 'strong', conflict: 'fused_unverified' }).state, 'INSIDE_PROBABLE', 'the fused location far, no GNSS to settle it');
  assert.equal(st({ wifi: 'strong', conflict: 'fused_unverified', gnss: { acc: 8, distanceM: 3 } }).state, 'INSIDE_CONFIRMED', 'a GNSS fix in the office settles it');
  assert.equal(st({ wifi: 'strong', conflict: 'fused_unverified', gnss: { acc: 80, distanceM: 1800 } }).state, 'INSIDE_PROBABLE', 'an imprecise GNSS fix settles nothing');
  assert.equal(st({ wifi: null, conflict: 'gnss', gnss: { acc: 9, distanceM: 1800 }, gps: 'outside' }).state, 'REVIEW_REQUIRED', 'Wi-Fi vs a genuine distant fix');
  assert.equal(st({ mocked: true, wifi: 'strong' }).state, 'REVIEW_REQUIRED');
  assert.equal(st({ gps: 'inside', scan: 'wifi_off' }).state, 'INSIDE_PROBABLE', 'GPS alone: never «confirmed»');
  assert.equal(st({ wifi: 'weak', gps: 'outside' }).state, 'LOCATION_UNCERTAIN', 'heard faintly: near, not proof either way');
  for (const s of ['failed', 'stale', 'wifi_off', 'no_permission', 'location_off', 'unavailable', 'not_reported']) {
    assert.equal(st({ scan: s, gps: 'outside' }).state, 'WIFI_UNAVAILABLE', `${s} is never «outside confirmed»`);
    assert.ok(st({ scan: s, gps: 'inside' }).qualifiers.includes('WIFI_UNAVAILABLE'));
  }
  assert.equal(st({ scan: 'ok', gps: 'outside' }).state, 'OUTSIDE_CONFIRMED', 'a working scan without the office + a precise fix outside');
  assert.equal(st({ scan: 'ok', gps: 'uncertain' }).state, 'LOCATION_UNCERTAIN');
  assert.deepEqual(st({ wifi: 'strong', gnss: { acc: 5, distanceM: 0 } }).qualifiers, [], 'GNSS present: no qualifier');
});

// ------------------------------------------------------------------------------------------- the punch, end to end
test('[1] mobile data (not connected), office BSSID heard loudly → accepted INSIDE_CONFIRMED; the office-AP count is kept', async () => {
  nextDay();
  const { r, lc, d } = await checkIn('e1', body(NEAR, 120, { wifiSeen: [{ bssid: AP1, rssi: -62, ageSec: 1 }], ...scan('ok', 5, 1) }));
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.deepEqual([d.source, d.state, lc.wifi.officeAps, lc.wifi.connected], ['wifi_scan', 'INSIDE_CONFIRMED', 1, false]);
});

test('[2] connected to the office Wi-Fi → INSIDE_CONFIRMED by the connected BSSID', async () => {
  const { r, d } = await checkIn('e2', body(NEAR, 120, { wifiBssid: AP2.toUpperCase(), ...scan('ok', 3, 2) }));
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.deepEqual([d.source, d.state], ['wifi_connected', 'INSIDE_CONFIRMED']);
});

test('[3] several registered BSSIDs (two radios + a mesh node) → counted, the strongest kept', async () => {
  const { r, lc } = await checkIn('e3', body(NEAR, 120, { ...scan('ok', 9, 0),
    wifiSeen: [{ bssid: AP1, rssi: -71, ageSec: 0 }, { bssid: AP2, rssi: -58, ageSec: 0 }, { bssid: MESH, rssi: -80, ageSec: 0 }] }));
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.deepEqual([lc.wifi.officeAps, lc.wifi.bestRssi], [3, -58]);
});

test('[4] only an unregistered BSSID (a neighbour) → no office evidence: the GPS decides; the neighbour is not stored', async () => {
  nextDay();
  const { r, ev, lc, d } = await checkIn('e1', body(PHANTOM, 20, { wifiSeen: [{ bssid: NEIGHBOUR, rssi: -40, ageSec: 0 }], ...scan('ok', 6, 0) }));
  assert.equal(r.status, 422);
  assert.equal(reason(r), 'outside_office');
  assert.deepEqual([lc.wifi.officeDetected, lc.wifi.officeAps, d.state], [false, 0, 'OUTSIDE_CONFIRMED']);
  assert.ok(!JSON.stringify(ev).includes('cc:dd:ee'), 'never a neighbour network');
});

test('[5] the network NAME matches but the BSSID does not → nothing (matching is by BSSID only)', async () => {
  later(60);
  const { r, lc } = await checkIn('e1', body(PHANTOM, 20, { wifiSsid: 'OFFICE NET', wifiBssid: NEIGHBOUR,
    wifiSeen: [{ bssid: NEIGHBOUR, ssid: 'OFFICE NET', rssi: -40, ageSec: 0 }], ...scan('ok', 6, 0) }));
  assert.equal(r.status, 422);
  assert.deepEqual([lc.wifi.officeDetected, lc.wifi.connected], [false, false]);
});

test('[6] the BSSID matches, the name is hidden / different → counted', async () => {
  later(60);
  const { r, d } = await checkIn('e1', body(NEAR, 120, { wifiSsid: '', wifiSeen: [{ bssid: AP1, ssid: '', rssi: -60, ageSec: 0 }], ...scan('ok', 4, 0) }));
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(d.state, 'INSIDE_CONFIRMED');
  later(60);
  const x = await checkIn('e2', body(NEAR, 120, { wifiSsid: 'SOMETHING ELSE', wifiBssid: AP1, ...scan('ok', 4, 0) }));
  assert.equal(x.r.status, 201, JSON.stringify(x.r.body));
});

test('[7][16] fresh vs stale scan; a long selfie step (the phone re-ages its evidence): 170 s counts, 190 s does not', async () => {
  nextDay();
  const fresh = await checkIn('e1', body(NEAR, 120, { wifiSeen: [{ bssid: AP1, rssi: -60, ageSec: 170 }], ...scan('ok', 4, 170) }));
  assert.equal(fresh.r.status, 201, JSON.stringify(fresh.r.body));
  const stale = await checkIn('e2', body(PHANTOM, 20, { wifiSeen: [{ bssid: AP1, rssi: -60, ageSec: 190 }], ...scan('stale', 0, 190) }));
  assert.equal(stale.r.status, 422);
  assert.deepEqual([stale.lc.wifi.officeDetected, stale.d.state], [false, 'WIFI_UNAVAILABLE'], 'a stale scan proves nothing — not «outside»');
  // the GPS-provider fix aged past 60 s during the selfie: ignored (never a conflict)
  const gnssOld = await checkIn('e3', body(PHANTOM, 20, { wifiSeen: [{ bssid: AP1, rssi: -55, ageSec: 5 }], ...scan('ok', 4, 5),
    gnss: { ...HOME, accuracyM: 8, ageSec: 75 } }));
  assert.equal(gnssOld.r.status, 201, JSON.stringify(gnssOld.r.body));
  assert.equal(gnssOld.lc.wifi.gnss, null);
});

test('[8][9][10] Wi-Fi off / permission denied / Location Services off → WIFI_UNAVAILABLE, the GPS\'s own reason; never «outside by Wi-Fi»', async () => {
  for (const s of ['wifi_off', 'no_permission', 'location_off']) {
    nextDay();
    const far = await checkIn('e1', body(PHANTOM, 20, scan(s, null, null)));
    assert.equal(far.r.status, 422, s);
    assert.equal(far.d.state, 'WIFI_UNAVAILABLE', s);
    assert.equal(far.d.source, 'gps', s);
    const inside = await checkIn('e2', body(OFFICE, 6, scan(s, null, null)));
    assert.equal(inside.r.status, 201, `${s}: an accurate GPS inside still works`);
    assert.deepEqual([inside.d.state, inside.d.qualifiers.includes('WIFI_UNAVAILABLE')], ['INSIDE_PROBABLE', true], s);
  }
  // Location Services off entirely: the phone has no fix to send → «location required», as before
  const r = await h.call(c.t.e3, 'POST', '/attendance/check-in', { ...scan('location_off', null, null) });
  assert.equal(reason(r), 'location_required');
});

test('[11][12] no GNSS fix while the office BSSID is loud; the fused location at a distant point → accepted, INSIDE_PROBABLE + GNSS_UNAVAILABLE, flagged', async () => {
  nextDay();
  const { r, ev, d } = await checkIn('e1', body(PHANTOM, 20, { wifiSeen: [{ bssid: AP1, rssi: -59, ageSec: 0 }], ...scan('ok', 7, 0) }));
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.deepEqual([d.state, d.qualifiers], ['INSIDE_PROBABLE', ['GNSS_UNAVAILABLE']]);
  assert.ok(ev.flags.includes('wifi_gps_disagree'), 'kept for review — not silently «confirmed»');
  // the same with a GPS-provider fix in the office → confirmed
  const g = await checkIn('e2', body(PHANTOM, 20, { wifiSeen: [{ bssid: AP1, rssi: -59, ageSec: 0 }], ...scan('ok', 7, 0), gnss: { ...OFFICE, accuracyM: 7, ageSec: 2 } }));
  assert.equal(g.r.status, 201);
  assert.deepEqual([g.d.state, g.d.qualifiers], ['INSIDE_CONFIRMED', []]);
});

test('[13] a genuine, fresh, precise distant GNSS fix + the office BSSID → REVIEW_REQUIRED, refused; the AP is not untrusted by a refused punch', async () => {
  const before = JSON.stringify((await h.db.query(`SELECT wifi_networks FROM work_locations WHERE id = $1`, [office])).rows[0].wifi_networks);
  const { r, ev, d } = await checkIn('e3', body(HOME, 10, { wifiSeen: [{ bssid: AP1, rssi: -50, ageSec: 0 }], ...scan('ok', 4, 0), gnss: { ...HOME, accuracyM: 9, ageSec: 2 } }));
  assert.equal(r.status, 422);
  assert.equal(d.state, 'REVIEW_REQUIRED');
  assert.ok(ev.flags.includes('wifi_gnss_conflict'));
  assert.equal(JSON.stringify((await h.db.query(`SELECT wifi_networks FROM work_locations WHERE id = $1`, [office])).rows[0].wifi_networks), before);
});

test('[14] a cloned / travelling AP: one employee, many sightings → still trusted; a second employee on another occasion → untrusted; admin re-trusts', async () => {
  nextDay();
  for (const who of ['e1', 'e2'] as const) assert.equal((await checkIn(who, body(OFFICE, 6, scan('ok')))).r.status, 201);
  const farPing = (who: 'e1' | 'e2') => h.call(c.t[who], 'POST', '/tracking/ping', { ...HOME, accuracyM: 10, platform: 'android',
    wifiSeen: [{ bssid: MESH, rssi: -50, ageSec: 0 }], wifiScan: { status: 'ok', fresh: 3, ageSec: 0 }, gnss: { ...HOME, accuracyM: 8, ageSec: 2 } });
  const trusted = async () => (await h.call(c.t.e3, 'GET', '/tracking/config')).body.offices[0].wifi as string[];
  for (const m of [0, 40, 80, 120]) {
    h.now.value = new Date(new Date(`2026-03-${String(day).padStart(2, '0')}T08:00:00Z`).getTime() + m * 60_000);
    const p = await farPing('e1');
    assert.deepEqual([p.body.wifi, p.body.attendanceState], ['conflict', 'REVIEW_REQUIRED']);
  }
  assert.ok((await trusted()).includes(MESH), 'one employee alone never untrusts it for everybody');
  h.now.value = new Date(`2026-03-${String(day).padStart(2, '0')}T10:40:00Z`);
  await farPing('e2');
  assert.ok(!(await trusted()).includes(MESH), 'two different employees, separate occasions → it travels');
  const audit = (await h.db.query(`SELECT action, after FROM audit_log WHERE action LIKE 'office_wifi.%' ORDER BY at`)).rows;
  assert.equal(audit.filter((x) => x.action === 'office_wifi.far_seen').length, 5);
  assert.deepEqual(audit.filter((x) => x.action === 'office_wifi.moving').map((x) => x.after.bssids), [[MESH]]);
  const seen = (await h.db.query(`SELECT w FROM work_locations, jsonb_array_elements(wifi_networks) w WHERE id = $1 AND w->>'bssid' = $2`, [office, MESH])).rows[0].w.farSeen;
  const key = String((await h.db.query(`SELECT media_secret FROM company_settings`)).rows[0].media_secret);
  assert.deepEqual(new Set(seen.map((x: any) => x.by)), new Set([observerTag(c.ids.e1, key), observerTag(c.ids.e2, key)]));
  assert.notEqual(observerTag(c.ids.e1, key), observerTag(c.ids.e1, 'another-key'), 'keyed: not recomputable from the id alone');
  assert.ok(!JSON.stringify(seen).includes(c.ids.e1), 'never the employee id itself');
  // the admin re-trusts it (audit trail kept)
  assert.equal((await h.call(c.t.owner, 'PATCH', `/work-locations/${office}`, { wifi: [{ bssid: AP1, ssid: 'OFFICE NET' }, { bssid: AP2, ssid: 'OFFICE NET' },
    { bssid: MESH, ssid: 'OFFICE NET', trusted: true }] })).status, 200);
  assert.ok((await trusted()).includes(MESH));
  assert.ok((await h.db.query(`SELECT 1 FROM audit_log WHERE action = 'location.update'`)).rows.length > 0);
});

test('[15 — server half] background ping, screen off: a stale scan → WIFI_UNAVAILABLE, never an exit; the office heard (fused far, no GNSS) → inside, INSIDE_PROBABLE', async () => {
  nextDay();
  assert.equal((await checkIn('e3', body(OFFICE, 6, scan('ok')))).r.status, 201);
  at(`2026-03-${String(day).padStart(2, '0')}T09:00:00Z`);
  const off = await h.call(c.t.e3, 'POST', '/tracking/ping', { ...NEAR, accuracyM: 150, platform: 'android', wifiScan: { status: 'stale', fresh: 0, ageSec: 683 } });
  assert.deepEqual([off.body.inside, off.body.attendanceState, off.body.officeAps], [null, 'WIFI_UNAVAILABLE', 0]);
  assert.notEqual(off.body.state, false, 'never an exit');
  at(`2026-03-${String(day).padStart(2, '0')}T09:10:00Z`);
  const on = await h.call(c.t.e3, 'POST', '/tracking/ping', { ...PHANTOM, accuracyM: 20, platform: 'android',
    wifiSeen: [{ bssid: AP1, rssi: -60, ageSec: 3 }, { bssid: AP2, rssi: -66, ageSec: 3 }], wifiScan: { status: 'ok', fresh: 8, ageSec: 3 } });
  assert.deepEqual([on.body.inside, on.body.state, on.body.attendanceState, on.body.stateQualifiers, on.body.officeAps], [true, true, 'INSIDE_PROBABLE', ['GNSS_UNAVAILABLE'], 2]);
});

test('check-out: the office never decides it — the record no longer credits the Wi-Fi', async () => {
  at(`2026-03-${String(day).padStart(2, '0')}T15:00:00Z`);
  const r = await h.call(c.t.e3, 'POST', '/attendance/check-out', body(HOME, 10, { wifiSeen: [{ bssid: AP1, rssi: -55, ageSec: 0 }], ...scan('ok', 4, 0) }));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const d = (await lastEvent(c.ids.e3, 'check_out')).location_check.decision;
  assert.deepEqual([d.source, d.reason], ['gps', 'location_recorded']);
});
