import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { harness, cast, installFileStorage, type Harness } from './helpers.ts';
import { forgetCompanyOtp, nextPaymentDate } from '../src/modules/company-payouts.ts';

/**
 * The marketing companies' money (db/proposed/084, applied here to a throwaway database only): a fixed company's monthly
 * fee from the salaries page (from the month's last day), a commission company's earnings on its payment day.
 * 2026-12-03 (owner): paid against the SIGNED voucher's photo — no code; out of the cashbox at once (or after approval).
 * A payment from before, still waiting for its code, is still settled by it. Before 084 nothing changes.
 */
const SQL = readFileSync(new URL('../../db/proposed/084_marketing_company_payment_otp.sql', import.meta.url), 'utf8');
let h: Harness; let c: Awaited<ReturnType<typeof cast>>;
let fixed = ''; let comm = ''; let noApp = ''; let tFixed = ''; let tComm = '';
const IMG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(400, 5)]).toString('base64');
const hrBox = async () => (await h.call(c.t.hr, 'GET', '/cash/summary')).body.hr.bookBalance;

async function company(name: string, kind: 'fixed' | 'commission', extra: Record<string, unknown>, email?: string) {
  const r = await h.call(c.t.owner, 'POST', '/marketing-companies', { name, kind, ...extra });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  if (!email) return { id: r.body.company.id as string, token: '' };
  const l = await h.call(c.t.owner, 'PATCH', `/leads/partners/${r.body.company.id}/login`, { email, password: 'Start#2026x' });
  assert.equal(l.status, 200, JSON.stringify(l.body));
  await h.db.query(`UPDATE marketing_companies SET must_change_password = false WHERE id = $1`, [r.body.company.id]);
  const lg = await h.call(null, 'POST', '/auth/login', { identifier: email, password: 'Start#2026x', deviceId: `device-${name.length}-000000000000000000` });
  assert.equal(lg.status, 200, JSON.stringify(lg.body));
  return { id: r.body.company.id as string, token: lg.body.token as string };
}

before(async () => {
  h = await harness('2026-03-10T08:00:00Z', { preRelease: true }); c = await cast(h);
  await installFileStorage(h);   // R2-only: uploads need the file storage (091 + 125)
  await h.call(c.t.owner, 'POST', '/cash/adjustments', { cashbox: 'hr', kind: 'opening', amount: 100000, reason: 'رصيد افتتاحي' });
  ({ id: fixed, token: tFixed } = await company('ميديا ثابت', 'fixed', { monthlyFee: 800 }, 'fixed@media.test'));
  ({ id: comm, token: tComm } = await company('ميديا عمولة', 'commission', { defaultPct: 1 }, 'comm@media.test'));
  ({ id: noApp } = await company('شركة من غير تطبيق', 'fixed', { monthlyFee: 500 }));
  // what the commission company earned: a contracted unit it brought (1% of 300,000)
  const proj = (await h.db.query(`INSERT INTO commission_projects (name, kind, total_pct, sales_pct, manager_pct, company_pct, created_by)
                                   VALUES ('مشروع', 'marketing', 2, 1, 0, 1, $1) RETURNING id`, [c.ids.owner])).rows[0]?.id;
  if (proj) {
    await h.db.query(`INSERT INTO ex_units (project_id, unit_no, client_name, unit_price, deposit_amount, sales_id, total_pct, contract_pct, sales_pct,
                        manager_pct, status, payment_type, down_payment, contracted_by, mk_company_id, mk_pct)
                      VALUES ($1, 'U1', 'عميل', 300000, 10000, $2, 2, 2, 1, 0, 'contracted', 'cash', 300000, $3, $4, 1)`, [proj, c.ids.e1, c.ids.owner, comm]);
  }
});
after(async () => { await h.close(); });

test('before 084: nothing changes (an expense to a company is posted as today; the new endpoints say «not installed»)', async () => {
  const x = await h.call(c.t.hr, 'POST', '/cash/expenses', { cashbox: 'hr', amount: 100, category: 'شركة تسويق', reason: 'دفعة', beneficiary: 'ميديا', marketingCompanyId: noApp, attachment: IMG });
  assert.equal(x.status, 201, JSON.stringify(x.body));
  assert.equal(x.body.expense.status, 'posted');
  const p = await h.call(c.t.hr, 'POST', `/marketing-companies/${fixed}/pay`, { month: '2026-03', attachment: IMG });
  assert.equal(p.status, 409); assert.equal(p.body.error.details.reason, 'module_not_installed');
  assert.equal((await h.call(c.t.hr, 'GET', '/payouts/salaries?month=2026-03')).body.companies, null);
  await h.db.tx(async (q) => { await q.query(SQL); });
  forgetCompanyOtp();
});

