import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { harness, cast, inDomain, type Harness } from './helpers.ts';
import { DOMAINS, type Domain } from '../src/db-domains.ts';
import type { Db } from '../src/db.ts';
import type { Dbs } from '../src/db-split.ts';
import { createRouterDb } from '../src/db-router.ts';
import { nextSweepDue, nobodyFollowed, sweep } from '../src/modules/tracking.ts';
import { drain, drainWaiting, outboxJob, verifyReplicas } from '../src/split/outbox.ts';
import { markDue } from '../src/split/jobs.ts';
import { beatLooked, beatRests, bellFor, PARTNERS, restingBeat, ring, ringBeat, valueAqarAnswered, valueAqarChanged, valueAqarStillNothing } from '../src/lib/bell.ts';

/**
 * 2026-12-15 (Neon compute): a timer wakes a database only when it has something to do there. On the real split: every
 * statement that reaches crm / finance / realestate is counted.
 */
let h: Harness; let c: Awaited<ReturnType<typeof cast>>;
const touched: Record<Domain, number> = { core: 0, crm: 0, finance: 0, realestate: 0 };
const reset = () => { for (const d of DOMAINS) touched[d] = 0; };
const at = (iso: string) => { h.now.value = new Date(iso); return h.now.value; };
const due = async (name: string) => (await h.db.query(`SELECT due_at::text AS d FROM job_runs WHERE name = $1`, [name])).rows[0]?.d as string | undefined;
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; delete process.env.NOTIFY_BELL_URL; delete process.env.MIRROR_SIGNING_KEY; });

before(async () => {
  h = await harness('2026-12-15T08:00:00Z', { split: true }); c = await cast(h);
  for (const d of DOMAINS) {
    const db = h.split!.of(d) as Db; const q = db.query.bind(db), tx = db.tx.bind(db);
    db.query = ((t: string, v?: unknown[]) => { touched[d]++; return q(t, v); }) as Db['query'];
    db.tx = ((fn: never) => { touched[d]++; return tx(fn); }) as Db['tx'];
  }
});
after(async () => { await h.close(); });

test('the minute sweep: nothing is copied to the other databases, and with nothing due they are not touched', async () => {
  await sweep(h.db, at('2026-12-15T08:01:00Z'));   // the first one looks
  const events = async () => (await h.split!.core.query(`SELECT count(*)::int AS n FROM outbox`)).rows[0].n;
  const before = await events();
  reset();
  for (const m of ['02', '03', '04', '05', '06']) await sweep(h.db, at(`2026-12-15T08:${m}:10Z`));
  assert.deepEqual([touched.crm, touched.finance, touched.realestate], [0, 0, 0]);
  assert.ok(touched.core > 0, 'core still runs the attendance reminders');
  assert.equal(await events(), before, 'no outbox event for a timestamp');
  assert.ok((await verifyReplicas(h.split!)).every((x) => x.same), 'every copy equals its owner');
});

test('a follow-up rings at its minute: crm sleeps until then; a lead changed meanwhile is seen at the next beat', async () => {
  const l = await h.call(c.t.owner, 'POST', '/leads', { fullName: 'عميل الميعاد', phone: '01055550001', projectLater: true, assignees: [c.ids.e1] });
  assert.equal(l.status, 201, JSON.stringify(l.body));
  assert.equal(await due('crm'), '-infinity', 'the new lead made the pass due');
  const a = await h.call(c.t.e1, 'POST', `/leads/${l.body.lead.id}/actions`, { stage: 'following', answered: true, comment: 'كلمني بعدين', nextAt: '2026-12-15T08:40:00Z' });
  assert.equal(a.status, 201, JSON.stringify(a.body));
  const told = async () => (await h.db.query(`SELECT count(*)::int AS n FROM notifications WHERE recipient_id = $1 AND type = 'lead_due'`, [c.ids.e1])).rows[0].n;
  await sweep(h.db, at('2026-12-15T08:10:00Z'));
  const next = new Date((await due('crm'))!);
  assert.ok(next > h.now.value && next <= new Date('2026-12-15T08:40:00Z'), String(next));
  reset();
  await sweep(h.db, new Date(next.getTime() - 90_000));
  assert.equal(touched.crm, 0, 'a minute before: asleep');
  assert.equal(await told(), 0);
  await sweep(h.db, next);
  assert.equal(await told(), 1, 'at its minute');
  // a follow-up brought forward by the salesman is not missed
  at('2026-12-15T08:42:00Z');
  assert.equal((await h.call(c.t.e1, 'POST', `/leads/${l.body.lead.id}/actions`, { stage: 'following', answered: true, comment: 'بدري', nextAt: '2026-12-15T08:45:00Z' })).status, 201);
  await sweep(h.db, at('2026-12-15T08:46:00Z'));
  assert.equal(await told(), 2);
});

