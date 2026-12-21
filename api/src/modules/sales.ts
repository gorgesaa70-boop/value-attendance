import { ok, type Module } from '../ctx.ts';
import { one, type Q } from '../db.ts';
import { AppError, conflict, forbidden, invalid, notFound } from '../http/errors.ts';
import { local } from '../lib/time.ts';
import { isUuid, num, obj, oneOf, str } from '../http/validate.ts';
import { createHash } from 'node:crypto';
import { audit, authenticate, can, has, teamMemberIds, type Actor } from '../auth/context.ts';
import { canHrOperate, canOffice, parseReceipt, priorByClientRef, sameAmount, recordReceipt, RECEIPT_SELECT, receiptListSelect, shapeReceipt } from './cash.ts';
import { createCommissionRequest, parseCommissionRequest, payrollCoverage } from './commissions.ts';
import { holdersOf, notify } from './notify.ts';
import { leadForReservation } from './leads.ts';
import { pinTo } from '../split/outbox.ts';

/**
 * Financial system, phase 2 — unit sales: reservation → down payment → installments.
 *  - A sale uses an existing project and the unit number as the commissions system writes it (the link key).
 *  - One live sale per unit (database index). The schedule is generated once and never edited.
 *  - Money is always a numbered receipt (cash.ts) tied to the sale and to one schedule line; a line can never be
 *    collected beyond what is left on it.
 *  - Cancelling (approved policy: full refund) stops the remaining lines; refunds are expenses linked to the sale.
 *  - A salesperson's sale waits for the management (sales.approve) before anything can be collected on it; HR / المدير
 *    record sales directly. The deal commission can be filed with the sale (for the chosen salesperson when HR / المدير).
 */

const FREQ_MONTHS: Record<string, number> = { monthly: 1, quarterly: 3, semiannual: 6, annual: 12 };
const cents = (n: number) => Math.round(n * 100);
const egp = (c: number) => c / 100;
const r2 = (n: number) => Math.round(n * 100) / 100;

const canView = (a: Actor) => has(a, 'sales.view');
const canManage = (a: Actor) => has(a, 'sales.manage');
const canApprove = (a: Actor) => has(a, 'sales.approve');
/** his team's sales (the record only — no client contact, collections or commission); before 066: commission.read_team */
const canTeam = (a: Actor) => can(a, 'sales.read_team', 'commission.read_team');
/** the buyer's phone / contact (one «بيانات العملاء» permission for every project's clients; open before 066) */
const canClient = (a: Actor) => can(a, 'exclusive.view_client', null);
/**
 * How much of a sale this person sees: all (sales.view), own (he registered it), team (a member of a team he manages,
 * with sales.read_team) — or null (none). Decided on the server for every request; ids sent by the app are never trusted.
 */
type Level = 'all' | 'own' | 'team';
async function levelOf(q: Q, a: Actor, createdBy: string): Promise<Level | null> {
  if (canView(a)) return 'all';
  if (createdBy === a.id) return 'own';
  if (canTeam(a) && (await teamMemberIds(q, a.id)).includes(createdBy)) return 'team';
  return null;
}
/** a client's key for the الأقساط pages: opaque (it never carries the phone number) */
const opaque = (raw: string) => `c:${createHash('sha256').update(`sales-client:${raw}`).digest('hex').slice(0, 24)}`;

function dateParam(b: Record<string, unknown>, field: string, optional = false): string | null {
  const v = b[field];
  if ((v === undefined || v === null || v === '') && optional) return null;
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(v + 'T00:00:00Z'))) {
    throw invalid(`${field} must be a date (YYYY-MM-DD)`, { field });
  }
  return v;
}

function addMonths(iso: string, months: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  const target = new Date(Date.UTC(y, m - 1 + months, 1));
  const last = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(d, last)); // 31 Jan + 1 month → 28/29 Feb
  return target.toISOString().slice(0, 10);
}

/**
 * The schedule: down payment (seq 0) + installments whose total is exactly price − down payment;
 * any rounding difference goes to the last installment.
 */
export function buildSchedule(p: { total: number; down: number; downDue: string; frequency: string | null; count: number | null;
  installmentAmount: number | null; firstDue: string | null }) {
  const restC = cents(p.total) - cents(p.down);
  const lines: { seq: number; due: string; amount: number }[] = [{ seq: 0, due: p.downDue, amount: egp(cents(p.down)) }];
  if (restC <= 0) return lines;
  if (!p.frequency || !p.firstDue) throw invalid('Choose the installment frequency and the first due date', { field: 'frequency' });
  let count: number, eachC: number;
  if (p.installmentAmount && p.installmentAmount > 0) {
    eachC = cents(p.installmentAmount);
    count = Math.ceil(restC / eachC);
  } else if (p.count && p.count > 0) {
    count = p.count;
    eachC = Math.floor(restC / count);
  } else {
    throw invalid('Give the number of installments or the installment amount', { field: 'installmentsCount' });
  }
  if (count > 600) throw invalid('Too many installments', { field: 'installmentsCount' });
  const months = FREQ_MONTHS[p.frequency];
  let used = 0;
  for (let i = 1; i <= count; i++) {
    const amt = i === count ? restC - used : eachC;
    used += amt;
    lines.push({ seq: i, due: addMonths(p.firstDue, months * (i - 1)), amount: egp(amt) });
  }
  return lines;
}

/** Status of one schedule line on a given day. */
function lineStatus(saleStatus: string, amount: number, paid: number, due: string, today: string) {
  if (cents(paid) >= cents(amount)) return 'paid';
  if (saleStatus === 'cancelled') return 'cancelled';
  if (due < today) return 'overdue';
  if (paid > 0) return 'partial';
  if (due === today) return 'due';
  return 'not_due';
}

const SALE_SELECT = `SELECT s.*, p.name AS project_name, e.full_name AS created_by_name,
  (SELECT full_name FROM employees d WHERE d.id = s.decided_by) AS decided_by_name,
  cr.ref AS commission_ref, cr.status AS commission_status, cr.sales_amount AS commission_amount,
  (SELECT full_name FROM employees ce WHERE ce.id = cr.employee_id) AS commission_employee_name,
  COALESCE((SELECT sum(r.amount_egp) FROM cash_receipts r WHERE r.sale_id = s.id AND r.status = 'posted'), 0) AS collected,
  COALESCE((SELECT sum(x.amount_egp) FROM cash_expenses x WHERE x.sale_id = s.id AND x.status = 'posted'), 0) AS refunded
  FROM unit_sales s JOIN commission_projects p ON p.id = s.project_id JOIN employees e ON e.id = s.created_by
  LEFT JOIN commission_requests cr ON cr.id = s.commission_request_id`;

