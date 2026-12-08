// 2026-12-07 (owner) — the employee's phone rings ONLY for an unauthorized departure, established Wi-Fi FIRST:
//  • a fresh, successful scan that hears a registered office access point = still in (never a ring);
//  • two successful scans a minute apart that hear none of them = the departure (GPS not needed);
//  • one successful scan that hears none + the location outside = the departure (GPS supports, never decides alone);
//  • a failed / stale / missing scan, Wi-Fi off, no permission, a fake location, GPS alone: never a departure for the ring;
//  • an approved permission / visit covering the departure: no ring;
//  • one ring per departure (replays, later readings: nothing more); back in the office ends it, a new departure rings again;
//  • only `unauthorized_exit_self` rings the employee — the answers to his requests, his overdue reminder and the
//    «start your work» calls are normal notifications; the approvers' alerts keep ringing (owner's choice).
// Real HTTP API on a real PostgreSQL database. Synthetic coordinates and addresses only.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { harness, cast, type Harness } from './helpers.ts';
import { departureAuthorized, wifiFirstDeparture, wifiRingSide, WIFI_DEPARTURE_GAP_S } from '../src/lib/office-wifi.ts';
import { MANAGER_RING_TYPES, RING_TYPES, SELF_RING_TYPES } from '../src/lib/fcm.ts';

let h: Harness; let c: Awaited<ReturnType<typeof cast>>;
// default shift 10:00–18:00 Cairo (08:00–16:00Z); 11, 12, 15, 16 March 2026 are working days
const OFFICE = { lat: 10.0, lng: 20.0 };
const FAR = { lat: 10.0100, lng: 20.0 }; // ~1.1 km
const AP = '02:aa:bb:cc:dd:01';
const heard = { wifiSeen: [{ bssid: AP, rssi: -55, ageSec: 3 }], wifiScan: { status: 'ok', fresh: 6, ageSec: 3 } };
const faint = { wifiSeen: [{ bssid: AP, rssi: -88, ageSec: 3 }], wifiScan: { status: 'ok', fresh: 6, ageSec: 3 } };
const gone = { wifiScan: { status: 'ok', fresh: 5, ageSec: 2 } }; // a fresh, successful scan: other networks, not the office
const unavailable: Record<string, Record<string, unknown>> = {
  stale: { wifiScan: { status: 'stale', fresh: 0, ageSec: 400 } },
  failed: { wifiScan: { status: 'failed' } },
  wifi_off: { wifiScan: { status: 'wifi_off' } },
  no_permission: { wifiScan: { status: 'no_permission' } },
  location_off: { wifiScan: { status: 'location_off' } },
  not_reported: {},
  empty_scan: { wifiScan: { status: 'ok', fresh: 0, ageSec: 2 } }, // a «successful» scan that heard nothing at all
};
const at = (iso: string) => { h.now.value = new Date(iso); };
type Who = 'e1' | 'e2' | 'e3' | 'solo';
const ping = async (who: Who, p: { lat: number; lng: number }, acc: number, extra: Record<string, unknown> = {}) => {
  const r = await h.call(c.t[who], 'POST', '/tracking/ping', { ...p, accuracyM: acc, platform: 'android', ...extra });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
};
const rings = async (who: Who) => (await h.db.query(`SELECT count(*)::int AS n FROM notifications WHERE recipient_id = $1 AND type = 'unauthorized_exit_self'`,
  [c.ids[who]])).rows[0].n as number;
const startDay = async (day: string, who: Who[]) => {
  at(`${day}T08:05:00Z`);
  for (const w of who) assert.equal((await h.call(c.t[w], 'POST', '/attendance/check-in', {})).status, 201);
  at(`${day}T08:10:00Z`);
  for (const w of who) await ping(w, OFFICE, 10, heard);
};

before(async () => {
  h = await harness('2026-03-11T07:30:00Z'); c = await cast(h);
  const office = (await h.db.query(`INSERT INTO work_locations (name, lat, lng, radius_m) VALUES ('O', $1, $2, 100) RETURNING id`, [OFFICE.lat, OFFICE.lng])).rows[0].id;
  await h.call(c.t.owner, 'PATCH', '/settings', { trackingEnabled: true, trackingStaleMinutes: 0, awayMarginM: 50, checkinReminderMinutes: 0 });
  assert.equal((await h.call(c.t.owner, 'PATCH', `/work-locations/${office}`, { wifi: [{ bssid: AP, ssid: 'NET' }] })).status, 200);
});
after(async () => { await h.close(); });

// ------------------------------------------------------------------------------------------------ the rules (pure)

test('wifiRingSide: the office heard = present; a successful scan without it = absent; anything else = unavailable', () => {
  for (const s of ['connected', 'strong', 'weak']) assert.equal(wifiRingSide(s, 'ok'), 'present', s);
  assert.equal(wifiRingSide('connected', 'failed'), 'present', 'connected to the office AP, whatever the scan');
  assert.equal(wifiRingSide('absent', 'ok'), 'absent');
  for (const st of ['stale', 'failed', 'wifi_off', 'no_permission', 'location_off', 'unavailable', 'not_reported']) {
    assert.equal(wifiRingSide('absent', st), 'unavailable', `a scan that is ${st} is never a disappearance`);
  }
  assert.equal(wifiRingSide('unavailable', 'ok'), 'unavailable', 'a scan that heard no network at all');
  assert.equal(wifiRingSide('conflict', 'ok'), 'unavailable', 'a travelling access point: the Wi-Fi is not believed either way');
});

