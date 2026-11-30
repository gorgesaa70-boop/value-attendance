// The in-shift Confidence Engine (2026-11-30): no exit verdict without enough evidence. Replays the production pattern
// of 28 Nov (precise GPS inside ↔ a network «frozen point» ~250 m away with 98–150 m accuracy) and checks the
// hysteresis both ways.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { harness, cast, type Harness } from './helpers.ts';
import { decide, evidenceOf } from '../src/lib/tracking-confidence.ts';

let h: Harness; let c: Awaited<ReturnType<typeof cast>>;
// Office radius 100 m, margin 50 m. ~111 m per 0.001° of latitude.
const OFFICE = { lat: 30.0286, lng: 31.4085 };
const NET = { lat: 30.031051, lng: 31.4085 };    // ~272 m north: a network fix, always these exact coordinates
const OUT = (k: number) => ({ lat: 30.0306 + k * 0.000013, lng: 31.4085 }); // ~222 m, real GPS jitter
const FAR = { lat: 30.0386, lng: 31.4085 };      // ~1.1 km
before(async () => {
  h = await harness('2026-03-10T08:00:00Z'); c = await cast(h);
  await h.db.query(`INSERT INTO work_locations (name, lat, lng, radius_m) VALUES ('المكتب', $1, $2, 100)`, [OFFICE.lat, OFFICE.lng]);
  await h.call(c.t.owner, 'PATCH', '/settings', { trackingEnabled: true, trackingStaleMinutes: 0, awayMarginM: 50, checkinReminderMinutes: 0 });
});
after(async () => { await h.close(); });
const at = (iso: string) => { h.now.value = new Date(iso); };
const exits = async (about: string) =>
  (await h.db.query(`SELECT count(*)::int AS n FROM notifications WHERE recipient_id = $1 AND type = 'unauthorized_exit' AND entity_id = $2`, [c.ids.hr, about])).rows[0].n as number;
const backs = async (about: string) =>
  (await h.db.query(`SELECT count(*)::int AS n FROM notifications WHERE recipient_id = $1 AND type = 'back_in_office' AND entity_id = $2`, [c.ids.hr, about])).rows[0].n as number;
const ping = (tok: string, p: { lat: number; lng: number }, accuracyM: number) => h.call(tok, 'POST', '/tracking/ping', { ...p, accuracyM });

test('the 28 Nov pattern: GPS inside ↔ a network frozen point outside raises no alarm at all', async () => {
  at('2026-03-10T08:00:00Z');
  assert.equal((await h.call(c.t.e1, 'POST', '/attendance/check-in', {})).status, 201);
  const seq: [string, { lat: number; lng: number }, number][] = [
    ['08:05', OFFICE, 6], ['08:10', NET, 98], ['08:15', OFFICE, 4], ['08:20', NET, 141], ['08:25', NET, 104],
    ['08:30', OFFICE, 5], ['08:35', NET, 150], ['08:40', NET, 98], ['08:45', NET, 124], ['08:50', OFFICE, 7],
  ];
  for (const [t, p, acc] of seq) {
    at(`2026-03-10T${t}:00Z`);
    const r = await ping(c.t.e1, p, acc);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.notEqual(r.body.state, false, `${t}: never confirmed outside`);
  }
  assert.equal(await exits(c.ids.e1), 0, 'no exit alarm');
  assert.equal(await backs(c.ids.e1), 0, 'no «back in the office» either');
  const why = (await h.db.query(`SELECT inside FROM tracking_pings WHERE employee_id = $1 AND accuracy_m = 98 ORDER BY at`, [c.ids.e1])).rows;
  assert.ok(why.every((x) => x.inside === null), 'a weak / frozen network fix is evidence of nothing');
});

test('two moderate outside readings a minute apart confirm the exit, dated from the first; one alone does not', async () => {
  at('2026-03-10T09:00:00Z');
  await ping(c.t.e1, OFFICE, 5);
  at('2026-03-10T09:05:00Z');
  const first = await ping(c.t.e1, OUT(0), 30);
  assert.deepEqual([first.body.inside, first.body.state, first.body.recheckSeconds], [false, true, 60], 'evidence outside, not confirmed, recheck soon');
  assert.equal(await exits(c.ids.e1), 0);
  at('2026-03-10T09:05:30Z');
  const tooSoon = await ping(c.t.e1, OUT(1), 30);
  assert.equal(tooSoon.body.state, true, '30 s later: still not confirmed');
  at('2026-03-10T09:06:10Z');
  const second = await ping(c.t.e1, OUT(2), 28);
  assert.equal(second.body.state, false, 'confirmed');
  assert.equal(await exits(c.ids.e1), 1);
  const st = (await h.db.query(`SELECT away_since FROM tracking_state WHERE employee_id = $1`, [c.ids.e1])).rows[0];
  assert.equal(new Date(st.away_since).toISOString(), '2026-03-10T09:05:00.000Z', 'the exit started at the first outside reading');
  // coming back: a weak inside reading is not enough on its own, a precise one is
  at('2026-03-10T09:20:00Z');
  const weakBack = await ping(c.t.e1, OFFICE, 150);
  assert.equal(weakBack.body.state, false, 'a 150 m reading inside does not prove the return');
  at('2026-03-10T09:21:00Z');
  const back = await ping(c.t.e1, OFFICE, 12);
  assert.equal(back.body.state, true);
  assert.equal(await backs(c.ids.e1), 1);
});

test('one outside reading followed by an inside one is dropped — no alarm, no «back»', async () => {
  at('2026-03-10T10:00:00Z');
  const out = await ping(c.t.e1, OUT(5), 40);
  assert.equal(out.body.recheckSeconds, 60);
  at('2026-03-10T10:01:00Z');
  await ping(c.t.e1, OFFICE, 6);
  assert.equal(await exits(c.ids.e1), 1, 'still the one from before');
  assert.equal(await backs(c.ids.e1), 1);
});

test('a precise reading clearly outside is an exit at once (the alarm stays fast)', async () => {
  at('2026-03-10T11:00:00Z');
  const r = await ping(c.t.e1, FAR, 10);
  assert.equal(r.body.state, false);
  assert.equal(await exits(c.ids.e1), 2);
  at('2026-03-10T11:30:00Z');
  await ping(c.t.e1, OFFICE, 8);
});

test('an impossible jump is evidence of nothing', () => {
  const now = new Date('2026-03-10T12:00:00Z');
  const prev = { lat: 30.0286, lng: 31.4085, at: new Date('2026-03-10T11:59:00Z'), inside: true };
  // 5.5 km in one minute
  assert.deepEqual(evidenceOf({ lat: 30.0786, lng: 31.4085, acc: 10, at: now }, 5400, 50, false, prev), { evidence: null, why: 'impossible_jump' });
  // the same place an hour later: a real trip
  assert.equal(evidenceOf({ lat: 30.0786, lng: 31.4085, acc: 10, at: now }, 5400, 50, false, { ...prev, at: new Date('2026-03-10T11:00:00Z') }).evidence, 'outside');
  // the hysteresis band: just past the margin + accuracy is an edge reading, not outside
  assert.deepEqual(evidenceOf({ lat: 0, lng: 0, acc: 10, at: now }, 70, 50, false, null), { evidence: null, why: 'edge' });
  // unknown state + one moderate outside reading: pending
  const d = decide({ state: null, evidence: 'outside', reading: { lat: 0, lng: 0, acc: 40, at: now }, distanceM: 300, marginM: 50, pendingSince: null, prevEvidence: null });
  assert.deepEqual([d.state, d.exitAt, d.recheckSeconds], [null, null, 60]);
});
