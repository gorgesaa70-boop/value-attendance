import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { harness, cast, asLead, insertEmployee, PW, type Harness } from './helpers.ts';
import { unitShares } from '../src/lib/commission-shares.ts';
import { schedule } from '../src/modules/exclusive.ts';
import { forgetCompanyOtp } from '../src/modules/company-payouts.ts';

/**
 * Accounting audit 2026-12-11 — regression tests of the corrected findings (docs/ACCOUNTING_REMEDIATION_2026-12-11.md).
 * Each test is the audit's reproduction turned around: it failed (or showed the wrong number) before the fix.
 *  F-01 a reversal never rewrites a past (closed) period — it counts on its own date
 *  F-02 a marketing company's fee / commission paid through the generic expense route is capped like /pay
 *  F-03 a marketing project's sale money is the client's — not in «المتاح بعد الأمانات»
 *  F-04 obligations come off the distributable cash; an owner's draw is capped by it (at request and approval), one at a time
 *  F-05 cancelling a sale stops its commission (pending → rejected, approved & unpaid → voided)
 *  F-06 a lead channel's points never give the staff more than the commission
 *  F-07 a cash-count shortage / surplus is in the profit of its period
 *  F-08 the cash-ledger totals are the whole period's, not the first 1000 rows'
 *  F-09 a receipt is not reversed once its money was refunded / moved out
 *  F-11 the exclusive schedule is split in whole piasters
 *  + a reconciliation: the ledger, the boxes and the overview agree
 */
const SQL083 = readFileSync(new URL('../../db/migrations/083_financial_year_closing.sql', import.meta.url), 'utf8');
const SQL084 = readFileSync(new URL('../../db/migrations/084_marketing_company_payment_otp.sql', import.meta.url), 'utf8');
const IMG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(400, 5)]).toString('base64');

let h: Harness; let c: Awaited<ReturnType<typeof cast>>;
before(async () => { h = await harness('2025-06-10T08:00:00Z'); c = await cast(h); });
after(async () => { await h.close(); });

const overview = async (q = '') => (await h.call(c.t.owner, 'GET', `/cash/overview${q}`)).body;
const marketingProject = async (name: string) => (await h.db.query(`INSERT INTO commission_projects (name, kind, total_pct, sales_pct, manager_pct, company_pct, created_by)
  VALUES ($1, 'marketing', 2, 1, 0.5, 0.5, $2) RETURNING id`, [name, c.ids.owner])).rows[0].id as string;

test('F-01 reversing a document of a closed year books the reversal in its own period; the closed year keeps its profit', async () => {
  // 083 / 084 are in the test template since main's 2026-11-23 release: applied here only where missing
  if (!(await h.db.query(`SELECT to_regclass('public.fy_closings') AS t`)).rows[0].t) await h.db.tx(async (q) => { await q.query(SQL083); });
  const r = await h.call(c.t.owner, 'POST', '/cash/receipts', { recipient: 'manager', kind: 'commission', amount: 5000, payerName: 'مطور', purpose: 'عمولة' });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const e = await h.call(c.t.owner, 'POST', '/cash/expenses', { cashbox: 'office', amount: 1000, category: 'إيجار', reason: 'إيجار يونيو', beneficiary: 'المالك' });
  assert.equal(e.status, 201, JSON.stringify(e.body));
  const y2025 = async () => (await overview('?from=2025-01-01&to=2025-12-31')).result;
  const before = await y2025();
  assert.equal(before.net, 4000);
  h.now.value = new Date('2026-02-01T08:00:00Z');
  await h.db.query(`INSERT INTO fy_closings (fiscal_year, version, status, started_by, approved_by, approved_at, approved_hash, closed_by, closed_at, snapshot, snapshot_hash)
                    VALUES (2025, 1, 'closed', $1, $1, now(), 'x', $1, now(), '{}'::jsonb, 'x')`, [c.ids.owner]);
  // the reversals happen now (the database clock — after 2025)
  assert.equal((await h.call(c.t.owner, 'POST', `/cash/expenses/${e.body.expense.id}/reverse`, { reason: 'تصحيح بعد التقفيل' })).status, 200);
  assert.equal((await h.call(c.t.owner, 'POST', `/cash/receipts/${r.body.receipt?.id ?? r.body.receiptIds?.[0] ?? r.body.id}/reverse`, { reason: 'تصحيح بعد التقفيل' })).status, 200);
  const after = await y2025();
  assert.equal(after.net, 4000, 'the closed year keeps its profit');
  assert.equal(after.expenses?.total ?? after.expensesTotal ?? undefined, before.expenses?.total ?? before.expensesTotal ?? undefined);
  // the whole history nets to zero (both documents undone), the current period carries the reversal
  const all = (await overview()).result;
  assert.equal(all.net, 0);
  const today = new Date().toISOString().slice(0, 10);
  const now = (await overview(`?from=2026-01-01&to=${today}`)).result;
  assert.equal(now.net, -4000, 'the reversal (−5000 income, +1000 cost back) is in the period it happened');
});

