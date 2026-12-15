import type { Db } from '../db.ts';
import { processPendingDeletions } from './meta_deletion.ts';
import { runScheduledMetaSync } from './meta_sync.ts';
import { runInsightsClaimed, runScheduledKpis, syncInsights } from './marketing.ts';
import { runAgencySync } from './meta_agency.ts';

/**
 * The Meta passes on the owner's minute heartbeat (POST /backup/sweep), 2026-12-15.
 *
 * GitHub runs this repository's schedules hours late or not at all (meta-sync.yml: about two runs a day, none at all
 * for keep-warm.yml), while the heartbeat is seen every minute in production. Each pass keeps the claim it already has, so
 * the heartbeat, the GitHub knock and a person's «sync now» never run the same pass twice:
 *   - linked-campaign leads: every 5 minutes at most (integrations.meta_sync_at)
 *   - Ads Insights: every hour at most (integrations.insights_sync_at)
 *   - agency companies: every 5 minutes per company (meta_connections.sync_claimed_at)
 * At most ONE of these does Meta work in a given minute, with a shorter time budget than the GitHub knock, so the
 * heartbeat (which also runs the attendance sweep and the split outbox) stays well inside the function's 30 s limit.
 * A pass cut short by its budget is incomplete, never lost: its checkpoint does not move and the next minute resumes.
 * Automatic KPIs (owner-approved formulas only, idempotent) run once an hour, at minute 7, as the GitHub knock does.
 */
export const HEARTBEAT_META_BUDGET_MS = 10_000;

export async function metaHeartbeat(db: Db, now: Date, budgetMs = HEARTBEAT_META_BUDGET_MS): Promise<{ job: string | null }> {
  // pending Meta data-deletion requests left by a failure (usually none: one cheap read)
  await processPendingDeletions(db, now).catch(() => undefined);
  const leads = await runScheduledMetaSync(db, now, budgetMs).catch(() => ({ ran: false }));
  if (leads.ran) return { job: 'leads' };
  const insights = await runInsightsClaimed(db, now, (d, n) => syncInsights(d, n, { deadlineMs: budgetMs })).catch(() => ({ ran: false }));
  if (insights.ran) return { job: 'insights' };
  const agency = await runAgencySync(db, now, budgetMs).catch(() => ({ ran: false, companies: [] as unknown[] }));
  if (agency.ran && (agency.companies ?? []).length) return { job: 'agency' };
  if (now.getUTCMinutes() === 7) {
    await runScheduledKpis(db, now).catch(() => undefined);
    return { job: 'kpi' };
  }
  return { job: null };
}
