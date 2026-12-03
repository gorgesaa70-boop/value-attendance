// The office Wi-Fi (103): the owner / administrative officer registers the office access points; a phone connected
// to one of them is in the office for the in-shift follow-up and at check-in under «enforce» — next to the GPS, never
// instead of refusing a fake location.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { harness, cast, regrantAppRole, type Harness } from './helpers.ts';
import { normBssid, validateWifi } from '../src/lib/office-wifi.ts';

let h: Harness; let c: Awaited<ReturnType<typeof cast>>; let office: string;
const OFFICE = { lat: 30.0286, lng: 31.4085 };
const NET = { lat: 30.031051, lng: 31.4085 }; // ~270 m: where a bounced indoor fix lands
const AP = 'A4:2B:B0:11:22:33';
const at = (iso: string) => { h.now.value = new Date(iso); };
const exits = async () => (await h.db.query(`SELECT count(*)::int AS n FROM notifications WHERE recipient_id = $1 AND type = 'unauthorized_exit' AND entity_id = $2`, [c.ids.hr, c.ids.e1])).rows[0].n as number;

before(async () => {
  h = await harness('2026-03-10T08:00:00Z'); c = await cast(h);
  office = (await h.db.query(`INSERT INTO work_locations (name, lat, lng, radius_m) VALUES ('المكتب', $1, $2, 100) RETURNING id`, [OFFICE.lat, OFFICE.lng])).rows[0].id;
  await h.call(c.t.owner, 'PATCH', '/settings', { trackingEnabled: true, trackingStaleMinutes: 0, awayMarginM: 50, checkinReminderMinutes: 0 });
});
after(async () => { await h.close(); });

test('addresses: normalised, placeholders refused', () => {
  assert.equal(normBssid('A4-2B-B0-11-22-33'), 'a4:2b:b0:11:22:33');
  assert.equal(normBssid('02:00:00:00:00:00'), null, "Android's «no permission» placeholder");
  assert.equal(normBssid('nope'), null);
  const v = validateWifi([{ bssid: AP, ssid: '"Value Office"' }, { bssid: AP.toLowerCase() }]);
  assert.ok(v.ok);
  assert.deepEqual(v.ok && v.list, [{ bssid: 'a4:2b:b0:11:22:33', ssid: 'Value Office' }]);
  assert.equal(validateWifi([{ bssid: 'x' }]).ok, false);
});

test('only the owner / administrative officer registers the office Wi-Fi; the phone gets it with the offices', async () => {
  const hr = await h.call(c.t.hr, 'PATCH', `/work-locations/${office}`, { wifi: [{ bssid: AP }] });
  assert.equal(hr.status, 403);
  const ok = await h.call(c.t.owner, 'PATCH', `/work-locations/${office}`, { wifi: [{ bssid: AP, ssid: 'Value Office' }] });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.deepEqual(ok.body.location.wifi_networks, [{ bssid: 'a4:2b:b0:11:22:33', ssid: 'Value Office' }]);
  const bad = await h.call(c.t.owner, 'PATCH', `/work-locations/${office}`, { wifi: [{ bssid: '12' }] });
  assert.equal(bad.status, 400);
  const cfg = await h.call(c.t.e1, 'GET', '/tracking/config');
  assert.deepEqual(cfg.body.offices[0].wifi, ['a4:2b:b0:11:22:33']);
});

test('follow-up: on the office Wi-Fi, an outside GPS fix is no exit; off it, the same fix counts', async () => {
  at('2026-03-10T08:05:00Z');
  assert.equal((await h.call(c.t.e1, 'POST', '/attendance/check-in', {})).status, 201);
  for (const t of ['08:10', '08:12', '08:14']) {
    at(`2026-03-10T${t}:00Z`);
    const r = await h.call(c.t.e1, 'POST', '/tracking/ping', { ...NET, accuracyM: 20, wifiBssid: 'a4-2b-b0-11-22-33' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual([r.body.inside, r.body.state, r.body.evidenceWhy], [true, true, 'office_wifi']);
  }
  assert.equal(await exits(), 0);
  at('2026-03-10T08:20:00Z');
  await h.call(c.t.e1, 'POST', '/tracking/ping', { lat: NET.lat + 0.00001, lng: NET.lng, accuracyM: 20, wifiBssid: '11:22:33:44:55:66' });
  at('2026-03-10T08:21:30Z');
  const out = await h.call(c.t.e1, 'POST', '/tracking/ping', { lat: NET.lat + 0.00002, lng: NET.lng, accuracyM: 20 });
  assert.equal(out.body.state, false, 'another network / no Wi-Fi: the GPS decides');
  assert.equal(await exits(), 1);
  // back on the office Wi-Fi: back in the office at once
  at('2026-03-10T08:40:00Z');
  const back = await h.call(c.t.e1, 'POST', '/tracking/ping', { ...NET, accuracyM: 150, wifiBssid: AP });
  assert.equal(back.body.state, true);
  // a fake location stays an exit even on the office Wi-Fi
  at('2026-03-10T08:50:00Z');
  const fake = await h.call(c.t.e1, 'POST', '/tracking/ping', { ...OFFICE, accuracyM: 5, mocked: true, wifiBssid: AP });
  assert.equal(fake.body.state, false);
});

test('check-in under «enforce»: the office Wi-Fi covers a weak / outside indoor fix, never a fake one', async () => {
  await h.db.query(`UPDATE company_settings SET gps_required = true`);
  await h.db.query(readFileSync(new URL('../../db/proposed/099_gps_location_policy.sql', import.meta.url), 'utf8'));
  await regrantAppRole(h);
  assert.equal((await h.call(c.t.owner, 'PATCH', '/attendance/location-policy', { locationPolicyMode: 'enforce', locationMaxAccuracyM: 30 })).status, 200);
  at('2026-03-11T08:05:00Z');
  const fix = (p: { lat: number; lng: number }, acc: number, extra: Record<string, unknown> = {}) => ({ ...p, accuracyM: acc,
    fixAt: new Date(h.now.value.getTime() - 3000).toISOString(), deviceTime: h.now.value.toISOString(), locationSchema: 3,
    mocked: false, mockDetection: 'clean', ...extra });
  const noWifi = await h.call(c.t.e2, 'POST', '/attendance/check-in', fix(NET, 60));
  assert.equal(noWifi.status, 422, 'off the Wi-Fi a weak fix outside is refused');
  const fake = await h.call(c.t.e2, 'POST', '/attendance/check-in', fix(OFFICE, 10, { mocked: true, mockDetection: 'mocked', wifiBssid: AP }));
  assert.equal(fake.status, 422);
  const ok = await h.call(c.t.e2, 'POST', '/attendance/check-in', fix(NET, 60, { wifiBssid: AP }));
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  const ev = (await h.db.query(`SELECT flags, location_check FROM attendance_events WHERE employee_id = $1 AND state = 'accepted' ORDER BY server_received_at DESC LIMIT 1`, [c.ids.e2])).rows[0];
  assert.ok(ev.flags.includes('office_wifi'));
  assert.equal(ev.location_check.wifiOffice, 'المكتب');
});