test('F-07 a cash-count shortage lowers the profit of its period; a surplus raises it', async () => {
  const ov0 = await overview();
  const adj = await h.call(c.t.owner, 'POST', '/cash/adjustments', { cashbox: 'office', kind: 'adjustment', amount: -700, reason: 'عجز جرد' });
  assert.ok(adj.status === 200 || adj.status === 201, JSON.stringify(adj.body));
  const ov1 = await overview();
  assert.equal(ov1.available.office.total, ov0.available.office.total - 700);
  assert.equal(ov1.result.net, ov0.result.net - 700);
  await h.call(c.t.owner, 'POST', '/cash/adjustments', { cashbox: 'office', kind: 'adjustment', amount: 200, reason: 'زيادة جرد' });
  assert.equal((await overview()).result.net, ov0.result.net - 500);
});

test('F-08 the ledger totals are the whole period\'s (summed in the database), and the answer says it was cut', async () => {
  await h.db.query(`INSERT INTO cash_receipts (kind, amount_egp, cashbox, actual_recipient_id, payer_name, purpose, occurred_at, recorded_by)
                    SELECT 'other', 1, 'office', $1, 'payer', 'bulk', now() - (g || ' minutes')::interval, $1 FROM generate_series(1, 1200) g`, [c.ids.owner]);
  const l = (await h.call(c.t.owner, 'GET', '/cash/ledger?cashbox=office')).body;
  const real = (await h.db.query(`SELECT COALESCE(sum(amount) FILTER (WHERE amount > 0), 0) AS i, COALESCE(sum(-amount) FILTER (WHERE amount < 0), 0) AS o,
                                         count(*)::int AS n FROM cash_ledger WHERE cashbox = 'office'`)).rows[0];
  assert.equal(l.entries.length, 1000);
  assert.equal(l.totals.in, Number(real.i));
  assert.equal(l.totals.out, Number(real.o));
  assert.equal(l.count, real.n);
  assert.equal(l.truncated, true);
  const rc = (await h.call(c.t.owner, 'GET', '/cash/receipts?cashbox=office')).body;
  assert.equal(rc.receipts.length, 500);
  assert.equal(rc.truncated, true);
  // housekeeping: these 1200 one-pound receipts are reversed so they do not weigh on the next tests' numbers
  await h.db.query(`UPDATE cash_receipts SET status = 'reversed', reversed_by = $1, reversed_at = occurred_at, reverse_reason = 'تنظيف الاختبار' WHERE purpose = 'bulk'`, [c.ids.owner]);
});

