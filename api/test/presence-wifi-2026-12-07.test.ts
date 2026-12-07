// 2026-12-07 (production) — employees in the office, every reading the office Wi-Fi (connected / heard loudly in a fresh
// scan, «inside_confirmed»), were listed «حاضر — مكانه مش متحدث» in «الموظفين دلوقتي». The Wi-Fi evidence was matched
// correctly; the list had ONE answer for «not followed» («تتبع أثناء العمل» off: his phone never sends), «his phone went
// silent» (Android suspends the app — the last reading minutes ago was a confirmed office one) and «nothing placed him».
// Now the list tells them apart, confirmed from probable, and never makes «outside» out of silence, a missing / stale /
// failed scan, a refused permission or Wi-Fi off — and showing it rings nobody.
// Real HTTP API on a real PostgreSQL database. Fictional coordinates, network names and access points only.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { harness, cast, type Harness } from './helpers.ts';
import { checkedInPresence, PRESENCE_FRESH_MIN, PRESENCE_HOLD_MIN, type PresenceInput } from '../src/lib/presence-status.ts';

let h: Harness; let c: Awaited<ReturnType<typeof cast>>;
// 2026-03-11 Wed, Cairo = UTC+2, default shift 10:00–18:00 (08:00–16:00Z)
const OFFICE = { lat: 30.0286, lng: 31.4085 };
const PHANTOM = { lat: 30.0437, lng: 31.3992 }; // ~1.9 km: an indoor network fix far from the routers
const AP1 = 'a4:2b:b0:11:22:33', AP2 = 'a4:2b:b0:11:22:34';
const NEIGHBOUR = '5c:aa:bb:cc:dd:ee';
const at = (iso: string) => { h.now.value = new Date(iso); };
/** an imprecise indoor reading (no GPS-provider fix: the location is network-derived, 1.5 km uncertain) */
const weak = (extra: Record<string, unknown> = {}) => ({ ...PHANTOM, accuracyM: 1500, platform: 'android', ...extra });
const scan = (status: string, fresh: number | null, ageSec: number | null = 0) =>
  ({ wifiScan: { status, ...(fresh === null ? {} : { fresh }), ...(ageSec === null ? {} : { ageSec }) } });
const ping = async (tok: string, b: Record<string, unknown>) => {
  const r = await h.call(tok, 'POST', '/tracking/ping', b);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.tracking, true, JSON.stringify(r.body));
  return r.body;
};
const row = async (emp: string) => {
  const r = await h.call(c.t.hr, 'GET', '/dashboard/presence');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.presence.rows.find((x: any) => x.id === emp);
};
const alarms = async () => (await h.db.query(`SELECT count(*)::int AS n FROM notifications
  WHERE type IN ('unauthorized_exit', 'unauthorized_exit_self', 'tracking_phone_off', 'back_in_office')`)).rows[0].n as number;
const incidents = async (emp: string) => (await h.db.query(`SELECT count(*)::int AS n FROM audit_log WHERE action = 'tracking.unauthorized_exit' AND entity_id::text = $1`, [emp])).rows[0].n as number;

before(async () => {
  h = await harness('2026-03-11T07:30:00Z'); c = await cast(h);
  const office = (await h.db.query(`INSERT INTO work_locations (name, lat, lng, radius_m) VALUES ('المكتب', $1, $2, 60) RETURNING id`, [OFFICE.lat, OFFICE.lng])).rows[0].id;
  await h.call(c.t.owner, 'PATCH', '/settings', { trackingEnabled: true, trackingStaleMinutes: 0, awayMarginM: 50, checkinReminderMinutes: 0 });
  assert.equal((await h.call(c.t.owner, 'PATCH', `/work-locations/${office}`,
    { wifi: [{ bssid: AP1, ssid: 'OFFICE NET' }, { bssid: AP2, ssid: 'OFFICE NET' }] })).status, 200);
  // e2: «تتبع أثناء العمل» off — the follow-up never runs for him (production employee 1)
  await h.db.query(`UPDATE employees SET legacy_fields = COALESCE(legacy_fields, '{}'::jsonb) || '{"workTracking": "false"}' WHERE id = $1`, [c.ids.e2]);
  at('2026-03-11T08:05:00Z');
  for (const t of [c.t.e1, c.t.e2, c.t.e3]) assert.equal((await h.call(t, 'POST', '/attendance/check-in', {})).status, 201);
});
after(async () => { await h.close(); });