test('a marketing company\'s own bookkeeping in crm does not wake the leads\' pass; a change to a lead does', async () => {
  await sweep(h.db, at('2026-12-15T10:00:00Z'));
  assert.notEqual(await due('crm'), '-infinity');
  await h.db.query(`UPDATE partner_sessions SET last_seen_at = now() WHERE false`);
  await h.db.query(`UPDATE integrations SET last_error = NULL WHERE false`);
  assert.notEqual(await due('crm'), '-infinity');
  await h.db.query(`UPDATE leads SET updated_at = updated_at WHERE false`);
  assert.equal(await due('crm'), '-infinity');
});

test('a lead waiting for the first salesman online: crm sleeps all night; his opening the app brings it to him at once', async () => {
  const l = await h.call(c.t.owner, 'POST', '/leads', { fullName: 'عميل مستني', phone: '01055550077', projectLater: true, assignees: [c.ids.e1] });
  assert.equal(l.status, 201, JSON.stringify(l.body));
  await h.db.query(`UPDATE sessions SET last_seen_at = '2000-01-01' WHERE employee_id = $1`, [c.ids.e1]);
  await h.db.query(`UPDATE leads SET assigned_to = NULL, wait_pool = $2, wait_since = $3 WHERE id = $1`, [l.body.lead.id, [c.ids.e1], new Date('2026-12-15T11:00:00Z')]);
  const owner = async () => (await h.db.query(`SELECT assigned_to FROM leads WHERE id = $1`, [l.body.lead.id])).rows[0].assigned_to;
  await sweep(h.db, at('2026-12-15T11:02:00Z'));
  assert.equal(await owner(), null, 'nobody is online');
  reset();
  for (const m of ['04', '06', '08']) await sweep(h.db, at(`2026-12-15T11:${m}:00Z`));
  assert.equal(touched.crm, 0, 'not asked every minute');
  at('2026-12-15T11:10:00Z');
  assert.equal((await h.call(c.t.e1, 'GET', '/me')).status, 200);
  assert.equal(await due('crm'), '-infinity');
  await sweep(h.db, at('2026-12-15T11:10:30Z'));
  assert.equal(await owner(), c.ids.e1);
});

test('an event a relay left behind is delivered at the next beat; with none left no database is woken to look', async () => {
  const now = at('2026-12-15T09:00:00Z'); const got: string[] = [];
  const deliver = async (_: unknown, n: { title: string }) => { got.push(n.title); };
  await drainWaiting(h.split!, now, deliver);   // the first look
  reset();
  await drainWaiting(h.split!, new Date(now.getTime() + 60_000), deliver);
  assert.deepEqual([touched.crm, touched.finance, touched.realestate], [0, 0, 0]);
  // the instance ended between the commit and the delivery: only the mark is there
  await inDomain(h, 'finance', `SELECT 1`);
  await h.split!.finance.query(`INSERT INTO outbox (kind, payload, pending) VALUES ('notify', $1::jsonb, '{core}')`, [JSON.stringify({ to: c.ids.e1, type: 'message', title: 'متأخر', dedupeKey: 'left' })]);
  await markDue(h.split!.core, outboxJob('finance'));
  await drainWaiting(h.split!, new Date(now.getTime() + 120_000), deliver);
  assert.deepEqual(got, ['متأخر']);
  reset();
  await drainWaiting(h.split!, new Date(now.getTime() + 180_000), deliver);
  assert.equal(touched.finance, 0);
  // a delivery that fails stays due, and is never delivered twice
  await h.split!.finance.query(`INSERT INTO outbox (kind, payload, pending) VALUES ('notify', $1::jsonb, '{core}')`, [JSON.stringify({ to: c.ids.e1, type: 'message', title: 'تاني', dedupeKey: 'left2' })]);
  await markDue(h.split!.core, outboxJob('finance'));
  await drainWaiting(h.split!, new Date(now.getTime() + 240_000), async () => { throw new Error('core is away'); });
  assert.equal(await due(outboxJob('finance')), '-infinity');
  await drainWaiting(h.split!, new Date(now.getTime() + 300_000), deliver);
  await drain(h.split!, 'finance', deliver);
  assert.deepEqual(got, ['متأخر', 'تاني']);
});