function shapeSale(s: any, a: Actor, level: Level) {
  const x = shapeSaleFull(s);
  // the buyer's contact: with «بيانات العملاء», and never on a team member's sale (the record only)
  if (!canClient(a) || level === 'team') { x.buyerPhone = null; x.buyerContact = null; }
  if (level === 'team') {
    for (const k of ['collected', 'remaining', 'refunded', 'downPaid', 'refundDue', 'commission'] as const) (x as any)[k] = undefined;
    x.stage = ['cancelled', 'pending', 'rejected'].includes(s.status) ? s.status : 'active';
  }
  return x;
}

function shapeSaleFull(s: any): any {
  const collected = Number(s.collected), total = Number(s.total_price), down = Number(s.down_payment);
  const downPaid = Number(s.down_paid ?? 0);
  return {
    id: s.id, refNo: Number(s.ref_no), projectId: s.project_id, projectName: s.project_name, unitNo: s.unit_no,
    buyerName: s.buyer_name, buyerPhone: s.buyer_phone, buyerContact: s.buyer_contact,
    totalPrice: total, downPayment: down, downPaid: r2(downPaid), saleDate: String(s.sale_date).slice(0, 10),
    downPaymentDueDate: String(s.down_payment_due_date).slice(0, 10), frequency: s.frequency, installmentsCount: s.installments_count,
    firstDueDate: s.first_due_date ? String(s.first_due_date).slice(0, 10) : null, notes: s.notes,
    status: s.status,
    stage: ['cancelled', 'pending', 'rejected'].includes(s.status) ? s.status : collected >= total ? 'completed' : downPaid >= down ? 'installments' : 'reserved',
    paymentMethod: Number(s.installments_count) > 0 ? 'installments' : 'cash',
    collected: r2(collected), remaining: ['cancelled', 'rejected'].includes(s.status) ? 0 : r2(total - collected), refunded: r2(Number(s.refunded)),
    createdBy: s.created_by, decidedByName: s.decided_by_name ?? null, decidedAt: s.decided_at ?? null, rejectReason: s.reject_reason ?? null,
    commission: s.commission_request_id ? { id: s.commission_request_id, ref: Number(s.commission_ref), status: s.commission_status,
      amount: Number(s.commission_amount), employeeName: s.commission_employee_name } : null,
    refundDue: s.status === 'cancelled' ? r2(collected - Number(s.refunded)) : 0,
    createdByName: s.created_by_name, createdAt: s.created_at, cancelledAt: s.cancelled_at, cancelReason: s.cancel_reason,
  };
}

