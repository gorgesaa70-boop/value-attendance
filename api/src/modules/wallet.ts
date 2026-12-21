import { ok, type Module } from '../ctx.ts';
import { one, type Q } from '../db.ts';
import { AppError, conflict, forbidden, invalid, notFound } from '../http/errors.ts';
import type { Req } from '../http/router.ts';
import { bool, date, isUuid, obj, oneOf, str, uuid } from '../http/validate.ts';
import { authenticate, notSettled, type Actor } from '../auth/context.ts';
import { local } from '../lib/time.ts';
import { isHeic, readFileBytes, sniffMime, storeFile, unsupportedFile } from '../lib/files.ts';
import { egp, equalSplit, label, piastres, sqlMoney, toP } from '../lib/wallet-money.ts';
import { notify } from './notify.ts';

/**
 * المحفظة الداخلية — Internal Wallet (migration 102).
 *
 * A personal ledger of small debts between coworkers. It is not the company's accounting: it never touches a cashbox,
 * a payout or payroll, and no balance is stored — every figure comes from the confirmed records (a debt both sides
 * confirmed, minus the repayments its creditor confirmed).
 *
 * Privacy: a person reaches only debts where he is the creditor or the debtor, shared bills he created / paid / shares,
 * and his own notifications. No role or permission widens that (a manager sees nothing of his team's wallets); anything
 * else answers 404, so ids cannot be probed. Marketing companies never reach these routes (their token is refused by
 * authenticate) and a settled («تم التصفيه») account is refused.
 *
 * Every change runs in one database transaction with the debt row locked (FOR UPDATE), so repeated taps, two phones or
 * two people acting at once resolve to one outcome; create requests carry an optional clientRef (idempotency key) that
 * returns the first result on a repeat. The database triggers of 102 enforce the same rules again.
 */

export const CATEGORIES = ['food', 'drinks', 'personal_loan', 'shared_purchase', 'transport', 'other'] as const;
export const CATEGORY_AR: Record<string, string> = {
  food: 'أكل', drinks: 'قهوة ومشروبات', personal_loan: 'سلفة شخصية', shared_purchase: 'مشتريات مشتركة', transport: 'مواصلات', other: 'أخرى',
};
const KIND_AR: Record<string, string> = { loan_request: 'طلب سلفة', debt_record: 'تسجيل مديونية', shared_expense: 'مصاريف مشتركة' };
const MAX_ATTACHMENT = 5 * 1024 * 1024;
const MAX_PARTICIPANTS = 30;

// ------------------------------------------------------------------ installed? (the code may reach a database before 102)
let installed: { at: number; ok: boolean } | null = null;
async function walletInstalled(q: Q): Promise<boolean> {
  if (installed && (installed.ok || Date.now() - installed.at < 60_000)) return installed.ok;
  const r = await one<{ ok: boolean }>(q, `SELECT to_regclass('public.wallet_transactions') IS NOT NULL AS ok`);
  installed = { at: Date.now(), ok: r?.ok === true };
  return installed.ok;
}
/** for the throwaway test databases */
export function forgetWalletInstalled() { installed = null; }

async function walletActor(q: Q, req: Req): Promise<Actor> {
  const a = await authenticate(q, req);
  if (a.partner) throw forbidden();
  if (a.settled) throw forbidden('This account is settled');
  if (!(await walletInstalled(q))) {
    throw new AppError('service_unavailable', 'المحفظة الداخلية لسه مش متفعّلة على السيرفر', { reason: 'wallet_not_installed' });
  }
  return a;
}

const today = (now: Date) => local(now).date;
const addDays = (d: string, n: number) => new Date(Date.parse(d + 'T00:00:00Z') + n * 86_400_000).toISOString().slice(0, 10);
const dstr = (v: unknown): string | null => v == null ? null : v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10);

function reason(b: Record<string, unknown>, field = 'reason', min = 3): string {
  const r = str(b, field, { optional: true, max: 500 }) ?? '';
  if (r.length < min) throw invalid('اكتب السبب (3 حروف على الأقل)', { field, reason: 'wallet_reason_required' });
  return r;
}

/** an optional receipt: { data: base64, name } — a photo (jpeg / png / webp) or a PDF, by its own bytes, ≤ 5 MB */
function readAttachment(v: unknown): { buf: Buffer; mime: string; name: string } | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'object' || Array.isArray(v)) throw invalid('attachment must be an object', { field: 'attachment' });
  const o = v as Record<string, unknown>;
  if (typeof o.data !== 'string') throw invalid('attachment.data must be base64', { field: 'attachment' });
  const raw = o.data.replace(/^data:[^,]*,/, '');
  if (!/^[A-Za-z0-9+/=\s]*$/.test(raw)) throw invalid('attachment.data must be base64', { field: 'attachment' });
  const buf = Buffer.from(raw, 'base64');
  if (!buf.length) throw invalid('الإيصال فاضي', { field: 'attachment' });
  if (buf.length > MAX_ATTACHMENT) throw invalid('الإيصال أكبر من 5 ميجا', { field: 'attachment', reason: 'wallet_attachment_too_large' });
  const mime = sniffMime(buf);
  if (!mime && isHeic(buf)) throw unsupportedFile(buf, 'attachment');
  if (!mime) throw invalid('الإيصال لازم يكون صورة أو PDF', { field: 'attachment', reason: 'wallet_attachment_type' });
  const name = (typeof o.name === 'string' ? o.name : '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 200) || 'receipt';
  return { buf, mime, name };
}

/** the receipt goes to R2 FIRST (outside the transaction; 503 when storage is unavailable — never into Postgres) */
async function uploadAttachment(db: Q, f: { buf: Buffer; mime: string; name: string } | null, by: string): Promise<string | null> {
  return f ? storeFile(db, { category: 'wallet_attachment', bytes: f.buf, mime: f.mime, name: f.name, createdBy: by }) : null;
}

/** the receipt's row: metadata and the R2 reference only (content stays NULL) */
async function saveAttachment(q: Q, f: { buf: Buffer; mime: string; name: string }, fileId: string, by: string,
  to: { transactionId?: string; repaymentId?: string; sharedExpenseId?: string }) {
  const r = await one(q, `INSERT INTO wallet_attachments (transaction_id, repayment_id, shared_expense_id, uploaded_by, file_name, mime, size_bytes, content_file_id)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`, [to.transactionId ?? null, to.repaymentId ?? null, to.sharedExpenseId ?? null, by,
    f.name, f.mime, f.buf.length, fileId]);
  return String(r!.id);
}

async function event(q: Q, e: { tx?: string | null; shared?: string | null; repayment?: string | null; actor: string | null; type: string;
  details?: Record<string, unknown>; at: Date }): Promise<number> {
  const r = await one(q, `INSERT INTO wallet_transaction_events (transaction_id, shared_expense_id, repayment_id, actor_id, event_type, details, created_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`, [e.tx ?? null, e.shared ?? null, e.repayment ?? null, e.actor, e.type,
    JSON.stringify(e.details ?? {}), e.at]);
  return Number(r!.id);
}

/** an employee who can take part: active, not settled, not a marketing company (employees only) */
async function eligible(q: Q, id: string): Promise<{ id: string; name: string } | null> {
  const r = await one(q, `SELECT e.id, e.full_name FROM employees e WHERE e.id = $1 AND e.status = 'active' AND ${notSettled('e')}`, [id]);
  return r ? { id: r.id, name: r.full_name } : null;
}

// ------------------------------------------------------------------ reading debts
const TX_SELECT = `
  SELECT t.*, cr.full_name AS creditor_name, cr.code AS creditor_code, dbt.full_name AS debtor_name, dbt.code AS debtor_code,
         cb.full_name AS creator_name, ab.full_name AS accepted_by_name,
         COALESCE(rp.confirmed, 0) AS repaid, COALESCE(rp.pending, 0) AS pending_repaid, COALESCE(rp.pending_n, 0)::int AS pending_n,
         se.description AS shared_description, se.total_amount AS shared_total, se.payer_id AS shared_payer_id, se.status AS shared_status
    FROM wallet_transactions t
    JOIN employees cr ON cr.id = t.creditor_id
    JOIN employees dbt ON dbt.id = t.debtor_id
    JOIN employees cb ON cb.id = t.creator_id
    LEFT JOIN employees ab ON ab.id = t.accepted_by
    LEFT JOIN wallet_shared_expenses se ON se.id = t.shared_expense_id
    LEFT JOIN LATERAL (SELECT sum(r.amount) FILTER (WHERE r.status = 'confirmed') AS confirmed,
                              sum(r.amount) FILTER (WHERE r.status = 'pending') AS pending,
                              count(*) FILTER (WHERE r.status = 'pending') AS pending_n
                         FROM wallet_repayments r WHERE r.transaction_id = t.id) rp ON true`;

/** the side of [me] that still has to confirm a pending debt (null: none) */
function awaitingSide(t: any, me: string): 'creditor' | 'debtor' | null {
  if (t.status !== 'pending') return null;
  if (t.creditor_id === me && !t.creditor_confirmed_at) return 'creditor';
  if (t.debtor_id === me && !t.debtor_confirmed_at) return 'debtor';
  return null;
}

function shapeTx(t: any, me: string, todayDate: string) {
  const amount = toP(t.amount), repaid = toP(t.repaid), pending = toP(t.pending_repaid);
  const remaining = Math.max(0, amount - repaid);
  const iAmCreditor = t.creditor_id === me;
  const due = dstr(t.due_date);
  const overdue = t.status === 'active' && remaining > 0 && !!due && due < todayDate;
  const awaiting = awaitingSide(t, me);
  const display = t.status === 'pending' ? (awaiting ? 'awaiting_me' : 'awaiting_other')
    : t.status === 'active' ? (overdue ? 'overdue' : repaid > 0 ? 'partially_repaid' : 'active') : t.status;
  const person = (id: string, name: string, code: string) => ({ id, name, code });
  return {
    id: t.id, kind: t.kind, kindAr: KIND_AR[t.kind], category: t.category, categoryAr: CATEGORY_AR[t.category],
    direction: iAmCreditor ? 'owed_to_me' : 'i_owe',
    creditor: person(t.creditor_id, t.creditor_name, t.creditor_code),
    debtor: person(t.debtor_id, t.debtor_name, t.debtor_code),
    counterparty: iAmCreditor ? person(t.debtor_id, t.debtor_name, t.debtor_code) : person(t.creditor_id, t.creditor_name, t.creditor_code),
    creator: { id: t.creator_id, name: t.creator_name },
    originalAmount: egp(toP(t.original_amount)), amount: egp(amount), repaid: egp(repaid), pendingRepayments: egp(pending),
    pendingRepaymentCount: Number(t.pending_n ?? 0), remaining: egp(remaining), currency: t.currency,
    description: t.description, expenseDate: dstr(t.expense_date), dueDate: due,
    status: t.status, displayStatus: display, overdue, awaitingMe: !!awaiting,
    creditorConfirmedAt: t.creditor_confirmed_at, debtorConfirmedAt: t.debtor_confirmed_at,
    acceptedAt: t.accepted_at, acceptedBy: t.accepted_by ? { id: t.accepted_by, name: t.accepted_by_name } : null,
    rejectedAt: t.rejected_at, rejectionReason: t.rejection_reason ?? null,
    settledAt: t.settled_at, settlementNote: t.settlement_note ?? null,
    cancelledAt: t.cancelled_at, cancelReason: t.cancel_reason ?? null,
    remindCreditor: t.remind_creditor,
    sharedExpense: t.shared_expense_id ? { id: t.shared_expense_id, description: t.shared_description ?? '',
      total: egp(toP(t.shared_total)), payerId: t.shared_payer_id, status: t.shared_status } : null,
    createdAt: t.created_at, updatedAt: t.updated_at,
  };
}

