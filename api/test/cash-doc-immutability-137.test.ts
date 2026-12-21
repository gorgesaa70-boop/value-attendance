import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { harness, cast, type Harness } from './helpers.ts';

/**
 * PROPOSED 137 (db/proposed/137_cash_doc_immutability.sql, audit 2026-12-11 F-13): once a receipt / expense is posted,
 * its accounting meaning is frozen and its status only moves forward. The application's own flows keep working.
 * The suite applies the proposed file itself (it is not in db/migrations until the owner approves it).
 */
const SQL137 = readFileSync(new URL('../../db/proposed/137_cash_doc_immutability.sql', import.meta.url), 'utf8');
let h: Harness; let c: Awaited<ReturnType<typeof cast>>;
before(async () => {
  h = await harness('2026-03-10T08:00:00Z'); c = await cast(h);
  if (!(await h.db.query(`SELECT 1 FROM pg_proc WHERE proname = 'cash_doc_meaning_guard'`)).rowCount) await h.db.query(SQL137);
});
after(async () => { await h.close(); });

const refuse = async (sql: string, params: unknown[], re: RegExp) => {
  await assert.rejects(h.db.query(sql, params), (e: any) => re.test(String(e.message)));
};

test('a posted receipt keeps its kind / method / links; it can be reversed once and never un-reversed', async () => {
  const r = await h.call(c.t.owner, 'POST', '/cash/receipts', { recipient: 'manager', kind: 'commission', amount: 500, payerName: 'مطور', purpose: 'عمولة' });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const id = r.body.receipt?.id ?? r.body.receiptIds?.[0] ?? r.body.id;
  await refuse(`UPDATE cash_receipts SET kind = 'other' WHERE id = $1`, [id], /kind cannot be changed/);
  await refuse(`UPDATE cash_receipts SET payment_method = 'bank_transfer' WHERE id = $1`, [id], /payment_method cannot be changed/);
  assert.equal((await h.call(c.t.owner, 'POST', `/cash/receipts/${id}/reverse`, { reason: 'تصحيح' })).status, 200);
  await refuse(`UPDATE cash_receipts SET status = 'posted' WHERE id = $1`, [id], /status cannot go from reversed to posted/);
});

test('expenses: the app\'s flows (classification, approval, rejection, reversal) still work; the meaning is frozen', async () => {
  const e = await h.call(c.t.owner, 'POST', '/cash/expenses', { cashbox: 'office', amount: 300, category: 'إيجار', reason: 'إيجار', beneficiary: 'المالك' });
  assert.equal(e.status, 201, JSON.stringify(e.body));
  const id = e.body.expense.id;
  await refuse(`UPDATE cash_expenses SET payment_method = 'bank' WHERE id = $1`, [id], /payment_method cannot be changed/);
  await refuse(`UPDATE cash_expenses SET category = 'x' WHERE id = $1`, [id], /category cannot be changed/);
  await refuse(`UPDATE cash_expenses SET owner_draw_id = $2 WHERE id = $1`, [id, c.ids.owner], /owner_draw_id cannot be changed/);
  await refuse(`UPDATE cash_expenses SET status = 'pending_approval' WHERE id = $1`, [id], /status cannot go from posted/);
  // review and reversal (the app's own updates) pass
  assert.equal((await h.call(c.t.owner, 'POST', `/cash/expenses/${id}/review`, {})).status, 200);
  assert.equal((await h.call(c.t.owner, 'POST', `/cash/expenses/${id}/reverse`, { reason: 'تصحيح' })).status, 200);
  // an HR expense above the threshold waits; while waiting it may still be corrected, then approved / rejected
  const big = await h.call(c.t.hr, 'POST', '/cash/expenses', { cashbox: 'hr', amount: 5000, category: 'صيانة', reason: 'تكييف', beneficiary: 'فني' });
  assert.equal(big.body.expense.status, 'pending_approval');
  await h.db.query(`UPDATE cash_expenses SET category = 'صيانة تكييف' WHERE id = $1`, [big.body.expense.id]);
  assert.equal((await h.call(c.t.owner, 'POST', `/cash/expenses/${big.body.expense.id}/decision`, { decision: 'approve' })).status, 200);
  const big2 = await h.call(c.t.hr, 'POST', '/cash/expenses', { cashbox: 'hr', amount: 6000, category: 'صيانة', reason: 'سباكة', beneficiary: 'فني' });
  assert.equal((await h.call(c.t.owner, 'POST', `/cash/expenses/${big2.body.expense.id}/decision`, { decision: 'reject', reason: 'مش محتاجين' })).status, 200);
  await refuse(`UPDATE cash_expenses SET status = 'posted' WHERE id = $1`, [big2.body.expense.id], /status cannot go from rejected to posted/);
});
