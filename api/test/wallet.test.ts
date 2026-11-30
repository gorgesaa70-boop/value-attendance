// المحفظة الداخلية (Internal Wallet, migration 102): debts between coworkers, shared bills, repayments, privacy,
// idempotency, concurrency, reminders and the database's own guards.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { harness, cast, type Harness } from './helpers.ts';
import { walletSweep } from '../src/modules/wallet.ts';
import { equalSplit, piastres, sqlMoney } from '../src/lib/wallet-money.ts';

let h: Harness; let c: Awaited<ReturnType<typeof cast>>;
before(async () => { h = await harness('2026-03-10T08:00:00Z'); c = await cast(h); });
after(async () => { await h.close(); });

const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex').toString('base64');
const loan = (tok: string, to: string, amount: number, extra: Record<string, unknown> = {}) =>
  h.call(tok, 'POST', '/wallet/transactions', { kind: 'loan_request', counterpartyId: to, amount, description: 'سلفة', ...extra });
const record = (tok: string, to: string, amount: number, extra: Record<string, unknown> = {}) =>
  h.call(tok, 'POST', '/wallet/transactions', { kind: 'debt_record', counterpartyId: to, amount, category: 'food', description: 'غدا', ...extra });
const accept = (tok: string, id: string) => h.call(tok, 'POST', `/wallet/transactions/${id}/accept`, {});
const repay = (tok: string, id: string, amount: number, extra: Record<string, unknown> = {}) =>
  h.call(tok, 'POST', `/wallet/transactions/${id}/repayments`, { amount, ...extra });
const summary = async (tok: string) => (await h.call(tok, 'GET', '/wallet/summary')).body;
const detail = async (tok: string, id: string) => (await h.call(tok, 'GET', `/wallet/transactions/${id}`)).body;
const notes = async (who: string, type: string) => (await h.db.query(`SELECT * FROM notifications WHERE recipient_id = $1 AND type = $2 ORDER BY created_at`, [who, type])).rows;
/** an accepted debt: [debtorTok] borrows [amount] from [creditor] */
async function activeDebt(debtorTok: string, creditorId: string, creditorTok: string, amount: number, extra: Record<string, unknown> = {}) {
  const r = await loan(debtorTok, creditorId, amount, extra);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal((await accept(creditorTok, r.body.transaction.id)).status, 200);
  return r.body.transaction.id as string;
}

test('money helpers: piastres, exact equal split with rounding', () => {
  assert.deepEqual(equalSplit(60000, 4), [15000, 15000, 15000, 15000]);
  assert.deepEqual(equalSplit(10000, 3), [3334, 3333, 3333]);
  assert.equal(equalSplit(10000, 3).reduce((s, v) => s + v, 0), 10000);
  assert.deepEqual(equalSplit(1, 3), [1, 0, 0]);
  assert.equal(piastres(0.1 + 0.2, 'x'), 30);
  assert.equal(sqlMoney(3334), '33.34');
  assert.equal(sqlMoney(5), '0.05');
  assert.throws(() => piastres(1.005, 'x'));
  assert.throws(() => piastres(0, 'x'));
  assert.throws(() => piastres(-5, 'x'));
});

test('loan request: the recipient accepts; who accepted and when are kept; balances follow', async () => {
  const r = await loan(c.t.e1, c.ids.e2, 500, { dueDate: '2026-04-01' });
  assert.equal(r.status, 201);
  const t = r.body.transaction;
  assert.equal(t.status, 'pending');
  assert.equal(t.creditor.id, c.ids.e2);
  assert.equal(t.debtor.id, c.ids.e1);
  assert.equal(t.displayStatus, 'awaiting_other');
  // a pending request is not an obligation yet
  assert.equal((await summary(c.t.e1)).iOwe, 0);
  assert.equal((await summary(c.t.e2)).counts.awaitingMe, 1);
  const n = await notes(c.ids.e2, 'wallet_debt_request');
  assert.equal(n.length, 1);
  assert.equal(n[0].entity, 'wallet_transaction');
  assert.equal(n[0].entity_id, t.id);
  // the requester cannot accept his own request
  assert.equal((await accept(c.t.e1, t.id)).status, 409);
  const ok = await accept(c.t.e2, t.id);
  assert.equal(ok.status, 200);
  assert.equal(ok.body.transaction.status, 'active');
  assert.equal(ok.body.transaction.acceptedBy.id, c.ids.e2);
  assert.ok(ok.body.transaction.acceptedAt);
  // a repeated tap changes nothing
  assert.equal((await accept(c.t.e2, t.id)).body.already, true);
  assert.equal((await notes(c.ids.e1, 'wallet_debt_accepted')).length, 1);
  const s1 = await summary(c.t.e1), s2 = await summary(c.t.e2);
  assert.equal(s1.iOwe, 500); assert.equal(s1.owedToMe, 0); assert.equal(s1.net, -500);
  assert.equal(s2.owedToMe, 500); assert.equal(s2.net, 500);
  const hist = (await detail(c.t.e1, t.id)).history.map((e: any) => e.type);
  assert.deepEqual(hist, ['created', 'accepted']);
});