test('reconciliation: ledger = boxes = overview; ledger in − out = balance', async () => {
  const ov = await overview();
  const led = (await h.db.query(`SELECT cashbox, sum(amount) AS b FROM cash_ledger GROUP BY cashbox`)).rows;
  const box = (b: string) => Math.round(Number(led.find((x) => x.cashbox === b)?.b ?? 0) * 100) / 100;
  assert.equal(ov.available.office.total, box('office'));
  assert.equal(ov.available.hr.total, box('hr'));
  assert.equal(ov.available.total, Math.round((box('office') + box('hr')) * 100) / 100);
  assert.equal(Math.round((ov.available.office.cash + ov.available.office.bank) * 100) / 100, ov.available.office.total);
  const l = (await h.call(c.t.owner, 'GET', '/cash/ledger?cashbox=all')).body;
  assert.equal(Math.round((l.totals.in - l.totals.out) * 100) / 100, ov.available.total);
});

test('F-03 a marketing project\'s sale money is held for the client, not the office\'s distributable cash', async () => {
  const proj = await marketingProject('مشروع وسيط ٢');
  const body = await asLead(h, c.ids.hr, { projectId: proj, unitNo: 'S-2', buyerName: 'مشتري ٢', totalPrice: 500_000, downPayment: 500_000,
    saleDate: '2026-02-01', downPaymentDueDate: '2026-02-01' });
  const s = await h.call(c.t.hr, 'POST', '/sales', body);
  assert.equal(s.status, 201, JSON.stringify(s.body));
  const ov0 = await overview();
  const col = await h.call(c.t.owner, 'POST', `/sales/${s.body.sale.id}/collect-auto`, { recipient: 'manager', kind: 'down_payment', amount: 500_000 });
  assert.equal(col.status, 201, JSON.stringify(col.body));
  const ov1 = await overview();
  assert.equal(ov1.available.total - ov0.available.total, 500_000, 'the money is in the box');
  assert.equal(ov1.available.clientFunds - ov0.available.clientFunds, 500_000, 'and held for the client');
  assert.equal(ov1.available.afterTrust, ov0.available.afterTrust, 'not the office\'s to spend');
  assert.equal(ov1.result.net, ov0.result.net, 'nor its profit');
  // the sale is cancelled and the client paid back: nothing is held any more
  await h.call(c.t.owner, 'POST', `/sales/${s.body.sale.id}/cancel`, { reason: 'إلغاء' });
  const rf = await h.call(c.t.owner, 'POST', `/sales/${s.body.sale.id}/refund`, { cashbox: 'office', amount: 500_000 });
  assert.ok(rf.status === 200 || rf.status === 201, JSON.stringify(rf.body));
  const ov2 = await overview();
  assert.equal(ov2.available.clientFunds, ov0.available.clientFunds);
  assert.equal(ov2.available.afterTrust, ov0.available.afterTrust);
});

test('F-09 a receipt of a sale already refunded to the client is not reversed', async () => {
  const proj = await marketingProject('مشروع ريفند');
  const body = await asLead(h, c.ids.hr, { projectId: proj, unitNo: 'R-1', buyerName: 'مشتري', totalPrice: 100_000, downPayment: 100_000, saleDate: '2026-02-01', downPaymentDueDate: '2026-02-01' });
  const s = (await h.call(c.t.hr, 'POST', '/sales', body)).body.sale;
  const col = await h.call(c.t.owner, 'POST', `/sales/${s.id}/collect-auto`, { recipient: 'manager', kind: 'down_payment', amount: 100_000 });
  assert.equal(col.status, 201, JSON.stringify(col.body));
  await h.call(c.t.owner, 'POST', `/sales/${s.id}/cancel`, { reason: 'إلغاء' });
  await h.call(c.t.owner, 'POST', `/sales/${s.id}/refund`, { cashbox: 'office', amount: 100_000 });
  const rv = await h.call(c.t.owner, 'POST', `/cash/receipts/${col.body.receiptIds[0]}/reverse`, { reason: 'تصحيح' });
  assert.equal(rv.status, 409, JSON.stringify(rv.body));
  assert.equal(rv.body.error?.details?.reason ?? rv.body.details?.reason ?? rv.body.reason, 'refunded_beyond_collected');
  const d = (await h.call(c.t.owner, 'GET', `/sales/${s.id}`)).body.sale;
  assert.ok(d.refunded <= d.collected, `refunded ${d.refunded} ≤ collected ${d.collected}`);
  assert.equal((await h.db.query(`SELECT status FROM cash_receipts WHERE id = $1`, [col.body.receiptIds[0]])).rows[0].status, 'posted');
});

