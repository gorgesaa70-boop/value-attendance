// 2026-12-03 — Wi-Fi first, the GPS second, and the two checked against each other.
// Production 12-02 / 12-03: phones were «inside» by an office access point while a precise GPS fix (27–49 m) put them
// 1.9 km away — on three days, three people. The access point (a locally administered address) travels with
// someone: a phone hotspot. A fixed office router is never heard 300 m away.
//  • a precise fix far from the office contradicts the Wi-Fi: the Wi-Fi is not believed for that reading;
//  • heard far away on two separate occasions (≥ 30 min apart, within 14 days) BY TWO DIFFERENT EMPLOYEES (2026-12-05)
//    = it moves: it stops counting as the office everywhere (follow-up, punch, the phone's own list) until the admin
//    trusts it again; one employee alone (their own hotspot, a faulty phone) never untrusts it for everybody;
//  • a missing / stale scan is never an exit; the answer says what the Wi-Fi side knew and the phone's presence state.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { harness, cast, type Harness } from './helpers.ts';
import { mergeWifi, movingAp, wifiConflict, wifiSide, localMac, trustedBssids } from '../src/lib/office-wifi.ts';
import { presenceOf } from '../src/modules/tracking.ts';

let h: Harness; let c: Awaited<ReturnType<typeof cast>>; let office: string;
const OFFICE = { lat: 30.0286, lng: 31.4085 };
const FAR = { lat: 30.0457, lng: 31.4085 }; // ~1.9 km north
const ROUTER = 'a4:2b:b0:aa:bb:cc', HOTSPOT = '02:11:22:33:44:55'; // fictional
const at = (iso: string) => { h.now.value = new Date(iso); };
let k = 0;
const far = (acc: number) => ({ lat: FAR.lat + 0.00001 * ++k, lng: FAR.lng, accuracyM: acc });
// 2026-12-05: a contradiction needs the phone's own fresh satellite fix (the fused location indoors comes from the Wi-Fi)
const farGnss = (acc: number) => { const p = far(acc); return { ...p, gnss: { lat: p.lat, lng: p.lng, accuracyM: acc, ageSec: 3 } }; };
const ping = async (body: Record<string, unknown>, who: 'e1' | 'e2' = 'e1') => {
  const r = await h.call(c.t[who], 'POST', '/tracking/ping', body);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
};
const loud = (bssid: string) => [{ bssid, rssi: -55, ageSec: 6 }];
const aps = async () => (await h.db.query(`SELECT wifi_networks FROM work_locations WHERE id = $1`, [office])).rows[0].wifi_networks as any[];

before(async () => {
  h = await harness('2026-03-10T08:00:00Z'); c = await cast(h);
  office = (await h.db.query(`INSERT INTO work_locations (name, lat, lng, radius_m) VALUES ('المكتب', $1, $2, 32) RETURNING id`, [OFFICE.lat, OFFICE.lng])).rows[0].id;
  await h.call(c.t.owner, 'PATCH', '/settings', { trackingEnabled: true, trackingStaleMinutes: 0, awayMarginM: 50, checkinReminderMinutes: 0 });
  assert.equal((await h.call(c.t.owner, 'PATCH', `/work-locations/${office}`,
    { wifi: [{ bssid: ROUTER, ssid: 'OFFICE NET' }, { bssid: HOTSPOT, ssid: 'HOTSPOT X' }] })).status, 200);
  at('2026-03-10T08:05:00Z');
  assert.equal((await h.call(c.t.e1, 'POST', '/attendance/check-in', {})).status, 201);
  assert.equal((await h.call(c.t.e2, 'POST', '/attendance/check-in', {})).status, 201);
});
after(async () => { await h.close(); });