test('debt paid by another person: Peter paid 250 for Ahmed — counts only after Ahmed confirms; a rejection stays in the history', async () => {
  const r = await record(c.t.e2, c.ids.e3, 250);   // e2 (creditor) paid for e3
  assert.equal(r.status, 201);
  const id = r.body.transaction.id;
  assert.equal(r.body.transaction.creditor.id, c.ids.e2);
  assert.equal(r.body.transaction.categoryAr, 'أكل');
  assert.equal((await summary(c.t.e3)).iOwe, 0);
  const rej = await h.call(c.t.e3, 'POST', `/wallet/transactions/${id}/reject`, { reason: 'مش أنا' });
  assert.equal(rej.status, 200);
  assert.equal(rej.body.transaction.status, 'rejected');
  assert.equal(rej.body.transaction.rejectionReason, 'مش أنا');
  assert.equal((await h.call(c.t.e3, 'POST', `/wallet/transactions/${id}/reject`, {})).status, 400, 'a reason is required');
  assert.equal((await accept(c.t.e3, id)).status, 409, 'a rejected debt cannot be accepted afterwards');
  assert.equal((await notes(c.ids.e2, 'wallet_debt_rejected')).length, 1);
  const list = (await h.call(c.t.e2, 'GET', '/wallet/transactions?filter=rejected')).body.transactions;
  assert.ok(list.some((t: any) => t.id === id));
  // the debtor records that he owes: the creditor confirms
  const own = await record(c.t.e3, c.ids.e2, 40, { myRole: 'debtor' });
  assert.equal(own.body.transaction.debtor.id, c.ids.e3);
  assert.equal((await accept(c.t.e2, own.body.transaction.id)).body.transaction.status, 'active');
});

test('input rules: no debt with yourself, positive amounts with 2 decimals, active employees only, a real category', async () => {
  assert.equal((await loan(c.t.e1, c.ids.e1, 10)).status, 400);
  assert.equal((await loan(c.t.e1, c.ids.e2, 0)).status, 400);
  assert.equal((await loan(c.t.e1, c.ids.e2, -3)).status, 400);
  assert.equal((await loan(c.t.e1, c.ids.e2, 10.555)).status, 400);
  assert.equal((await loan(c.t.e1, c.ids.e2, '10' as any)).status, 400);
  assert.equal((await loan(c.t.e1, c.ids.e2, 10, { category: 'casino' })).status, 400);
  assert.equal((await loan(c.t.e1, randomUUID(), 10)).status, 400);
  await h.db.query(`UPDATE employees SET status = 'inactive' WHERE id = $1`, [c.ids.acc]);
  assert.equal((await loan(c.t.e1, c.ids.acc, 10)).status, 400, 'an inactive employee cannot be chosen');
  await h.db.query(`UPDATE employees SET status = 'active' WHERE id = $1`, [c.ids.acc]);
  assert.equal((await record(c.t.e1, c.ids.e2, 10, { expenseDate: '2026-12-01' })).status, 400, 'a future date');
  assert.equal((await loan(c.t.e1, c.ids.e2, 10, { dueDate: '2026-01-01' })).status, 400, 'a due date in the past');
  const people = (await h.call(c.t.e1, 'GET', '/wallet/people')).body.people;
  assert.ok(people.length >= 7);
  assert.ok(!people.some((p: any) => p.id === c.ids.e1), 'not myself');
  assert.deepEqual(Object.keys(people[0]).sort(), ['id', 'name'], 'id and name only — no code, salary, phone or email');
});

test('duplicate requests: the same clientRef returns the first debt, also when sent at the same moment', async () => {
  const ref = randomUUID();
  const a = await loan(c.t.e1, c.ids.e3, 75, { clientRef: ref });
  const b = await loan(c.t.e1, c.ids.e3, 75, { clientRef: ref });
  assert.equal(a.status, 201); assert.equal(b.status, 200);
  assert.equal(b.body.duplicate, true);
  assert.equal(b.body.transaction.id, a.body.transaction.id);
  const ref2 = randomUUID();
  const all = await Promise.all(Array.from({ length: 6 }, () => loan(c.t.e1, c.ids.e3, 80, { clientRef: ref2 })));
  assert.ok(all.every((r) => r.status === 200 || r.status === 201), all.map((r) => r.status).join(','));
  assert.equal(new Set(all.map((r) => r.body.transaction.id)).size, 1);
  assert.equal((await h.db.query(`SELECT count(*)::int n FROM wallet_transactions WHERE client_ref = $1`, [ref2])).rows[0].n, 1);
  assert.equal((await notes(c.ids.e3, 'wallet_debt_request')).filter((n: any) => n.entity_id === a.body.transaction.id).length, 1);
});

