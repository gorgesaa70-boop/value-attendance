import { ok, type Module } from '../ctx.ts';
import { one, type Q } from '../db.ts';
import { AppError, conflict, forbidden, invalid, notFound } from '../http/errors.ts';
import { local } from '../lib/time.ts';
import { date, isUuid, num, obj, oneOf, str } from '../http/validate.ts';
import { audit, authenticate, has, type Actor, can } from '../auth/context.ts';
import { canHrOperate, canOffice, hrDesk, hrOperators } from './cash.ts';
import { applyProjectShares, legacyShares, readPartner, readShares, sharesOf, unitShares } from '../lib/commission-shares.ts';
import { holdersOf, notify } from './notify.ts';
import { leadForReservation, leadFromUnit } from './leads.ts';
import { readFileBytes, storeFile, withFile } from '../lib/files.ts';
import { sideRead, foreign, pinTo } from '../split/outbox.ts';
import { defineCommand } from '../split/commands.ts';
import { provisionNewProject } from './project-forms.ts';

/**
 * المشاريع الحصري — see db/migrations/040_exclusive_projects.sql for the rules.
 *  - السيلز: reserves a unit (حجز) and sends the contract terms (طلب تعاقد) / a cancel request.
 *  - المحاسب: records every payment (عربون / مقدم / قسط) into his cashbox — نقدي أو بنك — and pays back a
 *    cancelled reservation's deposit.
 *  - المالك / المدير العام: approves the contract and the cancel, moves the earned commission out of the owner's
 *    money (تحويل عمولة), and orders the owner's payouts (approved by the other owner, from the office cashbox).
 */
const r2 = (n: number) => Math.round(n * 100) / 100;
const n = (v: unknown) => Number(v ?? 0);
const ds = (v: unknown) => (v instanceof Date ? v.toISOString() : String(v ?? '')).slice(0, 10);
const SM_OF = `NULLIF(COALESCE(e.sales_manager_id, t.manager_id), e.id)`;
const METHODS = ['cash', 'bank_transfer', 'cheque', 'card', 'wallet'] as const;
const KIND_AR: Record<string, string> = { reservation: 'عربون حجز', down_payment: 'مقدم تعاقد', installment: 'قسط' };
const STATUS_AR: Record<string, string> = {
  reserving: 'مستني العربون', reserved: 'محجوز', contract_pending: 'مستني موافقة التعاقد', contracted: 'متعاقد',
  completed: 'مكتمل', cancel_pending: 'مستني موافقة الإلغاء', cancelled: 'ملغي',
};
const fmt = (v: number) => `${v.toLocaleString('en-US', { maximumFractionDigits: 2 })} جنيه`;

const canManage = (a: Actor) => canOffice(a);                       // المالك / المدير العام
/** شركات التسويق: the office, or whoever holds marketing.companies (129 — the administrative officer) */
const canManageCompanies = (a: Actor) => canManage(a) || has(a, 'marketing.companies');
const canReserve = (a: Actor) => has(a, 'exclusive.reserve') || canManage(a);
const canSeeAll = (a: Actor) => canManage(a) || canHrOperate(a);
/** the projects' money (owner's trust and dues, office / staff / marketing commission, statement) — on its own permission */
const canFinance = (a: Actor) => canManage(a) && can(a, 'exclusive.view_finance', 'cash.office');
/** the client's contact / identity details on the units he may see — on its own permission (was open before 066) */
const canClient = (a: Actor) => can(a, 'exclusive.view_client', null);
/** a salesperson works on his own units only while he still may reserve */
const ownUnit = (a: Actor, u: { sales_id: string }) => u.sales_id === a.id && canReserve(a);
// the projects' setup — a project's kind (حصري / تسويق), its developer: المالك / المدير العام and the accountant only
export const canSetup = (a: Actor) => canManage(a) || hrDesk(a);

function pct(b: Record<string, unknown>, k: string, def: number) {
  const v = num(b, k, { optional: true, min: 0, max: 100 });
  return v ?? def;
}

/** Every unit of the given projects with what was collected / refunded and how many installments are fully paid. */
async function loadUnits(q: Q, where: string, params: unknown[], allocate = true): Promise<any[]> {
  const rows = await q.query(`
    SELECT u.*, p.name AS project_name, p.owner_name, p.kind AS project_kind, s.full_name AS sales_name, cb.full_name AS contracted_by_name,
           p.developer_id, (SELECT d.name FROM developers d WHERE d.id = p.developer_id) AS developer_name, mk.name AS mk_name,
           COALESCE((SELECT sum(r.amount_egp) FROM cash_receipts r WHERE r.ex_unit_id = u.id AND r.status = 'posted'), 0) AS collected,
           COALESCE((SELECT sum(r.amount_egp) FROM cash_receipts r WHERE r.ex_unit_id = u.id AND r.status = 'posted' AND r.payment_method <> 'cash'), 0) AS collected_bank,
           COALESCE((SELECT sum(r.amount_egp) FROM cash_receipts r WHERE r.ex_unit_id = u.id AND r.status = 'posted' AND r.kind = 'reservation'), 0) AS deposit_paid,
           COALESCE((SELECT sum(r.amount_egp) FROM cash_receipts r WHERE r.ex_unit_id = u.id AND r.status = 'posted' AND r.kind = 'down_payment'), 0) AS contract_paid,
           COALESCE((SELECT sum(r.amount_egp) FROM cash_receipts r WHERE r.ex_unit_id = u.id AND r.status = 'posted' AND r.kind = 'installment'), 0) AS installments_paid,
           COALESCE((SELECT sum(r.amount_egp) FROM cash_receipts r WHERE r.ex_unit_id = u.id AND r.status = 'posted' AND r.kind IN ('reservation','down_payment')), 0) AS down_paid,
           COALESCE((SELECT sum(x.amount_egp) FROM cash_expenses x WHERE x.ex_unit_id = u.id AND x.ex_kind = 'refund' AND x.status = 'posted'), 0) AS refunded,
           COALESCE((SELECT sum(t.amount_egp) FROM ex_commission_transfers t WHERE t.unit_id = u.id), 0)
             + COALESCE((SELECT sum(r.amount_egp) FROM cash_receipts r WHERE r.commission_unit_id = u.id AND r.status = 'posted'), 0) AS commission_collected,
           COALESCE((SELECT sum(x.amount_egp) FROM ex_payments x WHERE x.unit_id = u.id AND x.status = 'pending'), 0) AS pending_money,
           (SELECT x.payment_method FROM ex_payments x WHERE x.unit_id = u.id AND x.kind = 'reservation' ORDER BY x.created_at LIMIT 1) AS deposit_method,
           (SELECT count(*) FROM ex_installments i WHERE i.unit_id = u.id)::int AS inst_total,
           (SELECT count(*) FROM ex_installments i WHERE i.unit_id = u.id AND i.amount_egp <=
              COALESCE((SELECT sum(r.amount_egp) FROM cash_receipts r WHERE r.ex_installment_id = i.id AND r.status = 'posted'), 0))::int AS inst_paid,
           (SELECT min(i.due_date) FROM ex_installments i WHERE i.unit_id = u.id AND i.amount_egp >
              COALESCE((SELECT sum(r.amount_egp) FROM cash_receipts r WHERE r.ex_installment_id = i.id AND r.status = 'posted'), 0)) AS next_due
      FROM ex_units u JOIN commission_projects p ON p.id = u.project_id JOIN employees s ON s.id = u.sales_id
      LEFT JOIN employees cb ON cb.id = u.contracted_by LEFT JOIN marketing_companies mk ON mk.id = u.mk_company_id
     WHERE ${where} ORDER BY u.created_at DESC`, params);
  // the 4-database split: the developer's logo (realestate) is display-only — read there and merged here (the money
  // above is all finance; the companies and projects are replicas)
  const devIds = [...new Set(rows.rows.map((u: any) => u.developer_id).filter(Boolean))];
  const logos = new Map((devIds.length ? (await sideRead(q, `SELECT developer_id, updated_at FROM developer_images
      WHERE kind = 'logo' AND developer_id = ANY($1::uuid[])`, [devIds])).rows : []).map((r: any) => [r.developer_id, r.updated_at]));
  for (const u of rows.rows as any[]) u.developer_logo_at = u.developer_id ? logos.get(u.developer_id) ?? null : null;
  const units = rows.rows.map(withCommission);
  // a commission moved to the office from the project's trust as a whole (not for one unit) pays the contracted units' commission,
  // the oldest contract first — so «متبقي» / the unit's receivable drop once it reached خزنة العمولات
  const pids = [...new Set(units.map((u) => u.project_id as string))];
  if (allocate && pids.length) {
    // over ALL the contracted units of these projects (a page may show one unit only)
    const all = await loadUnits(q, `u.project_id = ANY($1::uuid[]) AND u.status = 'contracted'`, [pids], false);
    const byId = new Map(units.map((u) => [u.id, u]));
    const loose = await q.query(`SELECT project_id, sum(amount_egp) AS s FROM ex_commission_transfers
                                  WHERE unit_id IS NULL AND project_id = ANY($1::uuid[]) GROUP BY 1`, [pids]);
    for (const l of loose.rows) {
      let left = n(l.s);
      const at = (v: unknown) => (v ? new Date(v as any).getTime() : 0);
      const mine = all.filter((u) => u.project_id === l.project_id && u.receivable > 0).sort((x, y) => at(x.contracted_at) - at(y.contracted_at));
      for (const f of mine) {
        if (left <= 0.001) break;
        const take = r2(Math.min(left, f.receivable));
        left = r2(left - take);
        const u = byId.get(f.id);
        if (u) {
          u.commissionCollected = r2(u.commissionCollected + take);
          u.receivable = r2(u.receivable - take);
        }
      }
    }
  }
  return units;
}

/** The office's commission on a unit: earned so far, still to come from installments, and potential (reserved only). */
function withCommission(u: any) {
  const price = n(u.unit_price), total = n(u.total_pct), contract = n(u.contract_pct);
  let earned = 0, upcoming = 0, potential = 0;
  if (u.status === 'contracted') {
    if (u.payment_type === 'cash') earned = price * total / 100;
    else {
      const instPart = Math.min(n(u.inst_paid) * n(u.installment_pct), Math.max(total - contract, 0));
      earned = price * (contract + instPart) / 100;
      upcoming = price * Math.max(total - contract - instPart, 0) / 100;
    }
  } else if (['reserving', 'reserved', 'contract_pending'].includes(u.status)) {
    potential = price * total / 100;
  }
  const completed = u.status === 'contracted' && n(u.collected) >= price;
  const contracted = u.status === 'contracted';
  // the commission's split (of the unit's total commission): السيلز / مدير السيلز / شركة التسويق / المكتب
  const staff = contracted ? r2(price * (n(u.sales_pct) + n(u.manager_pct)) / 100) : 0;
  // the marketing company of the lead's campaign + the project's marketing partner (115)
  const marketing = contracted ? r2(price * (n(u.mk_pct) + n(u.partner_pct)) / 100) : 0;
  const collected = r2(n(u.commission_collected));
  return { ...u, earned: r2(earned), upcoming: r2(upcoming), potential: r2(potential), completed, staff, marketing,
    commissionCollected: collected, receivable: r2(Math.max(earned - collected, 0)),
    office: contracted ? r2(price * Math.max(total - n(u.sales_pct) - n(u.manager_pct) - n(u.mk_pct) - n(u.partner_pct), 0) / 100) : 0 };
}

function shapeUnit(u: any, a: Actor) {
  const status = u.completed ? 'completed' : u.status;
  const mine = u.sales_id === a.id;
  return {
    id: u.id, refNo: Number(u.ref_no), leadId: u.lead_id ?? null, projectId: u.project_id, projectName: u.project_name, projectKind: u.project_kind, unitNo: u.unit_no,
    marketingCompanyId: u.mk_company_id, marketingCompanyName: u.mk_name, marketingPct: canSeeAll(a) ? n(u.mk_pct) : undefined,
    partnerPct: canSeeAll(a) ? n(u.partner_pct) : undefined, partnerCompanyId: canSeeAll(a) ? u.partner_company_id ?? null : undefined,
    expectedContractDate: u.expected_contract_date ? String(u.expected_contract_date instanceof Date ? u.expected_contract_date.toISOString() : u.expected_contract_date).slice(0, 10) : null,
    depositMethod: u.deposit_method ?? null,
    form: { unitType: u.unit_type, floor: u.floor, areaM2: u.area_m2 == null ? null : n(u.area_m2), activity: u.activity,
      maintenanceDeposit: n(u.maintenance_deposit), clientNationalId: canClient(a) ? u.client_national_id : null, clientAddress: canClient(a) ? u.client_address : null,
      plannedDownPayment: u.planned_down_payment == null ? null : n(u.planned_down_payment), downPaymentDue: isoDay(u.down_payment_due),
      plannedInstallments: u.planned_installments, plannedEveryMonths: u.planned_every_months ?? null, depositPaidOn: isoDay(u.deposit_paid_on), reservedOn: isoDay(u.created_at),
      netAreaM2: u.net_area_m2 == null ? null : n(u.net_area_m2), meterPrice: u.meter_price == null ? null : n(u.meter_price),
      maintenancePct: u.maintenance_pct == null ? null : n(u.maintenance_pct), plannedDownPct: u.planned_down_pct == null ? null : n(u.planned_down_pct),
      inventoryId: u.inventory_id ?? null,
      // كاش / تقسيط and the cash discount (111): with a discount unitPrice is the price after it, listPrice the one before
      plannedPaymentType: u.planned_payment_type ?? null, listPrice: u.list_price == null ? null : n(u.list_price),
      cashDiscountPct: u.cash_discount_pct == null ? null : n(u.cash_discount_pct), cashDiscountAmount: n(u.cash_discount_amount ?? 0) },
    developerId: u.developer_id ?? null, developerName: u.developer_name ?? null, developerLogoAt: u.developer_logo_at ?? null,
    clientName: u.client_name, clientPhone: canClient(a) ? u.client_phone : null, unitPrice: n(u.unit_price), depositAmount: n(u.deposit_amount),
    salesId: u.sales_id, salesName: u.sales_name, status, statusAr: STATUS_AR[status], notes: u.notes,
    ...(canSeeAll(a) ? { totalPct: n(u.total_pct), contractPct: n(u.contract_pct), managerPct: n(u.manager_pct) } : {}),
    salesPct: n(u.sales_pct),
    contract: u.payment_type ? {
      paymentType: u.payment_type, downPayment: n(u.down_payment), installmentsCount: u.installments_count, everyMonths: u.every_months,
      firstDueDate: u.first_due_date ? ds(u.first_due_date) : null, installmentPct: !canSeeAll(a) || u.installment_pct == null ? undefined : n(u.installment_pct),
      note: u.contract_note, requestedAt: u.contract_requested_at, approvedAt: u.contracted_at, approvedByName: u.contracted_by_name,
      rejectReason: u.reject_reason,
    } : null,
    cancelReason: u.cancel_reason,
    money: { collected: r2(n(u.collected)), bank: r2(n(u.collected_bank)), cash: r2(n(u.collected) - n(u.collected_bank)),
      depositPaid: r2(n(u.deposit_paid)), downPaid: r2(n(u.down_paid)), refunded: r2(n(u.refunded)),
      remaining: r2(Math.max(n(u.unit_price) - n(u.collected), 0)), pending: r2(n(u.pending_money)) },
    installments: { total: u.inst_total, paid: u.inst_paid, nextDue: u.next_due ? ds(u.next_due) : null },
    // the commission figures are المالك / المدير العام's view
    // potential (محتملة) at the reservation → receivable (واجبة التحصيل) at the contract → collected (تم التحصيل)
    commission: canFinance(a) ? { earned: u.earned, upcoming: u.upcoming, potential: u.potential, staff: u.staff,
      marketing: u.marketing, office: u.office, collected: u.commissionCollected, receivable: u.receivable } : undefined,
    myCommission: mine ? { amount: r2(n(u.unit_price) * n(u.sales_pct) / 100),
      state: u.status === 'contracted' ? 'earned' : u.status === 'cancelled' ? 'cancelled' : 'potential' } : undefined,
    createdAt: u.created_at,
    can: {
      viewClient: canClient(a),
      collect: (hrDesk(a) || canOffice(a)) && u.project_kind === 'exclusive' && u.status === 'contracted' && u.payment_type === 'installments',
      receive: (hrDesk(a) || canOffice(a)) && n(u.pending_money) > 0,
      requestContract: (ownUnit(a, u) || canManage(a)) && u.status === 'reserved',
      collectCommission: canFinance(a) && u.status === 'contracted' && u.receivable > 0,
      decideContract: canManage(a) && u.status === 'contract_pending' && !mine,
      requestCancel: (ownUnit(a, u) || canManage(a)) && ['reserving', 'reserved', 'contract_pending'].includes(u.status),
      decideCancel: canManage(a) && u.status === 'cancel_pending',
      // السيلز (or the management) edits the reservation / the contract's client details
      edit: (ownUnit(a, u) || canManage(a)) && ['reserving', 'reserved', 'contracted'].includes(u.status),
      // 2026-12-10 (owner): المسؤول الإداري / المحاسب (their cashbox) or المالك / المدير العام (the office's) pay it back
      refund: (hrDesk(a) || canOffice(a)) && u.status === 'cancelled' && n(u.collected) - n(u.refunded) > 0,
      // 2026-12-10 (owner): a reservation still waiting for its deposit (nothing collected) is deleted without an approval
      delete: (ownUnit(a, u) || canManage(a)) && u.status === 'reserving' && n(u.collected) <= 0,
    },
  };
}

/** A project's totals: units by status, the owner's money, the office's commission. */
async function projectStats(q: Q, projectIds: string[]) {
  const units = projectIds.length ? await loadUnits(q, 'u.project_id = ANY($1::uuid[])', [projectIds]) : [];
  const moves = projectIds.length ? await q.query(`
    SELECT p.id,
      COALESCE((SELECT sum(t.amount_egp) FROM ex_commission_transfers t WHERE t.project_id = p.id), 0) AS transferred,
      COALESCE((SELECT sum(x.amount_egp) FROM cash_expenses x WHERE x.ex_project_id = p.id AND x.ex_kind = 'owner_payout' AND x.status = 'posted'), 0) AS owner_paid,
      COALESCE((SELECT sum(x.amount_egp) FROM cash_expenses x WHERE x.ex_project_id = p.id AND x.ex_kind = 'owner_payout' AND x.status = 'pending_approval'), 0) AS owner_pending
      FROM commission_projects p WHERE p.id = ANY($1::uuid[])`, [projectIds]) : { rows: [] as any[] };
  const out: Record<string, any> = {};
  for (const id of projectIds) {
    const us = units.filter((u) => u.project_id === id);
    const m = moves.rows.find((x: any) => x.id === id) ?? {};
    const sum = (f: (u: any) => number) => r2(us.reduce((a, u) => a + f(u), 0));
    const collected = sum((u) => n(u.collected)), refunded = sum((u) => n(u.refunded));
    const earned = sum((u) => u.earned), transferred = r2(n(m.transferred)), ownerPaid = r2(n(m.owner_paid));
    const trust = r2(collected - refunded - transferred - ownerPaid);
    out[id] = {
      units: {
        reserved: us.filter((u) => ['reserving', 'reserved', 'contract_pending'].includes(u.status)).length,
        contracted: us.filter((u) => u.status === 'contracted' && !u.completed).length,
        completed: us.filter((u) => u.completed).length,
        cancelled: us.filter((u) => u.status === 'cancelled').length,
        total: us.length,
      },
      collected, bank: sum((u) => n(u.collected_bank)), refunded,
      commission: { earned, transferred, pending: r2(Math.max(earned - transferred, 0)), upcoming: sum((u) => u.upcoming),
        potential: sum((u) => u.potential), staff: sum((u) => u.staff), marketing: sum((u) => u.marketing), office: sum((u) => u.office) },
      owner: { inTrust: trust, paid: ownerPaid, pendingPayout: r2(n(m.owner_pending)),
        due: r2(Math.max(trust - Math.max(earned - transferred, 0), 0)) },
      sales: sum((u) => (u.status === 'contracted' ? n(u.unit_price) : 0)),
    };
  }
  return { stats: out, units };
}

/** «استمارة حجز وحدة» fields (all optional) from a request body → column values. */
/**
 * «حجز جديد» (111): كاش أو تقسيط, and for كاش a discount (a % of the price or an amount). [list] is the unit's whole
 * price; the unit is kept at the price after the discount ([net]) so every commission is reckoned on it.
 * Not sent → the unit's old choice stays (an edit that only touches other fields).
 */
