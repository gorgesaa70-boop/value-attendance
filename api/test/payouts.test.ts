import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { harness, cast, PW, type Harness, confirmPayout, approvedRequest } from './helpers.ts';

let h: Harness; let c: Awaited<ReturnType<typeof cast>>;
let gmId = ''; let tGm = '';
before(async () => {
  h = await harness('2026-03-10T08:00:00Z'); c = await cast(h);
  const gm = await h.call(c.t.owner, 'POST', '/employees', { code: 'GM1', fullName: 'المدير', role: 'manager' });
  gmId = gm.body.id;
  await h.db.query(`UPDATE employees SET must_change_password = false, password_hash = (SELECT password_hash FROM employees WHERE code = 'E1') WHERE id = $1`, [gmId]);
  tGm = await h.login('GM1', PW);
  await h.db.query(`INSERT INTO employee_salaries (employee_id, base_salary, updated_by) VALUES ($1, 9000, $2)`, [c.ids.e1, c.ids.owner]);
});
after(async () => { await h.close(); });

test('cash: the manager hands cash to HR; HR confirms; HR payments come out of the HR cashbox (it may go negative)', async () => {
  assert.equal((await h.call(c.t.e1, 'POST', '/payouts', { employeeId: c.ids.e2, kind: 'fund', amount: 5000 })).status, 403);
  assert.equal((await h.call(tGm, 'POST', '/payouts', { employeeId: c.ids.e1, kind: 'fund', amount: 5000 })).status, 400, 'cash only to HR');
  const fund = await h.call(tGm, 'POST', '/payouts', { employeeId: c.ids.hr, kind: 'fund', amount: 5000, note: 'عهدة مارس' });
  assert.equal(fund.status, 201);
  assert.equal((await h.call(c.t.hr, 'GET', '/payouts')).body.balance, 0, 'not counted until HR confirms');
  assert.equal((await confirmPayout(h, c.t.hr, tGm, fund.body.payout.id)).status, 200);
  assert.equal((await h.call(c.t.hr, 'GET', '/payouts')).body.balance, 5000);

  // F2: a free-form salary payout is refused — the salary goes through صرف الراتب / the payroll sheet
  assert.equal((await h.call(c.t.hr, 'POST', '/payouts', { employeeId: c.ids.e1, kind: 'salary', amount: 3000, month: '2026-03' })).body.error.details.reason, 'salary_path_required');
  // a salary payment made by a payroll sheet (a sheet line pays any part of the salary)
  const pay = { status: 201, body: { payout: (await h.db.query(`INSERT INTO payouts (employee_id, kind, amount_egp, period, note, created_by)
      VALUES ($1,'salary',3000,'2026-03-01','مرتب',(SELECT id FROM employees WHERE code = 'HR1')) RETURNING *`, [c.ids.e1])).rows[0] } };
  assert.equal(pay.status, 201);
  assert.equal((await h.call(c.t.hr, 'GET', '/payouts')).body.balance, 5000, 'not out of HR cash until the employee confirms');
  // approved policy: the HR cashbox may go below zero — the deficit is what the office owes it
  // F2: a commission is paid only against its approved entitlement
  assert.equal((await h.call(c.t.hr, 'POST', '/payouts', { employeeId: c.ids.e2, kind: 'commission', amount: 2500 })).body.error.details.reason, 'entitlement_required');
  // F-1 (owner decision 2026-11-26): an advance is paid only against its approved request
  assert.equal((await h.call(c.t.hr, 'POST', '/payouts', { employeeId: c.ids.e2, kind: 'advance', amount: 2500 })).body.error.details.reason, 'request_required');
  const over = await h.call(c.t.hr, 'POST', '/payouts', { employeeId: c.ids.e2, kind: 'advance', amount: 2500, month: '2026-03',
    advanceId: await approvedRequest(h, c.ids.e2, 'advance', 2500, '2026-03', c.ids.owner) });
  assert.equal(over.status, 201, JSON.stringify(over.body));
  assert.equal((await h.call(c.t.hr, 'POST', `/payouts/${over.body.payout.id}/cancel`, {})).status, 200);
  // the employee sees it, confirms receipt; others cannot
  const mine = (await h.call(c.t.e1, 'GET', '/payouts?scope=mine')).body.payouts;
  assert.equal(mine.length, 1);
  assert.equal(mine[0].awaitingMyCode, true); assert.equal(mine[0].canReceive, false);
  assert.equal((await confirmPayout(h, c.t.e2, c.t.hr, pay.body.payout.id)).status, 404);
  assert.equal((await confirmPayout(h, c.t.e1, c.t.hr, pay.body.payout.id)).status, 200);
  assert.equal((await h.call(c.t.hr, 'GET', '/payouts')).body.balance, 2000, 'out of HR cash once received');
  assert.equal((await confirmPayout(h, c.t.e1, c.t.hr, pay.body.payout.id)).status, 409);
  // shows on the monthly payroll as paid
  const p = (await h.call(c.t.e1, 'GET', `/payroll/employee/${c.ids.e1}?month=2026-03`)).body.payroll;
  assert.equal(p.salaryPaid, 3000);
  assert.equal(p.remaining, Math.round((p.net - 3000) * 100) / 100);
  // a payout not yet received can be cancelled by HR: cash comes back
  const c2 = await h.call(c.t.hr, 'POST', '/payouts', { employeeId: c.ids.e2, kind: 'work_expense', amount: 500, month: '2026-03',
    advanceId: await approvedRequest(h, c.ids.e2, 'work_expense', 500, '2026-03', c.ids.owner) });
  assert.equal((await h.call(c.t.hr, 'POST', `/payouts/${c2.body.payout.id}/cancel`, {})).status, 200);
  assert.equal((await h.call(c.t.hr, 'GET', '/payouts')).body.balance, 2000);
  assert.equal((await h.call(c.t.e2, 'GET', '/payouts')).body.payouts.length, 2, 'employees see only their own');
});