test('repayments: partial, rejected with a reason, never above what is open, settled only after the creditor confirms', async () => {
  const id = await activeDebt(c.t.e1, c.ids.sm1, c.t.sm1, 500);
  const r1 = await repay(c.t.e1, id, 200, { description: 'كاش' });
  assert.equal(r1.status, 201);
  // a claim alone settles nothing
  let d = await detail(c.t.e1, id);
  assert.equal(d.transaction.remaining, 500);
  assert.equal(d.transaction.pendingRepayments, 200);
  assert.equal(d.actions.maxRepayment, 300);
  const over = await repay(c.t.e1, id, 301);
  assert.equal(over.status, 400);
  assert.equal(over.body.error.details.reason, 'wallet_over_repay');
  assert.equal((await notes(c.ids.sm1, 'wallet_repayment_requested')).length, 1);
  // only the creditor decides
  assert.equal((await h.call(c.t.e1, 'POST', `/wallet/repayments/${r1.body.repaymentId}/confirm`, {})).status, 403);
  assert.equal((await h.call(c.t.e3, 'POST', `/wallet/repayments/${r1.body.repaymentId}/confirm`, {})).status, 404);
  const ok1 = await h.call(c.t.sm1, 'POST', `/wallet/repayments/${r1.body.repaymentId}/confirm`, {});
  assert.equal(ok1.status, 200);
  assert.equal(ok1.body.transaction.remaining, 300);
  assert.equal(ok1.body.transaction.displayStatus, 'partially_repaid');
  assert.equal((await notes(c.ids.e1, 'wallet_repayment_confirmed')).length, 1);
  const r2 = await repay(c.t.e1, id, 300);
  assert.equal((await h.call(c.t.sm1, 'POST', `/wallet/repayments/${r2.body.repaymentId}/reject`, {})).status, 400, 'a reason is required');
  const rej = await h.call(c.t.sm1, 'POST', `/wallet/repayments/${r2.body.repaymentId}/reject`, { reason: 'ما وصلنيش' });
  assert.equal(rej.status, 200);
  assert.equal(rej.body.transaction.remaining, 300);
  assert.equal(rej.body.transaction.status, 'active');
  assert.equal((await notes(c.ids.e1, 'wallet_repayment_rejected')).length, 1);
  const r3 = await repay(c.t.e1, id, 300);
  const fin = await h.call(c.t.sm1, 'POST', `/wallet/repayments/${r3.body.repaymentId}/confirm`, {});
  assert.equal(fin.body.transaction.status, 'settled');
  assert.equal(fin.body.transaction.remaining, 0);
  assert.equal((await notes(c.ids.e1, 'wallet_settled')).length, 1);
  assert.equal((await notes(c.ids.sm1, 'wallet_settled')).length, 1);
  d = await detail(c.t.sm1, id);
  assert.deepEqual(d.repayments.map((x: any) => x.status), ['confirmed', 'rejected', 'confirmed']);
  assert.equal(d.repayments[1].rejectionReason, 'ما وصلنيش');
  assert.deepEqual(d.history.map((e: any) => e.type), ['created', 'accepted', 'repayment_initiated', 'repayment_confirmed',
    'repayment_initiated', 'repayment_rejected', 'repayment_initiated', 'repayment_confirmed', 'settled']);
  assert.equal((await repay(c.t.e1, id, 1)).status, 409, 'no repayment on a settled debt');
  // full repayment in one go, recorded by the creditor himself (confirmed at once)
  const id2 = await activeDebt(c.t.e2, c.ids.sm1, c.t.sm1, 120);
  const got = await repay(c.t.sm1, id2, 120, { paidOn: '2026-03-10' });
  assert.equal(got.status, 201);
  assert.equal(got.body.transaction.status, 'settled');
  assert.equal((await notes(c.ids.e2, 'wallet_repayment_recorded')).length, 1);
});

test('concurrent repayment submissions and decisions: one wins, the balance never goes below zero', async () => {
  const id = await activeDebt(c.t.e3, c.ids.sm2, c.t.sm2, 100);
  const tries = await Promise.all(Array.from({ length: 6 }, () => repay(c.t.e3, id, 60)));
  assert.equal(tries.filter((r) => r.status === 201).length, 1, tries.map((r) => r.status).join(','));
  assert.ok(tries.every((r) => r.status === 201 || r.status === 400), tries.map((r) => r.status).join(','));
  const rid = tries.find((r) => r.status === 201)!.body.repaymentId;
  const dec = await Promise.all([
    h.call(c.t.sm2, 'POST', `/wallet/repayments/${rid}/confirm`, {}),
    h.call(c.t.sm2, 'POST', `/wallet/repayments/${rid}/confirm`, {}),
    h.call(c.t.sm2, 'POST', `/wallet/repayments/${rid}/reject`, { reason: 'تجربة' }),
    h.call(c.t.sm2, 'POST', `/wallet/repayments/${rid}/confirm`, {}),
  ]);
  const st = (await h.db.query(`SELECT status FROM wallet_repayments WHERE id = $1`, [rid])).rows[0].status;
  assert.ok(['confirmed', 'rejected'].includes(st));
  assert.ok(dec.every((r) => r.status === 200 || r.status === 409), dec.map((r) => r.status).join(','));
  const confirmedEvents = (await h.db.query(`SELECT count(*)::int n FROM wallet_transaction_events WHERE repayment_id = $1 AND event_type IN ('repayment_confirmed', 'repayment_rejected')`, [rid])).rows[0].n;
  assert.equal(confirmedEvents, 1, 'one decision recorded');
  // a repeated clientRef on a repayment: one row
  const ref = randomUUID();
  const twice = await Promise.all([repay(c.t.e3, id, 10, { clientRef: ref }), repay(c.t.e3, id, 10, { clientRef: ref })]);
  assert.equal(new Set(twice.map((r) => r.body.repaymentId)).size, 1, twice.map((r) => r.status).join(','));
});

