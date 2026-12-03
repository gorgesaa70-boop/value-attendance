// 2026-12-03 (owner): the one who pays the salaries (HR / the accountant / the admin officer) never pays his own — so his
// salary is paid by the office side (المدير / المالك), with his 4-digit code, out of خزنة المحاسب. The office side still
// pays no one else's salary.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { harness, cast, PW, confirmPayout, type Harness } from './helpers.ts';

let h: Harness; let c: Awaited<ReturnType<typeof cast>>; let tGm = '';

before(async () => {
  h = await harness('2026-03-10T08:00:00Z'); c = await cast(h);
  const gm = await h.call(c.t.owner, 'POST', '/employees', { code: 'GM1', fullName: 'المدير العام', role: 'manager' });
  await h.db.query(`UPDATE employees SET must_change_password = false, password_hash = (SELECT password_hash FROM employees WHERE code = 'E1') WHERE id = $1`, [gm.body.id]);
  tGm = await h.login('GM1', PW);
  for (const id of [c.ids.hr, c.ids.e1]) {
    await h.db.query(`INSERT INTO employee_salaries (employee_id, base_salary, updated_by) VALUES ($1, 6000, $2)`, [id, c.ids.owner]);
    await h.db.query(`UPDATE employees SET attendance_exempt = true WHERE id = $1`, [id]);
  }
});
after(async () => { await h.close(); });

test('HR cannot pay her own salary; the manager can (and only hers); she confirms with her code', async () => {
  assert.equal((await h.call(c.t.hr, 'POST', '/payouts/salary', { employeeId: c.ids.hr, month: '2026-03' })).status, 403, 'never herself');
  const list = await h.call(tGm, 'GET', '/payouts/salaries?month=2026-03');
  assert.equal(list.status, 200, JSON.stringify(list.body));
  const hrRow = list.body.salaries.find((x: any) => x.employeeId === c.ids.hr);
  const e1Row = list.body.salaries.find((x: any) => x.employeeId === c.ids.e1);
  assert.ok(hrRow.remaining > 0, JSON.stringify(hrRow)); assert.equal(hrRow.canPay, true, 'the salary payer\'s own salary: the manager pays it');
  assert.equal(e1Row.canPay, false, 'any other salary stays HR\'s');
  assert.equal((await h.call(tGm, 'POST', '/payouts/salary', { employeeId: c.ids.e1, month: '2026-03' })).status, 403);
  const p = await h.call(tGm, 'POST', '/payouts/salary', { employeeId: c.ids.hr, month: '2026-03' });
  assert.equal(p.status, 201, JSON.stringify(p.body));
  const ok = await confirmPayout(h, c.t.hr, tGm, p.body.payout.id);
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.payout.status, 'received');
  const led = await h.db.query(`SELECT cashbox, amount FROM cash_ledger WHERE source = 'payouts' AND source_id = $1`, [p.body.payout.id]);
  assert.deepEqual(led.rows.map((x) => [x.cashbox, Number(x.amount)]), [['hr', -Number(p.body.payout.amount_egp)]], 'out of خزنة المحاسب');
  // HR still pays the others
  assert.equal((await h.call(c.t.hr, 'POST', '/payouts/salary', { employeeId: c.ids.e1, month: '2026-03' })).status, 201);
});
