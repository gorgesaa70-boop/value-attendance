// 2026-12-19 (owner): the office's DDNS name — a punch from the office's own public address (the iPhone web app on the
// office Wi-Fi) stands in for a GPS that cannot tell indoors; a fake location, another address or a DNS failure never do.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { harness, cast, type Harness } from './helpers.ts';
import { normalizeDdnsHost, normalizeIp, officeByIp, setDdnsLookup } from '../src/lib/office-ip.ts';

const HOST = 'valunivo-office.ddns.net';
const OFFICE_IP = '154.180.191.236';
let answer: string[] | 'fail' = [OFFICE_IP];
let lookups = 0;
const fakeDns = async (h: string) => {
  lookups++;
  if (answer === 'fail' || h !== HOST) throw new Error('ENOTFOUND');
  return answer;
};

test('the pure rules: host names, addresses, the look-up', async () => {
  assert.equal(normalizeDdnsHost(' https://Valunivo-Office.DDNS.net/ '), HOST);
  assert.equal(normalizeDdnsHost('valunivo-office.ddns.net.'), HOST);
  for (const bad of ['', 'localhost', '154.180.191.236', 'a b.net', 'x..net', 42, null]) assert.equal(normalizeDdnsHost(bad), null, String(bad));
  assert.equal(normalizeIp('::ffff:154.180.191.236'), OFFICE_IP);
  assert.equal(normalizeIp(' 2001:DB8::1 '), '2001:db8::1');

  setDdnsLookup(fakeDns); answer = [OFFICE_IP];
  const offices = [{ id: 'o1', name: 'المكتب', ddns_host: HOST }, { id: 'o2', name: 'فرع', ddns_host: null }];
  assert.deepEqual(await officeByIp(offices, OFFICE_IP, 1000), { id: 'o1', name: 'المكتب', host: HOST });
  assert.equal(await officeByIp(offices, '1.2.3.4', 1000), null, 'another address');
  assert.equal(await officeByIp(offices, null, 1000), null, 'no trusted client address');
  assert.equal(await officeByIp([{ id: 'o2', name: 'فرع', ddns_host: null }], OFFICE_IP, 1000), null, 'no name');
  // the address just changed: the cached answer misses, the name is asked again and matches
  setDdnsLookup(fakeDns); answer = ['9.9.9.9'];
  assert.equal(await officeByIp(offices, OFFICE_IP, 2000), null);
  answer = [OFFICE_IP]; lookups = 0;
  assert.ok(await officeByIp(offices, OFFICE_IP, 2500), 'a cached miss is asked again');
  assert.equal(lookups, 1);
  answer = 'fail';
  setDdnsLookup(fakeDns);
  assert.equal(await officeByIp(offices, OFFICE_IP, 3000), null, 'a DNS failure is «no»');
  setDdnsLookup(null);
});

let h: Harness; let c: Awaited<ReturnType<typeof cast>>; let office: string;
const OFFICE = { lat: 30.0286, lng: 31.4085 };
const FAR = { lat: 30.0386, lng: 31.4085 }; // ~1.1 km
const at = (iso: string) => { h.now.value = new Date(iso); };
const fromIp = (ip: string) => ({ 'x-real-ip': ip });

before(async () => {
  if (!process.env.TEST_PG_URL) return;
  h = await harness('2026-03-11T07:00:00Z'); c = await cast(h);
  office = (await h.db.query(`INSERT INTO work_locations (name, lat, lng, radius_m) VALUES ('المكتب', $1, $2, 30) RETURNING id`, [OFFICE.lat, OFFICE.lng])).rows[0].id;
  await h.db.query(`UPDATE company_settings SET gps_required = true`);
  process.env.TRUST_PLATFORM_IP = '1';
  setDdnsLookup(fakeDns); answer = [OFFICE_IP];
});
after(async () => { delete process.env.TRUST_PLATFORM_IP; setDdnsLookup(null); if (h) await h.close(); });

test('the office screen: the owner sets / clears the DDNS name; a bad name is refused, an employee may not', { skip: !process.env.TEST_PG_URL }, async () => {
  assert.equal((await h.call(c.t.owner, 'PATCH', `/work-locations/${office}`, { ddnsHost: 'not a host' })).status, 400);
  assert.equal((await h.call(c.t.e1, 'PATCH', `/work-locations/${office}`, { ddnsHost: HOST })).status, 403);
  const r = await h.call(c.t.owner, 'PATCH', `/work-locations/${office}`, { ddnsHost: 'HTTPS://' + HOST.toUpperCase() });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.location.ddns_host, HOST);
  assert.equal((await h.call(c.t.owner, 'PATCH', `/work-locations/${office}`, { ddnsHost: '' })).body.location.ddns_host, null);
  assert.equal((await h.call(c.t.owner, 'PATCH', `/work-locations/${office}`, { ddnsHost: HOST })).body.location.ddns_host, HOST);
});

test('check-in: from the office address a far / missing location is accepted; another address, a fake location or a DNS failure are not',
  { skip: !process.env.TEST_PG_URL }, async () => {
  at('2026-03-11T08:05:00Z');
  const far = { ...FAR, accuracyM: 40 };
  assert.equal((await h.call(c.t.e2, 'POST', '/attendance/check-in', far, fromIp('1.2.3.4'))).status, 422, 'another address: the GPS decides');
  assert.equal((await h.call(c.t.e2, 'POST', '/attendance/check-in', {}, fromIp('1.2.3.4'))).status, 400, 'no location, another address');
  assert.equal((await h.call(c.t.e2, 'POST', '/attendance/check-in', { ...OFFICE, accuracyM: 10, mocked: true, mockDetection: 'mocked' },
    fromIp(OFFICE_IP))).status, 422, 'a fake location: never covered');
  answer = 'fail'; setDdnsLookup(fakeDns);
  assert.equal((await h.call(c.t.e2, 'POST', '/attendance/check-in', far, fromIp(OFFICE_IP))).status, 422, 'DNS down: the GPS decides');
  answer = [OFFICE_IP]; setDdnsLookup(fakeDns);

  const ok = await h.call(c.t.e2, 'POST', '/attendance/check-in', far, fromIp(OFFICE_IP));
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  const au = (await h.db.query(`SELECT after FROM audit_log WHERE action = 'attendance.check_in' AND actor_id = $1 ORDER BY at DESC LIMIT 1`, [c.ids.e2])).rows[0];
  assert.equal(au.after.officeIp, 'المكتب');

  const noLoc = await h.call(c.t.e3, 'POST', '/attendance/check-in', {}, fromIp(OFFICE_IP));
  assert.equal(noLoc.status, 201, JSON.stringify(noLoc.body));
  const row = (await h.db.query(`SELECT geofence_status, check_in_lat FROM attendance WHERE employee_id = $1`, [c.ids.e3])).rows[0];
  assert.deepEqual([row.geofence_status, row.check_in_lat], ['inside', null]);
});

test('a forged client-address header is not trusted off the platform', { skip: !process.env.TEST_PG_URL }, async () => {
  at('2026-03-11T08:06:00Z');
  delete process.env.TRUST_PLATFORM_IP;
  try {
    assert.equal((await h.call(c.t.e1, 'POST', '/attendance/check-in', { ...FAR, accuracyM: 40 }, fromIp(OFFICE_IP))).status, 422);
  } finally { process.env.TRUST_PLATFORM_IP = '1'; }
});
