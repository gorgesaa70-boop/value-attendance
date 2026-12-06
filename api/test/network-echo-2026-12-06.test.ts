// 2026-12-06 — false «outside» rings while inside: the office's NETWORK ECHO. Indoors, the phones' network (Wi-Fi-derived)
// location can place the office routers at one fixed remote point; a reading there — the fused location, or a
// GPS_PROVIDER fix fed by it — is the office's own Wi-Fi again, not independent evidence. The server learns that point
// from several employees' readings (office heard loudly, location far) and:
//  - never counts a reading there as an exit unless a fresh, working scan did NOT hear the office (stale / failed /
//    missing scan = no evidence);
//  - never lets a GPS-provider fix there contradict the office Wi-Fi nor mark the routers «heard far» (one device can
//    never untrust an access point company-wide);
//  - keeps a genuine exit (anywhere else, or at that point with a working scan that does not hear the office).
// Real HTTP API on a real PostgreSQL database. Synthetic coordinates and addresses only.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { harness, cast, type Harness } from './helpers.ts';
import { atEcho, ECHO_RADIUS_M } from '../src/lib/office-wifi.ts';

let h: Harness; let c: Awaited<ReturnType<typeof cast>>; let office: string;
// 2026-03-11 Wed, default shift 10:00–18:00 Cairo (08:00–16:00Z)
const OFFICE = { lat: 10.0, lng: 20.0 };
const ECHO = { lat: 10.0171, lng: 20.0 };    // ~1.9 km: where the network location puts the office routers
const STREET = { lat: 10.0041, lng: 20.0 };  // ~450 m: a genuine exit
const HOTSPOT = { lat: 9.97, lng: 20.0 };    // one employee's own place
const AP = '02:aa:bb:cc:dd:01';
const at = (iso: string) => { h.now.value = new Date(iso); };
const heard = { wifiSeen: [{ bssid: AP, rssi: -55, ageSec: 3 }], wifiScan: { status: 'ok', fresh: 6, ageSec: 3 } };
const stale = { wifiScan: { status: 'stale', fresh: 0, ageSec: 281 } };
const ping = async (tok: string, p: { lat: number; lng: number }, acc: number, extra: Record<string, unknown> = {}) => {
  const r = await h.call(tok, 'POST', '/tracking/ping', { ...p, accuracyM: acc, platform: 'android', ...extra });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.notEqual(r.body.reason, 'before_shift');
  return r.body;
};
const exits = async (emp: string) => (await h.db.query(`SELECT count(*)::int AS n FROM notifications
  WHERE type IN ('unauthorized_exit_self', 'unauthorized_exit') AND (recipient_id = $1 OR entity_id::text = $1::text)`, [emp])).rows[0].n as number;
const lastWhy = async (emp: string) => (await h.db.query(`SELECT evidence_why, inside FROM tracking_pings WHERE employee_id = $1
  ORDER BY at DESC LIMIT 1`, [emp])).rows[0];
const farSeen = async () => ((await h.db.query(`SELECT wifi_networks FROM work_locations WHERE id = $1`, [office])).rows[0]
  .wifi_networks as any[]).flatMap((w) => w.farSeen ?? []).length;
const echoes = async (tok: string) => (await h.call(tok, 'GET', '/tracking/config')).body.networkEchoes as { lat: number; lng: number }[];

before(async () => {
  h = await harness('2026-03-11T07:30:00Z'); c = await cast(h);
  office = (await h.db.query(`INSERT INTO work_locations (name, lat, lng, radius_m) VALUES ('O', $1, $2, 100) RETURNING id`, [OFFICE.lat, OFFICE.lng])).rows[0].id;
  await h.call(c.t.owner, 'PATCH', '/settings', { trackingEnabled: true, trackingStaleMinutes: 0, awayMarginM: 50, checkinReminderMinutes: 0 });
  assert.equal((await h.call(c.t.owner, 'PATCH', `/work-locations/${office}`, { wifi: [{ bssid: AP, ssid: 'NET' }] })).status, 200);
  at('2026-03-11T08:05:00Z');
  for (const t of [c.t.e1, c.t.e2, c.t.e3]) assert.equal((await h.call(t, 'POST', '/attendance/check-in', {})).status, 201);
  at('2026-03-11T08:10:00Z');
  for (const t of [c.t.e1, c.t.e2, c.t.e3]) await ping(t, OFFICE, 10, heard);
});
after(async () => { await h.close(); });

test('atEcho (pure): within the radius only; nothing without echoes or a reading', () => {
  assert.equal(atEcho(ECHO, [ECHO]), true);
  assert.equal(atEcho({ lat: ECHO.lat + 0.001, lng: ECHO.lng }, [ECHO]), true, '~110 m');
  assert.equal(atEcho({ lat: ECHO.lat + 0.002, lng: ECHO.lng }, [ECHO]), false, `~220 m > ${ECHO_RADIUS_M} m`);
  assert.equal(atEcho(ECHO, []), false);
  assert.equal(atEcho(null, [ECHO]), false);
});