/** a debt [a] is a party to (creditor or debtor) — else 404. [lock]: FOR UPDATE of the debt row (inside a transaction). */
async function partyTx(q: Q, id: string, a: Actor, lock = false): Promise<any> {
  if (!isUuid(id)) throw notFound();
  if (lock) {
    const l = await one(q, `SELECT id FROM wallet_transactions WHERE id = $1 AND $2 IN (creditor_id, debtor_id) FOR UPDATE`, [id, a.id]);
    if (!l) throw notFound();
  }
  const t = await one(q, `${TX_SELECT} WHERE t.id = $1 AND $2 IN (t.creditor_id, t.debtor_id)`, [id, a.id]);
  if (!t) throw notFound();
  return t;
}

/**
 * Locks a debt for a change. A debt of a shared bill locks its bill first, then the debt — the same order the bill's own
 * routes use (bill, then its debts), so two people acting on one bill at once never deadlock.
 */
async function lockTx(q: Q, id: string, a: Actor): Promise<{ t: any; s: any | null }> {
  const peek = await partyTx(q, id, a);
  const s = peek.shared_expense_id ? await sharedFor(q, peek.shared_expense_id, a, true) : null;
  return { t: await partyTx(q, id, a, true), s };
}

/** what [me] may do on a debt now (the app shows exactly these buttons; the routes check the same rules) */
function actionsFor(t: any, me: string) {
  const isCreditor = t.creditor_id === me, isDebtor = t.debtor_id === me;
  const amount = toP(t.amount), repaid = toP(t.repaid), pending = toP(t.pending_repaid);
  const open = amount - repaid - pending;
  const shared = t.kind === 'shared_expense';
  const awaiting = awaitingSide(t, me);
  return {
    canAccept: !!awaiting,
    canReject: !!awaiting,
    canCancel: (t.status === 'pending' && !shared && t.creator_id === me) || (t.status === 'active' && isCreditor && repaid === 0),
    canWaive: t.status === 'active' && isCreditor && amount - repaid > 0,
    canRepay: t.status === 'active' && isDebtor && open > 0,
    canRecordReceipt: t.status === 'active' && isCreditor && open > 0,
    canEditDueDate: (t.status === 'active' && isCreditor) || (t.status === 'pending' && !shared && t.creator_id === me),
    canReduceAmount: t.status === 'active' && isCreditor,
    canComment: isCreditor || isDebtor,
    canAttach: isCreditor || isDebtor,
    maxRepayment: egp(Math.max(0, open)),
  };
}

const ACTIVATE = `UPDATE wallet_transactions SET status = 'active', accepted_at = $3, accepted_by = $2
                   WHERE id = $1 AND status = 'pending' AND creditor_confirmed_at IS NOT NULL AND debtor_confirmed_at IS NOT NULL RETURNING id`;

/** settles the debt when its confirmed repayments reached its amount (inside the caller's transaction) */
async function settleIfPaid(q: Q, txId: string, actor: string, at: Date): Promise<boolean> {
  const r = await one(q, `UPDATE wallet_transactions t SET status = 'settled', settled_at = $3, settled_by = $2
     WHERE t.id = $1 AND t.status = 'active'
       AND (SELECT COALESCE(sum(amount), 0) FROM wallet_repayments r WHERE r.transaction_id = t.id AND r.status = 'confirmed') >= t.amount
     RETURNING t.id, t.creditor_id, t.debtor_id, t.amount`, [txId, actor, at]);
  if (!r) return false;
  await event(q, { tx: txId, actor, type: 'settled', details: { amount: Number(r.amount) }, at });
  for (const to of [r.creditor_id, r.debtor_id]) {
    await notify(q, { to, type: 'wallet_settled', title: 'مديونية اتسددت بالكامل ✅', body: `المديونية (${label(toP(r.amount))}) اتقفلت.`,
      entity: 'wallet_transaction', entityId: txId, dedupeKey: `wallet:tx:${txId}:settled` });
  }
  return true;
}

/** cancels the pending repayments of a debt that is being closed (cancel / waive) */
async function cancelPendingRepayments(q: Q, txId: string, why: string, at: Date, actor: string) {
  const r = await q.query(`UPDATE wallet_repayments SET status = 'cancelled', cancelled_at = $2, cancel_reason = $3
                            WHERE transaction_id = $1 AND status = 'pending' RETURNING id`, [txId, at, why]);
  for (const x of r.rows) await event(q, { tx: txId, repayment: x.id, actor, type: 'repayment_cancelled', details: { reason: why }, at });
}

// ------------------------------------------------------------------ shared bills
async function sharedFor(q: Q, id: string, a: Actor, lock = false): Promise<any> {
  if (!isUuid(id)) throw notFound();
  const s = await one(q, `SELECT s.*, c.full_name AS creator_name, p.full_name AS payer_name FROM wallet_shared_expenses s
      JOIN employees c ON c.id = s.creator_id JOIN employees p ON p.id = s.payer_id
     WHERE s.id = $1 AND ($2 IN (s.creator_id, s.payer_id)
       OR EXISTS (SELECT 1 FROM wallet_shared_expense_participants x WHERE x.shared_expense_id = s.id AND x.employee_id = $2))
     ${lock ? 'FOR UPDATE OF s' : ''}`, [id, a.id]);
  if (!s) throw notFound();
  return s;
}

async function sharedDetail(q: Q, s: any, me: string, now: Date) {
  const parts = await q.query(`SELECT x.*, e.full_name, e.code, t.status AS tx_status, t.amount AS tx_amount,
       COALESCE((SELECT sum(r.amount) FROM wallet_repayments r WHERE r.transaction_id = t.id AND r.status = 'confirmed'), 0) AS tx_repaid
      FROM wallet_shared_expense_participants x JOIN employees e ON e.id = x.employee_id
      LEFT JOIN wallet_transactions t ON t.id = x.transaction_id
     WHERE x.shared_expense_id = $1 ORDER BY (x.employee_id = $2) DESC, e.full_name`, [s.id, s.payer_id]);
  const participants = parts.rows.map((x: any) => {
    const isPayer = x.employee_id === s.payer_id;
    // the participant's state: his own confirmation, then the obligation it created
    const status = x.confirmation_status === 'rejected' ? 'rejected'
      : x.confirmation_status === 'cancelled' || x.tx_status === 'cancelled' ? 'cancelled'
      : x.tx_status === 'settled' ? 'settled'
      : x.confirmation_status === 'confirmed' ? 'confirmed' : 'pending';
    // amounts of a participant's debt are shown only to him and to the payer (his creditor)
    const mayAmounts = me === s.payer_id || me === x.employee_id;
    return { employee: { id: x.employee_id, name: x.full_name, code: x.code }, isPayer, allocated: egp(toP(x.allocated_amount)),
      status, confirmedAt: x.confirmed_at, rejectedAt: x.rejected_at, rejectionReason: x.rejection_reason ?? null,
      transactionId: mayAmounts ? x.transaction_id : null,
      remaining: mayAmounts && x.transaction_id ? egp(Math.max(0, toP(x.tx_amount) - toP(x.tx_repaid))) : null,
      isMe: x.employee_id === me };
  });
  const mine = participants.find((p: any) => p.isMe);
  const events = await q.query(`SELECT v.id, v.event_type, v.details, v.created_at, v.actor_id, e.full_name AS actor_name
      FROM wallet_transaction_events v LEFT JOIN employees e ON e.id = v.actor_id
     WHERE v.shared_expense_id = $1 AND v.transaction_id IS NULL ORDER BY v.id`, [s.id]);
  const att = await q.query(`SELECT id, file_name, mime, size_bytes, created_at FROM wallet_attachments WHERE shared_expense_id = $1 ORDER BY created_at`, [s.id]);
  const confirmedCount = participants.filter((p: any) => !p.isPayer && ['confirmed', 'settled'].includes(p.status)).length;
  return {
    id: s.id, creator: { id: s.creator_id, name: s.creator_name }, payer: { id: s.payer_id, name: s.payer_name },
    totalAmount: egp(toP(s.total_amount)), currency: s.currency, category: s.category, categoryAr: CATEGORY_AR[s.category],
    description: s.description, splitMode: s.split_mode, expenseDate: dstr(s.expense_date), status: s.status,
    payerConfirmedAt: s.payer_confirmed_at, rejectionReason: s.rejection_reason ?? null, cancelReason: s.cancel_reason ?? null,
    createdAt: s.created_at, participants,
    progress: { confirmed: confirmedCount, total: participants.filter((p: any) => !p.isPayer).length },
    attachments: att.rows.map((x: any) => ({ id: x.id, fileName: x.file_name, mime: x.mime, size: x.size_bytes, createdAt: x.created_at })),
    history: events.rows.map(shapeEvent),
    actions: {
      canConfirm: s.status === 'open' && mine?.status === 'pending',
      canReject: s.status === 'open' && mine?.status === 'pending',
      canCancel: s.status === 'open' && s.creator_id === me,
    },
    today: today(now),
  };
}

const shapeEvent = (v: any) => ({ id: Number(v.id), type: v.event_type, details: v.details ?? {}, at: v.created_at,
  actor: v.actor_id ? { id: v.actor_id, name: v.actor_name } : null, repaymentId: v.repayment_id ?? null });

