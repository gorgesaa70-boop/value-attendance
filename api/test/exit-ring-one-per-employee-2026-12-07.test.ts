// 2026-12-07 (2) — ONE UNAUTHORIZED DEPARTURE = ONE AUDIBLE RING FOR THE EMPLOYEE, HOWEVER MANY PHONES ARE SIGNED IN.
// The departure belongs to the employee (server-owned «departure episode»), not to a phone:
//  • a current phone asks before it rings (`exitClaim`); the server answers «ring» to the first phone only — two phones,
//    simultaneous claims, replays, later readings and the 20-minute window sliding on all get «already rung»;
//  • a current phone is never pushed the ring (it rings by itself only on the server's «yes»);
//  • an older phone (no `exitClaim`) is pushed the ring on THAT phone only — never every phone of the account, never a
//    browser — and not at all when it already rang by itself (`localAlarm`);
//  • the office Wi-Fi heard again by the asking phone (its reading, or its own «heard N s ago») ends the episode: a new
//    departure rings again; an approved permission / visit, a scan with the Wi-Fi off, a failed / stale scan never ring.
// Real HTTP API on a real PostgreSQL database; FCM is a local stub (no message leaves the machine). Synthetic data only.
import { generateKeyPairSync } from 'node:crypto';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { harness, cast, PW, type Harness } from './helpers.ts';

// FCM on, against a stub: set before the first push reads it (fcm.ts keeps the account once read)
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
process.env.FCM_SERVICE_ACCOUNT = JSON.stringify({ type: 'service_account', project_id: 'stub-project', client_email: 'stub@stub.iam.gserviceaccount.com',
  private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() });
type Sent = { token: string; type: string; ring: string | undefined };
const sent: Sent[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
  const u = String(url instanceof Request ? url.url : url);
  if (u.startsWith('https://oauth2.googleapis.com/')) return new Response(JSON.stringify({ access_token: 'stub', expires_in: 3600 }), { status: 200 });
  if (u.startsWith('https://fcm.googleapis.com/')) {
    const m = JSON.parse(String(init?.body ?? '{}')).message ?? {};
    sent.push({ token: m.token, type: m.data?.type, ring: m.data?.ring });
    return new Response('{}', { status: 200 });
  }
  return realFetch(url as never, init);
}) as typeof fetch;

let h: Harness; let c: Awaited<ReturnType<typeof cast>>;
const OFFICE = { lat: 10.0, lng: 20.0 };
const FAR = { lat: 10.0100, lng: 20.0 }; // ~1.1 km
const AP = '02:aa:bb:cc:dd:01';
const heard = { wifiSeen: [{ bssid: AP, rssi: -55, ageSec: 3 }], wifiScan: { status: 'ok', fresh: 6, ageSec: 3 } };
const gone = { wifiScan: { status: 'ok', fresh: 5, ageSec: 2 } }; // a fresh, successful scan: other networks, not the office
const at = (iso: string) => { h.now.value = new Date(iso); };
const TOKEN_A = 'tokenA'.padEnd(40, 'a'), TOKEN_B = 'tokenB'.padEnd(40, 'b');
let phoneA = '', phoneB = '';

const ping = async (phone: string, p: { lat: number; lng: number }, extra: Record<string, unknown> = {}) => {
  const r = await h.call(phone, 'POST', '/tracking/ping', { ...p, accuracyM: 10, platform: 'android', ...extra });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
};
/** a current phone: says whether it asks (exitClaim false on an ordinary reading) */
const reading = (phone: string, p: { lat: number; lng: number }, extra: Record<string, unknown> = {}) => ping(phone, p, { exitClaim: false, ...extra });
const claim = (phone: string, p: { lat: number; lng: number }, extra: Record<string, unknown> = {}) => ping(phone, p, { ...gone, exitClaim: true, ...extra });
const rows = async () => (await h.db.query(`SELECT dedupe_key FROM notifications WHERE recipient_id = $1 AND type = 'unauthorized_exit_self' ORDER BY created_at`,
  [c.ids.e1])).rows.map((x) => x.dedupe_key as string);
const selfPushes = () => sent.filter((s) => s.type === 'unauthorized_exit_self');

