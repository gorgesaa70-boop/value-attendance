// 2026-12-02 (production: اميره 12-01 16:37 / 12-02 17:43) — a permission / visit approved while the employee is still at
// her desk was closed by her very next inside reading («returned» by geofence, before she even left), so going out a few
// minutes later raised «خروج غير مصرح» to her manager and the administrative officer. Now it closes only after she
// really went out; and «الموظفين دلوقتي» says where the phone puts her, not only that she checked in.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { harness, cast, type Harness } from './helpers.ts';

let h: Harness; let c: Awaited<ReturnType<typeof cast>>;
// 2026-03-11 Wed, Cairo = UTC+2, default shift 10:00–18:00 (08:00–16:00Z)
const OFFICE = { lat: 30.0286, lng: 31.4085 };
const FAR = { lat: 30.0386, lng: 31.4085 }; // ~1.1 km
const at = (iso: string) => { h.now.value = new Date(iso); };
const ping = async (tok: string, p: { lat: number; lng: number }) => {
  const r = await h.call(tok, 'POST', '/tracking/ping', { ...p, accuracyM: 10, platform: 'android' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
};
const exits = async (emp: string) =>
  (await h.db.query(`SELECT count(*)::int AS n FROM notifications WHERE type = 'unauthorized_exit' AND entity_id::text = $1::text`, [emp])).rows[0].n as number;
const returnedAt = async (id: string) => (await h.db.query(`SELECT returned_at FROM outing_requests WHERE id = $1`, [id])).rows[0].returned_at as Date | null;
const presence = async (emp: string) => {
  const r = await h.call(c.t.hr, 'GET', '/dashboard/presence');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.presence.rows.find((x: any) => x.id === emp)?.status as string;
};

before(async () => {
  h = await harness('2026-03-11T07:30:00Z'); c = await cast(h);
  await h.db.query(`INSERT INTO work_locations (name, lat, lng, radius_m) VALUES ('المكتب', $1, $2, 100)`, [OFFICE.lat, OFFICE.lng]);
  await h.call(c.t.owner, 'PATCH', '/settings', { trackingEnabled: true, trackingStaleMinutes: 0, awayMarginM: 50, checkinReminderMinutes: 0 });
  at('2026-03-11T08:05:00Z');
  for (const t of [c.t.e1, c.t.e2]) assert.equal((await h.call(t, 'POST', '/attendance/check-in', {})).status, 201);
});
after(async () => { await h.close(); });

test('approved at her desk: the next inside readings do not close it; she leaves → no «خروج غير مصرح»; back → closed', async () => {
  at('2026-03-11T09:00:00Z'); // 11:00
  await ping(c.t.e1, OFFICE);
  const o = await h.call(c.t.e1, 'POST', '/outings', { kind: 'permission', expectedReturn: '13:00', reason: 'مشوار' });
  assert.equal(o.status, 201, JSON.stringify(o.body));
  assert.equal((await h.call(c.t.sm1, 'POST', `/outings/${o.body.outing.id}/decision`, { decision: 'approve' })).status, 200);
  at('2026-03-11T09:01:00Z');
  await ping(c.t.e1, OFFICE);
  at('2026-03-11T09:05:00Z');
  await ping(c.t.e1, OFFICE);
  assert.equal(await returnedAt(o.body.outing.id), null, 'still at her desk: the permission stays open');
  const before = await exits(c.ids.e1);
  at('2026-03-11T09:10:00Z');
  await ping(c.t.e1, FAR);
  at('2026-03-11T09:11:00Z');
  await ping(c.t.e1, FAR);
  assert.equal(await exits(c.ids.e1), before, 'she left on her approved permission: no alarm');
  assert.equal(await presence(c.ids.e1), 'خارج المكتب بإذن ساعات');
  at('2026-03-11T10:00:00Z');
  await ping(c.t.e1, OFFICE);
  assert.ok(await returnedAt(o.body.outing.id), 'back inside after going out: closed');
  assert.equal(await presence(c.ids.e1), 'داخل المكتب');
});

test('«الموظفين دلوقتي»: checked in but his phone puts him outside → خارج المكتب بدون إذن; no fresh reading → since when', async () => {
  at('2026-03-11T10:30:00Z'); // 12:30
  await ping(c.t.e2, OFFICE);
  assert.equal(await presence(c.ids.e2), 'داخل المكتب');
  at('2026-03-11T10:40:00Z');
  await ping(c.t.e2, FAR);
  at('2026-03-11T10:41:00Z');
  await ping(c.t.e2, FAR);
  assert.equal(await presence(c.ids.e2), 'خارج المكتب بدون إذن');
  at('2026-03-11T11:30:00Z'); // no reading for 49 minutes: never «outside» from silence; says since when (2026-12-07)
  assert.equal(await presence(c.ids.e2), 'حاضر — موبايله مبعتش مكانه من 12:41');
});
