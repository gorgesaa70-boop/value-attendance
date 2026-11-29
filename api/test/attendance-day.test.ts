// One definition of late / absent / on leave for a day (attendance-day.ts = the monthly report's own calculation): the
// Owner dashboard tiles, the classic dashboard, its month figures and the monthly report agree — an approved hourly
// permission covers a late arrival everywhere, approved leave is never «absent», a holiday adds no absence.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { harness, cast, type Harness } from './helpers.ts';

let h: Harness; let c: Awaited<ReturnType<typeof cast>>;
// 2026-03-10 is a Tuesday; default schedule 10:00–18:00, grace 15; Cairo = UTC+2.
before(async () => { h = await harness('2026-03-10T08:00:00Z'); c = await cast(h); });
after(async () => { await h.close(); });
const at = (iso: string) => { h.now.value = new Date(iso); };
const names = (rows: any[]) => rows.map((r) => r.fullName).sort();

test('late, absent, on leave: tile counts = filtered list lengths = the monthly report', async () => {
  // e1 on time, e2 40 min late, e3 40 min late but covered by an approved 1-hour permission, sm1 on approved leave
  at('2026-03-10T08:05:00Z'); assert.equal((await h.call(c.t.e1, 'POST', '/attendance/check-in', {})).status, 201);
  at('2026-03-10T08:40:00Z'); assert.equal((await h.call(c.t.e2, 'POST', '/attendance/check-in', {})).status, 201);
  assert.equal((await h.call(c.t.e3, 'POST', '/attendance/check-in', {})).status, 201);
  await h.db.query(`INSERT INTO requests (employee_id, type, day, from_time, to_time, duration_minutes, reason, route, status)
                    VALUES ($1, 'hourly_permission', '2026-03-10', '10:00', '11:00', 60, 'مشوار', 'hr_only', 'approved')`, [c.ids.e3]);
  await h.db.query(`INSERT INTO requests (employee_id, type, start_date, end_date, absence_type, days_count, reason, route, status)
                    VALUES ($1, 'full_day_absence', '2026-03-10', '2026-03-10', 'annual', 1, 'إجازة', 'hr_only', 'approved')`, [c.ids.sm1]);

  const own = await h.call(c.t.owner, 'GET', '/dashboard/owner?view=employees');
  assert.equal(own.status, 200);
  const tile = (icon: string) => own.body.kpis.find((k: any) => k.icon === icon);
  assert.equal(tile('late').value, 1, 'only e2: e3 is covered by the approved hourly permission');
  const e2 = (await h.db.query(`SELECT full_name FROM employees WHERE id = $1`, [c.ids.e2])).rows[0].full_name;
  const att = own.body.attention.rows.find((r: any) => r.icon === 'late');
  assert.equal(att.sub, e2, 'the late list = the late tile');
  const absentList = own.body.attention.rows.find((r: any) => r.icon === 'absent');
  const sm1 = (await h.db.query(`SELECT full_name FROM employees WHERE id = $1`, [c.ids.sm1])).rows[0].full_name;
  assert.ok(!absentList.sub.includes(sm1), 'someone on approved leave is not absent');
  assert.equal(tile('absent').value, absentList.sub.split('، ').length, 'absence tile = absent list');

  const classic = await h.call(c.t.owner, 'GET', '/dashboard/overview');
  assert.equal(classic.status, 200);
  assert.equal(classic.body.today.late, 1);
  assert.equal(classic.body.today.absent, tile('absent').value);
  assert.equal(classic.body.today.onLeave, 1);

  // the monthly report says the same about e3's day
  const rep = await h.call(c.t.owner, 'GET', `/attendance?employeeId=${c.ids.e3}&month=2026-03`);
  assert.equal(rep.status, 200);
  const d = rep.body.days.find((x: any) => x.date === '2026-03-10');
  assert.equal(d.attendance.isLate, false, 'the report agrees: covered by the permission');
  const rep2 = await h.call(c.t.owner, 'GET', `/attendance?employeeId=${c.ids.e2}&month=2026-03`);
  assert.equal(rep2.body.days.find((x: any) => x.date === '2026-03-10').attendance.isLate, true);
});

test('an official holiday: nobody is absent, and the tile says so', async () => {
  await h.db.query(`INSERT INTO holidays (day, name) VALUES ('2026-03-11', 'عيد')`);
  at('2026-03-11T09:00:00Z');
  const own = await h.call(c.t.owner, 'GET', '/dashboard/owner?view=employees');
  assert.equal(own.body.kpis.find((k: any) => k.icon === 'absent').value, 0);
});

test('this month: the late foot, the late chart and the classic month figures = the monthly reports (one calculation)', async () => {
  at('2026-03-11T09:00:00Z');
  const own = await h.call(c.t.owner, 'GET', '/dashboard/owner?view=employees&range=14');
  assert.equal(own.status, 200);
  // the monthly reports of every counted employee: their late days this month
  const ids = (await h.db.query(`SELECT id FROM employees WHERE status = 'active' AND NOT attendance_exempt`)).rows.map((r) => r.id);
  let reportLate = 0, reportLateMinutes = 0;
  for (const id of ids) {
    const rep = await h.call(c.t.owner, 'GET', `/attendance?employeeId=${id}&month=2026-03`);
    for (const d of rep.body.days) if (d.status === 'present' && d.attendance?.isLate) { reportLate++; reportLateMinutes += d.attendance.lateMinutes; }
  }
  assert.equal(reportLate, 1, 'only e2 on the 10th (e3 is covered by his permission)');
  const tile = own.body.kpis.find((k: any) => k.icon === 'late');
  assert.match(tile.foot, new RegExp(`^${reportLate} يوم تأخير`), 'the month foot = the reports');
  const lateChart = own.body.chart.series.late;
  assert.equal(lateChart.find((p: any) => p.day === '2026-03-10').value, 1, 'the chart = the reports for that day');
  assert.equal(lateChart.reduce((s: number, p: any) => s + p.value, 0), reportLate);
  const classic = await h.call(c.t.owner, 'GET', '/dashboard/overview');
  assert.equal(classic.body.month.lateDays, reportLate);
  assert.equal(classic.body.month.lateMinutes, reportLateMinutes);
  // a holiday never adds absences: the 11th is the official holiday above
  assert.equal(classic.body.today.absent, 0);
});
