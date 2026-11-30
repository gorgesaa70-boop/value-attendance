// Phase 2 / audit defect D1 — a wrong phone clock never makes an online punch «offline». The server's time is the
// record's time; the drift is recorded apart (evidence flag `clock_drift`, reply `deviceClock`); only a punch the app
// marked as recorded offline (`offlineAt`) is refused, audited and reported to HR.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { harness, cast, type Harness } from './helpers.ts';

let h: Harness; let c: Awaited<ReturnType<typeof cast>>;
const at = (iso: string) => { h.now.value = new Date(iso); };
const seen = (id: string, iso: string) => h.db.query(`UPDATE sessions SET last_seen_at = $2 WHERE employee_id = $1`, [id, iso]);
const minus = (min: number) => new Date(h.now.value.getTime() - min * 60_000).toISOString();
const lastEvent = async (emp: string) => (await h.db.query(
  `SELECT step, state, offline, flags, device_time, used_time, server_received_at FROM attendance_events WHERE employee_id = $1
    ORDER BY server_received_at DESC, created_at DESC LIMIT 1`, [emp])).rows[0];
const refusedAudits = async () => Number((await h.db.query(`SELECT count(*) n FROM audit_log WHERE action = 'attendance.offline_refused'`)).rows[0].n);

before(async () => { h = await harness('2026-03-10T08:00:00Z'); c = await cast(h); });
after(async () => { await h.close(); });

test('online check-in, phone clock 15 min slow, session seen a minute ago → accepted at the server time, drift recorded apart', async () => {
  at('2026-03-10T09:00:00Z'); await seen(c.ids.e1, '2026-03-10T08:59:00Z');
  const r = await h.call(c.t.e1, 'POST', '/attendance/check-in', { deviceTime: minus(15) });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(new Date(r.body.attendance.checkIn).toISOString(), '2026-03-10T09:00:00.000Z');
  assert.equal(r.body.attendance.checkInOffline, false);
  assert.deepEqual(r.body.deviceClock, { driftSeconds: 900, used: false, warning: 'device_clock_drift' });
  const ev = await lastEvent(c.ids.e1);
  assert.deepEqual([ev.state, ev.offline], ['accepted', false]);
  assert.ok(ev.flags.includes('clock_drift') && !ev.flags.includes('offline'), String(ev.flags));
  assert.equal(ev.used_time.toISOString(), '2026-03-10T09:00:00.000Z', 'the server time is used');
  assert.equal(ev.device_time.toISOString(), '2026-03-10T08:45:00.000Z', 'the phone claim is kept as evidence only');
});

test('online check-out, phone clock 40 min slow → accepted (never blocked by the clock)', async () => {
  at('2026-03-10T16:00:00Z'); await seen(c.ids.e1, '2026-03-10T15:59:30Z');
  const r = await h.call(c.t.e1, 'POST', '/attendance/check-out', { deviceTime: minus(40) });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(new Date(r.body.attendance.checkOut).toISOString(), '2026-03-10T16:00:00.000Z');
  const ev = await lastEvent(c.ids.e1);
  assert.deepEqual([ev.step, ev.state, ev.offline], ['check_out', 'accepted', false]);
  assert.ok(ev.flags.includes('clock_drift'));
});

test('a phone clock that is fast is treated the same way: accepted, flagged', async () => {
  at('2026-03-11T08:00:00Z'); await seen(c.ids.e2, '2026-03-11T07:59:00Z');
  const r = await h.call(c.t.e2, 'POST', '/attendance/check-in', { deviceTime: minus(-20) });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.deviceClock.driftSeconds, -1200);
  assert.ok((await lastEvent(c.ids.e2)).flags.includes('clock_drift'));
});

test('online punch with a correct phone clock → accepted, no drift flag, no clock warning', async () => {
  at('2026-03-11T08:05:00Z'); await seen(c.ids.e3, '2026-03-11T08:04:00Z');
  const r = await h.call(c.t.e3, 'POST', '/attendance/check-in', { deviceTime: minus(0.2) });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.deviceClock, undefined);
  const ev = await lastEvent(c.ids.e3);
  assert.ok(!ev.flags.includes('clock_drift') && !ev.flags.includes('offline'), String(ev.flags));
});

test('explicitly offline check-in and check-out → refused, audited, HR told; nothing recorded as attendance', async () => {
  const before = await refusedAudits();
  at('2026-03-12T09:00:00Z');
  const i = await h.call(c.t.sm1, 'POST', '/attendance/check-in', { offlineAt: '2026-03-12T08:30:00Z', deviceTime: '2026-03-12T08:30:00Z' });
  assert.deepEqual([i.status, i.body.error?.details?.reason], [409, 'offline_not_allowed']);
  assert.equal((await h.db.query(`SELECT count(*)::int n FROM attendance WHERE employee_id = $1`, [c.ids.sm1])).rows[0].n, 0);
  // an open day, then an offline check-out
  assert.equal((await h.call(c.t.sm1, 'POST', '/attendance/check-in', {})).status, 201);
  at('2026-03-12T17:00:00Z');
  const o = await h.call(c.t.sm1, 'POST', '/attendance/check-out', { offlineAt: '2026-03-12T16:30:00Z' });
  assert.deepEqual([o.status, o.body.error?.details?.reason], [409, 'offline_not_allowed']);
  const day = (await h.db.query(`SELECT check_out_at FROM attendance WHERE employee_id = $1`, [c.ids.sm1])).rows[0];
  assert.equal(day.check_out_at, null, 'the day stays open: the offline check-out was not recorded');
  assert.equal(await refusedAudits(), before + 2);
  const ev = await lastEvent(c.ids.sm1);
  assert.deepEqual([ev.state, ev.offline], ['refused', true]);
  const hr = (await h.call(c.t.hr, 'GET', '/notifications')).body.notifications.filter((n: any) => n.type === 'offline_attendance' && n.entity_id === c.ids.sm1);
  assert.ok(hr.length >= 1, 'HR told');
});
