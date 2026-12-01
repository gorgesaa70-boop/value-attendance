// Out on an approved permission / visit when the shift starts = not late for that time (2026-12-01, owner):
//  - a permission (إذن ساعات): late only for the minutes past its APPROVED return time;
//  - a visit (معاينة): no fixed return — never late for the time out on it;
//  - no «didn't check in» reminder while he is out on it.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { harness, cast, type Harness } from './helpers.ts';
import { outingLateCover, outingOpenAt, type OutingSpan } from '../src/modules/attendance-calc.ts';

let h: Harness; let c: Awaited<ReturnType<typeof cast>>; let grace = 0;
// 2026-03-11 Wed, Cairo = UTC+2, shift 10:00 (08:00Z)
const OFFICE = { lat: 30.0286, lng: 31.4085 };
const DAY = '2026-03-11';
const at = (iso: string) => { h.now.value = new Date(iso); };
const notes = async (emp: string, type: string) =>
  (await h.db.query(`SELECT count(*)::int AS n FROM notifications WHERE recipient_id = $1 AND type = $2`, [emp, type])).rows[0].n as number;

before(async () => {
  h = await harness('2026-03-11T06:00:00Z'); c = await cast(h);
  await h.db.query(`INSERT INTO work_locations (name, lat, lng, radius_m) VALUES ('المكتب', $1, $2, 100)`, [OFFICE.lat, OFFICE.lng]);
  await h.call(c.t.owner, 'PATCH', '/settings', { trackingEnabled: true, awayMarginM: 50, checkinReminderMinutes: 15, trackingStaleMinutes: 0 });
  grace = (await h.db.query(`SELECT late_grace_minutes FROM work_schedules WHERE is_default`)).rows[0].late_grace_minutes;
});
after(async () => { await h.close(); });

async function approvedOuting(tok: string, kind: 'permission' | 'visit', ret: string) {
  const r = await h.call(tok, 'POST', '/outings', { kind, expectedReturn: ret, reason: 'مشوار قبل الحضور' });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const d = await h.call(c.t.hr, 'POST', `/outings/${r.body.outing.id}/decision`, { decision: 'approve' });
  assert.equal(d.status, 200, JSON.stringify(d.body));
}

