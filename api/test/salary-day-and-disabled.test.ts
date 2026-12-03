// 2026-12-03 (owner):
//  1) «صرف الراتب» opens on the month's 20th — a «تم التصفيه» employee is paid any time;
//  2) while an employee's sign-in is turned off («تعطيل تسجيل الدخول») he has no attendance, no absence, and no salary
//     for those days.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { harness, cast, type Harness } from './helpers.ts';
import { computePayroll, loadRules } from '../src/modules/payroll-calc.ts';

let h: Harness; let c: Awaited<ReturnType<typeof cast>>;
const day = async (emp: string, date: string) =>
  (await h.call(c.t.owner, 'GET', `/attendance?employeeId=${emp}&month=2026-03`)).body.days.find((d: any) => d.date === date)?.status;
const attend = (emp: string, date: string) => h.db.query(`INSERT INTO attendance (employee_id, work_date, schedule_start, schedule_end, late_grace_minutes,
    early_grace_minutes, overtime_enabled, overtime_min_minutes, check_in_at, original_check_in_at, check_out_at, source)
  VALUES ($1, $2::date, '10:00', '18:00', 15, 0, false, 30, $3::timestamptz, $3::timestamptz, $4::timestamptz, 'check_in')`, [emp, date, `${date}T07:55:00Z`, `${date}T16:05:00Z`]);
const auditAt = (emp: string, action: string, at: string) => h.db.query(
  `INSERT INTO audit_log (actor_id, action, entity, entity_id, before, after, at) VALUES ($1, $2, 'employee', $3, '{}'::jsonb, '{}'::jsonb, $4)`,
  [c.ids.owner, action, emp, at]);

before(async () => {
  h = await harness('2026-03-10T08:00:00Z'); c = await cast(h);
  for (const id of [c.ids.e1, c.ids.e2]) {
    await h.db.query(`INSERT INTO employee_salaries (employee_id, base_salary, updated_by) VALUES ($1, 9000, $2)`, [id, c.ids.owner]);
  }
  await h.db.query(`UPDATE employees SET attendance_exempt = true WHERE id = $1`, [c.ids.e2]);
});
after(async () => { await h.close(); });

test('صرف الراتب: not before the 20th; a «تم التصفيه» employee any time', async () => {
  const l = (await h.call(c.t.hr, 'GET', '/payouts/salaries?month=2026-03')).body.salaries;
  const e2 = l.find((x: any) => x.employeeId === c.ids.e2);
  assert.ok(e2.remaining > 0, JSON.stringify(e2));
  assert.deepEqual([e2.canPay, e2.opensOn], [false, '2026-03-20']);
  const r = await h.call(c.t.hr, 'POST', '/payouts/salary', { employeeId: c.ids.e2, month: '2026-03' });
  assert.equal(r.status, 409); assert.equal(r.body.error.details.reason, 'salary_not_open');
  // settled: his salary is paid now (even with his sign-in off)
  await h.db.query(`UPDATE employees SET status = 'inactive', legacy_fields = COALESCE(legacy_fields, '{}'::jsonb) || '{"status":"تم التصفيه","settledAt":"2026-03-31"}' WHERE id = $1`, [c.ids.e2]);
  const s = (await h.call(c.t.hr, 'GET', '/payouts/salaries?month=2026-03')).body.salaries.find((x: any) => x.employeeId === c.ids.e2);
  assert.deepEqual([s.settled, s.canPay, s.opensOn], [true, true, null], JSON.stringify(s));
  const p = await h.call(c.t.hr, 'POST', '/payouts/salary', { employeeId: c.ids.e2, month: '2026-03' });
  assert.equal(p.status, 201, JSON.stringify(p.body));
  // a past month: any time
  h.now.value = new Date('2026-04-05T08:00:00Z');
  const apr = (await h.call(c.t.hr, 'GET', '/payouts/salaries?month=2026-03')).body.salaries.find((x: any) => x.employeeId === c.ids.e1);
  assert.equal(apr.opensOn, null);
  h.now.value = new Date('2026-03-10T08:00:00Z');
});

test('sign-in turned off: those days are neither absences nor paid days; back on → normal again', async () => {
  h.now.value = new Date('2026-03-20T12:00:00Z');
  for (const d of ['2026-03-01', '2026-03-02', '2026-03-03', '2026-03-04']) await attend(c.ids.e1, d);
  const rules = await loadRules(h.db);
  const before: any = await computePayroll(h.db, c.ids.e1, '2026-03-01', '2026-03-20', rules);
  assert.equal(await day(c.ids.e1, '2026-03-09'), 'absent', 'no attendance and no leave: absent');
  // off from 03-05 10:00 to 03-12 10:00 (Cairo)
  await auditAt(c.ids.e1, 'employee.deactivate', '2026-03-05T08:00:00Z');
  await auditAt(c.ids.e1, 'employee.activate', '2026-03-12T08:00:00Z');
  for (const d of ['2026-03-05', '2026-03-08', '2026-03-09', '2026-03-12']) assert.equal(await day(c.ids.e1, d), 'inactive', d);
  assert.equal(await day(c.ids.e1, '2026-03-04'), 'present');
  assert.equal(await day(c.ids.e1, '2026-03-15'), 'absent', 'back on: a day without attendance is an absence again');
  const after: any = await computePayroll(h.db, c.ids.e1, '2026-03-01', '2026-03-20', rules);
  // 03-05 … 03-12 (8 days) are off: not elapsed (so not paid), and the work days among them are no longer absences
  assert.equal(before.elapsedDays - after.elapsedDays, 8, `${before.elapsedDays} → ${after.elapsedDays}`);
  assert.ok(after.absence.days < before.absence.days, `absences ${before.absence.days} → ${after.absence.days}`);
  assert.equal(after.absence.days, before.absence.days - 7, '03-05, 03-07 … 03-12 (7 work days, Friday off) are no longer absences');
  h.now.value = new Date('2026-03-10T08:00:00Z');
});

test('turned off before this was audited: from the day after his last attendance', async () => {
  h.now.value = new Date('2026-03-20T12:00:00Z');
  await attend(c.ids.e3, '2026-03-02');
  await h.db.query(`UPDATE employees SET status = 'inactive' WHERE id = $1`, [c.ids.e3]);
  assert.equal(await day(c.ids.e3, '2026-03-02'), 'present');
  assert.equal(await day(c.ids.e3, '2026-03-03'), 'inactive');
  assert.equal(await day(c.ids.e3, '2026-03-17'), 'inactive');
  h.now.value = new Date('2026-03-10T08:00:00Z');
});
