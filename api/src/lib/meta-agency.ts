import { createHash } from 'node:crypto';
import type { PartnerRole } from '../auth/partner.ts';

/**
 * Multi-agency Meta (db/migrations/122_multi_agency_meta.sql, docs/MULTI_AGENCY_META.md) — the pure part: who may do what,
 * how a discovered asset is classified, how an asset relates to an agency (owned / partner access / Value's page), how a
 * campaign's running periods and operating duration are derived from what Meta reports, and budget units. No network, no
 * database: test/meta-agency-unit.test.ts covers every rule here.
 */

// ------------------------------------------------------------------ roles → actions
/**
 * The company's existing roles (105) are reused, not a second role system:
 *   AGENCY_OWNER       → owner (the company's own sign-in)
 *   MARKETING_MANAGER  → manager («مدير عام»)
 *   ADS_SPECIALIST     → media_buyer («ميديا باير»)
 * CONTENT_CREATOR, ANALYST and LEAD_MANAGER are not introduced: adding a role to marketing_company_users would also give it
 * the money pages (canFinance is «not a media buyer»), so that is an owner decision (docs/MULTI_AGENCY_META.md).
 */
export type AgencyAction =
  | 'connection.view' | 'connection.manage' | 'assets.view' | 'assets.assign'
  | 'campaign.view' | 'campaign.import' | 'campaign.link' | 'insights.view' | 'jobs.view';

// 124: VALUNIVO reads Meta; it no longer drafts, approves, publishes, pauses or budgets anything on Meta
const BUYER: AgencyAction[] = ['connection.view', 'assets.view', 'campaign.view', 'campaign.import', 'insights.view', 'jobs.view'];
const MANAGER: AgencyAction[] = [...BUYER, 'connection.manage', 'assets.assign', 'campaign.link'];

export function agencyCan(role: PartnerRole, action: AgencyAction): boolean {
  // the company's own sign-in and its general manager: the same set — nothing outside the known actions
  if (role === 'owner' || role === 'manager') return MANAGER.includes(action);
  if (role === 'media_buyer') return BUYER.includes(action);
  return false;
}

// ------------------------------------------------------------------ the company's OAuth state
/** the signed state's actor for a company connection (the office's actor is an employee uuid) */
export const companyActor = (companyId: string, userId: string | null) => `co:${companyId}:${userId ?? 'owner'}`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export function parseCompanyActor(actor: string): { companyId: string; userId: string | null } | null {
  const m = /^co:([0-9a-f-]{36}):([0-9a-f-]{36}|owner)$/.exec(actor);
  if (!m || !UUID.test(m[1]) || (m[2] !== 'owner' && !UUID.test(m[2]))) return null;
  return { companyId: m[1], userId: m[2] === 'owner' ? null : m[2] };
}
export const companyNonceHash = (actor: string, nonce: string) => createHash('sha256').update(`meta_company_oauth:${actor}:${nonce}`).digest('hex');

// ------------------------------------------------------------------ asset access
export const ACCESS = ['OWNED', 'AGENCY_ACCESS', 'PENDING', 'REVOKED', 'UNAVAILABLE'] as const;
export type Access = typeof ACCESS[number];
export type AssetKind = 'ad_account' | 'page' | 'instagram';
export interface Sighting {
  kind: AssetKind; id: string; name: string; access: Access; businessId?: string | null; parentId?: string | null;
  tasks?: string[]; currency?: string | null; timezone?: string | null; accountStatus?: number | null; pageToken?: string | null;
  /** the Business Portfolio Meta reports as the asset's owner, when it reports one (a fact for review — not ownership by the agency) */
  ownerBusinessId?: string | null;
}
const RANK: Record<Access, number> = { OWNED: 4, AGENCY_ACCESS: 3, PENDING: 2, UNAVAILABLE: 1, REVOKED: 0 };
export const META_ID = /^[0-9]{3,30}$/;
/** an ad account id without «act_» (Meta returns both forms) */
export const accountNumber = (v: unknown) => { const s = String(v ?? '').replace(/^act_/, ''); return META_ID.test(s) ? s : null; };