async function loadSale(q: Q, id: string, lock = false) {
  if (!isUuid(id)) throw notFound();
  const s = await one(q, `SELECT * FROM unit_sales WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [id]);
  if (!s) throw notFound();
  return s;
}

export const salesModule: Module = (r, { db, clock }) => {
  const today = () => local(clock()).date;

  // ------------------------------------------------------------------ العملاء (built from the sales — no separate list to keep)
  /** One client = one buyer: the same mobile number (or, without one, the same name). */
  const clientKey = (name: string, phone: string) => {
    const d = String(phone ?? '').replace(/\D/g, '');
    return d.length >= 7 ? `p:${d.slice(-10)}` : `n:${String(name ?? '').trim().toLowerCase()}`;
  };

  async function clientSales(q: Q) {
    return (await q.query(`
      ${SALE_SELECT} WHERE s.status IN ('active','pending','cancelled') ORDER BY s.sale_date, s.created_at`)).rows;
  }

  /** A deal from «المشاريع ← المبيعات» (حجز / تعاقد), as the الأقساط page shows it. */
  async function exDeals(q: Q) {
    return (await q.query(`
      SELECT u.id, u.ref_no, u.project_id, p.name AS project_name, u.unit_no, u.client_name, u.client_phone, u.unit_price, u.status,
             u.created_at, u.contracted_at, u.payment_type,
             COALESCE((SELECT sum(r.amount_egp) FROM cash_receipts r WHERE r.ex_unit_id = u.id AND r.status = 'posted'), 0)
               - COALESCE((SELECT sum(x.amount_egp) FROM cash_expenses x WHERE x.ex_unit_id = u.id AND x.ex_kind = 'refund' AND x.status = 'posted'), 0) AS collected,
             (SELECT count(*) FROM ex_installments i WHERE i.unit_id = u.id)::int AS lines
        FROM ex_units u JOIN commission_projects p ON p.id = u.project_id ORDER BY u.created_at`)).rows;
  }
  async function exLines(q: Q, unitIds: string[]) {
    if (!unitIds.length) return [];
    return (await q.query(`
      SELECT i.id, i.unit_id, i.seq, i.due_date, i.amount_egp,
             COALESCE((SELECT sum(r.amount_egp) FROM cash_receipts r WHERE r.ex_installment_id = i.id AND r.status = 'posted'), 0) AS paid
        FROM ex_installments i WHERE i.unit_id = ANY($1::uuid[]) ORDER BY i.due_date, i.seq`, [unitIds])).rows;
  }
  const dealAr = (st: string) => (st === 'contracted' ? 'متعاقد' : st === 'cancelled' ? 'ملغي' : 'حاجز');
  const shapeDeal = (u: any, a: Actor) => {
    const total = Number(u.unit_price), collected = Number(u.collected), live = u.status === 'contracted';
    return { id: null, unitId: u.id, refNo: Number(u.ref_no), projectId: u.project_id, projectName: u.project_name, unitNo: u.unit_no,
      buyerName: u.client_name, buyerPhone: canClient(a) ? u.client_phone : null, totalPrice: total, saleDate: String((u.contracted_at ?? u.created_at)?.toISOString?.() ?? u.created_at).slice(0, 10),
      paymentMethod: Number(u.lines) > 0 ? 'installments' : 'cash', status: u.status, statusAr: dealAr(u.status),
      collected: r2(collected), remaining: live ? r2(Math.max(0, total - collected)) : 0 };
  };

  async function clientLines(q: Q, saleIds: string[]) {
    if (!saleIds.length) return [];
    return (await q.query(`
      SELECT i.id, i.sale_id, i.seq, i.due_date, i.amount_egp,
             COALESCE((SELECT sum(r.amount_egp) FROM cash_receipts r WHERE r.installment_id = i.id AND r.status = 'posted'), 0) AS paid
        FROM sale_installments i WHERE i.sale_id = ANY($1::uuid[]) ORDER BY i.due_date, i.seq`, [saleIds])).rows;
  }

  r.get('/sales/clients', async (req) => {
    const a = await authenticate(db, req);
    if (!canView(a)) throw forbidden();
    const q = (req.query.get('q') ?? '').trim().toLowerCase();
    const t = today();
    const sales = await clientSales(db);
    const lines = await clientLines(db, sales.filter((x) => x.status === 'active').map((x) => x.id));
    const overdueBySale = new Map<string, number>();
    for (const l of lines) {
      const due = String(l.due_date).slice(0, 10), left = Number(l.amount_egp) - Number(l.paid);
      if (due < t && left > 0.009) overdueBySale.set(l.sale_id, (overdueBySale.get(l.sale_id) ?? 0) + left);
    }
    const by = new Map<string, any>();
    for (const x of sales) {
      const sh = shapeSale(x, a, 'all');
      const k = clientKey(x.buyer_name, x.buyer_phone);
      const c = by.get(k) ?? { key: k, name: sh.buyerName, phone: sh.buyerPhone, units: [] as string[], salesCount: 0,
        total: 0, collected: 0, remaining: 0, overdue: 0, installments: false, lastSale: '' };
      c.salesCount++;
      c.units.push(`${sh.projectName} — ${sh.unitNo}${x.status === 'cancelled' ? ' (ملغي)' : x.status === 'pending' ? ' (مستنية اعتماد)' : ''}`);
      if (x.status === 'active') {
        c.total += sh.totalPrice; c.collected += sh.collected; c.remaining += sh.remaining;
        c.overdue += overdueBySale.get(x.id) ?? 0;
        if (Number(x.installments_count) > 0) c.installments = true;
      }
      if (!c.phone && sh.buyerPhone) c.phone = sh.buyerPhone;
      c.lastSale = sh.saleDate > c.lastSale ? sh.saleDate : c.lastSale;
      by.set(k, c);
    }
    for (const c of by.values()) c.state = c.state ?? 'contracted';
    // the deals from «المشاريع ← المبيعات»: حاجز / متعاقد (a cancelled-only client = فاضي)
    const deals = await exDeals(db);
    const dl = await exLines(db, deals.filter((u) => u.status === 'contracted').map((u) => u.id));
    const overdueByUnit = new Map<string, number>();
    for (const l of dl) {
      const due = String(l.due_date instanceof Date ? l.due_date.toISOString() : l.due_date).slice(0, 10), left = Number(l.amount_egp) - Number(l.paid);
      if (due < t && left > 0.009) overdueByUnit.set(l.unit_id, (overdueByUnit.get(l.unit_id) ?? 0) + left);
    }
    const rank: Record<string, number> = { none: 0, reserved: 1, contracted: 2 };
    for (const u of deals) {
      const sh = shapeDeal(u, a);
      const k = clientKey(u.client_name, u.client_phone);
      const c = by.get(k) ?? { key: k, name: sh.buyerName, phone: sh.buyerPhone, units: [] as string[], salesCount: 0,
        total: 0, collected: 0, remaining: 0, overdue: 0, installments: false, lastSale: '', state: 'none' };
      c.salesCount++;
      c.units.push(`${sh.projectName} — ${sh.unitNo} (${sh.statusAr})`);
      const st = u.status === 'contracted' ? 'contracted' : u.status === 'cancelled' ? 'none' : 'reserved';
      if (rank[st] > rank[c.state ?? 'none']) c.state = st;
      if (u.status === 'contracted') {
        c.total += sh.totalPrice; c.collected += sh.collected; c.remaining += sh.remaining;
        c.overdue += overdueByUnit.get(u.id) ?? 0;
        if (Number(u.lines) > 0) c.installments = true;
      }
      if (!c.phone && sh.buyerPhone) c.phone = sh.buyerPhone;
      c.lastSale = sh.saleDate > c.lastSale ? sh.saleDate : c.lastSale;
      by.set(k, c);
    }
    let list = [...by.values()].map((c) => ({ ...c, key: opaque(c.key), phone: canClient(a) ? c.phone : null, total: r2(c.total), collected: r2(c.collected), remaining: r2(c.remaining),
      overdue: r2(c.overdue), paymentMethod: c.installments ? 'installments' : 'cash',
      stateAr: c.state === 'contracted' ? 'متعاقد' : c.state === 'reserved' ? 'حاجز' : 'فاضي' }));
    // searching by the phone number only for who may see it (no probing numbers)
    if (q) list = list.filter((c) => c.name.toLowerCase().includes(q) || (canClient(a) && String(c.phone ?? '').includes(q)) || c.units.some((u: string) => u.toLowerCase().includes(q)));
    list.sort((x, y) => (y.overdue - x.overdue) || (y.remaining - x.remaining) || x.name.localeCompare(y.name, 'ar'));
    return ok({ currency: 'EGP', clients: list });
  });

  /**
   * One client: number of installments (all / paid / left), amounts (paid / left / total) and the full schedule of
   * every unit he bought, each line with what was collected on it in the cashbox.
   */
  r.get('/sales/clients/detail', async (req) => {
    const a = await authenticate(db, req);
    if (!canView(a)) throw forbidden();
    const key = req.query.get('key') ?? '';
    const t = today();
    const sales = (await clientSales(db)).filter((x) => opaque(clientKey(x.buyer_name, x.buyer_phone)) === key);
    const deals = (await exDeals(db)).filter((u) => opaque(clientKey(u.client_name, u.client_phone)) === key);
    if (!sales.length && !deals.length) throw notFound('Client not found');
    const active = sales.filter((x) => x.status === 'active');
    const lines = await clientLines(db, active.map((x) => x.id));
    const saleBy = new Map(active.map((x) => [x.id, shapeSale(x, a, 'all')]));
    const schedule = lines.map((l) => {
      const sh = saleBy.get(l.sale_id)!;
      const amount = Number(l.amount_egp), paid = Number(l.paid), due = String(l.due_date).slice(0, 10);
      return { id: l.id, saleId: l.sale_id, unit: `${sh.projectName} — ${sh.unitNo}`, seq: l.seq, dueDate: due, amount, paid: r2(paid),
        remaining: r2(Math.max(0, amount - paid)), status: lineStatus('active', amount, paid, due, t) };
    }).filter((l) => l.amount > 0);
    const live = deals.filter((u) => u.status === 'contracted');
    const dealBy = new Map(deals.map((u) => [u.id, shapeDeal(u, a)]));
    for (const l of await exLines(db, live.map((u) => u.id))) {
      const sh = dealBy.get(l.unit_id)!;
      const amount = Number(l.amount_egp), paid = Number(l.paid), due = String(l.due_date instanceof Date ? l.due_date.toISOString() : l.due_date).slice(0, 10);
      schedule.push({ id: l.id, saleId: null as unknown as string, unitId: l.unit_id, unit: `${sh.projectName} — ${sh.unitNo}`, seq: l.seq, dueDate: due,
        amount, paid: r2(paid), remaining: r2(Math.max(0, amount - paid)), status: lineStatus('active', amount, paid, due, t) } as any);
    }
    schedule.sort((x, y) => x.dueDate.localeCompare(y.dueDate));
    const inst = schedule.filter((l) => l.seq > 0);
    const shaped = [...sales.map((x) => shapeSale(x, a, 'all')), ...[...dealBy.values()]] as any[];
    const total = r2(active.reduce((s, x) => s + Number(x.total_price), 0) + live.reduce((s, u) => s + Number(u.unit_price), 0));
    const collected = r2([...saleBy.values()].reduce((s, x) => s + x.collected, 0) + live.reduce((s, u) => s + dealBy.get(u.id)!.collected, 0));
    return ok({ currency: 'EGP', client: { key, name: shaped[0].buyerName, phone: canClient(a) ? shaped.find((x) => x.buyerPhone)?.buyerPhone ?? '' : null },
      counts: { installments: inst.length, paid: inst.filter((l) => l.status === 'paid').length,
        remaining: inst.filter((l) => l.status !== 'paid').length, overdue: inst.filter((l) => l.status === 'overdue').length },
      amounts: { paid: collected, remaining: r2(Math.max(0, total - collected)), total },
      sales: shaped, schedule });
  });

  /**
   * تحصيل من الخزنة مربوط بالعميل: the amount goes automatically to the sale's open schedule lines, oldest first
   * (down payment / reservation → line 0 only; installment → the installments). One numbered receipt per line.
   */
  r.post('/sales/:id/collect-auto', async (req) => {
    const a = await authenticate(db, req);
    if (!canManage(a)) throw forbidden();
    const b = obj(req.body);
    const out = await db.tx(async (q) => {
      const s = await loadSale(q, req.params.id, true);
      if (s.status !== 'active') throw conflict('This sale is not active');
      const reqKind = b.kind === 'reservation' || b.kind === 'down_payment' ? b.kind : 'installment';
      const p = await one(q, `SELECT name FROM commission_projects WHERE id = $1`, [s.project_id]);
      const base = parseReceipt({ ...b, kind: reqKind, payerName: b.payerName || s.buyer_name, payerPhone: b.payerPhone ?? s.buyer_phone,
        purpose: b.purpose || `${p.name} — وحدة ${s.unit_no}` }, a, clock());
      if (base.ref) {
        // the retry of THIS sale's collection. Only the first receipt of a split collection carries the reference; the
        // others were written in the same transaction (same created_at), by the same person, on the same sale and cashbox.
        // The retry answers with that whole set — in the order first sent — and only when the set is this request: same
        // sale, cashbox, kind and the same total. Another sale / kind / box / total → 409, nothing of the original.
        const dup = await priorByClientRef(q, 'cash_receipts', base.ref, a.id, (r) => r.sale_id === s.id && r.cashbox === base.box
          && (reqKind === 'installment' ? r.kind === 'installment' : r.kind === reqKind));
        if (dup) {
          const set: { id: string; amount_egp: string }[] = (await q.query(`
            SELECT r.id, r.amount_egp FROM cash_receipts r, cash_receipts f
             WHERE f.id = $1 AND r.sale_id = f.sale_id AND r.recorded_by = f.recorded_by AND r.cashbox = f.cashbox
               AND r.created_at = f.created_at AND (r.id = f.id OR r.client_ref IS NULL)
             ORDER BY r.ref_no`, [dup.id])).rows;
          if (!sameAmount(set.reduce((t, x) => t + Number(x.amount_egp), 0), base.amount)) {
            throw new AppError('conflict', 'رقم الطلب ده اتسجل لحركة تانية', { reason: 'client_ref_reused' });
          }
          return { ids: set.map((x) => x.id), duplicate: true };
        }
      }
      const open = (await q.query(`
        SELECT i.*, COALESCE((SELECT sum(r.amount_egp) FROM cash_receipts r WHERE r.installment_id = i.id AND r.status = 'posted'), 0) AS paid
          FROM sale_installments i WHERE i.sale_id = $1 AND ${reqKind === 'installment' ? 'i.seq > 0' : 'i.seq = 0'}
         ORDER BY i.due_date, i.seq`, [s.id])).rows
        .map((l) => ({ ...l, left: cents(Number(l.amount_egp)) - cents(Number(l.paid)) })).filter((l) => l.left > 0);
      const leftAll = open.reduce((t, l) => t + l.left, 0);
      let rest = cents(base.amount);
      if (rest > leftAll) {
        throw new AppError('unprocessable', `Only ${egp(leftAll)} is left to collect here`, { reason: 'over_collect', remaining: egp(leftAll) });
      }
      const ids: string[] = [];
      for (const l of open) {
        if (rest <= 0) break;
        const take = Math.min(rest, l.left);
        rest -= take;
        const lineKind = l.seq === 0 ? reqKind : 'installment';
        const rec = await recordReceipt(q, a, { ...base, kind: lineKind, amount: egp(take), ref: ids.length ? null : base.ref,
          externalNo: ids.length ? null : base.externalNo,
          purpose: `${p.name} — وحدة ${s.unit_no} — ${l.seq === 0 ? (lineKind === 'reservation' ? 'حجز' : 'مقدم') : `قسط ${l.seq}`}`,
          saleId: s.id, installmentId: l.id });
        ids.push(rec.id);
      }
      return { ids, duplicate: false };
    });
    return ok({ receiptIds: out.ids, duplicate: out.duplicate, ...(await saleDetails(db, req.params.id, a)) }, out.duplicate ? 200 : 201);
  });

  r.post('/sales', async (req) => {
    const a = await authenticate(db, req);
    const direct = canManage(a); // HR / المدير: the sale is live at once; anyone else's waits for approval
    const b = obj(req.body);
    const projectId = typeof b.projectId === 'string' ? b.projectId : '';
    if (!isUuid(projectId)) throw invalid('Choose the project', { field: 'projectId' });
    const unitNo = str(b, 'unitNo', { min: 1, max: 60 })!.trim();
    // the buyer is ALWAYS an existing lead (for every role — never typed by hand): his name and phone come from the lead
    const leadId = typeof b.leadId === 'string' && isUuid(b.leadId) ? b.leadId : null;
    if (!leadId) throw new AppError('validation_failed', 'اختار العميل من الليدز — مينفعش تكتب بيانات عميل مش موجود في لوحة السيلز', { reason: 'lead_required', field: 'leadId' });
    const buyerContact = (str(b, 'buyerContact', { optional: true, max: 300 }) ?? '').trim();
    const total = num(b, 'totalPrice', { min: 1, max: 10_000_000_000 })!;
    const down = num(b, 'downPayment', { min: 0, max: 10_000_000_000 })!;
    if (cents(down) > cents(total)) throw invalid('The down payment is more than the price', { field: 'downPayment' });
    const saleDate = dateParam(b, 'saleDate')!;
    const downDue = dateParam(b, 'downPaymentDueDate')!;
    const frequency = oneOf(b, 'frequency', ['monthly', 'quarterly', 'semiannual', 'annual'] as const, true) ?? null;
    const count = num(b, 'installmentsCount', { optional: true, int: true, min: 1, max: 600 }) ?? null;
    const instAmount = num(b, 'installmentAmount', { optional: true, min: 1, max: 10_000_000_000 }) ?? null;
    const firstDue = dateParam(b, 'firstDueDate', true);
    const notes = str(b, 'notes', { optional: true, max: 1000 }) ?? '';
    const lines = buildSchedule({ total, down, downDue, frequency, count, installmentAmount: instAmount, firstDue });
    const commission = b.withCommission === true ? parseCommissionRequest({ ...b, projectId, unitNo, note: b.commissionNote ?? '' }, a) : null;
    const id = await db.tx(async (q) => {
      await pinTo(q, 'finance');
      const lead = await leadForReservation(q, a, leadId);
      const buyerName = String(lead.full_name ?? '').trim().slice(0, 120);
      const buyerPhone = String(lead.phone ?? '').trim().slice(0, 30);
      if (buyerName.length < 2) throw invalid('اسم العميل في الليد ناقص — كمّله من ملف العميل الأول', { field: 'leadId' });
      // the project row is locked: two submissions for the same unit at once cannot both pass the check below
      // (a waiting sale is not covered by the database's one-active-sale index)
      const p = await one(q, `SELECT id, status FROM commission_projects WHERE id = $1 AND kind = 'marketing' FOR UPDATE`, [projectId]);
      if (!p) throw invalid('Choose the project', { field: 'projectId' });
      const live = await one(q, `SELECT ref_no FROM unit_sales WHERE project_id = $1 AND lower(trim(unit_no)) = lower(trim($2)) AND status IN ('active','pending')`,
        [projectId, unitNo]);
      if (live) throw new AppError('conflict', 'This unit already has an active sale', { reason: 'unit_has_buyer', refNo: Number(live.ref_no) });
      const s = await one(q, `
        INSERT INTO unit_sales (project_id, unit_no, buyer_name, buyer_phone, buyer_contact, total_price, down_payment, sale_date,
               down_payment_due_date, frequency, installments_count, first_due_date, notes, created_by, status, commission_request_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING id`,
        [projectId, unitNo, buyerName, buyerPhone, buyerContact, total, down, saleDate, downDue,
          lines.length > 1 ? frequency : null, lines.length - 1, lines.length > 1 ? firstDue : null, notes, a.id,
          direct ? 'active' : 'pending', commission ? await createCommissionRequest(q, a, commission) : null]);
      for (const l of lines) {
        await q.query(`INSERT INTO sale_installments (sale_id, seq, due_date, amount_egp) VALUES ($1,$2,$3,$4)`, [s.id, l.seq, l.due, l.amount]);
      }
      await audit(q, a.id, 'sales.create', 'unit_sale', s.id, undefined,
        { projectId, unitNo, buyerName, leadId: lead.id, total, down, frequency, installments: lines.length - 1, status: direct ? 'active' : 'pending' });
      if (!direct) {
        // the approvers by the same permission resolution as everywhere (individual grants / restrictions count)
        for (const apId of await holdersOf(q, 'sales.approve', [a.id])) {
          await notify(q, { to: apId, type: 'sale_awaiting', title: `بيعة جديدة من ${a.fullName} مستنية الاعتماد`,
            body: `وحدة ${unitNo} — ${buyerName}`, entity: 'unit_sale', entityId: s.id, dedupeKey: `sale:${s.id}:awaiting` });
        }
      }
      return s.id;
    });
    return ok(await saleDetails(db, id, a), 201);
  });

  async function saleDetails(q: Q, id: string, a: Actor) {
    const s = await one(q, `${SALE_SELECT} WHERE s.id = $1`, [id]);
    if (!s) throw notFound();
    // whoever acted on it (approver / collector) without seeing sales gets the record only
    const level: Level = (await levelOf(q, a, s.created_by)) ?? 'team';
    const lines = await q.query(`
      SELECT i.*, COALESCE(sum(r.amount_egp) FILTER (WHERE r.status = 'posted'), 0) AS paid
        FROM sale_installments i LEFT JOIN cash_receipts r ON r.installment_id = i.id
       WHERE i.sale_id = $1 GROUP BY i.id ORDER BY i.seq`, [id]);
    s.down_paid = Number(lines.rows.find((x) => x.seq === 0)?.paid ?? 0);
    const t = today();
    const receipts = await q.query(`${await receiptListSelect(q)} WHERE r.sale_id = $1 ORDER BY r.occurred_at`, [id]);
    const refunds = await q.query(`SELECT id, ref_no, amount_egp, cashbox, occurred_at, reason, status FROM cash_expenses WHERE sale_id = $1 ORDER BY occurred_at`, [id]);
    return {
      currency: 'EGP',
      level, // all / own / team — the app shows only what came (the team view has no money, schedule or receipts)
      sale: shapeSale(s, a, level),
      // a team member's sale: the record only — no schedule, receipts or refunds
      schedule: level === 'team' ? [] : lines.rows.map((l) => {
        const amount = Number(l.amount_egp), paid = Number(l.paid);
        return { id: l.id, seq: l.seq, kind: l.seq === 0 ? 'down_payment' : 'installment', dueDate: String(l.due_date).slice(0, 10),
          amount, paid: r2(paid), remaining: r2(Math.max(0, amount - paid)), status: lineStatus(s.status, amount, paid, String(l.due_date).slice(0, 10), t) };
      }),
      receipts: level === 'team' ? [] : receipts.rows.map(shapeReceipt).map((x) => (canClient(a) ? x : { ...x, payerPhone: null })),
      refunds: level === 'team' ? [] : refunds.rows.map((x) => ({ id: x.id, refNo: Number(x.ref_no), amount: Number(x.amount_egp), cashbox: x.cashbox,
        at: x.occurred_at, reason: x.reason, status: x.status })),
      can: { collect: canManage(a) && s.status === 'active', cancel: has(a, 'sales.cancel') && s.status === 'active',
        decide: canApprove(a) && s.status === 'pending' && s.created_by !== a.id,
        refund: s.status === 'cancelled' && (canOffice(a) || canHrOperate(a)) && has(a, 'sales.cancel') },
    };
  }

  r.get('/sales/:id', async (req) => {
    const a = await authenticate(db, req);
    const s = await loadSale(db, req.params.id);
    // all (sales.view) / his own submissions / his team's (sales.read_team) — nothing else, whatever id is sent
    if (!(await levelOf(db, a, s.created_by))) throw forbidden();
    return ok(await saleDetails(db, req.params.id, a));
  });

  r.get('/sales', async (req) => {
    const a = await authenticate(db, req);
    const vals: unknown[] = []; const where: string[] = [];
    // scope on the server: mine=1 → his own; team=1 → his teams' members (sales.read_team); otherwise everything he may see
    const team = canTeam(a) ? await teamMemberIds(db, a.id) : [];
    let ids: string[] | null = null; // null: no filter (sales.view)
    if (req.query.get('mine') === '1') ids = [a.id];
    else if (req.query.get('team') === '1') ids = team;
    else if (!canView(a)) ids = [a.id, ...team];
    if (ids && !ids.length) where.push('false');
    else if (ids) { vals.push(ids); where.push(`s.created_by = ANY($${vals.length}::uuid[])`); }
    const s = req.query.get('q');
    if (s) {
      vals.push(`%${s.trim().toLowerCase()}%`);
      // by the phone number only where he may see it: with «بيانات العملاء», on all sales (sales.view) or his own — never a team's
      const n = vals.length;
      if (canClient(a) && !canView(a)) vals.push(a.id);
      const byPhone = !canClient(a) ? '' : canView(a) ? ` OR s.buyer_phone LIKE $${n}` : ` OR (s.buyer_phone LIKE $${n} AND s.created_by = $${vals.length})`;
      where.push(`(lower(s.buyer_name) LIKE $${n} OR lower(s.unit_no) LIKE $${n}${byPhone})`);
    }
    const pid = req.query.get('projectId');
    if (pid && isUuid(pid)) { vals.push(pid); where.push(`s.project_id = $${vals.length}`); }
    const st = req.query.get('status');
    if (st && ['pending', 'active', 'rejected', 'cancelled'].includes(st)) { vals.push(st); where.push(`s.status = $${vals.length}`); }
    const rows = await db.query(`
      ${SALE_SELECT.replace('FROM unit_sales s', `, COALESCE((SELECT sum(r.amount_egp) FROM cash_receipts r JOIN sale_installments i ON i.id = r.installment_id
          WHERE i.sale_id = s.id AND i.seq = 0 AND r.status = 'posted'), 0) AS down_paid FROM unit_sales s`)}
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY s.created_at DESC LIMIT 500`, vals);
    const teamSet = new Set(team);
    return ok({ currency: 'EGP',
      sales: rows.rows.map((x) => shapeSale(x, a, canView(a) ? 'all' : x.created_by === a.id ? 'own' : teamSet.has(x.created_by) ? 'team' : 'own')),
      can: { manage: canManage(a), approve: canApprove(a), view: canView(a), team: canTeam(a),
        onBehalf: can(a, 'commission.create_for_others', 'sales.manage') } });
  });

  /** Management decision on a salesperson's sale: approve (collections can start) or reject (with a reason). */
  r.post('/sales/:id/decision', async (req) => {
    const a = await authenticate(db, req);
    if (!canApprove(a)) throw forbidden();
    const b = obj(req.body);
    const decision = oneOf(b, 'decision', ['approve', 'reject'] as const)!;
    const reason = decision === 'reject' ? str(b, 'reason', { min: 3, max: 500 })! : null;
    await db.tx(async (q) => {
      const s = await loadSale(q, req.params.id, true);
      if (s.status !== 'pending') throw conflict('This sale was already decided');
      if (s.created_by === a.id) throw forbidden('You cannot approve your own sale');
      await q.query(`UPDATE unit_sales SET status = $2, decided_by = $3, decided_at = now(), reject_reason = $4 WHERE id = $1`,
        [s.id, decision === 'approve' ? 'active' : 'rejected', a.id, reason]);
      // a rejected sale takes its waiting commission request with it
      if (decision === 'reject' && s.commission_request_id) {
        const c = await one(q, `UPDATE commission_requests SET status = 'rejected', decided_by = $2, decided_at = now(), reject_reason = $3
                                 WHERE id = $1 AND status = 'pending' AND employee_id <> $2 RETURNING id, employee_id`, [s.commission_request_id, a.id, `البيعة اترفضت: ${reason}`]);
        if (c) await audit(q, a.id, 'commission.request.reject', 'commission_request', c.id, undefined, { reason: 'sale rejected' });
      }
      await audit(q, a.id, `sales.${decision}`, 'unit_sale', s.id, { status: 'pending' }, { status: decision === 'approve' ? 'active' : 'rejected', reason });
      await notify(q, { to: s.created_by, type: decision === 'approve' ? 'sale_approved' : 'sale_rejected',
        title: decision === 'approve' ? `اتعتمدت بيعة وحدة ${s.unit_no}` : `اترفضت بيعة وحدة ${s.unit_no}`,
        body: decision === 'approve' ? s.buyer_name : `${reason}`, entity: 'unit_sale', entityId: s.id, dedupeKey: `sale:${s.id}:${decision}` });
    });
    return ok(await saleDetails(db, req.params.id, a));
  });

  /**
   * الأقساط المستحقة: every open schedule line with its paid / remaining amount and status.
   * Filters: from / to (due date), projectId, unit, buyer, status, overdue=1, today=1.
   */
  r.get('/sales/installments/due', async (req) => {
    const a = await authenticate(db, req);
    if (!canView(a)) throw forbidden();
    const t = today();
    const vals: unknown[] = []; const where: string[] = [];
    const from = req.query.get('from'), to = req.query.get('to');
    if (req.query.get('today') === '1') { vals.push(t); where.push(`i.due_date = $${vals.length}`); }
    if (from && /^\d{4}-\d{2}-\d{2}$/.test(from)) { vals.push(from); where.push(`i.due_date >= $${vals.length}`); }
    if (to && /^\d{4}-\d{2}-\d{2}$/.test(to)) { vals.push(to); where.push(`i.due_date <= $${vals.length}`); }
    const pid = req.query.get('projectId');
    if (pid && isUuid(pid)) { vals.push(pid); where.push(`s.project_id = $${vals.length}`); }
    const unit = req.query.get('unit');
    if (unit) { vals.push(`%${unit.trim().toLowerCase()}%`); where.push(`lower(s.unit_no) LIKE $${vals.length}`); }
    const buyer = req.query.get('buyer');
    if (buyer) { vals.push(`%${buyer.trim().toLowerCase()}%`); where.push(`lower(s.buyer_name) LIKE $${vals.length}`); }
    if (req.query.get('includeCancelled') !== '1') where.push(`s.status = 'active'`);
    const rows = await db.query(`
      SELECT i.id, i.seq, i.due_date, i.amount_egp, s.id AS sale_id, s.unit_no, s.buyer_name, s.buyer_phone, s.status AS sale_status,
             s.total_price, p.name AS project_name,
             COALESCE((SELECT sum(r.amount_egp) FROM cash_receipts r WHERE r.installment_id = i.id AND r.status = 'posted'), 0) AS paid,
             COALESCE((SELECT sum(r.amount_egp) FROM cash_receipts r WHERE r.sale_id = s.id AND r.status = 'posted'), 0) AS sale_collected
        FROM sale_installments i JOIN unit_sales s ON s.id = i.sale_id JOIN commission_projects p ON p.id = s.project_id
       ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
       ORDER BY i.due_date, s.buyer_name LIMIT 2000`, vals);
    // the installments of the deals made from «المشاريع ← المبيعات» (حجز → تعاقد)
    const ev: unknown[] = []; const ew: string[] = [`u.status = 'contracted'`];
    if (req.query.get('today') === '1') { ev.push(t); ew.push(`i.due_date = $${ev.length}`); }
    if (from && /^\d{4}-\d{2}-\d{2}$/.test(from)) { ev.push(from); ew.push(`i.due_date >= $${ev.length}`); }
    if (to && /^\d{4}-\d{2}-\d{2}$/.test(to)) { ev.push(to); ew.push(`i.due_date <= $${ev.length}`); }
    if (pid && isUuid(pid)) { ev.push(pid); ew.push(`u.project_id = $${ev.length}`); }
    if (unit) { ev.push(`%${unit.trim().toLowerCase()}%`); ew.push(`lower(u.unit_no) LIKE $${ev.length}`); }
    if (buyer) { ev.push(`%${buyer.trim().toLowerCase()}%`); ew.push(`lower(u.client_name) LIKE $${ev.length}`); }
    const exRows = await db.query(`
      SELECT i.id, i.seq, i.due_date, i.amount_egp, u.id AS unit_id, u.unit_no, u.client_name, u.client_phone, u.unit_price, p.name AS project_name,
             COALESCE((SELECT sum(r.amount_egp) FROM cash_receipts r WHERE r.ex_installment_id = i.id AND r.status = 'posted'), 0) AS paid,
             COALESCE((SELECT sum(r.amount_egp) FROM cash_receipts r WHERE r.ex_unit_id = u.id AND r.status = 'posted'), 0) AS unit_collected
        FROM ex_installments i JOIN ex_units u ON u.id = i.unit_id JOIN commission_projects p ON p.id = u.project_id
       WHERE ${ew.join(' AND ')} ORDER BY i.due_date LIMIT 2000`, ev);
    const exList = exRows.rows.map((x) => {
      const amount = Number(x.amount_egp), paid = Number(x.paid), due = String(x.due_date instanceof Date ? x.due_date.toISOString() : x.due_date).slice(0, 10);
      return { id: x.id, saleId: null, unitId: x.unit_id, seq: x.seq, kind: 'installment', projectName: x.project_name,
        unitNo: x.unit_no, buyerName: x.client_name, buyerPhone: canClient(a) ? x.client_phone : null, dueDate: due, amount, paid: r2(paid),
        remaining: r2(Math.max(0, amount - paid)), saleRemaining: r2(Number(x.unit_price) - Number(x.unit_collected)),
        status: lineStatus('active', amount, paid, due, t) };
    });
    let list: any[] = rows.rows.map((x) => {
      const amount = Number(x.amount_egp), paid = Number(x.paid), due = String(x.due_date).slice(0, 10);
      return { id: x.id, saleId: x.sale_id, seq: x.seq, kind: x.seq === 0 ? 'down_payment' : 'installment', projectName: x.project_name,
        unitNo: x.unit_no, buyerName: x.buyer_name, buyerPhone: canClient(a) ? x.buyer_phone : null, dueDate: due, amount, paid: r2(paid),
        remaining: r2(Math.max(0, amount - paid)), saleRemaining: x.sale_status === 'cancelled' ? 0 : r2(Number(x.total_price) - Number(x.sale_collected)),
        status: lineStatus(x.sale_status, amount, paid, due, t) };
    });
    list = [...list, ...exList].sort((x, y) => x.dueDate.localeCompare(y.dueDate) || String(x.buyerName).localeCompare(String(y.buyerName), 'ar'));
    const st = req.query.get('status');
    if (req.query.get('overdue') === '1') list = list.filter((x) => x.status === 'overdue');
    else if (st) list = list.filter((x) => x.status === st);
    else if (req.query.get('all') !== '1') list = list.filter((x) => x.status !== 'paid');
    const sum = (k: 'amount' | 'paid' | 'remaining') => r2(list.reduce((s, x) => s + x[k], 0));
    return ok({ currency: 'EGP', today: t, installments: list,
      totals: { amount: sum('amount'), paid: sum('paid'), remaining: sum('remaining'), overdue: r2(list.filter((x) => x.status === 'overdue').reduce((s, x) => s + x.remaining, 0)) } });
  });

  /** Collect money on one schedule line (reservation / down payment on line 0, installment on the others); partial is fine. */
  r.post('/sales/:id/collect', async (req) => {
    const a = await authenticate(db, req);
    if (!canManage(a)) throw forbidden();
    const b = obj(req.body);
    const lineId = typeof b.installmentId === 'string' ? b.installmentId : '';
    if (!isUuid(lineId)) throw invalid('Choose the installment', { field: 'installmentId' });
    const res = await db.tx(async (q) => {
      const s = await loadSale(q, req.params.id, true);
      if (s.status !== 'active') throw conflict('This sale was cancelled');
      const line = await one(q, `SELECT * FROM sale_installments WHERE id = $1 AND sale_id = $2`, [lineId, s.id]);
      if (!line) throw invalid('Choose an installment of this sale', { field: 'installmentId' });
      const kind = line.seq === 0 ? (b.kind === 'reservation' ? 'reservation' : 'down_payment') : 'installment';
      const p = await one(q, `SELECT name FROM commission_projects WHERE id = $1`, [s.project_id]);
      const input = parseReceipt({ ...b, kind, payerName: b.payerName ?? s.buyer_name, payerPhone: b.payerPhone ?? s.buyer_phone,
        purpose: `${p.name} — وحدة ${s.unit_no} — ${line.seq === 0 ? (kind === 'reservation' ? 'حجز' : 'مقدم') : `قسط ${line.seq}`}` }, a, clock());
      if (input.ref) {
        const dup = await priorByClientRef(q, 'cash_receipts', input.ref, a.id, (r) => r.sale_id === s.id && r.installment_id === line.id
          && r.kind === kind && r.cashbox === input.box && sameAmount(r.amount_egp, input.amount));
        if (dup) return { id: dup.id, duplicate: true };
      }
      const paid = await one(q, `SELECT COALESCE(sum(amount_egp), 0) AS s FROM cash_receipts WHERE installment_id = $1 AND status = 'posted'`, [line.id]);
      const left = cents(Number(line.amount_egp)) - cents(Number(paid.s));
      if (cents(input.amount) > left) {
        throw new AppError('unprocessable', `Only ${egp(Math.max(0, left))} is left on this installment`, { reason: 'over_collect', remaining: egp(Math.max(0, left)) });
      }
      return recordReceipt(q, a, { ...input, saleId: s.id, installmentId: line.id });
    });
    const receipt = await one(db, `${RECEIPT_SELECT} WHERE r.id = $1`, [res.id]);
    return ok({ receipt: shapeReceipt(receipt), duplicate: res.duplicate, ...(await saleDetails(db, req.params.id, a)) }, res.duplicate ? 200 : 201);
  });

  /** Cancel a sale (approved policy: full refund). Collections stay recorded; the remaining lines stop. */
  /**
   * F-05 (audit 2026-12-11): a cancelled sale's commission stops with it. A request still waiting → rejected; an
   * approved one not paid yet (no payout, not settled in a payroll sheet) → voided and its entitlements cancelled,
   * exactly as «إلغاء عمولة معتمدة» does. One already paid stays as it is (the money is out — its recovery is a
   * decision of the management), and the cancellation says so ('paid') in its audit and its answer.
   */
  async function stopSaleCommission(q: Q, a: { id: string }, s: any, reason: string): Promise<string | null> {
    if (!s.commission_request_id) return null;
    const x = await one(q, `SELECT * FROM commission_requests WHERE id = $1 FOR UPDATE`, [s.commission_request_id]);
    if (!x) return null;
    if (x.status === 'pending') {
      await q.query(`UPDATE commission_requests SET status = 'rejected', decided_by = $2, decided_at = now(), reject_reason = $3 WHERE id = $1`,
        [x.id, a.id, `البيعة اتلغت: ${reason}`]);
      await audit(q, a.id, 'commission.request.reject', 'commission_request', x.id, { status: 'pending' }, { status: 'rejected', reason: 'sale cancelled' });
      return 'rejected';
    }
    if (x.status !== 'approved') return x.status;
    const paid = await one(q, `SELECT 1 FROM commission_entitlements ce JOIN payouts po ON po.commission_entitlement_id = ce.id
                                WHERE ce.request_id = $1 AND po.status <> 'cancelled'`, [x.id]);
    const ents = (await q.query(`SELECT id, employee_id, period, status, included_at FROM commission_entitlements WHERE request_id = $1`, [x.id])).rows;
    if (paid || (await payrollCoverage(q, ents)).size) return 'paid';
    await q.query(`UPDATE commission_requests SET status = 'voided', voided_by = $2, voided_at = now(), void_reason = $3 WHERE id = $1`,
      [x.id, a.id, `البيعة اتلغت: ${reason}`]);
    await q.query(`UPDATE commission_entitlements SET status = 'cancelled', cancelled_at = now() WHERE request_id = $1 AND status = 'active'`, [x.id]);
    await audit(q, a.id, 'commission.request.void', 'commission_request', x.id, { status: 'approved' }, { status: 'voided', reason: 'sale cancelled' });
    return 'voided';
  }

  r.post('/sales/:id/cancel', async (req) => {
    const a = await authenticate(db, req);
    if (!has(a, 'sales.cancel')) throw forbidden();
    const reason = str(obj(req.body), 'reason', { min: 3, max: 500 })!;
    let commission: string | null = null;
    await db.tx(async (q) => {
      const s = await loadSale(q, req.params.id, true);
      if (s.status !== 'active') throw conflict('Already cancelled');
      await q.query(`UPDATE unit_sales SET status = 'cancelled', cancelled_by = $2, cancelled_at = now(), cancel_reason = $3 WHERE id = $1`, [s.id, a.id, reason]);
      const c = await one(q, `SELECT COALESCE(sum(amount_egp),0) AS s FROM cash_receipts WHERE sale_id = $1 AND status = 'posted'`, [s.id]);
      commission = await stopSaleCommission(q, a, s, reason);
      await audit(q, a.id, 'sales.cancel', 'unit_sale', s.id, { status: 'active' }, { status: 'cancelled', reason, refundDue: Number(c.s), commission });
    });
    return ok({ ...(await saleDetails(db, req.params.id, a)), commissionOnCancel: commission });
  });

  /** Pay back (part of) what was collected on a cancelled sale — a posted expense linked to the sale. */
  r.post('/sales/:id/refund', async (req) => {
    const a = await authenticate(db, req);
    if (!has(a, 'sales.cancel')) throw forbidden();
    const b = obj(req.body);
    const box = oneOf(b, 'cashbox', ['office', 'hr'] as const)!;
    if (box === 'office' ? !canOffice(a) : !canHrOperate(a)) throw forbidden();
    const amount = num(b, 'amount', { min: 0.01, max: 10_000_000_000 })!;
    const note = str(b, 'reason', { optional: true, max: 500 }) ?? '';
    await db.tx(async (q) => {
      const s = await loadSale(q, req.params.id, true);
      if (s.status !== 'cancelled') throw conflict('Cancel the sale first');
      const c = await one(q, `SELECT
          COALESCE((SELECT sum(amount_egp) FROM cash_receipts WHERE sale_id = $1 AND status = 'posted'),0) AS col,
          COALESCE((SELECT sum(amount_egp) FROM cash_expenses WHERE sale_id = $1 AND status = 'posted'),0) AS ref`, [s.id]);
      const left = cents(Number(c.col)) - cents(Number(c.ref));
      if (cents(amount) > left) throw new AppError('unprocessable', `Only ${egp(left)} is left to refund`, { reason: 'over_refund', remaining: egp(left) });
      const x = await one(q, `
        INSERT INTO cash_expenses (cashbox, amount_egp, category, reason, beneficiary, notes, occurred_at, recorded_by, status, approved_by, approved_at, sale_id)
        VALUES ($1,$2,'استرداد وحدة',$3,$4,$5,now(),$6,'posted',$6,now(),$7) RETURNING id`,
        [box, amount, `استرداد بيع وحدة ${s.unit_no}`, s.buyer_name, note, a.id, s.id]);
      await audit(q, a.id, 'sales.refund', 'unit_sale', s.id, undefined, { amount, cashbox: box, expenseId: x.id });
    });
    return ok(await saleDetails(db, req.params.id, a));
  });
};