test('a new instance checks a database before its first use — and only that one', async () => {
  const seen: string[] = [];
  const db = (d: Domain, says: Domain = d): Db => ({ query: async (t: string) => { seen.push(d); return { rows: /split_identity/.test(t) ? [{ domain: says, readable_absent: 0 }] : [], rowCount: 0 }; }, tx: async () => { throw new Error('unused'); }, end: async () => {} }) as unknown as Db;
  const make = (crm: Domain) => { const m = { core: db('core'), crm: db('crm', crm), finance: db('finance'), realestate: db('realestate') }; return { ...m, of: (d: Domain) => m[d], sameDatabase: () => false, end: async () => {} } as unknown as Dbs; };
  const r = createRouterDb(make('crm'), true);
  await r.query(`SELECT 1 FROM sessions`); await r.query(`SELECT 1 FROM sessions`);
  assert.deepEqual(seen, ['core', 'core', 'core'], 'one check, two reads');
  await assert.rejects(createRouterDb(make('finance'), true).query(`SELECT 1 FROM leads`), /DATABASE_URL_CRM points at the finance database/);
});

test('the heartbeat rests in the quiet hours, only where the bell is on', () => {
  const night = new Date('2026-12-15T20:07:00Z');
  assert.equal(restingBeat(night), false, 'bell off: every beat works');
  process.env.NOTIFY_BELL_URL = 'https://mirror.test';
  assert.equal(restingBeat(night), true);
  assert.equal(restingBeat(new Date('2026-12-15T20:15:36Z')), false, 'one in fifteen');
  assert.equal(restingBeat(new Date('2026-12-15T10:07:00Z')), false, 'the working day');
});

test('Value Aqar: «nothing new» is repeated without a database until the bell rings, for this key and this cursor only', async () => {
  const now = new Date('2026-12-15T20:00:00Z');
  valueAqarAnswered('key', 13, '100', true, now);
  assert.equal(valueAqarStillNothing('key', 13, '100', now), true);
  assert.equal(valueAqarStillNothing('key', 13, '200', now), false, 'it rang');
  assert.equal(valueAqarStillNothing('key', 12, '100', now), false);
  assert.equal(valueAqarStillNothing('other', 13, '100', now), false);
  assert.equal(valueAqarStillNothing('key', 13, null, now), false, 'no bell: the database answers');
  assert.equal(valueAqarStillNothing('key', 13, '100', new Date(now.getTime() + 3 * 3600_000)), false, 'the safety look');
  valueAqarAnswered('key', 13, '100', false, now);
  assert.equal(valueAqarStillNothing('key', 13, '100', now), false, 'there were changes');
  // a change in realestate rings; the same state does not ring again
  process.env.NOTIFY_BELL_URL = 'https://mirror.test'; process.env.MIRROR_SIGNING_KEY = 'k'.repeat(40);
  let rings = 0; globalThis.fetch = (async () => { rings++; return new Response('ok'); }) as typeof fetch;
  let last = 13; const re = { query: async () => ({ rows: [{ id: last }], rowCount: 1 }) } as never;
  await valueAqarChanged(re); await valueAqarChanged(re);
  assert.equal(rings, 1);
  last = 14; await valueAqarChanged(re);
  assert.equal(rings, 2);
});

