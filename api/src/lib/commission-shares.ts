import { one, type Q } from '../db.ts';
import { invalid } from '../http/errors.ts';
import { isUuid } from '../http/validate.ts';
import { sideRead } from '../split/outbox.ts';

/**
 * عمولات المشاريع (115, owner decision 2026-12-10): the staff and marketing commissions are a SHARE OF THE COMMISSION —
 *  حصري: of the commission at the contract (contract_pct, 3%); the installments' commission is all the office's.
 *  تسويق: of the whole commission (total_pct, 3%).
 *  السيلز 20% · مدير المبيعات 5% · شركة التسويق: 5% when the lead came from its campaign, and 1% of every sale of the
 *  project it is the commission partner of. Only a marketing company working by commission is paid; a salaried one is not.
 *  A lead channel adds / takes points from the salesperson's and the sales manager's share; the difference is the office's.
 *
 * Every screen, report and payroll keeps reading the price-% columns (sales_pct …): they are worked out here,
 * base × share ÷ 100, on the project (its current split) and frozen on the unit when it is reserved.
 */
export interface Shares { sales: number; manager: number; mkCampaign: number; mkPartner: number }
export const DEFAULT_SHARES: Shares = { sales: 20, manager: 5, mkCampaign: 5, mkPartner: 1 };

const r4 = (v: number) => Math.round(v * 10_000) / 10_000;
const n = (v: unknown) => (v == null || v === '' ? 0 : Number(v));

/** the commission the split is taken from: the contract's of a حصري project, the whole of a تسويق one */
export const projectBase = (p: { kind: string; contract_pct: unknown; total_pct: unknown }) =>
  p.kind === 'exclusive' && p.contract_pct != null ? n(p.contract_pct) : n(p.total_pct);

export const sharesOf = (p: any): Shares => ({
  sales: p.sales_share != null ? n(p.sales_share) : DEFAULT_SHARES.sales,
  manager: p.manager_share != null ? n(p.manager_share) : DEFAULT_SHARES.manager,
  mkCampaign: p.mk_campaign_share != null ? n(p.mk_campaign_share) : DEFAULT_SHARES.mkCampaign,
  mkPartner: p.mk_partner_share != null ? n(p.mk_partner_share) : DEFAULT_SHARES.mkPartner,
});

/**
 * An older app sends the split as % of the price (salesPct / managerPct / marketingPct): read as the same share of the
 * commission (÷ base × 100), so whichever screen edits a project its shares and its % never disagree.
 */
export function legacyShares(b: Record<string, unknown>, base: number) {
  if (!(base > 0)) return b;
  const conv = (from: string, to: string) => {
    if (b[to] === undefined && b[from] !== undefined && b[from] !== null && b[from] !== '' && Number.isFinite(Number(b[from]))) {
      b[to] = r4(Number(b[from]) * 100 / base);
    }
  };
  const was = b.salesShare === undefined && b.managerShare === undefined;
  conv('salesPct', 'salesShare'); conv('managerPct', 'managerShare'); conv('marketingPct', 'mkCampaignShare');
  // the old screens checked only sales + manager (+ company) against the total: the marketing shares are not theirs to fit
  if (was && (b.salesShare !== undefined || b.managerShare !== undefined)) Object.defineProperty(b, '__legacy', { value: true });
  return b;
}

/** the shares a request sets (each 0–100 %, together within the commission), the rest as they were */
export function readShares(b: Record<string, unknown>, old: Shares = DEFAULT_SHARES): Shares {
  const one = (key: string, was: number) => {
    if (b[key] === undefined || b[key] === null || b[key] === '') return was;
    const v = Number(b[key]);
    if (!Number.isFinite(v) || v < 0 || v > 100) throw invalid('النسبة لازم تكون من 0 لـ 100٪ من العمولة', { field: key });
    return r4(v);
  };
  const s = { sales: one('salesShare', old.sales), manager: one('managerShare', old.manager), mkCampaign: one('mkCampaignShare', old.mkCampaign),
    mkPartner: one('mkPartnerShare', old.mkPartner) };
  if (s.sales + s.manager > 100 + 1e-9 || (!(b as any).__legacy && s.sales + s.manager + s.mkCampaign + s.mkPartner > 100 + 1e-9)) {
    throw invalid('مجموع نسب السيلز والمدير وشركات التسويق أكبر من العمولة', { field: 'salesShare' });
  }
  return s;
}