test('cancellation and corrections keep the history; confirmed repayments are never cancelled away', async () => {
  // pending: only its creator withdraws it
  const p = (await loan(c.t.e1, c.ids.e2, 30)).body.transaction.id;
  assert.equal((await h.call(c.t.e2, 'POST', `/wallet/transactions/${p}/cancel`, { reason: 'مش عايزه' })).status, 403);
  assert.equal((await h.call(c.t.e1, 'POST', `/wallet/transactions/${p}/cancel`, {})).status, 400, 'a reason is required');
  const w = await h.call(c.t.e1, 'POST', `/wallet/transactions/${p}/cancel`, { reason: 'استغنيت' });
  assert.equal(w.body.transaction.status, 'cancelled');
  assert.equal(w.body.transaction.cancelReason, 'استغنيت');
  // active with a confirmed repayment: no cancel — «تسوية» closes the rest and keeps the repayment
  const id = await activeDebt(c.t.e1, c.ids.e2, c.t.e2, 300);
  const rp = await repay(c.t.e2, id, 100);
  assert.equal(rp.status, 201);
  assert.equal((await h.call(c.t.e1, 'POST', `/wallet/transactions/${id}/cancel`, { reason: 'خلاص' })).status, 403, 'the debtor cannot cancel');
  assert.equal((await h.call(c.t.e2, 'POST', `/wallet/transactions/${id}/cancel`, { reason: 'خلاص' })).status, 409);
  const pend = await repay(c.t.e1, id, 50);
  assert.equal((await h.call(c.t.e1, 'POST', `/wallet/transactions/${id}/settle`, { reason: 'سماح' })).status, 403);
  const st = await h.call(c.t.e2, 'POST', `/wallet/transactions/${id}/settle`, { reason: 'مسامح في الباقي' });
  assert.equal(st.status, 200);
  assert.equal(st.body.transaction.status, 'settled');
  assert.equal(st.body.transaction.repaid, 100);
  assert.equal(st.body.transaction.settlementNote, 'مسامح في الباقي');
  assert.equal((await h.db.query(`SELECT status FROM wallet_repayments WHERE id = $1`, [pend.body.repaymentId])).rows[0].status, 'cancelled');
  // active, nothing repaid: the creditor may cancel
  const id2 = await activeDebt(c.t.e1, c.ids.e2, c.t.e2, 60);
  const cx = await h.call(c.t.e2, 'POST', `/wallet/transactions/${id2}/cancel`, { reason: 'اتسجلت غلط' });
  assert.equal(cx.body.transaction.status, 'cancelled');
  assert.equal((await notes(c.ids.e1, 'wallet_cancelled')).length >= 1, true);
  // corrections: due date by the creditor, amount only lowered, never below what was paid
  const id3 = await activeDebt(c.t.e1, c.ids.e2, c.t.e2, 400);
  await repay(c.t.e2, id3, 150);
  assert.equal((await h.call(c.t.e1, 'PATCH', `/wallet/transactions/${id3}`, { dueDate: '2026-05-01' })).status, 403);
  const due = await h.call(c.t.e2, 'PATCH', `/wallet/transactions/${id3}`, { dueDate: '2026-05-01' });
  assert.equal(due.body.transaction.dueDate, '2026-05-01');
  assert.equal((await h.call(c.t.e2, 'PATCH', `/wallet/transactions/${id3}`, { amount: 500, reason: 'زيادة' })).body.error.details.reason, 'wallet_increase');
  assert.equal((await h.call(c.t.e2, 'PATCH', `/wallet/transactions/${id3}`, { amount: 100, reason: 'غلط' })).body.error.details.reason, 'wallet_below_repaid');
  assert.equal((await h.call(c.t.e2, 'PATCH', `/wallet/transactions/${id3}`, { amount: 350 })).status, 400, 'a reason is required');
  const fix = await h.call(c.t.e2, 'PATCH', `/wallet/transactions/${id3}`, { amount: 350, reason: 'الحساب كان 350' });
  assert.equal(fix.body.transaction.amount, 350);
  assert.equal(fix.body.transaction.originalAmount, 400);
  assert.equal(fix.body.transaction.remaining, 200);
  const hist = (await detail(c.t.e1, id3)).history;
  assert.deepEqual(hist.filter((e: any) => ['due_date_changed', 'amount_corrected'].includes(e.type)).map((e: any) => e.details.to), ['2026-05-01', 350]);
  assert.equal(hist.find((e: any) => e.type === 'amount_corrected').details.from, 400);
  // lowering to exactly what was paid settles it
  const done = await h.call(c.t.e2, 'PATCH', `/wallet/transactions/${id3}`, { amount: 150, reason: 'اتفقنا على كده' });
  assert.equal(done.body.transaction.status, 'settled');
});