test('a fixed company\'s fee: from the month\'s last day; paid against its SIGNED voucher (no code); out of the cashbox at once; never twice', async () => {
  // a month's fee is paid once the month is over — from its last day
  const early = (await h.call(c.t.hr, 'GET', '/payouts/salaries?month=2026-03')).body.companies.find((x: any) => x.companyId === fixed);
  assert.deepEqual([early.canPay, early.opensOn], [false, '2026-03-31']);
  const no = await h.call(c.t.hr, 'POST', `/marketing-companies/${fixed}/pay`, { month: '2026-03', attachment: IMG });
  assert.equal(no.status, 409); assert.equal(no.body.error.details.reason, 'company_fee_not_open');
  h.now.value = new Date('2026-03-31T09:00:00Z');
  const rows = (await h.call(c.t.hr, 'GET', '/payouts/salaries?month=2026-03')).body.companies;
  const row = rows.find((x: any) => x.companyId === fixed);
  assert.deepEqual([row.due, row.left, row.status, row.canPay], [800, 800, 'unpaid', true]);
  assert.ok(!rows.some((x: any) => x.companyId === comm), 'a commission company is not in the salaries');
  assert.equal((await h.call(c.t.e1, 'GET', '/payouts/salaries?month=2026-03')).status, 403);
  // 2026-12-03 (owner): no code — the signed voucher's photo is required
  const bare = await h.call(c.t.hr, 'POST', `/marketing-companies/${fixed}/pay`, { month: '2026-03' });
  assert.equal(bare.status, 400); assert.equal(bare.body.error.details.reason, 'receipt_required');
  // a company with no sign-in on the app is paid the same way now
  const na = await h.call(c.t.hr, 'POST', `/marketing-companies/${noApp}/pay`, { month: '2026-03', attachment: IMG });
  assert.equal(na.status, 201, JSON.stringify(na.body));
  const before = await hrBox();
  const p = await h.call(c.t.hr, 'POST', `/marketing-companies/${fixed}/pay`, { month: '2026-03', attachment: IMG });
  assert.equal(p.status, 201, JSON.stringify(p.body));
  assert.deepEqual([p.body.payment.amount, p.body.payment.status], [800, 'posted']);
  assert.equal(await hrBox(), before - 800, 'out of the cashbox at once');
  const again = await h.call(c.t.hr, 'POST', `/marketing-companies/${fixed}/pay`, { month: '2026-03', attachment: IMG });
  assert.equal(again.body.error.details.reason, 'already_paid');
  // the signed voucher is kept with the payment; the company is told it was paid (no code anywhere)
  const ph = await h.call(c.t.hr, 'GET', `/cash/expenses/${p.body.payment.id}/attachment`);
  assert.equal(ph.status, 200, JSON.stringify(ph.body));
  const notes = (await h.call(tFixed, 'GET', '/notifications')).body.notifications;
  assert.ok(notes.some((n: any) => n.type === 'payment_received'), 'the company is told');
  assert.ok(!notes.some((n: any) => n.type === 'payment_otp'), 'no code');
  assert.deepEqual((await h.call(tFixed, 'GET', '/partner/payments')).body.payments, []);
  const after = (await h.call(c.t.hr, 'GET', '/payouts/salaries?month=2026-03')).body.companies.find((x: any) => x.companyId === fixed);
  assert.deepEqual([after.paid, after.left, after.status], [800, 0, 'received']);
  h.now.value = new Date('2026-03-10T08:00:00Z');
});

test('a commission company: paid on its payment day only; against its signed voucher', async () => {
  const earned = (await h.call(c.t.hr, 'GET', '/commissions/entitlements?scope=all')).body.companies;
  const row = earned?.find((x: any) => x.companyId === comm);
  assert.ok(row, 'the commission company with what it earned');
  assert.equal(row.left, 3000);
  assert.equal((await h.call(c.t.owner, 'PATCH', `/marketing-companies/${comm}/payment-day`, { paymentDay: 15 })).status, 200);
  const r2 = (await h.call(c.t.hr, 'GET', '/commissions/entitlements?scope=all')).body.companies.find((x: any) => x.companyId === comm);
  assert.deepEqual([r2.payableNow, r2.nextPaymentDate, r2.canPay], [false, '2026-03-15', false]);
  const early = await h.call(c.t.hr, 'POST', `/marketing-companies/${comm}/pay`, { attachment: IMG });
  assert.equal(early.status, 422); assert.equal(early.body.error.details.reason, 'not_payment_day');
  h.now.value = new Date('2026-03-15T09:00:00Z');
  const over = await h.call(c.t.hr, 'POST', `/marketing-companies/${comm}/pay`, { amount: 3500, attachment: IMG });
  assert.equal(over.body.error.details.reason, 'over_pay');
  const p = await h.call(c.t.owner, 'POST', `/marketing-companies/${comm}/pay`, { cashbox: 'office', amount: 1000, attachment: IMG });
  assert.equal(p.status, 201, JSON.stringify(p.body));
  assert.equal(p.body.payment.status, 'posted');
  const r3 = (await h.call(c.t.hr, 'GET', '/commissions/entitlements?scope=all')).body.companies.find((x: any) => x.companyId === comm);
  assert.equal(r3.left, 2000);
});