export function cashDiscount(b: Record<string, unknown>, list: number, old?: any) {
  const raw = b.plannedPaymentType === undefined ? (old?.planned_payment_type ?? null) : b.plannedPaymentType;
  if (raw != null && raw !== '' && raw !== 'cash' && raw !== 'installments') throw invalid('اختار كاش أو تقسيط', { field: 'plannedPaymentType' });
  const type = (raw || null) as 'cash' | 'installments' | null;
  let pct: number | null = null;
  let amount = 0;
  if (type === 'cash') {
    const given = (k: string) => b[k] !== undefined && b[k] !== null && b[k] !== '';
    if (b.cashDiscountPct !== undefined || b.cashDiscountAmount !== undefined) {
      if (given('cashDiscountPct')) {
        pct = Number(b.cashDiscountPct);
        if (!Number.isFinite(pct) || pct < 0 || pct >= 100) throw invalid('نسبة خصم الكاش لازم تكون من 0 لأقل من 100', { field: 'cashDiscountPct' });
      } else if (given('cashDiscountAmount')) {
        amount = Number(b.cashDiscountAmount);
        if (!Number.isFinite(amount) || amount < 0) throw invalid('راجع مبلغ خصم الكاش', { field: 'cashDiscountAmount' });
      }
    } else if (old) {
      pct = old.cash_discount_pct == null ? null : n(old.cash_discount_pct);
      amount = pct == null ? n(old.cash_discount_amount ?? 0) : 0;
    }
    if (pct != null) amount = r2(list * pct / 100);
    amount = r2(amount);
    if (amount >= list) throw invalid('خصم الكاش لازم يكون أقل من سعر الوحدة', { field: pct != null ? 'cashDiscountPct' : 'cashDiscountAmount' });
  }
  return { type, pct, amount, list: amount > 0 ? list : null, net: r2(list - amount) };
}
async function saveCashDiscount(q: Q, id: string, c: ReturnType<typeof cashDiscount>) {
  await q.query(`UPDATE ex_units SET planned_payment_type = $2, list_price = $3, cash_discount_pct = $4, cash_discount_amount = $5 WHERE id = $1`,
    [id, c.type, c.list, c.pct, c.amount]);
}

function formFields(b: Record<string, unknown>, old?: any) {
  const s = (k: string, max: number) => (b[k] === undefined ? (old ? old[snake(k)] : '') : String(b[k] ?? '').trim().slice(0, max));
  const num0 = (k: string, min: number, max: number) => {
    if (b[k] === undefined || b[k] === null || b[k] === '') return b[k] === undefined && old ? old[snake(k)] : null;
    const v = Number(b[k]);
    if (!Number.isFinite(v) || v < min || v > max) throw invalid('راجع الرقم', { field: k });
    return v;
  };
  const d = (k: string) => {
    if (b[k] === undefined) return old ? old[snake(k)] : null;
    if (b[k] === null || b[k] === '') return null;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(b[k]))) throw invalid('راجع التاريخ', { field: k });
    return String(b[k]);
  };
  return {
    unit_type: s('unitType', 60), floor: s('floor', 60), area_m2: num0('areaM2', 0.0001, 1_000_000), activity: s('activity', 200),
    maintenance_deposit: num0('maintenanceDeposit', 0, 10_000_000_000) ?? 0, client_national_id: s('clientNationalId', 20),
    client_address: s('clientAddress', 300), planned_down_payment: num0('plannedDownPayment', 0, 10_000_000_000),
    down_payment_due: d('downPaymentDue'), planned_installments: num0('plannedInstallments', 0, 240), deposit_paid_on: d('depositPaidOn'),
    planned_every_months: num0('plannedEveryMonths', 1, 60),
    net_area_m2: num0('netAreaM2', 0.0001, 1_000_000), meter_price: num0('meterPrice', 0.01, 10_000_000_000),
    maintenance_pct: num0('maintenancePct', 0, 100), planned_down_pct: num0('plannedDownPct', 0, 100),
  };
}
const snake = (k: string) => ({ unitType: 'unit_type', floor: 'floor', areaM2: 'area_m2', activity: 'activity', maintenanceDeposit: 'maintenance_deposit',
  clientNationalId: 'client_national_id', clientAddress: 'client_address', plannedDownPayment: 'planned_down_payment',
  downPaymentDue: 'down_payment_due', plannedInstallments: 'planned_installments', plannedEveryMonths: 'planned_every_months', depositPaidOn: 'deposit_paid_on', netAreaM2: 'net_area_m2',
  meterPrice: 'meter_price', maintenancePct: 'maintenance_pct', plannedDownPct: 'planned_down_pct' } as Record<string, string>)[k] ?? k;
/** Saves the form; a maintenance deposit / agreed down payment given as a % of the unit's price becomes its amount. */
async function saveForm(q: Q, id: string, f: ReturnType<typeof formFields>, price?: number) {
  const pctOf = (pct: unknown) => (pct == null || price == null ? null : Math.round(price * Number(pct)) / 100);
  const maint = pctOf(f.maintenance_pct) ?? f.maintenance_deposit;
  const down = pctOf(f.planned_down_pct) ?? f.planned_down_payment;
  await q.query(`UPDATE ex_units SET unit_type = $2, floor = $3, area_m2 = $4, activity = $5, maintenance_deposit = $6, client_national_id = $7,
      client_address = $8, planned_down_payment = $9, down_payment_due = $10, planned_installments = $11, deposit_paid_on = $12,
      net_area_m2 = $13, meter_price = $14, maintenance_pct = $15, planned_down_pct = $16, planned_every_months = $17 WHERE id = $1`,
    [id, f.unit_type, f.floor, f.area_m2, f.activity, maint, f.client_national_id, f.client_address, down,
      f.down_payment_due, f.planned_installments, f.deposit_paid_on, f.net_area_m2, f.meter_price, f.maintenance_pct, f.planned_down_pct,
      f.planned_every_months == null ? null : Math.round(f.planned_every_months)]);
}
const isoDay = (v: unknown) => (v ? String(v instanceof Date ? v.toISOString() : v).slice(0, 10) : null);

function shapePayment(x: any) {
  return { id: x.id, refNo: Number(x.ref_no), unitId: x.unit_id, kind: x.kind, kindAr: x.kind === 'reservation' ? 'عربون الحجز' : 'مقدم التعاقد',
    amount: n(x.amount_egp), method: x.payment_method, methodAr: x.payment_method === 'cash' ? 'نقدي' : 'بنك', at: x.created_at,
    unitNo: x.unit_no, clientName: x.client_name, projectName: x.project_name, salesName: x.sales_name };
}

/** The developer a project belongs to: an existing one (developerId) or a new name (developerName) — created once. */
export async function resolveDeveloper(q: Q, a: Actor, b: Record<string, unknown>) {
  if (typeof b.developerId === 'string' && isUuid(b.developerId)) {
    const d = await one(q, `SELECT * FROM developers WHERE id = $1`, [b.developerId]);
    if (!d) throw invalid('اختار المطور', { field: 'developerId' });
    return d;
  }
  const name = typeof b.developerName === 'string' ? b.developerName.trim() : '';
  if (name.length < 2) return null;
  if (name.length > 120) throw invalid('اسم المطور طويل', { field: 'developerName' });
  const old = await one(q, `SELECT * FROM developers WHERE lower(trim(name)) = lower(trim($1))`, [name]);
  if (old) return old;
  const phone = typeof b.developerPhone === 'string' ? b.developerPhone.trim().slice(0, 30) : '';
  const d = await one(q, `INSERT INTO developers (name, phone, created_by) VALUES ($1,$2,$3) RETURNING *`, [name, phone, a.id]);
  await audit(q, a.id, 'developer.create', 'developer', d.id, undefined, d);
  return d;
}

/** the commission a unit's split is taken from: a حصري project's at the contract, a تسويق project's whole */
const contractPctOf = (p: any) => (p.kind === 'exclusive' ? p.contract_pct : p.total_pct);

function shapeProject(p: any, stats?: any, a?: Actor) {
  // the office's figures (its % / the owner) are المالك / المدير العام's; the sales team sees its own % only
  if (a && !canSeeAll(a)) {
    // the development company's name shows to the sales team too
    return { id: p.id, name: p.name, kind: p.kind, status: p.status, salesPct: n(p.sales_pct), salesShare: sharesOf(p).sales, createdAt: p.created_at, imageAt: p.image_at ?? null,
      developerName: p.developer_name ?? null };
  }
  return {
    id: p.id, name: p.name, kind: p.kind, status: p.status, ownerName: p.owner_name, ownerPhone: p.owner_phone,
    developerId: p.developer_id ?? null, developerName: p.developer_name ?? null,
    totalPct: n(p.total_pct), contractPct: n(p.contract_pct), installmentPct: n(p.installment_pct),
    salesPct: n(p.sales_pct), managerPct: n(p.manager_pct), companyPct: n(p.company_pct), marketingPct: n(p.marketing_pct),
    // 115: the split as shares of the commission (عند التعاقد in a حصري project, the whole in a تسويق one)
    salesShare: sharesOf(p).sales, managerShare: sharesOf(p).manager, mkCampaignShare: sharesOf(p).mkCampaign, mkPartnerShare: sharesOf(p).mkPartner,
    partnerCompanyId: p.partner_company_id ?? null, partnerCompanyName: p.partner_company_name ?? null,
    createdAt: p.created_at, stats, imageAt: p.image_at ?? null,
  };
}

/** Installments: (price − down payment) split evenly; the last one takes the rounding. */
export function schedule(price: number, down: number, count: number, every: number, first: string) {
  // F-11 (audit 2026-12-11): in whole piasters (as sales.ts buildSchedule) — 4.60 / 2 is 2.30 + 2.30, not 2.29 + 2.31
  const restC = Math.round((price - down) * 100);
  const eachC = Math.floor(restC / count);
  const each = eachC / 100;
  const out: { seq: number; due: string; amount: number }[] = [];
  const [y, m, d] = first.split('-').map(Number);
  for (let i = 0; i < count; i++) {
    const dt = new Date(Date.UTC(y, m - 1 + i * every, 1));
    const last = new Date(Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth() + 1, 0)).getUTCDate();
    dt.setUTCDate(Math.min(d, last));
    out.push({ seq: i + 1, due: dt.toISOString().slice(0, 10), amount: i === count - 1 ? (restC - eachC * (count - 1)) / 100 : each });
  }
  return out;
}