test('F-09 a receipt of an exclusive unit whose money was moved out of the trust is not reversed', async () => {
  const p = (await h.db.query(`INSERT INTO commission_projects (name, kind, total_pct, sales_pct, manager_pct, company_pct, created_by, owner_name, contract_pct, installment_pct)
                               VALUES ('حصري أمانة', 'exclusive', 2, 1, 0.5, 0.5, $1, 'مالك المشروع', 1, 1) RETURNING id`, [c.ids.owner])).rows[0].id;
  const u = (await h.db.query(`INSERT INTO ex_units (project_id, unit_no, client_name, unit_price, deposit_amount, sales_id, total_pct, contract_pct, sales_pct, manager_pct, status)
                               VALUES ($1, 'X-1', 'عميل حصري', 1000000, 50000, $2, 2, 2, 1, 0.5, 'reserved') RETURNING id`, [p, c.ids.e1])).rows[0].id;
  const rc = (await h.db.query(`INSERT INTO cash_receipts (kind, amount_egp, cashbox, actual_recipient_id, payer_name, purpose, recorded_by, ex_unit_id)
                                VALUES ('reservation', 50000, 'office', $1, 'عميل حصري', 'عربون', $1, $2) RETURNING id`, [c.ids.owner, u])).rows[0].id;
  await h.db.query(`INSERT INTO ex_commission_transfers (project_id, amount_egp, created_by) VALUES ($1, 20000, $2)`, [p, c.ids.owner]);
  const rv = await h.call(c.t.owner, 'POST', `/cash/receipts/${rc}/reverse`, { reason: 'تصحيح' });
  assert.equal(rv.status, 409, JSON.stringify(rv.body));
  assert.equal((await h.db.query(`SELECT status FROM cash_receipts WHERE id = $1`, [rc])).rows[0].status, 'posted');
  // a plain receipt (nothing paid against it) is still reversed as before
  const o = await h.call(c.t.owner, 'POST', '/cash/receipts', { recipient: 'manager', kind: 'other', amount: 50, payerName: 'عميل', purpose: 'غلط' });
  const oid = o.body.receipt?.id ?? o.body.receiptIds?.[0] ?? o.body.id;
  assert.equal((await h.call(c.t.owner, 'POST', `/cash/receipts/${oid}/reverse`, { reason: 'تصحيح' })).status, 200);
});

test('F-05 cancelling a sale voids its approved, unpaid commission and cancels the entitlements', async () => {
  const proj = await marketingProject('مشروع وسيط');
  const body = await asLead(h, c.ids.hr, { projectId: proj, unitNo: 'S-1', buyerName: 'مشتري', totalPrice: 1_000_000, downPayment: 1_000_000,
    saleDate: '2026-02-01', downPaymentDueDate: '2026-02-01', withCommission: true, pricePerM2: 10000, areaM2: 100, employeeId: c.ids.e1 });
  const s = await h.call(c.t.hr, 'POST', '/sales', body);
  assert.equal(s.status, 201, JSON.stringify(s.body));
  const crId = s.body.sale.commission.id;
  const d = await h.call(c.t.owner, 'POST', `/commissions/requests/${crId}/decision`, { decision: 'approve', month: '2026-02' });
  assert.equal(d.status, 200, JSON.stringify(d.body));
  const ovBefore = await overview();
  assert.ok(ovBefore.available.obligations.commissions >= 15_000, 'the approved commission is owed');
  const cancel = await h.call(c.t.owner, 'POST', `/sales/${s.body.sale.id}/cancel`, { reason: 'العميل انسحب' });
  assert.equal(cancel.status, 200, JSON.stringify(cancel.body));
  assert.equal(cancel.body.commissionOnCancel, 'voided');
  const ents = (await h.db.query(`SELECT status FROM commission_entitlements WHERE request_id = $1`, [crId])).rows;
  assert.ok(ents.length > 0 && ents.every((x) => x.status === 'cancelled'), JSON.stringify(ents));
  assert.equal((await h.db.query(`SELECT status FROM commission_requests WHERE id = $1`, [crId])).rows[0].status, 'voided');
  assert.equal((await overview()).available.obligations.commissions, ovBefore.available.obligations.commissions - 15_000);
});

