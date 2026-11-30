import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { harness, cast, type Harness } from './helpers.ts';

/**
 * Today is not an absence before the shift has started: until the shift start + grace (default 10:00 + 15 min,
 * Cairo) a working day without a check-in is «not_yet» — not absent in the monthly report, the today board or the
 * dashboards; after it, absent as before. Past days are unchanged.
 */
let h: Harness; let c: Awaited<ReturnType<typeof cast>>;

before(async () => {
  h = await harness('2026-11-30T06:00:00Z'); // Monday 08:00 Cairo
  c = await cast(h);
});
after(async () => { await h?.close(); });

const today = async () => {
  const r = await h.call(c.t.owner, 'GET', `/attendance?employeeId=${c.ids.e1}&month=2026-11`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return { day: r.body.days.find((d: any) => d.date === '2026-11-30'), summary: r.body.summary };
};
const board = async () => {
  const r = await h.call(c.t.owner, 'GET', '/attendance/board');
  assert.equal(r.status, 200);
  return r.body.board.find((x: any) => x.employeeId === c.ids.e1);
};

test('before the shift: «not_yet», not counted as absence or as a working day', async () => {
  const { day, summary } = await today();
  assert.equal(day.status, 'not_yet');
  const absentBefore = summary.unapprovedAbsenceDays;
  assert.equal((await board()).dayStatus, 'not_yet');
  const owner = await h.call(c.t.owner, 'GET', '/dashboard/owner?view=employees');
  assert.equal(owner.status, 200);
  const find = (o: any): any => o && typeof o === 'object'
    ? (o.label === 'الغياب' && 'value' in o ? o : Object.values(o).map(find).find(Boolean)) : undefined;
  assert.equal(find(owner.body)?.value, 0, 'the absence tile is 0 before the shift');
  // the 10:14 edge: still within the grace
  h.now.value = new Date('2026-11-30T08:14:00Z');
  assert.equal((await today()).day.status, 'not_yet');
  // after the shift start + grace: an absence, counted
  h.now.value = new Date('2026-11-30T08:16:00Z');
  const after1 = await today();
  assert.equal(after1.day.status, 'absent');
  assert.equal(after1.summary.unapprovedAbsenceDays, absentBefore + 1);
  assert.equal((await board()).dayStatus, 'absent');
});

test('a check-in before the shift: present, never «not_yet»', async () => {
  h.now.value = new Date('2026-11-30T07:30:00Z'); // 09:30 Cairo
  await h.db.query(`INSERT INTO attendance (employee_id, work_date, schedule_start, schedule_end, late_grace_minutes, early_grace_minutes,
      overtime_enabled, overtime_min_minutes, check_in_at, original_check_in_at, source)
    VALUES ($1, '2026-11-30', '10:00', '18:00', 15, 0, false, 30, '2026-11-30T07:25:00Z', '2026-11-30T07:25:00Z', 'check_in')`, [c.ids.e2]);
  const r = await h.call(c.t.owner, 'GET', `/attendance?employeeId=${c.ids.e2}&month=2026-11`);
  assert.equal(r.body.days.find((d: any) => d.date === '2026-11-30').status, 'present');
  const b = (await h.call(c.t.owner, 'GET', '/attendance/board')).body.board.find((x: any) => x.employeeId === c.ids.e2);
  assert.equal(b.dayStatus, 'present');
});