test('the production case: a fresh scan hears the registered office BSSID, the GPS is far off and imprecise → داخل المكتب (confirmed)', async () => {
  const before = await alarms();
  at('2026-03-11T08:30:00Z'); // 10:30
  const r = await ping(c.t.e1, weak({ wifiSeen: [{ bssid: AP1, rssi: -61, ageSec: 2 }], ...scan('ok', 7, 2) }));
  assert.equal(r.presence, 'inside_confirmed', 'not connected — heard in the scan is enough');
  const x = await row(c.ids.e1);
  assert.equal(x.status, 'داخل المكتب');
  assert.equal(x.state, 'INSIDE_CONFIRMED');
  assert.equal(x.tone, 'good');
  assert.equal(x.since, '2026-03-11T08:30:00.000Z');
  // and with no location provider at all, connected to the office router
  at('2026-03-11T08:35:00Z');
  await ping(c.t.e1, weak({ accuracyM: 5000, wifiBssid: AP2, ...scan('ok', 5, 0) }));
  assert.equal((await row(c.ids.e1)).state, 'INSIDE_CONFIRMED');
  assert.equal(await alarms(), before, 'nobody rang, nobody was told he left');
  assert.equal(await incidents(c.ids.e1), 0);
});

test('Wi-Fi off / no permission / no scan next: still inside (probable, says the Wi-Fi is unavailable) — never an exit', async () => {
  const before = await alarms();
  at('2026-03-11T08:40:00Z'); // 10:40
  let r = await ping(c.t.e1, weak(scan('wifi_off', null, null)));
  assert.equal(r.presence, 'inside_probable');
  let x = await row(c.ids.e1);
  assert.equal(x.state, 'INSIDE_PROBABLE');
  assert.deepEqual(x.qualifiers, ['WIFI_UNAVAILABLE']);
  assert.equal(x.status, 'غالبًا داخل المكتب — الواي فاي مش متاح على موبايله');
  at('2026-03-11T08:41:00Z');
  r = await ping(c.t.e1, weak(scan('no_permission', null, null)));
  assert.equal(r.state, true, 'a refused permission is not evidence of leaving');
  at('2026-03-11T08:42:00Z');
  r = await ping(c.t.e1, weak()); // an older build: no scan report at all
  assert.equal(r.state, true);
  x = await row(c.ids.e1);
  assert.equal(x.state, 'INSIDE_PROBABLE');
  assert.equal(await alarms(), before);
  assert.equal(await incidents(c.ids.e1), 0);
});

test('his phone goes silent (Android suspends the app): «غالبًا داخل المكتب — آخر تأكيد» for an hour, then «مبعتش من …» — never outside', async () => {
  const before = await alarms();
  at('2026-03-11T09:19:00Z'); // 37 minutes after the last reading (10:42)
  let x = await row(c.ids.e1);
  assert.equal(x.state, 'INSIDE_PROBABLE');
  assert.equal(x.reason, 'phone_silent');
  assert.equal(x.status, 'غالبًا داخل المكتب — آخر تأكيد 10:42');
  assert.deepEqual(x.qualifiers, ['STALE']);
  at('2026-03-11T09:43:00Z'); // 61 minutes
  x = await row(c.ids.e1);
  assert.equal(x.state, 'LOCATION_UNCERTAIN');
  assert.equal(x.status, 'حاضر — موبايله مبعتش مكانه من 10:42');
  assert.equal(await alarms(), before, 'reading the list rings nobody');
  assert.equal(await incidents(c.ids.e1), 0);
  // the phone wakes up in the office: confirmed again
  at('2026-03-11T09:50:00Z');
  await ping(c.t.e1, weak({ wifiSeen: [{ bssid: AP2, rssi: -55, ageSec: 0 }], ...scan('ok', 6, 0) }));
  assert.equal((await row(c.ids.e1)).state, 'INSIDE_CONFIRMED');
});