/**
 * Meta's ad account status: 1 ACTIVE, 2 DISABLED, 3 UNSETTLED, 7 PENDING_RISK_REVIEW, 8 PENDING_SETTLEMENT, 9 IN_GRACE_PERIOD,
 * 100 PENDING_CLOSURE, 101 CLOSED, 201 ANY_ACTIVE, 202 ANY_CLOSED. An account Meta reports as disabled or closed is reachable
 * but cannot run ads: UNAVAILABLE.
 */
export const accountUsable = (status: number | null | undefined) => status == null || [1, 3, 7, 8, 9, 201].includes(Number(status));

/**
 * Every sighting of the same asset, merged: the strongest access wins (owned > agency access > pending > unavailable), the
 * known facts are kept, and an ad account Meta reports as disabled / closed is UNAVAILABLE whatever the edge said.
 */
export function mergeSightings(list: readonly Sighting[]): Sighting[] {
  const out = new Map<string, Sighting>();
  for (const s of list) {
    if (!META_ID.test(s.id)) continue;
    const k = `${s.kind}:${s.id}`;
    const old = out.get(k);
    if (!old) { out.set(k, { ...s, tasks: [...new Set(s.tasks ?? [])] }); continue; }
    const best = RANK[s.access] > RANK[old.access] ? s.access : old.access;
    out.set(k, {
      ...old, access: best, name: old.name || s.name, businessId: old.businessId ?? s.businessId ?? null,
      parentId: old.parentId ?? s.parentId ?? null, tasks: [...new Set([...(old.tasks ?? []), ...(s.tasks ?? [])])],
      currency: old.currency ?? s.currency ?? null, timezone: old.timezone ?? s.timezone ?? null,
      accountStatus: old.accountStatus ?? s.accountStatus ?? null, pageToken: old.pageToken ?? s.pageToken ?? null,
      ownerBusinessId: old.ownerBusinessId ?? s.ownerBusinessId ?? null,
    });
  }
  for (const s of out.values()) if (s.kind === 'ad_account' && !accountUsable(s.accountStatus) && s.access !== 'PENDING') s.access = 'UNAVAILABLE';
  return [...out.values()];
}

/** can this asset be used for a new campaign right now (owned or granted, and for pages: Meta allows advertising on it) */
export function usableForAds(a: { kind: AssetKind; access: Access; tasks?: readonly string[] | null }): boolean {
  if (a.access !== 'OWNED' && a.access !== 'AGENCY_ACCESS') return false;
  if (a.kind === 'page') {
    const t = a.tasks ?? [];
    // a page's tasks (me/accounts / client_pages): ADVERTISE is what lets an identity run ads as that page; when Meta
    // gave no task list (an older answer) the access itself stands
    return !t.length || t.includes('ADVERTISE') || t.includes('MANAGE');
  }
  return true;
}