test('wifiFirstDeparture: two successful scans a minute apart, or one + GPS outside; never GPS alone, never without office Wi-Fi', () => {
  const t0 = new Date('2026-03-11T09:00:00Z');
  const plus = (s: number) => new Date(t0.getTime() + s * 1000);
  const base = { officeHasWifi: true, wifi: 'absent' as const, gpsOutside: false, absentSince: null, at: t0 };
  assert.equal(wifiFirstDeparture(base), null, 'one successful scan without the office: not yet');
  assert.equal(wifiFirstDeparture({ ...base, absentSince: t0, at: plus(WIFI_DEPARTURE_GAP_S - 1) }), null, 'too soon');
  assert.equal(wifiFirstDeparture({ ...base, absentSince: t0, at: plus(WIFI_DEPARTURE_GAP_S) }), 'wifi_absent_twice');
  assert.equal(wifiFirstDeparture({ ...base, absentSince: t0, at: plus(21 * 60) }), null, 'a run older than 20 minutes is stale');
  assert.equal(wifiFirstDeparture({ ...base, gpsOutside: true }), 'wifi_absent_gps', 'GPS outside supports a single scan');
  for (const wifi of ['present', 'unavailable'] as const) {
    assert.equal(wifiFirstDeparture({ ...base, wifi, gpsOutside: true, absentSince: t0, at: plus(600) }), null, `${wifi} + GPS outside: no ring`);
  }
  assert.equal(wifiFirstDeparture({ ...base, officeHasWifi: false, gpsOutside: true, absentSince: t0, at: plus(600) }), null,
    'an office with no registered access point never rings (owner, 2026-12-07)');
});

test('departureAuthorized: a permission / visit covering the start of the departure', () => {
  const runStart = new Date('2026-03-11T10:00:00Z');
  assert.equal(departureAuthorized(null, runStart), false);
  assert.equal(departureAuthorized({ expected_return_at: '2026-03-11T11:00:00Z' }, runStart), true);
  assert.equal(departureAuthorized({ expected_return_at: '2026-03-11T09:59:00Z' }, runStart), false, 'left after it expired');
});

test('only the employee\'s own unauthorized departure rings the employee; the approvers\' alerts keep ringing', () => {
  assert.deepEqual([...SELF_RING_TYPES], ['unauthorized_exit_self', 'manager_call']); // 2026-12-08: + the call a manager rings on purpose
  for (const t of ['outing_approved', 'outing_rejected', 'outing_overdue', 'tracking_phone_off', 'checkin_other_phone',
    'checkin_reminder', 'auto_check_out', 'back_in_office', 'security_alert']) {
    assert.equal(RING_TYPES.has(t), false, `${t} is a normal notification`);
  }
  for (const t of ['outing_awaiting', 'outing_extension_awaiting', 'outing_overdue_watch', 'unauthorized_exit']) {
    assert.ok(MANAGER_RING_TYPES.has(t) && RING_TYPES.has(t), `${t} still rings the approver`);
  }
});

// ------------------------------------------------------------------------------------------------ the API

test('fresh scans hearing the office: never a ring — even with the GPS far away or the office heard faintly', async () => {
  await startDay('2026-03-11', ['e1', 'e2', 'e3']);
  at('2026-03-11T09:00:00Z');
  await ping('e1', FAR, 900, heard);           // the production case: a far, imprecise fix while the office is heard
  at('2026-03-11T09:02:00Z');
  await ping('e1', FAR, 10, faint);            // heard faintly, GPS far
  at('2026-03-11T09:04:00Z');
  await ping('e1', OFFICE, 10, heard);
  assert.equal(await rings('e1'), 0);
});

test('two consecutive successful scans without the office: the departure rings once — GPS not needed', async () => {
  at('2026-03-11T09:10:00Z');
  await ping('e1', OFFICE, 10, gone);          // first: not yet (the GPS still says in)
  assert.equal(await rings('e1'), 0, 'one scan is not a departure');
  at('2026-03-11T09:10:30Z');
  await ping('e1', OFFICE, 10, gone);          // 30 s later: still too soon
  assert.equal(await rings('e1'), 0);
  at('2026-03-11T09:11:05Z');
  await ping('e1', OFFICE, 10, gone);          // ≥ 60 s after the first: confirmed
  assert.equal(await rings('e1'), 1, 'the departure rings');
  const a = (await h.db.query(`SELECT after FROM audit_log WHERE action = 'tracking.exit_ring' AND entity_id = $1`, [c.ids.e1])).rows;
  assert.equal(a.length, 1);
  assert.equal(a[0].after.why, 'wifi_absent_twice');
  // later readings of the same departure (and a replay): no second ring
  for (const t of ['09:12:10', '09:14:00', '09:20:00']) {
    at(`2026-03-11T${t}Z`);
    await ping('e1', FAR, 10, gone);
  }
  at('2026-03-11T09:20:00Z');
  await ping('e1', FAR, 10, gone);
  assert.equal(await rings('e1'), 1, 'one ring per departure');
});