test('«تتبع أثناء العمل» off for him: «متابعة المكان مقفولة له», not «مكانه مش متحدث» (production employee 1)', async () => {
  at('2026-03-11T09:55:00Z');
  const r = await h.call(c.t.e2, 'POST', '/tracking/ping', weak({ wifiSeen: [{ bssid: AP1, rssi: -50, ageSec: 0 }], ...scan('ok', 5, 0) }));
  assert.equal(r.body.tracking, false, 'the server does not follow him: nothing is kept');
  const x = await row(c.ids.e2);
  assert.equal(x.state, 'TRACKING_OFF');
  assert.equal(x.status, 'حاضر — متابعة المكان مقفولة له');
});

test('no office access point / stale scan / failed scan: «مكانه مش مؤكد» — not inside, never outside, no alarm', async () => {
  const before = await alarms();
  // no reading yet
  at('2026-03-11T08:50:00Z');
  let x = await row(c.ids.e3);
  assert.equal(x.state, 'LOCATION_UNCERTAIN');
  assert.equal(x.reason, 'no_reading');
  assert.equal(x.status, 'حاضر — موبايله لسه مبعتش مكانه');
  // Wi-Fi on, a fresh scan heard six networks — none of the office's — and an imprecise location
  at('2026-03-11T09:00:00Z');
  let r = await ping(c.t.e3, weak({ wifiSeen: [{ bssid: NEIGHBOUR, rssi: -40, ageSec: 0 }], ...scan('ok', 6, 0) }));
  assert.equal(r.wifi, 'absent');
  x = await row(c.ids.e3);
  assert.equal(x.state, 'LOCATION_UNCERTAIN');
  assert.equal(x.status, 'حاضر — مكانه مش مؤكد');
  // the office access point in a STALE scan (10 minutes old): says nothing
  at('2026-03-11T09:05:00Z');
  r = await ping(c.t.e3, weak({ wifiSeen: [{ bssid: AP1, rssi: -50, ageSec: 600 }], ...scan('stale', 0, 600) }));
  assert.notEqual(r.presence, 'inside_confirmed', 'a stale scan is not current evidence');
  assert.equal((await row(c.ids.e3)).state, 'LOCATION_UNCERTAIN');
  // the scan failed / Wi-Fi off: uncertain, the Wi-Fi said to be unavailable
  at('2026-03-11T09:06:00Z');
  await ping(c.t.e3, weak(scan('failed', null, null)));
  at('2026-03-11T09:07:00Z');
  await ping(c.t.e3, weak(scan('wifi_off', null, null)));
  x = await row(c.ids.e3);
  assert.equal(x.state, 'LOCATION_UNCERTAIN');
  assert.deepEqual(x.qualifiers, ['WIFI_UNAVAILABLE']);
  assert.equal(x.status, 'حاضر — مكانه مش مؤكد، الواي فاي مش متاح على موبايله');
  assert.equal(await alarms(), before);
  assert.equal(await incidents(c.ids.e3), 0);
  // then a fresh scan hears the office: confirmed
  at('2026-03-11T09:10:00Z');
  await ping(c.t.e3, weak({ wifiSeen: [{ bssid: AP1, rssi: -66, ageSec: 1 }], ...scan('ok', 4, 1) }));
  assert.equal((await row(c.ids.e3)).state, 'INSIDE_CONFIRMED');
});

