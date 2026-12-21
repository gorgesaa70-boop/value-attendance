import { ok, type Module } from '../ctx.ts';
import { one } from '../db.ts';
import { forbidden, notFound } from '../http/errors.ts';
import { isUuid } from '../http/validate.ts';
import { authenticate } from '../auth/context.ts';
import { canConfig, LATE, OPEN_SQL, pendingMinutes, scopeSql, STAGE_AR, stagesOf, type Stage } from './leads.ts';
import { campaignMoney, campaignResults } from './campaign-spend.ts';

/**
 * A campaign's page (owner, 2026-12-14): لوحة السيلز → الإعدادات → الحملات → tap a campaign.
 *  • its leads (stage, salesperson), what it cost (cost per lead / qualified lead / reservation / deal),
 *  • the report: leads over time, the funnel, each salesperson on its leads, why leads were lost, and recommendations.
 * The recommendations are RULES computed here, not an LLM: the same numbers always give the same advice, no lead data
 * (names, phones) leaves the system, no key or per-call cost, and every rule is tested (campaignInsights below).
 * Who: whoever sets up the campaigns (leads.config) — any campaign, with its money; a marketing company — its own
 * campaigns only, without the money (as /leads/config shows them today). Leads and their figures are the viewer's
 * own scope (scopeSql); the total lead count behind the cost per lead is the whole campaign's.
 */
const N = (v: unknown) => Number(v ?? 0);
const r2 = (x: number) => Math.round(x * 100) / 100;
const iso = (d: unknown) => (d instanceof Date ? d.toISOString() : d == null ? null : String(d));
const day = (d: unknown) => iso(d)?.slice(0, 10) ?? null;
const per = (cost: number, n: number) => (cost > 0 && n > 0 ? r2(cost / n) : null);
/** a lead that showed real interest: it reached one of these stages at some point (or a reserve / won stage) */
const QUALIFIED = ['interested', 'meeting', 'after_meeting', 'reschedule', 'reservation', 'done_deal'];
const CAIRO = `AT TIME ZONE 'Africa/Cairo'`;

export interface InsightFacts {
  leads: number; unassigned: number; openLeads: number; overdue: number; neverActed: number; noAnswer: number;
  qualified: number; reservations: number; deals: number; cancelled: number; firstResponseMin: number | null;
  last7: number; prev7: number; active: boolean;
  topLost: { name: string; n: number } | null;
  sales: { name: string; leads: number; qualified: number }[];
  cpl: number | null; avgCpl: number | null; budgetUsedPct: number | null;
}
export interface Insight { level: 'good' | 'warn' | 'bad'; text: string }

const pct = (a: number, b: number) => (b ? Math.round((a / b) * 100) : 0);

