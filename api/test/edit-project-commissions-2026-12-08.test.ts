import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { harness, cast, type Harness, asLead } from './helpers.ts';

/**
 * تعديل المشروع (2026-12-08, owner): its commissions and their split can be edited, but the change is for new sales only —
 * units already reserved / contracted keep the percentages they were sold with.
 */
let h: Harness; let c: Awaited<ReturnType<typeof cast>>;
before(async () => { h = await harness('2026-11-10T10:00:00Z'); c = await cast(h); });
after(async () => { await h.close(); });

test('an exclusive project: new percentages for new sales; a sold unit keeps its own (installment % included)', async () => {
  const pr = await h.call(c.t.owner, 'POST', '/exclusive/projects', { salesPct: 0.2, managerPct: 0.1, name: 'برج النسب', ownerName: 'أ. سامي', ownerPhone: '0100' });
  assert.equal(pr.status, 201, JSON.stringify(pr.body));
  const pid = pr.body.project.id;
  const old = await h.call(c.t.e1, 'POST', '/exclusive/units', await asLead(h, c.ids.e1, { projectId: pid, unitNo: 'O-1', clientName: 'عميل قديم',
    unitPrice: 1_000_000, depositAmount: 10_000, expectedContractDate: '2026-12-15' }));
  assert.equal(old.status, 201, JSON.stringify(old.body));
  assert.deepEqual(old.body.unit.myCommission, { amount: 2000, state: 'potential' }, '0.2% of 1,000,000');

  // the salesperson can't; المالك changes the split
  assert.equal((await h.call(c.t.e1, 'PATCH', `/exclusive/projects/${pid}`, { salesPct: 1 })).status, 403);
  const ed = await h.call(c.t.owner, 'PATCH', `/exclusive/projects/${pid}`, { totalPct: 6, contractPct: 4, salesPct: 0.5, managerPct: 0.25, installmentPct: 0.25 });
  assert.equal(ed.status, 200, JSON.stringify(ed.body));
  assert.deepEqual([ed.body.project.totalPct, ed.body.project.contractPct, ed.body.project.salesPct, ed.body.project.managerPct, ed.body.project.companyPct, ed.body.project.installmentPct],
    [6, 4, 0.5, 0.25, 5.25, 0.25]);
  assert.equal((await h.call(c.t.owner, 'PATCH', `/exclusive/projects/${pid}`, { salesPct: 3, managerPct: 2 })).status, 400, 'sales + manager > contract');

  // the old unit keeps 5% / 0.2% / 0.1% and its 0.5% per installment
  const o = (await h.call(c.t.owner, 'GET', `/exclusive/units/${old.body.unit.id}`)).body.unit;
  assert.deepEqual(o.myCommission ?? null, null);
  const row = (await h.db.query(`SELECT total_pct, contract_pct, sales_pct, manager_pct, installment_pct FROM ex_units WHERE id = $1`, [old.body.unit.id])).rows[0];
  assert.deepEqual([row.total_pct, row.contract_pct, row.sales_pct, row.manager_pct, row.installment_pct].map(Number), [5, 3, 0.2, 0.1, 0.5]);
  const d = (await h.call(c.t.owner, 'GET', `/exclusive/projects/${pid}`)).body;
  assert.equal(d.project.stats.commission.potential, 50_000, 'still 5% of the old unit');

  // a new sale takes the new percentages
  const nu = await h.call(c.t.e1, 'POST', '/exclusive/units', await asLead(h, c.ids.e1, { projectId: pid, unitNo: 'N-1', clientName: 'عميل جديد',
    unitPrice: 1_000_000, depositAmount: 10_000, expectedContractDate: '2026-12-15' }));
  assert.equal(nu.status, 201, JSON.stringify(nu.body));
  assert.deepEqual(nu.body.unit.myCommission, { amount: 5000, state: 'potential' }, '0.5% of 1,000,000');
  const d2 = (await h.call(c.t.owner, 'GET', `/exclusive/projects/${pid}`)).body;
  assert.equal(d2.project.stats.commission.potential, 50_000 + 60_000);

  // the old unit's contract (after the change): its staff commission and its installment % are the old ones
  const pend = (await h.call(c.t.hr, 'GET', '/exclusive/payments')).body.payments.find((p: any) => p.unitId === old.body.unit.id);
  assert.equal((await h.call(c.t.hr, 'POST', `/exclusive/payments/${pend.id}/receive`, {})).status, 200);
  const k = await h.call(c.t.e1, 'POST', `/exclusive/units/${old.body.unit.id}/contract`, { paymentType: 'installments', downPayment: 100_000,
    installmentsCount: 4, everyMonths: 3, firstDueDate: '2027-02-01' });
  assert.equal(k.status, 200, JSON.stringify(k.body));
  const after = (await h.db.query(`SELECT installment_pct FROM ex_units WHERE id = $1`, [old.body.unit.id])).rows[0];
  assert.equal(Number(after.installment_pct), 0.5);
  const cr = (await h.db.query(`SELECT sales_amount, manager_amount FROM commission_requests WHERE ex_unit_id = $1`, [old.body.unit.id])).rows[0];
  assert.deepEqual([Number(cr.sales_amount), Number(cr.manager_amount)], [2000, 1000]);
});

test('a marketing project: the split is edited; units already sold keep theirs', async () => {
  const pr = await h.call(c.t.owner, 'POST', '/exclusive/projects', { name: 'كمبوند التسويق', kind: 'marketing', developerName: 'مطور التسويق', totalPct: 4, salesPct: 0.5, managerPct: 0.25 });
  assert.equal(pr.status, 201, JSON.stringify(pr.body));
  const pid = pr.body.project.id;
  const old = await h.call(c.t.e1, 'POST', '/exclusive/units', await asLead(h, c.ids.e1, { projectId: pid, unitNo: 'MK-1', clientName: 'عميل قديم', unitPrice: 2_000_000,
    expectedContractDate: '2026-12-15' }));
  assert.equal(old.status, 201, JSON.stringify(old.body));
  const ed = await h.call(c.t.owner, 'PATCH', `/commissions/projects/${pid}`, { totalPct: 5, salesPct: 1, managerPct: 0.5, companyPct: 3.5 });
  assert.equal(ed.status, 200, JSON.stringify(ed.body));
  assert.equal((await h.call(c.t.owner, 'PATCH', `/commissions/projects/${pid}`, { totalPct: 5, salesPct: 1, managerPct: 0.5, companyPct: 3 })).status, 400, 'must add up');
  const row = (await h.db.query(`SELECT total_pct, sales_pct, manager_pct FROM ex_units WHERE id = $1`, [old.body.unit.id])).rows[0];
  assert.deepEqual([row.total_pct, row.sales_pct, row.manager_pct].map(Number), [4, 0.5, 0.25]);
  const nu = await h.call(c.t.e1, 'POST', '/exclusive/units', await asLead(h, c.ids.e1, { projectId: pid, unitNo: 'MK-2', clientName: 'عميل جديد', unitPrice: 2_000_000,
    expectedContractDate: '2026-12-15' }));
  assert.deepEqual(nu.body.unit.myCommission, { amount: 20_000, state: 'potential' }, '1% of 2,000,000');
});