/** the payer of a shared bill confirms he paid it: every obligation of the bill gets the creditor's confirmation */
async function payerConfirms(q: Q, s: any, a: Actor, at: Date) {
  await q.query(`UPDATE wallet_shared_expenses SET payer_confirmed_at = $2 WHERE id = $1`, [s.id, at]);
  await q.query(`UPDATE wallet_shared_expense_participants SET confirmation_status = 'confirmed', confirmed_at = $3
                  WHERE shared_expense_id = $1 AND employee_id = $2 AND confirmation_status = 'pending'`, [s.id, a.id, at]);
  const txs = await q.query(`UPDATE wallet_transactions SET creditor_confirmed_at = $2
                              WHERE shared_expense_id = $1 AND status = 'pending' AND creditor_confirmed_at IS NULL RETURNING id`, [s.id, at]);
  for (const t of txs.rows) await q.query(ACTIVATE, [t.id, a.id, at]);
  await event(q, { shared: s.id, actor: a.id, type: 'payer_confirmed', at });
  if (s.creator_id !== a.id) {
    await notify(q, { to: s.creator_id, type: 'wallet_shared_confirmed', title: `${a.fullName} أكّد إنه دفع الفاتورة`,
      body: s.description || label(toP(s.total_amount)), entity: 'wallet_shared_expense', entityId: s.id, dedupeKey: `wallet:shared:${s.id}:payer_confirmed` });
  }
}

/** a participant confirms his own share of a shared bill */
async function participantConfirms(q: Q, s: any, a: Actor, at: Date) {
  const x = await one(q, `UPDATE wallet_shared_expense_participants SET confirmation_status = 'confirmed', confirmed_at = $3
                           WHERE shared_expense_id = $1 AND employee_id = $2 AND confirmation_status = 'pending' RETURNING transaction_id, allocated_amount`,
  [s.id, a.id, at]);
  if (!x) throw conflict('نصيبك في الفاتورة دي اتأكد أو اترفض قبل كده');
  if (x.transaction_id) {
    await q.query(`UPDATE wallet_transactions SET debtor_confirmed_at = $2 WHERE id = $1 AND status = 'pending'`, [x.transaction_id, at]);
    await q.query(ACTIVATE, [x.transaction_id, a.id, at]);
    await event(q, { tx: x.transaction_id, shared: s.id, actor: a.id, type: 'participant_confirmed', details: { amount: Number(x.allocated_amount) }, at });
  }
  for (const to of new Set([s.creator_id, s.payer_id])) {
    if (to === a.id) continue;
    await notify(q, { to, type: 'wallet_shared_confirmed', title: `${a.fullName} أكّد نصيبه في المصاريف المشتركة`,
      body: `${label(toP(x.allocated_amount))}${s.description ? ' — ' + s.description : ''}`, entity: 'wallet_shared_expense', entityId: s.id,
      dedupeKey: `wallet:shared:${s.id}:confirmed:${a.id}` });
  }
}

async function sharedRejects(q: Q, s: any, a: Actor, why: string, at: Date) {
  if (a.id === s.payer_id) {
    // the payer says he did not pay: the whole bill is rejected, every obligation with it
    await q.query(`UPDATE wallet_shared_expenses SET status = 'rejected', rejected_at = $2, rejected_by = $3, rejection_reason = $4 WHERE id = $1`,
      [s.id, at, a.id, why]);
    await q.query(`UPDATE wallet_shared_expense_participants SET confirmation_status = CASE WHEN employee_id = $2 THEN 'rejected' ELSE 'cancelled' END,
                     rejected_at = CASE WHEN employee_id = $2 THEN $3::timestamptz END, rejection_reason = CASE WHEN employee_id = $2 THEN $4 END
                    WHERE shared_expense_id = $1 AND confirmation_status IN ('pending', 'confirmed')`, [s.id, a.id, at, why]);
    const txs = await q.query(`UPDATE wallet_transactions SET status = 'rejected', rejected_at = $2, rejected_by = $3, rejection_reason = $4
                                WHERE shared_expense_id = $1 AND status = 'pending' RETURNING id, debtor_id`, [s.id, at, a.id, why]);
    await event(q, { shared: s.id, actor: a.id, type: 'rejected', details: { reason: why, by: 'payer' }, at });
    const tell = new Set<string>([s.creator_id, ...txs.rows.map((t: any) => t.debtor_id)]);
    for (const to of tell) {
      if (to === a.id) continue;
      await notify(q, { to, type: 'wallet_shared_rejected', title: `${a.fullName} رفض الفاتورة المشتركة`, body: why,
        entity: 'wallet_shared_expense', entityId: s.id, dedupeKey: `wallet:shared:${s.id}:rejected` });
    }
    return;
  }
  const x = await one(q, `UPDATE wallet_shared_expense_participants SET confirmation_status = 'rejected', rejected_at = $3, rejection_reason = $4
                           WHERE shared_expense_id = $1 AND employee_id = $2 AND confirmation_status = 'pending' RETURNING transaction_id`,
  [s.id, a.id, at, why]);
  if (!x) throw conflict('نصيبك في الفاتورة دي اتأكد أو اترفض قبل كده');
  if (x.transaction_id) {
    await q.query(`UPDATE wallet_transactions SET status = 'rejected', rejected_at = $2, rejected_by = $3, rejection_reason = $4
                    WHERE id = $1 AND status = 'pending'`, [x.transaction_id, at, a.id, why]);
    await event(q, { tx: x.transaction_id, shared: s.id, actor: a.id, type: 'participant_rejected', details: { reason: why }, at });
  }
  for (const to of new Set([s.creator_id, s.payer_id])) {
    if (to === a.id) continue;
    await notify(q, { to, type: 'wallet_shared_rejected', title: `${a.fullName} رفض نصيبه في المصاريف المشتركة`, body: why,
      entity: 'wallet_shared_expense', entityId: s.id, dedupeKey: `wallet:shared:${s.id}:rejected:${a.id}` });
  }
}

// ------------------------------------------------------------------ reminders (called by the minute sweep)
/**
 * Due-date reminders, each sent once (the notification dedupe key carries the debt and its due date — changing the due
 * date makes a new reminder): the day before / the day of the due date → the debtor; the first day after it → the
 * debtor, and the creditor unless he turned that off for this debt. Settled / cancelled debts are never reminded.
 */
export async function walletSweep(q: Q, now: Date): Promise<void> {
  if (!(await walletInstalled(q))) return;
  const d = today(now);
  const rows = await q.query(`
    SELECT t.id, t.creditor_id, t.debtor_id, t.due_date, t.remind_creditor, t.amount, cr.full_name AS creditor_name, dbt.full_name AS debtor_name,
           t.amount - COALESCE((SELECT sum(r.amount) FROM wallet_repayments r WHERE r.transaction_id = t.id AND r.status = 'confirmed'), 0) AS remaining
      FROM wallet_transactions t JOIN employees cr ON cr.id = t.creditor_id JOIN employees dbt ON dbt.id = t.debtor_id
     WHERE t.status = 'active' AND t.due_date IS NOT NULL AND t.due_date <= $1::date + 1
       AND NOT EXISTS (SELECT 1 FROM notifications n WHERE n.recipient_id = t.debtor_id
                        AND n.dedupe_key = 'wallet:tx:' || t.id || ':overdue:' || t.due_date::text)
     ORDER BY t.due_date LIMIT 500`, [d]);
  for (const t of rows.rows) {
    const due = dstr(t.due_date)!;
    const rest = toP(t.remaining);
    if (rest <= 0) continue;
    if (due >= d) {
      await notify(q, { to: t.debtor_id, type: 'wallet_due_soon', title: due === d ? 'ميعاد سداد النهارده ⏰' : 'ميعاد سداد بكرة ⏰',
        body: `عليك ${label(rest)} لـ ${t.creditor_name}`, entity: 'wallet_transaction', entityId: t.id,
        dedupeKey: `wallet:tx:${t.id}:due_soon:${due}` });
    } else {
      await notify(q, { to: t.debtor_id, type: 'wallet_overdue', title: 'مديونية متأخرة', body: `عليك ${label(rest)} لـ ${t.creditor_name} — الميعاد كان ${due}`,
        entity: 'wallet_transaction', entityId: t.id, dedupeKey: `wallet:tx:${t.id}:overdue:${due}` });
      if (t.remind_creditor) {
        await notify(q, { to: t.creditor_id, type: 'wallet_overdue_creditor', title: 'مديونية ليك متأخرة',
          body: `${t.debtor_name} لسه عليه ${label(rest)} — الميعاد كان ${due}`, entity: 'wallet_transaction', entityId: t.id,
          dedupeKey: `wallet:tx:${t.id}:overdue:${due}` });
      }
    }
  }
}

