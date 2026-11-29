/**
 * Monthly KPI closing (proposed migration 100). A month is 'open' until the owner or the administrative officer closes it; closing
 * runs the owner-approved calculators one last time (the one engine: marketing.ts runAutoKpis) and freezes the month:
 * the calculator skips it, no result is edited, no new snapshot row is added. Reopening needs the owner or the administrative officer and a
 * written reason. Every close / reopen is a kpi_period_events row (append-only) and an audit entry.
 * Before 100 is installed every month is open (today's behaviour).
 */
import { one, type Q } from '../db.ts';

export async function kpiPeriodsInstalled(q: Q): Promise<boolean> {
  return !!(await one(q, `SELECT 1 AS ok FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'kpi_periods'`))?.ok;
}

export interface PeriodState { status: 'open' | 'closed'; closedAt: Date | null; closedBy: string | null; installed: boolean }

export async function periodState(q: Q, period: string): Promise<PeriodState> {
  if (!(await kpiPeriodsInstalled(q))) return { status: 'open', closedAt: null, closedBy: null, installed: false };
  const r = await one(q, `SELECT p.status, p.closed_at, e.full_name AS closed_by_name FROM kpi_periods p
                            LEFT JOIN employees e ON e.id = p.closed_by WHERE p.period = $1::date`, [period]);
  return { status: r?.status === 'closed' ? 'closed' : 'open', closedAt: r?.closed_at ?? null, closedBy: r?.closed_by_name ?? null, installed: true };
}

export async function isClosed(q: Q, period: string): Promise<boolean> {
  return (await periodState(q, period)).status === 'closed';
}

/** isClosed inside a write transaction: the month's row is share-locked, so a concurrent close waits for this write
 *  (or this write waits for the close and then sees the month closed) */
export async function isClosedForWrite(q: Q, period: string): Promise<boolean> {
  if (!(await kpiPeriodsInstalled(q))) return false;
  return (await one(q, `SELECT status FROM kpi_periods WHERE period = $1::date FOR SHARE`, [period]))?.status === 'closed';
}

/** when the month's automatic values were last calculated, and how many of its results are automatic / manual / empty */
export async function freshness(q: Q, period: string, employeeIds: string[] | null) {
  const r = await one(q, `
    SELECT max(calculated_at) FILTER (WHERE source = 'auto') AS last_calculated_at,
           count(*) FILTER (WHERE source = 'auto')::int AS auto, count(*) FILTER (WHERE source = 'manual' AND actual IS NOT NULL)::int AS manual,
           count(*) FILTER (WHERE actual IS NULL)::int AS empty
      FROM kpi_results WHERE period = $1::date AND ($2::uuid[] IS NULL OR employee_id = ANY($2::uuid[]))`, [period, employeeIds]);
  return { lastCalculatedAt: r?.last_calculated_at ?? null, auto: r?.auto ?? 0, manual: r?.manual ?? 0, empty: r?.empty ?? 0 };
}
