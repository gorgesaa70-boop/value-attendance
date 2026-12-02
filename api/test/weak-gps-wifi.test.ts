// 2026-12-02 (owner): the follow-up's alerts must not rest on the GPS when the employee is next to the office Wi-Fi.
// «موقع X مش دقيق» (weak GPS) is not sent while his readings are proved inside by the office Wi-Fi, however weak their
// GPS accuracy; the same weak readings without the Wi-Fi still warn the watchers (the general manager / the
// administrative officer included, as before).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { harness, cast, type Harness } from './helpers.ts';

let h: Harness; let c: Awaited<ReturnType<typeof cast>>; let office: string;
const OFFICE = { lat: 30.0286, lng: 31.4085 };
const AP = 'a4:2b:b0:11:22:33';
const at = (iso: string) => { h.now.value = new Date(iso); };
const weak = async (emp: string) =>
  (await h.db.query(`SELECT count(*)::int AS n FROM notifications WHERE type = 'tracking_weak_gps' AND entity_id::text = $1`, [emp])).rows[0].n as number;

before(async () => {
  h = await harness('2026-03-11T07:30:00Z'); c = await cast(h);
  office = (await h.db.query(`INSERT INTO work_locations (name, lat, lng, radius_m) VALUES ('المكتب', $1, $2, 30) RETURNING id`, [OFFICE.lat, OFFICE.lng])).rows[0].id;
  await h.call(c.t.owner, 'PATCH', '/settings', { trackingEnabled: true, trackingStaleMinutes: 20, awayMarginM: 50, checkinReminderMinutes: 0 });
  assert.equal((await h.call(c.t.owner, 'PATCH', `/work-locations/${office}`, { wifi: [{ bssid: AP, ssid: 'VALUE GROUP' }] })).status, 200);
  at('2026-03-11T08:05:00Z');
  for (const t of [c.t.e1, c.t.e2]) assert.equal((await h.call(t, 'POST', '/attendance/check-in', {})).status, 201);
});
after(async () => { await h.close(); });

test('next to the office Wi-Fi: weak GPS readings are inside, and nobody is told «location not precise»', async () => {
  for (const t of ['08:10', '08:20', '08:30', '08:40', '08:50']) {
    at(`2026-03-11T${t}:00Z`);
    // ~300 m accuracy, a network fix — but the office access point is heard loudly
    const r = await h.call(c.t.e1, 'POST', '/tracking/ping', { lat: OFFICE.lat + 0.0005, lng: OFFICE.lng, accuracyM: 300, platform: 'android',
      wifiSeen: [{ bssid: AP, rssi: -55, ageSec: 5 }] });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.inside, true);
    const o = await h.call(c.t.e2, 'POST', '/tracking/ping', { lat: OFFICE.lat + 0.0005, lng: OFFICE.lng, accuracyM: 300, platform: 'android' });
    assert.equal(o.body.inside, null, 'without the Wi-Fi the same reading proves nothing');
  }
  at('2026-03-11T08:55:00Z');
  await h.call(c.t.hr, 'GET', '/tracking/live');
  assert.equal(await weak(c.ids.e1), 0, 'proved inside by the Wi-Fi: no weak-GPS alert');
  assert.ok(await weak(c.ids.e2) > 0, 'the same readings without the Wi-Fi still warn');
});