// ------------------------------------------------------------------ lifecycle
/** the lifecycle column (122) — campaigns are only read from Meta now: ACTIVE / PAUSED / ARCHIVED (older values stay as history) */
export const LIFECYCLE = ['DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'PUBLISHING', 'ACTIVE', 'PAUSED', 'REJECTED', 'ARCHIVED', 'ERROR'] as const;
export type Lifecycle = typeof LIFECYCLE[number];
/** Meta's configured / effective status → our lifecycle for a campaign that exists on Meta */
export function lifecycleFromMeta(status: string | null | undefined, effective: string | null | undefined): Lifecycle {
  const s = String(status ?? '').toUpperCase();
  const e = String(effective ?? '').toUpperCase();
  if (s === 'ARCHIVED' || s === 'DELETED' || e === 'ARCHIVED' || e === 'DELETED') return 'ARCHIVED';
  if (s === 'ACTIVE') return 'ACTIVE';
  return 'PAUSED';
}

// ------------------------------------------------------------------ Meta errors kept for the person (never a token)
export function metaErrorInfo(e: unknown, redact: (x: unknown) => string, now: Date) {
  const x = e as any;
  return {
    message: redact(e), code: Number(x?.metaCode) || null, subcode: Number(x?.metaSubcode) || null,
    userTitle: typeof x?.metaUserTitle === 'string' ? redact(x.metaUserTitle).slice(0, 200) : null,
    userMessage: typeof x?.metaUserMessage === 'string' ? redact(x.metaUserMessage).slice(0, 500) : null,
    httpStatus: Number(x?.httpStatus) || null, at: now.toISOString(),
  };
}

// ------------------------------------------------------------------ how an asset relates to an agency (124)
/**
 * Never «what Meta lets the agency's identity see»:
 *   brand  — a Value Group / Value Square page (meta_brand_pages): Value's, whatever access the agency has
 *   owned  — Meta reports a Business Portfolio as its owner and the office verified that portfolio as THIS agency's own
 *   access — anything else Meta grants (partner access, a person's role, membership of a client's portfolio): not ownership
 */
export type Relation = 'brand' | 'owned' | 'access';
export function relationOf(a: { kind: AssetKind; externalId: string; ownerBusinessId?: string | null; businessId?: string | null },
  verifiedPortfolios: ReadonlySet<string>, brandPages: ReadonlySet<string>): Relation {
  if (a.kind === 'page' && brandPages.has(a.externalId)) return 'brand';
  const owner = a.ownerBusinessId ?? null;
  return owner && verifiedPortfolios.has(owner) ? 'owned' : 'access';
}

// ------------------------------------------------------------------ a campaign's running periods (124)
/**
 * A campaign's own effective_status does not follow its ad sets: with every ad set paused in Ads Manager the campaign still
 * reads ACTIVE while nothing delivers (review §23.4). The delivery state therefore also looks at the ad sets last read: an
 * ACTIVE campaign whose ad sets are ALL explicitly stopped (PAUSED / ARCHIVED / DELETED) is ADSETS_PAUSED. No ad sets, or
 * any other ad-set state (ACTIVE, IN_PROCESS, WITH_ISSUES, anything new), leaves the campaign's own status in charge.
 */
export const ADSETS_PAUSED = 'ADSETS_PAUSED';
const ADSET_STOPPED = new Set(['PAUSED', 'ARCHIVED', 'DELETED']);
export function deliveryStatus(campaignEffective: string | null | undefined, adSetStatuses: readonly (string | null | undefined)[] | null): string | null {
  const e = String(campaignEffective ?? '').toUpperCase();
  if (e !== 'ACTIVE' || !adSetStatuses || !adSetStatuses.length) return campaignEffective ?? null;
  return adSetStatuses.every((x) => ADSET_STOPPED.has(String(x ?? '').toUpperCase())) ? ADSETS_PAUSED : campaignEffective ?? null;
}

/** what a campaign-level effective_status says about delivery: running, stopped, or unknown (left as it was) */
export function runState(effective: string | null | undefined, start: Date | null, stop: Date | null, now: Date): 'running' | 'stopped' | 'unknown' {
  const e = String(effective ?? '').toUpperCase();
  if (e === 'ACTIVE') {
    if (stop && stop.getTime() <= now.getTime()) return 'stopped';     // its scheduled end has passed
    if (start && start.getTime() > now.getTime()) return 'stopped';    // scheduled, not started yet
    return 'running';
  }
  if (['PAUSED', 'CAMPAIGN_PAUSED', 'ARCHIVED', 'DELETED', ADSETS_PAUSED].includes(e)) return 'stopped';
  return 'unknown';   // IN_PROCESS, WITH_ISSUES, anything new: no conclusion is drawn
}

export interface Run { startedAt: Date; startBasis: 'meta_start_time' | 'observed'; lastSeenRunningAt: Date; stoppedAt: Date | null;
  stopBasis: 'meta_stop_time' | 'observed' | null; stopStatus?: string | null }
export type RunStep =
  | { kind: 'none' }
  | { kind: 'open'; startedAt: Date; startBasis: Run['startBasis'] }
  | { kind: 'seen'; at: Date }
  | { kind: 'close'; stoppedAt: Date; stopBasis: 'meta_stop_time' | 'observed' }
  | { kind: 'closed_period'; startedAt: Date; stoppedAt: Date };

/**
 * One observation of the campaign → what changes in its periods. A boundary is Meta's own time only when Meta gives it
 * (start_time for the first period; a stop_time that has passed while the campaign was not paused); otherwise it is the
 * time of this observation, marked «observed». A closed period is never changed.
 */
export function runStep(p: { open: Run | null; anyRun: boolean; effective: string | null | undefined; start: Date | null; stop: Date | null; now: Date }): RunStep {
  const st = runState(p.effective, p.start, p.stop, p.now);
  const e = String(p.effective ?? '').toUpperCase();
  if (st === 'unknown') return p.open ? { kind: 'seen', at: p.open.lastSeenRunningAt } : { kind: 'none' };
  if (st === 'running') {
    if (p.open) return { kind: 'seen', at: p.now };
    if (!p.anyRun && p.start && p.start.getTime() <= p.now.getTime()) return { kind: 'open', startedAt: p.start, startBasis: 'meta_start_time' };
    return { kind: 'open', startedAt: p.now, startBasis: 'observed' };
  }
  // stopped
  if (p.open) {
    const byStop = e === 'ACTIVE' && p.stop && p.stop.getTime() <= p.now.getTime() && p.stop.getTime() >= p.open.startedAt.getTime();
    return byStop ? { kind: 'close', stoppedAt: p.stop!, stopBasis: 'meta_stop_time' } : { kind: 'close', stoppedAt: p.now, stopBasis: 'observed' };
  }
  // first seen already finished by its schedule: Meta's own start and stop bound the period
  if (!p.anyRun && e === 'ACTIVE' && p.start && p.stop && p.start.getTime() <= p.stop.getTime() && p.stop.getTime() <= p.now.getTime()) {
    return { kind: 'closed_period', startedAt: p.start, stoppedAt: p.stop };
  }
  return { kind: 'none' };
}

/**
 * The actual operating duration: the sum of the periods (a running one counts up to now). Null when no period is known
 * (e.g. a campaign first seen already paused — Meta does not say when it ran). «approximate» when any boundary is an
 * observation, not Meta's timestamp.
 */
/** a period that began within this much of the first read counts as observed from its start (one sync interval) */
const UNOBSERVED_SLACK_MS = 60 * 60_000;
export function operatingDuration(runs: readonly Run[], now: Date, observedSince: Date | null = null): { ms: number; days: number; approximate: boolean; running: boolean } | null {
  if (!runs.length) return null;
  let ms = 0; let approximate = false; let running = false;
  for (const r of runs) {
    const end = r.stoppedAt ?? now;
    if (!r.stoppedAt) running = true;
    ms += Math.max(0, end.getTime() - r.startedAt.getTime());
    if (r.startBasis === 'observed' || r.stopBasis === 'observed') approximate = true;
    // review 2026-12-12: Meta's start_time bounds a period exactly, but a period that began before VALUNIVO first read the
    // campaign may contain pauses nobody observed (Meta keeps no pause history) — its length is then not exact
    if (observedSince && r.startedAt.getTime() < observedSince.getTime() - UNOBSERVED_SLACK_MS) approximate = true;
  }
  return { ms, days: Math.round((ms / 86_400_000) * 100) / 100, approximate, running };
}

// ------------------------------------------------------------------ budgets (Meta: the currency's minor unit)
/**
 * Meta returns budgets in the account currency's smallest unit. Most currencies have 100 minor units; these have none
 * (Meta's currency offset 1). UNVERIFIED against Meta for currencies other than EGP / USD — the raw minor value is always
 * returned too.
 */
const OFFSET_1 = new Set(['CLP', 'COP', 'CRC', 'HUF', 'ISK', 'IDR', 'JPY', 'KRW', 'PYG', 'TWD', 'VND']);
export const budgetAmount = (minor: number | null | undefined, currency: string | null | undefined) =>
  minor == null ? null : OFFSET_1.has(String(currency ?? '').toUpperCase()) ? Number(minor) : Math.round(Number(minor)) / 100;