test('shared bill, equal split: 600 between four — three obligations to the payer, each confirmed by its participant', async () => {
  const ref = randomUUID();
  const body = { totalAmount: 600, category: 'food', description: 'غدا الفريق', payerId: c.ids.e1, splitMode: 'equal',
    participants: [c.ids.e1, c.ids.e2, c.ids.e3, c.ids.solo], clientRef: ref };
  const r = await h.call(c.t.e1, 'POST', '/wallet/shared-expenses', body);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const s = r.body.sharedExpense;
  assert.equal(s.participants.length, 4);
  assert.ok(s.participants.every((p: any) => p.allocated === 150));
  assert.equal(s.participants.find((p: any) => p.isPayer).status, 'confirmed');
  assert.equal((await h.db.query(`SELECT count(*)::int n FROM wallet_transactions WHERE shared_expense_id = $1`, [s.id])).rows[0].n, 3, 'none for the payer');
  // repeated submission: no duplicate bill, no duplicate debts
  const again = await h.call(c.t.e1, 'POST', '/wallet/shared-expenses', body);
  assert.equal(again.body.duplicate, true);
  assert.equal(again.body.sharedExpense.id, s.id);
  assert.equal((await h.db.query(`SELECT count(*)::int n FROM wallet_shared_expenses WHERE client_ref = $1`, [ref])).rows[0].n, 1);
  for (const who of [c.ids.e2, c.ids.e3, c.ids.solo]) {
    const n = (await notes(who, 'wallet_shared_invite')).filter((x: any) => x.entity_id === s.id);
    assert.equal(n.length, 1);
    assert.equal(n[0].entity, 'wallet_shared_expense');
  }
  const before = (await summary(c.t.e1)).owedToMe;
  const conf = await h.call(c.t.e2, 'POST', `/wallet/shared-expenses/${s.id}/confirm`, {});
  assert.equal(conf.status, 200);
  assert.equal(conf.body.sharedExpense.participants.find((p: any) => p.employee.id === c.ids.e2).status, 'confirmed');
  assert.equal((await summary(c.t.e1)).owedToMe, before + 150);
  assert.equal((await notes(c.ids.e1, 'wallet_shared_confirmed')).filter((x: any) => x.entity_id === s.id).length, 1);
  const rej = await h.call(c.t.e3, 'POST', `/wallet/shared-expenses/${s.id}/reject`, { reason: 'ماكلتش' });
  assert.equal(rej.body.sharedExpense.participants.find((p: any) => p.employee.id === c.ids.e3).status, 'rejected');
  // solo confirms through the debt itself (same rule)
  const soloTx = (await h.db.query(`SELECT id FROM wallet_transactions WHERE shared_expense_id = $1 AND debtor_id = $2`, [s.id, c.ids.solo])).rows[0].id;
  assert.equal((await accept(c.t.solo, soloTx)).body.transaction.status, 'active');
  const view = (await h.call(c.t.e1, 'GET', `/wallet/shared-expenses/${s.id}`)).body.sharedExpense;
  assert.deepEqual(view.participants.map((p: any) => [p.employee.id === c.ids.e1 ? 'payer' : p.status]).flat().sort(), ['confirmed', 'confirmed', 'payer', 'rejected']);
  assert.equal(view.progress.confirmed, 2);
  // a participant sees the others' shares, not their remaining balances
  const asE2 = (await h.call(c.t.e2, 'GET', `/wallet/shared-expenses/${s.id}`)).body.sharedExpense;
  assert.equal(asE2.participants.find((p: any) => p.employee.id === c.ids.solo).remaining, null);
  assert.equal(asE2.participants.find((p: any) => p.employee.id === c.ids.e2).remaining, 150);
  // a settled participant shows as settled
  await repay(c.t.e1, soloTx, 150);
  const v2 = (await h.call(c.t.e1, 'GET', `/wallet/shared-expenses/${s.id}`)).body.sharedExpense;
  assert.equal(v2.participants.find((p: any) => p.employee.id === c.ids.solo).status, 'settled');
});