test('the rules on their own', () => {
  assert.equal(wifiConflict(30, 1900), true);
  assert.equal(wifiConflict(49, 349), true);
  assert.equal(wifiConflict(49, 348), false, '300 m + its accuracy');
  assert.equal(wifiConflict(120, 1900), false, 'an imprecise fix contradicts nothing');
  assert.equal(wifiConflict(null, 1900), false);
  const now = new Date('2026-03-10T12:00:00Z');
  const A = (at: string) => ({ at, by: 'aaaaaaaaaaaa' }), B = (at: string) => ({ at, by: 'bbbbbbbbbbbb' });
  assert.equal(movingAp({ bssid: HOTSPOT, ssid: null, farSeen: [A('2026-03-10T10:00:00Z'), B('2026-03-10T10:10:00Z')] }, now), false, 'one occasion (10 min apart)');
  assert.equal(movingAp({ bssid: HOTSPOT, ssid: null, farSeen: [A('2026-03-10T10:00:00Z'), B('2026-03-10T10:40:00Z')] }, now), true, 'two occasions, two people');
  assert.equal(movingAp({ bssid: HOTSPOT, ssid: null, farSeen: [A('2026-03-10T10:00:00Z'), A('2026-03-10T10:40:00Z'), A('2026-03-10T11:40:00Z')] }, now), false,
    'one person alone, however often, never untrusts it for everybody');
  assert.equal(movingAp({ bssid: HOTSPOT, ssid: null, farSeen: ['2026-03-10T10:00:00Z', '2026-03-10T10:40:00Z'] }, now), false,
    'older entries (no observer recorded) count as ONE unknown observer');
  assert.equal(movingAp({ bssid: HOTSPOT, ssid: null, farSeen: ['2026-03-10T10:00:00Z', B('2026-03-10T10:40:00Z')] }, now), true, 'an old entry + another person');
  assert.equal(movingAp({ bssid: HOTSPOT, ssid: null, farSeen: [A('2026-02-10T10:00:00Z'), B('2026-03-10T10:40:00Z')] }, now), false, 'older than 14 days');
  assert.deepEqual(trustedBssids([{ bssid: ROUTER, ssid: null }, { bssid: HOTSPOT, ssid: null, farSeen: [A('2026-03-10T10:00:00Z'), B('2026-03-10T10:40:00Z')] }], now), [ROUTER]);
  assert.deepEqual(mergeWifi([{ bssid: HOTSPOT, ssid: 'x', farSeen: ['2026-03-10T10:00:00Z'] }], [{ bssid: HOTSPOT, ssid: 'x' }, { bssid: ROUTER, ssid: 'y' }]),
    [{ bssid: HOTSPOT, ssid: 'x', farSeen: ['2026-03-10T10:00:00Z'] }, { bssid: ROUTER, ssid: 'y' }], 'saving keeps what was learnt');
  assert.deepEqual(mergeWifi([{ bssid: HOTSPOT, ssid: 'x', farSeen: ['2026-03-10T10:00:00Z'] }], [{ bssid: HOTSPOT, ssid: 'x', trusted: true }]),
    [{ bssid: HOTSPOT, ssid: 'x' }], 'trusted again by the admin');
  assert.equal(localMac(HOTSPOT), true); assert.equal(localMac(ROUTER), false);
  assert.equal(wifiSide(null, { fresh: 7 }), 'absent');
  assert.equal(wifiSide(null, undefined), 'unavailable', 'no scan (an older app, Wi-Fi off, throttled) is never «absent»');
  assert.equal(wifiSide({ state: 'strong' }, { fresh: 3 }), 'strong');
  assert.equal(presenceOf(true, null, false, 'unavailable'), 'inside_probable');
  assert.equal(presenceOf(true, 'inside', false, 'strong'), 'inside_confirmed');
  assert.equal(presenceOf(true, 'outside', true, 'absent'), 'exit_suspected');
  assert.equal(presenceOf(false, 'outside', false, 'absent'), 'outside_confirmed');
  assert.equal(presenceOf(null, null, false, 'unavailable'), 'location_uncertain');
});

test('in the office: the router heard loudly → inside_confirmed; nothing heard and no scan → still inside, never an exit', async () => {
  at('2026-03-10T08:10:00Z');
  const r = await ping({ lat: OFFICE.lat + 0.0025, lng: OFFICE.lng, accuracyM: 150, wifiSeen: loud(ROUTER), wifiScan: { fresh: 9, ageSec: 6 } });
  assert.deepEqual([r.inside, r.state, r.presence, r.wifi], [true, true, 'inside_confirmed', 'strong']);
  at('2026-03-10T08:15:00Z');
  const n = await ping({ lat: OFFICE.lat + 0.0025, lng: OFFICE.lng, accuracyM: 150 });
  assert.deepEqual([n.state, n.presence, n.wifi], [true, 'inside_probable', 'unavailable']);
});