test('the general expense form to a company: its signed voucher; above the threshold approved first, then out; a payment from before still takes its code', async () => {
  const bare = await h.call(c.t.hr, 'POST', '/cash/expenses', { cashbox: 'hr', amount: 200, category: 'شركة تسويق', reason: 'إعلان', beneficiary: 'ميديا', marketingCompanyId: fixed });
  assert.equal(bare.status, 400); assert.equal(bare.body.error.details.reason, 'receipt_required');
  const before = await hrBox();
  const x = await h.call(c.t.hr, 'POST', '/cash/expenses', { cashbox: 'hr', amount: 200, category: 'شركة تسويق', reason: 'إعلان', beneficiary: 'ميديا', marketingCompanyId: fixed, attachment: IMG });
  assert.equal(x.status, 201, JSON.stringify(x.body));
  assert.equal(x.body.expense.status, 'posted');
  assert.equal(x.body.expense.hasAttachment, true);
  assert.equal(await hrBox(), before - 200);
  const big = await h.call(c.t.hr, 'POST', '/cash/expenses', { cashbox: 'hr', amount: 5000, category: 'شركة تسويق', reason: 'حملة', beneficiary: 'ميديا', marketingCompanyId: fixed, attachment: IMG });
  assert.equal(big.body.expense.status, 'pending_approval');
  assert.equal(await hrBox(), before - 200, 'waiting for approval is not paid');
  assert.equal((await h.call(c.t.owner, 'POST', `/cash/expenses/${big.body.expense.id}/decision`, { decision: 'approve' })).status, 200);
  assert.equal((await h.db.query(`SELECT status FROM cash_expenses WHERE id = $1`, [big.body.expense.id])).rows[0].status, 'posted');
  assert.equal(await hrBox(), before - 5200);
  // a payment recorded before this change, still waiting for the company's code: the code still settles it
  const old = (await h.db.query(`INSERT INTO cash_expenses (cashbox, amount_egp, category, reason, beneficiary, occurred_at, recorded_by, status, payment_method, marketing_company_id)
       VALUES ('hr', 300, 'شركة تسويق', 'قديم', 'ميديا', now(), $1, 'awaiting_otp', 'cash', $2) RETURNING id`, [c.ids.hr, fixed])).rows[0].id;
  const k = (await h.call(tFixed, 'POST', `/partner/payments/${old}/code`, {})).body.code;
  assert.match(String(k), /^\d{4}$/);
  assert.equal((await h.call(c.t.hr, 'POST', `/cash/expenses/${old}/verify`, { code: k })).status, 200);
  assert.equal(await hrBox(), before - 5500);
  // … and WITHOUT the code: confirmed with its signed voucher's photo (2026-12-03, owner)
  const old2 = (await h.db.query(`INSERT INTO cash_expenses (cashbox, amount_egp, category, reason, beneficiary, occurred_at, recorded_by, status, payment_method, marketing_company_id)
       VALUES ('hr', 400, 'شركة تسويق', 'راتب 2026-02 — ميديا ثابت', 'ميديا', now(), $1, 'awaiting_otp', 'cash', $2) RETURNING id`, [c.ids.hr, fixed])).rows[0].id;
  const noPic = await h.call(c.t.hr, 'POST', `/cash/expenses/${old2}/verify`, {});
  assert.equal(noPic.status, 400); assert.equal(noPic.body.error.details.reason, 'receipt_required');
  assert.equal((await h.call(c.t.e1, 'POST', `/cash/expenses/${old2}/verify`, { attachment: IMG })).status, 403);
  const signed = await h.call(c.t.hr, 'POST', `/cash/expenses/${old2}/verify`, { attachment: IMG });
  assert.equal(signed.status, 200, JSON.stringify(signed.body));
  assert.equal((await h.db.query(`SELECT status FROM cash_expenses WHERE id = $1`, [old2])).rows[0].status, 'posted');
  assert.equal((await h.call(c.t.hr, 'GET', `/cash/expenses/${old2}/attachment`)).status, 200, 'its signed voucher kept');
  assert.equal(await hrBox(), before - 5900);
  assert.equal((await h.call(c.t.hr, 'POST', `/cash/expenses/${old2}/verify`, { attachment: IMG })).status, 409, 'once');
});

test('a fixed company\'s fee opens on the month\'s last day', async () => {
  const { companyFeeOpen, monthLastDay } = await import('../src/modules/company-payouts.ts');
  assert.deepEqual([monthLastDay('2026-12-01'), monthLastDay('2026-11-01'), monthLastDay('2026-02-01'), monthLastDay('2028-02-01')],
    ['2026-12-31', '2026-11-30', '2026-02-28', '2028-02-29']);
  assert.equal(companyFeeOpen('2026-12-01', '2026-12-30'), false);
  assert.equal(companyFeeOpen('2026-12-01', '2026-12-31'), true);
  assert.equal(companyFeeOpen('2026-11-01', '2026-12-03'), true, 'a past month');
  assert.equal(companyFeeOpen('2027-01-01', '2026-12-31'), false, 'a month ahead');
});

test('payment day helper', () => {
  assert.equal(nextPaymentDate('2026-03-10', 15), '2026-03-15');
  assert.equal(nextPaymentDate('2026-03-20', 15), '2026-04-15');
  assert.equal(nextPaymentDate('2026-12-20', 5), '2027-01-05');
  assert.equal(nextPaymentDate('2026-12-20', null), null);
});