/** the project's marketing partner: a marketing company working by commission (null clears it) */
export async function readPartner(q: Q, b: Record<string, unknown>, old: string | null): Promise<string | null> {
  if (b.partnerCompanyId === undefined) return old;
  if (b.partnerCompanyId === null || b.partnerCompanyId === '') return null;
  const c = typeof b.partnerCompanyId === 'string' && isUuid(b.partnerCompanyId) ? await one(q, `SELECT id, kind FROM marketing_companies WHERE id = $1`, [b.partnerCompanyId]) : null;
  if (!c) throw invalid('اختار شركة التسويق', { field: 'partnerCompanyId' });
  if (c.kind !== 'commission') throw invalid('شركة التسويق الشريكة لازم تكون شغالة بالعمولة (اللي بمرتب ملهاش عمولة)', { field: 'partnerCompanyId' });
  return c.id;
}

/**
 * The project's shares (when given), its partner, and its price-% worked out from them — after every create / edit / kind
 * change. A new total / contract % goes in the same statement (the split must always add up to the total — 026).
 */
export async function applyProjectShares(q: Q, projectId: string, s?: Shares, partner?: string | null,
    set: { total?: number; contract?: number } = {}) {
  const p = await one(q, `SELECT * FROM commission_projects WHERE id = $1`, [projectId]);
  const total = set.total ?? n(p.total_pct);
  const contract = set.contract !== undefined ? set.contract : p.contract_pct;
  const sh = s ?? sharesOf(p);
  const base = projectBase({ kind: p.kind, contract_pct: contract, total_pct: total });
  const sales = r4(base * sh.sales / 100), manager = r4(base * sh.manager / 100);
  return one(q, `UPDATE commission_projects SET total_pct = $2, contract_pct = $3, sales_share = $4, manager_share = $5, mk_campaign_share = $6,
      mk_partner_share = $7, partner_company_id = $8, sales_pct = $9, manager_pct = $10, marketing_pct = $11, company_pct = $12
    WHERE id = $1 RETURNING *`,
    [projectId, total, contract, sh.sales, sh.manager, sh.mkCampaign, sh.mkPartner, partner !== undefined ? partner : p.partner_company_id,
      sales, manager, Math.min(r4(base * sh.mkCampaign / 100), r4(total - sales - manager)), r4(total - sales - manager)]);
}

/**
 * A unit's split when it is reserved (price-% of the unit): the project's shares, the lead channel's points for the
 * salesperson / the sales manager, the campaign's marketing company (by commission) and the project's partner.
 */
export async function unitShares(q: Q, p: any, lead: { channel_id?: string | null } | null, mk: { id: string; kind?: string } | null) {
  const base = projectBase(p), sh = sharesOf(p);
  const ch = lead?.channel_id
    // split: the channel (crm) read from the sale's (finance) transaction — a display/split input, never written back
    ? (await sideRead(q, `SELECT sales_adj, manager_adj FROM lead_channels WHERE id = $1`, [lead.channel_id])).rows[0] ?? null : null;
  const clamp = (v: number) => Math.min(Math.max(v, 0), 100);
  let sales = clamp(sh.sales + n(ch?.sales_adj)), manager = clamp(sh.manager + n(ch?.manager_adj));
  const mkKind = mk ? (mk.kind ?? (await one(q, `SELECT kind FROM marketing_companies WHERE id = $1`, [mk.id]))?.kind) : null;
  const partner = p.partner_company_id
    ? await one(q, `SELECT id FROM marketing_companies WHERE id = $1 AND kind = 'commission' AND status = 'active'`, [p.partner_company_id]) : null;
  // F-06 (audit 2026-12-11): a channel's points never take the staff past the commission — the salesperson, the
  // manager and the marketing companies together get at most 100% of it (the office never goes below zero).
  // What is over comes off the channel's bonus: the salesperson's first, then the manager's (never below 0).
  const room = Math.max(0, 100 - (mk && mkKind === 'commission' ? sh.mkCampaign : 0) - (partner ? sh.mkPartner : 0));
  let over = sales + manager - room;
  if (over > 1e-9) { const cut = Math.min(over, Math.max(0, sales - Math.min(sh.sales, sales))); sales -= cut; over -= cut; }
  if (over > 1e-9) { const cut = Math.min(over, Math.max(0, manager - Math.min(sh.manager, manager))); manager -= cut; over -= cut; }
  if (over > 1e-9) { const cut = Math.min(over, sales); sales -= cut; over -= cut; }
  if (over > 1e-9) { manager = Math.max(0, manager - over); }
  return {
    salesPct: r4(base * sales / 100), managerPct: r4(base * manager / 100),
    // a project with no campaign share keeps the marketing company's own % of the price (as before 115)
    mkPct: mk && mkKind === 'commission' ? (sh.mkCampaign > 0 ? r4(base * sh.mkCampaign / 100) : n((mk as any).default_pct)) : 0,
    partnerCompanyId: partner?.id ?? null, partnerPct: partner ? r4(base * sh.mkPartner / 100) : 0,
    shares: { sales, manager },
  };
}
