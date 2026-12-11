import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { harness, cast, type Harness, asLead } from './helpers.ts';

/**
 * «حجز جديد» (2026-12-08, owner): under «إجمالي المقدم المتفق عليه» the reservation is كاش أو تقسيط. تقسيط is as before;
 * كاش carries a cash discount (a % or an amount) and every commission is reckoned on the unit's price after it.
 */
let h: Harness; let c: Awaited<ReturnType<typeof cast>>;
before(async () => { h = await harness('2026-11-10T10:00:00Z'); c = await cast(h); });
after(async () => { await h.close(); });

async function project(name: string) {
  const pr = await h.call(c.t.owner, 'POST', '/exclusive/projects', { salesPct: 0.2, managerPct: 0.1, name, ownerName: 'أ. سامي', ownerPhone: '0100' });
  assert.equal(pr.status, 201, JSON.stringify(pr.body));
  return pr.body.project.id as string;
}
const base = { clientName: 'عميل كاش', depositAmount: 50_000, expectedContractDate: '2026-12-15' };

test('كاش بخصم نسبة: the unit is kept at the price after the discount and the commissions follow it', async () => {
  const pid = await project('برج الكاش');
  const u = await h.call(c.t.e1, 'POST', '/exclusive/units', await asLead(h, c.ids.e1, { ...base, projectId: pid, unitNo: 'C-1', unitPrice: 3_000_000,
    plannedPaymentType: 'cash', cashDiscountPct: 10 }));
  assert.equal(u.status, 201, JSON.stringify(u.body));
  const x = u.body.unit;
  assert.equal(x.unitPrice, 2_700_000, 'the price after the 10% cash discount');
  assert.deepEqual([x.form.plannedPaymentType, x.form.listPrice, x.form.cashDiscountPct, x.form.cashDiscountAmount], ['cash', 3_000_000, 10, 300_000]);
  // السيلز 0.2% of the price after the discount
  assert.deepEqual(x.myCommission, { amount: 5400, state: 'potential' });
  const d = await h.call(c.t.owner, 'GET', `/exclusive/projects/${pid}`);
  assert.equal(d.body.project.stats.commission.potential, 135_000, '5% of 2,700,000');
});

test('كاش بخصم مبلغ; تقسيط as before (no discount); a discount as big as the price is refused', async () => {
  const pid = await project('برج المبلغ');
  const u = await h.call(c.t.e1, 'POST', '/exclusive/units', await asLead(h, c.ids.e1, { ...base, projectId: pid, unitNo: 'M-1', unitPrice: 2_000_000,
    plannedPaymentType: 'cash', cashDiscountAmount: 150_000 }));
  assert.equal(u.status, 201, JSON.stringify(u.body));
  assert.equal(u.body.unit.unitPrice, 1_850_000);
  assert.deepEqual([u.body.unit.form.cashDiscountPct, u.body.unit.form.cashDiscountAmount, u.body.unit.form.listPrice], [null, 150_000, 2_000_000]);

  const t = await h.call(c.t.e1, 'POST', '/exclusive/units', await asLead(h, c.ids.e1, { ...base, projectId: pid, unitNo: 'M-2', clientName: 'عميل تقسيط',
    unitPrice: 2_000_000, plannedPaymentType: 'installments', cashDiscountAmount: 150_000, plannedInstallments: 8, plannedEveryMonths: 3 }));
  assert.equal(t.status, 201, JSON.stringify(t.body));
  assert.equal(t.body.unit.unitPrice, 2_000_000, 'تقسيط: no cash discount');
  assert.deepEqual([t.body.unit.form.plannedPaymentType, t.body.unit.form.listPrice, t.body.unit.form.cashDiscountAmount], ['installments', null, 0]);

  const bad = await h.call(c.t.e1, 'POST', '/exclusive/units', await asLead(h, c.ids.e1, { ...base, projectId: pid, unitNo: 'M-3', clientName: 'عميل غلط',
    unitPrice: 100_000, plannedPaymentType: 'cash', cashDiscountAmount: 100_000 }));
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error.details.field, 'cashDiscountAmount');
  assert.equal((await h.call(c.t.e1, 'POST', '/exclusive/units', await asLead(h, c.ids.e1, { ...base, projectId: pid, unitNo: 'M-4', clientName: 'عميل غلط',
    unitPrice: 100_000, plannedPaymentType: 'cash', cashDiscountPct: 100 }))).status, 400);
  assert.equal((await h.call(c.t.e1, 'POST', '/exclusive/units', await asLead(h, c.ids.e1, { ...base, projectId: pid, unitNo: 'M-5', clientName: 'عميل غلط',
    unitPrice: 100_000, plannedPaymentType: 'credit' }))).status, 400);
});