test('the hotspot heard 1.9 km away with a precise satellite fix: the Wi-Fi is not believed; one person twice = still counts; a second person = it travels', async () => {
  at('2026-03-10T10:00:00Z');
  const a = await ping({ ...farGnss(30), wifiSeen: loud(HOTSPOT), wifiScan: { fresh: 4 } });
  assert.equal(a.inside, false, 'the GPS decides: outside');
  assert.equal(a.wifi, 'conflict');
  assert.match(a.evidenceWhy ?? 'wifi_conflict', /^wifi_conflict/);
  assert.equal((await aps()).find((w) => w.bssid === HOTSPOT).farSeen.length, 1);
  assert.equal((await aps()).find((w) => w.bssid === ROUTER).farSeen, undefined, 'the router was not heard there');
  // still counted (one occasion only) …
  let cfg = (await h.call(c.t.e1, 'GET', '/tracking/config')).body;
  assert.deepEqual(cfg.offices[0].wifi.sort(), [HOTSPOT, ROUTER].sort());
  // … heard far away again 40 minutes later by the SAME person: still counted (it may be their own hotspot / phone)
  at('2026-03-10T10:40:00Z');
  await ping({ ...farGnss(28), wifiSeen: loud(HOTSPOT), wifiScan: { fresh: 4 } });
  cfg = (await h.call(c.t.e1, 'GET', '/tracking/config')).body;
  assert.deepEqual(cfg.offices[0].wifi.sort(), [HOTSPOT, ROUTER].sort(), 'one employee alone never untrusts an access point');
  assert.equal((await h.db.query(`SELECT 1 FROM audit_log WHERE action = 'office_wifi.moving'`)).rows.length, 0);
  assert.equal((await h.db.query(`SELECT 1 FROM audit_log WHERE action = 'office_wifi.far_seen'`)).rows.length, 2, 'each sighting is audited');
  const seen = (await aps()).find((w) => w.bssid === HOTSPOT).farSeen;
  assert.equal(new Set(seen.map((x: any) => x.by)).size, 1);
  assert.ok(seen.every((x: any) => /^[0-9a-f]{12}$/.test(x.by) && !x.by.includes(c.ids.e1.slice(0, 8))), 'the observer is a one-way tag, never the id');
  // … a SECOND employee hears it far away too, on a separate occasion: it moves
  at('2026-03-10T11:20:00Z');
  await ping({ ...farGnss(25), wifiSeen: loud(HOTSPOT), wifiScan: { fresh: 4 } }, 'e2');
  cfg = (await h.call(c.t.e1, 'GET', '/tracking/config')).body;
  assert.deepEqual(cfg.offices[0].wifi, [ROUTER], 'the phone is no longer given it');
  const audit = await h.db.query(`SELECT after FROM audit_log WHERE action = 'office_wifi.moving'`);
  assert.equal(audit.rows.length, 1);
  assert.deepEqual(audit.rows[0].after.bssids, [HOTSPOT]);
  // now even with an imprecise GPS (no contradiction) the hotspot proves nothing
  at('2026-03-10T11:25:00Z');
  const b = await ping({ ...far(300), wifiSeen: loud(HOTSPOT), wifiScan: { fresh: 4 } });
  assert.notEqual(b.evidenceWhy, 'office_wifi_scan');
  assert.notEqual(b.inside, true);
  // the router still counts
  at('2026-03-10T11:30:00Z');
  const back = await ping({ lat: OFFICE.lat + 0.0025, lng: OFFICE.lng, accuracyM: 150, wifiSeen: loud(ROUTER), wifiScan: { fresh: 9 } });
  assert.deepEqual([back.inside, back.evidenceWhy], [true, 'office_wifi_scan']);
});

test('106: each reading keeps its diagnosis — source, reason, Wi-Fi side, office signal, scan age and size; never a neighbour', async () => {
  const rows = (await h.db.query(`SELECT to_jsonb(t) AS r FROM tracking_pings t WHERE employee_id = $1 ORDER BY at`, [c.ids.e1])).rows.map((x) => x.r);
  const first = rows[0];
  assert.deepEqual([first.evidence_source, first.wifi_side, first.wifi_best_rssi, first.wifi_scan_age_s, first.wifi_heard, first.presence],
    ['wifi_scan', 'strong', -55, 6, 9, 'inside_confirmed']);
  const conflict = rows.find((r) => r.wifi_side === 'conflict');
  assert.ok(conflict, 'the conflict is on the record');
  assert.equal(conflict.evidence_source, 'gps');
  assert.match(conflict.evidence_why, /^wifi_conflict/);
  const noScan = rows.find((r) => r.wifi_side === 'unavailable');
  assert.deepEqual([noScan.wifi_heard, noScan.wifi_best_rssi, noScan.presence], [null, null, 'inside_probable']);
  assert.ok(!JSON.stringify(rows).includes('11:22:33'), 'no neighbour network');
  for (const r of rows) for (const v of Object.values(r)) if (typeof v === 'string') assert.ok(!/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(v), 'no BSSID stored on a reading');
});

test('saving the office keeps the hotspot flagged; «trust it» clears it', async () => {
  assert.equal((await h.call(c.t.owner, 'PATCH', `/work-locations/${office}`,
    { wifi: [{ bssid: ROUTER, ssid: 'OFFICE NET' }, { bssid: HOTSPOT, ssid: 'HOTSPOT X' }] })).status, 200);
  assert.equal(movingAp((await aps()).find((w) => w.bssid === HOTSPOT), h.now.value), true);
  assert.equal((await h.call(c.t.owner, 'PATCH', `/work-locations/${office}`,
    { wifi: [{ bssid: ROUTER, ssid: 'OFFICE NET' }, { bssid: HOTSPOT, ssid: 'HOTSPOT X', trusted: true }] })).status, 200);
  assert.equal((await aps()).find((w) => w.bssid === HOTSPOT).farSeen, undefined);
});
