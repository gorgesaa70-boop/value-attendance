import { ok, type Module } from '../ctx.ts';
import { one, type Q } from '../db.ts';
import { AppError, conflict, forbidden, invalid, notFound } from '../http/errors.ts';
import { date, isUuid, num, obj, str } from '../http/validate.ts';
import { audit, authenticate, has, type Actor } from '../auth/context.ts';
import { canHrOperate, canOffice } from './cash.ts';
import { commissionOf, companyOtpInstalled, feeOf } from './company-payouts.ts';
import { pinTo } from '../split/outbox.ts';

/**
 * 120 (owner, 2026-12-11) — a campaign's money from every side:
 *  • the campaign: its real expenses (cashbox expenses linked to it: ميزانية إعلانات / تصوير ومحتوى / مطبوعات / أخرى)
 *    against its planned budget (lead_campaigns.cost), and what it brought (leads, reservations, contracts, commission);
 *  • the project: each project's share of its campaigns (a campaign may be split between projects; mostly it is one);
 *  • the marketing company: its fee / commission as before, and the ad budget it was handed — money it holds until it
 *    reports what it spent on the ads (campaign_spend_reports). handed − reported = still with the company.
 * Read: whoever works a cashbox or sets up the campaigns. Recording a company's spend report: whoever works a cashbox.
 */
const N = (v: unknown) => Number(v ?? 0);
const r2 = (x: number) => Math.round(x * 100) / 100;
const iso = (d: unknown) => (d instanceof Date ? d.toISOString() : d == null ? null : String(d));
const day = (d: unknown) => iso(d)?.slice(0, 10) ?? null;
const canMoney = (a: Actor) => canOffice(a) || canHrOperate(a);
const canRead = (a: Actor) => canMoney(a) || has(a, 'leads.config');
export const ITEM_AR: Record<string, string> = { ad_budget: 'ميزانية إعلانات', content: 'تصوير ومحتوى', print: 'مطبوعات ودعاية', other: 'أخرى' };
const STATUS_AR: Record<string, string> = { posted: 'اتصرف', pending_approval: 'مستني الموافقة', awaiting_otp: 'مستني الكود', rejected: 'مرفوض', reversed: 'اتلغى' };
const WAITING = `('pending_approval', 'awaiting_otp')`;

/** each campaign's shares of projects: its split rows, or its own project at 100% */
const SHARES = `
  SELECT c.id AS campaign_id, (e ->> 'projectId')::uuid AS project_id, (e ->> 'sharePct')::numeric AS share_pct
    FROM lead_campaigns c CROSS JOIN LATERAL jsonb_array_elements(c.project_shares) e
  UNION ALL
  SELECT c.id, c.project_id, 100 FROM lead_campaigns c WHERE c.project_id IS NOT NULL AND jsonb_array_length(c.project_shares) = 0`;

/** a campaign's money: spent (posted) / waiting, by item; the ad budget handed and what the company reported */
export async function campaignMoney(q: Q, campaignId: string) {
  const s = await one(q, `SELECT
      COALESCE(sum(amount_egp) FILTER (WHERE status = 'posted'), 0) AS spent,
      COALESCE(sum(amount_egp) FILTER (WHERE status IN ${WAITING}), 0) AS waiting,
      COALESCE(sum(amount_egp) FILTER (WHERE status = 'posted' AND campaign_item = 'ad_budget'), 0) AS ad_budget,
      COALESCE(sum(amount_egp) FILTER (WHERE status = 'posted' AND campaign_item = 'content'), 0) AS content,
      COALESCE(sum(amount_egp) FILTER (WHERE status = 'posted' AND campaign_item = 'print'), 0) AS print,
      COALESCE(sum(amount_egp) FILTER (WHERE status = 'posted' AND campaign_item = 'other'), 0) AS other,
      (SELECT COALESCE(sum(amount_egp), 0) FROM campaign_spend_reports WHERE campaign_id = $1 AND status = 'recorded') AS reported
    FROM cash_expenses WHERE campaign_id = $1`, [campaignId]);
  const handed = r2(N(s.ad_budget)), reported = r2(N(s.reported));
  return {
    spent: r2(N(s.spent)), waiting: r2(N(s.waiting)),
    byItem: { ad_budget: handed, content: r2(N(s.content)), print: r2(N(s.print)), other: r2(N(s.other)) },
    handedToCompany: handed, reportedByCompany: reported, withCompany: r2(handed - reported),
  };
}