// ------------------------------------------------------------------ the routes
export const walletModule: Module = (r, { db, clock }) => {
  /**
   * The coworker picker: people one can send a request to / split a bill with — active, not settled, not me. Id and
   * name only (like GET /brokerage/people): no code, phone, title, salary or anything of their wallets.
   */
  r.get('/wallet/people', async (req) => {
    const a = await walletActor(db, req);
    const vals: unknown[] = [a.id];
    let where = '';
    const s = (req.query.get('q') ?? '').trim().slice(0, 60);
    if (s) { vals.push(`%${s}%`); where = `AND (e.full_name ILIKE $2 OR e.code ILIKE $2)`; }
    const rows = await db.query(`SELECT e.id, e.full_name FROM employees e
      WHERE e.status = 'active' AND ${notSettled('e')} AND e.id <> $1 ${where} ORDER BY e.full_name LIMIT 300`, vals);
    return ok({ people: rows.rows.map((x: any) => ({ id: x.id, name: x.full_name })) });
  });

  /** «محفظتي»: the dashboard */
  r.get('/wallet/summary', async (req) => {
    const a = await walletActor(db, req);
    const d = today(clock());
    const all = await db.query(`${TX_SELECT} WHERE $1 IN (t.creditor_id, t.debtor_id) AND t.status IN ('pending', 'active')
      ORDER BY t.created_at DESC LIMIT 1000`, [a.id]);
    const txs = all.rows.map((t: any) => shapeTx(t, a.id, d));
    let owedP = 0, oweP = 0;
    for (const t of txs) {
      if (t.status !== 'active') continue;
      if (t.direction === 'owed_to_me') owedP += Math.round(t.remaining * 100); else oweP += Math.round(t.remaining * 100);
    }
    const toConfirm = await db.query(`SELECT r.id, r.transaction_id, r.amount, r.description, r.paid_on, r.initiated_at, e.full_name AS debtor_name
        FROM wallet_repayments r JOIN employees e ON e.id = r.debtor_id
       WHERE r.creditor_id = $1 AND r.status = 'pending' ORDER BY r.initiated_at LIMIT 50`, [a.id]);
    const recent = await db.query(`${TX_SELECT} WHERE $1 IN (t.creditor_id, t.debtor_id) ORDER BY t.updated_at DESC LIMIT 10`, [a.id]);
    const awaitingMe = txs.filter((t) => t.awaitingMe);
    const overdue = txs.filter((t) => t.overdue);
    return ok({
      currency: 'EGP',
      owedToMe: egp(owedP), iOwe: egp(oweP), net: egp(owedP - oweP),
      counts: {
        active: txs.filter((t) => t.status === 'active').length,
        owedToMe: txs.filter((t) => t.status === 'active' && t.direction === 'owed_to_me' && t.remaining > 0).length,
        iOwe: txs.filter((t) => t.status === 'active' && t.direction === 'i_owe' && t.remaining > 0).length,
        awaitingMe: awaitingMe.length,
        awaitingOthers: txs.filter((t) => t.displayStatus === 'awaiting_other').length,
        repaymentsToConfirm: toConfirm.rows.length,
        overdue: overdue.length,
        overdueIOwe: overdue.filter((t) => t.direction === 'i_owe').length,
      },
      awaitingMe: awaitingMe.slice(0, 20),
      repaymentsToConfirm: toConfirm.rows.map((x: any) => ({ id: x.id, transactionId: x.transaction_id, amount: egp(toP(x.amount)),
        description: x.description, paidOn: dstr(x.paid_on), initiatedAt: x.initiated_at, debtorName: x.debtor_name })),
      overdue: overdue.slice(0, 20),
      recent: recent.rows.map((t: any) => shapeTx(t, a.id, d)),
      today: d,
    });
  });

  /** «الناس اللي ليّا عندهم» / «الناس اللي عليّا ليهم»: active balances per person */
  r.get('/wallet/balances', async (req) => {
    const a = await walletActor(db, req);
    const rows = await db.query(`
      SELECT CASE WHEN t.creditor_id = $1 THEN t.debtor_id ELSE t.creditor_id END AS person_id,
             sum(CASE WHEN t.creditor_id = $1 THEN t.amount - COALESCE(rp.c, 0) ELSE 0 END) AS owed_to_me,
             sum(CASE WHEN t.debtor_id = $1 THEN t.amount - COALESCE(rp.c, 0) ELSE 0 END) AS i_owe,
             count(*)::int AS debts, min(t.due_date) AS next_due
        FROM wallet_transactions t
        LEFT JOIN LATERAL (SELECT sum(r.amount) AS c FROM wallet_repayments r WHERE r.transaction_id = t.id AND r.status = 'confirmed') rp ON true
       WHERE $1 IN (t.creditor_id, t.debtor_id) AND t.status = 'active'
       GROUP BY 1`, [a.id]);
    const names = await db.query(`SELECT id, full_name, code FROM employees WHERE id = ANY($1::uuid[])`, [rows.rows.map((x: any) => x.person_id)]);
    const nm = new Map(names.rows.map((x: any) => [x.id, x]));
    const people = rows.rows.map((x: any) => {
      const owed = toP(x.owed_to_me), owe = toP(x.i_owe);
      return { person: { id: x.person_id, name: (nm.get(x.person_id) as any)?.full_name ?? '', code: (nm.get(x.person_id) as any)?.code ?? '' },
        owedToMe: egp(owed), iOwe: egp(owe), net: egp(owed - owe), debts: x.debts, nextDue: dstr(x.next_due) };
    }).filter((p: any) => p.owedToMe > 0 || p.iOwe > 0).sort((x: any, y: any) => Math.abs(y.net) - Math.abs(x.net));
    return ok({ people });
  });

  /** «سجل المعاملات»: my debts, with filters */
  r.get('/wallet/transactions', async (req) => {
    const a = await walletActor(db, req);
    const d = today(clock());
    const vals: unknown[] = [a.id];
    const where = [`$1 IN (t.creditor_id, t.debtor_id)`];
    const add = (sql: string, v?: unknown) => { if (v !== undefined) vals.push(v); where.push(sql.replace('?', `$${vals.length}`)); };
    const filter = req.query.get('filter') ?? 'all';
    switch (filter) {
      case 'all': break;
      case 'owed_to_me': add(`t.creditor_id = $1 AND t.status = 'active'`); break;
      case 'i_owe': add(`t.debtor_id = $1 AND t.status = 'active'`); break;
      case 'pending': add(`t.status = 'pending'`); break;
      case 'awaiting_me': add(`t.status = 'pending' AND ((t.creditor_id = $1 AND t.creditor_confirmed_at IS NULL) OR (t.debtor_id = $1 AND t.debtor_confirmed_at IS NULL))`); break;
      case 'active': add(`t.status = 'active'`); break;
      case 'overdue': add(`t.status = 'active' AND t.due_date < ?::date`, d); break;
      case 'settled': case 'rejected': case 'cancelled': add(`t.status = ?`, filter); break;
      case 'shared': add(`t.kind = 'shared_expense'`); break;
      default: throw invalid('Unknown filter', { field: 'filter' });
    }
    const cat = req.query.get('category');
    if (cat) { if (!(CATEGORIES as readonly string[]).includes(cat)) throw invalid('Unknown category', { field: 'category' }); add(`t.category = ?`, cat); }
    const person = req.query.get('personId');
    if (person) { if (!isUuid(person)) throw invalid('personId must be an id', { field: 'personId' }); add(`? IN (t.creditor_id, t.debtor_id)`, person); }
    for (const [k, op] of [['from', '>='], ['to', '<=']] as const) {
      const v = req.query.get(k);
      if (v) { date({ [k]: v }, k); add(`t.expense_date ${op} ?::date`, v); }
    }
    const s = (req.query.get('q') ?? '').trim().slice(0, 100);
    if (s) {
      add(`(t.description ILIKE ? OR (CASE WHEN t.creditor_id = $1 THEN dbt.full_name ELSE cr.full_name END) ILIKE $${vals.length + 1}
            OR (CASE WHEN t.creditor_id = $1 THEN dbt.code ELSE cr.code END) ILIKE $${vals.length + 1})`, `%${s}%`);
    }
    const lim = Math.min(200, Math.max(1, Number(req.query.get('limit') ?? 50) || 50));
    const off = Math.max(0, Math.min(100_000, Number(req.query.get('offset') ?? 0) || 0));
    const rows = await db.query(`${TX_SELECT} WHERE ${where.join(' AND ')} ORDER BY t.created_at DESC, t.id LIMIT ${lim + 1} OFFSET ${off}`, vals);
    const more = rows.rows.length > lim;
    return ok({ transactions: rows.rows.slice(0, lim).map((t: any) => shapeTx(t, a.id, d)), nextOffset: more ? off + lim : null });
  });

  /** «تفاصيل المديونية» */
  r.get('/wallet/transactions/:id', async (req) => {
    const a = await walletActor(db, req);
    const t = await partyTx(db, req.params.id, a);
    const rps = await db.query(`SELECT r.*, e.full_name AS recorded_by_name FROM wallet_repayments r JOIN employees e ON e.id = r.recorded_by
      WHERE r.transaction_id = $1
      ORDER BY r.initiated_at, (SELECT min(v.id) FROM wallet_transaction_events v WHERE v.repayment_id = r.id), r.id`, [t.id]);
    const ev = await db.query(`SELECT v.*, e.full_name AS actor_name FROM wallet_transaction_events v LEFT JOIN employees e ON e.id = v.actor_id
      WHERE v.transaction_id = $1 ORDER BY v.id`, [t.id]);
    const att = await db.query(`SELECT a.id, a.repayment_id, a.transaction_id, a.file_name, a.mime, a.size_bytes, a.created_at, e.full_name AS by_name
        FROM wallet_attachments a JOIN employees e ON e.id = a.uploaded_by
       WHERE a.transaction_id = $1 OR a.repayment_id IN (SELECT id FROM wallet_repayments WHERE transaction_id = $1)
          OR (a.shared_expense_id IS NOT NULL AND a.shared_expense_id = $2) ORDER BY a.created_at`, [t.id, t.shared_expense_id]);
    const attachments = att.rows.map((x: any) => ({ id: x.id, repaymentId: x.repayment_id, fileName: x.file_name, mime: x.mime,
      size: x.size_bytes, createdAt: x.created_at, uploadedBy: x.by_name }));
    const d = today(clock());
    return ok({
      transaction: shapeTx(t, a.id, d),
      repayments: rps.rows.map((x: any) => ({ id: x.id, amount: egp(toP(x.amount)), description: x.description, paidOn: dstr(x.paid_on),
        status: x.status, recordedBy: { id: x.recorded_by, name: x.recorded_by_name }, byCreditor: x.recorded_by === x.creditor_id,
        initiatedAt: x.initiated_at, confirmedAt: x.confirmed_at, rejectedAt: x.rejected_at, rejectionReason: x.rejection_reason ?? null,
        cancelledAt: x.cancelled_at, cancelReason: x.cancel_reason ?? null,
        canConfirm: x.status === 'pending' && t.creditor_id === a.id && t.status === 'active',
        canReject: x.status === 'pending' && t.creditor_id === a.id,
        canCancel: x.status === 'pending' && x.recorded_by === a.id && t.debtor_id === a.id,
        attachments: attachments.filter((z: any) => z.repaymentId === x.id) })),
      history: ev.rows.map(shapeEvent),
      attachments: attachments.filter((z: any) => !z.repaymentId),
      actions: actionsFor(t, a.id),
      today: d,
    });
  });

  /** «طلب سلفة» (loan_request: I borrow from him) / «تسجيل مديونية» (debt_record: he paid for me, or I paid for him) */
  r.post('/wallet/transactions', async (req) => {
    const a = await walletActor(db, req);
    const b = obj(req.body);
    const kind = oneOf(b, 'kind', ['loan_request', 'debt_record'] as const)!;
    const otherId = uuid(b, 'counterpartyId')!;
    if (otherId === a.id) throw invalid('مينفعش تعمل مديونية مع نفسك', { field: 'counterpartyId', reason: 'wallet_self' });
    const myRole = kind === 'loan_request' ? 'debtor' : (oneOf(b, 'myRole', ['creditor', 'debtor'] as const, true) ?? 'creditor');
    const amountP = piastres(b.amount, 'amount');
    const category = oneOf(b, 'category', CATEGORIES, true) ?? (kind === 'loan_request' ? 'personal_loan' : 'other');
    const description = str(b, 'description', { optional: true, max: 1000 }) ?? '';
    const now = clock(); const d = today(now);
    const expenseDate = kind === 'loan_request' ? d : (date(b, 'expenseDate', true) ?? d);
    if (expenseDate > d) throw invalid('التاريخ مينفعش يكون في المستقبل', { field: 'expenseDate' });
    if (expenseDate < addDays(d, -366)) throw invalid('التاريخ قديم أوي (أكتر من سنة)', { field: 'expenseDate' });
    const dueDate = date(b, 'dueDate', true) ?? null;
    if (dueDate && (dueDate < d || dueDate > addDays(d, 3 * 366))) throw invalid('ميعاد السداد لازم يكون من النهارده لحد 3 سنين', { field: 'dueDate' });
    const clientRef = uuid(b, 'clientRef', true) ?? null;
    const remindCreditor = bool(b, 'remindCreditor') ?? true;
    const file = readAttachment(b.attachment);

    const existing = async () => clientRef
      ? await one(db, `SELECT id FROM wallet_transactions WHERE creator_id = $1 AND client_ref = $2`, [a.id, clientRef]) : undefined;
    const prior = await existing();
    if (prior) return ok({ transaction: shapeTx(await partyTx(db, prior.id, a), a.id, d), duplicate: true });
    const fileId = await uploadAttachment(db, file, a.id);

    let id: string;
    try {
      id = await db.tx(async (q) => {
        const other = await eligible(q, otherId);
        if (!other) throw invalid('الشخص ده مش متاح في المحفظة', { field: 'counterpartyId', reason: 'wallet_person_unavailable' });
        const creditor = myRole === 'creditor' ? a.id : other.id, debtor = myRole === 'debtor' ? a.id : other.id;
        const t = await one(q, `INSERT INTO wallet_transactions (kind, category, creator_id, creditor_id, debtor_id, original_amount, amount,
            description, expense_date, due_date, creditor_confirmed_at, debtor_confirmed_at, remind_creditor, client_ref, created_at, updated_at)
          VALUES ($1,$2,$3,$4,$5,$6,$6,$7,$8,$9,$10,$11,$12,$13,$14,$14) RETURNING id`, [kind, category, a.id, creditor, debtor, sqlMoney(amountP),
          description, expenseDate, dueDate, myRole === 'creditor' ? now : null, myRole === 'debtor' ? now : null, remindCreditor, clientRef, now]);
        const txId = String(t!.id);
        await event(q, { tx: txId, actor: a.id, type: 'created', details: { kind, amount: egp(amountP), myRole, category, dueDate }, at: now });
        if (file) {
          const att = await saveAttachment(q, file, fileId!, a.id, { transactionId: txId });
          await event(q, { tx: txId, actor: a.id, type: 'attachment_added', details: { attachmentId: att, fileName: file.name }, at: now });
        }
        const what = kind === 'loan_request' ? `طلب سلفة من ${a.fullName}`
          : myRole === 'creditor' ? `${a.fullName} سجّل إنه دفع عنك` : `${a.fullName} سجّل إنه مديون لك`;
        await notify(q, { to: other.id, type: 'wallet_debt_request', title: `${what} — ${label(amountP)}`,
          body: `${CATEGORY_AR[category]}${description ? ' — ' + description : ''}. محتاج موافقتك.`,
          entity: 'wallet_transaction', entityId: txId, dedupeKey: `wallet:tx:${txId}:request` });
        return txId;
      });
    } catch (e: any) {
      // the same clientRef sent twice at the same moment: the second insert hits the unique key → the first result
      if (e?.code === '23505' && clientRef) {
        const again = await existing();
        if (again) return ok({ transaction: shapeTx(await partyTx(db, again.id, a), a.id, d), duplicate: true });
      }
      throw e;
    }
    return ok({ transaction: shapeTx(await partyTx(db, id, a), a.id, d) }, 201);
  });

  /** accept (the side that has not confirmed yet) — a shared debt is confirmed through its bill */
  r.post('/wallet/transactions/:id/accept', async (req) => {
    const a = await walletActor(db, req);
    const now = clock();
    const out = await db.tx(async (q) => {
      const { t, s } = await lockTx(q, req.params.id, a);
      if (t.status !== 'pending') {
        const mine = (t.creditor_id === a.id && t.creditor_confirmed_at) || (t.debtor_id === a.id && t.debtor_confirmed_at);
        if (t.status === 'active' && mine) return { already: true };
        throw conflict(t.status === 'active' ? 'المديونية دي اتقبلت قبل كده' : 'المديونية دي اتقفلت');
      }
      const side = awaitingSide(t, a.id);
      if (!side) throw conflict('إنت أكدت المديونية دي — مستنيين الطرف التاني');
      if (s) {
        if (s.status !== 'open') throw conflict('الفاتورة المشتركة دي اتقفلت');
        if (side === 'creditor') await payerConfirms(q, s, a, now); else await participantConfirms(q, s, a, now);
        return { already: false };
      }
      await q.query(`UPDATE wallet_transactions SET ${side}_confirmed_at = $2 WHERE id = $1`, [t.id, now]);
      const act = await one(q, ACTIVATE, [t.id, a.id, now]);
      await event(q, { tx: t.id, actor: a.id, type: act ? 'accepted' : 'confirmed', details: { side }, at: now });
      const other = t.creditor_id === a.id ? t.debtor_id : t.creditor_id;
      await notify(q, { to: other, type: 'wallet_debt_accepted', title: `${a.fullName} وافق على المديونية ✅`,
        body: `${label(toP(t.amount))}${t.description ? ' — ' + t.description : ''}`, entity: 'wallet_transaction', entityId: t.id,
        dedupeKey: `wallet:tx:${t.id}:accepted` });
      return { already: false };
    });
    const t = await partyTx(db, req.params.id, a);
    return ok({ transaction: shapeTx(t, a.id, today(clock())), ...out });
  });

  r.post('/wallet/transactions/:id/reject', async (req) => {
    const a = await walletActor(db, req);
    const why = reason(obj(req.body ?? {}));
    const now = clock();
    const out = await db.tx(async (q) => {
      const { t, s } = await lockTx(q, req.params.id, a);
      if (t.status === 'rejected' && t.rejected_by === a.id) return { already: true };
      if (t.status !== 'pending') throw conflict('المديونية دي مش مستنية رد');
      const side = awaitingSide(t, a.id);
      if (!side) throw conflict('إنت اللي عامل الطلب — تقدر تلغيه بدل ما ترفضه');
      if (s) {
        if (s.status !== 'open') throw conflict('الفاتورة المشتركة دي اتقفلت');
        await sharedRejects(q, s, a, why, now);
        return { already: false };
      }
      await q.query(`UPDATE wallet_transactions SET status = 'rejected', rejected_at = $2, rejected_by = $3, rejection_reason = $4 WHERE id = $1`,
        [t.id, now, a.id, why]);
      await event(q, { tx: t.id, actor: a.id, type: 'rejected', details: { reason: why }, at: now });
      await notify(q, { to: t.creator_id, type: 'wallet_debt_rejected', title: `${a.fullName} رفض المديونية`,
        body: `${label(toP(t.amount))} — ${why}`, entity: 'wallet_transaction', entityId: t.id, dedupeKey: `wallet:tx:${t.id}:rejected` });
      return { already: false };
    });
    return ok({ transaction: shapeTx(await partyTx(db, req.params.id, a), a.id, today(clock())), ...out });
  });

  /**
   * Cancel: a pending request by the one who made it (withdraw); an accepted debt by its creditor only while nothing was
   * repaid (a debt with confirmed repayments is closed with «تسوية» instead, which keeps the repayments).
   */
  r.post('/wallet/transactions/:id/cancel', async (req) => {
    const a = await walletActor(db, req);
    const why = reason(obj(req.body ?? {}));
    const now = clock();
    await db.tx(async (q) => {
      const { t } = await lockTx(q, req.params.id, a);
      if (t.status === 'cancelled') throw conflict('المديونية دي اتلغت قبل كده');
      if (t.kind === 'shared_expense' && t.status === 'pending') throw conflict('الفاتورة المشتركة بيلغيها اللي عملها من صفحتها');
      const allowed = (t.status === 'pending' && t.creator_id === a.id) || (t.status === 'active' && t.creditor_id === a.id);
      if (!allowed) throw forbidden(t.status === 'active' ? 'المديونية اللي اتقبلت بيلغيها صاحب الفلوس بس' : 'مينفعش تلغي المديونية دي');
      if (toP(t.repaid) > 0) throw conflict('عليها سداد متأكد — مينفعش تتلغي، اعمل تسوية للباقي بدل كده');
      await cancelPendingRepayments(q, t.id, 'المديونية اتلغت', now, a.id);
      await q.query(`UPDATE wallet_transactions SET status = 'cancelled', cancelled_at = $2, cancelled_by = $3, cancel_reason = $4 WHERE id = $1`,
        [t.id, now, a.id, why]);
      if (t.kind === 'shared_expense') {
        await q.query(`UPDATE wallet_shared_expense_participants SET confirmation_status = 'cancelled' WHERE transaction_id = $1`, [t.id]);
      }
      await event(q, { tx: t.id, shared: t.shared_expense_id, actor: a.id, type: 'cancelled', details: { reason: why, from: t.status }, at: now });
      const other = t.creditor_id === a.id ? t.debtor_id : t.creditor_id;
      await notify(q, { to: other, type: 'wallet_cancelled', title: `${a.fullName} لغى مديونية`, body: `${label(toP(t.amount))} — ${why}`,
        entity: 'wallet_transaction', entityId: t.id, dedupeKey: `wallet:tx:${t.id}:cancelled` });
    });
    return ok({ transaction: shapeTx(await partyTx(db, req.params.id, a), a.id, today(clock())) });
  });

  /** «تسوية»: the creditor closes the rest of the debt (forgiven / settled outside) — the repayments stay as they are */
  r.post('/wallet/transactions/:id/settle', async (req) => {
    const a = await walletActor(db, req);
    const why = reason(obj(req.body ?? {}));
    const now = clock();
    await db.tx(async (q) => {
      const t = await partyTx(q, req.params.id, a, true);
      if (t.creditor_id !== a.id) throw forbidden('التسوية بيعملها صاحب الفلوس بس');
      if (t.status !== 'active') throw conflict('المديونية دي مش شغالة');
      const rest = toP(t.amount) - toP(t.repaid);
      await cancelPendingRepayments(q, t.id, 'اتعملت تسوية للمديونية', now, a.id);
      await q.query(`UPDATE wallet_transactions SET status = 'settled', settled_at = $2, settled_by = $3, settlement_note = $4 WHERE id = $1`,
        [t.id, now, a.id, why]);
      await event(q, { tx: t.id, actor: a.id, type: 'waived', details: { remaining: egp(rest), reason: why }, at: now });
      await notify(q, { to: t.debtor_id, type: 'wallet_settled', title: `${a.fullName} قفل المديونية (تسوية) ✅`,
        body: `الباقي ${label(rest)} اتقفل — ${why}`, entity: 'wallet_transaction', entityId: t.id, dedupeKey: `wallet:tx:${t.id}:settled` });
    });
    return ok({ transaction: shapeTx(await partyTx(db, req.params.id, a), a.id, today(clock())) });
  });

  /** due date management and the creditor's correction (lower amount): the original amount and every change stay in the history */
  r.patch('/wallet/transactions/:id', async (req) => {
    const a = await walletActor(db, req);
    const b = obj(req.body);
    const now = clock(); const d = today(now);
    const changeDue = 'dueDate' in b;
    const newDue = changeDue ? (b.dueDate === null || b.dueDate === '' ? null : date(b, 'dueDate')!) : undefined;
    const newAmountP = b.amount === undefined ? undefined : piastres(b.amount, 'amount');
    if (!changeDue && newAmountP === undefined) throw invalid('Nothing to change');
    const note = str(b, 'reason', { optional: true, max: 500 }) ?? '';
    await db.tx(async (q) => {
      const t = await partyTx(q, req.params.id, a, true);
      const creditorActive = t.status === 'active' && t.creditor_id === a.id;
      const creatorPending = t.status === 'pending' && t.kind !== 'shared_expense' && t.creator_id === a.id;
      const other = t.creditor_id === a.id ? t.debtor_id : t.creditor_id;
      if (changeDue) {
        if (!creditorActive && !creatorPending) throw forbidden('ميعاد السداد بيحدده صاحب الفلوس');
        if (newDue && (newDue < dstr(t.expense_date)! || newDue > addDays(d, 3 * 366))) throw invalid('ميعاد السداد مش مظبوط', { field: 'dueDate' });
        const from = dstr(t.due_date);
        if (from !== newDue) {
          await q.query(`UPDATE wallet_transactions SET due_date = $2 WHERE id = $1`, [t.id, newDue]);
          const ev = await event(q, { tx: t.id, actor: a.id, type: 'due_date_changed', details: { from, to: newDue, reason: note }, at: now });
          await notify(q, { to: other, type: 'wallet_corrected', title: 'ميعاد السداد اتغيّر',
            body: `${from ?? 'بدون ميعاد'} ← ${newDue ?? 'بدون ميعاد'}`, entity: 'wallet_transaction', entityId: t.id, dedupeKey: `wallet:ev:${ev}` });
        }
      }
      if (newAmountP !== undefined) {
        if (!creditorActive) throw forbidden('تصحيح المبلغ بيعمله صاحب الفلوس في مديونية شغالة');
        if (note.length < 3) throw invalid('اكتب سبب التصحيح', { field: 'reason', reason: 'wallet_reason_required' });
        const cur = toP(t.amount), used = toP(t.repaid) + toP(t.pending_repaid);
        if (newAmountP >= cur) throw invalid('التصحيح بيقلّل المبلغ بس — لو فيه زيادة اعمل مديونية جديدة', { field: 'amount', reason: 'wallet_increase' });
        if (newAmountP < used) throw invalid(`المبلغ مينفعش يقل عن اللي اتسدد أو مستني تأكيد (${label(used)})`, { field: 'amount', reason: 'wallet_below_repaid' });
        await q.query(`UPDATE wallet_transactions SET amount = $2 WHERE id = $1`, [t.id, sqlMoney(newAmountP)]);
        const ev = await event(q, { tx: t.id, actor: a.id, type: 'amount_corrected', details: { from: egp(cur), to: egp(newAmountP), reason: note }, at: now });
        await notify(q, { to: other, type: 'wallet_corrected', title: `${a.fullName} صحّح مبلغ المديونية`,
          body: `${label(cur)} ← ${label(newAmountP)} — ${note}`, entity: 'wallet_transaction', entityId: t.id, dedupeKey: `wallet:ev:${ev}` });
        await settleIfPaid(q, t.id, a.id, now);
      }
    });
    return ok({ transaction: shapeTx(await partyTx(db, req.params.id, a), a.id, today(clock())) });
  });

  /** a question / clarification between the two sides, kept in the history */
  r.post('/wallet/transactions/:id/comments', async (req) => {
    const a = await walletActor(db, req);
    const b = obj(req.body);
    const text = str(b, 'text', { max: 500 })!;
    const now = clock();
    const id = await db.tx(async (q) => {
      const t = await partyTx(q, req.params.id, a, true);
      const ev = await event(q, { tx: t.id, actor: a.id, type: 'comment', details: { text }, at: now });
      const other = t.creditor_id === a.id ? t.debtor_id : t.creditor_id;
      await notify(q, { to: other, type: 'wallet_comment', title: `${a.fullName} كتب على مديونية`, body: text.slice(0, 140),
        entity: 'wallet_transaction', entityId: t.id, dedupeKey: `wallet:ev:${ev}` });
      return ev;
    });
    return ok({ eventId: id }, 201);
  });

  r.post('/wallet/transactions/:id/attachments', async (req) => {
    const a = await walletActor(db, req);
    const file = readAttachment(obj(req.body).attachment);
    if (!file) throw invalid('attachment is required', { field: 'attachment' });
    const now = clock();
    await partyTx(db, req.params.id, a, true);   // nothing is uploaded for someone who may not attach here
    const fileId = (await uploadAttachment(db, file, a.id))!;
    const id = await db.tx(async (q) => {
      const t = await partyTx(q, req.params.id, a, true);
      const att = await saveAttachment(q, file, fileId, a.id, { transactionId: t.id });
      await event(q, { tx: t.id, actor: a.id, type: 'attachment_added', details: { attachmentId: att, fileName: file.name }, at: now });
      return att;
    });
    return ok({ id }, 201);
  });

  /** a receipt: only for the sides of its debt / the people of its shared bill */
  r.get('/wallet/attachments/:id', async (req) => {
    const a = await walletActor(db, req);
    if (!isUuid(req.params.id)) throw notFound();
    const f = await one(db, `
      SELECT w.* FROM wallet_attachments w
        LEFT JOIN wallet_repayments r ON r.id = w.repayment_id
        LEFT JOIN wallet_transactions t ON t.id = COALESCE(w.transaction_id, r.transaction_id)
        LEFT JOIN wallet_shared_expenses s ON s.id = w.shared_expense_id
       WHERE w.id = $1 AND (
         (t.id IS NOT NULL AND $2 IN (t.creditor_id, t.debtor_id))
         OR (s.id IS NOT NULL AND ($2 IN (s.creator_id, s.payer_id)
             OR EXISTS (SELECT 1 FROM wallet_shared_expense_participants x WHERE x.shared_expense_id = s.id AND x.employee_id = $2))))`,
    [req.params.id, a.id]);
    if (!f) throw notFound();
    return { binary: await readFileBytes(db, f.content, f.content_file_id, 'wallet_attachment'), contentType: f.mime, fileName: f.file_name };
  });

  // ---------------------------------------------------------------- repayments
  /**
   * The debtor records a repayment (waits for the creditor's confirmation — a claim never settles a debt by itself), or
   * the creditor records money he received (confirmed at once: he is the one who confirms). Never more than what is
   * still open (the debt minus confirmed and pending repayments).
   */
  r.post('/wallet/transactions/:id/repayments', async (req) => {
    const a = await walletActor(db, req);
    const b = obj(req.body);
    const amountP = piastres(b.amount, 'amount');
    const description = str(b, 'description', { optional: true, max: 1000 }) ?? '';
    const now = clock(); const d = today(now);
    const paidOn = date(b, 'paidOn', true) ?? d;
    if (paidOn > d) throw invalid('تاريخ السداد مينفعش يكون في المستقبل', { field: 'paidOn' });
    const clientRef = uuid(b, 'clientRef', true) ?? null;
    const file = readAttachment(b.attachment);
    const existing = async () => clientRef
      ? await one(db, `SELECT id, transaction_id FROM wallet_repayments WHERE recorded_by = $1 AND client_ref = $2`, [a.id, clientRef]) : undefined;
    const prior = await existing();
    if (prior) return ok({ repaymentId: prior.id, duplicate: true, transaction: shapeTx(await partyTx(db, prior.transaction_id, a), a.id, d) });
    if (file) await partyTx(db, req.params.id, a, true);   // nothing is uploaded for someone who may not record here
    const fileId = await uploadAttachment(db, file, a.id);
    let rid: string;
    try {
      rid = await db.tx(async (q) => {
        const t = await partyTx(q, req.params.id, a, true);
        if (t.status !== 'active') throw conflict('المديونية دي مش شغالة — مينفعش سداد عليها');
        if (paidOn < dstr(t.expense_date)!) throw invalid('تاريخ السداد قبل تاريخ المديونية', { field: 'paidOn' });
        const byCreditor = t.creditor_id === a.id;
        const open = toP(t.amount) - toP(t.repaid) - toP(t.pending_repaid);
        if (amountP > open) {
          throw invalid(`المبلغ أكبر من الباقي (${label(Math.max(0, open))})`, { field: 'amount', reason: 'wallet_over_repay', remaining: egp(Math.max(0, open)) });
        }
        const x = await one(q, `INSERT INTO wallet_repayments (transaction_id, debtor_id, creditor_id, amount, description, paid_on, status, recorded_by,
            initiated_at, confirmed_at, confirmed_by, client_ref) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
        [t.id, t.debtor_id, t.creditor_id, sqlMoney(amountP), description, paidOn, byCreditor ? 'confirmed' : 'pending', a.id, now,
          byCreditor ? now : null, byCreditor ? a.id : null, clientRef]);
        const id = String(x!.id);
        await event(q, { tx: t.id, repayment: id, actor: a.id, type: byCreditor ? 'repayment_recorded' : 'repayment_initiated',
          details: { amount: egp(amountP), paidOn, description }, at: now });
        if (file) {
          const att = await saveAttachment(q, file, fileId!, a.id, { repaymentId: id });
          await event(q, { tx: t.id, repayment: id, actor: a.id, type: 'attachment_added', details: { attachmentId: att, fileName: file.name }, at: now });
        }
        if (byCreditor) {
          await notify(q, { to: t.debtor_id, type: 'wallet_repayment_recorded', title: `${a.fullName} سجّل إنه استلم منك ${label(amountP)}`,
            body: `الباقي عليك ${label(toP(t.amount) - toP(t.repaid) - amountP)}`, entity: 'wallet_transaction', entityId: t.id,
            dedupeKey: `wallet:rp:${id}:recorded` });
          await settleIfPaid(q, t.id, a.id, now);
        } else {
          await notify(q, { to: t.creditor_id, type: 'wallet_repayment_requested', title: `تأكيد سداد: ${a.fullName} بيقول إنه دفع ${label(amountP)}`,
            body: description || 'أكّد إنك استلمت المبلغ أو ارفضه.', entity: 'wallet_transaction', entityId: t.id, dedupeKey: `wallet:rp:${id}:requested` });
        }
        return id;
      });
    } catch (e: any) {
      if (e?.code === '23505' && clientRef) {
        const again = await existing();
        if (again) return ok({ repaymentId: again.id, duplicate: true, transaction: shapeTx(await partyTx(db, again.transaction_id, a), a.id, d) });
      }
      throw e;
    }
    return ok({ repaymentId: rid, transaction: shapeTx(await partyTx(db, req.params.id, a), a.id, today(clock())) }, 201);
  });

  /** the creditor's decision on a repayment the debtor recorded */
  for (const decision of ['confirm', 'reject', 'cancel'] as const) {
    r.post(`/wallet/repayments/:id/${decision}`, async (req) => {
      const a = await walletActor(db, req);
      if (!isUuid(req.params.id)) throw notFound();
      const why = decision === 'reject' ? reason(obj(req.body ?? {})) : (str(obj(req.body ?? {}), 'reason', { optional: true, max: 500 }) ?? '');
      const now = clock();
      const txId = await db.tx(async (q) => {
        const head = await one(q, `SELECT transaction_id FROM wallet_repayments WHERE id = $1 AND $2 IN (debtor_id, creditor_id)`, [req.params.id, a.id]);
        if (!head) throw notFound();
        // the debt first, then the repayment: every path locks in the same order
        const t = await partyTx(q, head.transaction_id, a, true);
        const x = await one(q, `SELECT * FROM wallet_repayments WHERE id = $1 FOR UPDATE`, [req.params.id]);
        const done = { confirm: 'confirmed', reject: 'rejected', cancel: 'cancelled' }[decision];
        if (x.status === done) return t.id;   // a repeated tap
        if (x.status !== 'pending') throw conflict('السداد ده اتقفل قبل كده');
        if (decision === 'cancel') {
          if (x.recorded_by !== a.id || t.debtor_id !== a.id) throw forbidden('السداد بيلغيه اللي سجّله');
          await q.query(`UPDATE wallet_repayments SET status = 'cancelled', cancelled_at = $2, cancel_reason = $3 WHERE id = $1`, [x.id, now, why || 'اتلغى']);
          await event(q, { tx: t.id, repayment: x.id, actor: a.id, type: 'repayment_cancelled', details: { amount: Number(x.amount), reason: why }, at: now });
          return t.id;
        }
        if (t.creditor_id !== a.id) throw forbidden('تأكيد السداد بيعمله صاحب الفلوس بس');
        if (decision === 'confirm') {
          if (t.status !== 'active') throw conflict('المديونية دي مش شغالة');
          await q.query(`UPDATE wallet_repayments SET status = 'confirmed', confirmed_at = $2, confirmed_by = $3 WHERE id = $1`, [x.id, now, a.id]);
          await event(q, { tx: t.id, repayment: x.id, actor: a.id, type: 'repayment_confirmed', details: { amount: Number(x.amount) }, at: now });
          await notify(q, { to: t.debtor_id, type: 'wallet_repayment_confirmed', title: `${a.fullName} أكّد استلام ${label(toP(x.amount))} ✅`,
            body: `الباقي عليك ${label(Math.max(0, toP(t.amount) - toP(t.repaid) - toP(x.amount)))}`, entity: 'wallet_transaction', entityId: t.id,
            dedupeKey: `wallet:rp:${x.id}:confirmed` });
          await settleIfPaid(q, t.id, a.id, now);
        } else {
          await q.query(`UPDATE wallet_repayments SET status = 'rejected', rejected_at = $2, rejected_by = $3, rejection_reason = $4 WHERE id = $1`,
            [x.id, now, a.id, why]);
          await event(q, { tx: t.id, repayment: x.id, actor: a.id, type: 'repayment_rejected', details: { amount: Number(x.amount), reason: why }, at: now });
          await notify(q, { to: t.debtor_id, type: 'wallet_repayment_rejected', title: `${a.fullName} رفض السداد (${label(toP(x.amount))})`,
            body: why, entity: 'wallet_transaction', entityId: t.id, dedupeKey: `wallet:rp:${x.id}:rejected` });
        }
        return t.id;
      });
      return ok({ transaction: shapeTx(await partyTx(db, txId, a), a.id, today(clock())) });
    });
  }

  // ---------------------------------------------------------------- shared bills («مصاريف مشتركة»)
  /** the split the server will make (the app shows it before saving): equal, or the custom amounts checked */
  const planSplit = (b: Record<string, unknown>, me: string) => {
    const totalP = piastres(b.totalAmount, 'totalAmount');
    const payerId = uuid(b, 'payerId', true) ?? me;
    const mode = oneOf(b, 'splitMode', ['equal', 'custom'] as const, true) ?? 'equal';
    if (!Array.isArray(b.participants)) throw invalid('participants must be a list', { field: 'participants' });
    const list = b.participants.map((p: any, i: number) => {
      const o = typeof p === 'string' ? { employeeId: p } : p;
      if (!o || typeof o !== 'object' || typeof o.employeeId !== 'string' || !isUuid(o.employeeId)) {
        throw invalid('Each participant needs an employeeId', { field: `participants[${i}]` });
      }
      return { id: o.employeeId as string, amount: o.amount as unknown };
    });
    const ids = list.map((x) => x.id);
    if (new Set(ids).size !== ids.length) throw invalid('في شخص متكرر في المشاركين', { field: 'participants' });
    if (list.length < 1 || list.length > MAX_PARTICIPANTS) throw invalid(`المشاركين من 1 لـ ${MAX_PARTICIPANTS}`, { field: 'participants' });
    if (!ids.some((x) => x !== payerId)) throw invalid('لازم يكون فيه مشارك غير اللي دفع', { field: 'participants', reason: 'wallet_no_debtors' });
    if (me !== payerId && !ids.includes(me)) throw invalid('لازم تكون إنت اللي دفعت أو من المشاركين', { field: 'participants', reason: 'wallet_not_involved' });
    let shares: number[];
    if (mode === 'equal') {
      shares = equalSplit(totalP, list.length);
    } else {
      shares = list.map((x, i) => piastres(x.amount, `participants[${i}].amount`, { allowZero: x.id === payerId }));
      const sum = shares.reduce((s, v) => s + v, 0);
      if (sum !== totalP) {
        throw invalid(`مجموع الأنصبة (${label(sum)}) لازم يساوي الإجمالي (${label(totalP)})`,
          { field: 'participants', reason: 'wallet_split_mismatch', sum: egp(sum), total: egp(totalP) });
      }
    }
    list.forEach((x, i) => {
      if (x.id !== payerId && shares[i] < 1) throw invalid('كل مشارك لازم نصيبه يكون أكبر من صفر', { field: `participants[${i}]` });
    });
    return { totalP, payerId, mode, parts: list.map((x, i) => ({ id: x.id, share: shares[i] })) };
  };

  r.post('/wallet/shared-expenses/preview', async (req) => {
    const a = await walletActor(db, req);
    const p = planSplit(obj(req.body), a.id);
    return ok({ totalAmount: egp(p.totalP), payerId: p.payerId, splitMode: p.mode,
      allocations: p.parts.map((x) => ({ employeeId: x.id, amount: egp(x.share), owesPayer: x.id !== p.payerId })) });
  });

  r.post('/wallet/shared-expenses', async (req) => {
    const a = await walletActor(db, req);
    const b = obj(req.body);
    const p = planSplit(b, a.id);
    const category = oneOf(b, 'category', CATEGORIES, true) ?? 'food';
    const description = str(b, 'description', { optional: true, max: 1000 }) ?? '';
    const now = clock(); const d = today(now);
    const expenseDate = date(b, 'expenseDate', true) ?? d;
    if (expenseDate > d || expenseDate < addDays(d, -366)) throw invalid('تاريخ الفاتورة مش مظبوط', { field: 'expenseDate' });
    const dueDate = date(b, 'dueDate', true) ?? null;
    if (dueDate && (dueDate < d || dueDate > addDays(d, 3 * 366))) throw invalid('ميعاد السداد مش مظبوط', { field: 'dueDate' });
    const clientRef = uuid(b, 'clientRef', true) ?? null;
    const file = readAttachment(b.attachment);
    const existing = async () => clientRef
      ? await one(db, `SELECT id FROM wallet_shared_expenses WHERE creator_id = $1 AND client_ref = $2`, [a.id, clientRef]) : undefined;
    const prior = await existing();
    if (prior) return ok({ sharedExpense: await sharedDetail(db, await sharedFor(db, prior.id, a), a.id, clock()), duplicate: true });
    const fileId = await uploadAttachment(db, file, a.id);
    let id: string;
    try {
      id = await db.tx(async (q) => {
        const people = new Map<string, string>();
        for (const pid of new Set([p.payerId, ...p.parts.map((x) => x.id)])) {
          const e = pid === a.id ? { id: a.id, name: a.fullName } : await eligible(q, pid);
          if (!e) throw invalid('في شخص من المشاركين مش متاح في المحفظة', { field: 'participants', reason: 'wallet_person_unavailable' });
          people.set(e.id, e.name);
        }
        const payerConfirmed = p.payerId === a.id;
        const s = await one(q, `INSERT INTO wallet_shared_expenses (creator_id, payer_id, total_amount, category, description, split_mode, expense_date,
            payer_confirmed_at, client_ref, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
        [a.id, p.payerId, sqlMoney(p.totalP), category, description, p.mode, expenseDate, payerConfirmed ? now : null, clientRef, now]);
        const sid = String(s!.id);
        const payerShare = p.parts.find((x) => x.id === p.payerId)?.share ?? 0;
        // the payer's own row (his share, possibly 0): his confirmation that he paid the bill
        await q.query(`INSERT INTO wallet_shared_expense_participants (shared_expense_id, employee_id, allocated_amount, confirmation_status, confirmed_at)
          VALUES ($1,$2,$3,$4,$5)`, [sid, p.payerId, sqlMoney(payerShare), payerConfirmed ? 'confirmed' : 'pending', payerConfirmed ? now : null]);
        for (const x of p.parts) {
          if (x.id === p.payerId) continue;
          const mine = x.id === a.id;
          const t = await one(q, `INSERT INTO wallet_transactions (kind, category, creator_id, creditor_id, debtor_id, original_amount, amount, description,
              expense_date, due_date, creditor_confirmed_at, debtor_confirmed_at, shared_expense_id, created_at, updated_at)
            VALUES ('shared_expense',$1,$2,$3,$4,$5,$5,$6,$7,$8,$9,$10,$11,$12,$12) RETURNING id`, [category, a.id, p.payerId, x.id, sqlMoney(x.share),
            description, expenseDate, dueDate, payerConfirmed ? now : null, mine ? now : null, sid, now]);
          await q.query(`INSERT INTO wallet_shared_expense_participants (shared_expense_id, employee_id, allocated_amount, confirmation_status, confirmed_at, transaction_id)
            VALUES ($1,$2,$3,$4,$5,$6)`, [sid, x.id, sqlMoney(x.share), mine ? 'confirmed' : 'pending', mine ? now : null, t!.id]);
          await event(q, { tx: t!.id, shared: sid, actor: a.id, type: 'created', details: { kind: 'shared_expense', amount: egp(x.share) }, at: now });
        }
        await event(q, { shared: sid, actor: a.id, type: 'created', details: { total: egp(p.totalP), payerId: p.payerId, splitMode: p.mode,
          participants: p.parts.map((x) => ({ employeeId: x.id, amount: egp(x.share) })) }, at: now });
        if (file) {
          const att = await saveAttachment(q, file, fileId!, a.id, { sharedExpenseId: sid });
          await event(q, { shared: sid, actor: a.id, type: 'attachment_added', details: { attachmentId: att, fileName: file.name }, at: now });
        }
        const what = description || CATEGORY_AR[category];
        for (const x of p.parts) {
          if (x.id === a.id || x.id === p.payerId) continue;
          await notify(q, { to: x.id, type: 'wallet_shared_invite', title: `مصاريف مشتركة: ${what}`,
            body: `${a.fullName} قسّم فاتورة ${label(p.totalP)} دفعها ${people.get(p.payerId)} — نصيبك ${label(x.share)}. أكّد نصيبك.`,
            entity: 'wallet_shared_expense', entityId: sid, dedupeKey: `wallet:shared:${sid}:invite` });
        }
        if (!payerConfirmed) {
          await notify(q, { to: p.payerId, type: 'wallet_shared_payer_confirm', title: `${a.fullName} سجّل إنك دفعت ${label(p.totalP)}`,
            body: `${what} — أكّد إنك دفعت الفاتورة عشان المشاركين يبقوا مديونين لك.`, entity: 'wallet_shared_expense', entityId: sid,
            dedupeKey: `wallet:shared:${sid}:payer` });
        }
        return sid;
      });
    } catch (e: any) {
      if (e?.code === '23505' && clientRef) {
        const again = await existing();
        if (again) return ok({ sharedExpense: await sharedDetail(db, await sharedFor(db, again.id, a), a.id, clock()), duplicate: true });
      }
      throw e;
    }
    return ok({ sharedExpense: await sharedDetail(db, await sharedFor(db, id, a), a.id, clock()) }, 201);
  });

  r.get('/wallet/shared-expenses', async (req) => {
    const a = await walletActor(db, req);
    const rows = await db.query(`SELECT s.*, c.full_name AS creator_name, p.full_name AS payer_name,
        (SELECT count(*) FROM wallet_shared_expense_participants x WHERE x.shared_expense_id = s.id AND x.employee_id <> s.payer_id)::int AS n,
        (SELECT count(*) FROM wallet_shared_expense_participants x WHERE x.shared_expense_id = s.id AND x.employee_id <> s.payer_id
           AND x.confirmation_status = 'confirmed')::int AS confirmed_n,
        (SELECT x.confirmation_status FROM wallet_shared_expense_participants x WHERE x.shared_expense_id = s.id AND x.employee_id = $1) AS my_status,
        (SELECT x.allocated_amount FROM wallet_shared_expense_participants x WHERE x.shared_expense_id = s.id AND x.employee_id = $1) AS my_share
       FROM wallet_shared_expenses s JOIN employees c ON c.id = s.creator_id JOIN employees p ON p.id = s.payer_id
      WHERE $1 IN (s.creator_id, s.payer_id) OR EXISTS (SELECT 1 FROM wallet_shared_expense_participants x WHERE x.shared_expense_id = s.id AND x.employee_id = $1)
      ORDER BY s.created_at DESC LIMIT 200`, [a.id]);
    return ok({ sharedExpenses: rows.rows.map((s: any) => ({ id: s.id, description: s.description, category: s.category, categoryAr: CATEGORY_AR[s.category],
      totalAmount: egp(toP(s.total_amount)), expenseDate: dstr(s.expense_date), status: s.status, creator: { id: s.creator_id, name: s.creator_name },
      payer: { id: s.payer_id, name: s.payer_name }, participants: s.n, confirmed: s.confirmed_n, myStatus: s.my_status ?? null,
      myShare: s.my_share == null ? null : egp(toP(s.my_share)), awaitingMe: s.status === 'open' && s.my_status === 'pending', createdAt: s.created_at })) });
  });

  r.get('/wallet/shared-expenses/:id', async (req) => {
    const a = await walletActor(db, req);
    return ok({ sharedExpense: await sharedDetail(db, await sharedFor(db, req.params.id, a), a.id, clock()) });
  });

  r.post('/wallet/shared-expenses/:id/confirm', async (req) => {
    const a = await walletActor(db, req);
    const now = clock();
    await db.tx(async (q) => {
      const s = await sharedFor(q, req.params.id, a, true);
      if (s.status !== 'open') throw conflict('الفاتورة المشتركة دي اتقفلت');
      const mine = await one(q, `SELECT confirmation_status FROM wallet_shared_expense_participants WHERE shared_expense_id = $1 AND employee_id = $2`, [s.id, a.id]);
      if (!mine) throw forbidden('إنت مش من المشاركين');
      if (mine.confirmation_status === 'confirmed') return;   // a repeated tap
      if (mine.confirmation_status !== 'pending') throw conflict('نصيبك في الفاتورة دي اترفض قبل كده');
      if (a.id === s.payer_id) await payerConfirms(q, s, a, now); else await participantConfirms(q, s, a, now);
    });
    return ok({ sharedExpense: await sharedDetail(db, await sharedFor(db, req.params.id, a), a.id, clock()) });
  });

  r.post('/wallet/shared-expenses/:id/reject', async (req) => {
    const a = await walletActor(db, req);
    const why = reason(obj(req.body ?? {}));
    const now = clock();
    await db.tx(async (q) => {
      const s = await sharedFor(q, req.params.id, a, true);
      if (s.status !== 'open') throw conflict('الفاتورة المشتركة دي اتقفلت');
      const mine = await one(q, `SELECT confirmation_status FROM wallet_shared_expense_participants WHERE shared_expense_id = $1 AND employee_id = $2`, [s.id, a.id]);
      if (!mine) throw forbidden('إنت مش من المشاركين');
      if (mine.confirmation_status === 'rejected') return;
      if (mine.confirmation_status !== 'pending') throw conflict('نصيبك في الفاتورة دي اتأكد قبل كده');
      await sharedRejects(q, s, a, why, now);
    });
    return ok({ sharedExpense: await sharedDetail(db, await sharedFor(db, req.params.id, a), a.id, clock()) });
  });

  /** the creator withdraws the whole bill — refused once any of its debts has a confirmed repayment */
  r.post('/wallet/shared-expenses/:id/cancel', async (req) => {
    const a = await walletActor(db, req);
    const why = reason(obj(req.body ?? {}));
    const now = clock();
    await db.tx(async (q) => {
      const s = await sharedFor(q, req.params.id, a, true);
      if (s.creator_id !== a.id) throw forbidden('الفاتورة بيلغيها اللي عملها');
      if (s.status !== 'open') throw conflict('الفاتورة المشتركة دي اتقفلت');
      const txs = await q.query(`SELECT id, debtor_id, status FROM wallet_transactions WHERE shared_expense_id = $1 ORDER BY id FOR UPDATE`, [s.id]);
      if (await one(q, `SELECT 1 FROM wallet_repayments r JOIN wallet_transactions t ON t.id = r.transaction_id
                         WHERE t.shared_expense_id = $1 AND r.status = 'confirmed' LIMIT 1`, [s.id])) {
        throw conflict('في سداد متأكد على الفاتورة دي — مينفعش تتلغي. كل مديونية تتقفل بتسوية من صاحب الفلوس');
      }
      for (const t of txs.rows) {
        if (!['pending', 'active'].includes(t.status)) continue;
        await cancelPendingRepayments(q, t.id, 'الفاتورة المشتركة اتلغت', now, a.id);
        await q.query(`UPDATE wallet_transactions SET status = 'cancelled', cancelled_at = $2, cancelled_by = $3, cancel_reason = $4 WHERE id = $1`,
          [t.id, now, a.id, why]);
        await event(q, { tx: t.id, shared: s.id, actor: a.id, type: 'cancelled', details: { reason: why, from: t.status }, at: now });
      }
      await q.query(`UPDATE wallet_shared_expense_participants SET confirmation_status = 'cancelled'
                      WHERE shared_expense_id = $1 AND confirmation_status IN ('pending', 'confirmed')`, [s.id]);
      await q.query(`UPDATE wallet_shared_expenses SET status = 'cancelled', cancelled_at = $2, cancelled_by = $3, cancel_reason = $4 WHERE id = $1`,
        [s.id, now, a.id, why]);
      await event(q, { shared: s.id, actor: a.id, type: 'cancelled', details: { reason: why }, at: now });
      const tell = new Set<string>([s.payer_id, ...txs.rows.map((t: any) => t.debtor_id)]);
      for (const to of tell) {
        if (to === a.id) continue;
        await notify(q, { to, type: 'wallet_shared_cancelled', title: `${a.fullName} لغى المصاريف المشتركة`, body: `${s.description || label(toP(s.total_amount))} — ${why}`,
          entity: 'wallet_shared_expense', entityId: s.id, dedupeKey: `wallet:shared:${s.id}:cancelled` });
      }
    });
    return ok({ sharedExpense: await sharedDetail(db, await sharedFor(db, req.params.id, a), a.id, clock()) });
  });

  /** «إشعارات المحفظة»: my wallet notifications only */
  r.get('/wallet/notifications', async (req) => {
    const a = await walletActor(db, req);
    const rows = await db.query(`SELECT id, type, title, body, entity, entity_id, read_at, created_at FROM notifications
      WHERE recipient_id = $1 AND type LIKE 'wallet\\_%' ORDER BY created_at DESC LIMIT 100`, [a.id]);
    return ok({ notifications: rows.rows, unread: rows.rows.filter((n: any) => !n.read_at).length });
  });
};