/** the recommendations: plain rules on the campaign's numbers, most urgent first */
export function campaignInsights(f: InsightFacts): Insight[] {
  const out: Insight[] = [];
  if (!f.leads) return [{ level: 'bad', text: 'الحملة لسه مجابتش ولا ليد — راجع الإعلان نفسه وربطه بحملة Meta أو صفحة الهبوط.' }];
  if (f.unassigned) out.push({ level: 'bad', text: `فيه ${f.unassigned} ليد من غير سيلز — وزّعهم فوراً قبل ما يبردوا.` });
  if (f.neverActed && pct(f.neverActed, f.openLeads) >= 20) {
    out.push({ level: 'bad', text: `${f.neverActed} ليد مفتوح محدش اتصل بيه لسه (${pct(f.neverActed, f.openLeads)}% من المفتوح) — تابع مع السيلز.` });
  }
  if (f.overdue && pct(f.overdue, f.openLeads) >= 20) {
    out.push({ level: 'warn', text: `${f.overdue} ليد متابعتهم متأخرة (${pct(f.overdue, f.openLeads)}% من المفتوح).` });
  }
  if (f.firstResponseMin != null && f.firstResponseMin > 60) {
    out.push({ level: 'warn', text: `متوسط أول رد ${Math.round(f.firstResponseMin)} دقيقة — الرد في أول ساعة بيرفع فرصة التحويل، خلّي السيلز يتصلوا أسرع.` });
  }
  if (f.leads >= 10 && pct(f.noAnswer, f.leads) >= 40) {
    out.push({ level: 'warn', text: `${pct(f.noAnswer, f.leads)}% من الليدز مش بيردوا — راجع جودة الأرقام في الفورم وجرّب مواعيد اتصال تانية وواتساب.` });
  }
  if (f.leads >= 20 && pct(f.qualified, f.leads) < 10) {
    out.push({ level: 'bad', text: `${pct(f.qualified, f.leads)}% بس من الليدز وصلوا لاهتمام حقيقي — الاستهداف أو الإعلان محتاج مراجعة.` });
  } else if (f.leads >= 20 && pct(f.qualified, f.leads) >= 30) {
    out.push({ level: 'good', text: `${pct(f.qualified, f.leads)}% من الليدز مهتمين فعلاً — جودة الليدز كويسة، تقدر تزوّد الميزانية.` });
  }
  if (f.leads >= 30 && !f.reservations) out.push({ level: 'warn', text: 'أكتر من 30 ليد ومفيش ولا حجز — راجع العرض والسعر مع مدير المبيعات.' });
  if (f.topLost && f.cancelled >= 5 && pct(f.topLost.n, f.cancelled) >= 30) {
    out.push({ level: 'warn', text: `أكتر سبب للإلغاء «${f.topLost.name}» (${pct(f.topLost.n, f.cancelled)}% من الملغي) — عالجه في الإعلان أو العرض.` });
  }
  if (f.cpl != null && f.avgCpl != null && f.avgCpl > 0) {
    if (f.cpl > f.avgCpl * 1.5) out.push({ level: 'bad', text: `تكلفة الليد ${f.cpl} — أعلى ${pct(f.cpl - f.avgCpl, f.avgCpl)}% من متوسط حملاتك (${f.avgCpl}).` });
    else if (f.cpl < f.avgCpl * 0.7) out.push({ level: 'good', text: `تكلفة الليد ${f.cpl} — أقل من متوسط حملاتك (${f.avgCpl}). حملة كويسة تستاهل تكمل.` });
  }
  if (f.budgetUsedPct != null && f.budgetUsedPct > 100) out.push({ level: 'bad', text: `الصرف عدّى الميزانية المخططة (${f.budgetUsedPct}%).` });
  if (f.active && f.prev7 >= 5 && f.last7 < f.prev7 / 2) {
    out.push({ level: 'warn', text: `الليدز قلّت: ${f.last7} آخر 7 أيام مقابل ${f.prev7} الأسبوع اللي قبله — الإعلان ممكن يكون تعب، جدّد التصميم.` });
  }
  // the salespeople on its leads: the best one gets more, the one far behind gets help (5 leads at least to judge)
  const rated = f.sales.filter((s) => s.leads >= 5);
  if (rated.length >= 2) {
    const avg = f.qualified / f.leads;
    const best = [...rated].sort((a, b) => b.qualified / b.leads - a.qualified / a.leads)[0];
    if (best.qualified / best.leads > avg * 1.3) out.push({ level: 'good', text: `${best.name} أحسن تحويل على ليدز الحملة دي (${pct(best.qualified, best.leads)}%) — ادّيله نصيب أكبر.` });
    for (const s of rated) {
      if (s !== best && s.qualified / s.leads < avg * 0.5) out.push({ level: 'warn', text: `${s.name} تحويله ${pct(s.qualified, s.leads)}% بس على ليدز الحملة — محتاج متابعة أو تدريب.` });
    }
  }
  if (!out.length) out.push({ level: 'good', text: 'الحملة ماشية كويس — مفيش مشاكل واضحة في الأرقام.' });
  const rank = { bad: 0, warn: 1, good: 2 };
  return out.sort((a, b) => rank[a.level] - rank[b.level]);
}