/** what a campaign brought: its leads (for one project: that project's), reservations, contracts and their commission */
export async function campaignResults(q: Q, campaignId: string, projectId: string | null = null) {
  const s = await one(q, `SELECT
      (SELECT count(*) FROM leads l WHERE l.campaign_id = $1 AND ($2::uuid IS NULL OR l.project_id = $2))::int AS leads,
      (SELECT count(*) FROM ex_units u JOIN leads l ON l.id = u.lead_id WHERE l.campaign_id = $1 AND u.status <> 'cancelled'
          AND ($2::uuid IS NULL OR u.project_id = $2))::int AS reservations,
      (SELECT count(*) FROM ex_units u JOIN leads l ON l.id = u.lead_id WHERE l.campaign_id = $1 AND u.status IN ('contracted', 'completed')
          AND ($2::uuid IS NULL OR u.project_id = $2))::int AS deals,
      (SELECT COALESCE(sum(u.unit_price * u.total_pct / 100), 0) FROM ex_units u JOIN leads l ON l.id = u.lead_id
        WHERE l.campaign_id = $1 AND u.status IN ('contracted', 'completed') AND ($2::uuid IS NULL OR u.project_id = $2)) AS commission`,
    [campaignId, projectId]);
  return { leads: s.leads, reservations: s.reservations, deals: s.deals, commission: r2(N(s.commission)) };
}
const ratios = (cost: number, x: { leads: number; reservations: number; deals: number; commission: number }) => ({
  costPerLead: x.leads ? r2(cost / x.leads) : null, costPerReservation: x.reservations ? r2(cost / x.reservations) : null,
  costPerDeal: x.deals ? r2(cost / x.deals) : null, roi: cost ? r2((x.commission - cost) / cost * 100) : null,
});

const shapeExpense = (x: any) => ({
  id: x.id, refNo: Number(x.ref_no), amount: r2(N(x.amount_egp)), item: x.campaign_item, itemAr: ITEM_AR[x.campaign_item] ?? x.campaign_item ?? 'مصروف',
  status: x.status, statusAr: STATUS_AR[x.status] ?? x.status, occurredAt: iso(x.occurred_at), cashbox: x.cashbox, paymentMethod: x.payment_method,
  beneficiary: x.beneficiary, reason: x.reason, campaignId: x.campaign_id ?? null, campaignName: x.campaign_name ?? null,
  companyName: x.company_name ?? null, recordedByName: x.recorded_by_name ?? null,
});
const shapeReport = (x: any) => ({
  id: x.id, amount: r2(N(x.amount_egp)), periodFrom: day(x.period_from), periodTo: day(x.period_to), note: x.note, status: x.status,
  campaignId: x.campaign_id, campaignName: x.campaign_name ?? null, createdAt: iso(x.created_at), recordedByName: x.recorded_by_name ?? null,
  voidReason: x.void_reason ?? null,
});