test('F-05 cancelling a sale whose commission is still pending rejects the request', async () => {
  const proj = await marketingProject('مشروع وسيط ٣');
  const body = await asLead(h, c.ids.hr, { projectId: proj, unitNo: 'S-3', buyerName: 'مشتري ٣', totalPrice: 200_000, downPayment: 200_000,
    saleDate: '2026-02-01', downPaymentDueDate: '2026-02-01', withCommission: true, pricePerM2: 2000, areaM2: 100, employeeId: c.ids.e1 });
  const s = await h.call(c.t.hr, 'POST', '/sales', body);
  assert.equal(s.status, 201, JSON.stringify(s.body));
  const cancel = await h.call(c.t.owner, 'POST', `/sales/${s.body.sale.id}/cancel`, { reason: 'العميل انسحب' });
  assert.equal(cancel.body.commissionOnCancel, 'rejected');
  assert.equal((await h.db.query(`SELECT status FROM commission_requests WHERE id = $1`, [s.body.sale.commission.id])).rows[0].status, 'rejected');
});

test('F-06 a lead channel\'s bonus never takes the staff past 100% of the commission (the bonus is cut, sales first)', async () => {
  const ch = (await h.db.query(`INSERT INTO lead_channels (name, sales_adj, manager_adj) VALUES ('قناة اختبار', 90, 10) RETURNING id`)).rows[0].id;
  const p = { kind: 'marketing', total_pct: 2.5, contract_pct: null, sales_share: 20, manager_share: 5, mk_campaign_share: 5, mk_partner_share: 1, partner_company_id: null };
  const s = await unitShares(h.db as any, p, { channel_id: ch }, null);
  assert.ok(s.salesPct + s.managerPct <= 2.5 + 1e-9, `staff ${s.salesPct + s.managerPct} of 2.5`);
  assert.deepEqual(s.shares, { sales: 85, manager: 15 });
  // a channel within the room is untouched
  const ch2 = (await h.db.query(`INSERT INTO lead_channels (name, sales_adj, manager_adj) VALUES ('قناة عادية', 5, -2) RETURNING id`)).rows[0].id;
  const s2 = await unitShares(h.db as any, p, { channel_id: ch2 }, null);
  assert.deepEqual(s2.shares, { sales: 25, manager: 3 });
});

test('F-11 the exclusive schedule is split in whole piasters and adds up to the rest exactly', () => {
  assert.deepEqual(schedule(104.6, 100, 2, 1, '2026-01-15').map((x) => x.amount), [2.3, 2.3]);
  const s3 = schedule(1000, 0, 3, 1, '2026-01-31');
  assert.deepEqual(s3.map((x) => x.amount), [333.33, 333.33, 333.34]);
  assert.deepEqual(s3.map((x) => x.due), ['2026-01-31', '2026-02-28', '2026-03-31']);
  for (const [price, down, n] of [[1_234_567.89, 100_000.01, 7], [999.99, 0.5, 12], [10, 0, 3]] as const) {
    const t = schedule(price, down, n, 1, '2026-01-01').reduce((a, x) => a + Math.round(x.amount * 100), 0);
    assert.equal(t, Math.round((price - down) * 100));
  }
});