export const campaignReportModule: Module = (r, { db, clock }) => {
  r.get('/leads/campaigns/:id/report', async (req) => {
    const a = await authenticate(db, req);
    if (!canConfig(a) && !a.partner) throw forbidden();
    if (!isUuid(req.params.id)) throw notFound();
    const c = await one(db, `SELECT c.*, ch.name AS channel_name, p.name AS project_name, mk.name AS company_name FROM lead_campaigns c
        LEFT JOIN lead_channels ch ON ch.id = c.channel_id LEFT JOIN commission_projects p ON p.id = c.project_id
        LEFT JOIN marketing_companies mk ON mk.id = c.marketing_company_id WHERE c.id = $1`, [req.params.id]);
    // a marketing company: its own campaigns only (another one's is «not found», as everywhere for it)
    if (!c || (a.partner && c.marketing_company_id !== a.partner)) throw notFound();
    const money = !a.partner;
    const now = clock();

    // ---- its leads, as far as the viewer sees them (crm)
    // $1 campaign, $2 now, $3 «no action yet» minutes, $4 the qualified stages, then the viewer's scope; every query names
    // all four (an unused parameter has no type for PostgreSQL)
    const params: unknown[] = [c.id, now, await pendingMinutes(db), QUALIFIED];
    const scope = await scopeSql(db, a, params);
    const W = `l.campaign_id = $1 AND $2::timestamptz IS NOT NULL AND $3::int IS NOT NULL AND $4::text[] IS NOT NULL AND ${scope}`;
    const leads = await db.query(`
      SELECT l.id, l.ref_no, l.full_name, l.stage, l.created_at, l.stage_changed_at, l.next_at, l.assigned_to, l.last_action_at,
             e.full_name AS assigned_name, rs.name AS reason_name, stg.name_ar AS stage_name,
             (${OPEN_SQL} AND l.next_at IS NOT NULL AND ${LATE('$2::timestamptz')}) AS overdue
        FROM leads l LEFT JOIN employees e ON e.id = l.assigned_to LEFT JOIN lead_cancel_reasons rs ON rs.id = l.cancel_reason_id
        LEFT JOIN lead_stages stg ON stg.key = l.stage
       WHERE ${W} ORDER BY l.created_at DESC LIMIT 1000`, params);
    const agg = await one(db, `
      SELECT count(*)::int AS leads,
             count(*) FILTER (WHERE l.assigned_to IS NULL)::int AS unassigned,
             count(*) FILTER (WHERE ${OPEN_SQL})::int AS open_leads,
             count(*) FILTER (WHERE ${OPEN_SQL} AND l.next_at IS NOT NULL AND ${LATE('$2::timestamptz')})::int AS overdue,
             count(*) FILTER (WHERE ${OPEN_SQL} AND l.assigned_to IS NOT NULL AND (l.last_action_at IS NULL OR l.last_action_at < l.assigned_at)
                                AND l.assigned_at < $2::timestamptz - make_interval(mins => $3::int))::int AS never_acted,
             count(*) FILTER (WHERE l.stage = 'no_answer')::int AS no_answer,
             count(*) FILTER (WHERE l.stage = 'cancelled')::int AS cancelled,
             count(*) FILTER (WHERE l.stage = ANY($4::text[]) OR EXISTS (SELECT 1 FROM lead_actions x WHERE x.lead_id = l.id AND x.stage = ANY($4::text[]))
                                OR l.stage IN (SELECT key FROM lead_stages WHERE kind IN ('reserve', 'won')))::int AS qualified,
             count(*) FILTER (WHERE l.created_at >= $2::timestamptz - interval '7 days')::int AS last7,
             count(*) FILTER (WHERE l.created_at >= $2::timestamptz - interval '14 days' AND l.created_at < $2::timestamptz - interval '7 days')::int AS prev7,
             min(l.created_at) AS first_at, max(l.created_at) AS last_at
        FROM leads l WHERE ${W}`, params);
    // over time: by day, by week once it spans more than two months
    const span = agg.first_at ? (new Date(agg.last_at).getTime() - new Date(agg.first_at).getTime()) / 86_400_000 : 0;
    const unit = span > 62 ? 'week' : 'day';
    const timeline = await db.query(`SELECT to_char(date_trunc('${unit}', l.created_at ${CAIRO}), 'YYYY-MM-DD') AS at, count(*)::int AS n
        FROM leads l WHERE ${W} GROUP BY 1 ORDER BY 1`, params);
    const stages = await stagesOf(db);
    const byStage = new Map<string, number>((await db.query(`SELECT l.stage, count(*)::int AS n FROM leads l WHERE ${W} GROUP BY 1`, params)).rows
      .map((x) => [x.stage as string, x.n as number]));
    const sales = await db.query(`
      SELECT l.assigned_to AS id, e.full_name AS name, count(*)::int AS leads,
             count(*) FILTER (WHERE ${OPEN_SQL})::int AS open_leads,
             count(*) FILTER (WHERE l.stage = ANY($4::text[]) OR EXISTS (SELECT 1 FROM lead_actions x WHERE x.lead_id = l.id AND x.stage = ANY($4::text[])))::int AS qualified,
             count(*) FILTER (WHERE EXISTS (SELECT 1 FROM lead_actions x WHERE x.lead_id = l.id AND x.stage = 'meeting') OR l.stage IN ('meeting', 'after_meeting'))::int AS meetings,
             count(*) FILTER (WHERE l.stage IN ('reservation', 'done_deal'))::int AS won,
             count(*) FILTER (WHERE l.stage = 'cancelled')::int AS cancelled,
             count(*) FILTER (WHERE ${OPEN_SQL} AND l.next_at IS NOT NULL AND ${LATE('$2::timestamptz')})::int AS overdue,
             round(avg(extract(epoch FROM (fx.at - l.assigned_at)) / 60)) AS first_response_min
        FROM leads l JOIN employees e ON e.id = l.assigned_to
        LEFT JOIN LATERAL (SELECT min(x.created_at) AS at FROM lead_actions x WHERE x.lead_id = l.id AND NOT x.auto AND x.created_at >= l.assigned_at) fx ON true
       WHERE ${W} GROUP BY l.assigned_to, e.full_name ORDER BY leads DESC, name`, params);
    const lost = await db.query(`SELECT COALESCE(rs.name, 'من غير سبب') AS name, count(*)::int AS n FROM leads l
        LEFT JOIN lead_cancel_reasons rs ON rs.id = l.cancel_reason_id WHERE ${W} AND l.stage = 'cancelled' GROUP BY 1 ORDER BY n DESC, name`, params);
    const frAll = sales.rows.filter((s) => s.first_response_min != null);
    const firstResponseMin = frAll.length
      ? Math.round(frAll.reduce((t, s) => t + N(s.first_response_min) * s.leads, 0) / frAll.reduce((t, s) => t + s.leads, 0)) : null;

    // ---- what it cost: the cashbox expenses (finance) — or the budget typed on it, until it has some; what Meta reports
    let spend: Record<string, unknown> | null = null;
    let cpl: number | null = null, avgCpl: number | null = null, budgetUsedPct: number | null = null;
    if (money) {
      const m = await campaignMoney(db, c.id);
      const res = await campaignResults(db, c.id);   // the whole campaign's leads / reservations / deals (crm)
      const budget = r2(N(c.cost));
      const fromExpenses = m.spent > 0;
      const cost = fromExpenses ? m.spent : budget;
      const allLeads = res.leads;
      const allQualified = N((await one(db, `SELECT count(*)::int AS n FROM leads l WHERE l.campaign_id = $1 AND (l.stage = ANY($2::text[])
          OR EXISTS (SELECT 1 FROM lead_actions x WHERE x.lead_id = l.id AND x.stage = ANY($2::text[])))`, [c.id, QUALIFIED]))?.n);
      // Meta's own spend figure for the Meta campaigns linked to it (the office's account and the agencies'), per currency
      const ids: string[] = c.meta_campaign_ids ?? [];
      const meta = ids.length ? (await db.query(`SELECT currency, sum(spend) AS spend, sum(leads) AS leads FROM (
            SELECT account_currency AS currency, spend, leads FROM meta_insights_daily WHERE meta_campaign_id = ANY($1::text[])
            UNION ALL
            SELECT currency, spend, leads FROM meta_agency_insights_daily WHERE level = 'campaign' AND meta_campaign_id = ANY($1::text[])) x
          WHERE spend IS NOT NULL GROUP BY currency ORDER BY currency NULLS LAST`, [ids])).rows : [];
      cpl = per(cost, allLeads);
      budgetUsedPct = budget && fromExpenses ? r2(m.spent / budget * 100) : null;
      // the office's average cost per lead over its other campaigns that cost something (for the comparison rule)
      const others = (await db.query(`SELECT campaign_id, sum(amount_egp) AS spent FROM cash_expenses WHERE status = 'posted' AND campaign_id IS NOT NULL
          AND campaign_id <> $1 GROUP BY campaign_id`, [c.id])).rows;
      if (others.length) {
        const counts = new Map<string, number>((await db.query(`SELECT campaign_id, count(*)::int AS n FROM leads WHERE campaign_id = ANY($1::uuid[]) GROUP BY 1`,
          [others.map((o) => o.campaign_id)])).rows.map((x) => [String(x.campaign_id), x.n as number]));
        const xs = others.filter((o) => (counts.get(String(o.campaign_id)) ?? 0) > 0);
        const totalSpent = xs.reduce((t, o) => t + N(o.spent), 0), totalLeads = xs.reduce((t, o) => t + (counts.get(String(o.campaign_id)) ?? 0), 0);
        avgCpl = per(totalSpent, totalLeads);
      }
      spend = {
        cost: r2(cost), source: fromExpenses ? 'expenses' : 'budget', budget, spent: m.spent, waiting: m.waiting, budgetUsedPct,
        leads: allLeads, qualified: allQualified, reservations: res.reservations, deals: res.deals, commission: res.commission,
        costPerLead: cpl, costPerQualified: per(cost, allQualified), costPerReservation: per(cost, res.reservations), costPerDeal: per(cost, res.deals),
        roi: cost ? r2((res.commission - cost) / cost * 100) : null, avgCostPerLead: avgCpl,
        meta: meta.map((x) => ({ currency: x.currency ?? null, spend: r2(N(x.spend)), leads: x.leads == null ? null : N(x.leads),
          costPerLead: per(N(x.spend), allLeads) })),
      };
    }

    const facts: InsightFacts = {
      leads: agg.leads, unassigned: agg.unassigned, openLeads: agg.open_leads, overdue: agg.overdue, neverActed: agg.never_acted,
      noAnswer: agg.no_answer, qualified: agg.qualified, cancelled: agg.cancelled, firstResponseMin,
      reservations: (byStage.get('reservation') ?? 0) + (byStage.get('done_deal') ?? 0), deals: byStage.get('done_deal') ?? 0,
      last7: agg.last7, prev7: agg.prev7, active: !!c.active && (!c.ends_on || String(day(c.ends_on)) >= now.toISOString().slice(0, 10)),
      topLost: lost.rows.find((x) => x.name !== 'من غير سبب') ?? null,
      sales: sales.rows.map((s) => ({ name: s.name, leads: s.leads, qualified: s.qualified })),
      cpl, avgCpl, budgetUsedPct,
    };
    const stageName = (k: string) => stages.find((s) => s.key === k)?.name_ar ?? STAGE_AR[k as Stage] ?? k;
    return ok({
      campaign: { id: c.id, name: c.name, active: c.active, channelName: c.channel_name ?? null, projectName: c.project_name ?? null,
        companyName: c.company_name ?? null, startsOn: day(c.starts_on), endsOn: day(c.ends_on), metaLinked: (c.meta_campaign_ids ?? []).length > 0 },
      leads: leads.rows.map((l) => ({ id: l.id, refNo: Number(l.ref_no), fullName: l.full_name, stage: l.stage, stageAr: l.stage_name ?? stageName(l.stage),
        createdAt: iso(l.created_at), assignedTo: l.assigned_to ? { id: l.assigned_to, name: l.assigned_name } : null,
        lostReason: l.stage === 'cancelled' ? l.reason_name ?? null : null, overdue: !!l.overdue })),
      leadsTruncated: agg.leads > leads.rows.length,
      spend,
      report: {
        totals: { leads: agg.leads, open: agg.open_leads, qualified: agg.qualified, qualifiedPct: pct(agg.qualified, agg.leads),
          cancelled: agg.cancelled, unassigned: agg.unassigned, overdue: agg.overdue, neverActed: agg.never_acted, firstResponseMin },
        timeline: { unit, points: timeline.rows.map((x) => ({ at: x.at, leads: x.n })) },
        funnel: stages.filter((s) => byStage.has(s.key)).map((s) => ({ key: s.key, name: s.name_ar, color: s.color ?? null, leads: byStage.get(s.key)!,
          pct: pct(byStage.get(s.key)!, agg.leads) }))
          // a stage removed from the settings that still holds leads
          .concat([...byStage].filter(([k]) => !stages.some((s) => s.key === k)).map(([k, v]) => ({ key: k, name: stageName(k), color: null, leads: v, pct: pct(v, agg.leads) }))),
        sales: sales.rows.map((s) => ({ id: s.id, name: s.name, leads: s.leads, open: s.open_leads, qualified: s.qualified, meetings: s.meetings,
          won: s.won, cancelled: s.cancelled, overdue: s.overdue, qualifiedPct: pct(s.qualified, s.leads),
          firstResponseMin: s.first_response_min == null ? null : N(s.first_response_min) })),
        lostReasons: lost.rows.map((x) => ({ name: x.name, leads: x.n, pct: pct(x.n, agg.cancelled) })),
        insights: campaignInsights(facts),
        engine: 'rules',
      },
    });
  });
};