export const campaignSpendModule: Module = (r, { db }) => {
  // ------------------------------------------------------------------ the campaign
  r.get('/campaigns/:id/spend', async (req) => {
    const a = await authenticate(db, req);
    if (!canRead(a)) throw forbidden();
    if (!isUuid(req.params.id)) throw notFound();
    const c = await one(db, `SELECT c.*, p.name AS project_name, mk.name AS company_name, ch.name AS channel_name FROM lead_campaigns c
        LEFT JOIN commission_projects p ON p.id = c.project_id LEFT JOIN marketing_companies mk ON mk.id = c.marketing_company_id
        LEFT JOIN lead_channels ch ON ch.id = c.channel_id WHERE c.id = $1`, [req.params.id]);
    if (!c) throw notFound();
    const money = await campaignMoney(db, c.id);
    const results = await campaignResults(db, c.id);
    const shares = await db.query(`SELECT s.project_id, s.share_pct, p.name FROM (${SHARES}) s JOIN commission_projects p ON p.id = s.project_id
        WHERE s.campaign_id = $1 ORDER BY s.share_pct DESC, p.name`, [c.id]);
    const expenses = await db.query(`SELECT x.*, e.full_name AS recorded_by_name, mk.name AS company_name FROM cash_expenses x
        LEFT JOIN employees e ON e.id = x.recorded_by LEFT JOIN marketing_companies mk ON mk.id = x.marketing_company_id
        WHERE x.campaign_id = $1 ORDER BY x.occurred_at DESC LIMIT 500`, [c.id]);
    const reports = await db.query(`SELECT s.*, e.full_name AS recorded_by_name FROM campaign_spend_reports s
        LEFT JOIN employees e ON e.id = s.recorded_by WHERE s.campaign_id = $1 ORDER BY s.created_at DESC`, [c.id]);
    const budget = r2(N(c.cost));
    return ok({
      campaign: { id: c.id, name: c.name, channelName: c.channel_name ?? null, projectId: c.project_id ?? null, projectName: c.project_name ?? null,
        companyId: c.marketing_company_id ?? null, companyName: c.company_name ?? null, startsOn: day(c.starts_on), endsOn: day(c.ends_on), active: c.active },
      budget, ...money, budgetLeft: budget ? r2(budget - money.spent) : null, budgetUsedPct: budget ? r2(money.spent / budget * 100) : null,
      results: { ...results, ...ratios(money.spent, results) },
      projects: shares.rows.map((s) => ({ projectId: s.project_id, name: s.name, sharePct: r2(N(s.share_pct)), spent: r2(money.spent * N(s.share_pct) / 100) })),
      split: shares.rows.length > 1,
      expenses: expenses.rows.map(shapeExpense), reports: reports.rows.map(shapeReport),
      can: { addExpense: canMoney(a), report: canMoney(a) && !!c.marketing_company_id, split: canMoney(a) || has(a, 'leads.config') },
      items: Object.entries(ITEM_AR).map(([key, name]) => ({ key, name })),
    });
  });

  /** a campaign shared by several projects: [{projectId, sharePct}] adding up to 100; [] = the whole campaign is its project's */
  r.put('/campaigns/:id/projects', async (req) => {
    const a = await authenticate(db, req);
    if (!(canMoney(a) || has(a, 'leads.config'))) throw forbidden();
    if (!isUuid(req.params.id)) throw notFound();
    const list = obj(req.body).shares;
    if (!Array.isArray(list) || list.length > 20) throw invalid('التوزيع مش صحيح', { field: 'shares' });
    const shares = list.map((x, i) => {
      const o = obj(x);
      const projectId = typeof o.projectId === 'string' && isUuid(o.projectId) ? o.projectId : null;
      if (!projectId) throw invalid('اختار المشروع', { field: `shares.${i}.projectId` });
      return { projectId, sharePct: num(o, 'sharePct', { min: 0.01, max: 100 })! };
    });
    if (new Set(shares.map((s) => s.projectId)).size !== shares.length) throw invalid('المشروع متكرر في التوزيع', { field: 'shares' });
    if (shares.length === 1) throw invalid('التوزيع لمشروعين أو أكتر — لمشروع واحد اختاره في الحملة نفسها', { field: 'shares' });
    if (shares.length && Math.abs(shares.reduce((t, s) => t + s.sharePct, 0) - 100) > 0.01) {
      throw invalid('مجموع النسب لازم يبقى 100%', { field: 'shares', reason: 'not_100' });
    }
    await db.tx(async (q) => {
      await pinTo(q, 'crm');
      const c = await one(q, `SELECT id, project_shares FROM lead_campaigns WHERE id = $1 FOR UPDATE`, [req.params.id]);
      if (!c) throw notFound();
      for (const s of shares) {
        if (!(await one(q, `SELECT 1 FROM commission_projects WHERE id = $1 AND status NOT IN ('archived', 'merged')`, [s.projectId]))) {
          throw invalid('اختار مشروع موجود', { field: 'shares' });
        }
      }
      const before = c.project_shares;
      await q.query(`UPDATE lead_campaigns SET project_shares = $2::jsonb WHERE id = $1`, [c.id, JSON.stringify(shares)]);
      // the campaign's own project: the biggest share (so its lists / leads keep a project)
      if (shares.length) {
        const main = [...shares].sort((x, y) => y.sharePct - x.sharePct)[0];
        await q.query(`UPDATE lead_campaigns SET project_id = $2 WHERE id = $1 AND (project_id IS NULL OR NOT project_id = ANY($3::uuid[]))`,
          [c.id, main.projectId, shares.map((s) => s.projectId)]);
      }
      await audit(q, a.id, 'campaign.projects', 'lead_campaign', c.id, { shares: before }, { shares });
    });
    return ok({ ok: true });
  });

  // ------------------------------------------------------------------ the company's spend report (of the ad budget)
  r.post('/campaigns/:id/spend-reports', async (req) => {
    const a = await authenticate(db, req);
    if (!canMoney(a)) throw forbidden('تسجيل صرف الشركة لمسؤول الخزنة');
    if (!isUuid(req.params.id)) throw notFound();
    const b = obj(req.body);
    const amount = r2(num(b, 'amount', { min: 0.01, max: 1_000_000_000 })!);
    const from = date(b, 'periodFrom', true) ?? null, to = date(b, 'periodTo', true) ?? null;
    if (from && to && to < from) throw invalid('آخر المدة قبل أولها', { field: 'periodTo' });
    const note = (str(b, 'note', { optional: true, max: 1000 }) ?? '').trim();
    const out = await db.tx(async (q) => {
      // the report is a finance row (the ad budget's balance): the transaction runs in finance, where the campaign is the
      // read-only copy (split/replicas.ts); one database: nothing changes
      await pinTo(q, 'finance');
      const c = await one(q, `SELECT id, marketing_company_id FROM lead_campaigns WHERE id = $1 FOR UPDATE`, [req.params.id]);
      if (!c) throw notFound();
      if (!c.marketing_company_id) throw new AppError('conflict', 'الحملة دي مالهاش شركة تسويق', { reason: 'campaign_without_company' });
      const x = await one(q, `INSERT INTO campaign_spend_reports (campaign_id, company_id, amount_egp, period_from, period_to, note, recorded_by)
          VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`, [c.id, c.marketing_company_id, amount, from, to, note, a.id]);
      await audit(q, a.id, 'campaign.spend_report', 'campaign_spend_report', x.id, undefined, { campaignId: c.id, company: c.marketing_company_id, amount, from, to });
      return x;
    });
    return ok({ report: shapeReport(out), money: await campaignMoney(db, req.params.id) }, 201);
  });

  r.post('/campaigns/:id/spend-reports/:rid/void', async (req) => {
    const a = await authenticate(db, req);
    if (!canMoney(a)) throw forbidden();
    if (!isUuid(req.params.id) || !isUuid(req.params.rid)) throw notFound();
    const reason = str(obj(req.body), 'reason', { min: 3, max: 500 })!.trim();
    await db.tx(async (q) => {
      const x = await one(q, `SELECT * FROM campaign_spend_reports WHERE id = $1 AND campaign_id = $2 FOR UPDATE`, [req.params.rid, req.params.id]);
      if (!x) throw notFound();
      if (x.status === 'void') throw conflict('التقرير ده اتلغى قبل كده');
      await q.query(`UPDATE campaign_spend_reports SET status = 'void', voided_by = $2, voided_at = now(), void_reason = $3 WHERE id = $1`, [x.id, a.id, reason]);
      await audit(q, a.id, 'campaign.spend_report.void', 'campaign_spend_report', x.id, { status: 'recorded', amount: N(x.amount_egp) }, { status: 'void', reason });
    });
    return ok({ ok: true });
  });

  // ------------------------------------------------------------------ the project
  r.get('/campaigns/by-project/:id', async (req) => {
    const a = await authenticate(db, req);
    if (!canRead(a)) throw forbidden();
    if (!isUuid(req.params.id)) throw notFound();
    const p = await one(db, `SELECT id, name FROM commission_projects WHERE id = $1`, [req.params.id]);
    if (!p) throw notFound();
    const cs = await db.query(`SELECT c.id, c.name, c.cost, c.active, c.starts_on, c.ends_on, s.share_pct, ch.name AS channel_name, mk.name AS company_name,
          jsonb_array_length(c.project_shares) AS split
        FROM (${SHARES}) s JOIN lead_campaigns c ON c.id = s.campaign_id
        LEFT JOIN lead_channels ch ON ch.id = c.channel_id LEFT JOIN marketing_companies mk ON mk.id = c.marketing_company_id
       WHERE s.project_id = $1 ORDER BY c.created_at DESC`, [p.id]);
    const campaigns = [];
    const byChannel = new Map<string, number>(), byCompany = new Map<string, number>(), byItem: Record<string, number> = {};
    let spent = 0, waiting = 0, budget = 0, withCompany = 0;
    const tot = { leads: 0, reservations: 0, deals: 0, commission: 0 };
    for (const c of cs.rows) {
      const share = N(c.share_pct) / 100;
      const m = await campaignMoney(db, c.id);
      const res = await campaignResults(db, c.id, c.split ? p.id : null);
      const mine = r2(m.spent * share);
      spent += mine; waiting += m.waiting * share; budget += N(c.cost) * share; withCompany += m.withCompany * share;
      for (const [k, v] of Object.entries(m.byItem)) byItem[k] = (byItem[k] ?? 0) + v * share;
      const ch = c.channel_name ?? 'بدون قناة', co = c.company_name ?? 'من غير شركة';
      byChannel.set(ch, (byChannel.get(ch) ?? 0) + mine); byCompany.set(co, (byCompany.get(co) ?? 0) + mine);
      for (const k of Object.keys(tot) as (keyof typeof tot)[]) tot[k] += res[k];
      campaigns.push({ id: c.id, name: c.name, active: c.active, channelName: c.channel_name ?? null, companyName: c.company_name ?? null,
        startsOn: day(c.starts_on), endsOn: day(c.ends_on), sharePct: r2(N(c.share_pct)), budget: r2(N(c.cost) * share), spent: mine,
        withCompany: r2(m.withCompany * share), ...res, ...ratios(mine, res) });
    }
    // by month: each campaign expense's month, at the project's share
    const months = await db.query(`SELECT to_char(x.occurred_at AT TIME ZONE 'Africa/Cairo', 'YYYY-MM') AS month, sum(x.amount_egp * s.share_pct / 100) AS spent
        FROM cash_expenses x JOIN (${SHARES}) s ON s.campaign_id = x.campaign_id
       WHERE s.project_id = $1 AND x.status = 'posted' GROUP BY 1 ORDER BY 1 DESC LIMIT 24`, [p.id]);
    const list = (m: Map<string, number>) => [...m.entries()].map(([name, v]) => ({ name, spent: r2(v) })).sort((x, y) => y.spent - x.spent);
    tot.commission = r2(tot.commission);
    return ok({
      project: { id: p.id, name: p.name },
      totals: { budget: r2(budget), spent: r2(spent), waiting: r2(waiting), withCompany: r2(withCompany), ...tot, ...ratios(r2(spent), tot) },
      byItem: Object.entries(ITEM_AR).map(([key, name]) => ({ key, name, spent: r2(byItem[key] ?? 0) })),
      byChannel: list(byChannel), byCompany: list(byCompany),
      byMonth: months.rows.map((x) => ({ month: x.month, spent: r2(N(x.spent)) })),
      campaigns,
    });
  });

  // ------------------------------------------------------------------ the marketing company's statement
  r.get('/marketing-companies/:id/statement', async (req) => {
    const a = await authenticate(db, req);
    if (!canMoney(a)) throw forbidden();
    if (!isUuid(req.params.id)) throw notFound();
    const c = await one(db, `SELECT * FROM marketing_companies WHERE id = $1`, [req.params.id]);
    if (!c) throw notFound();
    // its fee / commission (as the salaries / commissions pages pay it), when the payment module is installed
    let fee: unknown = null;
    if (await companyOtpInstalled(db)) {
      if (c.kind === 'fixed') {
        const months = await db.query(`SELECT to_char(m, 'YYYY-MM') AS month FROM generate_series(date_trunc('month', $1::timestamptz AT TIME ZONE 'Africa/Cairo'),
            date_trunc('month', now() AT TIME ZONE 'Africa/Cairo'), interval '1 month') m ORDER BY m DESC LIMIT 12`, [c.created_at]);
        const rows = [];
        for (const m of months.rows) rows.push({ month: m.month, ...await feeOf(db, c, `${m.month}-01`) });
        fee = { kind: 'fixed', kindAr: 'راتب ثابت', monthlyFee: r2(N(c.monthly_fee)), months: rows,
          left: r2(rows.reduce((t, x) => t + Math.max(x.left, 0), 0)) };
      } else {
        fee = { kind: 'commission', kindAr: 'عمولة على المبيعات', ...await commissionOf(db, c) };
      }
    }
    const camps = await db.query(`SELECT c.id, c.name, c.active, p.name AS project_name FROM lead_campaigns c LEFT JOIN commission_projects p ON p.id = c.project_id
        WHERE c.marketing_company_id = $1 OR EXISTS (SELECT 1 FROM cash_expenses x WHERE x.campaign_id = c.id AND x.marketing_company_id = $1)
           OR EXISTS (SELECT 1 FROM campaign_spend_reports s WHERE s.campaign_id = c.id AND s.company_id = $1)
       ORDER BY c.created_at DESC`, [c.id]);
    const campaigns = [];
    let handed = 0, reported = 0, waiting = 0;
    for (const cp of camps.rows) {
      const s = await one(db, `SELECT
          COALESCE((SELECT sum(amount_egp) FROM cash_expenses WHERE campaign_id = $1 AND marketing_company_id = $2 AND campaign_item = 'ad_budget' AND status = 'posted'), 0) AS handed,
          COALESCE((SELECT sum(amount_egp) FROM cash_expenses WHERE campaign_id = $1 AND marketing_company_id = $2 AND campaign_item = 'ad_budget' AND status IN ${WAITING}), 0) AS waiting,
          COALESCE((SELECT sum(amount_egp) FROM campaign_spend_reports WHERE campaign_id = $1 AND company_id = $2 AND status = 'recorded'), 0) AS reported`, [cp.id, c.id]);
      handed += N(s.handed); reported += N(s.reported); waiting += N(s.waiting);
      campaigns.push({ id: cp.id, name: cp.name, active: cp.active, projectName: cp.project_name ?? null, handed: r2(N(s.handed)), waiting: r2(N(s.waiting)),
        reported: r2(N(s.reported)), withCompany: r2(N(s.handed) - N(s.reported)) });
    }
    // every movement with the company: money paid to it (fee, commission, ad budget, anything else) and its spend reports
    const pays = await db.query(`SELECT x.*, cp.name AS campaign_name, e.full_name AS recorded_by_name FROM cash_expenses x
        LEFT JOIN lead_campaigns cp ON cp.id = x.campaign_id LEFT JOIN employees e ON e.id = x.recorded_by
       WHERE x.marketing_company_id = $1 ORDER BY x.occurred_at DESC LIMIT 300`, [c.id]);
    const reps = await db.query(`SELECT s.*, cp.name AS campaign_name, e.full_name AS recorded_by_name FROM campaign_spend_reports s
        JOIN lead_campaigns cp ON cp.id = s.campaign_id LEFT JOIN employees e ON e.id = s.recorded_by
       WHERE s.company_id = $1 ORDER BY s.created_at DESC LIMIT 300`, [c.id]);
    const moves = [
      ...pays.rows.map((x) => ({ type: 'payment', at: iso(x.occurred_at), ...shapeExpense(x),
        whatAr: x.campaign_id ? ITEM_AR[x.campaign_item] ?? 'مصروف حملة' : x.mk_period ? `راتب ${String(x.mk_period).slice(0, 7)}` : x.category })),
      ...reps.rows.map((x) => ({ type: 'spend_report', at: iso(x.created_at), ...shapeReport(x), whatAr: 'تقرير صرف إعلانات' })),
    ].sort((x, y) => String(y.at).localeCompare(String(x.at)));
    return ok({
      company: { id: c.id, name: c.name, kind: c.kind, status: c.status },
      fee,
      ads: { handed: r2(handed), waiting: r2(waiting), reported: r2(reported), withCompany: r2(handed - reported), campaigns },
      moves,
    });
  });
};