test('editing the reservation: the whole price is re-sent, the discount kept / changed / dropped; the contract and its commission use the price after the discount', async () => {
  const pid = await project('برج التعديل');
  const u = await h.call(c.t.e1, 'POST', '/exclusive/units', await asLead(h, c.ids.e1, { ...base, projectId: pid, unitNo: 'E-1', unitPrice: 1_000_000,
    plannedPaymentType: 'cash', cashDiscountPct: 5 }));
  assert.equal(u.status, 201, JSON.stringify(u.body));
  const uid = u.body.unit.id;
  assert.equal(u.body.unit.unitPrice, 950_000);
  // another field only: the discount stays
  let e = await h.call(c.t.e1, 'PATCH', `/exclusive/units/${uid}`, { notes: 'ملاحظة' });
  assert.equal(e.status, 200, JSON.stringify(e.body));
  assert.equal(e.body.unit.unitPrice, 950_000);
  // a new whole price: the 5% follows it
  e = await h.call(c.t.e1, 'PATCH', `/exclusive/units/${uid}`, { unitPrice: 1_200_000 });
  assert.equal(e.body.unit.unitPrice, 1_140_000);
  assert.equal(e.body.unit.form.listPrice, 1_200_000);
  // an amount instead
  e = await h.call(c.t.e1, 'PATCH', `/exclusive/units/${uid}`, { unitPrice: 1_200_000, plannedPaymentType: 'cash', cashDiscountPct: null, cashDiscountAmount: 20_000 });
  assert.equal(e.body.unit.unitPrice, 1_180_000);
  // تقسيط: the discount goes, the whole price is back
  e = await h.call(c.t.e1, 'PATCH', `/exclusive/units/${uid}`, { unitPrice: 1_200_000, plannedPaymentType: 'installments' });
  assert.equal(e.body.unit.unitPrice, 1_200_000);
  assert.deepEqual([e.body.unit.form.listPrice, e.body.unit.form.cashDiscountAmount], [null, 0]);
  // back to cash 10%, then the deposit is received and the cash contract is made on the price after the discount
  e = await h.call(c.t.e1, 'PATCH', `/exclusive/units/${uid}`, { unitPrice: 1_200_000, plannedPaymentType: 'cash', cashDiscountPct: 10 });
  assert.equal(e.body.unit.unitPrice, 1_080_000);
  const pend = (await h.call(c.t.hr, 'GET', '/exclusive/payments')).body.payments.find((p: any) => p.unitId === uid);
  assert.equal((await h.call(c.t.hr, 'POST', `/exclusive/payments/${pend.id}/receive`, {})).status, 200);
  const k = await h.call(c.t.e1, 'POST', `/exclusive/units/${uid}/contract`, { paymentType: 'cash' });
  assert.equal(k.status, 200, JSON.stringify(k.body));
  assert.equal(k.body.unit.money.pending, 1_080_000 - 50_000, 'the rest of the price after the discount');
  const cr = (await h.db.query(`SELECT unit_value, sales_amount, manager_amount FROM commission_requests WHERE ex_unit_id = $1`, [uid])).rows[0];
  assert.deepEqual([Number(cr.unit_value), Number(cr.sales_amount), Number(cr.manager_amount)], [1_080_000, 2160, 1080]);
});