test('F-04 obligations come off the distributable cash; an owner\'s draw is capped by it at request and at approval', async () => {
  const o2 = await insertEmployee(h.db, { code: 'OWNER2', name: 'مالك تاني', role: 'owner' });
  const t2 = await h.login('OWNER2', PW);
  assert.equal((await h.call(c.t.owner, 'PUT', '/cash/owners', { owners: [{ employeeId: c.ids.owner, pct: 50 }, { employeeId: o2, pct: 50 }] })).status, 200);
  await h.call(c.t.owner, 'POST', '/cash/receipts', { recipient: 'manager', kind: 'commission', amount: 100_000, payerName: 'مطور', purpose: 'عمولة كبيرة' });
  const ov0 = await overview();
  assert.equal(ov0.available.distributable,
    Math.round((ov0.available.afterTrust - ov0.available.obligations.total - ov0.available.pendingDraws) * 100) / 100);
  // a draw asked while the cash covers it …
  const acc = (await h.call(c.t.owner, 'GET', '/cash/injections')).body.owners.find((x: any) => x.id === c.ids.owner).account;
  const amt = Math.floor(Math.min(acc.balance, ov0.available.distributable) * 0.8);
  assert.ok(amt > 1000, `draw ${amt}`);
  const draw = await h.call(c.t.owner, 'POST', '/cash/owner-draws', { amount: amt });
  assert.equal(draw.status, 201, JSON.stringify(draw.body));
  // … then a big commission becomes owed (approved, unpaid): the office owes more than it may hand out
  const proj = await marketingProject('مشروع كبير');
  const body = await asLead(h, c.ids.hr, { projectId: proj, unitNo: 'BIG-1', buyerName: 'مشتري كبير', totalPrice: 20_000_000, downPayment: 20_000_000,
    saleDate: '2026-02-01', downPaymentDueDate: '2026-02-01', withCommission: true, pricePerM2: 200_000, areaM2: 100, employeeId: c.ids.e1 });
  const s = await h.call(c.t.hr, 'POST', '/sales', body);
  assert.equal(s.status, 201, JSON.stringify(s.body));
  assert.equal((await h.call(c.t.owner, 'POST', `/commissions/requests/${s.body.sale.commission.id}/decision`, { decision: 'approve', month: '2026-02' })).status, 200);
  const ov1 = await overview();
  assert.ok(ov1.available.obligations.commissions >= 300_000, JSON.stringify(ov1.available.obligations));
  assert.ok(ov1.available.distributable < 0, 'nothing is distributable');
  // the second owner's approval re-checks: refused
  const ap = await h.call(t2, 'POST', `/cash/expenses/${draw.body.draw.id}/decision`, { decision: 'approve' });
  assert.equal(ap.status, 422, JSON.stringify(ap.body));
  assert.equal((await h.db.query(`SELECT status FROM cash_expenses WHERE id = $1`, [draw.body.draw.id])).rows[0].status, 'pending_approval');
  // and a new draw is refused at the request
  const d2 = await h.call(t2, 'POST', '/cash/owner-draws', { amount: 100 });
  assert.equal(d2.status, 422, JSON.stringify(d2.body));
  // the commission is cancelled (the sale falls through): the cash is distributable again and the draw goes through
  await h.call(c.t.owner, 'POST', `/sales/${s.body.sale.id}/cancel`, { reason: 'العميل انسحب' });
  const ap2 = await h.call(t2, 'POST', `/cash/expenses/${draw.body.draw.id}/decision`, { decision: 'approve' });
  assert.equal(ap2.status, 200, JSON.stringify(ap2.body));
});

test('F-04 concurrency: two simultaneous draws of 80% of the balance — exactly one is accepted', async () => {
  const acc = (await h.call(c.t.owner, 'GET', '/cash/injections')).body.owners.find((x: any) => x.id === c.ids.owner).account;
  const room = (await overview()).available.distributable;
  const amt = Math.floor(Math.min(acc.balance - acc.pending, room) * 0.8);
  assert.ok(amt > 0, `draw ${amt}`);
  const res = await Promise.all([1, 2].map(() => h.call(c.t.owner, 'POST', '/cash/owner-draws', { amount: amt })));
  assert.equal(res.filter((x) => x.status === 201).length, 1, JSON.stringify(res.map((x) => [x.status, x.body])));
});