test('back in the office ends the departure; a new departure rings again', async () => {
  at('2026-03-11T09:30:00Z');
  await ping('e1', OFFICE, 10, heard);         // the office heard again: returned
  at('2026-03-11T09:40:00Z');
  await ping('e1', OFFICE, 10, gone);
  at('2026-03-11T09:41:10Z');
  await ping('e1', OFFICE, 10, gone);
  assert.equal(await rings('e1'), 2, 'a new departure');
});

test('GPS outside supports a single successful scan without the office: rings at once', async () => {
  at('2026-03-11T10:00:00Z');
  await ping('e3', FAR, 10, gone);
  assert.equal(await rings('e3'), 1);
  const a = (await h.db.query(`SELECT after FROM audit_log WHERE action = 'tracking.exit_ring' AND entity_id = $1`, [c.ids.e3])).rows;
  assert.equal(a[0].after.why, 'wifi_absent_gps');
  at('2026-03-11T10:05:00Z');
  await ping('e3', OFFICE, 10, heard);         // back
});

test('failed / stale / missing / switched-off / no-permission scans are never a disappearance — not even with GPS far outside', async () => {
  await startDay('2026-03-12', ['e1', 'e2', 'e3']);
  const before = await rings('e3');
  let t = new Date('2026-03-12T09:00:00Z').getTime();
  for (const [name, w] of Object.entries(unavailable)) {
    for (let i = 0; i < 3; i++) {
      t += 70_000;
      at(new Date(t).toISOString());
      await ping('e3', FAR, 10, w);
    }
    assert.equal(await rings('e3'), before, `${name}: silent`);
  }
  // the managers' alert about a GPS-confirmed exit is unchanged business (not the employee's phone)
  assert.ok((await h.db.query(`SELECT count(*)::int AS n FROM notifications WHERE type = 'unauthorized_exit' AND entity_id = $1`, [c.ids.e3])).rows[0].n >= 1);
});

test('unavailable readings neither count nor break a run: absent → failed → absent a minute later rings once', async () => {
  at('2026-03-12T10:00:00Z');
  await ping('e1', OFFICE, 10, heard);
  const before = await rings('e1');
  at('2026-03-12T10:10:00Z');
  await ping('e1', OFFICE, 10, gone);
  at('2026-03-12T10:10:40Z');
  await ping('e1', OFFICE, 10, unavailable.failed);
  assert.equal(await rings('e1'), before, 'a failed scan does not confirm it');
  at('2026-03-12T10:11:20Z');
  await ping('e1', OFFICE, 10, gone);
  assert.equal(await rings('e1'), before + 1);
});

test('a fake location alone never rings; GPS alone never rings', async () => {
  const before = await rings('e2');
  at('2026-03-12T11:00:00Z');
  await ping('e2', FAR, 5, { mocked: true });                  // fake location, no Wi-Fi report
  at('2026-03-12T11:02:00Z');
  await ping('e2', FAR, 5, { mocked: true, ...heard });        // fake location, the office heard
  at('2026-03-12T11:04:00Z');
  await ping('e2', FAR, 5, { mocked: true, ...heard });
  assert.equal(await rings('e2'), before, 'the fake location is not the departure; the office Wi-Fi is still heard');
});

test('an approved permission covering the departure: never a ring', async () => {
  await startDay('2026-03-15', ['e2']);
  at('2026-03-15T09:00:00Z');
  const v = await h.call(c.t.e2, 'POST', '/outings', { kind: 'visit', expectedReturn: '14:00', reason: 'معاينة شقة للعميل' });
  assert.equal(v.status, 201);
  assert.equal((await h.call(c.t.hr, 'POST', `/outings/${v.body.outing.id}/decision`, { decision: 'approve' })).status, 200);
  const before = await rings('e2');
  at('2026-03-15T09:10:00Z');
  await ping('e2', FAR, 10, gone);
  at('2026-03-15T09:12:00Z');
  await ping('e2', FAR, 10, gone);
  assert.equal(await rings('e2'), before, 'authorized');
});

test('one ring for one departure: the phone\'s own alarm (localAlarm) and replays add no second push', async () => {
  await startDay('2026-03-16', ['e1']);
  const before = await rings('e1');
  at('2026-03-16T09:00:00Z');
  await ping('e1', FAR, 10, { ...gone, localAlarm: true });    // the phone rang by itself and says so
  await ping('e1', FAR, 10, { ...gone, localAlarm: true });    // the same reading again (a retry)
  at('2026-03-16T09:01:30Z');
  await ping('e1', FAR, 10, gone);
  assert.equal(await rings('e1'), before + 1, 'one notification row = one push (the phone shares that one ring with its own alarm)');
});
