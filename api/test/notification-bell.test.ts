import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import worker, { bell, type BellStore } from '../cloudflare-proxy/worker.js';
import { bellFor, quiet, ring } from '../src/lib/bell.ts';
import { notify } from '../src/modules/notify.ts';
import { harness, cast } from './helpers.ts';

/** 2026-12-15: in the quiet hours an open app asks the Worker's bell, not the database, until something comes. */
const KEY = 'k'.repeat(40), BASE = 'https://mirror.test';
const on = () => { process.env.MIRROR_SIGNING_KEY = KEY; process.env.NOTIFY_BELL_URL = BASE; };
const realFetch = globalThis.fetch;
afterEach(() => { delete process.env.MIRROR_SIGNING_KEY; delete process.env.NOTIFY_BELL_URL; globalThis.fetch = realFetch; });
function store() {
  const m = new Map<string, string>();
  const s: BellStore = { get: async (k) => m.get(k) ?? null, put: async (k, v) => { m.set(k, v); } };
  return s;
}
const A = '11111111-1111-4111-8111-111111111111', B = '22222222-2222-4222-8222-222222222222';
const NIGHT = new Date('2026-12-15T20:10:00Z'); // Tuesday 22:10 in Cairo

test('quiet hours: 20:45–11:30 Cairo and all of Friday; summer time too', () => {
  const q = (s: string) => quiet(new Date(s));
  assert.deepEqual([q('2026-12-15T18:30:00Z'), q('2026-12-15T18:44:00Z'), q('2026-12-15T18:45:00Z'), q('2026-12-16T09:29:00Z'), q('2026-12-16T09:30:00Z')], [false, false, true, true, false], 'the 20:30 reminders are inside the day');
  assert.equal(q('2026-12-18T10:00:00Z'), true, 'Friday noon');
  assert.equal(q('2027-07-06T17:45:00Z'), true, '20:45 in summer (UTC+3)');
});

test('the bell is given only when it is set up, in the quiet hours, to the end of the hour; each person has their own', () => {
  assert.equal(bellFor(A, NIGHT), null, 'not set up: nothing changes');
  on();
  assert.equal(bellFor(A, new Date('2026-12-15T10:00:00Z')), null, 'working hours: nothing changes');
  const a = bellFor(A, NIGHT)!;
  assert.equal(a.seconds, 50 * 60);
  assert.equal(bellFor(A, new Date('2026-12-15T21:10:00Z'), 3)!.seconds, 170 * 60, 'a newer app: every third hour, the same moment for all');
  assert.equal(bellFor(A, new Date('2026-12-16T09:10:00Z'), 3)!.seconds, 20 * 60, 'never past 11:30');
  assert.match(a.url, /^https:\/\/mirror\.test\/__bell\/[0-9a-f]{32}$/);
  assert.ok(!a.url.includes(A.slice(0, 8)), 'never the employee id');
  assert.notEqual(a.url, bellFor(B, NIGHT)!.url);
});

test('the API rings, the Worker keeps it, the app sees it; only the right signature rings', async () => {
  on();
  const env = { BELL: store(), MIRROR_SIGNING_KEY: KEY };
  globalThis.fetch = (async (u: string, i: RequestInit) => bell(new Request(u, i), env, NIGHT.getTime())) as typeof fetch;
  const a = bellFor(A, NIGHT)!.url, b = bellFor(B, NIGHT)!.url;
  const read = async (u: string) => (await bell(new Request(u), env)).text();
  assert.equal(await read(a), '0');
  await ring(A, NIGHT);
  assert.equal(await read(a), String(NIGHT.getTime()));
  assert.equal(await read(b), '0', 'nobody else');

  const post = (u: string, sig: string, e: object = env, at = NIGHT.getTime()) =>
    bell(new Request(u, { method: 'POST', headers: { 'x-va-bell-sig': sig } }), e, at).then((r) => r.status);
  assert.equal(await post(b, ''), 401);
  assert.equal(await post(b, `v1.${NIGHT.getTime() / 1000}.${'0'.repeat(64)}`), 401);
  let sent = '';
  globalThis.fetch = (async (_: string, i: RequestInit) => { sent = new Headers(i.headers).get('x-va-bell-sig')!; return new Response('ok'); }) as typeof fetch;
  await ring(A, NIGHT);
  assert.equal(await post(b, sent), 401, 'a ring for one person does not ring another');
  assert.equal(await post(a, sent, env, NIGHT.getTime() + 120_000), 401, 'nor later');
});

test('a bell that is not there never breaks a notification, and the Worker says so (the app then asks as before)', async () => {
  on();
  globalThis.fetch = (async () => { throw new Error('down'); }) as typeof fetch;
  await ring(A, NIGHT);
  const u = bellFor(A, NIGHT)!.url;
  assert.equal((await bell(new Request(u), {})).status, 503);
  const r = await worker.fetch(new Request(BASE + '/__bell/nope'), {});
  assert.equal(r.status, 404, 'never forwarded to the API');
});

test('GET /notifications hands the bell out at night, not in the day while phones are followed; a duplicate never rings', async () => {
  on();
  for (const [now, has] of [['2026-12-15T20:10:00Z', true], ['2026-12-15T10:00:00Z', false]] as const) {
    const h = await harness(now); const c = await cast(h);
    try {
      await h.db.query(`UPDATE company_settings SET tracking_enabled = true`);
      const r = await h.call(c.t.e1, 'GET', '/notifications?unread=1');
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(!!r.body.bell, has, now);
      if (has) {
        assert.equal(r.body.bell.url, bellFor(c.ids.e1, new Date(now))!.url);
        const n = { to: c.ids.e1, type: 'message', title: 'x', dedupeKey: 'bell-test' };
        assert.ok(await notify(h.db, n));
        assert.equal(await notify(h.db, n), null);
      }
    } finally { await h.close(); }
  }
});