test('the list is unchanged for a confirmed exit, an approved outing and check-out', async () => {
  // a real exit (a strong outside fix, twice, no office Wi-Fi heard) stays «خارج المكتب بدون إذن»
  const FAR = { lat: 30.0386, lng: 31.4085, platform: 'android' };
  at('2026-03-11T10:00:00Z');
  await ping(c.t.e3, { ...FAR, accuracyM: 10, ...scan('ok', 3, 0) });
  at('2026-03-11T10:01:00Z');
  await ping(c.t.e3, { ...FAR, accuracyM: 10, ...scan('ok', 3, 0) });
  const x = await row(c.ids.e3);
  assert.equal(x.state, 'OUTSIDE_CONFIRMED');
  assert.equal(x.status, 'خارج المكتب بدون إذن');
  // silence after a confirmed exit: no «probably inside» — uncertain with the time
  at('2026-03-11T10:40:00Z');
  const y = await row(c.ids.e3);
  assert.equal(y.state, 'LOCATION_UNCERTAIN');
  assert.equal(y.status, 'حاضر — موبايله مبعتش مكانه من 12:01');
});

// ------------------------------------------------------------------------------------------------- the rule on its own
test('checkedInPresence (pure): confirmed / probable / uncertain / off / before the shift; several phones', () => {
  const now = new Date('2026-03-11T10:00:00Z');
  const ago = (m: number) => new Date(now.getTime() - m * 60000);
  const base = (x: Partial<PresenceInput>): PresenceInput => ({ now, trackingOn: true, shiftStartMin: 600, nowMin: 720, devices: [], lastPing: null,
    hhmm: (d) => d.toISOString().slice(11, 16), ...x });
  const s = (x: Partial<PresenceInput>) => checkedInPresence(base(x));
  assert.equal(s({ devices: [{ inside: true, lastPingAt: ago(3) }], lastPing: { at: ago(3), presence: 'inside_confirmed', wifiSide: 'strong' } }).state, 'INSIDE_CONFIRMED');
  assert.equal(s({ devices: [{ inside: true, lastPingAt: ago(3) }], lastPing: { at: ago(3), presence: 'exit_suspected', wifiSide: 'absent' } }).state, 'INSIDE_PROBABLE',
    'an exit not confirmed yet is not shown as one');
  // two phones: one fresh outside = outside; a stale outside phone next to a fresh inside one does not decide
  assert.equal(s({ devices: [{ inside: true, lastPingAt: ago(2) }, { inside: false, lastPingAt: ago(4) }] }).state, 'OUTSIDE_CONFIRMED');
  assert.equal(s({ devices: [{ inside: true, lastPingAt: ago(2) }, { inside: false, lastPingAt: ago(90) }] }).state, 'INSIDE_CONFIRMED');
  // silence: probable while the last confirmed reading is inside and within the hold, never when a phone is outside
  assert.equal(s({ devices: [{ inside: true, lastPingAt: ago(PRESENCE_FRESH_MIN + 1) }] }).state, 'INSIDE_PROBABLE');
  assert.equal(s({ devices: [{ inside: true, lastPingAt: ago(PRESENCE_HOLD_MIN + 1) }] }).state, 'LOCATION_UNCERTAIN');
  assert.equal(s({ devices: [{ inside: true, lastPingAt: ago(30) }, { inside: false, lastPingAt: ago(40) }] }).state, 'LOCATION_UNCERTAIN');
  // not followed / before the shift / nothing yet
  assert.equal(s({ trackingOn: false }).state, 'TRACKING_OFF');
  assert.equal(s({ trackingOn: false, devices: [{ inside: true, lastPingAt: ago(50) }] }).state, 'TRACKING_OFF', 'switched off since: not «silent»');
  assert.deepEqual([s({ nowMin: 570 }).reason, s({ nowMin: 570 }).status], ['before_shift', 'حاضر — المتابعة تبدأ 10:00']);
  assert.equal(s({}).reason, 'no_reading');
  for (const r of [s({}), s({ trackingOn: false }), s({ devices: [{ inside: null, lastPingAt: ago(1) }] })]) assert.notEqual(r.state, 'OUTSIDE_CONFIRMED');
});