test('one employee alone never makes an echo (a home hotspot is not the office\'s network echo)', async () => {
  at('2026-03-11T08:20:00Z');
  for (let i = 0; i < 3; i++) { at(`2026-03-11T08:2${i}:00Z`); await ping(c.t.e3, HOTSPOT, 20, heard); }
  assert.match((await lastWhy(c.ids.e3)).evidence_why, /fused_far/);
  assert.deepEqual(await echoes(c.t.e3), []);
  at('2026-03-11T08:30:00Z');
  await ping(c.t.e3, OFFICE, 10, heard);
});

test('learned: two employees, office heard loudly, the location at one remote point → the echo, sent to the phones', async () => {
  at('2026-03-11T09:00:00Z');
  for (const t of [c.t.e1, c.t.e2]) {
    const r = await ping(t, ECHO, 20, heard);
    assert.deepEqual([r.inside, r.state], [true, true], 'the office heard loudly: inside');
  }
  const e = await echoes(c.t.e3);
  assert.equal(e.length, 1);
  assert.ok(atEcho(ECHO, e));
  assert.equal((await h.call(c.t.e3, 'GET', '/tracking/config')).body.echoRadiusM, ECHO_RADIUS_M);
});

test('stale scan + the fused location on the echo, repeated: never an exit, no alarm', async () => {
  const before = await exits(c.ids.e3);
  for (const m of ['09:10', '09:12', '09:14', '09:16']) {
    at(`2026-03-11T${m}:00Z`);
    const r = await ping(c.t.e3, ECHO, 14, stale);
    assert.notEqual(r.state, false, `${m}: never «outside»`);
    assert.notEqual(r.attendanceState, 'OUTSIDE_CONFIRMED');
  }
  assert.equal((await lastWhy(c.ids.e3)).evidence_why, 'network_echo');
  // no scan at all (missing GNSS, no Wi-Fi report): the same
  at('2026-03-11T09:18:00Z');
  assert.notEqual((await ping(c.t.e3, ECHO, 14)).state, false);
  assert.equal(await exits(c.ids.e3), before, 'no exit alert to him or the managers');
});

test('a GPS-provider fix sitting on the echo: not independent — the office Wi-Fi stays inside, the routers are not marked «heard far»', async () => {
  const seen0 = await farSeen(), before = await exits(c.ids.e3);
  at('2026-03-11T09:30:00Z');
  const r = await ping(c.t.e3, ECHO, 20, { ...heard, gnss: { lat: ECHO.lat, lng: ECHO.lng, accuracyM: 8, ageSec: 3 } });
  assert.deepEqual([r.inside, r.state], [true, true]);
  assert.equal(await farSeen(), seen0, 'no far sighting recorded');
  assert.match((await lastWhy(c.ids.e3)).evidence_why, /gnss_echo/);
  assert.equal((await h.db.query(`SELECT count(*)::int AS n FROM audit_log WHERE action = 'office_wifi.far_seen'`)).rows[0].n, 0);
  // the same fix, the scan stale: still no exit
  at('2026-03-11T09:32:00Z');
  assert.notEqual((await ping(c.t.e3, ECHO, 14, { ...stale, gnss: { lat: ECHO.lat, lng: ECHO.lng, accuracyM: 8, ageSec: 3 } })).state, false);
  assert.equal(await exits(c.ids.e3), before);
});

test('a genuine GPS-provider fix away from the echo still contradicts the Wi-Fi (a travelling access point)', async () => {
  const seen0 = await farSeen();
  at('2026-03-11T09:40:00Z');
  await ping(c.t.e2, STREET, 20, { ...heard, gnss: { lat: STREET.lat, lng: STREET.lng, accuracyM: 8, ageSec: 3 } });
  assert.equal(await farSeen(), seen0 + 1, 'recorded, as before');
  at('2026-03-11T09:45:00Z');
  await ping(c.t.e2, OFFICE, 10, heard);
});

test('a fresh, working scan that does not hear the office at the echo point: a genuine exit', async () => {
  at('2026-03-11T10:00:00Z');
  const r = await ping(c.t.e1, ECHO, 14, { wifiScan: { status: 'ok', fresh: 5, ageSec: 2 } });
  assert.equal(r.state, false, 'precise, far, the office not heard: out');
  assert.ok(await exits(c.ids.e1) >= 1);
});

test('a genuine exit elsewhere is unchanged, even with a stale scan', async () => {
  at('2026-03-11T10:10:00Z');
  const r = await ping(c.t.e2, STREET, 10, stale);
  assert.equal(r.state, false);
});

test('after the shift end (automatic check-out on): readings on the echo with a stale scan never check anyone out', async () => {
  assert.equal((await h.call(c.t.owner, 'PATCH', '/settings', { autoCheckoutEnabled: true, autoCheckoutWindowMinutes: null })).status, 200);
  at('2026-03-11T16:10:00Z');
  await ping(c.t.e3, OFFICE, 10, heard);
  for (const m of ['16:20', '16:22', '16:30']) {
    at(`2026-03-11T${m}:00Z`);
    const r = await ping(c.t.e3, ECHO, 14, stale);
    assert.equal(r.tracking, true, `${m}: still followed`);
  }
  const rec = (await h.db.query(`SELECT check_out_at FROM attendance WHERE employee_id = $1 AND work_date = '2026-03-11'`, [c.ids.e3])).rows[0];
  assert.equal(rec.check_out_at, null, 'the record stays open');
});