test('shared bill: rounding adds up exactly, custom amounts must match the total, the payer confirms when someone else created it', async () => {
  const pv = await h.call(c.t.e1, 'POST', '/wallet/shared-expenses/preview', { totalAmount: 100, participants: [c.ids.e1, c.ids.e2, c.ids.e3] });
  assert.deepEqual(pv.body.allocations.map((x: any) => x.amount), [33.34, 33.33, 33.33]);
  const r = await h.call(c.t.e1, 'POST', '/wallet/shared-expenses', { totalAmount: 100, payerId: c.ids.e1, participants: [c.ids.e1, c.ids.e2, c.ids.e3] });
  const sums = await h.db.query(`SELECT sum(allocated_amount) AS s FROM wallet_shared_expense_participants WHERE shared_expense_id = $1`, [r.body.sharedExpense.id]);
  assert.equal(Number(sums.rows[0].s), 100);
  const bad = await h.call(c.t.e1, 'POST', '/wallet/shared-expenses', { totalAmount: 300, payerId: c.ids.e1, splitMode: 'custom',
    participants: [{ employeeId: c.ids.e1, amount: 100 }, { employeeId: c.ids.e2, amount: 150 }] });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error.details.reason, 'wallet_split_mismatch');
  assert.equal((await h.call(c.t.e1, 'POST', '/wallet/shared-expenses', { totalAmount: 100, participants: [c.ids.e1] })).status, 400, 'nobody owes anything');
  assert.equal((await h.call(c.t.e1, 'POST', '/wallet/shared-expenses', { totalAmount: 100, payerId: c.ids.e2, participants: [c.ids.e2, c.ids.e3] })).status, 400,
    'the creator must be the payer or a participant');
  assert.equal((await h.call(c.t.e1, 'POST', '/wallet/shared-expenses', { totalAmount: 100, participants: [c.ids.e1, c.ids.e2, c.ids.e2] })).status, 400, 'duplicates');
  // custom: the payer paid, did not eat (0); e2 created it as a participant → his own debt waits for the payer
  const cu = await h.call(c.t.e2, 'POST', '/wallet/shared-expenses', { totalAmount: 250.5, payerId: c.ids.sm1, splitMode: 'custom', category: 'drinks',
    participants: [{ employeeId: c.ids.e2, amount: 200 }, { employeeId: c.ids.e3, amount: 50.5 }] });
  assert.equal(cu.status, 201, JSON.stringify(cu.body));
  const sid = cu.body.sharedExpense.id;
  const payerRow = cu.body.sharedExpense.participants.find((p: any) => p.isPayer);
  assert.equal(payerRow.allocated, 0);
  assert.equal(payerRow.status, 'pending');
  assert.equal((await notes(c.ids.sm1, 'wallet_shared_payer_confirm')).filter((x: any) => x.entity_id === sid).length, 1);
  const e2tx = (await h.db.query(`SELECT * FROM wallet_transactions WHERE shared_expense_id = $1 AND debtor_id = $2`, [sid, c.ids.e2])).rows[0];
  assert.equal(e2tx.status, 'pending', 'waits for the payer');
  assert.ok(e2tx.debtor_confirmed_at);
  const pc = await h.call(c.t.sm1, 'POST', `/wallet/shared-expenses/${sid}/confirm`, {});
  assert.equal(pc.status, 200);
  assert.equal((await h.db.query(`SELECT status FROM wallet_transactions WHERE id = $1`, [e2tx.id])).rows[0].status, 'active');
  assert.equal((await h.db.query(`SELECT status FROM wallet_transactions WHERE shared_expense_id = $1 AND debtor_id = $2`, [sid, c.ids.e3])).rows[0].status, 'pending');
  // the creator cancels the bill (no confirmed repayment yet); others may not
  assert.equal((await h.call(c.t.e3, 'POST', `/wallet/shared-expenses/${sid}/cancel`, { reason: 'مش موافق' })).status, 403);
  const cx = await h.call(c.t.e2, 'POST', `/wallet/shared-expenses/${sid}/cancel`, { reason: 'اتسجلت مرتين' });
  assert.equal(cx.body.sharedExpense.status, 'cancelled');
  assert.equal((await h.db.query(`SELECT count(*)::int n FROM wallet_transactions WHERE shared_expense_id = $1 AND status <> 'cancelled'`, [sid])).rows[0].n, 0);
  const sc = (await notes(c.ids.e3, 'wallet_shared_cancelled')).filter((x: any) => x.entity_id === sid);
  assert.equal(sc.length, 1);
  assert.equal(sc[0].entity, 'wallet_shared_expense');
  // the payer refusing: the whole bill and every pending debt are rejected
  const pr = await h.call(c.t.e2, 'POST', '/wallet/shared-expenses', { totalAmount: 90, payerId: c.ids.sm2, participants: [c.ids.e2, c.ids.e3, c.ids.sm2] });
  const rj = await h.call(c.t.sm2, 'POST', `/wallet/shared-expenses/${pr.body.sharedExpense.id}/reject`, { reason: 'مدفعتش' });
  assert.equal(rj.body.sharedExpense.status, 'rejected');
  assert.equal((await h.db.query(`SELECT count(*)::int n FROM wallet_transactions WHERE shared_expense_id = $1 AND status = 'rejected'`, [pr.body.sharedExpense.id])).rows[0].n, 2);
});

test('privacy: only the two sides see a debt — no manager, owner, HR or coworker; shared bills only for their people', async () => {
  const id = await activeDebt(c.t.e1, c.ids.e2, c.t.e2, 45, { attachment: { data: PNG, name: 'r.png' } });
  for (const tok of [c.t.sm1, c.t.owner, c.t.hr, c.t.e3, c.t.acc]) {
    assert.equal((await h.call(tok, 'GET', `/wallet/transactions/${id}`)).status, 404);
    assert.equal((await accept(tok, id)).status, 404);
    assert.equal((await repay(tok, id, 1)).status, 404);
    assert.equal((await h.call(tok, 'POST', `/wallet/transactions/${id}/cancel`, { reason: 'تجربة' })).status, 404);
    const list = (await h.call(tok, 'GET', '/wallet/transactions?filter=all&limit=200')).body.transactions;
    assert.ok(!list.some((t: any) => t.id === id));
  }
  const d = await detail(c.t.e1, id);
  assert.equal(d.attachments.length, 1);
  const file = await h.call(c.t.e2, 'GET', `/wallet/attachments/${d.attachments[0].id}`);
  assert.equal(file.status, 200);
  assert.equal(file.headers.get('content-type'), 'image/png');
  assert.equal((await h.call(c.t.sm1, 'GET', `/wallet/attachments/${d.attachments[0].id}`)).status, 404);
  assert.equal((await h.call(c.t.owner, 'GET', `/wallet/attachments/${d.attachments[0].id}`)).status, 404);
  assert.equal((await loan(c.t.e1, c.ids.e2, 5, { attachment: { data: Buffer.from('not an image').toString('base64') } })).status, 400);
  const s = (await h.call(c.t.e1, 'POST', '/wallet/shared-expenses', { totalAmount: 20, participants: [c.ids.e1, c.ids.e2] })).body.sharedExpense;
  assert.equal((await h.call(c.t.e3, 'GET', `/wallet/shared-expenses/${s.id}`)).status, 404);
  assert.equal((await h.call(c.t.e3, 'POST', `/wallet/shared-expenses/${s.id}/confirm`, {})).status, 404);
  assert.ok(!(await h.call(c.t.sm1, 'GET', '/wallet/shared-expenses')).body.sharedExpenses.some((x: any) => x.id === s.id));
  // the wallet notifications list carries only the person's own wallet notifications
  const wn = (await h.call(c.t.e2, 'GET', '/wallet/notifications')).body.notifications;
  assert.ok(wn.length > 0 && wn.every((n: any) => n.type.startsWith('wallet_')));
  assert.equal((await h.call(null, 'GET', '/wallet/summary')).status, 401);
});