async function back(tok: string) {
  const r = await h.call(tok, 'POST', '/outings/return', { ...OFFICE, accuracyM: 10 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.checkedIn, true, JSON.stringify(r.body));
  return r.body.attendance;
}

async function monthDay(emp: string) {
  const r = await h.call(c.t.hr, 'GET', `/attendance?employeeId=${emp}&month=2026-03`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.days.find((d: any) => d.date === DAY);
}

test('the rule itself (pure)', () => {
  const span = (kind: 'permission' | 'visit', from: string, ret: string, returned: string | null = null): OutingSpan =>
    ({ day: DAY, kind, from_at: `${DAY}T${from}:00+02:00`, expected_return_at: `${DAY}T${ret}:00+02:00`, returned_at: returned && `${DAY}T${returned}:00+02:00` });
  const inAt = (t: string) => `${DAY}T${t}:00+02:00`;
  // permission 08:30 → 11:00, in at 10:40: the 40 minutes are covered
  assert.equal(outingLateCover(inAt('10:40'), '10:00', DAY, [span('permission', '08:30', '11:00')]), 40);
  // permission 08:30 → 10:30, in at 11:10: 30 covered, 40 late
  assert.equal(outingLateCover(inAt('11:10'), '10:00', DAY, [span('permission', '08:30', '10:30')]), 30);
  // visit 08:30 (return «10:30»), in at 11:30: no fixed return — all 90 covered
  assert.equal(outingLateCover(inAt('11:30'), '10:00', DAY, [span('visit', '08:30', '10:30')]), 90);
  // a permission that starts after the shift start: the time before it stays late
  assert.equal(outingLateCover(inAt('11:00'), '10:00', DAY, [span('permission', '10:30', '11:00')]), 30);
  // a permission + its approved extension: one stretch
  assert.equal(outingLateCover(inAt('11:20'), '10:00', DAY, [span('permission', '08:30', '10:30'), span('permission', '10:15', '11:30')]), 80);
  // on time: nothing to cover
  assert.equal(outingLateCover(inAt('09:55'), '10:00', DAY, [span('permission', '08:30', '11:00')]), 0);
  // open now: a permission before its return time, a visit until he is back
  assert.equal(outingOpenAt(10 * 60 + 20, DAY, [span('permission', '08:30', '10:30')]), true);
  assert.equal(outingOpenAt(10 * 60 + 40, DAY, [span('permission', '08:30', '10:30')]), false);
  assert.equal(outingOpenAt(12 * 60, DAY, [span('visit', '08:30', '10:30')]), true);
  assert.equal(outingOpenAt(12 * 60, DAY, [span('visit', '08:30', '10:30', '11:30')]), false);
});

test('out before the shift: no «didn\'t check in» reminder and no absence while the outing lasts', async () => {
  at('2026-03-11T06:30:00Z'); // 08:30
  await approvedOuting(c.t.e1, 'permission', '11:00');
  await approvedOuting(c.t.e2, 'permission', '10:30');
  await approvedOuting(c.t.e3, 'visit', '10:30');
  at('2026-03-11T08:20:00Z'); // 10:20: the reminder time (start + 15)
  await h.call(c.t.hr, 'GET', '/tracking/live'); // runs the sweep
  assert.equal(await notes(c.ids.solo, 'checkin_reminder'), 1, 'the sweep ran: no outing, no check-in → reminded');
  for (const e of [c.ids.e1, c.ids.e2, c.ids.e3]) assert.equal(await notes(e, 'checkin_reminder'), 0, 'out on an approved outing');
  assert.equal((await monthDay(c.ids.e1)).status, 'not_yet');
  assert.equal((await monthDay(c.ids.e3)).status, 'not_yet');
});

test('a permission: back before its return time = not late', async () => {
  at('2026-03-11T08:40:00Z'); // 10:40
  const a = await back(c.t.e1);
  assert.deepEqual([a.isLate, a.lateMinutes], [false, 0]);
  const d = await monthDay(c.ids.e1);
  assert.deepEqual([d.status, d.attendance.isLate, d.attendance.lateMinutes], ['present', false, 0]);
});

test('a permission: back after its approved return time = late for the minutes past it', async () => {
  assert.ok(grace < 40, 'the default grace is below the 40 minutes of this case');
  at('2026-03-11T09:10:00Z'); // 11:10, approved until 10:30
  const a = await back(c.t.e2);
  assert.deepEqual([a.isLate, a.lateMinutes], [true, 40]);
  const d = await monthDay(c.ids.e2);
  assert.deepEqual([d.attendance.isLate, d.attendance.lateMinutes], [true, 40]);
  const board = (await h.call(c.t.hr, 'GET', '/attendance/board')).body.board;
  assert.equal(board.find((x: any) => x.employeeId === c.ids.e2).attendance.lateMinutes, 40);
  assert.equal(board.find((x: any) => x.employeeId === c.ids.e1).attendance.isLate, false);
});

test('a visit: no fixed return — never late for the time out on it', async () => {
  at('2026-03-11T09:30:00Z'); // 11:30, its «10:30» passed
  const a = await back(c.t.e3);
  assert.deepEqual([a.isLate, a.lateMinutes], [false, 0]);
  const d = await monthDay(c.ids.e3);
  assert.deepEqual([d.attendance.isLate, d.attendance.lateMinutes], [false, 0]);
  const sum = (await h.call(c.t.hr, 'GET', `/attendance?employeeId=${c.ids.e3}&month=2026-03`)).body.summary;
  assert.equal(sum.lateArrivals, 0);
});