export const exclusiveModule: Module = (r, { db, clock }) => {
  const today = () => local(clock()).date;

  // ------------------------------------------------------------------ projects
  r.get('/exclusive/projects', async (req) => {
    const a = await authenticate(db, req);
    if (!canReserve(a) && !canSeeAll(a)) throw forbidden();
    const kind = req.query.get('kind') ?? 'exclusive';
    const kindSql = kind === 'all' ? 'true' : kind === 'marketing' ? `kind = 'marketing'` : `kind = 'exclusive'`;
    // 117: an archived project («حذف») is in no list; who sets projects up sees them apart (?archived=1) to restore one;
    // 118: a merged one is in neither
    const archived = req.query.get('archived') === '1' && canSetup(a);
    const rows = await db.query(`SELECT p.*, d.name AS developer_name, pi.updated_at AS image_at, pc.name AS partner_company_name FROM commission_projects p LEFT JOIN developers d ON d.id = p.developer_id LEFT JOIN marketing_companies pc ON pc.id = p.partner_company_id
                                  LEFT JOIN project_images pi ON pi.project_id = p.id
                                  WHERE ${kindSql.replace(/\bkind\b/g, 'p.kind')} AND p.status ${archived ? `= 'archived'` : `NOT IN ('archived', 'merged')`}
                                  ${canManage(a) ? '' : `AND p.status = 'active'`} ORDER BY p.status = 'active' DESC, p.created_at DESC`);
    const st = canFinance(a) ? (await projectStats(db, rows.rows.map((p) => p.id))).stats : {};
    return ok({ projects: rows.rows.map((p) => shapeProject(p, st[p.id], a)), canManage: canManage(a), canSetup: canSetup(a), canReserve: canReserve(a),
      canCollect: hrDesk(a) });
  });

  r.post('/exclusive/projects', async (req) => {
    const a = await authenticate(db, req);
    if (!canSetup(a)) throw forbidden();
    const b = obj(req.body);
    const name = str(b, 'name', { min: 2, max: 120 })!.trim();
    const kind = oneOf(b, 'kind', ['exclusive', 'marketing'] as const, true) ?? 'exclusive';
    let ownerName = (str(b, 'ownerName', { optional: true, max: 120 }) ?? '').trim();
    let ownerPhone = (str(b, 'ownerPhone', { optional: true, max: 30 }) ?? '').trim();
    // 115: a حصري project 5% (3% at the contract, 0.5% with each installment); a تسويق one 3% — the split in shares of it
    const total = pct(b, 'totalPct', kind === 'exclusive' ? 5 : 3), contract = pct(b, 'contractPct', 3), inst = pct(b, 'installmentPct', 0.5);
    const shares = readShares(legacyShares(b, kind === 'exclusive' ? contract : total));
    if (kind === 'exclusive' && contract > total) throw invalid('نسبة التعاقد مينفعش تكون أكبر من إجمالي العمولة', { field: 'contractPct' });
    const p = await db.tx(async (q) => {
      if (await one(q, `SELECT 1 FROM commission_projects WHERE lower(trim(name)) = lower(trim($1))`, [name])) {
        throw invalid('فيه مشروع بنفس الاسم', { field: 'name' });
      }
      // the developer (المالك / المطور) of the exclusive project
      const dev = await resolveDeveloper(q, a, { developerName: ownerName, developerPhone: ownerPhone, ...b });
      if (!dev) throw invalid('اختار المطور', { field: 'developerName' });
      ownerName = String(dev.owner_name ?? '').trim() || dev.name; ownerPhone = ownerPhone || dev.phone;
      const partner = await readPartner(q, b, null);
      if (kind === 'marketing') {
        const m0 = await one(q, `INSERT INTO commission_projects (name, total_pct, sales_pct, manager_pct, company_pct, created_by, kind, marketing_pct, developer_id)
          VALUES ($1,$2,0,0,$2,$3,'marketing',0,$4) RETURNING id`, [name, total, a.id, dev.id]);
        const m = await applyProjectShares(q, m0.id, shares, partner);
        await audit(q, a.id, 'exclusive.project.create', 'commission_project', m.id, undefined, m);
        return m;
      }
      const x0 = await one(q, `INSERT INTO commission_projects (name, total_pct, sales_pct, manager_pct, company_pct, created_by, kind,
          owner_name, owner_phone, contract_pct, installment_pct, marketing_pct, developer_id)
        VALUES ($1,$2,0,0,$2,$3,'exclusive',$4,$5,$6,$7,0,$8) RETURNING id`,
        [name, total, a.id, ownerName, ownerPhone, contract, inst, dev.id]);
      const x = await applyProjectShares(q, x0.id, shares, partner);
      await audit(q, a.id, 'exclusive.project.create', 'commission_project', x.id, undefined, x);
      return x;
    });
    // استمارات مشاريع: the new project's two default templates (once migration 107 is applied; never fails the creation)
    await provisionNewProject(db, p.id, a.id);
    return ok({ project: shapeProject(p) }, 201);
  });

  /** 2026-12-11 (owner): a project's name and its developer — either kind */
  r.patch('/exclusive/projects/:id/info', async (req) => {
    const a = await authenticate(db, req);
    if (!canSetup(a)) throw forbidden();
    if (!isUuid(req.params.id)) throw notFound();
    const b = obj(req.body);
    const p = await db.tx(async (q) => {
      await pinTo(q, 'realestate');   // the lock is the owner's row, not a copy
      const o = await one(q, `SELECT * FROM commission_projects WHERE id = $1 FOR UPDATE`, [req.params.id]);
      if (!o || o.status === 'merged') throw notFound();
      const name = b.name !== undefined ? str(b, 'name', { min: 2, max: 120 })!.trim() : o.name;
      if (name.toLowerCase() !== String(o.name).trim().toLowerCase()
          && await one(q, `SELECT 1 FROM commission_projects WHERE lower(trim(name)) = lower(trim($1)) AND id <> $2`, [name, o.id])) {
        throw invalid('فيه مشروع بنفس الاسم', { field: 'name' });
      }
      const dev = b.developerId !== undefined || b.developerName !== undefined ? await resolveDeveloper(q, a, b) : null;
      if ((b.developerId !== undefined || b.developerName !== undefined) && !dev) throw invalid('اختار المطور', { field: 'developerId' });
      const x = await one(q, `UPDATE commission_projects SET name = $2, developer_id = $3,
          owner_name = CASE WHEN kind = 'exclusive' AND $4::text IS NOT NULL THEN $4 ELSE owner_name END,
          owner_phone = CASE WHEN kind = 'exclusive' AND $5::text <> '' THEN $5 ELSE owner_phone END, updated_at = now() WHERE id = $1 RETURNING *`,
        [o.id, name, dev?.id ?? o.developer_id, dev ? (String(dev.owner_name ?? '').trim() || dev.name) : null, dev?.phone ?? '']);
      await audit(q, a.id, 'exclusive.project.info', 'commission_project', o.id, { name: o.name, developerId: o.developer_id },
        { name: x.name, developerId: x.developer_id });
      return x;
    });
    return ok({ project: shapeProject(p) });
  });

  /** a project with reservations, money or commission requests on it is never archived nor merged away (its accounts) */
  // split: a check of finance's money from the project's (realestate) transaction — read there, before deciding
  const inUse = async (q: Q, id: string) => ((await sideRead(q, `
      SELECT EXISTS (SELECT 1 FROM ex_units u WHERE u.project_id = $1 AND u.status <> 'cancelled')
          OR EXISTS (SELECT 1 FROM cash_receipts r LEFT JOIN ex_units u ON u.id = r.ex_unit_id WHERE r.project_id = $1 OR u.project_id = $1)
          OR EXISTS (SELECT 1 FROM cash_expenses x LEFT JOIN ex_units u ON u.id = x.ex_unit_id WHERE x.ex_project_id = $1 OR u.project_id = $1)
          OR EXISTS (SELECT 1 FROM ex_commission_transfers t WHERE t.project_id = $1)
          OR EXISTS (SELECT 1 FROM commission_requests c WHERE c.project_id = $1)
          OR EXISTS (SELECT 1 FROM unit_sales s WHERE s.project_id = $1) AS used`, [id])).rows[0])?.used === true;

  /**
   * «أرشفة» (the owner's «حذف», 2026-12-11): the project leaves every list and picker and stays in the records; undo:
   * true brings it back. Never for a project with reservations or money on it.
   */
  r.post('/exclusive/projects/:id/archive', async (req) => {
    const a = await authenticate(db, req);
    if (!canSetup(a)) throw forbidden();
    if (!isUuid(req.params.id)) throw notFound();
    const undo = obj(req.body).undo === true;
    const p = await db.tx(async (q) => {
      await pinTo(q, 'realestate');   // the lock is the owner's row, not a copy
      const o = await one(q, `SELECT * FROM commission_projects WHERE id = $1 FOR UPDATE`, [req.params.id]);
      if (!o) throw notFound();
      // 118: a merged project is gone (its contents are in the other one) — never archived nor brought back
      if (o.status === 'merged') throw notFound();
      // 2026-12-11 (owner): «حذف» refuses a project that has reservations — any, a cancelled one too — or money on it
      if (!undo && o.status !== 'archived' && (await inUse(q, o.id)
          || (await one(q, `SELECT EXISTS (SELECT 1 FROM ex_units u WHERE u.project_id = $1) AS x`, [o.id]))?.x)) {
        throw new AppError('conflict', 'المشروع ده عليه حجوزات — مايتحذفش', { reason: 'project_in_use' });
      }
      const status = undo ? (o.status === 'archived' ? 'active' : o.status) : 'archived';
      const x = await one(q, `UPDATE commission_projects SET status = $2, updated_at = now() WHERE id = $1 RETURNING *`, [o.id, status]);
      await audit(q, a.id, undo ? 'exclusive.project.restore' : 'exclusive.project.archive', 'commission_project', o.id, { status: o.status }, { status });
      return x;
    });
    return ok({ project: shapeProject(p) });
  });

  /**
   * «دمج» (owner 2026-12-11): a project — e.g. one adopted from Value Aqar — into another one that already exists. Its units
   * move (a unit number both have: the target keeps its own row, which takes the Value Aqar unit's data and link, so Value
   * Aqar's later changes keep coming to it), and so do its leads, campaigns, lead requests, deals, lead routing rules and
   * its Value Aqar link (the next sync lands in the target). The merged project is then archived (its cancelled
   * reservations stay with it, as history). Never a project with reservations or money on it.
   */
  r.post('/exclusive/projects/:id/merge', async (req) => {
    const a = await authenticate(db, req);
    if (!canSetup(a)) throw forbidden();
    if (!isUuid(req.params.id)) throw notFound();
    const into = str(obj(req.body), 'intoId', { min: 36, max: 36 })!;
    if (!isUuid(into) || into === req.params.id) throw invalid('اختار المشروع اللي هيتدمج فيه', { field: 'intoId' });
    const out = await db.tx(async (q) => {
      await pinTo(q, 'realestate');
      // the two locked in one order (never a deadlock between two merges)
      const rows = (await q.query(`SELECT * FROM commission_projects WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`, [[req.params.id, into]])).rows;
      const s0 = rows.find((x) => x.id === req.params.id), t = rows.find((x) => x.id === into);
      if (!s0) throw notFound();
      if (!t || t.status === 'archived' || t.status === 'merged') throw invalid('اختار المشروع اللي هيتدمج فيه', { field: 'intoId' });
      if (s0.status === 'merged') throw conflict('المشروع ده اتدمج قبل كده');
      if (s0.status === 'archived') throw conflict('المشروع ده محذوف (في المؤرشفة) — رجّعه الأول');
      if (await inUse(q, s0.id)) throw new AppError('conflict', 'المشروع ده عليه حجوزات أو فلوس — مايتدمجش', { reason: 'project_in_use' });
      const counts = { unitsMoved: 0, unitsJoined: 0, unitsKept: 0, leads: 0, campaigns: 0, requests: 0, deals: 0, routes: 0, valueAqar: 0 };
      const inv = (await q.query(`SELECT * FROM ex_inventory WHERE project_id = $1 ORDER BY created_at, id`, [s0.id])).rows;
      for (const u of inv) {
        const same = await one(q, `SELECT * FROM ex_inventory WHERE project_id = $1 AND lower(trim(unit_no)) = lower(trim($2)) FOR UPDATE`, [t.id, u.unit_no]);
        if (!same) {
          await q.query(`UPDATE ex_inventory SET project_id = $2 WHERE id = $1`, [u.id, t.id]);
          counts.unitsMoved++;
        } else if (u.external_ref && !same.external_ref) {
          // the same unit in both: the target's row takes Value Aqar's data and its link; the merged one's stops
          await q.query(`UPDATE ex_inventory SET external_ref = NULL, active = false WHERE id = $1`, [u.id]);
          await q.query(`UPDATE ex_inventory SET unit_type = $2, floor = $3, net_area_m2 = $4, area_m2 = $5, meter_price = $6, unit_price = $7,
              activity = $8, active = $9, external_ref = $10 WHERE id = $1`,
            [same.id, u.unit_type, u.floor, u.net_area_m2, u.area_m2, u.meter_price, u.unit_price, u.activity, u.active, u.external_ref]);
          counts.unitsJoined++;
        } else {
          await q.query(`UPDATE ex_inventory SET active = false WHERE id = $1`, [u.id]);
          counts.unitsKept++;
        }
      }
      // the crm rows (leads, campaigns and their split shares, requests, deals, routes) follow by a command: one
      // database here, in this transaction as before; split, right after this commit in crm (counted there first)
      const n = (await sideRead(q, `SELECT (SELECT count(*) FROM leads WHERE project_id = $1)::int AS leads,
          (SELECT count(*) FROM lead_campaigns WHERE project_id = $1)::int AS campaigns, (SELECT count(*) FROM lead_requests WHERE project_id = $1)::int AS requests,
          (SELECT count(*) FROM deals WHERE project_id = $1)::int AS deals, (SELECT count(*) FROM lead_routes WHERE project_id = $1)::int AS routes`, [s0.id])).rows[0];
      Object.assign(counts, { leads: n.leads, campaigns: n.campaigns, requests: n.requests, deals: n.deals, routes: n.routes });
      await projectMergedCrm(q, { from: s0.id, into: t.id });
      counts.valueAqar = (await q.query(`UPDATE partner_projects SET project_id = $2 WHERE project_id = $1`, [s0.id, t.id])).rowCount ?? 0;
      // 118: 'merged' — out of every list, «المؤرشفة» included; one «(اتدمج في …)» in its name, never two
      const base = String(s0.name).replace(/( \(اتدمج في [^()]*\))+$/u, '');
      const x = await one(q, `UPDATE commission_projects SET status = 'merged', name = left($2, 120), updated_at = now() WHERE id = $1 RETURNING *`,
        [s0.id, `${base} (اتدمج في ${t.name})`]);
      await audit(q, a.id, 'exclusive.project.merge', 'commission_project', s0.id, { name: s0.name, status: s0.status },
        { status: 'merged', into: t.id, intoName: t.name, ...counts });
      return { project: x, into: t, counts };
    });
    return ok({ project: shapeProject(out.project), into: shapeProject(out.into), counts: out.counts });
  });

  /**
   * 2026-12-08 (owner): a project added as «حصري» can be changed to «تسويق» (and back) — only while nothing was sold or
   * paid on it yet (no reservation / contract, no receipt, expense or commission transfer, no commission request or unit
   * sale): the money of a «حصري» project is the owner's trust in our safe, that of a «تسويق» one goes to the developer,
   * so a project with money already on it never changes kind.
   */
  r.post('/exclusive/projects/:id/kind', async (req) => {
    const a = await authenticate(db, req);
    if (!canSetup(a)) throw forbidden();
    if (!isUuid(req.params.id)) throw notFound();
    const kind = oneOf(obj(req.body), 'kind', ['exclusive', 'marketing'] as const)!;
    const p = await db.tx(async (q) => {
      await pinTo(q, 'realestate');   // the lock is the owner's row, not a copy
      const o = await one(q, `SELECT * FROM commission_projects WHERE id = $1 FOR UPDATE`, [req.params.id]);
      if (!o) throw notFound();
      if (o.kind === kind) return o;
      // split: finance's money, read there from the project's (realestate) transaction
      const used = (await sideRead(q, `
        SELECT EXISTS (SELECT 1 FROM ex_units u WHERE u.project_id = $1 AND u.status <> 'cancelled')
            OR EXISTS (SELECT 1 FROM cash_receipts r LEFT JOIN ex_units u ON u.id = r.ex_unit_id WHERE r.project_id = $1 OR u.project_id = $1)
            OR EXISTS (SELECT 1 FROM cash_expenses x LEFT JOIN ex_units u ON u.id = x.ex_unit_id WHERE x.ex_project_id = $1 OR u.project_id = $1)
            OR EXISTS (SELECT 1 FROM ex_commission_transfers t WHERE t.project_id = $1)
            OR EXISTS (SELECT 1 FROM commission_requests c WHERE c.project_id = $1)
            OR EXISTS (SELECT 1 FROM unit_sales s WHERE s.project_id = $1) AS used`, [o.id])).rows[0];
      if (used?.used) {
        throw new AppError('conflict', 'المشروع ده عليه حجوزات أو فلوس — نوعه مايتغيرش', { reason: 'project_in_use' });
      }
      // «حصري» needs its stages (عند التعاقد / مع كل قسط) and the owner: what it had, else the defaults of a new project
      const contract = kind === 'exclusive' ? (o.contract_pct === null ? Math.min(3, n(o.total_pct)) : n(o.contract_pct)) : o.contract_pct;
      const inst = kind === 'exclusive' ? (o.installment_pct === null ? 0.5 : n(o.installment_pct)) : o.installment_pct;
      const dev = o.developer_id ? await one(q, `SELECT name, owner_name, phone FROM developers WHERE id = $1`, [o.developer_id]) : null;
      const x = await one(q, `UPDATE commission_projects SET kind = $2, contract_pct = $3, installment_pct = $4,
          owner_name = COALESCE(owner_name, $5), owner_phone = COALESCE(owner_phone, $6), updated_at = now() WHERE id = $1 RETURNING *`,
        [o.id, kind, contract, inst, dev ? (String(dev.owner_name ?? '').trim() || dev.name) : null, dev?.phone ?? null]);
      await audit(q, a.id, 'exclusive.project.kind', 'commission_project', o.id, { kind: o.kind }, { kind });
      // the split's base changes with the kind (the contract's commission ↔ the whole): its % follow the same shares
      return (await applyProjectShares(q, x.id)) ?? x;
    });
    return ok({ project: shapeProject(p) });
  });

  r.patch('/exclusive/projects/:id', async (req) => {
    const a = await authenticate(db, req);
    if (!canSetup(a)) throw forbidden();
    if (!isUuid(req.params.id)) throw notFound();
    const b = obj(req.body);
    const p = await db.tx(async (q) => {
      await pinTo(q, 'realestate');   // the lock is the owner's row, not a copy
      const o = await one(q, `SELECT * FROM commission_projects WHERE id = $1 AND kind = 'exclusive' FOR UPDATE`, [req.params.id]);
      if (!o) throw notFound();
      const total = pct(b, 'totalPct', n(o.total_pct)), contract = pct(b, 'contractPct', n(o.contract_pct)), inst = pct(b, 'installmentPct', n(o.installment_pct));
      if (contract > total) throw invalid('نسبة التعاقد مينفعش تكون أكبر من إجمالي العمولة', { field: 'contractPct' });
      const shares = readShares(legacyShares(b, contract), sharesOf(o));
      const partner = await readPartner(q, b, o.partner_company_id ?? null);
      await q.query(`UPDATE commission_projects SET name = $2, owner_name = $3, owner_phone = $4,
          installment_pct = $5, status = $6, updated_at = now() WHERE id = $1`,
        [o.id, (str(b, 'name', { optional: true, min: 2, max: 120 }) ?? o.name).trim(), (str(b, 'ownerName', { optional: true, min: 2, max: 120 }) ?? o.owner_name).trim(),
          (str(b, 'ownerPhone', { optional: true, max: 30 }) ?? o.owner_phone).trim(), inst,
          oneOf(b, 'status', ['active', 'paused', 'closed'] as const, true) ?? o.status]);
      const x = await applyProjectShares(q, o.id, shares, partner, { total, contract });
      await audit(q, a.id, 'exclusive.project.update', 'commission_project', o.id, o, x);
      return x;
    });
    return ok({ project: shapeProject(p) });
  });

  /** One project: totals, its units and the owner's statement (كشف حساب المالك). */
  r.get('/exclusive/projects/:id', async (req) => {
    const a = await authenticate(db, req);
    if (!canReserve(a) && !canSeeAll(a)) throw forbidden();
    if (!isUuid(req.params.id)) throw notFound();
    const p = await one(db, `SELECT p.*, d.name AS developer_name, pi.updated_at AS image_at, pc.name AS partner_company_name FROM commission_projects p LEFT JOIN developers d ON d.id = p.developer_id LEFT JOIN marketing_companies pc ON pc.id = p.partner_company_id
                                  LEFT JOIN project_images pi ON pi.project_id = p.id
                              WHERE p.id = $1`, [req.params.id]);
    if (!p) throw notFound();
    const { stats, units } = await projectStats(db, [p.id]);
    const visible = canSeeAll(a) ? units : units.filter((u) => u.sales_id === a.id);
    let statement: unknown[] | undefined;
    if (canFinance(a)) {
      const st = await db.query(`
        SELECT * FROM (
          SELECT r.occurred_at AS at, 'in' AS dir, r.kind AS type, r.amount_egp AS amount, u.unit_no, r.payer_name AS who, r.payment_method AS method, r.ref_no
            FROM cash_receipts r JOIN ex_units u ON u.id = r.ex_unit_id WHERE u.project_id = $1 AND r.status = 'posted'
          UNION ALL
          SELECT COALESCE(x.approved_at, x.occurred_at), 'out', x.ex_kind, x.amount_egp, u.unit_no, x.beneficiary, NULL, x.ref_no
            FROM cash_expenses x LEFT JOIN ex_units u ON u.id = x.ex_unit_id
           WHERE (x.ex_project_id = $1 OR u.project_id = $1) AND x.status = 'posted'
          UNION ALL
          SELECT t.created_at, 'commission', 'commission_transfer', t.amount_egp, NULL, e.full_name, NULL, t.ref_no
            FROM ex_commission_transfers t JOIN employees e ON e.id = t.created_by WHERE t.project_id = $1
        ) s ORDER BY at DESC LIMIT 300`, [p.id]);
      const TYPE_AR: Record<string, string> = { ...KIND_AR, refund: 'رد عربون', owner_payout: 'صرف للمالك', commission_transfer: 'تحويل عمولة للمكتب' };
      statement = st.rows.map((x) => ({ at: x.at, dir: x.dir, type: x.type, typeAr: TYPE_AR[x.type] ?? x.type, amount: n(x.amount),
        unitNo: x.unit_no, who: x.who, method: x.method, refNo: Number(x.ref_no) }));
    }
    return ok({ project: shapeProject(p, canFinance(a) ? stats[p.id] : undefined, a), units: visible.map((u) => shapeUnit(u, a)), statement,
      can: { manage: canManage(a), finance: canFinance(a), client: canClient(a), reserve: canReserve(a) && p.status === 'active', collect: hrDesk(a) } });
  });

  /** تحويل عمولة: the earned commission leaves the owner's money (up to what was earned and not yet moved). */
  r.post('/exclusive/projects/:id/commission-transfer', async (req) => {
    const a = await authenticate(db, req);
    if (!canFinance(a)) throw forbidden();  // moves the owner's money — who sees it
    if (!isUuid(req.params.id)) throw notFound();
    const b = obj(req.body);
    const amount = num(b, 'amount', { min: 0.01, max: 100_000_000 })!;
    const note = (str(b, 'note', { optional: true, max: 500 }) ?? '').trim();
    const x = await db.tx(async (q) => {
      await pinTo(q, 'finance');
      const p = await one(q, `SELECT id FROM commission_projects WHERE id = $1 AND kind = 'exclusive' FOR UPDATE`, [req.params.id]);
      if (!p) throw notFound();
      const st = (await projectStats(q, [p.id])).stats[p.id];
      if (amount > st.commission.pending + 0.001) throw invalid(`العمولة اللي ممكن تتحوّل دلوقتي ${fmt(st.commission.pending)}`, { field: 'amount', max: st.commission.pending });
      if (amount > st.owner.inTrust + 0.001) throw invalid(`اللي في أمانة المشروع ${fmt(st.owner.inTrust)} بس`, { field: 'amount' });
      const t = await one(q, `INSERT INTO ex_commission_transfers (project_id, amount_egp, note, created_by, created_at) VALUES ($1,$2,$3,$4,$5) RETURNING *`, [p.id, amount, note, a.id, clock()]);
      await audit(q, a.id, 'exclusive.commission.transfer', 'commission_project', p.id, undefined, { amount, note });
      return t;
    });
    return ok({ transfer: { id: x.id, refNo: Number(x.ref_no), amount: n(x.amount_egp) } }, 201);
  });

  /** إذن صرف للمالك: from the office cashbox, approved by the other المالك / المدير العام. */
  r.post('/exclusive/projects/:id/owner-payout', async (req) => {
    const a = await authenticate(db, req);
    if (!canFinance(a)) throw forbidden();  // moves the owner's money — who sees it
    if (!isUuid(req.params.id)) throw notFound();
    const b = obj(req.body);
    const amount = num(b, 'amount', { min: 0.01, max: 100_000_000 })!;
    const note = (str(b, 'note', { optional: true, max: 500 }) ?? '').trim();
    const x = await db.tx(async (q) => {
      await pinTo(q, 'finance');
      const p = await one(q, `SELECT * FROM commission_projects WHERE id = $1 AND kind = 'exclusive' FOR UPDATE`, [req.params.id]);
      if (!p) throw notFound();
      const st = (await projectStats(q, [p.id])).stats[p.id];
      const free = r2(st.owner.due - st.owner.pendingPayout);
      if (amount > free + 0.001) throw invalid(`المتاح للمالك دلوقتي ${fmt(Math.max(free, 0))}`, { field: 'amount', max: free });
      const e = await one(q, `INSERT INTO cash_expenses (cashbox, amount_egp, category, reason, beneficiary, notes, occurred_at, recorded_by, status, ex_project_id, ex_kind)
          VALUES ('office',$1,'صرف لمالك العقار',$2,$3,$4,$7,$5,'pending_approval',$6,'owner_payout') RETURNING id, ref_no`,
        [amount, `${p.name}${note ? ' — ' + note : ''}`, p.owner_name, note, a.id, p.id, clock()]);
      await audit(q, a.id, 'exclusive.owner_payout.request', 'cash_expense', e.id, undefined, { projectId: p.id, amount, note });
      for (const m of await holdersOf(q, 'cash.office', [a.id])) {
        await notify(q, { to: m, type: 'cash_expense_awaiting', title: `إذن صرف لمالك ${p.name}: ${fmt(amount)}`, body: `مستني موافقتك — ${p.owner_name}`,
          entity: 'cash_expense', entityId: e.id, dedupeKey: `cash:expense:${e.id}:awaiting` });
      }
      return e;
    });
    return ok({ expense: { id: x.id, refNo: Number(x.ref_no), status: 'pending_approval' } }, 201);
  });

  // ------------------------------------------------------------------ units
  r.get('/exclusive/units', async (req) => {
    const a = await authenticate(db, req);
    if (!canReserve(a) && !canSeeAll(a)) throw forbidden();
    const pid = req.query.get('projectId');
    const conds = ['true'], params: unknown[] = [];
    if (pid && isUuid(pid)) { params.push(pid); conds.push(`u.project_id = $${params.length}`); }
    if (!canSeeAll(a) || req.query.get('mine') === '1') { params.push(a.id); conds.push(`u.sales_id = $${params.length}`); }
    const stage = req.query.get('stage');
    if (stage === 'reservation') conds.push(`u.status IN ('reserving','reserved','contract_pending','cancel_pending','cancelled')`);
    if (stage === 'contract') conds.push(`u.status = 'contracted'`);
    const kind = req.query.get('kind');
    if (kind === 'exclusive' || kind === 'marketing') { params.push(kind); conds.push(`p.kind = $${params.length}`); }
    const units = await loadUnits(db, conds.join(' AND '), params);
    return ok({ units: units.map((u) => shapeUnit(u, a)) });
  });

  r.get('/exclusive/units/:id', async (req) => {
    const a = await authenticate(db, req);
    if (!isUuid(req.params.id)) throw notFound();
    const [u] = await loadUnits(db, 'u.id = $1', [req.params.id]);
    if (!u || (!canSeeAll(a) && !ownUnit(a, u))) throw notFound();
    const inst = await db.query(`SELECT i.*, COALESCE((SELECT sum(r.amount_egp) FROM cash_receipts r WHERE r.ex_installment_id = i.id AND r.status = 'posted'), 0) AS paid
                                   FROM ex_installments i WHERE i.unit_id = $1 ORDER BY i.seq`, [u.id]);
    const rc = await db.query(`SELECT r.id, r.ref_no, r.kind, r.amount_egp, r.payment_method, r.occurred_at, r.ex_installment_id, rb.full_name AS by_name
                                 FROM cash_receipts r JOIN employees rb ON rb.id = r.recorded_by WHERE r.ex_unit_id = $1 AND r.status = 'posted' ORDER BY r.occurred_at`, [u.id]);
    const t = today();
    return ok({
      unit: shapeUnit(u, a),
      installments: inst.rows.map((i) => ({ id: i.id, seq: i.seq, dueDate: ds(i.due_date), amount: n(i.amount_egp), paid: n(i.paid),
        left: r2(Math.max(n(i.amount_egp) - n(i.paid), 0)), status: n(i.paid) >= n(i.amount_egp) ? 'paid' : ds(i.due_date) < t ? 'overdue' : 'due' })),
      receipts: rc.rows.map((x) => ({ id: x.id, receiptNo: `R-${String(x.ref_no).padStart(6, '0')}`, kind: x.kind, kindAr: KIND_AR[x.kind] ?? x.kind,
        amount: n(x.amount_egp), method: x.payment_method, at: x.occurred_at, installmentId: x.ex_installment_id, byName: x.by_name })),
      pendingPayments: (await db.query(`SELECT * FROM ex_payments WHERE unit_id = $1 AND status = 'pending' ORDER BY created_at`, [u.id])).rows.map(shapePayment),
      files: (await db.query(`SELECT f.id, f.kind, f.file_name, f.mime, f.size_bytes, f.created_at, f.by_id, e.full_name AS by_name
                                FROM ex_unit_files f LEFT JOIN employees e ON e.id = f.by_id WHERE f.unit_id = $1 ORDER BY f.kind, f.created_at`, [u.id]))
        .rows.map((f) => ({ id: f.id, kind: f.kind, fileName: f.file_name, mime: f.mime, size: f.size_bytes, at: f.created_at, byName: f.by_name,
          canDelete: f.by_id === a.id || canManage(a), canOpen: canClient(a) })),
    });
  });

  // ------------------------------------------------------------------ مستندات الوحدة (استمارة الحجز / عقد التعاقد — صورة أو PDF)
  const FILE_KINDS = ['reservation_form', 'contract'] as const;
  const MAX_UNIT_FILE = 3_000_000;
  const MAX_PER_KIND = 10;
  /** the unit, if this person may see its papers: its salesman, the office, HR */
  const unitForFiles = async (a: Actor, id: string) => {
    if (!isUuid(id)) throw notFound();
    const u = await one(db, `SELECT id, sales_id, unit_no FROM ex_units WHERE id = $1`, [id]);
    if (!u || (!canSeeAll(a) && !ownUnit(a, u))) throw notFound();
    return u;
  };

  r.post('/exclusive/units/:id/files', async (req) => {
    const a = await authenticate(db, req);
    const u = await unitForFiles(a, req.params.id);
    const b = obj(req.body);
    const kind = oneOf(b, 'kind', FILE_KINDS)!;
    const fileName = (str(b, 'fileName', { min: 1, max: 160 }) ?? '').trim() || 'file';
    const raw = String(b.data ?? '').replace(/^data:[^,]*,/, '');
    const buf = Buffer.from(raw, 'base64');
    if (!raw || buf.length < 10) throw invalid('الملف فاضي', { field: 'data' });
    if (buf.length > MAX_UNIT_FILE) throw invalid('الملف أكبر من 3 ميجا — صغّره وجرّب تاني', { field: 'data' });
    // only a photo or a PDF, by what the file really is (not by its name)
    const sig = buf.subarray(0, 12);
    const mime = sig.subarray(0, 4).toString('latin1') === '%PDF' ? 'application/pdf'
      : sig[0] === 0xff && sig[1] === 0xd8 ? 'image/jpeg'
      : sig.subarray(1, 4).toString('latin1') === 'PNG' ? 'image/png'
      : sig.subarray(0, 4).toString('latin1') === 'RIFF' && sig.subarray(8, 12).toString('latin1') === 'WEBP' ? 'image/webp' : null;
    if (!mime) throw invalid('ارفع صورة (JPG / PNG) أو ملف PDF', { field: 'data' });
    // the limit is checked again in the transaction; checked here too so nothing is stored for an upload that is refused
    if ((await one(db, `SELECT count(*)::int AS n FROM ex_unit_files WHERE unit_id = $1 AND kind = $2`, [u.id, kind])).n >= MAX_PER_KIND) {
      throw invalid(`أقصى ${MAX_PER_KIND} ملفات`, { field: 'data' });
    }
    const fileId = await storeFile(db, { category: 'unit_file', bytes: buf, mime, name: fileName, createdBy: a.id });
    const x = await db.tx(async (q) => {
      const n = await one(q, `SELECT count(*)::int AS n FROM ex_unit_files WHERE unit_id = $1 AND kind = $2`, [u.id, kind]);
      if (n.n >= MAX_PER_KIND) throw invalid(`أقصى ${MAX_PER_KIND} ملفات`, { field: 'data' });
      const f = await one(q, ...withFile(`INSERT INTO ex_unit_files (unit_id, kind, file_name, mime, size_bytes, data, by_id, created_at)
                              VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`, [u.id, kind, fileName, mime, buf.length, null, a.id, clock()], 'data', fileId));
      await audit(q, a.id, 'exclusive.unit.file', 'ex_unit', u.id, undefined, { kind, fileName, size: buf.length });
      return f;
    });
    return ok({ file: { id: x.id, kind, fileName, mime } }, 201);
  });

  r.get('/exclusive/units/:id/files/:fid', async (req) => {
    const a = await authenticate(db, req);
    const u = await unitForFiles(a, req.params.id);
    if (!isUuid(req.params.fid)) throw notFound();
    // the reservation form / contract carry the client's identity — with the client's details permission
    if (!canClient(a)) throw forbidden('مستندات العميل محتاجة صلاحية «بيانات العملاء»');
    const f = await one(db, `SELECT * FROM ex_unit_files WHERE id = $1 AND unit_id = $2`, [req.params.fid, u.id]);
    if (!f) throw notFound();
    return ok({ fileName: f.file_name, mime: f.mime, data: (await readFileBytes(db, f.data, f.data_file_id, 'unit_file')).toString('base64') });
  });

  r.post('/exclusive/units/:id/files/:fid/delete', async (req) => {
    const a = await authenticate(db, req);
    const u = await unitForFiles(a, req.params.id);
    if (!isUuid(req.params.fid)) throw notFound();
    const f = await one(db, `SELECT id, by_id, kind, file_name FROM ex_unit_files WHERE id = $1 AND unit_id = $2`, [req.params.fid, u.id]);
    if (!f) throw notFound();
    if (f.by_id !== a.id && !canManage(a)) throw forbidden('بيمسحه اللي رفعه أو المدير');
    await db.tx(async (q) => {
      await q.query(`DELETE FROM ex_unit_files WHERE id = $1`, [f.id]);
      await audit(q, a.id, 'exclusive.unit.file_deleted', 'ex_unit', u.id, { kind: f.kind, fileName: f.file_name }, undefined);
    });
    return ok({ ok: true });
  });

  /**
   * Money the sales flow brings (عربون الحجز / باقي مقدم التعاقد of an exclusive unit) waits as a pending payment:
   * the accountant and المالك / المدير العام are told, and one of them presses «تم استلام المبلغ».
   */
  /**
   * F4: what is still to collect of a unit's deposit / down payment — the ONE limit for both ways money comes in
   * («تم استلام المبلغ» on a request, and a receipt recorded directly). `u` is a loadUnits row (posted receipts only).
   */
  function leftToCollect(u: any, kind: 'reservation' | 'down_payment') {
    return kind === 'reservation' ? r2(n(u.deposit_amount) - n(u.deposit_paid)) : r2(n(u.down_payment) - n(u.down_paid));
  }

  /** once a kind is fully collected, the requests still waiting for it are closed (a request is not money; audited) */
  async function closeCollectedRequests(q: Q, a: Actor, unitId: string, kind: 'reservation' | 'down_payment') {
    const [u] = await loadUnits(q, 'u.id = $1', [unitId], false);
    if (leftToCollect(u, kind) > 0.009) return;
    const open = (await q.query(`UPDATE ex_payments SET status = 'cancelled' WHERE unit_id = $1 AND kind = $2 AND status = 'pending' RETURNING id`, [unitId, kind])).rows;
    for (const x of open) await audit(q, a.id, 'exclusive.payment.closed_collected', 'ex_payment', x.id, { status: 'pending' }, { status: 'cancelled', reason: 'collected' });
  }

  async function requestPayment(q: Q, a: Actor, u: any, projectName: string, kind: 'reservation' | 'down_payment', amount: number, method: string) {
    const x = await one(q, `INSERT INTO ex_payments (unit_id, kind, amount_egp, payment_method, requested_by, created_at) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [u.id, kind, amount, method, a.id, clock()]);
    await audit(q, a.id, 'exclusive.payment.request', 'ex_payment', x.id, undefined, { unitId: u.id, kind, amount, method });
    const to = new Set([...(await hrOperators(q)), ...(await holdersOf(q, 'cash.office', [a.id]))]);
    to.delete(a.id);
    const what = kind === 'reservation' ? 'حجز جديد' : 'تعاقد جديد';
    for (const m of to) {
      await notify(q, { to: m, type: 'exclusive_payment_pending', title: `${what} — اضغط «تم استلام المبلغ»: ${fmt(amount)}${method === 'cash' ? '' : ' (بنك)'}`,
        body: `${projectName} — وحدة ${u.unit_no} — ${u.client_name}`, entity: 'ex_unit', entityId: u.id, dedupeKey: `ex:payment:${x.id}` });
    }
    return x;
  }

  /**
   * تعاقد: the salesperson (or المالك / المدير العام) turns a reservation into a contract. The down payment (cash: the
   * whole price) of an exclusive unit goes into the cashbox, the installments are scheduled, the commission becomes
   * receivable; the staff commission is a request المالك / المدير العام approves (at once when he made the contract).
   */
  async function makeContract(q: Q, a: Actor, u: any, p: any, b: Record<string, unknown>) {
    if (!ownUnit(a, u) && !canManage(a)) throw forbidden();
    if (u.status === 'reserving') throw conflict('العربون لسه مستني تأكيد الاستلام من المحاسب / المدير');
    if (!['reserved', 'contract_pending'].includes(u.status)) throw conflict('الوحدة دي مش في مرحلة الحجز');
    const now = clock();
    const price = n(u.unit_price);
    const note = (str(b, 'note', { optional: true, max: 1000 }) ?? '').trim();
    const method = oneOf(b, 'paymentMethod', METHODS, true) ?? 'cash';
    let type: 'cash' | 'installments' = 'cash', down = 0, count = null, every = null, first = null, instPct: number | null = null;
    if (p.kind === 'exclusive') {
      type = oneOf(b, 'paymentType', ['cash', 'installments'] as const)!;
      down = num(b, 'downPayment', { min: 0, max: 10_000_000_000, optional: true }) ?? 0;
      if (down > price) throw invalid('المقدم أكبر من سعر الوحدة', { field: 'downPayment' });
      if (type === 'installments') {
        count = num(b, 'installmentsCount', { min: 1, max: 240, int: true })!;
        every = num(b, 'everyMonths', { min: 1, max: 12, int: true })!;
        first = date(b, 'firstDueDate')!;
        // the unit's own % (kept when it was reserved: a later change to the project is for new sales only)
        instPct = num(b, 'installmentPct', { optional: true, min: 0, max: 100 }) ?? n(u.installment_pct ?? p.installment_pct);
        if (down >= price) throw invalid('مفيش باقي للأقساط — اختار كاش', { field: 'downPayment' });
      } else {
        down = price; // كاش: the whole price
      }
      const depositPaid = n(u.deposit_amount); // the reservation's amount — fixed, it counts toward the down payment
      if (down < depositPaid) throw invalid(`المقدم لازم يكون أكبر من العربون (${fmt(depositPaid)})`, { field: 'downPayment' });
    }
    await q.query(`UPDATE ex_units SET status = 'contracted', payment_type = $2, down_payment = $3, installments_count = $4, every_months = $5,
        first_due_date = $6, installment_pct = $7, contract_note = $8, contract_requested_at = COALESCE(contract_requested_at, $9),
        contracted_by = $10, contracted_at = $9, reject_reason = NULL WHERE id = $1`,
      [u.id, type, down, count, every, first, instPct, note, now, a.id]);
    await leadFromUnit(q, u.id, 'contract', a.id, now);
    if (type === 'installments') {
      for (const i of schedule(price, down, count!, every!, first!)) {
        await q.query(`INSERT INTO ex_installments (unit_id, seq, due_date, amount_egp) VALUES ($1,$2,$3,$4)`, [u.id, i.seq, i.due, i.amount]);
      }
    }
    // the money of the contract (the deposit already in counts toward it)
    if (p.kind === 'exclusive') {
      const rest = r2(down - n(u.deposit_amount));
      if (rest > 0) await requestPayment(q, a, u, p.name, 'down_payment', rest, method);
    }
    // the staff commission (السيلز + مدير السيلز) — a normal commission request
    const live = await one(q, `SELECT * FROM commission_requests WHERE project_id = $1 AND lower(trim(unit_no)) = lower(trim($2))
                                  AND status IN ('pending','approved')`, [u.project_id, u.unit_no]);
    let crId = live?.id ?? null;
    if (!live) {
      const period = local(now).date.slice(0, 7) + '-01';
      const sm = await one(q, `SELECT m.id, m.status FROM employees e LEFT JOIN teams t ON t.id = e.team_id
                                 LEFT JOIN employees m ON m.id = ${SM_OF} WHERE e.id = $1`, [u.sales_id]);
      const smId = sm?.id && sm.status === 'active' ? sm.id : null;
      const sp = n(u.sales_pct), mp = smId ? n(u.manager_pct) : 0;
      const approveNow = a.id !== u.sales_id; // المالك / المدير العام made it: approved at once
      const cr = await one(q, `INSERT INTO commission_requests (project_id, employee_id, sales_manager_id, unit_no, price_per_m2, area_m2, unit_value,
          total_pct, sales_pct, manager_pct, company_pct, sales_amount, manager_amount, company_amount, note, status, period, decided_by, decided_at, ex_unit_id)
        VALUES ($1,$2,$3,$4,$5,1,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) RETURNING *`,
        [u.project_id, u.sales_id, smId, u.unit_no, price, n(u.total_pct), sp, mp, r2(n(u.total_pct) - sp - mp), r2(price * sp / 100), r2(price * mp / 100),
          r2(price * (n(u.total_pct) - sp - mp) / 100), p.kind === 'exclusive' ? 'تعاقد مشروع حصري' : 'تعاقد مشروع تسويق',
          approveNow ? 'approved' : 'pending', approveNow ? period : null, approveNow ? a.id : null, approveNow ? now : null, u.id]);
      if (approveNow) {
        if (n(cr.sales_amount) > 0) {
          await q.query(`INSERT INTO commission_entitlements (request_id, employee_id, role, amount_egp, period, included_at) VALUES ($1,$2,'sales',$3,$4,$5)`,
            [cr.id, u.sales_id, cr.sales_amount, period, now]);
        }
        if (smId && n(cr.manager_amount) > 0) {
          await q.query(`INSERT INTO commission_entitlements (request_id, employee_id, role, amount_egp, period, included_at) VALUES ($1,$2,'manager',$3,$4,$5)`,
            [cr.id, smId, cr.manager_amount, period, now]);
        }
      } else {
        for (const m of await holdersOf(q, 'commission.approve', [u.sales_id])) {
          await notify(q, { to: m, type: 'commission_request', title: `عمولة تعاقد مستنية اعتمادك: وحدة ${u.unit_no}`,
            body: `${p.name} — ${u.client_name}`, entity: 'commission_request', entityId: cr.id, dedupeKey: `commission:${cr.id}:new` });
        }
      }
      crId = cr.id;
    }
    await q.query(`UPDATE ex_units SET commission_request_id = $2 WHERE id = $1`, [u.id, crId]);
    await audit(q, a.id, 'exclusive.contract', 'ex_unit', u.id, undefined, { type, down, count, every, first, instPct, commissionRequestId: crId });
    const commission = r2(price * n(u.total_pct) / 100);
    for (const m of await holdersOf(q, 'cash.office', [a.id])) {
      await notify(q, { to: m, type: 'exclusive_contract', title: `تعاقد: ${p.name} — وحدة ${u.unit_no}`,
        body: `${u.client_name} — عمولة واجبة التحصيل ${fmt(commission)}`, entity: 'ex_unit', entityId: u.id, dedupeKey: `ex:${u.id}:contracted` });
    }
  }

  /**
   * One unit / one client per project: the unit number is never taken twice; a contract (تعاقد جديد) for a client or
   * a unit that already has an open reservation is refused — that reservation is the one to turn into the contract.
   */
  async function noDuplicate(q: Q, projectId: string, x: { unitNo: string; clientName: string; clientPhone: string; inventoryId?: string | null },
      exceptId: string | null, contract: boolean) {
    const others = (await q.query(`SELECT id, unit_no, client_name, client_phone, status, inventory_id FROM ex_units
                                    WHERE project_id = $1 AND status <> 'cancelled' AND ($2::uuid IS NULL OR id <> $2)`, [projectId, exceptId])).rows;
    const digits = (v: string) => String(v ?? '').replace(/\D/g, '').slice(-10);
    const same = (a: string, b: string) => String(a ?? '').trim().toLowerCase() === String(b ?? '').trim().toLowerCase();
    // the same unit: the same number, or a reservation made from the same unit of the project's list (renamed since)
    const hitUnit = (o: any) => same(o.unit_no, x.unitNo) || (!!x.inventoryId && o.inventory_id === x.inventoryId);
    if (others.some(hitUnit)) {
      const o = others.find(hitUnit)!;
      throw conflict(['contracted'].includes(o.status) ? 'الوحدة دي متعاقد عليها بالفعل في المشروع ده'
        : contract ? 'الوحدة دي عليها حجز — حوّل الحجز لتعاقد من صفحة الحجز' : 'الوحدة دي محجوزة بالفعل في المشروع ده');
    }
    if (!contract) return;
    const open = others.filter((o) => ['reserving', 'reserved', 'contract_pending', 'cancel_pending'].includes(o.status));
    const phone = digits(x.clientPhone);
    const hit = open.find((o) => same(o.client_name, x.clientName) || (phone.length >= 8 && digits(o.client_phone) === phone));
    if (hit) throw conflict(`العميل ده عليه حجز في المشروع ده (وحدة ${hit.unit_no}) — حوّل الحجز لتعاقد من صفحة الحجز`);
  }

  /**
   * حجز: the salesperson reserves a unit from «المبيعات». An exclusive unit's deposit goes into the cashbox at once;
   * a marketing unit holds no money of ours. With `contract` it is a direct contract (تعاقد جديد) in one go.
   * «مصدر العميل»: the office, or a marketing company paid by commission (the project's marketing %).
   */
  /** the marketing company a lead came through: its campaign's company, only when it is active and works by commission
   *  (a fixed-fee company, or no campaign → the office: no marketing commission) */
  async function leadMarketingCompany(q: Q, lead: { campaign_id?: string | null }) {
    if (!lead.campaign_id) return null;
    // the lead's campaign and its company are crm: read there (the sale's transaction is finance)
    return (await one(foreign(q), `SELECT m.* FROM lead_campaigns c JOIN marketing_companies m ON m.id = c.marketing_company_id
                           WHERE c.id = $1 AND m.status = 'active' AND m.kind = 'commission'`, [lead.campaign_id])) ?? null;
  }

  r.post('/exclusive/units', async (req) => {
    const a = await authenticate(db, req);
    if (!canReserve(a)) throw forbidden();
    const b = obj(req.body);
    const projectId = str(b, 'projectId', { min: 36, max: 36 })!;
    if (!isUuid(projectId)) throw invalid('اختار المشروع', { field: 'projectId' });
    const inventoryId = typeof b.inventoryId === 'string' && isUuid(b.inventoryId) ? b.inventoryId : null;
    const inv = inventoryId ? await one(db, `SELECT * FROM ex_inventory WHERE id = $1 AND project_id = $2 AND active`, [inventoryId, projectId]) : null;
    if (inventoryId && !inv) throw invalid('اختار وحدة من وحدات المشروع', { field: 'inventoryId' });
    if (inv?.external_state) {
      throw new AppError('conflict', inv.external_state === 'sold' ? 'الوحدة دي اتباعت على فاليو عقار' : 'الوحدة دي محجوزة على فاليو عقار',
        { reason: 'unit_taken_on_valueaqar' });
    }
    const unitNo = inv ? String(inv.unit_no) : str(b, 'unitNo', { min: 1, max: 60 })!.trim();
    const listPrice = num(b, 'unitPrice', { min: 1, max: 10_000_000_000 })!;
    // كاش بخصم: the unit is kept at the price after the cash discount — the commission is reckoned on it
    const cash = cashDiscount(b, listPrice);
    const price = cash.net;
    const notes = (str(b, 'notes', { optional: true, max: 1000 }) ?? '').trim();
    const method = oneOf(b, 'paymentMethod', METHODS, true) ?? 'cash';
    const salesId = canManage(a) && typeof b.salesId === 'string' && isUuid(b.salesId) ? b.salesId : a.id;
    const contract = b.contract && typeof b.contract === 'object' ? obj(b.contract) : null;
    // «التاريخ المتوقع للتعاقد»: the expected commission falls in that month
    const expected = contract ? null : date(b, 'expectedContractDate', true) ?? null;
    if (expected && expected < local(clock()).date) throw invalid('التاريخ المتوقع للتعاقد لازم يكون النهارده أو بعده', { field: 'expectedContractDate' });
    // the client is ALWAYS an existing lead (for every role — never typed by hand): its name and phone come from the lead
    const leadId = typeof b.leadId === 'string' && isUuid(b.leadId) ? b.leadId : null;
    if (!leadId) throw new AppError('validation_failed', 'اختار العميل من الليدز', { reason: 'lead_required', field: 'leadId' });
    const u = await db.tx(async (q) => {
      await pinTo(q, 'finance');
      // «حجز» from a lead: the lead's salesman reserves for him (the lead shows the reservation, its deposit, the contract)
      const lead = await leadForReservation(q, a, leadId);
      const clientName = String(lead.full_name ?? '').trim().slice(0, 120);
      const clientPhone = String(lead.phone ?? '').trim().slice(0, 30);
      if (clientName.length < 2) throw invalid('اسم العميل في الليد ناقص — كمّله من ملف العميل الأول', { field: 'leadId' });
      // «مصدر العميل» is automatic: the marketing company of the lead's campaign when it works by commission; else the office
      const mk = await leadMarketingCompany(q, lead);
      const mkId: string | null = mk?.id ?? null;
      const p = await one(q, `SELECT * FROM commission_projects WHERE id = $1 FOR SHARE`, [projectId]);
      if (!p || p.status !== 'active') throw invalid('المشروع ده مش بيستقبل حجوزات دلوقتي', { field: 'projectId' });
      const exclusive = p.kind === 'exclusive';
      const deposit = contract ? 0 : exclusive ? num(b, 'depositAmount', { min: 1, max: 10_000_000_000 }) ?? 0
        : num(b, 'depositAmount', { min: 0, max: 10_000_000_000, optional: true }) ?? 0;
      if (deposit > price) throw invalid('العربون أكبر من سعر الوحدة', { field: 'depositAmount' });
      await noDuplicate(q, p.id, { unitNo, clientName, clientPhone, inventoryId: inv?.id ?? null }, null, !!contract);
      // 115 (owner 2026-12-10): the split is a share of the commission — the project's shares, the lead channel's points,
      // the campaign's marketing company (by commission) and the project's marketing partner, frozen on the unit
      const sh = await unitShares(q, p, lead, mk);
      let mkPct = sh.mkPct;
      if (mk && canManage(a)) mkPct = num(b, 'marketingPct', { optional: true, min: 0, max: 100 }) ?? mkPct;
      if (sh.salesPct + sh.managerPct + mkPct + sh.partnerPct > n(contractPctOf(p)) + 0.00001) {
        throw invalid('نسب السيلز والمدير وشركات التسويق أكبر من العمولة', { field: 'marketingPct' });
      }
      // a marketing project earns its whole commission at the contract (no staging on installments)
      const contractPct = contractPctOf(p);
      const x = await one(q, `INSERT INTO ex_units (project_id, unit_no, client_name, client_phone, unit_price, deposit_amount, sales_id,
          total_pct, contract_pct, sales_pct, manager_pct, notes, mk_company_id, mk_pct, status, partner_company_id, partner_pct)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING *`,
        [p.id, unitNo, clientName, clientPhone, price, deposit, salesId, p.total_pct, contractPct, sh.salesPct, sh.managerPct, notes, mkId, mkPct,
          exclusive && deposit > 0 && !contract ? 'reserving' : 'reserved', sh.partnerCompanyId, sh.partnerPct]);
      if (expected) await q.query(`UPDATE ex_units SET expected_contract_date = $2 WHERE id = $1`, [x.id, expected]);
      // 2026-12-08: the project's commission per installment is kept on the unit too (with its other percentages): editing the
      // project's commissions later changes new sales only
      if (exclusive && p.installment_pct != null) await q.query(`UPDATE ex_units SET installment_pct = $2 WHERE id = $1`, [x.id, p.installment_pct]);
      await saveForm(q, x.id, formFields(b), price);
      await saveCashDiscount(q, x.id, cash);
      if (inv) await q.query(`UPDATE ex_units SET inventory_id = $2 WHERE id = $1`, [x.id, inv.id]);
      await q.query(`UPDATE ex_units SET lead_id = $2 WHERE id = $1`, [x.id, lead.id]);
      if (!contract) await leadFromUnit(q, x.id, 'reserved', a.id, clock()); // a direct contract tells the lead in makeContract
      await audit(q, a.id, 'exclusive.unit.reserve', 'ex_unit', x.id, undefined, x);
      // a direct contract: the deposit is part of its down payment (one pending payment for the whole of it)
      if (exclusive && deposit > 0 && !contract) await requestPayment(q, a, x, p.name, 'reservation', deposit, method);
      if (contract) await makeContract(q, a, x, p, { paymentMethod: method, ...contract });
      return x;
    });
    const [full] = await loadUnits(db, 'u.id = $1', [u.id]);
    return ok({ unit: shapeUnit(full, a) }, 201);
  });

  /** المحاسب records a payment (عربون / مقدم / قسط) into his cashbox — نقدي أو بنك. */
  r.post('/exclusive/units/:id/receipts', async (req) => {
    const a = await authenticate(db, req);
    if (!hrDesk(a) && !canOffice(a)) throw forbidden('تسجيل الفلوس من المحاسب أو المدير بس');
    if (!isUuid(req.params.id)) throw notFound();
    const b = obj(req.body);
    const box = hrDesk(a) ? 'hr' : 'office';
    const kind = oneOf(b, 'kind', ['reservation', 'down_payment', 'installment'] as const)!;
    let amount = num(b, 'amount', { min: 0.01, max: 10_000_000_000, optional: true }) ?? 0;
    const method = oneOf(b, 'paymentMethod', METHODS, true) ?? 'cash';
    const externalNo = (str(b, 'externalNo', { optional: true, max: 40 }) ?? '').trim() || null;
    const notes = (str(b, 'notes', { optional: true, max: 1000 }) ?? '').trim();
    // F4: the same form sent twice (a retry) gives the same receipt
    const clientRef = typeof b.clientRef === 'string' && b.clientRef ? b.clientRef : null;
    if (clientRef && !isUuid(clientRef)) throw invalid('clientRef must be a uuid', { field: 'clientRef' });
    // F4 idempotency: the retry check runs AFTER the unit's row lock, so two identical requests at the same time are
    // serialised — the second one finds the first one's receipt (cash_receipts.client_ref is UNIQUE in the database too)
    const sameRetry = async (q: Q) => {
      if (!clientRef) return null;
      const dup = await one(q, `SELECT id, ref_no, ex_unit_id, ex_installment_id, kind, amount_egp, recorded_by FROM cash_receipts WHERE client_ref = $1`, [clientRef]);
      if (!dup) return null;
      if (dup.recorded_by !== a.id) throw new AppError('conflict', 'رقم الطلب ده اتسجل لحركة تانية', { reason: 'client_ref_reused' });
      // the same form for this unit / payment kind → that receipt; the reference reused for something else → refused
      // … and, when the form named them, the same installment and the same amount
      const sentInst = typeof b.installmentId === 'string' && isUuid(b.installmentId) ? b.installmentId : null;
      if (dup.ex_unit_id !== req.params.id || dup.kind !== kind || (sentInst && dup.ex_installment_id !== sentInst)
          || (amount && Math.round(Number(dup.amount_egp) * 100) !== Math.round(amount * 100))) {
        throw new AppError('conflict', 'رقم الطلب ده اتسجل لحركة تانية', { reason: 'client_ref_reused' });
      }
      return { id: dup.id, ref_no: dup.ref_no, duplicate: true };
    };
    const run = () => db.tx(async (q) => {
      await pinTo(q, 'finance');
      const u0 = await one(q, `SELECT * FROM ex_units WHERE id = $1 FOR UPDATE`, [req.params.id]);
      if (!u0) throw notFound();
      const again = await sameRetry(q);
      if (again) return again;
      const [u] = await loadUnits(q, 'u.id = $1', [u0.id]);
      const p = await one(q, `SELECT name, kind FROM commission_projects WHERE id = $1`, [u.project_id]);
      // F4: a marketing (broker) project's unit holds no money of ours — its client pays the developer
      if (p.kind !== 'exclusive') throw new AppError('conflict', 'ده مشروع تسويق — فلوس العميل بتروح للمطور مش لخزنتنا', { reason: 'not_exclusive' });
      let instId: string | null = null;
      if (kind !== 'installment' && !amount) throw invalid('اكتب المبلغ', { field: 'amount' });
      if (kind === 'reservation') {
        if (!['reserving', 'reserved', 'contract_pending'].includes(u.status)) throw conflict('الوحدة دي عدّت مرحلة الحجز');
        const due = leftToCollect(u, 'reservation');
        if (amount > due + 0.001) throw invalid(`الباقي من العربون ${fmt(Math.max(due, 0))}`, { field: 'amount', max: Math.max(due, 0), reason: 'over_collect' });
      } else if (kind === 'down_payment') {
        if (!['contract_pending', 'contracted'].includes(u.status)) throw conflict('ابعت طلب التعاقد الأول');
        const due = leftToCollect(u, 'down_payment');
        if (amount > due + 0.001) throw invalid(`الباقي من المقدم ${fmt(Math.max(due, 0))}`, { field: 'amount', max: due });
      } else {
        if (u.status !== 'contracted' || u.payment_type !== 'installments') throw conflict('الوحدة دي مفيهاش أقساط');
        const iid = typeof b.installmentId === 'string' && isUuid(b.installmentId) ? b.installmentId : null;
        const i = iid ? await one(q, `SELECT i.*, COALESCE((SELECT sum(r.amount_egp) FROM cash_receipts r WHERE r.ex_installment_id = i.id AND r.status = 'posted'), 0) AS paid
                                         FROM ex_installments i WHERE i.id = $1 AND i.unit_id = $2`, [iid, u.id])
          : await one(q, `SELECT i.*, COALESCE((SELECT sum(r.amount_egp) FROM cash_receipts r WHERE r.ex_installment_id = i.id AND r.status = 'posted'), 0) AS paid
                            FROM ex_installments i WHERE i.unit_id = $1 AND i.amount_egp > COALESCE((SELECT sum(r.amount_egp) FROM cash_receipts r WHERE r.ex_installment_id = i.id AND r.status = 'posted'), 0)
                           ORDER BY i.seq LIMIT 1`, [u.id]);
        if (!i) throw invalid('اختار القسط', { field: 'installmentId' });
        const left = r2(n(i.amount_egp) - n(i.paid));
        if (!amount) amount = left; // «تم استلام القسط»: the installment's amount, nobody types it
        if (amount > left + 0.001) throw invalid(`الباقي من القسط ${i.seq} هو ${fmt(left)}`, { field: 'amount', max: left });
        instId = i.id;
      }
      if (externalNo && await one(q, `SELECT 1 FROM cash_receipts WHERE lower(trim(external_no)) = lower(trim($1))`, [externalNo])) {
        throw conflict('رقم الإيصال ده اتسجل قبل كده');
      }
      const rc = await one(q, `INSERT INTO cash_receipts (kind, amount_egp, cashbox, actual_recipient_id, payer_name, payer_phone, purpose, payment_method,
          external_no, notes, occurred_at, recorded_by, ex_unit_id, ex_installment_id, client_ref)
        VALUES ($1,$2,$13,$3,$4,$5,$6,$7,$8,$9,$12,$3,$10,$11,$14) RETURNING id, ref_no`,
        [kind, amount, a.id, u.client_name, u.client_phone, `${KIND_AR[kind]} — ${p.name} — وحدة ${u.unit_no}`, method, externalNo, notes, u.id, instId, clock(), box, clientRef]);
      if (kind !== 'installment') await closeCollectedRequests(q, a, u.id, kind);
      if (kind === 'reservation' && u.status === 'reserving') {
        await q.query(`UPDATE ex_units SET status = 'reserved' WHERE id = $1`, [u.id]);
        await leadFromUnit(q, u.id, 'deposit', a.id, clock());
      }
      await audit(q, a.id, 'exclusive.receipt', 'cash_receipt', rc.id, undefined, { unitId: u.id, kind, amount, method, installmentId: instId });
      await notify(q, { to: u.sales_id, type: 'exclusive_payment', title: `اتسجل ${KIND_AR[kind]}: ${fmt(amount)}`,
        body: `${p.name} — وحدة ${u.unit_no} — ${u.client_name}`, entity: 'ex_unit', entityId: u.id, dedupeKey: `ex:receipt:${rc.id}` });
      return { ...rc, duplicate: false };
    });
    let out: { id: string; ref_no: unknown; duplicate: boolean };
    try {
      out = await run();
    } catch (e: any) {
      // backstop: the database's UNIQUE(client_ref) refused a twin that slipped past — answer with the receipt that exists
      if (e?.code !== '23505' || !clientRef) throw e;
      const again = await db.tx((q) => sameRetry(q));
      if (!again) throw e;
      out = again;
    }
    return ok({ receipt: { id: out.id, receiptNo: `R-${String(out.ref_no).padStart(6, '0')}` }, duplicate: out.duplicate }, out.duplicate ? 200 : 201);
  });

  /**
   * تعديل: the salesperson (or the management) edits his reservation — unit, client, price, expected contract date,
   * client source, and the deposit while it still waits for «تم استلام المبلغ». After the contract only the client's
   * details and the notes (the money and the installments are fixed).
   */
  r.patch('/exclusive/units/:id', async (req) => {
    const a = await authenticate(db, req);
    if (!isUuid(req.params.id)) throw notFound();
    const b = obj(req.body);
    // who may not see the client's contact / identity details can't overwrite them either (the screen sends them blank)
    if (!canClient(a)) { delete b.clientPhone; delete b.clientNationalId; delete b.clientAddress; }
    await db.tx(async (q) => {
      await pinTo(q, 'finance');
      const u = await one(q, `SELECT * FROM ex_units WHERE id = $1 FOR UPDATE`, [req.params.id]);
      if (!u) throw notFound();
      if (!ownUnit(a, u) && !canManage(a)) throw forbidden();
      if (!['reserving', 'reserved', 'contracted'].includes(u.status)) throw conflict('الوحدة دي مش بتتعدّل دلوقتي');
      const p = await one(q, `SELECT * FROM commission_projects WHERE id = $1`, [u.project_id]);
      // a unit of a lead keeps the lead's client and its automatic «مصدر العميل» (never typed / picked by hand)
      if (u.lead_id) { delete b.clientName; delete b.clientPhone; delete b.marketingCompanyId; }
      const clientName = (str(b, 'clientName', { optional: true, min: 2, max: 120 }) ?? u.client_name).trim();
      const clientPhone = (str(b, 'clientPhone', { optional: true, max: 30 }) ?? u.client_phone).trim();
      const notes = (str(b, 'notes', { optional: true, max: 1000 }) ?? u.notes).trim();
      const contracted = u.status === 'contracted';
      let unitNo = u.unit_no, price = n(u.unit_price), expected = u.expected_contract_date, mkId = u.mk_company_id, mkPct = n(u.mk_pct), deposit = n(u.deposit_amount);
      let cash: ReturnType<typeof cashDiscount> | null = null;
      if (!contracted) {
        unitNo = (str(b, 'unitNo', { optional: true, min: 1, max: 60 }) ?? u.unit_no).trim();
        // the screen sends the whole price (before a cash discount); the unit keeps the price after it
        const list = num(b, 'unitPrice', { optional: true, min: 1, max: 10_000_000_000 }) ?? (u.list_price == null ? price : n(u.list_price));
        cash = cashDiscount(b, list, u);
        price = cash.net;
        if (b.expectedContractDate !== undefined) expected = date(b, 'expectedContractDate', true) ?? null;
        if (b.marketingCompanyId !== undefined) {
          mkId = typeof b.marketingCompanyId === 'string' && isUuid(b.marketingCompanyId) ? b.marketingCompanyId : null;
          mkPct = 0;
          if (mkId) {
            const mk = await one(q, `SELECT * FROM marketing_companies WHERE id = $1 AND status = 'active' AND kind = 'commission'`, [mkId]);
            if (!mk) throw invalid('اختار شركة التسويق', { field: 'marketingCompanyId' });
            mkPct = Math.round(n(u.contract_pct) * sharesOf(p).mkCampaign / 100 * 10_000) / 10_000;
          }
        }
        if (b.depositAmount !== undefined && p.kind === 'exclusive') {
          const pend = await one(q, `SELECT * FROM ex_payments WHERE unit_id = $1 AND kind = 'reservation' AND status = 'pending' FOR UPDATE`, [u.id]);
          const d = num(b, 'depositAmount', { min: 1, max: 10_000_000_000 })!;
          if (d !== deposit) {
            if (!pend) throw conflict('العربون اتأكد استلامه — مايتغيرش');
            await q.query(`UPDATE ex_payments SET amount_egp = $2 WHERE id = $1`, [pend.id, d]);
            deposit = d;
          }
        }
        if (deposit > price) throw invalid('العربون أكبر من سعر الوحدة', { field: 'depositAmount' });
      }
      await noDuplicate(q, u.project_id, { unitNo, clientName, clientPhone }, u.id, false);
      await q.query(`UPDATE ex_units SET unit_no = $2, client_name = $3, client_phone = $4, unit_price = $5, deposit_amount = $6, notes = $7,
          expected_contract_date = $8, mk_company_id = $9, mk_pct = $10, contract_note = CASE WHEN $11::text IS NULL THEN contract_note ELSE $11 END
        WHERE id = $1`,
        [u.id, unitNo, clientName, clientPhone, price, deposit, notes, expected, mkId, mkPct,
          contracted ? (str(b, 'contractNote', { optional: true, max: 1000 }) ?? null) : null]);
      await saveForm(q, u.id, formFields(b, u), price);
      if (cash) await saveCashDiscount(q, u.id, cash);
      await audit(q, a.id, 'exclusive.unit.edit', 'ex_unit', u.id,
        { unitNo: u.unit_no, clientName: u.client_name, clientPhone: u.client_phone, price: n(u.unit_price), deposit: n(u.deposit_amount) },
        { unitNo, clientName, clientPhone, price, deposit });
    });
    const [full] = await loadUnits(db, 'u.id = $1', [req.params.id]);
    return ok({ unit: shapeUnit(full, a) });
  });

  /** تعاقد: the salesperson turns his reservation into a contract (see makeContract). */
  r.post('/exclusive/units/:id/contract', async (req) => {
    const a = await authenticate(db, req);
    if (!isUuid(req.params.id)) throw notFound();
    const b = obj(req.body);
    await db.tx(async (q) => {
      await pinTo(q, 'finance');
      const u = await one(q, `SELECT * FROM ex_units WHERE id = $1 FOR UPDATE`, [req.params.id]);
      if (!u) throw notFound();
      const p = await one(q, `SELECT * FROM commission_projects WHERE id = $1`, [u.project_id]);
      await makeContract(q, a, u, p, b);
    });
    const [full] = await loadUnits(db, 'u.id = $1', [req.params.id]);
    return ok({ unit: shapeUnit(full, a) });
  });

  /**
   * تم التحصيل: المالك / المدير العام marks a contracted unit's commission collected → it enters the commissions.
   * Exclusive: it moves out of the owner's money (up to what the unit earned). Marketing: the developer's payment
   * (نقدي في خزنة المكتب أو بنك).
   */
  r.post('/exclusive/units/:id/commission-collected', async (req) => {
    const a = await authenticate(db, req);
    if (!canFinance(a)) throw forbidden();  // the company's commission income — who sees it
    if (!isUuid(req.params.id)) throw notFound();
    const b = obj(req.body);
    const out = await db.tx(async (q) => {
      await pinTo(q, 'finance');
      const u0 = await one(q, `SELECT id, project_id FROM ex_units WHERE id = $1 FOR UPDATE`, [req.params.id]);
      if (!u0) throw notFound();
      const p = await one(q, `SELECT * FROM commission_projects WHERE id = $1 FOR UPDATE`, [u0.project_id]);
      const [u] = await loadUnits(q, 'u.id = $1', [u0.id]);
      if (u.status !== 'contracted') throw conflict('العمولة بتتحصّل بعد التعاقد');
      let amount = num(b, 'amount', { optional: true, min: 0.01, max: 10_000_000_000 }) ?? u.receivable;
      if (amount <= 0 || amount > u.receivable + 0.001) throw invalid(`العمولة الواجبة التحصيل ${fmt(u.receivable)}`, { field: 'amount', max: u.receivable });
      const note = (str(b, 'note', { optional: true, max: 500 }) ?? '').trim();
      if (p.kind === 'exclusive') {
        const st = (await projectStats(q, [p.id])).stats[p.id];
        // nobody types it: what the unit earned, as far as the owner's money holds
        if (b.amount === undefined) amount = r2(Math.min(amount, st.owner.inTrust));
        if (amount <= 0) throw invalid('أمانة المشروع فاضية — استنى تأكيد استلام الفلوس', { field: 'amount' });
        if (amount > st.owner.inTrust + 0.001) throw invalid(`اللي في أمانة المشروع ${fmt(st.owner.inTrust)} بس`, { field: 'amount' });
        const t = await one(q, `INSERT INTO ex_commission_transfers (project_id, unit_id, amount_egp, note, created_by, created_at) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id, ref_no`,
          [p.id, u.id, amount, note || `وحدة ${u.unit_no}`, a.id, clock()]);
        await audit(q, a.id, 'exclusive.commission.collected', 'ex_unit', u.id, undefined, { amount, transferId: t.id });
        return t;
      }
      const method = oneOf(b, 'paymentMethod', METHODS, true) ?? 'bank_transfer';
      const rc = await one(q, `INSERT INTO cash_receipts (kind, amount_egp, cashbox, actual_recipient_id, payer_name, purpose, payment_method, notes,
          occurred_at, recorded_by, project_id, commission_unit_id)
        VALUES ('commission',$1,'office',$2,$3,$4,$5,$6,$7,$2,$8,$9) RETURNING id, ref_no`,
        [amount, a.id, p.name, `عمولة ${p.name} — وحدة ${u.unit_no}`, method, note, clock(), p.id, u.id]);
      await audit(q, a.id, 'exclusive.commission.collected', 'ex_unit', u.id, undefined, { amount, receiptId: rc.id, method });
      return rc;
    });
    const [full] = await loadUnits(db, 'u.id = $1', [req.params.id]);
    return ok({ unit: shapeUnit(full, a), refNo: Number(out.ref_no) }, 201);
  });

  r.post('/exclusive/units/:id/contract/decision', async (req) => {
    const a = await authenticate(db, req);
    if (!canManage(a)) throw forbidden();
    if (!isUuid(req.params.id)) throw notFound();
    const b = obj(req.body);
    const decision = oneOf(b, 'decision', ['approve', 'reject'] as const)!;
    const now = clock();
    await db.tx(async (q) => {
      const u = await one(q, `SELECT * FROM ex_units WHERE id = $1 FOR UPDATE`, [req.params.id]);
      if (!u) throw notFound();
      if (u.status !== 'contract_pending') throw conflict('مفيش طلب تعاقد مستني على الوحدة دي');
      if (u.sales_id === a.id) throw forbidden('مينفعش توافق على تعاقد إنت اللي طالبه');
      const p = await one(q, `SELECT * FROM commission_projects WHERE id = $1`, [u.project_id]);
      if (decision === 'reject') {
        const reason = str(b, 'reason', { min: 3, max: 500 })!;
        await q.query(`UPDATE ex_units SET status = 'reserved', reject_reason = $2 WHERE id = $1`, [u.id, reason]);
        await audit(q, a.id, 'exclusive.contract.reject', 'ex_unit', u.id, undefined, { reason });
        await notify(q, { to: u.sales_id, type: 'exclusive_contract_rejected', title: `اترفض طلب التعاقد: وحدة ${u.unit_no}`, body: reason,
          entity: 'ex_unit', entityId: u.id, dedupeKey: `ex:${u.id}:contract:rejected:${now.getTime()}` });
        return;
      }
      if (u.payment_type === 'installments') {
        for (const i of schedule(n(u.unit_price), n(u.down_payment), u.installments_count, u.every_months, ds(u.first_due_date))) {
          await q.query(`INSERT INTO ex_installments (unit_id, seq, due_date, amount_egp) VALUES ($1,$2,$3,$4)`, [u.id, i.seq, i.due, i.amount]);
        }
      }
      // the salesperson + his sales manager earn at the contract (cash or installments) — a normal commission
      const period = local(now).date.slice(0, 7) + '-01';
      const sm = await one(q, `SELECT m.id, m.status FROM employees e LEFT JOIN teams t ON t.id = e.team_id
                                 LEFT JOIN employees m ON m.id = ${SM_OF} WHERE e.id = $1`, [u.sales_id]);
      const smId = sm?.id && sm.status === 'active' ? sm.id : null;
      const price = n(u.unit_price), sp = n(u.sales_pct), mp = smId ? n(u.manager_pct) : 0;
      // the salesperson may already have filed this unit's commission (عمولة صفقة): keep that one, no second payout
      const live = await one(q, `SELECT * FROM commission_requests WHERE project_id = $1 AND lower(trim(unit_no)) = lower(trim($2))
                                    AND status IN ('pending','approved')`, [u.project_id, u.unit_no]);
      if (live) {
        await q.query(`UPDATE ex_units SET status = 'contracted', contracted_by = $2, contracted_at = $3, commission_request_id = $4 WHERE id = $1`, [u.id, a.id, now, live.id]);
        await leadFromUnit(q, u.id, 'contract', a.id, now);
        await audit(q, a.id, 'exclusive.contract.approve', 'ex_unit', u.id, undefined, { commissionRequestId: live.id, existing: true });
        await notify(q, { to: u.sales_id, type: 'exclusive_contract_approved', title: `اتوافق على التعاقد: وحدة ${u.unit_no}`,
          body: p.name, entity: 'ex_unit', entityId: u.id, dedupeKey: `ex:${u.id}:contract:approved` });
        return;
      }
      const cr = await one(q, `INSERT INTO commission_requests (project_id, employee_id, sales_manager_id, unit_no, price_per_m2, area_m2, unit_value,
          total_pct, sales_pct, manager_pct, company_pct, sales_amount, manager_amount, company_amount, note, status, period, decided_by, decided_at, ex_unit_id)
        VALUES ($1,$2,$3,$4,$5,1,$5,$6,$7,$8,$9,$10,$11,$12,$13,'approved',$14,$15,$16,$17) RETURNING *`,
        [u.project_id, u.sales_id, smId, u.unit_no, price, n(u.total_pct), sp, mp, r2(n(u.total_pct) - sp - mp), r2(price * sp / 100), r2(price * mp / 100),
          r2(price * (n(u.total_pct) - sp - mp) / 100), p.kind === 'exclusive' ? 'مشروع حصري' : 'تعاقد مشروع تسويق', period, a.id, now, u.id]);
      if (n(cr.sales_amount) > 0) {
        await q.query(`INSERT INTO commission_entitlements (request_id, employee_id, role, amount_egp, period, included_at) VALUES ($1,$2,'sales',$3,$4,$5)`,
          [cr.id, u.sales_id, cr.sales_amount, period, now]);
      }
      if (smId && n(cr.manager_amount) > 0) {
        await q.query(`INSERT INTO commission_entitlements (request_id, employee_id, role, amount_egp, period, included_at) VALUES ($1,$2,'manager',$3,$4,$5)`,
          [cr.id, smId, cr.manager_amount, period, now]);
      }
      await q.query(`UPDATE ex_units SET status = 'contracted', contracted_by = $2, contracted_at = $3, commission_request_id = $4 WHERE id = $1`, [u.id, a.id, now, cr.id]);
      await leadFromUnit(q, u.id, 'contract', a.id, now);
      await audit(q, a.id, 'exclusive.contract.approve', 'ex_unit', u.id, undefined, { commissionRequestId: cr.id, period });
      await notify(q, { to: u.sales_id, type: 'exclusive_contract_approved', title: `اتوافق على التعاقد: وحدة ${u.unit_no} — عمولتك ${fmt(n(cr.sales_amount))}`,
        body: `${p.name} — هتنزل في مرتب ${period.slice(0, 7)}`, entity: 'ex_unit', entityId: u.id, dedupeKey: `ex:${u.id}:contract:approved` });
      for (const m of await holdersOf(q, 'cash.hr_operate')) {
        await notify(q, { to: m, type: 'exclusive_contract_approved', title: `تعاقد جديد: ${p.name} — وحدة ${u.unit_no}`,
          body: `حصّل المقدم من ${u.client_name}`, entity: 'ex_unit', entityId: u.id, dedupeKey: `ex:${u.id}:contract:approved:acc` });
      }
    });
    const [full] = await loadUnits(db, 'u.id = $1', [req.params.id]);
    return ok({ unit: shapeUnit(full, a) });
  });

  /** إلغاء الحجز: asked by the salesperson (or the management), approved by المالك / المدير العام. */
  r.post('/exclusive/units/:id/cancel', async (req) => {
    const a = await authenticate(db, req);
    if (!isUuid(req.params.id)) throw notFound();
    const reason = str(obj(req.body), 'reason', { min: 3, max: 500 })!;
    await db.tx(async (q) => {
      await pinTo(q, 'finance');
      const u = await one(q, `SELECT * FROM ex_units WHERE id = $1 FOR UPDATE`, [req.params.id]);
      if (!u) throw notFound();
      if (!ownUnit(a, u) && !canManage(a)) throw forbidden();
      if (!['reserving', 'reserved', 'contract_pending'].includes(u.status)) throw conflict('الإلغاء للحجز بس');
      await q.query(`UPDATE ex_units SET status = 'cancel_pending', previous_status = status, cancel_reason = $2, cancel_requested_by = $3 WHERE id = $1`,
        [u.id, reason, a.id]);
      await audit(q, a.id, 'exclusive.cancel.request', 'ex_unit', u.id, undefined, { reason });
      for (const m of await holdersOf(q, 'cash.office', [a.id])) {
        await notify(q, { to: m, type: 'exclusive_cancel', title: `طلب إلغاء حجز: وحدة ${u.unit_no}`, body: `${u.client_name} — ${reason}`,
          entity: 'ex_unit', entityId: u.id, dedupeKey: `ex:${u.id}:cancel` });
      }
    });
    const [full] = await loadUnits(db, 'u.id = $1', [req.params.id]);
    return ok({ unit: shapeUnit(full, a) });
  });

  /**
   * حذف الحجز (2026-12-10, owner): a reservation still waiting for its deposit — nothing collected — is taken off at once by
   * its salesperson or the management (no approval, nothing to refund). Kept as a cancelled row (nothing is ever deleted
   * from ex_units — the payments, the lead's history and the audit point at it): the unit is free again, the deposit's
   * pending request is closed and the lead goes back to follow-up.
   */
  r.post('/exclusive/units/:id/delete', async (req) => {
    const a = await authenticate(db, req);
    if (!isUuid(req.params.id)) throw notFound();
    await db.tx(async (q) => {
      await pinTo(q, 'finance');
      const u = await one(q, `SELECT * FROM ex_units WHERE id = $1 FOR UPDATE`, [req.params.id]);
      if (!u) throw notFound();
      if (!ownUnit(a, u) && !canManage(a)) throw forbidden();
      if (u.status !== 'reserving') throw conflict('الحذف للحجز اللي لسه مستني تأكيد العربون بس — بعد كده «إلغاء الحجز»');
      const paid = await one(q, `SELECT COALESCE(sum(amount_egp), 0) AS s FROM cash_receipts WHERE ex_unit_id = $1 AND status = 'posted'`, [u.id]);
      if (n(paid.s) > 0) throw conflict('في فلوس اتحصّلت على الحجز ده — استخدم «إلغاء الحجز»');
      await q.query(`UPDATE ex_units SET status = 'cancelled', previous_status = status, cancel_reason = $2, cancel_requested_by = $3,
          cancelled_by = $3, cancelled_at = $4 WHERE id = $1`, [u.id, 'اتحذف قبل تأكيد استلام العربون', a.id, clock()]);
      const closed = (await q.query(`UPDATE ex_payments SET status = 'cancelled' WHERE unit_id = $1 AND status = 'pending' RETURNING id`, [u.id])).rows;
      await leadFromUnit(q, u.id, 'cancel', a.id, clock());
      await audit(q, a.id, 'exclusive.unit.deleted', 'ex_unit', u.id, { status: u.status },
        { status: 'cancelled', reason: 'deleted_before_deposit', closedPayments: closed.map((x) => x.id) });
      if (u.sales_id && u.sales_id !== a.id) {
        await notify(q, { to: u.sales_id, type: 'exclusive_cancel_decided', title: `اتحذف حجز وحدة ${u.unit_no}`, body: `${u.client_name} — قبل تأكيد العربون`,
          entity: 'ex_unit', entityId: u.id, dedupeKey: `ex:${u.id}:deleted` });
      }
    });
    return ok({ deleted: true });
  });

  r.post('/exclusive/units/:id/cancel/decision', async (req) => {
    const a = await authenticate(db, req);
    if (!canManage(a)) throw forbidden();
    if (!isUuid(req.params.id)) throw notFound();
    const decision = oneOf(obj(req.body), 'decision', ['approve', 'reject'] as const)!;
    await db.tx(async (q) => {
      await pinTo(q, 'finance');
      const u = await one(q, `SELECT * FROM ex_units WHERE id = $1 FOR UPDATE`, [req.params.id]);
      if (!u) throw notFound();
      if (u.status !== 'cancel_pending') throw conflict('مفيش طلب إلغاء على الوحدة دي');
      if (decision === 'reject') {
        await q.query(`UPDATE ex_units SET status = previous_status, cancel_reason = NULL WHERE id = $1`, [u.id]);
      } else {
        await q.query(`UPDATE ex_units SET status = 'cancelled', cancelled_by = $2, cancelled_at = now() WHERE id = $1`, [u.id, a.id]);
        await q.query(`UPDATE ex_payments SET status = 'cancelled' WHERE unit_id = $1 AND status = 'pending'`, [u.id]);
        await leadFromUnit(q, u.id, 'cancel', a.id, clock());
        const paid = await one(q, `SELECT COALESCE(sum(amount_egp), 0) AS s FROM cash_receipts WHERE ex_unit_id = $1 AND status = 'posted'`, [u.id]);
        if (n(paid.s) > 0) {
          for (const m of await holdersOf(q, 'cash.hr_operate')) {
            await notify(q, { to: m, type: 'exclusive_refund', title: `رجّع العربون: ${fmt(n(paid.s))}`, body: `وحدة ${u.unit_no} — ${u.client_name}`,
              entity: 'ex_unit', entityId: u.id, dedupeKey: `ex:${u.id}:refund` });
          }
        }
      }
      await audit(q, a.id, `exclusive.cancel.${decision}`, 'ex_unit', u.id);
      await notify(q, { to: u.sales_id, type: 'exclusive_cancel_decided', title: decision === 'approve' ? `اتلغى حجز وحدة ${u.unit_no}` : `اترفض إلغاء حجز وحدة ${u.unit_no}`,
        entity: 'ex_unit', entityId: u.id, dedupeKey: `ex:${u.id}:cancel:${decision}` });
    });
    const [full] = await loadUnits(db, 'u.id = $1', [req.params.id]);
    return ok({ unit: shapeUnit(full, a) });
  });

  /** رد العربون: the accountant gives a cancelled reservation's money back (from his cashbox). */
  r.post('/exclusive/units/:id/refund', async (req) => {
    const a = await authenticate(db, req);
    // 2026-12-10 (owner): paid by المسؤول الإداري (or the accountant) out of their cashbox, or by المالك / المدير العام out of
    // the office's — نقدي or بنك, chosen by who pays (the cancellation form shows it; nothing is written in by hand)
    if (!hrDesk(a) && !canOffice(a)) throw forbidden('رد العربون من المسؤول الإداري أو المدير العام أو المالك');
    if (!isUuid(req.params.id)) throw notFound();
    const b = obj(req.body);
    const amount = num(b, 'amount', { min: 0.01, max: 10_000_000_000 })!;
    const method = oneOf(b, 'paymentMethod', ['cash', 'bank_transfer'] as const)! === 'cash' ? 'cash' : 'bank';
    const box = hrDesk(a) ? 'hr' : 'office';
    const x = await db.tx(async (q) => {
      await pinTo(q, 'finance');
      const u0 = await one(q, `SELECT id FROM ex_units WHERE id = $1 FOR UPDATE`, [req.params.id]);
      if (!u0) throw notFound();
      const [u] = await loadUnits(q, 'u.id = $1', [u0.id]);
      if (u.status !== 'cancelled') throw conflict('رد العربون بيكون بعد موافقة الإلغاء');
      const left = r2(n(u.collected) - n(u.refunded));
      if (amount > left + 0.001) throw invalid(`الباقي للرد ${fmt(left)}`, { field: 'amount', max: left });
      const e = await one(q, `INSERT INTO cash_expenses (cashbox, amount_egp, category, reason, beneficiary, notes, occurred_at, recorded_by, status, approved_by, approved_at, ex_unit_id, ex_project_id, ex_kind, payment_method)
          VALUES ($9,$1,'رد عربون حجز',$2,$3,$4,$8,$5,'posted',$5,$8,$6,$7,'refund',$10) RETURNING id, ref_no`,
        [amount, `${u.project_name} — وحدة ${u.unit_no}`, u.client_name, (str(b, 'notes', { optional: true, max: 500 }) ?? '').trim(), a.id, u.id, u.project_id, clock(), box, method]);
      await audit(q, a.id, 'exclusive.refund', 'cash_expense', e.id, undefined, { unitId: u.id, amount, cashbox: box, paymentMethod: method });
      return e;
    });
    return ok({ expense: { id: x.id, refNo: Number(x.ref_no) } }, 201);
  });

  // ------------------------------------------------------------------ «تم استلام المبلغ»
  r.get('/exclusive/payments', async (req) => {
    const a = await authenticate(db, req);
    if (!hrDesk(a) && !canOffice(a) && !canReserve(a)) throw forbidden();
    const mine = hrDesk(a) || canOffice(a) ? '' : 'AND u.sales_id = $1';
    const rows = await db.query(`
      SELECT x.*, u.unit_no, u.client_name, u.client_phone, u.unit_price, p.name AS project_name, s.full_name AS sales_name
        FROM ex_payments x JOIN ex_units u ON u.id = x.unit_id JOIN commission_projects p ON p.id = u.project_id JOIN employees s ON s.id = u.sales_id
       WHERE x.status = 'pending' ${mine} ORDER BY x.created_at`, mine ? [a.id] : []);
    return ok({ payments: rows.rows.map(shapePayment), canReceive: hrDesk(a) || canOffice(a),
      into: hrDesk(a) ? 'خزنة المحاسب' : canOffice(a) ? 'خزنة المكتب' : null });
  });

  r.post('/exclusive/payments/:id/receive', async (req) => {
    const a = await authenticate(db, req);
    if (!hrDesk(a) && !canOffice(a)) throw forbidden('تأكيد الاستلام للمحاسب أو المالك / المدير العام');
    if (!isUuid(req.params.id)) throw notFound();
    const box = hrDesk(a) ? 'hr' : 'office';
    // whoever receives the money says where it went in: نقدي أو بنك
    const chosen = oneOf(obj(req.body), 'paymentMethod', METHODS, true) ?? null;
    const out = await db.tx(async (q) => {
      // the same lock order as a direct receipt (the unit first, then its request) — never a deadlock between the two paths
      const x0 = await one(q, `SELECT unit_id FROM ex_payments WHERE id = $1`, [req.params.id]);
      if (!x0) throw notFound();
      const u = await one(q, `SELECT * FROM ex_units WHERE id = $1 FOR UPDATE`, [x0.unit_id]);
      const x = await one(q, `SELECT * FROM ex_payments WHERE id = $1 FOR UPDATE`, [req.params.id]);
      if (!x) throw notFound();
      if (x.status !== 'pending') throw conflict('المبلغ ده اتأكد استلامه قبل كده');
      if (u.status === 'cancelled') throw conflict('الحجز ده اتلغى');
      // F4: never more than what is still to collect (part of it may have been recorded directly as a receipt)
      const [lu] = await loadUnits(q, 'u.id = $1', [u.id], false);
      const left = leftToCollect(lu, x.kind);
      if (n(x.amount_egp) > left + 0.001) {
        throw new AppError('conflict', left > 0.009 ? `الباقي للتحصيل ${fmt(left)} بس — المبلغ ده اتسجل جزء منه قبل كده` : 'المبلغ ده اتحصّل قبل كده بإيصال مباشر',
          { reason: 'over_collect', remaining: Math.max(left, 0) });
      }
      const p = await one(q, `SELECT name FROM commission_projects WHERE id = $1`, [u.project_id]);
      const now = clock();
      const rc = await one(q, `INSERT INTO cash_receipts (kind, amount_egp, cashbox, actual_recipient_id, payer_name, payer_phone, purpose, payment_method,
          notes, occurred_at, recorded_by, ex_unit_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'',$9,$4,$10) RETURNING id, ref_no`,
        [x.kind, x.amount_egp, box, a.id, u.client_name, u.client_phone, `${KIND_AR[x.kind]} — ${p.name} — وحدة ${u.unit_no}`, chosen ?? x.payment_method, now, u.id]);
      if (chosen) await q.query(`UPDATE ex_payments SET payment_method = $2 WHERE id = $1`, [x.id, chosen]);
      await q.query(`UPDATE ex_payments SET status = 'received', received_by = $2, received_at = $3, receipt_id = $4 WHERE id = $1`, [x.id, a.id, now, rc.id]);
      if (x.kind === 'reservation' && u.status === 'reserving') {
        await q.query(`UPDATE ex_units SET status = 'reserved' WHERE id = $1`, [u.id]);
        await leadFromUnit(q, u.id, 'deposit', a.id, now);
      }
      await audit(q, a.id, 'exclusive.payment.receive', 'ex_payment', x.id, undefined, { receiptId: rc.id, box, amount: n(x.amount_egp) });
      await notify(q, { to: u.sales_id, type: 'exclusive_payment', title: `اتأكد استلام ${KIND_AR[x.kind]}: ${fmt(n(x.amount_egp))}`,
        body: `${p.name} — وحدة ${u.unit_no}${x.kind === 'reservation' ? ' — تقدر تحوّل الحجز لتعاقد' : ''}`, entity: 'ex_unit', entityId: u.id,
        dedupeKey: `ex:payment:${x.id}:received` });
      return { unitId: u.id, ref: rc.ref_no };
    });
    const [full] = await loadUnits(db, 'u.id = $1', [out.unitId]);
    return ok({ unit: shapeUnit(full, a), receiptNo: `R-${String(out.ref).padStart(6, '0')}` });
  });

  // ------------------------------------------------------------------ المطورين
  /** A project's developer is changed / set (حصري: he is its owner too). */
  r.post('/exclusive/projects/:id/developer', async (req) => {
    const a = await authenticate(db, req);
    if (!canSetup(a)) throw forbidden();
    if (!isUuid(req.params.id)) throw notFound();
    const b = obj(req.body);
    await db.tx(async (q) => {
      await pinTo(q, 'realestate');
      const p = await one(q, `SELECT * FROM commission_projects WHERE id = $1 FOR UPDATE`, [req.params.id]);
      if (!p) throw notFound();
      const d = await resolveDeveloper(q, a, b);
      if (!d) throw invalid('اختار المطور', { field: 'developerId' });
      await q.query(`UPDATE commission_projects SET developer_id = $2,
          owner_name = CASE WHEN kind = 'exclusive' THEN $3 ELSE owner_name END,
          owner_phone = CASE WHEN kind = 'exclusive' AND $4 <> '' THEN $4 ELSE owner_phone END WHERE id = $1`,
        [p.id, d.id, String(d.owner_name ?? '').trim() || d.name, d.phone]);
      await audit(q, a.id, 'project.developer', 'commission_project', p.id, { developerId: p.developer_id }, { developerId: d.id });
    });
    return ok({ ok: true });
  });

  async function developerAccounts(q: Q, devId: string | null) {
    const devs = (await q.query(`SELECT d.*,
        (SELECT i.updated_at FROM developer_images i WHERE i.developer_id = d.id AND i.kind = 'photo') AS photo_at,
        (SELECT i.updated_at FROM developer_images i WHERE i.developer_id = d.id AND i.kind = 'logo') AS logo_at
      FROM developers d ${devId ? 'WHERE d.id = $1' : ''} ORDER BY d.name`, devId ? [devId] : [])).rows;
    const ps = (await q.query(`SELECT * FROM commission_projects WHERE developer_id IS NOT NULL ${devId ? 'AND developer_id = $1' : ''} ORDER BY created_at`,
      devId ? [devId] : [])).rows;
    const { stats, units } = await projectStats(q, ps.map((p) => p.id));
    const project = (p: any) => {
      const st = stats[p.id];
      const us = units.filter((u) => u.project_id === p.id);
      const contracted = us.filter((u) => u.status === 'contracted');
      const sum = (arr: any[], f: (u: any) => number) => r2(arr.reduce((t, u) => t + f(u), 0));
      return { id: p.id, name: p.name, kind: p.kind, status: p.status, units: st.units, sales: st.sales,
        // حصري: the developer's money we hold
        collected: r2(st.collected - st.refunded), inTrust: st.owner.inTrust, paid: st.owner.paid, due: st.owner.due,
        pendingPayout: st.owner.pendingPayout, commissionMoved: st.commission.transferred,
        // the commission (حصري: out of his money; تسويق: he pays it)
        commissionDue: sum(contracted, (u) => u.earned), commissionCollected: sum(contracted, (u) => u.commissionCollected),
        commissionRemaining: sum(contracted, (u) => u.receivable),
        commissionExpected: sum(us.filter((u) => ['reserving', 'reserved', 'contract_pending'].includes(u.status)), (u) => u.potential) };
    };
    const totals = (list: any[]) => {
      const t = (k: string) => r2(list.reduce((s, p) => s + n(p[k]), 0));
      return { projects: list.length, sales: t('sales'), collected: t('collected'), inTrust: t('inTrust'), paid: t('paid'), due: t('due'),
        commissionMoved: t('commissionMoved'), commissionDue: t('commissionDue'), commissionCollected: t('commissionCollected'),
        commissionRemaining: t('commissionRemaining'), commissionExpected: t('commissionExpected') };
    };
    return devs.map((d) => {
      const mine = ps.filter((p) => p.developer_id === d.id).map(project);
      const ex = mine.filter((p) => p.kind === 'exclusive'), mk = mine.filter((p) => p.kind === 'marketing');
      // the accounts carry the owner's name beside the company (the company alone when there is no owner)
      const owner = String(d.owner_name ?? '').trim();
      return { id: d.id, name: d.name, ownerName: owner, accountName: owner ? `${owner} — ${d.name}` : d.name, phone: d.phone, notes: d.notes,
        photoAt: d.photo_at ?? null, logoAt: d.logo_at ?? null, exclusive: { ...totals(ex), list: ex }, marketing: { ...totals(mk), list: mk } };
    });
  }

  r.get('/exclusive/developers', async (req) => {
    const a = await authenticate(db, req);
    if (!canSetup(a)) throw forbidden();
    const developers = await developerAccounts(db, null);
    const unlinked = (await db.query(`SELECT id, name, kind FROM commission_projects WHERE developer_id IS NULL ORDER BY created_at`)).rows;
    return ok({ developers, unlinked });
  });

  r.get('/exclusive/developers/:id', async (req) => {
    const a = await authenticate(db, req);
    if (!canSetup(a)) throw forbidden();
    if (!isUuid(req.params.id)) throw notFound();
    const [d] = await developerAccounts(db, req.params.id);
    if (!d) throw notFound();
    return ok({ developer: d });
  });

  r.post('/exclusive/developers', async (req) => {
    const a = await authenticate(db, req);
    if (!canSetup(a)) throw forbidden();
    const b = obj(req.body);
    const name = str(b, 'name', { min: 2, max: 120 })!.trim();
    const d = await db.tx(async (q) => {
      if (await one(q, `SELECT 1 FROM developers WHERE lower(trim(name)) = lower(trim($1))`, [name])) throw conflict('فيه مطور بنفس الاسم');
      const x = await one(q, `INSERT INTO developers (name, phone, notes, owner_name, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING *`,
        [name, (str(b, 'phone', { optional: true, max: 30 }) ?? '').trim(), (str(b, 'notes', { optional: true, max: 1000 }) ?? '').trim(),
          (str(b, 'ownerName', { optional: true, max: 120 }) ?? '').trim(), a.id]);
      await audit(q, a.id, 'developer.create', 'developer', x.id, undefined, x);
      return x;
    });
    return ok({ developer: { id: d.id, name: d.name, ownerName: d.owner_name, phone: d.phone, notes: d.notes } }, 201);
  });

  r.patch('/exclusive/developers/:id', async (req) => {
    const a = await authenticate(db, req);
    if (!canSetup(a)) throw forbidden();
    if (!isUuid(req.params.id)) throw notFound();
    const b = obj(req.body);
    await db.tx(async (q) => {
      await pinTo(q, 'realestate');
      const o = await one(q, `SELECT * FROM developers WHERE id = $1 FOR UPDATE`, [req.params.id]);
      if (!o) throw notFound();
      const name = (str(b, 'name', { optional: true, min: 2, max: 120 }) ?? o.name).trim();
      if (await one(q, `SELECT 1 FROM developers WHERE lower(trim(name)) = lower(trim($1)) AND id <> $2`, [name, o.id])) throw conflict('فيه مطور بنفس الاسم');
      const phone = (str(b, 'phone', { optional: true, max: 30 }) ?? o.phone).trim();
      const ownerName = (b.ownerName !== undefined && b.ownerName !== null ? String(b.ownerName) : String(o.owner_name ?? '')).trim().slice(0, 120);
      await q.query(`UPDATE developers SET name = $2, phone = $3, notes = $4, owner_name = $5 WHERE id = $1`,
        [o.id, name, phone, (str(b, 'notes', { optional: true, max: 1000 }) ?? o.notes).trim(), ownerName]);
      // the exclusive projects carry its owner (or the company when there is none) as their owner
      await q.query(`UPDATE commission_projects SET owner_name = $2, owner_phone = CASE WHEN $3 <> '' THEN $3 ELSE owner_phone END
                      WHERE developer_id = $1 AND kind = 'exclusive'`, [o.id, ownerName || name, phone]);
      await audit(q, a.id, 'developer.update', 'developer', o.id, o, { name, ownerName, phone });
    });
    return ok({ ok: true });
  });

  r.get('/exclusive/developers/:id/image/:kind', async (req) => {
    const a = await authenticate(db, req);
    if (!canReserve(a) && !canSeeAll(a)) throw forbidden();
    if (!isUuid(req.params.id) || !['photo', 'logo'].includes(req.params.kind)) throw notFound();
    const x = await one(db, `SELECT * FROM developer_images WHERE developer_id = $1 AND kind = $2`, [req.params.id, req.params.kind]);
    return ok({ image: x ? `data:${x.mime};base64,${(x.data_file_id ? (await readFileBytes(db, null, x.data_file_id, 'developer_image')).toString('base64') : x.data)}` : null, at: x?.updated_at ?? null });
  });

  r.put('/exclusive/developers/:id/image/:kind', async (req) => {
    const a = await authenticate(db, req);
    if (!canSetup(a)) throw forbidden('صور المطور للمدير العام والمحاسب');
    if (!isUuid(req.params.id) || !['photo', 'logo'].includes(req.params.kind)) throw notFound();
    const b = obj(req.body);
    const mime = oneOf(b, 'mime', ['image/jpeg', 'image/png', 'image/webp'] as const)!;
    const data = str(b, 'image', { min: 16, max: 1_400_000 })!;
    if (!/^[A-Za-z0-9+/=]+$/.test(data)) throw invalid('الصورة مش سليمة', { field: 'image' });
    if (!(await one(db, `SELECT id FROM developers WHERE id = $1`, [req.params.id]))) throw notFound();
    const fileId = await storeFile(db, { category: 'developer_image', bytes: Buffer.from(data, 'base64'), mime, name: req.params.kind, createdBy: a.id });
    await db.tx(async (q) => {
      if (!(await one(q, `SELECT id FROM developers WHERE id = $1`, [req.params.id]))) throw notFound();
      await q.query(...withFile(`INSERT INTO developer_images (developer_id, kind, mime, data, updated_at, updated_by) VALUES ($1,$2,$3,$4,now(),$5)
                     ON CONFLICT (developer_id, kind) DO UPDATE SET mime = EXCLUDED.mime, data = EXCLUDED.data, updated_at = now(), updated_by = EXCLUDED.updated_by`,
        [req.params.id, req.params.kind, mime, null, a.id], 'data', fileId));
      await audit(q, a.id, `developer.${req.params.kind}`, 'developer', req.params.id, undefined, { mime, bytes: data.length });
    });
    return ok({ saved: true });
  });

  // ------------------------------------------------------------------ الملاك (owners of the exclusive projects)
  r.get('/exclusive/owners', async (req) => {
    const a = await authenticate(db, req);
    if (!canManage(a)) throw forbidden();
    const ps = await db.query(`SELECT * FROM commission_projects WHERE kind = 'exclusive' ORDER BY created_at`);
    const { stats } = await projectStats(db, ps.rows.map((p) => p.id));
    const owners = new Map<string, any>();
    for (const p of ps.rows) {
      const key = `${String(p.owner_name).trim().toLowerCase()}|${String(p.owner_phone ?? '').replace(/\D/g, '')}`;
      const st = stats[p.id];
      const o = owners.get(key) ?? { name: p.owner_name, phone: p.owner_phone, projects: [], collected: 0, inTrust: 0, paid: 0, due: 0,
        commissionTransferred: 0, units: 0, sales: 0 };
      o.projects.push({ id: p.id, name: p.name, status: p.status, inTrust: st.owner.inTrust, paid: st.owner.paid, due: st.owner.due,
        collected: st.collected, units: st.units });
      o.collected = r2(o.collected + st.collected - st.refunded); o.inTrust = r2(o.inTrust + st.owner.inTrust);
      o.paid = r2(o.paid + st.owner.paid); o.due = r2(o.due + st.owner.due);
      o.commissionTransferred = r2(o.commissionTransferred + st.commission.transferred);
      o.units += st.units.total - st.units.cancelled; o.sales = r2(o.sales + st.sales);
      owners.set(key, o);
    }
    return ok({ owners: [...owners.values()].sort((x, y) => y.inTrust - x.inTrust) });
  });

  // ------------------------------------------------------------------ العملاء (every buyer: reservations + contracts)
  r.get('/exclusive/clients', async (req) => {
    const a = await authenticate(db, req);
    if (!canReserve(a) && !canSeeAll(a)) throw forbidden();
    const mine = canSeeAll(a) ? '' : `AND u.sales_id = $1`;
    const units = await loadUnits(db, `true ${mine}`, canSeeAll(a) ? [] : [a.id]);
    const legacy = canSeeAll(a) ? (await db.query(`
      SELECT s.id, s.project_id, s.buyer_name, s.buyer_phone, s.unit_no, s.total_price, s.status, s.created_at, p.name AS project_name, p.kind,
             COALESCE((SELECT sum(r.amount_egp) FROM cash_receipts r WHERE r.sale_id = s.id AND r.status = 'posted'), 0) AS paid
        FROM unit_sales s JOIN commission_projects p ON p.id = s.project_id WHERE s.status IN ('pending','active')`)).rows : [];
    // 2026-12-11 (owner): one client = one card, whatever number of units he reserved, under the name the sales board has now
    // (a unit made from a lead is that lead's client: grouped by the lead, named after it)
    const leadIds = [...new Set(units.map((u) => u.lead_id).filter(Boolean))];
    const leadNames = new Map<string, string>((leadIds.length ? (await db.query(`SELECT id, full_name FROM leads WHERE id = ANY($1::uuid[])`, [leadIds])).rows : [])
      .map((l) => [l.id as string, l.full_name as string]));
    const clients = new Map<string, any>();
    const byPhone = new Map<string, string>();
    const put = (name: string, phone: string, unit: any, leadId: string | null = null) => {
      const digits = String(phone ?? '').replace(/\D/g, '');
      const phoneKey = digits.length >= 8 ? digits.slice(-10) : '';
      const key = (leadId ? `lead:${leadId}` : '') || (phoneKey && byPhone.get(phoneKey)) || phoneKey || String(name).trim().toLowerCase();
      if (phoneKey && !byPhone.has(phoneKey)) byPhone.set(phoneKey, key);
      const c = clients.get(key) ?? { name, phone, leadId, units: [], total: 0, paid: 0, remaining: 0 };
      c.units.push(unit);
      if (unit.status !== 'cancelled') {
        c.total = r2(c.total + unit.price); c.paid = r2(c.paid + unit.paid);
        c.remaining = r2(c.remaining + Math.max(unit.price - unit.paid, 0));
      }
      if (!c.phone && phone) c.phone = phone;
      clients.set(key, c);
    };
    // a lead's units first, so a legacy deal / a lead-less unit with the same phone joins the lead's card
    for (const u of [...units].sort((x, y) => Number(!x.lead_id) - Number(!y.lead_id))) {
      const status = u.completed ? 'completed' : u.status;
      const leadName = u.lead_id ? leadNames.get(u.lead_id) : undefined;
      put(leadName ?? u.client_name, canClient(a) ? u.client_phone : '', { id: u.id, source: 'unit', projectName: u.project_name, projectKind: u.project_kind, unitNo: u.unit_no,
        price: n(u.unit_price), paid: r2(n(u.collected) - n(u.refunded)), status, statusAr: STATUS_AR[status], salesId: u.sales_id, salesName: u.sales_name,
        projectId: u.project_id, at: u.created_at, clientName: u.client_name }, u.lead_id && leadName ? u.lead_id : null);
    }
    for (const s of legacy) {
      put(s.buyer_name, canClient(a) ? s.buyer_phone : '', { id: s.id, source: 'sale', projectName: s.project_name, projectKind: s.kind, unitNo: s.unit_no,
        price: n(s.total_price), paid: n(s.paid), status: 'contracted', statusAr: 'متعاقد', projectId: s.project_id, at: s.created_at });
    }
    return ok({ clients: [...clients.values()].sort((x, y) => y.total - x.total), seesAll: canSeeAll(a), canClient: canClient(a) });
  });

  // ------------------------------------------------------------------ عميل مسجل: بياناته بتتملا لوحدها
  /** A client already on the system (by phone): his name, national id and address from his latest deal. */
  r.get('/exclusive/clients/lookup', async (req) => {
    const a = await authenticate(db, req);
    if (!canReserve(a) && !canSeeAll(a)) throw forbidden();
    if (!canClient(a)) return ok({ client: null });
    // a salesperson only gets back clients of his own deals — never another salesperson's (or the office's) buyers
    const own = canSeeAll(a) ? '' : 'AND sales_id = $2';
    const ownArgs = canSeeAll(a) ? [] : [a.id];
    const digits = String(req.query.get('phone') ?? '').replace(/\D/g, '');
    if (digits.length < 8) return ok({ client: null });
    const last = digits.slice(-10);
    const u = await one(db, `SELECT client_name, client_phone, client_national_id, client_address FROM ex_units
                               WHERE right(regexp_replace(client_phone, '\\D', '', 'g'), 10) = $1 ${own} ORDER BY created_at DESC LIMIT 1`, [last, ...ownArgs]);
    const s = u || !canSeeAll(a) ? null : await one(db, `SELECT buyer_name, buyer_phone FROM unit_sales
                               WHERE right(regexp_replace(buyer_phone, '\\D', '', 'g'), 10) = $1 ORDER BY created_at DESC LIMIT 1`, [last]);
    if (!u && !s) return ok({ client: null });
    return ok({ client: u ? { name: u.client_name, phone: u.client_phone, nationalId: u.client_national_id, address: u.client_address }
      : { name: s.buyer_name, phone: s.buyer_phone, nationalId: '', address: '' } });
  });

  // ------------------------------------------------------------------ وحدات المشروع (المخزون)
  /** the client on a unit (and the deal's id) only to who may see that deal: the office / HR, or its own salesperson */
  const shapeInv = (x: any, a?: Actor) => ({ id: x.id, projectId: x.project_id, unitNo: x.unit_no, unitType: x.unit_type, floor: x.floor,
    netAreaM2: x.net_area_m2 == null ? null : n(x.net_area_m2), areaM2: x.area_m2 == null ? null : n(x.area_m2),
    meterPrice: x.meter_price == null ? null : n(x.meter_price), unitPrice: x.unit_price == null ? null : n(x.unit_price),
    activity: x.activity, notes: x.notes, active: x.active,
    // فاضية / محجوزة / متعاقد عليها — from the deal on it (not cancelled)
    // 116: no deal here, but reserved / sold on Value Aqar → «محجوزة / مباعة على فاليو عقار»
    state: x.deal_status == null ? (x.external_state === 'sold' ? 'contracted' : x.external_state === 'reserved' ? 'reserved' : 'free')
      : x.deal_status === 'contracted' ? 'contracted' : 'reserved',
    stateAr: x.deal_status == null ? (x.external_state === 'sold' ? 'مباعة على فاليو عقار' : x.external_state === 'reserved' ? 'محجوزة على فاليو عقار' : 'فاضية')
      : x.deal_status === 'contracted' ? 'متعاقد عليها' : 'محجوزة',
    externalState: x.external_state ?? null,
    ...(!a || canSeeAll(a) || (x.deal_sales === a.id && canReserve(a))
      ? { clientName: x.deal_client ?? null, dealId: x.deal_id ?? null } : { clientName: null, dealId: null }) });
  const invSelect = `SELECT i.*, d.status AS deal_status, d.client_name AS deal_client, d.id AS deal_id, d.sales_id AS deal_sales FROM ex_inventory i
      LEFT JOIN LATERAL (SELECT u.id, u.status, u.client_name, u.sales_id FROM ex_units u WHERE u.project_id = i.project_id AND u.status <> 'cancelled'
                           -- the reservation made from this unit (its number may have been edited since — 2026-12-10, owner: it stays
                           -- reserved), or one typed by hand with the same number
                           AND (u.inventory_id = i.id OR (u.inventory_id IS NULL AND lower(trim(u.unit_no)) = lower(trim(i.unit_no))))
                         ORDER BY u.created_at DESC LIMIT 1) d ON true`;
  function invBody(b: Record<string, unknown>) {
    const s0 = (k: string, max: number) => (str(b, k, { optional: true, max }) ?? '').trim();
    const n0 = (k: string, min: number, max: number) => (b[k] === undefined || b[k] === null || b[k] === '' ? null : num(b, k, { min, max })!);
    const area = n0('areaM2', 0.0001, 1_000_000), meter = n0('meterPrice', 0.01, 10_000_000_000);
    // the price: given, or the loaded area × the meter price
    const price = n0('unitPrice', 1, 10_000_000_000) ?? (area != null && meter != null ? Math.round(area * meter * 100) / 100 : null);
    return { unitNo: str(b, 'unitNo', { min: 1, max: 60 })!.trim(), unitType: s0('unitType', 60), floor: s0('floor', 60),
      net: n0('netAreaM2', 0.0001, 1_000_000), area, meter, price, activity: s0('activity', 200), notes: s0('notes', 1000) };
  }

  r.get('/exclusive/projects/:id/inventory', async (req) => {
    const a = await authenticate(db, req);
    if (!canReserve(a) && !canSeeAll(a)) throw forbidden();
    if (!isUuid(req.params.id)) throw notFound();
    const rows = await db.query(`${invSelect} WHERE i.project_id = $1 AND (i.active OR $2) ORDER BY lower(i.unit_no)`,
      [req.params.id, canSetup(a)]);
    return ok({ units: rows.rows.map((x) => shapeInv(x, a)), canEdit: canSetup(a) });
  });

  r.post('/exclusive/projects/:id/inventory', async (req) => {
    const a = await authenticate(db, req);
    if (!canSetup(a)) throw forbidden('إضافة الوحدات للمدير العام والمحاسب');
    if (!isUuid(req.params.id)) throw notFound();
    const f = invBody(obj(req.body));
    const x = await db.tx(async (q) => {
      const p = await one(q, `SELECT id FROM commission_projects WHERE id = $1`, [req.params.id]);
      if (!p) throw notFound();
      const dup = await one(q, `SELECT id FROM ex_inventory WHERE project_id = $1 AND lower(trim(unit_no)) = lower(trim($2))`, [p.id, f.unitNo]);
      if (dup) throw conflict('رقم الوحدة ده متسجل في المشروع بالفعل');
      const x = await one(q, `INSERT INTO ex_inventory (project_id, unit_no, unit_type, floor, net_area_m2, area_m2, meter_price, unit_price, activity, notes, created_by)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
        [p.id, f.unitNo, f.unitType, f.floor, f.net, f.area, f.meter, f.price, f.activity, f.notes, a.id]);
      await audit(q, a.id, 'exclusive.inventory.create', 'ex_inventory', x.id, undefined, x);
      return x;
    });
    return ok({ unit: shapeInv((await one(db, `${invSelect} WHERE i.id = $1`, [x.id]))) }, 201);
  });

  // the project's units from an Excel sheet, all at once (up to 2000): each row as «إضافة وحدة»; a unit number already in the
  // project (or repeated in the sheet) is skipped and reported — the rest are added in one transaction
  r.post('/exclusive/projects/:id/inventory/import', async (req) => {
    const a = await authenticate(db, req);
    if (!canSetup(a)) throw forbidden('إضافة الوحدات للمدير العام والمحاسب');
    if (!isUuid(req.params.id)) throw notFound();
    const b = obj(req.body);
    if (!Array.isArray(b.rows) || !b.rows.length) throw invalid('الملف فاضي', { field: 'rows' });
    if (b.rows.length > 2000) throw invalid('أقصى 2000 وحدة في المرة', { field: 'rows' });
    const out = await db.tx(async (q) => {
      await pinTo(q, 'realestate');
      const p = await one(q, `SELECT id FROM commission_projects WHERE id = $1 FOR UPDATE`, [req.params.id]);
      if (!p) throw notFound();
      const have = new Set((await q.query(`SELECT lower(trim(unit_no)) k FROM ex_inventory WHERE project_id = $1`, [p.id])).rows.map((x) => x.k as string));
      const failed: { row: number; unitNo: string; error: string }[] = [];
      let created = 0;
      for (let i = 0; i < (b.rows as unknown[]).length; i++) {
        const raw = (b.rows as unknown[])[i];
        let f: ReturnType<typeof invBody>;
        try { f = invBody(obj(raw)); } catch (e: any) {
          failed.push({ row: i + 1, unitNo: String((raw as any)?.unitNo ?? ''), error: e?.message ?? 'بيانات غلط' });
          continue;
        }
        const k = f.unitNo.toLowerCase();
        if (have.has(k)) { failed.push({ row: i + 1, unitNo: f.unitNo, error: 'رقم الوحدة متسجل بالفعل' }); continue; }
        have.add(k);
        await q.query(`INSERT INTO ex_inventory (project_id, unit_no, unit_type, floor, net_area_m2, area_m2, meter_price, unit_price, activity, notes, created_by)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
          [p.id, f.unitNo, f.unitType, f.floor, f.net, f.area, f.meter, f.price, f.activity, f.notes, a.id]);
        created++;
      }
      await audit(q, a.id, 'exclusive.inventory.import', 'commission_project', p.id, undefined, { rows: (b.rows as unknown[]).length, created, skipped: failed.length });
      return { created, failed };
    });
    return ok(out, out.created ? 201 : 200);
  });

  r.patch('/exclusive/inventory/:id', async (req) => {
    const a = await authenticate(db, req);
    if (!canSetup(a)) throw forbidden('تعديل الوحدات للمدير العام والمحاسب');
    if (!isUuid(req.params.id)) throw notFound();
    const b = obj(req.body);
    await db.tx(async (q) => {
      const o = await one(q, `SELECT * FROM ex_inventory WHERE id = $1 FOR UPDATE`, [req.params.id]);
      if (!o) throw notFound();
      const f = invBody({ unitNo: o.unit_no, ...b });
      const dup = await one(q, `SELECT id FROM ex_inventory WHERE project_id = $1 AND lower(trim(unit_no)) = lower(trim($2)) AND id <> $3`, [o.project_id, f.unitNo, o.id]);
      if (dup) throw conflict('رقم الوحدة ده متسجل في المشروع بالفعل');
      const active = typeof b.active === 'boolean' ? b.active : o.active;
      await q.query(`UPDATE ex_inventory SET unit_no = $2, unit_type = $3, floor = $4, net_area_m2 = $5, area_m2 = $6, meter_price = $7, unit_price = $8,
          activity = $9, notes = $10, active = $11 WHERE id = $1`,
        [o.id, f.unitNo, f.unitType, f.floor, f.net, f.area, f.meter, f.price, f.activity, f.notes, active]);
      await audit(q, a.id, 'exclusive.inventory.edit', 'ex_inventory', o.id, o, f);
    });
    return ok({ unit: shapeInv((await one(db, `${invSelect} WHERE i.id = $1`, [req.params.id]))) });
  });

  // ------------------------------------------------------------------ صورة المشروع
  r.get('/exclusive/projects/:id/image', async (req) => {
    const a = await authenticate(db, req);
    if (!canReserve(a) && !canSeeAll(a)) throw forbidden();
    if (!isUuid(req.params.id)) throw notFound();
    const x = await one(db, `SELECT * FROM project_images WHERE project_id = $1`, [req.params.id]);
    return ok({ image: x ? `data:${x.mime};base64,${(x.data_file_id ? (await readFileBytes(db, null, x.data_file_id, 'project_image')).toString('base64') : x.data)}` : null, imageAt: x?.updated_at ?? null });
  });

  r.put('/exclusive/projects/:id/image', async (req) => {
    const a = await authenticate(db, req);
    if (!canSetup(a)) throw forbidden('صورة المشروع للمدير العام والمحاسب');
    if (!isUuid(req.params.id)) throw notFound();
    const b = obj(req.body);
    const mime = oneOf(b, 'mime', ['image/jpeg', 'image/png', 'image/webp'] as const)!;
    const data = str(b, 'image', { min: 16, max: 1_400_000 })!;
    if (!/^[A-Za-z0-9+/=]+$/.test(data)) throw invalid('الصورة مش سليمة', { field: 'image' });
    if (!(await one(db, `SELECT id FROM commission_projects WHERE id = $1`, [req.params.id]))) throw notFound();
    const fileId = await storeFile(db, { category: 'project_image', bytes: Buffer.from(data, 'base64'), mime, name: 'project', createdBy: a.id });
    await db.tx(async (q) => {
      const p = await one(q, `SELECT id FROM commission_projects WHERE id = $1`, [req.params.id]);
      if (!p) throw notFound();
      await q.query(...withFile(`INSERT INTO project_images (project_id, mime, data, updated_at, updated_by) VALUES ($1,$2,$3,now(),$4)
                     ON CONFLICT (project_id) DO UPDATE SET mime = EXCLUDED.mime, data = EXCLUDED.data, updated_at = now(), updated_by = EXCLUDED.updated_by`,
        [p.id, mime, null, a.id], 'data', fileId));
      await audit(q, a.id, 'exclusive.project.image', 'commission_project', p.id, undefined, { mime, bytes: data.length });
    });
    return ok({ saved: true });
  });

  // ------------------------------------------------------------------ شركات التسويق
  const shapeMk = (m: any) => ({ id: m.id, name: m.name, kind: m.kind, kindAr: m.kind === 'fixed' ? 'راتب ثابت' : 'عمولة على المبيعات',
    defaultPct: n(m.default_pct), monthlyFee: n(m.monthly_fee), phone: m.phone, status: m.status });

  r.get('/marketing-companies', async (req) => {
    const a = await authenticate(db, req);
    if (!canReserve(a) && !canSeeAll(a) && !canManageCompanies(a)) throw forbidden();
    const rows = await db.query(`SELECT * FROM marketing_companies ${canManageCompanies(a) ? '' : `WHERE status = 'active'`} ORDER BY status, name`);
    let totals: Record<string, any> = {};
    if (canFinance(a)) {
      const t = await db.query(`
        SELECT m.id,
          COALESCE((SELECT sum(u.unit_price * u.mk_pct / 100) FROM ex_units u WHERE u.mk_company_id = m.id AND u.status = 'contracted'), 0)
            + COALESCE((SELECT sum(u.unit_price * u.partner_pct / 100) FROM ex_units u WHERE u.partner_company_id = m.id AND u.status = 'contracted'), 0) AS earned,
          COALESCE((SELECT sum(x.amount_egp) FROM cash_expenses x WHERE x.marketing_company_id = m.id AND x.status = 'posted' AND (to_jsonb(x) ->> 'campaign_id') IS NULL), 0) AS paid,  -- 120: not the ad budget
          (SELECT count(*) FROM ex_units u WHERE u.mk_company_id = m.id AND u.status <> 'cancelled')::int AS units
          FROM marketing_companies m`);
      totals = Object.fromEntries(t.rows.map((x) => [x.id, { earned: r2(n(x.earned)), paid: r2(n(x.paid)), units: x.units,
        due: r2(Math.max(n(x.earned) - n(x.paid), 0)) }]));
    }
    return ok({ companies: rows.rows.map((m) => ({ ...shapeMk(m), totals: totals[m.id] })), canManage: canManageCompanies(a) });
  });

  r.post('/marketing-companies', async (req) => {
    const a = await authenticate(db, req);
    if (!canManageCompanies(a)) throw forbidden();
    const b = obj(req.body);
    const name = str(b, 'name', { min: 2, max: 120 })!.trim();
    const kind = oneOf(b, 'kind', ['fixed', 'commission'] as const)!;
    const m = await db.tx(async (q) => {
      if (await one(q, `SELECT 1 FROM marketing_companies WHERE lower(trim(name)) = lower(trim($1))`, [name])) throw conflict('فيه شركة بنفس الاسم');
      const x = await one(q, `INSERT INTO marketing_companies (name, kind, default_pct, monthly_fee, phone, created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
        [name, kind, kind === 'commission' ? pct(b, 'defaultPct', 0) : 0, kind === 'fixed' ? (num(b, 'monthlyFee', { optional: true, min: 0, max: 100_000_000 }) ?? 0) : 0,
          (str(b, 'phone', { optional: true, max: 30 }) ?? '').trim(), a.id]);
      await audit(q, a.id, 'marketing_company.create', 'marketing_company', x.id, undefined, x);
      return x;
    });
    return ok({ company: shapeMk(m) }, 201);
  });

  r.patch('/marketing-companies/:id', async (req) => {
    const a = await authenticate(db, req);
    if (!canManageCompanies(a)) throw forbidden();
    if (!isUuid(req.params.id)) throw notFound();
    const b = obj(req.body);
    const m = await db.tx(async (q) => {
      await pinTo(q, 'crm');
      const o = await one(q, `SELECT * FROM marketing_companies WHERE id = $1 FOR UPDATE`, [req.params.id]);
      if (!o) throw notFound();
      const x = await one(q, `UPDATE marketing_companies SET name = $2, default_pct = $3, monthly_fee = $4, phone = $5, status = $6 WHERE id = $1 RETURNING *`,
        [o.id, (str(b, 'name', { optional: true, min: 2, max: 120 }) ?? o.name).trim(), pct(b, 'defaultPct', n(o.default_pct)),
          num(b, 'monthlyFee', { optional: true, min: 0, max: 100_000_000 }) ?? n(o.monthly_fee), (str(b, 'phone', { optional: true, max: 30 }) ?? o.phone).trim(),
          oneOf(b, 'status', ['active', 'inactive'] as const, true) ?? o.status]);
      await audit(q, a.id, 'marketing_company.update', 'marketing_company', o.id, o, x);
      return x;
    });
    return ok({ company: shapeMk(m) });
  });
};

/** For the owner's dashboard: every exclusive project's totals in one go. */
/**
 * For the cashbox (المالك / المدير العام):
 *  خزنة المشاريع — the owners' money held, per exclusive project (حجز / تعاقد / أقساط in, paid to the owner, commission moved);
 *  العمولات — due (earned) / entered the commissions / still to collect;
 *  عمولات متوقعة — the reservations' commissions, in the month each is expected to become a contract.
 */
export async function salesMoneyOverview(q: Q, from: string | null = null, to: string | null = null) {
  const ps = await q.query(`SELECT * FROM commission_projects ORDER BY created_at`);
  const { stats, units } = await projectStats(q, ps.rows.map((p) => p.id));
  // a period (Cairo days) or every month; the money held now (في الأمانة / المستحق) is always today's
  const vals: unknown[] = [];
  const range = (col: string) => {
    const c: string[] = [];
    if (from) { vals.push(from); c.push(`${col} >= ($${vals.length}::date AT TIME ZONE 'Africa/Cairo')`); }
    if (to) { vals.push(to); c.push(`${col} < (($${vals.length}::date + 1) AT TIME ZONE 'Africa/Cairo')`); }
    return c.length ? ' AND ' + c.join(' AND ') : '';
  };
  const inDay = (v: unknown) => {
    if (!v) return false;
    const d = local(v instanceof Date ? v : new Date(String(v))).date;
    return (!from || d >= from) && (!to || d <= to);
  };
  vals.length = 0;
  const rin = await q.query(`SELECT u.project_id, r.kind, sum(r.amount_egp) AS s FROM cash_receipts r JOIN ex_units u ON u.id = r.ex_unit_id
                              WHERE r.status = 'posted' ${range('r.occurred_at')} GROUP BY 1, 2`, vals);
  vals.length = 0;
  const xout = await q.query(`SELECT COALESCE(x.ex_project_id, u.project_id) AS project_id, x.ex_kind, sum(x.amount_egp) AS s
                                FROM cash_expenses x LEFT JOIN ex_units u ON u.id = x.ex_unit_id
                               WHERE x.status = 'posted' AND x.ex_kind IS NOT NULL ${range('COALESCE(x.approved_at, x.occurred_at)')} GROUP BY 1, 2`, vals);
  vals.length = 0;
  const tr = await q.query(`SELECT project_id, unit_id, sum(amount_egp) AS s FROM ex_commission_transfers WHERE true ${range('created_at')} GROUP BY 1, 2`, vals);
  vals.length = 0;
  const cr = await q.query(`SELECT project_id, commission_unit_id AS unit_id, sum(amount_egp) AS s FROM cash_receipts
                             WHERE kind = 'commission' AND status = 'posted' ${range('occurred_at')} GROUP BY 1, 2`, vals);
  const pick = (rows: any[], f: (x: any) => boolean) => r2(rows.filter(f).reduce((t, x) => t + n(x.s), 0));
  const projects = ps.rows.filter((p) => p.kind === 'exclusive').map((p) => {
    const st = stats[p.id];
    const kin = (k: string) => pick(rin.rows, (x) => x.project_id === p.id && x.kind === k);
    return { id: p.id, name: p.name, ownerName: p.owner_name, status: p.status,
      reservation: kin('reservation'), contract: kin('down_payment'), installments: kin('installment'),
      refunded: pick(xout.rows, (x) => x.project_id === p.id && x.ex_kind === 'refund'),
      paidToOwner: pick(xout.rows, (x) => x.project_id === p.id && x.ex_kind === 'owner_payout'),
      commissionMoved: pick(tr.rows, (x) => x.project_id === p.id),
      collected: st.collected, pendingPayout: st.owner.pendingPayout, inTrust: st.owner.inTrust, ownerDue: st.owner.due, units: st.units };
  }).sort((a, b) => b.inTrust - a.inTrust);
  // العمولات: due = what the units contracted in the period earned; entered = what came in during the period
  const contracted = units.filter((u) => u.status === 'contracted' && (!from && !to ? true : inDay(u.contracted_at)));
  vals.length = 0;
  const legacy = await one(q, `SELECT
      COALESCE((SELECT sum(sales_amount + manager_amount + company_amount) FROM commission_requests WHERE status = 'approved' AND ex_unit_id IS NULL
                ${range('decided_at')}), 0) AS due`, vals);
  const legacyGot = pick(cr.rows, (x) => !x.unit_id);
  const unitGot = (id: string) => pick(tr.rows, (x) => x.unit_id === id) + pick(cr.rows, (x) => x.unit_id === id);
  const periodic = !!(from || to);
  const due = r2(contracted.reduce((t, u) => t + u.earned, 0) + n(legacy.due));
  const collected = r2(pick(tr.rows, () => true) + pick(cr.rows, () => true));
  const remaining = r2(contracted.reduce((t, u) => t + u.receivable, 0) + Math.max(n(legacy.due) - legacyGot, 0));
  // every project (حصري + تسويق), the busiest first
  const open = units.filter((u) => ['reserving', 'reserved', 'contract_pending'].includes(u.status));
  const ymOf = (v: unknown) => (v ? String(v instanceof Date ? v.toISOString() : v).slice(0, 7) : '');
  const expectedIn = (u: any) => {
    if (!periodic) return true;
    const m = ymOf(u.expected_contract_date);
    return !!m && (!from || m >= from.slice(0, 7)) && (!to || m <= to.slice(0, 7));
  };
  const byProject = ps.rows.map((p) => {
    const us = contracted.filter((u) => u.project_id === p.id);
    const d = r2(us.reduce((t, u) => t + u.earned, 0));
    const c = r2(pick(tr.rows, (x) => x.project_id === p.id) + pick(cr.rows, (x) => x.project_id === p.id && x.unit_id));
    const expected = r2(open.filter((u) => u.project_id === p.id && expectedIn(u)).reduce((t, u) => t + u.potential, 0));
    return { id: p.id, name: p.name, kind: p.kind, status: p.status, due: d, collected: c, remaining: r2(us.reduce((t, u) => t + u.receivable, 0)),
      upcoming: r2(us.reduce((t, u) => t + u.upcoming, 0)), expected, units: us.length };
  }).sort((a, b) => b.remaining - a.remaining || b.due - a.due || b.expected - a.expected);
  // عمولات متوقعة: by the month the reservation is expected to become a contract
  const months = new Map<string, { month: string; amount: number; units: any[] }>();
  for (const u of open.filter(expectedIn)) {
    const d = ymOf(u.expected_contract_date);
    const m = months.get(d) ?? { month: d, amount: 0, units: [] };
    m.amount = r2(m.amount + u.potential);
    m.units.push({ id: u.id, projectId: u.project_id, projectName: u.project_name, unitNo: u.unit_no, clientName: u.client_name, salesName: u.sales_name,
      amount: u.potential, expectedContractDate: isoDay(u.expected_contract_date) });
    months.set(d, m);
  }
  const expected = [...months.values()].sort((a, b) => (a.month || '9999').localeCompare(b.month || '9999'));
  return {
    period: { from, to },
    projectsBox: { total: r2(projects.reduce((t, p) => t + p.inTrust, 0)), projects },
    commissions: { due, collected, remaining, upcoming: r2(contracted.reduce((t, u) => t + u.upcoming, 0)), byProject,
      units: contracted.map((u) => ({ id: u.id, projectId: u.project_id, projectName: u.project_name, projectKind: u.project_kind, unitNo: u.unit_no,
        clientName: u.client_name, salesName: u.sales_name, due: r2(u.earned), collected: r2(periodic ? unitGot(u.id) : u.commissionCollected),
        remaining: r2(u.receivable), upcoming: r2(u.upcoming), contractedAt: u.contracted_at })).sort((x, y) => y.remaining - x.remaining),
      legacy: { due: r2(n(legacy.due)), collected: legacyGot } },
    expectedCommissions: { total: r2(expected.reduce((t, m) => t + m.amount, 0)), months: expected },
  };
}

export async function exclusiveTotals(q: Q) {
  const ps = await q.query(`SELECT * FROM commission_projects WHERE kind = 'exclusive' ORDER BY created_at`);
  const { stats } = await projectStats(q, ps.rows.map((p) => p.id));
  return ps.rows.map((p) => ({ id: p.id, name: p.name, ownerName: p.owner_name, status: p.status, ...stats[p.id] }));
}

/** 118 (split): a merged project's crm rows join the target project — in crm, once (a consequence: never refuses) */
export const projectMergedCrm = defineCommand<{ from: string; into: string }>('exclusive.project_merged_crm', 'crm', async (q, { from, into }) => {
  const move = async (table: string) => { await q.query(`UPDATE ${table} SET project_id = $2 WHERE project_id = $1`, [from, into]); };
  await move('leads');
  await move('lead_campaigns');
  // 120: a campaign split between projects: the merged project's share joins the target's
  const splits = await q.query(`SELECT id, project_shares FROM lead_campaigns WHERE (to_jsonb(lead_campaigns) -> 'project_shares') @> $1::jsonb`,
    [JSON.stringify([{ projectId: from }])]);
  for (const cp of splits.rows) {
    const m = new Map<string, number>();
    for (const x of cp.project_shares as { projectId: string; sharePct: number }[]) {
      const k = x.projectId === from ? into : x.projectId;
      m.set(k, (m.get(k) ?? 0) + Number(x.sharePct));
    }
    const shares = m.size > 1 ? [...m].map(([projectId, sharePct]) => ({ projectId, sharePct })) : [];
    await q.query(`UPDATE lead_campaigns SET project_shares = $2::jsonb WHERE id = $1`, [cp.id, JSON.stringify(shares)]);
  }
  await move('lead_requests');
  await move('deals');
  await move('lead_routes');
});
