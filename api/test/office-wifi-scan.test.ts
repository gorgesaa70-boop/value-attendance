// The office Wi-Fi heard in the phone's scan (2026-12-01): the phone no longer has to be connected to the office Wi-Fi.
// An office access point heard loudly = in the office (whatever the GPS says indoors); heard faintly = near it, so only
// a strong GPS reading is an exit; a neighbour's network, or a stale scan, says nothing — the GPS decides as before.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { harness, cast, type Harness } from './helpers.ts';
import { parseSeen, WIFI_STRONG_RSSI } from '../src/lib/office-wifi.ts';

let h: Harness; let c: Awaited<ReturnType<typeof cast>>; let office: string;
const OFFICE = { lat: 30.0286, lng: 31.4085 };
const NET = { lat: 30.031051, lng: 31.4085 }; // ~270 m: where a bounced indoor fix lands
const AP = 'a4:2b:b0:11:22:33';
const at = (iso: string) => { h.now.value = new Date(iso); };
let k = 0;
// a moderate outside reading (40 m: evidence of being outside, never a strong one), each a little apart (no «frozen point»)
const moderate = () => ({ lat: NET.lat + 0.00001 * ++k, lng: NET.lng, accuracyM: 40 });
const exits = async () => (await h.db.query(`SELECT count(*)::int AS n FROM notifications WHERE recipient_id = $1 AND type = 'unauthorized_exit' AND entity_id = $2`, [c.ids.hr, c.ids.e1])).rows[0].n as number;
const ping = async (body: Record<string, unknown>) => {
  const r = await h.call(c.t.e1, 'POST', '/tracking/ping', body);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
};

before(async () => {
  h = await harness('2026-03-10T08:00:00Z'); c = await cast(h);
  office = (await h.db.query(`INSERT INTO work_locations (name, lat, lng, radius_m) VALUES ('المكتب', $1, $2, 100) RETURNING id`, [OFFICE.lat, OFFICE.lng])).rows[0].id;
  await h.call(c.t.owner, 'PATCH', '/settings', { trackingEnabled: true, trackingStaleMinutes: 0, awayMarginM: 50, checkinReminderMinutes: 0 });
  assert.equal((await h.call(c.t.owner, 'PATCH', `/work-locations/${office}`, { wifi: [{ bssid: AP, ssid: 'Value Office' }] })).status, 200);
  at('2026-03-10T08:05:00Z');
  assert.equal((await h.call(c.t.e1, 'POST', '/attendance/check-in', {})).status, 201);
});
after(async () => { await h.close(); });

test('the reported scan: addresses normalised, bad entries dropped, at most 20', () => {
  assert.deepEqual(parseSeen([{ bssid: 'A4-2B-B0-11-22-33', rssi: -60, ageSec: 5 }, { bssid: 'x', rssi: -60 }, { bssid: AP, rssi: 10 },
    { bssid: AP, rssi: '-60' }, { bssid: '02:00:00:00:00:00', rssi: -50 }]), [{ bssid: AP, rssi: -60, ageS: 5 }]);
  assert.equal(parseSeen(Array.from({ length: 30 }, () => ({ bssid: AP, rssi: -60 }))).length, 20);
  assert.deepEqual(parseSeen('nope'), []);
});

test('heard loudly, not connected: in the office whatever the GPS says', async () => {
  for (const t of ['08:10', '08:12', '08:14']) {
    at(`2026-03-10T${t}:00Z`);
    const r = await ping({ ...moderate(), wifiSeen: [{ bssid: AP, rssi: WIFI_STRONG_RSSI + 10, ageSec: 8 }] });
    assert.deepEqual([r.inside, r.state, r.evidenceWhy], [true, true, 'office_wifi_scan']);
  }
  assert.equal(await exits(), 0);
});

test('heard faintly: a moderate outside reading is no exit', async () => {
  for (const t of ['08:20:00', '08:21:30', '08:23:00']) {
    at(`2026-03-10T${t}Z`);
    const r = await ping({ ...moderate(), wifiSeen: [{ bssid: AP, rssi: WIFI_STRONG_RSSI - 10, ageSec: 8 }] });
    assert.deepEqual([r.inside, r.state, r.evidenceWhy], [null, true, 'office_wifi_near']);
  }
  assert.equal(await exits(), 0);
});

test('a stale scan or a neighbour\'s network says nothing: the GPS decides', async () => {
  at('2026-03-10T08:30:00Z');
  const first = await ping({ ...moderate(), wifiSeen: [{ bssid: AP, rssi: -50, ageSec: 900 }] });
  assert.equal(first.evidenceWhy, null, 'a 15-minute-old scan is ignored');
  at('2026-03-10T08:31:30Z');
  const second = await ping({ ...moderate(), wifiSeen: [{ bssid: '11:22:33:44:55:66', rssi: -40, ageSec: 3 }] });
  assert.equal(second.state, false, 'two outside readings a minute apart: the exit');
  assert.equal(await exits(), 1);
  // heard loudly again: back in the office at once
  at('2026-03-10T08:40:00Z');
  const back = await ping({ ...moderate(), wifiSeen: [{ bssid: AP, rssi: -55, ageSec: 2 }] });
  assert.equal(back.state, true);
});

test('a fake location stays an exit even when the office Wi-Fi is heard', async () => {
  at('2026-03-10T08:50:00Z');
  const fake = await ping({ ...OFFICE, accuracyM: 5, mocked: true, wifiSeen: [{ bssid: AP, rssi: -40, ageSec: 1 }] });
  assert.equal(fake.state, false);
});