test('F-02 a fixed-fee marketing company is never paid its month twice (generic expense + /pay)', async () => {
  if (!(await h.db.query(`SELECT 1 FROM information_schema.columns WHERE table_name = 'cash_expenses' AND column_name = 'mk_period'`)).rowCount) {
    await h.db.tx(async (q) => { await q.query(SQL084); });
  }
  forgetCompanyOtp();
  h.now.value = new Date('2026-03-31T10:00:00Z');
  const co = await h.call(c.t.owner, 'POST', '/marketing-companies', { name: 'ميديا ثابت', kind: 'fixed', monthlyFee: 800 });
  assert.equal(co.status, 201, JSON.stringify(co.body));
  const id = co.body.company.id;
  const g = await h.call(c.t.owner, 'POST', '/cash/expenses', { cashbox: 'office', amount: 800, category: 'شركة تسويق', reason: 'راتب مارس', beneficiary: 'ميديا', marketingCompanyId: id, attachment: IMG, month: '2026-03' });
  assert.equal(g.status, 201, JSON.stringify(g.body));
  assert.equal((await h.db.query(`SELECT to_char(mk_period, 'YYYY-MM') AS m FROM cash_expenses WHERE id = $1`, [g.body.expense.id])).rows[0].m, '2026-03');
  const p = await h.call(c.t.owner, 'POST', `/marketing-companies/${id}/pay`, { month: '2026-03', attachment: IMG });
  assert.equal(p.status, 409, JSON.stringify(p.body));
  const again = await h.call(c.t.owner, 'POST', '/cash/expenses', { cashbox: 'office', amount: 1, category: 'شركة تسويق', reason: 'راتب مارس تاني', beneficiary: 'ميديا', marketingCompanyId: id, attachment: IMG, month: '2026-03' });
  assert.equal(again.status, 422, JSON.stringify(again.body));
  // another month is still payable
  const apr = await h.call(c.t.owner, 'POST', '/cash/expenses', { cashbox: 'office', amount: 800, category: 'شركة تسويق', reason: 'راتب أبريل', beneficiary: 'ميديا', marketingCompanyId: id, attachment: IMG, month: '2026-04' });
  assert.equal(apr.status, 201, JSON.stringify(apr.body));
  const paid = (await h.db.query(`SELECT sum(amount_egp) AS s FROM cash_expenses WHERE marketing_company_id = $1 AND status = 'posted' AND mk_period = '2026-03-01'`, [id])).rows[0];
  assert.equal(Number(paid.s), 800);
  // money given to the company that is not its fee (ads / work money, no month) stays possible, outside the fee
  const ads = await h.call(c.t.owner, 'POST', '/cash/expenses', { cashbox: 'office', amount: 300, category: 'شركة تسويق', reason: 'إعلان', beneficiary: 'ميديا', marketingCompanyId: id, attachment: IMG });
  assert.equal(ads.status, 201, JSON.stringify(ads.body));
  assert.equal((await h.db.query(`SELECT mk_period FROM cash_expenses WHERE id = $1`, [ads.body.expense.id])).rows[0].mk_period, null);
});

test('F-02 a commission company is not paid more than it earned through the generic expense route', async () => {
  const co = await h.call(c.t.owner, 'POST', '/marketing-companies', { name: 'ميديا عمولة', kind: 'commission', defaultPct: 1 });
  assert.equal(co.status, 201, JSON.stringify(co.body));
  const x = await h.call(c.t.owner, 'POST', '/cash/expenses', { cashbox: 'office', amount: 100, category: 'شركة تسويق', reason: 'عمولة', beneficiary: 'ميديا', marketingCompanyId: co.body.company.id, attachment: IMG });
  assert.equal(x.status, 422, JSON.stringify(x.body));
});