const signIn = async (deviceId: string) => {
  const r = await h.call(null, 'POST', '/auth/login', { identifier: 'E1', password: PW, deviceId });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.token as string;
};
const startDay = async (day: string) => {
  at(`${day}T08:05:00Z`);
  const r = await h.call(phoneA, 'POST', '/attendance/check-in', {});
  assert.equal(r.status, 201, JSON.stringify(r.body));
  at(`${day}T08:10:00Z`);
  await reading(phoneA, OFFICE, heard);
  await reading(phoneB, OFFICE, heard);
};

before(async () => {
  h = await harness('2026-03-11T07:30:00Z'); c = await cast(h);
  const office = (await h.db.query(`INSERT INTO work_locations (name, lat, lng, radius_m) VALUES ('O', $1, $2, 100) RETURNING id`, [OFFICE.lat, OFFICE.lng])).rows[0].id;
  await h.db.query(`UPDATE employees SET device_lock = false WHERE id = $1`, [c.ids.e1]);
  await h.call(c.t.owner, 'PATCH', '/settings', { trackingEnabled: true, trackingStaleMinutes: 0, awayMarginM: 50, checkinReminderMinutes: 0 });
  assert.equal((await h.call(c.t.owner, 'PATCH', `/work-locations/${office}`, { wifi: [{ bssid: AP, ssid: 'NET' }] })).status, 200);
  phoneA = await signIn('phone-a-000000000001');
  phoneB = await signIn('phone-b-000000000002');
  assert.equal((await h.call(phoneA, 'POST', '/me/push-token', { token: TOKEN_A, platform: 'android' })).status < 300, true);
  assert.equal((await h.call(phoneB, 'POST', '/me/push-token', { token: TOKEN_B, platform: 'android' })).status < 300, true);
});
after(async () => { globalThis.fetch = realFetch; await h.close(); });

test('two phones, one departure: the first phone to confirm is told «ring», the second «already rung» — one ring, no push', async () => {
  await startDay('2026-03-11');
  sent.length = 0;
  at('2026-03-11T09:00:00Z');
  await reading(phoneA, OFFICE, gone);
  await reading(phoneB, OFFICE, gone);
  at('2026-03-11T09:01:10Z');
  const a = await claim(phoneA, OFFICE);
  assert.deepEqual([a.exitRing, a.exitReason], [true, 'opened'], 'phone A rings');
  at('2026-03-11T09:01:20Z');
  const b = await claim(phoneB, OFFICE);
  assert.deepEqual([b.exitRing, b.exitReason], [false, 'rung'], 'phone B: the same departure already rang');
  assert.equal((await rows()).length, 1, 'one departure, one notification');
  assert.equal(selfPushes().length, 0, 'current phones ring by themselves on the answer — never pushed the ring');
});

test('the same departure never rings again: replays, later readings, the 20-minute window sliding on (an hour outside)', async () => {
  for (let m = 2; m <= 62; m += 4) {
    const t = new Date(Date.parse('2026-03-11T09:00:30Z') + m * 60_000).toISOString();
    at(t);
    const a = await claim(phoneA, FAR);
    assert.equal(a.exitRing, false, `${t}: phone A asked again`);
    const b = await claim(phoneB, FAR);
    assert.equal(b.exitRing, false, `${t}: phone B asked again`);
  }
  assert.equal((await rows()).length, 1, 'still one notification after an hour outside');
  assert.equal(selfPushes().length, 0);
});

test('back in the office (the asking phone heard it) ends the departure: a new one rings once again', async () => {
  at('2026-03-11T10:10:00Z');
  await reading(phoneA, OFFICE, heard);   // phone A back on the office Wi-Fi; phone B's scan missed it
  await reading(phoneB, OFFICE, {});
  at('2026-03-11T10:30:00Z');
  await reading(phoneA, OFFICE, gone);
  await reading(phoneB, OFFICE, gone);
  at('2026-03-11T10:31:10Z');
  // phone B (no office reading since the first ring) asks first: that is still the open departure for it
  const b = await claim(phoneB, FAR);
  assert.deepEqual([b.exitRing, b.exitReason], [false, 'rung']);
  const a = await claim(phoneA, FAR);
  assert.deepEqual([a.exitRing, a.exitReason], [true, 'opened'], 'phone A came back and left again: a new departure');
  at('2026-03-11T10:32:00Z');
  assert.equal((await claim(phoneB, FAR)).exitRing, false, 'and phone B does not ring that one either');
  assert.equal((await rows()).length, 2);
});