test('notification routing: every wallet notification names its record — a shared bill for wallet_shared_*, else a debt', async () => {
  const rows = (await h.db.query(`SELECT n.type, n.entity, n.entity_id FROM notifications n WHERE n.type LIKE 'wallet\\_%'`)).rows;
  const types = new Set(rows.map((r: any) => r.type));
  for (const t of ['wallet_debt_request', 'wallet_debt_accepted', 'wallet_debt_rejected', 'wallet_shared_invite', 'wallet_shared_payer_confirm',
    'wallet_shared_confirmed', 'wallet_shared_rejected', 'wallet_shared_cancelled', 'wallet_repayment_requested', 'wallet_repayment_recorded',
    'wallet_repayment_confirmed', 'wallet_repayment_rejected', 'wallet_settled', 'wallet_cancelled', 'wallet_corrected']) {
    assert.ok(types.has(t), `${t} was sent in this suite`);
  }
  for (const r of rows) {
    assert.ok(r.entity_id, `${r.type} carries its record id`);
    if (r.type.startsWith('wallet_shared_')) {
      assert.equal(r.entity, 'wallet_shared_expense', r.type);
      assert.equal((await h.db.query(`SELECT count(*)::int n FROM wallet_shared_expenses WHERE id = $1`, [r.entity_id])).rows[0].n, 1, r.type);
    } else {
      assert.equal(r.entity, 'wallet_transaction', r.type);
      assert.equal((await h.db.query(`SELECT count(*)::int n FROM wallet_transactions WHERE id = $1`, [r.entity_id])).rows[0].n, 1, r.type);
    }
  }
  // a wallet notification is only ever about a record its recipient is part of
  const leaks = await h.db.query(`SELECT n.type FROM notifications n
     LEFT JOIN wallet_transactions t ON n.entity = 'wallet_transaction' AND t.id::text = n.entity_id
     LEFT JOIN wallet_shared_expenses s ON n.entity = 'wallet_shared_expense' AND s.id::text = n.entity_id
    WHERE n.type LIKE 'wallet\\_%' AND NOT (
      (t.id IS NOT NULL AND n.recipient_id IN (t.creditor_id, t.debtor_id))
      OR (s.id IS NOT NULL AND (n.recipient_id IN (s.creator_id, s.payer_id)
          OR EXISTS (SELECT 1 FROM wallet_shared_expense_participants x WHERE x.shared_expense_id = s.id AND x.employee_id = n.recipient_id))))`);
  assert.deepEqual(leaks.rows, []);
});

test('a settled («تم التصفيه») account is refused', async () => {
  await h.db.query(`UPDATE employees SET legacy_fields = legacy_fields || '{"status":"تم التصفيه"}'::jsonb WHERE id = $1`, [c.ids.acc]);
  assert.equal((await h.call(c.t.acc, 'GET', '/wallet/summary')).status, 403);
  assert.equal((await loan(c.t.acc, c.ids.e1, 5)).status, 403);
  assert.equal((await loan(c.t.e1, c.ids.acc, 5)).status, 400, 'nobody can open a new debt with a settled account');
  assert.ok(!(await h.call(c.t.e1, 'GET', '/wallet/people')).body.people.some((p: any) => p.id === c.ids.acc));
  await h.db.query(`UPDATE employees SET legacy_fields = legacy_fields - 'status' WHERE id = $1`, [c.ids.acc]);
});

test('history filters, search and per-person balances', async () => {
  const base = '/wallet/transactions?limit=200';
  const all = (await h.call(c.t.e1, 'GET', `${base}&filter=all`)).body.transactions;
  const owe = (await h.call(c.t.e1, 'GET', `${base}&filter=i_owe`)).body.transactions;
  assert.ok(owe.length > 0 && owe.every((t: any) => t.direction === 'i_owe' && t.status === 'active'));
  for (const f of ['settled', 'rejected', 'cancelled', 'pending']) {
    const l = (await h.call(c.t.e1, 'GET', `${base}&filter=${f}`)).body.transactions;
    assert.ok(l.every((t: any) => t.status === f), f);
  }
  const shared = (await h.call(c.t.e2, 'GET', `${base}&filter=shared`)).body.transactions;
  assert.ok(shared.length > 0 && shared.every((t: any) => t.kind === 'shared_expense'));
  const food = (await h.call(c.t.e2, 'GET', `${base}&category=food`)).body.transactions;
  assert.ok(food.every((t: any) => t.category === 'food'));
  const byName = (await h.call(c.t.e1, 'GET', `${base}&q=${encodeURIComponent('موظف ٢')}`)).body.transactions;
  assert.ok(byName.length > 0 && byName.every((t: any) => t.counterparty.id === c.ids.e2 || t.description.includes('موظف ٢')));
  const byDesc = (await h.call(c.t.e1, 'GET', `${base}&q=${encodeURIComponent('سلفة')}`)).body.transactions;
  assert.ok(byDesc.length > 0);
  const person = (await h.call(c.t.e1, 'GET', `${base}&personId=${c.ids.e2}`)).body.transactions;
  assert.ok(person.every((t: any) => t.counterparty.id === c.ids.e2));
  assert.equal((await h.call(c.t.e1, 'GET', `${base}&from=2026-03-11`)).body.transactions.length, 0);
  assert.equal((await h.call(c.t.e1, 'GET', `${base}&filter=nope`)).status, 400);
  assert.ok(all.length >= owe.length);
  // balances = the sum of each active debt minus its confirmed repayments, per person
  const b = (await h.call(c.t.e1, 'GET', '/wallet/balances')).body.people;
  const check = await h.db.query(`SELECT COALESCE(sum(t.amount - COALESCE((SELECT sum(r.amount) FROM wallet_repayments r WHERE r.transaction_id = t.id AND r.status = 'confirmed'), 0)), 0) AS s
     FROM wallet_transactions t WHERE t.status = 'active' AND t.debtor_id = $1`, [c.ids.e1]);
  assert.equal(b.reduce((s: number, p: any) => s + Math.round(p.iOwe * 100), 0), Math.round(Number(check.rows[0].s) * 100));
  assert.equal((await summary(c.t.e1)).iOwe, Number(check.rows[0].s));
  const s = await summary(c.t.e1);
  assert.equal(Math.round(s.net * 100), Math.round(s.owedToMe * 100) - Math.round(s.iOwe * 100));
});