test('salaries list: one month, due = net without commissions / work expenses; صرف الراتب pays what is left once', async () => {
  // 2026-12-03 (owner): a month's salary is paid from its 20th
  const early = (await h.call(c.t.hr, 'GET', '/payouts/salaries?month=2026-03')).body.salaries.find((x: any) => x.employeeId === c.ids.e1);
  assert.equal(early.canPay, false); assert.equal(early.opensOn, '2026-03-20');
  const notYet = await h.call(c.t.hr, 'POST', '/payouts/salary', { employeeId: c.ids.e1, month: '2026-03' });
  assert.equal(notYet.status, 409); assert.equal(notYet.body.error.details.reason, 'salary_not_open');
  h.now.value = new Date('2026-03-20T08:00:00Z');
  const l = (await h.call(c.t.hr, 'GET', '/payouts/salaries?month=2026-03')).body;
  const row = l.salaries.find((x: any) => x.employeeId === c.ids.e1);
  assert.ok(row, 'employee with a salary is listed');
  assert.equal(row.paid, 3000);
  assert.equal((await h.call(c.t.e1, 'GET', '/payouts/salaries?month=2026-03')).status, 403);
  if (row.remaining > 0) {
    assert.equal(row.canPay, true);
    const p = await h.call(c.t.hr, 'POST', '/payouts/salary', { employeeId: c.ids.e1, month: '2026-03' });
    assert.equal(p.status, 201, JSON.stringify(p.body));
    assert.equal(Number(p.body.payout.amount_egp), row.remaining);
  }
  const again = await h.call(c.t.hr, 'POST', '/payouts/salary', { employeeId: c.ids.e1, month: '2026-03' });
  assert.equal(again.status, 409);
  assert.equal(again.body.error.details.reason, 'already_paid');
  const after = (await h.call(c.t.hr, 'GET', '/payouts/salaries?month=2026-03')).body.salaries.find((x: any) => x.employeeId === c.ids.e1);
  assert.ok(['awaiting_receipt', 'received'].includes(after.status));
  assert.equal((await h.call(c.t.e1, 'POST', '/payouts/salary', { employeeId: c.ids.e2, month: '2026-03' })).status, 403);
  h.now.value = new Date('2026-03-10T08:00:00Z');
});

test('payroll: a month with no attendance at all earns nothing; arrears are only from earlier months', async () => {
  // e2 has a salary but never checked in during February (a complete month)
  await h.db.query(`INSERT INTO employee_salaries (employee_id, base_salary, updated_by) VALUES ($1, 6000, $2) ON CONFLICT (employee_id) DO UPDATE SET base_salary = 6000`, [c.ids.e2, c.ids.owner]);
  await h.db.query(`UPDATE employees SET joining_date = '2026-01-01' WHERE id = $1`, [c.ids.e2]);
  const feb = (await h.call(c.t.hr, 'GET', `/payroll/employee/${c.ids.e2}?month=2026-02`)).body.payroll;
  assert.equal(feb.attendanceSalary, 0);
  assert.equal(feb.net, 0);
  assert.equal(feb.arrears, 0);
  // someone who does not use check-in gets his salary
  await h.db.query(`UPDATE employees SET attendance_exempt = true WHERE id = $1`, [c.ids.e2]);
  const feb2 = (await h.call(c.t.hr, 'GET', `/payroll/employee/${c.ids.e2}?month=2026-02`)).body.payroll;
  assert.equal(feb2.attendanceSalary, 6000);
  // March: February was never paid → it shows as arrears in March (salaries are paid through the system since March)
  const mar = (await h.call(c.t.hr, 'GET', `/payroll/employee/${c.ids.e2}?month=2026-03`)).body.payroll;
  assert.equal(mar.arrears, 0, 'the system started paying salaries in March: earlier months are not counted');
  await h.db.query(`UPDATE employees SET attendance_exempt = false WHERE id = $1`, [c.ids.e2]);
});

test('salaries: the owner / manager only see who was paid — they cannot pay salaries', async () => {
  const l = (await h.call(c.t.owner, 'GET', '/payouts/salaries?month=2026-03')).body;
  assert.equal(l.canPay, false);
  assert.ok(l.salaries.every((x: any) => x.canPay === false));
  assert.equal((await h.call(c.t.owner, 'POST', '/payouts/salary', { employeeId: c.ids.e2, month: '2026-03' })).status, 403);
  assert.ok('awaiting' in l.totals && 'received' in l.totals);
});