test('the phone\'s own word that it heard the office (its reading never reached the server) ends the departure too', async () => {
  at('2026-03-11T11:00:00Z');
  const a0 = await claim(phoneA, FAR);
  assert.equal(a0.exitRing, false, 'still the second departure');
  at('2026-03-11T11:05:00Z');
  const a = await claim(phoneA, FAR, { wifiPresentAgoSec: 120 });
  assert.deepEqual([a.exitRing, a.exitReason], [true, 'opened'], 'heard 2 minutes ago = it came back since');
  assert.equal((await rows()).length, 3);
});

test('two phones asking at the same instant: exactly one «ring»', async () => {
  await startDay('2026-03-12');
  at('2026-03-12T09:00:00Z');
  await reading(phoneA, OFFICE, gone);
  await reading(phoneB, OFFICE, gone);
  at('2026-03-12T09:01:10Z');
  const before = (await rows()).length;
  const answers = await Promise.all([claim(phoneA, FAR), claim(phoneB, FAR), claim(phoneA, FAR), claim(phoneB, FAR)]);
  assert.equal(answers.filter((x) => x.exitRing === true).length, 1, JSON.stringify(answers.map((x) => x.exitReason)));
  assert.equal((await rows()).length, before + 1);
});

test('an older phone (no claim): the server decides, and pushes the ring to THAT phone only — none when it rang itself', async () => {
  await startDay('2026-03-15');
  sent.length = 0;
  at('2026-03-15T09:00:00Z');
  const before = (await rows()).length;
  await ping(phoneB, OFFICE, gone);                    // an older app: no exitClaim at all (GPS still in: not yet)
  assert.equal((await rows()).length, before);
  at('2026-03-15T09:01:10Z');
  const r = await ping(phoneB, OFFICE, gone);          // two successful scans without the office: confirmed
  assert.equal(r.exitRing, undefined, 'an older phone is not answered a claim');
  assert.equal((await rows()).length, before + 1);
  assert.deepEqual(selfPushes().map((s) => [s.token, s.ring]), [[TOKEN_B, '1']], 'rung on phone B only, as a ring');
  // the same departure, later: no second push; the other (current) phone asking is told «already rung»
  at('2026-03-15T09:30:00Z');
  await ping(phoneB, FAR, gone);
  assert.equal((await claim(phoneA, FAR)).exitRing, false);
  assert.equal(selfPushes().length, 1);
  // an older phone that already rang by itself (localAlarm): recorded, never pushed
  await startDay('2026-03-16');
  sent.length = 0;
  at('2026-03-16T09:00:00Z');
  await ping(phoneB, FAR, { ...gone, localAlarm: true });
  assert.equal(selfPushes().length, 0);
  assert.equal((await claim(phoneA, FAR)).exitRing, false, 'and no other phone rings it');
});

test('no ring: an approved visit, a scan with the Wi-Fi off, a failed / stale scan, the office heard, no office Wi-Fi reading', async () => {
  await startDay('2026-03-17');
  const before = (await rows()).length;
  at('2026-03-17T09:00:00Z');
  for (const extra of [
    { wifiScan: { status: 'ok', fresh: 5, ageSec: 2, radioOff: true } },   // Wi-Fi switched off («scanning always»)
    { wifiScan: { status: 'failed' } }, { wifiScan: { status: 'stale', fresh: 0, ageSec: 400 } },
    { wifiScan: { status: 'wifi_off' } }, { wifiScan: { status: 'no_permission' } }, { wifiScan: { status: 'location_off' } },
    { wifiScan: { status: 'ok', fresh: 0, ageSec: 2 } }, { wifiScan: undefined }, heard,
  ]) {
    const r = await claim(phoneA, FAR, extra);
    assert.deepEqual([r.exitRing, r.exitReason], [false, 'not_confirmed'], JSON.stringify(extra));
  }
  // an approved visit covering the departure
  const v = await h.call(phoneA, 'POST', '/outings', { kind: 'visit', expectedReturn: '14:00', reason: 'معاينة شقة للعميل' });
  assert.equal(v.status, 201, JSON.stringify(v.body));
  assert.equal((await h.call(c.t.hr, 'POST', `/outings/${v.body.outing.id}/decision`, { decision: 'approve' })).status, 200);
  at('2026-03-17T09:10:00Z');
  const r = await claim(phoneA, FAR);
  assert.deepEqual([r.exitRing, r.exitReason], [false, 'authorized']);
  assert.equal((await rows()).length, before, 'nothing rang');
});