test('the heartbeat rests by day too: until the next thing is due, or something rings', async () => {
  process.env.NOTIFY_BELL_URL = 'https://mirror.test'; process.env.MIRROR_SIGNING_KEY = 'k'.repeat(40);
  const kept = new Map<string, string>(); let down = false; let clock = 0;
  globalThis.fetch = (async (u: string, i?: RequestInit) => {
    if (down) throw new Error('down');
    if (i?.method === 'POST') { kept.set(u, String(clock)); return new Response('ok'); }
    return new Response(kept.get(u) ?? '0');
  }) as typeof fetch;
  const T = (s: string) => { const d = new Date(`2026-12-15T${s}Z`); clock = d.getTime(); return d; };
  const look = async (s: string, due: Date | null) => { const n = T(s), seen = await beatRests(n); beatLooked(n, seen, due); return seen.rests; };
  const rests = async (s: string) => (await beatRests(T(s))).rests;
  beatLooked(T('11:00:00'), { bell: null, rang: false }, null);
  assert.equal(await look('11:00:00', T('12:00:00')), false, 'a new instance looks');
  assert.equal(await rests('11:01:00'), true);
  assert.equal(await rests('11:59:00'), true);
  assert.equal(await rests('12:00:00'), false, 'due');
  await ringBeat(T('11:20:00'));
  assert.equal(await look('11:21:00', T('12:00:00')), false, 'it rang');
  assert.equal(await look('11:22:00', T('12:00:00')), false, 'and once more: the change may still have been being saved');
  assert.equal(await rests('11:23:00'), true);
  await ring(c.ids.e1, T('11:30:00'));
  assert.equal(await look('11:31:00', null), false, 'a notification rings it as well');
  assert.equal(await rests('11:32:00'), false, 'phones are followed: every beat');
  beatLooked(T('11:33:00'), { bell: String(clock), rang: false }, T('12:00:00'));
  down = true;
  assert.equal(await rests('11:34:00'), false, 'the bell does not answer: the database is asked, as before');
});

test('nobody followed: the bell is handed out in the shift, and the next look is the next reminder; followed again: as before', async () => {
  process.env.NOTIFY_BELL_URL = 'https://mirror.test'; process.env.MIRROR_SIGNING_KEY = 'k'.repeat(40);
  globalThis.fetch = ((u: string, i?: RequestInit) => (String(u).startsWith('https://mirror.test') ? Promise.resolve(new Response('0')) : realFetch(u, i))) as typeof fetch;
  // noon in Cairo, the default shift 10:00–18:00
  const now = at('2026-12-16T10:00:00Z');
  await h.db.query(`UPDATE company_settings SET tracking_enabled = true`);
  assert.equal(await nobodyFollowed(h.db), false);
  assert.equal(await nextSweepDue(h.db, now), null);
  assert.equal((await h.call(c.t.e1, 'GET', '/notifications?unread=1')).body.bell, null);
  await h.db.query(`UPDATE employees SET legacy_fields = COALESCE(legacy_fields, '{}'::jsonb) || '{"workTracking": false}'`);
  assert.equal(await nobodyFollowed(h.db), true, 'switched off person by person');
  assert.equal((await h.call(c.t.e1, 'GET', '/notifications?unread=1&bell=3')).body.bell.url, bellFor(c.ids.e1, now, 3, true)!.url);
  assert.notEqual(bellFor(PARTNERS, now, 1, true)!.url, bellFor(c.ids.e1, now, 1, true)!.url);
  const settle = () => h.db.query(`UPDATE job_runs SET due_at = '2026-12-16T22:00:00Z'`);
  const next = async (iso: string) => (await nextSweepDue(h.db, at(iso)))!.toISOString();
  await settle();
  assert.equal(await next('2026-12-16T10:00:20Z'), '2026-12-16T12:00:20.000Z', 'nothing known: two hours at most');
  assert.equal(await next('2026-12-16T15:30:20Z'), '2026-12-16T16:00:00.000Z', 'the end of the shift');
  assert.equal(await next('2026-12-16T16:00:20Z'), '2026-12-16T16:30:00.000Z', 'the check-out reminder');
  await markDue(h.split!.core, 'crm');
  assert.equal(await next('2026-12-16T10:00:20Z'), '2026-12-16T10:00:20.000Z', 'marked due: the next beat');
  await settle();
  await h.db.query(`UPDATE job_runs SET due_at = '2026-12-16T10:40:00Z' WHERE name = 'crm'`);
  assert.equal(await next('2026-12-16T10:00:20Z'), '2026-12-16T10:40:00.000Z', 'a lead\'s follow-up');
});