test('due-date reminders: the day before, then overdue to the debtor and (optionally) the creditor — each once', async () => {
  const id = await activeDebt(c.t.e3, c.ids.e1, c.t.e1, 70, { dueDate: '2026-03-11' });
  const quiet = await activeDebt(c.t.e3, c.ids.e2, c.t.e2, 30, { dueDate: '2026-03-11', remindCreditor: false });
  const count = async (who: string, type: string, tx: string) =>
    (await h.db.query(`SELECT count(*)::int n FROM notifications WHERE recipient_id = $1 AND type = $2 AND entity_id = $3`, [who, type, tx])).rows[0].n;
  await walletSweep(h.db, h.now.value);
  await walletSweep(h.db, h.now.value);
  assert.equal(await count(c.ids.e3, 'wallet_due_soon', id), 1);
  assert.equal(await count(c.ids.e3, 'wallet_overdue', id), 0);
  h.now.value = new Date('2026-03-12T08:00:00Z');
  await walletSweep(h.db, h.now.value);
  await walletSweep(h.db, h.now.value);
  assert.equal(await count(c.ids.e3, 'wallet_overdue', id), 1);
  assert.equal(await count(c.ids.e1, 'wallet_overdue_creditor', id), 1);
  assert.equal(await count(c.ids.e3, 'wallet_overdue', quiet), 1);
  assert.equal(await count(c.ids.e2, 'wallet_overdue_creditor', quiet), 0, 'the creditor turned it off for this debt');
  const d = await detail(c.t.e3, id);
  assert.equal(d.transaction.overdue, true);
  assert.equal(d.transaction.displayStatus, 'overdue');
  assert.ok((await summary(c.t.e3)).counts.overdue >= 2);
  // a new due date is a new reminder; a settled debt is never reminded
  await h.call(c.t.e1, 'PATCH', `/wallet/transactions/${id}`, { dueDate: '2026-03-13' });
  await walletSweep(h.db, h.now.value);
  assert.equal(await count(c.ids.e3, 'wallet_due_soon', id), 2);
  await repay(c.t.e2, quiet, 30);
  h.now.value = new Date('2026-03-20T08:00:00Z');
  const before = await count(c.ids.e3, 'wallet_overdue', quiet);
  await walletSweep(h.db, h.now.value);
  assert.equal(await count(c.ids.e3, 'wallet_overdue', quiet), before);
  h.now.value = new Date('2026-03-10T08:00:00Z');
});

test('the database itself: append-only history, no over-confirmation, no reopening a closed debt', async () => {
  const id = await activeDebt(c.t.e1, c.ids.e3, c.t.e3, 10);
  await assert.rejects(h.db.query(`UPDATE wallet_transaction_events SET details = '{}' WHERE transaction_id = $1`, [id]));
  await assert.rejects(h.db.query(`DELETE FROM wallet_transaction_events WHERE transaction_id = $1`, [id]));
  await assert.rejects(h.db.query(`DELETE FROM wallet_transactions WHERE id = $1`, [id]));
  const t = (await h.db.query(`SELECT * FROM wallet_transactions WHERE id = $1`, [id])).rows[0];
  await assert.rejects(h.db.query(`INSERT INTO wallet_repayments (transaction_id, debtor_id, creditor_id, amount, paid_on, status, recorded_by, confirmed_at, confirmed_by)
    VALUES ($1,$2,$3,11,'2026-03-10','confirmed',$3,now(),$3)`, [id, t.debtor_id, t.creditor_id]), 'more than the debt');
  await assert.rejects(h.db.query(`UPDATE wallet_transactions SET creditor_id = $2 WHERE id = $1`, [id, c.ids.owner]), 'parties are fixed');
  await assert.rejects(h.db.query(`UPDATE wallet_transactions SET status = 'settled', settled_at = now() WHERE id = $1`, [id]), 'not paid');
  await repay(c.t.e3, id, 10);
  await assert.rejects(h.db.query(`UPDATE wallet_transactions SET status = 'active' WHERE id = $1`, [id]), 'a settled debt stays settled');
  await assert.rejects(h.db.query(`UPDATE wallet_transactions SET status = 'cancelled', cancelled_at = now(), cancelled_by = creditor_id, cancel_reason = 'xxx' WHERE id = $1`, [id]));
});
