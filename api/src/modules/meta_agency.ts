import { ok, type Module } from '../ctx.ts';
import { one, type Db, type Q } from '../db.ts';
import { AppError, conflict, forbidden, invalid, notFound } from '../http/errors.ts';
import { isUuid, obj } from '../http/validate.ts';
import { audit, authenticate, has } from '../auth/context.ts';
import { authenticatePartner, type Partner } from '../auth/partner.ts';
import type { Req } from '../http/router.ts';
import { canOffice } from './cash.ts';
import { graph, takeMetaLead, LEAD_FIELDS, MetaLeadRejected } from './meta_sync.ts';
import { seal, unseal } from '../lib/secretbox.ts';
import { hasBackupToken } from '../lib/backup-token.ts';
import { Budget, SCHEDULED_BUDGET_MS, CLAIM_MINUTES } from '../lib/meta-sync-limits.ts';
import { insightRowProblem, parseInsightRow, dayComplete, INSIGHTS_FIELDS, sumOrNull, costPer } from '../lib/meta-insights.ts';
import {
  META_SCOPES, META_SCOPES_REQUIRED, callbackPage, codeExchangeUrl, dialogUrl, graphBase, grantedScopes, insightsGranted, isPermissionError,
  isRateLimited, longLivedUrl, metaFetch, metaUserHash, missingScopes, newState, oauthConfig, safeMetaError, tokenFrom, tokenIsOurs,
} from '../lib/meta-oauth.ts';
import {
  META_ID, accountNumber, accountUsable, agencyCan, budgetAmount, companyActor, companyNonceHash, lifecycleFromMeta, mergeSightings, metaErrorInfo,
  deliveryStatus, operatingDuration, relationOf, runState, runStep, usableForAds, type AgencyAction, type Run, type Sighting,
} from '../lib/meta-agency.ts';
import { pinTo } from '../split/outbox.ts';

/**
 * Multi-agency Meta (migrations 122 / 123 / 124, docs/MULTI_AGENCY_META.md).
 *
 * Scope (124): VALUNIVO is the internal campaign, attribution, CRM and synchronisation system; Meta Ads Manager stays the
 * advertising system. An agency connects ITS OWN Meta, selects the Value Group / Value Square pages it works on and the
 * ad account(s) it advertises from, creates its VALUNIVO campaign (lead_campaigns: an existing project and channel, the
 * page(s) and the ad account) and associates the Meta campaign it created in Ads Manager with it. VALUNIVO then READS:
 * leads, budgets, spend, start, status, stop and the actual operating periods. Nothing is created, edited, paused or
 * budgeted on Meta from here.
 *
 *   /partner/meta-ads/…           the marketing company itself (its own sign-in / its team, lib/meta-agency.ts agencyCan)
 *   /integrations/meta/…          the office: brand pages, portfolio verification, conflicts, reconciliation, campaign report
 *   /marketing-companies/:id/meta the office's read-only view of one company (no token, ever)
 *   /integrations/meta/agency-sync/run  the scheduler (X-Backup-Token): every connected company, one at a time.
 *
 * Isolation: every query carries the signed-in company's id, taken from its session — never from the request. An id of
 * another company's row is answered «not found», exactly like an id that does not exist.
 * Meta: every call is made with THAT company's own token (meta_connections). The office's token (integrations) is never
 * used for a company, and a company's token is never used for the office.
 */

const iso = (d: unknown) => (d ? new Date(d as string).toISOString() : null);
const dayOf = (d: unknown) => (d ? new Date(d as string).toISOString().slice(0, 10) : null);
const STATE_TTL_MS = 10 * 60_000;
const intOrNull = (v: unknown) => { const n = Number(v); return v != null && v !== '' && Number.isFinite(n) && n > 0 ? Math.round(n) : null; };
const metaTime = (v: unknown) => { const d = v ? new Date(String(v)) : null; return d && !Number.isNaN(d.getTime()) ? d : null; };
/** the database's own guard (124): a Meta campaign id added to a second VALUNIVO campaign */
export const mappingTaken = (e: unknown) => (e as any)?.code === '23505' && (e as any)?.constraint === 'lead_campaigns_meta_campaign_unique';

// ------------------------------------------------------------------ shared helpers (also used by integrations.ts)
/** the company's usable token, or null (not connected / revoked / expired) */
export async function companyToken(q: Q, companyId: string, now: Date): Promise<string | null> {
  const c = await one(q, `SELECT status, access_token, token_expires_at FROM meta_connections WHERE company_id = $1`, [companyId]);
  if (!c || !['active', 'error'].includes(c.status)) return null;
  if (c.token_expires_at && new Date(c.token_expires_at) <= now) {
    await q.query(`UPDATE meta_connections SET status = 'expired', last_error = 'Meta: the token expired — reconnect', updated_at = $2 WHERE company_id = $1`, [companyId, now]);
    return null;
  }
  return unseal(c.access_token);
}

let installed: boolean | null = null;
/** 122, 123 and 124 installed (124 carries the selection / read-and-sync model the code relies on: without it the feature stays off) */
export async function agencyInstalled(q: Q): Promise<boolean> {
  if (installed !== true) installed = !!(await one(q, `SELECT to_regclass('public.meta_connections') IS NOT NULL
      AND to_regclass('public.meta_ownership_conflicts') IS NOT NULL AND to_regclass('public.meta_campaign_runs') IS NOT NULL AS ok`))?.ok;
  return installed;
}

// ------------------------------------------------------------------ conflicts (123) and withdrawal
/**
 * A conflict for an administrator (GET /integrations/meta/ownership-conflicts): recorded, never acted on. One open row per
 * (kind, Meta id, claimant) — seen again it is only refreshed. Runs on its own (outside the refused operation's
 * transaction, which is rolled back) and never fails the caller.
 */
export async function recordConflict(q: Q, c: { kind: 'ad_account_claim' | 'ad_account_displaced' | 'lead_mapping' | 'campaign_held'; externalId: string;
  claimant: string; holder: string | null; claimantLeadCampaign?: string | null; holderLeadCampaign?: string | null; details?: Record<string, unknown> }, now: Date): Promise<string | null> {
  try {
    const r = await one(q, `INSERT INTO meta_ownership_conflicts (kind, external_id, claimant_company_id, holder_company_id, claimant_lead_campaign_id,
          holder_lead_campaign_id, details, first_seen_at, last_seen_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8)
        ON CONFLICT (kind, external_id, claimant_company_id) WHERE status = 'open' DO UPDATE SET holder_company_id = EXCLUDED.holder_company_id,
          claimant_lead_campaign_id = COALESCE(EXCLUDED.claimant_lead_campaign_id, meta_ownership_conflicts.claimant_lead_campaign_id),
          holder_lead_campaign_id = COALESCE(EXCLUDED.holder_lead_campaign_id, meta_ownership_conflicts.holder_lead_campaign_id),
          details = EXCLUDED.details, last_seen_at = EXCLUDED.last_seen_at
        RETURNING id`,
      [c.kind, c.externalId, c.claimant, c.holder, c.claimantLeadCampaign ?? null, c.holderLeadCampaign ?? null, JSON.stringify(c.details ?? {}), now]);
    return r?.id ?? null;
  } catch (e) {
    console.error(`[meta_agency] conflict not recorded: ${String((e as any)?.code ?? 'error')}`);
    return null;
  }
}

/**
 * The company withdrew (disconnect / the person removed the app / a data-deletion request): every asset its connection
 * reached is released — a selected ad account is free for another agency to select — and its campaigns' external access
 * is lost. Campaigns, leads, attribution, the VALUNIVO campaigns' links and audit stay as they are.
 */
export async function releaseConnectionAssets(q: Q, connectionId: string, reason: 'disconnected' | 'deauthorized' | 'data_deletion', now: Date) {
  const rows = (await q.query(`UPDATE meta_assets SET access = 'REVOKED', page_token = NULL, leadgen_subscribed = false, selected = false,
      released_at = $3, release_reason = $2
      WHERE connection_id = $1 AND (access IN ('OWNED', 'AGENCY_ACCESS', 'PENDING') OR selected) RETURNING id, company_id`, [connectionId, reason, now])).rows;
  // page tokens of assets already revoked go too (nothing of the withdrawn identity stays usable)
  await q.query(`UPDATE meta_assets SET page_token = NULL, leadgen_subscribed = false WHERE connection_id = $1`, [connectionId]);
  if (rows.length) {
    await q.query(`UPDATE meta_ad_campaigns SET external_access = 'lost', updated_at = $3 WHERE company_id = $1 AND ad_account_id = ANY($2::uuid[])`,
      [rows[0].company_id, rows.map((r) => r.id), now]);
  }
  return rows.length;
}

/**
 * SQL: the campaign's ad account is SELECTED by its company (124) and Meta still grants it, and the record is not
 * superseded. Only such campaigns are read, synced and associated with this company's token.
 */
export const HELD = `c.superseded_at IS NULL AND EXISTS (SELECT 1 FROM meta_assets ha WHERE ha.id = c.ad_account_id AND ha.company_id = c.company_id
  AND ha.selected AND ha.access IN ('OWNED', 'AGENCY_ACCESS'))`;

/**
 * The tokens of the companies' pages (for the lead webhook of a page the office does not hold): a page several companies
 * reach is read with each in turn until one answers. Only active connections and pages still granted.
 */
export async function companyPageTokens(q: Q, pageId: string): Promise<string[]> {
  if (!(await agencyInstalled(q))) return [];
  return (await q.query(`SELECT a.page_token FROM meta_assets a JOIN meta_connections c ON c.id = a.connection_id
      WHERE a.kind = 'page' AND a.external_id = $1 AND a.page_token IS NOT NULL AND a.access IN ('OWNED', 'AGENCY_ACCESS')
        AND c.status = 'active' ORDER BY a.leadgen_subscribed DESC, a.last_verified_at DESC NULLS LAST`, [pageId])).rows
    .map((r) => unseal(r.page_token)).filter((t): t is string => !!t);
}

/** Meta's Deauthorize / Data Deletion for a person who connected one or more COMPANIES: their tokens stop being used */
export async function forgetCompanyMetaUser(q: Q, userHash: string, why: string, now: Date, reason: 'deauthorized' | 'data_deletion' = 'deauthorized'): Promise<number> {
  if (!(await agencyInstalled(q))) return 0;
  const rows = (await q.query(`UPDATE meta_connections SET status = 'revoked', access_token = NULL, meta_user_hash = NULL, last_error = $2, updated_at = $3
      WHERE meta_user_hash = $1 RETURNING id, company_id`, [userHash, why.slice(0, 300), now])).rows;
  for (const r of rows) {
    // the person withdrew the app's access: the company's claims end (released), its records stay
    const released = await releaseConnectionAssets(q, r.id, reason, now);
    await audit(q, null, 'meta_agency.deauthorized', 'meta_connection', r.id, undefined, { company: r.company_id, reason: why.slice(0, 80), released });
  }
  return rows.length;
}

async function auditCo(q: Q, p: { companyId: string; userId: string | null }, action: string, entity: string, id: string | null, before?: unknown, after?: Record<string, unknown>) {
  await audit(q, null, `meta_agency.${action}`, entity, id, before, { ...(after ?? {}), company: p.companyId, user: p.userId });
}

async function startJob(q: Q, companyId: string, kind: string, userId: string | null, scheduled = false): Promise<string> {
  return (await one(q, `INSERT INTO meta_sync_jobs (company_id, kind, status, requested_by_user, scheduled) VALUES ($1,$2,'running',$3,$4) RETURNING id`,
    [companyId, kind, userId, scheduled]))!.id;
}
async function endJob(q: Q, id: string, status: 'succeeded' | 'partial' | 'failed', stats: Record<string, unknown>, error: string | null, now: Date) {
  await q.query(`UPDATE meta_sync_jobs SET status = $2, stats = $3, error = $4, finished_at = $5 WHERE id = $1`,
    [id, status, JSON.stringify(stats), error ? error.slice(0, 300) : null, now]);
}

/** every page of a Graph edge (cursor paging), at most `max` pages — `complete` is false when pages were left */
async function allOf(path: string, token: string, max = 10): Promise<{ data: any[]; complete: boolean }> {
  const data: any[] = [];
  let next: string | null = path;
  for (let i = 0; next; i++) {
    if (i >= max) return { data, complete: false };
    const r: any = await graph(next, token);
    if (!Array.isArray(r?.data)) throw new Error('Meta answered without a list');
    data.push(...r.data);
    const after = r?.paging?.cursors?.after;
    next = r?.paging?.next && typeof after === 'string' && after ? `${path}${path.includes('?') ? '&' : '?'}after=${encodeURIComponent(after)}` : null;
  }
  return { data, complete: true };
}

/**
 * Every page of a Graph edge, handed to `fn` one page at a time; stops (returns false) when `maxPages` pages were read or
 * the time budget ran out with pages left. True only when the last page was read and handled.
 */
const LEAD_PAGE_CAP = 500;
async function eachPage(path: string, token: string, maxPages: number, budget: Budget, fn: (page: any[]) => Promise<void>): Promise<boolean> {
  let next: string | null = path;
  for (let i = 0; next; i++) {
    if (i >= maxPages || (i > 0 && !budget.left())) return false;
    const r: any = await graph(next, token);
    if (!Array.isArray(r?.data)) throw new Error('Meta answered without a list');
    await fn(r.data);
    const after = r?.paging?.cursors?.after;
    next = r?.paging?.next && typeof after === 'string' && after ? `${path}${path.includes('?') ? '&' : '?'}after=${encodeURIComponent(after)}` : null;
  }
  return true;
}

// ------------------------------------------------------------------ how assets relate to a company (124)
/** the company's office-verified portfolios and the active Value brand pages (relationOf's inputs) */
export async function relationContext(q: Q, companyId: string) {
  const verified = (await q.query(`SELECT business_id FROM meta_company_portfolios WHERE company_id = $1 AND status = 'verified'`, [companyId])).rows.map((r) => String(r.business_id));
  const brand = (await q.query(`SELECT page_id FROM meta_brand_pages WHERE active`)).rows.map((r) => String(r.page_id));
  return { verified: new Set(verified), brand: new Set(brand) };
}
const relationOfRow = (a: any, ctx: { verified: Set<string>; brand: Set<string> }) =>
  relationOf({ kind: a.kind, externalId: a.external_id, ownerBusinessId: a.owner_business_id ?? null }, ctx.verified, ctx.brand);

// ------------------------------------------------------------------ discovery
/**
 * What the company's Meta identity can reach, verified with Meta (never what a person typed): its business portfolios,
 * their owned / client / pending ad accounts and pages, the person's own ad accounts and pages (with page tokens and
 * tasks) and the Instagram accounts linked to the pages. Discovery RECORDS; it selects and claims nothing (124): the
 * agency selects its pages and ad account(s) itself. A complete pass marks what is no longer reached as REVOKED (a
 * selected asset is released); an incomplete one (an edge refused, a page cap) changes nothing it did not see.
 * Never touches another company's rows.
 */
export async function discoverAssets(db: Db, companyId: string, token: string, now: Date) {
  const conn = await one(db, `SELECT id FROM meta_connections WHERE company_id = $1`, [companyId]);
  if (!conn) throw conflict('اربط حساب Meta الأول');
  let complete = true;
  const errors: string[] = [];
  const seen: Sighting[] = [];
  const businesses: { id: string; name: string; verification: string | null }[] = [];
  const tryEdge = async (path: string, fn: (rows: any[]) => void) => {
    try { const r = await allOf(path, token); if (!r.complete) complete = false; fn(r.data); }
    catch (e) { complete = false; errors.push(safeMetaError(e)); if (isRateLimited(e)) throw e; }
  };
  const acct = (x: any, access: Sighting['access'], businessId: string | null, owner: string | null): Sighting | null => {
    const src = x?.ad_account ?? x;
    const id = accountNumber(src?.account_id ?? src?.id);
    // the owning portfolio: the portfolio whose owned_ad_accounts listed it, else what Meta reports on the account —
    // a FACT for the relation (owned only if the office verified that portfolio as the company's own)
    const reported = META_ID.test(String(src?.business?.id ?? '')) ? String(src.business.id) : null;
    return id ? { kind: 'ad_account', id, name: String(src?.name ?? ''), access, businessId, currency: typeof src?.currency === 'string' ? src.currency : null,
      timezone: typeof src?.timezone_name === 'string' ? src.timezone_name : null, accountStatus: src?.account_status != null ? Number(src.account_status) : null,
      ownerBusinessId: owner ?? reported } : null;
  };
  const ACCT_FIELDS = 'account_id,name,currency,timezone_name,account_status,business{id}';
  await tryEdge('me/businesses?fields=id,name,verification_status&limit=100', (rows) => {
    for (const b of rows) if (META_ID.test(String(b?.id))) businesses.push({ id: String(b.id), name: String(b.name ?? ''), verification: b.verification_status ? String(b.verification_status) : null });
  });
  for (const b of businesses) {
    // membership of a portfolio is not ownership by the agency: these are recorded with the portfolio Meta names as owner
    await tryEdge(`${b.id}/owned_ad_accounts?fields=${ACCT_FIELDS}&limit=100`, (rows) => rows.forEach((x) => { const s = acct(x, 'OWNED', b.id, b.id); if (s) seen.push(s); }));
    await tryEdge(`${b.id}/client_ad_accounts?fields=${ACCT_FIELDS}&limit=100`, (rows) => rows.forEach((x) => { const s = acct(x, 'AGENCY_ACCESS', b.id, null); if (s) seen.push(s); }));
    await tryEdge(`${b.id}/pending_client_ad_accounts?fields=ad_account{${ACCT_FIELDS}}&limit=100`, (rows) => rows.forEach((x) => { const s = acct(x, 'PENDING', b.id, null); if (s) seen.push(s); }));
    await tryEdge(`${b.id}/owned_pages?fields=id,name&limit=100`, (rows) => rows.forEach((x) => META_ID.test(String(x?.id)) && seen.push({ kind: 'page', id: String(x.id), name: String(x.name ?? ''), access: 'OWNED', businessId: b.id, ownerBusinessId: b.id })));
    await tryEdge(`${b.id}/client_pages?fields=id,name&limit=100`, (rows) => rows.forEach((x) => META_ID.test(String(x?.id)) && seen.push({ kind: 'page', id: String(x.id), name: String(x.name ?? ''), access: 'AGENCY_ACCESS', businessId: b.id })));
  }
  // the person's own roles on ad accounts: a role is access, never ownership
  await tryEdge(`me/adaccounts?fields=${ACCT_FIELDS}&limit=100`, (rows) => rows.forEach((x) => { const s = acct(x, 'AGENCY_ACCESS', null, null); if (s) seen.push(s); }));
  await tryEdge('me/accounts?fields=id,name,access_token,tasks,instagram_business_account{id,username}&limit=100', (rows) => rows.forEach((x) => {
    if (!META_ID.test(String(x?.id))) return;
    const known = seen.find((s) => s.kind === 'page' && s.id === String(x.id));
    seen.push({ kind: 'page', id: String(x.id), name: String(x.name ?? ''), access: known?.access ?? 'AGENCY_ACCESS', tasks: Array.isArray(x.tasks) ? x.tasks.map(String) : [],
      pageToken: typeof x.access_token === 'string' ? x.access_token : null });
    const ig = x.instagram_business_account;
    if (META_ID.test(String(ig?.id ?? ''))) seen.push({ kind: 'instagram', id: String(ig.id), name: String(ig.username ?? ''), access: known?.access ?? 'AGENCY_ACCESS', parentId: String(x.id) });
  }));
  const assets = mergeSightings(seen);
  const stats = { businesses: businesses.length, adAccounts: 0, pages: 0, instagram: 0, revoked: 0, released: 0 };
  await db.tx(async (q) => {
    await pinTo(q, 'crm');   // Meta agency data is crm's: the lock / FOR UPDATE is taken there
    await q.query(`SELECT pg_advisory_xact_lock(hashtext('meta_agency_discover:' || $1))`, [companyId]);
    for (const b of businesses) {
      await q.query(`INSERT INTO meta_businesses (company_id, connection_id, business_id, name, verification, access, last_seen_at)
          VALUES ($1,$2,$3,$4,$5,'OWNED',$6) ON CONFLICT (company_id, business_id) DO UPDATE SET name = EXCLUDED.name,
          verification = EXCLUDED.verification, access = 'OWNED', last_seen_at = EXCLUDED.last_seen_at, connection_id = EXCLUDED.connection_id`,
        [companyId, conn.id, b.id, b.name.slice(0, 300), b.verification, now]);
    }
    for (const a of assets) {
      stats[a.kind === 'ad_account' ? 'adAccounts' : a.kind === 'page' ? 'pages' : 'instagram']++;
      // a selected asset Meta no longer lets the company use is released (the selection ends; history is kept)
      const usable = a.access === 'OWNED' || a.access === 'AGENCY_ACCESS';
      const r = await one(q, `INSERT INTO meta_assets (company_id, connection_id, kind, external_id, name, business_id, parent_external_id, access, tasks,
            currency, timezone_name, account_status, page_token, last_verified_at, last_error, owner_business_id)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,NULL,$15)
          ON CONFLICT (company_id, kind, external_id) DO UPDATE SET connection_id = EXCLUDED.connection_id, name = EXCLUDED.name,
            business_id = COALESCE(EXCLUDED.business_id, meta_assets.business_id), parent_external_id = COALESCE(EXCLUDED.parent_external_id, meta_assets.parent_external_id),
            access = EXCLUDED.access, tasks = EXCLUDED.tasks, currency = COALESCE(EXCLUDED.currency, meta_assets.currency),
            timezone_name = COALESCE(EXCLUDED.timezone_name, meta_assets.timezone_name), account_status = EXCLUDED.account_status,
            page_token = COALESCE(EXCLUDED.page_token, meta_assets.page_token), last_verified_at = EXCLUDED.last_verified_at, last_error = NULL,
            owner_business_id = COALESCE(EXCLUDED.owner_business_id, meta_assets.owner_business_id),
            selected = meta_assets.selected AND $16::boolean,
            released_at = CASE WHEN meta_assets.selected AND NOT $16::boolean THEN EXCLUDED.last_verified_at ELSE meta_assets.released_at END,
            release_reason = CASE WHEN meta_assets.selected AND NOT $16::boolean THEN 'access_removed' ELSE meta_assets.release_reason END
          RETURNING (xmax <> 0 AND released_at = $14) AS released`,
        [companyId, conn.id, a.kind, a.id, a.name.slice(0, 300), a.businessId ?? null, a.parentId ?? null, a.access, a.tasks ?? [], a.currency ?? null,
          a.timezone ?? null, a.accountStatus ?? null, a.kind === 'page' && a.pageToken ? seal(a.pageToken) : null, now, a.ownerBusinessId ?? null, usable]);
      if (r?.released) stats.released++;
    }
    if (complete) {
      // only a complete pass may conclude that access was taken away
      const keys = assets.map((a) => `${a.kind}:${a.id}`);
      const gone = (await q.query(`UPDATE meta_assets SET access = 'REVOKED', page_token = NULL, leadgen_subscribed = false, last_verified_at = $3,
            released_at = CASE WHEN selected OR access IN ('OWNED', 'AGENCY_ACCESS', 'PENDING') THEN $3 ELSE released_at END,
            release_reason = CASE WHEN selected OR access IN ('OWNED', 'AGENCY_ACCESS', 'PENDING') THEN 'access_removed' ELSE release_reason END,
            selected = false
          WHERE company_id = $1 AND access <> 'REVOKED' AND NOT ((kind || ':' || external_id) = ANY($2::text[])) RETURNING id`, [companyId, keys, now])).rows;
      stats.revoked = gone.length;
    }
    // a campaign on an ad account the company no longer holds: its external access is lost (history kept)
    await q.query(`UPDATE meta_ad_campaigns c SET external_access = 'lost', updated_at = $2 WHERE c.company_id = $1 AND c.external_access <> 'lost' AND NOT (${HELD})`, [companyId, now]);
    await q.query(`UPDATE meta_connections SET last_discovery_at = $2, last_error = $3, updated_at = $2 WHERE company_id = $1`,
      [companyId, now, errors.length ? errors.at(-1)!.slice(0, 300) : null]);
  });
  return { complete, errors: [...new Set(errors)].slice(0, 5), ...stats };
}

// ------------------------------------------------------------------ selection (124)
export class SelectionRefused extends Error {
  constructor(readonly reason: string, message: string, readonly conflict?: Parameters<typeof recordConflict>[1]) { super(message); }
}

/**
 * The company selects one of the ad accounts its Meta reaches as the one it advertises from. One company per ad account
 * (database: meta_assets_ad_account_selected), decided under a per-account transaction lock: an account another company
 * already selected is refused and recorded as a conflict for the office (which may reassign it) — never taken over,
 * whatever discovery order or portfolio membership. Throws SelectionRefused.
 */
export async function selectAdAccount(q: Q, p: { companyId: string; userId: string | null }, assetId: string, now: Date) {
  const pre = await one(q, `SELECT external_id FROM meta_assets WHERE id = $1 AND company_id = $2 AND kind = 'ad_account'`, [assetId, p.companyId]);
  if (!pre) throw notFound('حساب الإعلانات مش موجود');
  await q.query(`SELECT pg_advisory_xact_lock(hashtextextended('meta_ad_account:' || $1, 0))`, [pre.external_id]);
  const a = await one(q, `SELECT * FROM meta_assets WHERE id = $1 AND company_id = $2 FOR UPDATE`, [assetId, p.companyId]);
  if (a.selected) return { changed: false, asset: a };
  if (!usableForAds(a) || !accountUsable(a.account_status)) throw new SelectionRefused('ad_account_unavailable', `حساب الإعلانات ده مش متاح لشركتك على Meta دلوقتي (${a.access})`);
  const holder = await one(q, `SELECT company_id FROM meta_assets WHERE kind = 'ad_account' AND external_id = $1 AND selected AND company_id <> $2`, [a.external_id, p.companyId]);
  if (holder) {
    throw new SelectionRefused('ad_account_in_use', 'حساب الإعلانات ده مختار من شركة تانية على VALUNIVO — اتسجّل طلبك للمراجعة عند الإدارة',
      { kind: 'ad_account_claim', externalId: a.external_id, claimant: p.companyId, holder: holder.company_id, details: { via: 'select' } });
  }
  const row = await one(q, `UPDATE meta_assets SET selected = true, selected_at = $3, selected_by_user = $4, released_at = NULL, release_reason = NULL
      WHERE id = $1 AND company_id = $2 RETURNING *`, [a.id, p.companyId, now, p.userId]);
  await auditCo(q, p, 'ad_account_selected', 'meta_asset', a.id, undefined, { account: a.external_id });
  return { changed: true, asset: row };
}

/** the company stops using an ad account: its selection ends (released), its campaigns there are no longer synced; history stays */
export async function deselectAdAccount(q: Q, p: { companyId: string; userId: string | null }, assetId: string, now: Date, reason: 'deselected' | 'office_decision' = 'deselected') {
  const a = await one(q, `UPDATE meta_assets SET selected = false, released_at = $3, release_reason = $4 WHERE id = $1 AND company_id = $2 AND kind = 'ad_account' AND selected
      RETURNING id, external_id`, [assetId, p.companyId, now, reason]);
  if (!a) return false;
  await q.query(`UPDATE meta_ad_campaigns SET external_access = 'lost', updated_at = $3 WHERE company_id = $1 AND ad_account_id = $2`, [p.companyId, a.id, now]);
  await auditCo(q, p, 'ad_account_released', 'meta_asset', a.id, undefined, { account: a.external_id, reason });
  return true;
}

// ------------------------------------------------------------------ OAuth callback for a company (called by integrations.ts)
/**
 * The second half of a company's «Connect Meta»: the state was signed for THIS company and person and its nonce is consumed
 * here once (atomic UPDATE). The token must be a valid user token of our app with the required permissions; only then is
 * it kept, sealed, on the company's own connection — never on the office's, never on another company's.
 */
export async function companyOAuthCallback(db: Db, now: Date, actor: { companyId: string; userId: string | null }, actorKey: string, nonce: string,
  query: URLSearchParams, page: (status: number, good: boolean, title: string, detail: string) => any) {
  const c = oauthConfig();
  if (!c.ok) return page(404, false, 'ربط Meta مش متجهز', 'الإعدادات على السيرفر ناقصة — كلم المسؤول.');
  if (!(await agencyInstalled(db))) return page(404, false, 'ربط Meta مش متجهز', 'قاعدة البيانات محتاجة تحديث (122).');
  const invalidLink = () => page(400, false, 'الرابط ده مش صالح', 'ابدأ الربط تاني من التطبيق (الرابط بيتستخدم مرة واحدة وبينتهي بعد 10 دقايق).');
  const used = await one(db, `UPDATE meta_oauth_states SET used_at = $4 WHERE nonce_hash = $1 AND company_id = $2 AND user_id IS NOT DISTINCT FROM $3
      AND used_at IS NULL AND expires_at > $4 RETURNING nonce_hash`, [companyNonceHash(actorKey, nonce), actor.companyId, actor.userId, now]);
  if (!used) return invalidLink();
  // the person must still be allowed now (company active, member active, role may manage the connection)
  const co = await one(db, `SELECT c.id, c.status = 'active' AND c.login_active AS active, u.active AS user_active, u.role
      FROM marketing_companies c LEFT JOIN marketing_company_users u ON u.id = $2 AND u.company_id = c.id WHERE c.id = $1`, [actor.companyId, actor.userId]);
  const role = actor.userId ? co?.role : 'owner';
  if (!co?.active || (actor.userId && co.user_active !== true) || !role || !agencyCan(role, 'connection.manage')) {
    return page(403, false, 'مش مسموح', 'الحساب اللي بدأ الربط مبقاش عنده صلاحية ربط Meta للشركة.');
  }
  const who = { companyId: actor.companyId, userId: actor.userId };
  if (query.get('error')) {
    await auditCo(db, who, 'oauth_declined', 'meta_connection', null, undefined, { reason: String(query.get('error_reason') ?? '').replace(/[^a-z_]/gi, '').slice(0, 60) });
    return page(400, false, 'الربط اتلغى', 'ما تمش إعطاء الصلاحيات على فيسبوك. تقدر تبدأ تاني من التطبيق.');
  }
  const code = String(query.get('code') ?? '');
  if (!/^[A-Za-z0-9_\-#.]{10,2000}$/.test(code)) return invalidLink();
  let token: string; let expiresAt: Date | null = null; let missing: string[]; let granted: string[]; let userHash: string | null = null;
  try {
    const short = tokenFrom(await metaFetch(codeExchangeUrl(c.cfg, code)));
    const long = tokenFrom(await metaFetch(longLivedUrl(c.cfg, short.token)));
    token = long.token;
    const debug = await metaFetch(`${graphBase()}/debug_token?input_token=${encodeURIComponent(token)}&access_token=${encodeURIComponent(`${c.cfg.appId}|${c.cfg.appSecret}`)}`);
    if (!tokenIsOurs(debug, c.cfg.appId)) throw new Error('the token is not a valid user token of this app');
    if (/^[0-9]{3,30}$/.test(String(debug?.data?.user_id ?? ''))) userHash = metaUserHash(String(debug.data.user_id));
    const exp = Number(debug?.data?.expires_at ?? 0);
    expiresAt = exp > 0 ? new Date(exp * 1000) : (long.expiresIn ? new Date(now.getTime() + long.expiresIn * 1000) : null);
    const perms = await metaFetch(`${graphBase()}/me/permissions?access_token=${encodeURIComponent(token)}`);
    missing = missingScopes(perms); granted = grantedScopes(perms);
  } catch (e) {
    await db.query(`UPDATE meta_connections SET last_error = $2, updated_at = $3 WHERE company_id = $1`, [actor.companyId, `OAuth: ${safeMetaError(e)}`, now]);
    await auditCo(db, who, 'oauth_failed', 'meta_connection', null, undefined, { stage: 'exchange' });
    return page(502, false, 'فيسبوك رفض الربط', 'جرب تاني بعد شوية.');
  }
  const missingRequired = missing.filter((s) => (META_SCOPES_REQUIRED as readonly string[]).includes(s));
  if (missingRequired.length) {
    await auditCo(db, who, 'oauth_incomplete', 'meta_connection', null, undefined, { missingScopes: missingRequired });
    return page(400, false, 'الصلاحيات ناقصة — الربط ما اتحفظش', `اسمح بالصلاحيات دي وابدأ الربط تاني: ${missingRequired.join('، ')}. الربط القديم (لو موجود) فضل زي ما هو.`);
  }
  const conn = await db.tx(async (q) => {
    await pinTo(q, 'crm');   // Meta agency data is crm's: the lock / FOR UPDATE is taken there
    const old = await one(q, `SELECT id, meta_user_hash FROM meta_connections WHERE company_id = $1 FOR UPDATE`, [actor.companyId]);
    const row = await one(q, `INSERT INTO meta_connections (company_id, status, access_token, token_expires_at, meta_user_hash, scopes, missing_scopes,
          connected_by_user, connected_at, last_checked_at, last_error, disconnected_at, updated_at)
        VALUES ($1,'active',$2,$3,$4,$5,$6,$7,$8,$8,NULL,NULL,$8)
        ON CONFLICT (company_id) DO UPDATE SET status = 'active', access_token = EXCLUDED.access_token, token_expires_at = EXCLUDED.token_expires_at,
          meta_user_hash = EXCLUDED.meta_user_hash, scopes = EXCLUDED.scopes, missing_scopes = EXCLUDED.missing_scopes,
          connected_by_user = EXCLUDED.connected_by_user, connected_at = EXCLUDED.connected_at, last_checked_at = EXCLUDED.last_checked_at,
          last_error = NULL, disconnected_at = NULL, updated_at = EXCLUDED.updated_at RETURNING id`,
      [actor.companyId, seal(token), expiresAt, userHash, granted, missing, actor.userId, now]);
    // another Meta person connected the company: what the previous identity reached is verified again by discovery
    if (old && old.meta_user_hash && old.meta_user_hash !== userHash) {
      await q.query(`UPDATE meta_assets SET page_token = NULL WHERE company_id = $1`, [actor.companyId]);
    }
    await auditCo(q, who, old ? 'reconnected' : 'connected', 'meta_connection', row.id, undefined, { missingOptional: missing, insights: insightsGranted(granted) });
    return row;
  });
  let found = '';
  try {
    const d = await discoverAssets(db, actor.companyId, token, now);
    found = ` اتلقى ${d.adAccounts} حساب إعلانات و${d.pages} صفحة — اختار صفحات Value وحساب الإعلانات بتاعك من «إعلانات Meta».`;
  } catch (e) { await db.query(`UPDATE meta_connections SET last_error = $2 WHERE id = $1`, [conn.id, `Discovery: ${safeMetaError(e)}`]); }
  return page(200, true, 'تم ربط Meta لشركتك', `الربط اتحفظ.${found}` + (insightsGranted(granted) ? '' : ' (صلاحية ads_read ما اتسمحتش — أرقام الصرف مش متاحة.)'));
}

/**
 * A Meta campaign's leads are already routed by a CRM campaign that is not this company's (the office's — no marketing
 * company — or another company's). Thrown inside the transaction so the whole operation is rolled back; the caller
 * records the conflict afterwards (recordConflict) and answers 409. Never names the other company to the caller.
 */
export class MappingConflict extends Error {
  constructor(readonly metaCampaignId: string, readonly leadCampaignId: string, readonly holderLeadCampaign: string, readonly holderCompany: string | null) {
    super('lead_mapping_conflict');
  }
}

/**
 * The Meta campaign feeds the company's CRM campaign: its leads land there (meta_sync.ts takeMetaLead). Every CRM campaign
 * that maps it is looked at first (under a per-Meta-campaign lock): one of the company's OWN is freed (a Meta campaign
 * feeds one CRM campaign); one of the office's or another company's — active or not — is never touched: MappingConflict.
 * Historical leads and their attribution are never changed here.
 */
async function linkLeadCampaign(q: Q, companyId: string, leadCampaignId: string, metaCampaignId: string) {
  await q.query(`SELECT pg_advisory_xact_lock(hashtextextended('meta_campaign_link:' || $1, 0))`, [metaCampaignId]);
  const lc = await one(q, `SELECT id FROM lead_campaigns WHERE id = $1 AND marketing_company_id = $2 FOR UPDATE`, [leadCampaignId, companyId]);
  if (!lc) throw forbidden('الحملة دي مش بتاعة الشركة');
  const holders = (await q.query(`SELECT id, marketing_company_id FROM lead_campaigns WHERE $1 = ANY(meta_campaign_ids) AND id <> $2 ORDER BY id FOR UPDATE`,
    [metaCampaignId, leadCampaignId])).rows;
  const foreign = holders.find((h) => h.marketing_company_id !== companyId);
  if (foreign) throw new MappingConflict(metaCampaignId, leadCampaignId, foreign.id, foreign.marketing_company_id ?? null);
  if (holders.length) {
    await q.query(`UPDATE lead_campaigns SET meta_campaign_ids = array_remove(meta_campaign_ids, $2) WHERE id = ANY($1::uuid[]) AND marketing_company_id = $3`,
      [holders.map((h) => h.id), metaCampaignId, companyId]);
  }
  await q.query(`UPDATE lead_campaigns SET meta_campaign_ids = array_append(meta_campaign_ids, $2) WHERE id = $1 AND NOT ($2 = ANY(meta_campaign_ids))`, [leadCampaignId, metaCampaignId]);
}

/** a refused link → its open conflict (recorded after the rollback) and the 409 the company sees */
async function mappingRefused(db: Db, companyId: string, e: MappingConflict, now: Date, via: string): Promise<AppError> {
  const id = await recordConflict(db, { kind: 'lead_mapping', externalId: e.metaCampaignId, claimant: companyId, holder: e.holderCompany,
    claimantLeadCampaign: e.leadCampaignId, holderLeadCampaign: e.holderLeadCampaign, details: { via } }, now);
  return new AppError('conflict', 'حملة Meta دي مربوطة بحملة CRM تانية مش بتاعة الشركة — اتسجّلت للمراجعة عند الإدارة، وما اتغيرش أي حاجة',
    { reason: 'lead_mapping_conflict', conflictId: id, metaCampaignId: e.metaCampaignId, holder: e.holderCompany ? 'another_company' : 'office' });
}

// ------------------------------------------------------------------ association: a Meta campaign ↔ a VALUNIVO campaign (124)
/**
 * Checks before a Meta campaign is associated with a VALUNIVO campaign (lead_campaigns), against what the agency set on
 * its campaign: the ad account (when set, the Meta campaign must be on it) and the page(s) (when both sides are known,
 * the Meta campaign's ad sets must promote one of them). The campaign record must be the company's current one, on an
 * ad account it has selected (HELD).
 */
export async function associationProblem(q: Q, companyId: string, metaRow: any, lc: any): Promise<{ reason: string; message: string } | null> {
  if (metaRow.superseded_at) return { reason: 'superseded', message: 'الحملة دي بقت عند شركة تانية بتمسك حساب الإعلانات — السجل للتاريخ بس' };
  const held = await one(q, `SELECT a.external_id FROM meta_ad_campaigns c JOIN meta_assets a ON a.id = c.ad_account_id WHERE c.id = $1 AND c.company_id = $2 AND ${HELD}`,
    [metaRow.id, companyId]);
  if (!held) return { reason: 'ad_account_not_selected', message: 'حساب الإعلانات بتاع الحملة دي مش مختار لشركتك دلوقتي — اختاره الأول' };
  if (lc.marketing_company_id !== companyId) return { reason: 'not_yours', message: 'الحملة دي مش بتاعة الشركة' };
  if (!lc.active) return { reason: 'campaign_inactive', message: 'حملة VALUNIVO دي موقوفة — فعّلها الأول' };
  if (lc.meta_ad_account_id && lc.meta_ad_account_id !== held.external_id) {
    return { reason: 'ad_account_mismatch', message: 'حملة Meta دي على حساب إعلانات غير اللي متحدد في حملة VALUNIVO' };
  }
  const pages: string[] = lc.meta_page_ids ?? []; const promoted: string[] = metaRow.page_ids ?? [];
  if (pages.length && promoted.length && !promoted.some((x) => pages.includes(x))) {
    return { reason: 'page_mismatch', message: 'حملة Meta دي بتعلن لصفحة غير الصفحات المتحددة في حملة VALUNIVO' };
  }
  return null;
}

/**
 * Associates (or, with null, dissociates) the company's Meta campaign record with one of its VALUNIVO campaigns, inside
 * the caller's transaction. The Meta campaign leaves the company's previous VALUNIVO campaign; one of the office's or of
 * another company is never touched (MappingConflict; the database refuses a second mapping in any case). Leads already
 * received keep their campaign and attribution.
 */
export async function associate(q: Q, p: { companyId: string; userId: string | null }, metaRowId: string, leadCampaignId: string | null) {
  const c = await one(q, `SELECT * FROM meta_ad_campaigns WHERE id = $1 AND company_id = $2 FOR UPDATE`, [metaRowId, p.companyId]);
  if (!c) throw notFound();
  if (!c.meta_campaign_id) throw conflict('الحملة دي مالهاش رقم على Meta');
  const before = c.lead_campaign_id;
  let lc: any = null;
  if (leadCampaignId) {
    lc = await one(q, `SELECT * FROM lead_campaigns WHERE id = $1 AND marketing_company_id = $2 FOR UPDATE`, [leadCampaignId, p.companyId]);
    if (!lc) throw invalid('اختار حملة من حملات الشركة', { field: 'leadCampaignId' });
    const problem = await associationProblem(q, p.companyId, c, lc);
    if (problem) throw new AppError('conflict', problem.message, { reason: problem.reason });
  } else if (c.superseded_at) throw conflict('الحملة دي بقت عند شركة تانية بتمسك حساب الإعلانات — السجل للتاريخ بس');
  await q.query(`SELECT pg_advisory_xact_lock(hashtextextended('meta_campaign_link:' || $1, 0))`, [c.meta_campaign_id]);
  if (before && before !== leadCampaignId) {
    await q.query(`UPDATE lead_campaigns SET meta_campaign_ids = array_remove(meta_campaign_ids, $2) WHERE id = $1 AND marketing_company_id = $3`,
      [before, c.meta_campaign_id, p.companyId]);
  }
  if (lc) await linkLeadCampaign(q, p.companyId, lc.id, c.meta_campaign_id);
  await q.query(`UPDATE meta_ad_campaigns SET lead_campaign_id = $3, project_id = COALESCE($4, project_id), updated_at = now() WHERE id = $1 AND company_id = $2`,
    [c.id, p.companyId, lc?.id ?? null, lc?.project_id ?? null]);
  await auditCo(q, p, leadCampaignId ? 'campaign_linked' : 'campaign_unlinked', 'meta_ad_campaign', c.id, { leadCampaignId: before }, { leadCampaignId, metaCampaignId: c.meta_campaign_id });
}

/**
 * The older screens that write lead_campaigns.meta_campaign_ids directly — the office's campaign form (leads.ts) and
 * «الربط» (PATCH /leads/campaigns/:id/partner) — call this inside their transaction before writing (review findings
 * R2-1 / R2-2). For each Meta campaign id ADDED to the target campaign, under the same per-id lock as every other writer:
 *   - mapped by a VALUNIVO campaign of another owner (the office vs a company, or another company) → refused (409), and,
 *     when a company asked, recorded as a conflict for the office (lead_mapping_transferred moves it deliberately);
 *   - a company (partner) may add only a Meta campaign it holds on an ad account it selected, and the same checks as
 *     the association apply (ad account, page);
 *   - the office may not point a Meta campaign a company currently holds at a campaign of another owner.
 * Returns nothing; the caller then removes the ids only from campaigns of the SAME owner (moving its own mapping). Run the
 * caller's transaction inside withMappingGuard: a refusal is rolled back, then recorded, then answered 409.
 */
export async function guardMappingWrite(q: Q, target: { id: string; company: string | null; asPartner: boolean }, nextIds: readonly string[],
  prevIds: readonly string[]): Promise<void> {
  if (!(await agencyInstalled(q))) return;
  const added = [...new Set(nextIds)].filter((x) => !prevIds.includes(x)).sort();
  const refused = (reason: string, message: string, extra: Record<string, unknown> = {}) => new AppError('conflict', message, { reason, ...extra });
  for (const m of added) {
    await q.query(`SELECT pg_advisory_xact_lock(hashtextextended('meta_campaign_link:' || $1, 0))`, [m]);
    const other = await one(q, `SELECT id, marketing_company_id FROM lead_campaigns WHERE $1 = ANY(meta_campaign_ids) AND id <> $2
        AND marketing_company_id IS DISTINCT FROM $3 LIMIT 1`, [m, target.id, target.company]);
    if (other) {
      throw new GuardRefused(refused('lead_mapping_conflict', 'حملة Meta دي مربوطة بحملة VALUNIVO تانية مش بتاعة نفس الجهة — ما اتغيرش أي حاجة' +
        (target.company ? '، واتسجّلت للمراجعة' : ' (انقلها من «تعارضات Meta» بقرار وسبب)'), { metaCampaignId: m }),
        target.company ? { kind: 'lead_mapping', externalId: m, claimant: target.company, holder: other.marketing_company_id ?? null,
          claimantLeadCampaign: target.id, holderLeadCampaign: other.id, details: { via: target.asPartner ? 'partner_picker' : 'office_form' } } : undefined);
    }
    const holder = await one(q, `SELECT c.* FROM meta_ad_campaigns c WHERE c.meta_campaign_id = $1 AND ${HELD}`, [m]);
    if (target.asPartner) {
      if (!holder || holder.company_id !== target.company) {
        throw refused('meta_campaign_not_held', 'اربط حملات Meta من «إعلانات Meta»: الحملة لازم تكون على حساب إعلانات اختارته شركتك', { metaCampaignId: m });
      }
      const lc = await one(q, `SELECT * FROM lead_campaigns WHERE id = $1`, [target.id]);
      const problem = await associationProblem(q, target.company!, holder, lc);
      if (problem) throw refused(problem.reason, problem.message, { metaCampaignId: m });
    } else if (holder && holder.company_id !== target.company) {
      throw refused('meta_campaign_held_by_company', 'حملة Meta دي بتديرها شركة تسويق على حساب إعلاناتها — ما ينفعش تتربط بحملة جهة تانية', { metaCampaignId: m });
    }
  }
}

/**
 * FZ-03 (2026-12-19): the Ad IDs (133, lead_campaigns.meta_ad_ids) written on a campaign route that ad's Click-to-WhatsApp
 * messages to it before Meta is even asked (whatsapp.ts readAd). An ad ADDED that a marketing company holds (synced from an
 * ad account it selected) is refused on any other owner's campaign — a company's or the office's. An ad nobody holds stays
 * free, as 133 intends (an ad account not shared with us): proving who owns such an ad needs Meta — an owner's decision.
 * Inside the caller's transaction (crm), each ad under its own lock.
 */
export async function guardAdIdsWrite(q: Q, target: { company: string | null; asPartner: boolean }, nextIds: readonly string[],
  prevIds: readonly string[]): Promise<void> {
  const added = [...new Set(nextIds)].filter((x) => !prevIds.includes(x)).sort();
  if (!added.length || !(await agencyInstalled(q))) return;
  for (const ad of added) {
    await q.query(`SELECT pg_advisory_xact_lock(hashtextextended('meta_ad_link:' || $1, 0))`, [ad]);
    const holder = await one(q, `SELECT c.company_id FROM meta_ads d JOIN meta_ad_sets s ON s.id = d.ad_set_id
        JOIN meta_ad_campaigns c ON c.id = s.campaign_id WHERE d.meta_ad_id = $1 AND ${HELD} LIMIT 1`, [ad]);
    if (holder && holder.company_id !== target.company) {
      // a company is not told who holds it
      throw new AppError('conflict', target.asPartner ? `الإعلان ${ad} على حساب إعلانات جهة تانية`
        : `الإعلان ${ad} بتديره شركة تسويق على حساب إعلاناتها — ما ينفعش يتربط بحملة جهة تانية`,
        { reason: 'meta_ad_held_by_company', field: 'metaAdIds', metaAdId: ad });
    }
  }
}

/** the office changes a VALUNIVO campaign's company: refused while it maps a Meta campaign another company holds */
export async function guardCompanyChange(q: Q, leadCampaignId: string, ids: readonly string[], newCompany: string | null): Promise<void> {
  if (!ids.length || !(await agencyInstalled(q))) return;
  const held = await one(q, `SELECT c.meta_campaign_id FROM meta_ad_campaigns c WHERE c.meta_campaign_id = ANY($1::text[]) AND c.company_id IS DISTINCT FROM $2 AND ${HELD} LIMIT 1`,
    [ids, newCompany]);
  if (held) {
    throw new AppError('conflict', 'الحملة دي بتستقبل ليدز حملة Meta بتديرها شركة تسويق — نقلها لجهة تانية لازم يكون من «تعارضات Meta» بقرار وسبب',
      { reason: 'meta_campaign_held_by_company', metaCampaignId: held.meta_campaign_id, leadCampaignId });
  }
}

/** a refusal of guardMappingWrite: the 409 to answer and, when a company asked, the conflict to record after the rollback */
export class GuardRefused extends Error {
  constructor(readonly app: AppError, readonly conflictSpec?: Parameters<typeof recordConflict>[1]) { super(app.message); }
}
/** runs a mapping write (its own transaction inside fn); refusals become 409s — and conflicts recorded once rolled back */
export async function withMappingGuard<T>(db: Db, now: Date, fn: () => Promise<T>): Promise<T> {
  try { return await fn(); } catch (e) {
    if (e instanceof GuardRefused) {
      const id = e.conflictSpec ? await recordConflict(db, e.conflictSpec, now) : null;
      throw new AppError('conflict', e.app.message, { ...((e.app as any).details ?? {}), ...(id ? { conflictId: id } : {}) });
    }
    if (mappingTaken(e)) {
      throw new AppError('conflict', 'حملة Meta دي اتربطت بحملة VALUNIVO تانية في نفس اللحظة — ما اتغيرش أي حاجة', { reason: 'lead_mapping_conflict' });
    }
    throw e;
  }
}

/**
 * The ads / ad-sets edges leave ARCHIVED and DELETED objects out unless effective_status asks for them (review §23.4): an
 * ad archived before VALUNIVO first read it would never be listed and its leads never read. Every status is asked for; if
 * Meta refuses the filter (an invalid-parameter answer, e.g. a status this Graph version does not know) the edge is read
 * without it, as before, so the filter can never make a sync fail.
 */
const AD_ALL_STATUSES = ['ACTIVE', 'PAUSED', 'DELETED', 'PENDING_REVIEW', 'DISAPPROVED', 'PREAPPROVED', 'PENDING_BILLING_INFO', 'CAMPAIGN_PAUSED',
  'ARCHIVED', 'ADSET_PAUSED', 'IN_PROCESS', 'WITH_ISSUES'];
const ADSET_ALL_STATUSES = ['ACTIVE', 'PAUSED', 'DELETED', 'CAMPAIGN_PAUSED', 'ARCHIVED', 'IN_PROCESS', 'WITH_ISSUES'];
async function allStatuses(path: string, statuses: readonly string[], token: string, max: number) {
  try { return await allOf(`${path}&effective_status=${encodeURIComponent(JSON.stringify(statuses))}`, token, max); }
  catch (e) { if (Number((e as any)?.metaCode) === 100) return allOf(path, token, max); throw e; }
}
/** the effective_status of every ad set of a campaign record as last read (deliveryStatus' input) */
async function adSetStatuses(q: Q, campaignRow: string): Promise<string[]> {
  return (await q.query(`SELECT effective_status FROM meta_ad_sets WHERE campaign_id = $1`, [campaignRow])).rows.map((x) => x.effective_status);
}

export async function importChildren(db: Db, companyId: string, campaignRow: string, metaCampaign: string, token: string, now: Date) {
  const sets = await allStatuses(`${metaCampaign}/adsets?fields=${ADSET_FIELDS}&limit=100`, ADSET_ALL_STATUSES, token, 10);
  const map = new Map<string, string>();
  for (const s of sets.data) {
    if (!META_ID.test(String(s?.id))) continue;
    const r = await one(db, `INSERT INTO meta_ad_sets (company_id, campaign_id, meta_adset_id, name, optimization_goal, billing_event, bid_strategy, bid_amount,
          destination_type, daily_budget, lifetime_budget, start_time, end_time, targeting, promoted_object, meta_status, effective_status, last_synced_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
        ON CONFLICT (company_id, meta_adset_id) WHERE meta_adset_id IS NOT NULL DO UPDATE SET name = EXCLUDED.name, optimization_goal = EXCLUDED.optimization_goal,
          billing_event = EXCLUDED.billing_event, bid_strategy = EXCLUDED.bid_strategy, bid_amount = EXCLUDED.bid_amount, destination_type = EXCLUDED.destination_type,
          daily_budget = EXCLUDED.daily_budget, lifetime_budget = EXCLUDED.lifetime_budget, start_time = EXCLUDED.start_time, end_time = EXCLUDED.end_time,
          targeting = EXCLUDED.targeting, promoted_object = EXCLUDED.promoted_object, meta_status = EXCLUDED.meta_status, effective_status = EXCLUDED.effective_status,
          last_synced_at = EXCLUDED.last_synced_at, updated_at = EXCLUDED.last_synced_at
        WHERE meta_ad_sets.company_id = EXCLUDED.company_id RETURNING id`,
      [companyId, campaignRow, String(s.id), String(s.name ?? s.id).slice(0, 400) || String(s.id), s.optimization_goal ?? null, s.billing_event ?? null,
        s.bid_strategy ?? null, intOrNull(s.bid_amount), s.destination_type ?? null, intOrNull(s.daily_budget), intOrNull(s.lifetime_budget),
        metaTime(s.start_time), metaTime(s.end_time), JSON.stringify(s.targeting ?? {}), s.promoted_object ? JSON.stringify(s.promoted_object) : null,
        s.status ?? null, s.effective_status ?? null, now]);
    if (r) map.set(String(s.id), r.id);
  }
  const ads = await allStatuses(`${metaCampaign}/ads?fields=${AD_FIELDS}&limit=200`, AD_ALL_STATUSES, token, 10);
  let n = 0;
  for (const a of ads.data) {
    const set = map.get(String(a?.adset_id ?? ''));
    if (!META_ID.test(String(a?.id)) || !set) continue;
    await db.query(`INSERT INTO meta_ads (company_id, ad_set_id, meta_ad_id, meta_creative_id, name, meta_status, effective_status, last_synced_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
        ON CONFLICT (company_id, meta_ad_id) WHERE meta_ad_id IS NOT NULL DO UPDATE SET ad_set_id = EXCLUDED.ad_set_id, meta_creative_id = EXCLUDED.meta_creative_id,
          name = EXCLUDED.name, meta_status = EXCLUDED.meta_status, effective_status = EXCLUDED.effective_status, last_synced_at = EXCLUDED.last_synced_at,
          updated_at = EXCLUDED.last_synced_at
        WHERE meta_ads.company_id = EXCLUDED.company_id`,
      [companyId, set, String(a.id), META_ID.test(String(a?.creative?.id ?? '')) ? String(a.creative.id) : null, String(a.name ?? a.id).slice(0, 400) || String(a.id),
        a.status ?? null, a.effective_status ?? null, now]);
    n++;
  }
  // the pages its ad sets promote (lead ads: promoted_object.page_id) — used to check an association against the page(s)
  const pages = [...new Set(sets.data.map((s) => String(s?.promoted_object?.page_id ?? '')).filter((x) => META_ID.test(x)))];
  if (sets.complete) await db.query(`UPDATE meta_ad_campaigns SET page_ids = $3 WHERE id = $1 AND company_id = $2`, [campaignRow, companyId, pages]);
  return { adSets: map.size, ads: n, complete: sets.complete && ads.complete };
}

// ------------------------------------------------------------------ import / sync from Meta (read only)
const CAMPAIGN_FIELDS = 'id,name,objective,status,effective_status,daily_budget,lifetime_budget,bid_strategy,special_ad_categories,buying_type,created_time,updated_time,start_time,stop_time,account_id';
const ADSET_FIELDS = 'id,name,status,effective_status,optimization_goal,billing_event,bid_strategy,bid_amount,daily_budget,lifetime_budget,start_time,end_time,targeting,promoted_object,destination_type,updated_time';
const AD_FIELDS = 'id,name,status,effective_status,adset_id,creative{id},updated_time';

/**
 * One observation of a campaign's state → its running periods (meta_campaign_runs; lib/meta-agency.ts runStep): a period
 * opens when it is seen running, closes when it is seen stopped. Boundaries come from Meta when Meta gives them (start_time,
 * a passed stop_time), otherwise they are the observation time, marked «observed». A closed period is never rewritten.
 */
export async function observeRun(db: Db, companyId: string, campaignId: string, effective: string | null, start: Date | null, stop: Date | null, now: Date) {
  await db.tx(async (q) => {
    await pinTo(q, 'crm');   // Meta agency data is crm's: the lock / FOR UPDATE is taken there
    await q.query(`SELECT pg_advisory_xact_lock(hashtext('meta_run:' || $1))`, [campaignId]);
    const runs = (await q.query(`SELECT * FROM meta_campaign_runs WHERE campaign_id = $1 AND company_id = $2 ORDER BY started_at`, [campaignId, companyId])).rows;
    const o = runs.find((r) => !r.stopped_at);
    const open: Run | null = o ? { startedAt: new Date(o.started_at), startBasis: o.start_basis, lastSeenRunningAt: new Date(o.last_seen_running_at), stoppedAt: null, stopBasis: null } : null;
    const step = runStep({ open, anyRun: runs.length > 0, effective, start, stop, now });
    if (step.kind === 'open') {
      await q.query(`INSERT INTO meta_campaign_runs (company_id, campaign_id, started_at, start_basis, last_seen_running_at) VALUES ($1,$2,$3,$4,$5)`,
        [companyId, campaignId, step.startedAt, step.startBasis, now]);
    } else if (step.kind === 'seen' && o && step.at.getTime() === now.getTime()) {
      await q.query(`UPDATE meta_campaign_runs SET last_seen_running_at = $2 WHERE id = $1 AND stopped_at IS NULL`, [o.id, now]);
    } else if (step.kind === 'close' && o) {
      await q.query(`UPDATE meta_campaign_runs SET stopped_at = GREATEST($2::timestamptz, started_at), stop_basis = $3, stop_status = $4 WHERE id = $1 AND stopped_at IS NULL`,
        [o.id, step.stoppedAt, step.stopBasis, effective ? String(effective).slice(0, 40) : null]);
    } else if (step.kind === 'closed_period') {
      await q.query(`INSERT INTO meta_campaign_runs (company_id, campaign_id, started_at, start_basis, last_seen_running_at, stopped_at, stop_basis, stop_status)
          VALUES ($1,$2,$3,'meta_start_time',$4,$4,'meta_stop_time',$5)`, [companyId, campaignId, step.startedAt, step.stoppedAt, effective ? String(effective).slice(0, 40) : null]);
    }
    await q.query(`UPDATE meta_ad_campaigns SET lifecycle_checked_at = $3 WHERE id = $1 AND company_id = $2`, [campaignId, companyId, now]);
  });
}

/**
 * The Meta campaigns of one of the company's SELECTED ad accounts, brought in (or refreshed) so the agency can associate
 * them: stored with their Meta ids, never created or changed on Meta, never associated by themselves. A Meta campaign
 * another company holds (it selected the ad account) is skipped and recorded; a record of a company whose selection
 * ended is kept as history (superseded) and this company gets its own. Children (ad sets, ads) are read for associated
 * campaigns and when the campaign changed on Meta.
 */
export async function importAccount(db: Db, companyId: string, assetId: string, token: string, now: Date,
  opts: { only?: string[] | null; userId?: string | null; budget?: Budget } = {}) {
  const acct = await one(db, `SELECT * FROM meta_assets WHERE id = $1 AND company_id = $2 AND kind = 'ad_account'`, [assetId, companyId]);
  if (!acct) throw notFound('حساب الإعلانات مش موجود');
  if (!acct.selected || !usableForAds(acct)) throw conflict('اختار حساب الإعلانات ده لشركتك الأول (أو هو مبقاش متاح على Meta)');
  const stats = { imported: 0, updated: 0, unchanged: 0, managedElsewhere: 0, tookOver: 0, adSets: 0, ads: 0 };
  const list = await allOf(`act_${acct.external_id}/campaigns?fields=${CAMPAIGN_FIELDS}&limit=100`, token, 20);
  const only = opts.only ? new Set(opts.only) : null;
  let complete = list.complete;
  for (const m of list.data) {
    if (opts.budget && !opts.budget.left()) return { ...stats, complete: false };
    const mid = String(m?.id ?? '');
    if (!META_ID.test(mid) || (only && !only.has(mid))) continue;
    const updated = metaTime(m.updated_time);
    const old = await one(db, `SELECT id, meta_updated_time, lead_campaign_id FROM meta_ad_campaigns WHERE meta_campaign_id = $1 AND company_id = $2`, [mid, companyId]);
    const fresh = !old || !old.meta_updated_time || !updated || updated.getTime() !== new Date(old.meta_updated_time).getTime();
    const row = await db.tx(async (q) => {
      await pinTo(q, 'crm');   // Meta agency data is crm's: the lock / FOR UPDATE is taken there
      await q.query(`SELECT pg_advisory_xact_lock(hashtext('meta_campaign:' || $1))`, [mid]);
      const other = await one(q, `SELECT c.id, c.company_id, (${HELD}) AS held FROM meta_ad_campaigns c
          WHERE c.meta_campaign_id = $1 AND c.company_id <> $2 AND c.superseded_at IS NULL FOR UPDATE OF c`, [mid, companyId]);
      if (other?.held) return { held: other.company_id };
      if (other) await q.query(`UPDATE meta_ad_campaigns SET superseded_at = $2, external_access = 'lost', updated_at = $2 WHERE id = $1`, [other.id, now]);
      const r = await one(q, `INSERT INTO meta_ad_campaigns (company_id, ad_account_id, meta_campaign_id, origin, lifecycle, name, objective,
            special_ad_categories, buying_type, daily_budget, lifetime_budget, bid_strategy, meta_status, effective_status, meta_created_time, meta_updated_time,
            meta_start_time, meta_stop_time, last_synced_at, created_by_user, external_access, created_at)
          VALUES ($1,$2,$3,'imported',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,'ok',$18)
          ON CONFLICT (company_id, meta_campaign_id) WHERE meta_campaign_id IS NOT NULL DO UPDATE SET name = EXCLUDED.name, objective = EXCLUDED.objective,
            superseded_at = NULL, superseded_by = NULL,
            special_ad_categories = EXCLUDED.special_ad_categories, daily_budget = EXCLUDED.daily_budget, lifetime_budget = EXCLUDED.lifetime_budget,
            bid_strategy = EXCLUDED.bid_strategy, meta_status = EXCLUDED.meta_status, effective_status = EXCLUDED.effective_status,
            meta_updated_time = EXCLUDED.meta_updated_time, meta_created_time = COALESCE(EXCLUDED.meta_created_time, meta_ad_campaigns.meta_created_time),
            meta_start_time = EXCLUDED.meta_start_time, meta_stop_time = EXCLUDED.meta_stop_time, last_synced_at = EXCLUDED.last_synced_at,
            external_access = CASE WHEN meta_ad_campaigns.ad_account_id <> EXCLUDED.ad_account_id THEN 'changed' ELSE 'ok' END,
            ad_account_id = EXCLUDED.ad_account_id, lifecycle = EXCLUDED.lifecycle, updated_at = EXCLUDED.last_synced_at
          WHERE meta_ad_campaigns.company_id = EXCLUDED.company_id
          RETURNING id, (xmax = 0) AS inserted, lead_campaign_id`,
        [companyId, acct.id, mid, lifecycleFromMeta(m.status, m.effective_status), String(m.name ?? mid).slice(0, 400) || mid,
          m.objective ? String(m.objective) : null, Array.isArray(m.special_ad_categories) ? m.special_ad_categories.map(String) : [],
          m.buying_type ? String(m.buying_type) : null, intOrNull(m.daily_budget), intOrNull(m.lifetime_budget), m.bid_strategy ? String(m.bid_strategy) : null,
          m.status ? String(m.status) : null, m.effective_status ? String(m.effective_status) : null, metaTime(m.created_time), updated,
          metaTime(m.start_time), metaTime(m.stop_time), now, opts.userId ?? null]);
      if (r?.inserted) await auditCo(q, { companyId, userId: opts.userId ?? null }, 'campaign_imported', 'meta_ad_campaign', r.id, undefined, { metaCampaignId: mid });
      if (other && r) {
        await q.query(`UPDATE meta_ad_campaigns SET superseded_by = $2 WHERE id = $1`, [other.id, r.id]);
        await audit(q, null, 'meta_agency.campaign_superseded', 'meta_ad_campaign', other.id, { company: other.company_id },
          { company: other.company_id, metaCampaignId: mid, nowHeldBy: companyId, record: r.id });
        stats.tookOver++;
      }
      return r;
    });
    if (row?.held) {
      stats.managedElsewhere++;
      await recordConflict(db, { kind: 'campaign_held', externalId: mid, claimant: companyId, holder: row.held, details: { account: acct.external_id } }, now);
      continue;
    }
    if (!row) { stats.managedElsewhere++; continue; }
    if (row.inserted) stats.imported++; else if (fresh) stats.updated++; else stats.unchanged++;
    let limited = false;
    if (fresh && row.lead_campaign_id) {
      try { const s = await importChildren(db, companyId, row.id, mid, token, now); stats.adSets += s.adSets; stats.ads += s.ads; if (!s.complete) complete = false; }
      catch (e) { complete = false; limited = isRateLimited(e); }
    }
    // observed after its ad sets were read: a campaign whose ad sets are all paused is not running (deliveryStatus)
    await observeRun(db, companyId, row.id, deliveryStatus(m.effective_status ? String(m.effective_status) : null, await adSetStatuses(db, row.id)),
      metaTime(m.start_time), metaTime(m.stop_time), now);
    if (limited) return { ...stats, complete };
  }
  return { ...stats, complete };
}

/** new Meta campaigns on the company's selected ad accounts become available for association (nothing is associated) */
export async function discoverCampaigns(db: Db, companyId: string, token: string, now: Date, budget: Budget) {
  const accts = (await db.query(`SELECT id FROM meta_assets WHERE company_id = $1 AND kind = 'ad_account' AND selected AND access IN ('OWNED', 'AGENCY_ACCESS')
      ORDER BY external_id`, [companyId])).rows;
  let complete = true; let found = 0; const errors: string[] = [];
  for (const a of accts) {
    if (!budget.left()) { complete = false; break; }
    try { const r = await importAccount(db, companyId, a.id, token, now, { budget }); found += r.imported; if (!r.complete) complete = false; }
    catch (e) { complete = false; errors.push(e instanceof AppError ? e.message : safeMetaError(e)); if (isRateLimited(e)) break; }
  }
  return { complete, found, errors };
}

/**
 * Every campaign the company holds: its state, budgets, start / stop and running periods from Meta. The ad sets and ads
 * of an ASSOCIATED campaign are re-read on every pass (a new ad in Ads Manager does not change the campaign's
 * updated_time, and its leads are read through its ads); `refreshed` lists the campaigns whose ads are current, so the
 * lead step never advances a checkpoint for a campaign whose ads could not be read.
 */
export async function syncCompanyCampaigns(db: Db, companyId: string, token: string, now: Date, budget: Budget) {
  await db.query(`UPDATE meta_ad_campaigns c SET external_access = 'lost', updated_at = $2 WHERE c.company_id = $1 AND c.meta_campaign_id IS NOT NULL
      AND c.external_access <> 'lost' AND NOT (${HELD})`, [companyId, now]);
  const rows = (await db.query(`SELECT c.id, c.meta_campaign_id, c.meta_updated_time, c.lead_campaign_id, a.external_id AS account FROM meta_ad_campaigns c
      JOIN meta_assets a ON a.id = c.ad_account_id WHERE c.company_id = $1 AND c.meta_campaign_id IS NOT NULL AND ${HELD}
      ORDER BY (c.lead_campaign_id IS NULL), c.last_synced_at NULLS FIRST LIMIT 200`, [companyId])).rows;
  let complete = true; let changed = 0; let lost = 0; const errors: string[] = []; const refreshed = new Set<string>();
  for (const c of rows) {
    if (!budget.left()) { complete = false; break; }
    try {
      const m = await graph(`${c.meta_campaign_id}?fields=${CAMPAIGN_FIELDS}`, token);
      const moved = accountNumber(m?.account_id) && accountNumber(m?.account_id) !== c.account;
      const updated = metaTime(m.updated_time);
      const fresh = !c.meta_updated_time || !updated || updated.getTime() !== new Date(c.meta_updated_time).getTime();
      await db.query(`UPDATE meta_ad_campaigns SET name = $3, meta_status = $4, effective_status = $5, daily_budget = $6, lifetime_budget = $7, meta_updated_time = $8,
          last_synced_at = $9, external_access = $10, lifecycle = $11, meta_start_time = $12, meta_stop_time = $13, updated_at = $9 WHERE id = $1 AND company_id = $2`,
        [c.id, companyId, String(m.name ?? '').slice(0, 400) || c.meta_campaign_id, m.status ?? null, m.effective_status ?? null, intOrNull(m.daily_budget),
          intOrNull(m.lifetime_budget), updated, now, moved ? 'changed' : 'ok', lifecycleFromMeta(m.status, m.effective_status), metaTime(m.start_time), metaTime(m.stop_time)]);
      if (fresh) changed++;
      let childError: unknown = null; let outOfTime = false;
      if (fresh || c.lead_campaign_id) {
        if (!budget.left()) outOfTime = true;
        else {
          try { const s = await importChildren(db, companyId, c.id, c.meta_campaign_id, token, now); if (s.complete) refreshed.add(c.id); else complete = false; }
          catch (e) { childError = e; }
        }
      }
      // observed after its ad sets were read: a campaign whose ad sets are all paused is not running (deliveryStatus)
      await observeRun(db, companyId, c.id, deliveryStatus(m.effective_status ? String(m.effective_status) : null, await adSetStatuses(db, c.id)),
        metaTime(m.start_time), metaTime(m.stop_time), now);
      if (childError) throw childError;
      if (outOfTime) { complete = false; break; }
    } catch (e) {
      if (isRateLimited(e)) { complete = false; errors.push(safeMetaError(e)); break; }
      if (isPermissionError(e) || Number((e as any)?.metaCode) === 100) {
        lost++;
        await db.query(`UPDATE meta_ad_campaigns SET external_access = 'lost', last_synced_at = $3, updated_at = $3 WHERE id = $1 AND company_id = $2`, [c.id, companyId, now]);
      } else { complete = false; errors.push(safeMetaError(e)); }
    }
  }
  return { complete, checked: rows.length, changed, lost, errors, refreshed };
}

/**
 * The leads of each ASSOCIATED Meta campaign, read with the company's token through the campaign's ads, into the CRM
 * (takeMetaLead: one Meta lead once, attribution once, the VALUNIVO campaign's project / channel / distribution).
 * Each campaign has its own checkpoint (meta_ad_campaigns.leads_synced_at), moved only when every page of every ad was
 * read and every lead was processed (a lead refused by policy — no phone — counts as processed and is reported); anything
 * else (a Meta error, the time budget, a lead that could not be stored, ads not refreshed this pass) leaves the checkpoint,
 * so the next pass reads the same window again. Nothing the office's own pull does moves this checkpoint.
 */
export async function syncCompanyLeads(db: Db, companyId: string, token: string, now: Date, budget: Budget, refreshed: ReadonlySet<string>) {
  const rows = (await db.query(`SELECT c.id, c.meta_campaign_id, c.leads_synced_at FROM meta_ad_campaigns c JOIN lead_campaigns lc ON lc.id = c.lead_campaign_id
      WHERE c.company_id = $1 AND lc.marketing_company_id = $1 AND lc.active AND c.meta_campaign_id = ANY(lc.meta_campaign_ids) AND ${HELD}`, [companyId])).rows;
  let added = 0; let complete = true; const errors: string[] = []; const rejected: string[] = []; let advanced = 0;
  for (const r of rows) {
    let ok2 = refreshed.has(r.id);
    if (!ok2) complete = false;
    const since = r.leads_synced_at ? new Date(r.leads_synced_at).getTime() - 3_600_000 : now.getTime() - 90 * 86_400_000;
    const filtering = encodeURIComponent(JSON.stringify([{ field: 'time_created', operator: 'GREATER_THAN', value: Math.floor(since / 1000) }]));
    try {
      const ads = (await db.query(`SELECT a.meta_ad_id FROM meta_ads a JOIN meta_ad_sets s ON s.id = a.ad_set_id WHERE s.campaign_id = $1 AND a.company_id = $2
          AND a.meta_ad_id IS NOT NULL ORDER BY a.meta_ad_id`, [r.id, companyId])).rows;
      for (const ad of ads) {
        if (!budget.left()) { ok2 = false; break; }
        // page by page under the time budget (review 2026-12-12): a fixed 10-page cap left the checkpoint in place for an ad
        // with more than 1000 leads in its window, so every pass re-read the same first pages and never reached the rest
        const done = await eachPage(`${ad.meta_ad_id}/leads?fields=${LEAD_FIELDS}&limit=100&filtering=${filtering}`, token, LEAD_PAGE_CAP, budget, async (page) => {
          const mine = page.filter((g) => String(g?.campaign_id ?? '') === r.meta_campaign_id);
          // a pass that resumes a window re-reads the leads already in: one query per page, not one per lead (Neon 2026-12-14).
          // Only a shortcut — takeMetaLead checks again under its per-lead lock
          const idOf = (g: any) => String(g?.id ?? '').replace(/\D/g, '');
          const ids = mine.map(idOf).filter(Boolean);
          const have = new Set<string>(ids.length ? (await db.query(`SELECT meta_lead_id FROM leads WHERE meta_lead_id = ANY($1::text[])`, [ids])).rows.map((x) => String(x.meta_lead_id)) : []);
          for (const g of mine) {
            if (have.has(idOf(g))) continue;
            // the budget before EVERY lead, as the office's pass (eachWithin): a page of slow leads must not run the function past
            // its limit (Neon 2026-12-14: one page of 100 ran > 300 s from a distant runner). Stopped → the checkpoint stays
            if (!budget.left()) { ok2 = false; return; }
            try {
              const out = await takeMetaLead(db, g, now, { source: 'meta_sync', pageId: null });
              if (out === 'added') added++;
              else if (out === 'unlinked') { ok2 = false; errors.push('a lead arrived while its campaign was being re-associated'); }
            } catch (e) { if (e instanceof MetaLeadRejected) rejected.push(e.message); else { ok2 = false; errors.push(String((e as any)?.message ?? e).slice(0, 200)); } }
          }
        });
        if (!done) ok2 = false;
      }
    } catch (e) { ok2 = false; errors.push(safeMetaError(e)); if (isRateLimited(e)) { complete = false; break; } }
    if (ok2) { await db.query(`UPDATE meta_ad_campaigns SET leads_synced_at = $3 WHERE id = $1 AND company_id = $2`, [r.id, companyId, now]); advanced++; }
    else complete = false;
  }
  return { added, complete, errors, rejected, campaigns: rows.length, checkpointsAdvanced: advanced };
}

/**
 * Meta-reported spend (and delivery figures) per COMPLETE day, campaign level, for every associated campaign. Each campaign
 * has its own fully-read range (insights_from … insights_through), extended only by a fetch that read every page and every
 * row: the reported spend therefore always says which period it covers and whether that is the campaign's whole life.
 */
export async function syncCompanyInsights(db: Db, companyId: string, token: string, now: Date, budget: Budget) {
  const conn = await one(db, `SELECT scopes FROM meta_connections WHERE company_id = $1`, [companyId]);
  if (!insightsGranted(conn?.scopes)) return { ran: false, reason: 'insights_permission_missing', stored: 0, complete: true, errors: [] as string[] };
  const day = (d: Date) => d.toISOString().slice(0, 10);
  const until = day(new Date(now.getTime() - 86_400_000));
  const floor = day(new Date(now.getTime() - 365 * 86_400_000));
  const rows = (await db.query(`SELECT c.id, c.meta_campaign_id, c.meta_start_time, c.meta_created_time, c.insights_from, c.insights_through FROM meta_ad_campaigns c
      WHERE c.company_id = $1 AND c.meta_campaign_id IS NOT NULL AND c.lead_campaign_id IS NOT NULL AND ${HELD}`, [companyId])).rows;
  let stored = 0; let complete = true; const errors: string[] = [];
  for (const c of rows) {
    if (!budget.left()) return { ran: true, stored, complete: false, errors };
    const startDay = dayOf(c.meta_start_time ?? c.meta_created_time) ?? floor;
    const through = dayOf(c.insights_through);
    let since = through ? day(new Date(Date.parse(`${through}T00:00:00Z`) - 2 * 86_400_000)) : startDay;
    if (since < startDay) since = startDay;
    if (since < floor) since = floor;
    if (since > until) continue;
    const range = encodeURIComponent(JSON.stringify({ since, until }));
    try {
      const r = await allOf(`${c.meta_campaign_id}/insights?level=campaign&fields=${INSIGHTS_FIELDS.join(',')}&time_increment=1&time_range=${range}&limit=200`, token, 20);
      let clean = r.complete;
      for (const row of r.data) {
        const problem = insightRowProblem(row, c.meta_campaign_id);
        const d = problem ? null : parseInsightRow(row);
        if (!d) { clean = false; errors.push(`malformed insights row: ${problem ?? 'unreadable'}`); continue; }
        const w = await db.query(`INSERT INTO meta_agency_insights_daily (company_id, level, meta_object_id, meta_campaign_id, day, currency, impressions, reach, clicks,
              spend, cpm, cpc, ctr, leads, cost_per_lead, fetched_at)
            VALUES ($1,'campaign',$2,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
            ON CONFLICT (company_id, level, meta_object_id, day) DO UPDATE SET currency = EXCLUDED.currency, impressions = EXCLUDED.impressions,
              reach = EXCLUDED.reach, clicks = EXCLUDED.clicks, spend = EXCLUDED.spend, cpm = EXCLUDED.cpm, cpc = EXCLUDED.cpc, ctr = EXCLUDED.ctr,
              leads = EXCLUDED.leads, cost_per_lead = EXCLUDED.cost_per_lead, fetched_at = EXCLUDED.fetched_at
            WHERE $15::boolean`,
          [companyId, c.meta_campaign_id, d.day, d.currency, d.impressions, d.reach, d.clicks, d.spend, d.cpm, d.cpc, d.ctr, d.leads, d.costPerLead, now, dayComplete(d)]);
        stored += w.rowCount ?? 0;
        if (!dayComplete(d)) clean = false;
      }
      if (clean) {
        await db.query(`UPDATE meta_ad_campaigns SET insights_through = $3, insights_from = LEAST(COALESCE(insights_from, $4::date), $4::date) WHERE id = $1 AND company_id = $2`,
          [c.id, companyId, until, since]);
      } else complete = false;
    } catch (e) {
      complete = false; errors.push(safeMetaError(e));
      if (isRateLimited(e)) return { ran: true, stored, complete, errors };
    }
  }
  return { ran: true, stored, complete, errors };
}

/**
 * One scheduled pass for every connected company (the scheduler's knock): each connection is claimed for CLAIM_MINUTES
 * (one run at a time per company, across instances), then new campaigns → campaigns → leads → spend within the shared
 * time budget. A company's failure never stops the next company's pass, and nothing of one company is read with another's token.
 */
export async function runAgencySync(db: Db, now: Date, deadlineMs = SCHEDULED_BUDGET_MS) {
  if (!(await agencyInstalled(db))) return { ran: false, reason: 'not_installed', companies: [] };
  const budget = new Budget(deadlineMs);
  const out: any[] = [];
  const due = (await db.query(`SELECT company_id FROM meta_connections WHERE status = 'active'
      AND (sync_claimed_at IS NULL OR sync_claimed_at < $1::timestamptz - make_interval(mins => $2)) ORDER BY last_sync_at NULLS FIRST LIMIT 20`, [now, CLAIM_MINUTES])).rows;
  for (const d of due) {
    if (!budget.left()) break;
    const claimed = await one(db, `UPDATE meta_connections SET sync_claimed_at = $2 WHERE company_id = $1 AND status = 'active'
        AND (sync_claimed_at IS NULL OR sync_claimed_at < $2::timestamptz - make_interval(mins => $3)) RETURNING id`, [d.company_id, now, CLAIM_MINUTES]);
    if (!claimed) continue;
    const r = await syncCompany(db, d.company_id, now, budget, null, true);
    out.push({ company: d.company_id, ...r });
  }
  const errors = out.flatMap((r) => (r.errors ?? (r.error ? [r.error] : [])).map((e: string) => `${String(r.company).slice(0, 8)}: ${e}`)).slice(0, 10);
  return { ran: true, complete: out.every((r) => r.complete !== false) && due.length <= out.length, companies: out, errors };
}

export async function syncCompany(db: Db, companyId: string, now: Date, budget: Budget, userId: string | null, scheduled = false) {
  const token = await companyToken(db, companyId, now);
  if (!token) return { ok: false, reason: 'not_connected' };
  const job = await startJob(db, companyId, 'sync', userId, scheduled);
  try {
    const found = await discoverCampaigns(db, companyId, token, now, budget);
    const camps = await syncCompanyCampaigns(db, companyId, token, now, budget);
    const leads = await syncCompanyLeads(db, companyId, token, now, budget, camps.refreshed);
    const ins = await syncCompanyInsights(db, companyId, token, now, budget);
    const complete = found.complete && camps.complete && leads.complete && ins.complete;
    const errors = [...found.errors, ...camps.errors, ...leads.errors, ...ins.errors];
    await db.query(`UPDATE meta_connections SET last_sync_ok = $2, last_sync_at = CASE WHEN $2::boolean THEN $3::timestamptz ELSE last_sync_at END, last_error = $4, updated_at = $3 WHERE company_id = $1`,
      [companyId, complete && !errors.length, now, errors.length ? errors.at(-1)!.slice(0, 300) : null]);
    const stats = { newCampaigns: found.found, campaigns: { checked: camps.checked, changed: camps.changed, lost: camps.lost }, leadsAdded: leads.added,
      leadsRejected: leads.rejected.length, leadCheckpointsAdvanced: leads.checkpointsAdvanced, insightsStored: ins.stored, insights: ins.ran ? 'ran' : (ins as any).reason };
    await endJob(db, job, complete && !errors.length ? 'succeeded' : 'partial', stats, errors[0] ?? null, now);
    return { ok: true, complete, ...stats, errors: [...new Set(errors)].slice(0, 5) };
  } catch (e) {
    const m = safeMetaError(e);
    if (isPermissionError(e)) await db.query(`UPDATE meta_connections SET status = 'error', last_error = $2, updated_at = $3 WHERE company_id = $1`, [companyId, m, now]);
    await endJob(db, job, 'failed', {}, m, now);
    return { ok: false, reason: 'failed', error: m };
  }
}


// ------------------------------------------------------------------ what VALUNIVO knows about a Meta campaign (124)
/**
 * The read-only summary of Meta campaign records (meta_ad_campaigns rows chosen by `where`, alias c): the ad account and
 * pages, Meta's status and whether it runs now, the associated VALUNIVO campaign with its project and channel, budgets
 * (campaign level, or the ad sets' when the campaign has none — daily and lifetime never merged, the minor unit kept),
 * spend (Meta Insights, campaign level, with the range actually read and whether it covers the whole life), Meta's start
 * time (never the creation time), the stop, the operating periods and their total, and the CRM leads.
 */
export async function campaignSummaries(q: Q, where: string, params: unknown[], now: Date) {
  const rows = (await q.query(`SELECT c.*, (${HELD}) AS held, a.external_id AS account_ext, a.name AS account_name, a.currency AS account_currency,
        lc.name AS lc_name, lc.active AS lc_active, lc.project_id AS lc_project, pr.name AS project_name, lc.channel_id AS lc_channel, ch.name AS channel_name,
        mc.name AS company_name
      FROM meta_ad_campaigns c LEFT JOIN meta_assets a ON a.id = c.ad_account_id AND a.company_id = c.company_id
      LEFT JOIN lead_campaigns lc ON lc.id = c.lead_campaign_id LEFT JOIN commission_projects pr ON pr.id = lc.project_id
      LEFT JOIN lead_channels ch ON ch.id = lc.channel_id JOIN marketing_companies mc ON mc.id = c.company_id
      WHERE c.meta_campaign_id IS NOT NULL AND ${where} ORDER BY (c.lead_campaign_id IS NULL), c.updated_at DESC LIMIT 300`, params)).rows;
  if (!rows.length) return [];
  const ids = rows.map((c) => c.id); const mids = [...new Set(rows.map((c) => c.meta_campaign_id))];
  const sets = (await q.query(`SELECT campaign_id, meta_adset_id, name, daily_budget, lifetime_budget, effective_status FROM meta_ad_sets
      WHERE campaign_id = ANY($1::uuid[]) ORDER BY created_at`, [ids])).rows;
  const spend = (await q.query(`SELECT company_id, meta_campaign_id, currency, sum(spend) AS spend, count(spend)::int AS days FROM meta_agency_insights_daily
      WHERE level = 'campaign' AND meta_campaign_id = ANY($1::text[]) GROUP BY 1, 2, 3`, [mids])).rows;
  const runs = (await q.query(`SELECT * FROM meta_campaign_runs WHERE campaign_id = ANY($1::uuid[]) ORDER BY started_at`, [ids])).rows;
  const leads = (await q.query(`SELECT meta_campaign_id, attributed_company_id, count(*)::int AS n, max(created_at) AS last FROM leads
      WHERE meta_campaign_id = ANY($1::text[]) GROUP BY 1, 2`, [mids])).rows;
  const yesterday = new Date(now.getTime() - 86_400_000).toISOString().slice(0, 10);
  return rows.map((c) => {
    const cur = c.account_currency ?? null;
    const myRuns: Run[] = runs.filter((x) => x.campaign_id === c.id).map((x) => ({ startedAt: new Date(x.started_at), startBasis: x.start_basis,
      lastSeenRunningAt: new Date(x.last_seen_running_at), stoppedAt: x.stopped_at ? new Date(x.stopped_at) : null, stopBasis: x.stop_basis ?? null, stopStatus: x.stop_status ?? null }));
    const delivery = deliveryStatus(c.effective_status, sets.filter((x) => x.campaign_id === c.id).map((x) => x.effective_status));
    const state = runState(delivery, c.meta_start_time ? new Date(c.meta_start_time) : null, c.meta_stop_time ? new Date(c.meta_stop_time) : null, now);
    const last = myRuns.at(-1);
    const stopped = state === 'stopped' && last?.stoppedAt ? last : null;
    const startDay = dayOf(c.meta_start_time ?? c.meta_created_time);
    const through = stopped ? [dayOf(stopped.stoppedAt) ?? yesterday, yesterday].sort()[0] : yesterday;
    const sp = spend.filter((x) => x.company_id === c.company_id && x.meta_campaign_id === c.meta_campaign_id);
    const sets2 = sets.filter((x) => x.campaign_id === c.id);
    const lead = leads.find((x) => x.meta_campaign_id === c.meta_campaign_id && x.attributed_company_id === c.company_id);
    const otherLeads = leads.filter((x) => x.meta_campaign_id === c.meta_campaign_id && x.attributed_company_id !== c.company_id).reduce((s, x) => s + x.n, 0);
    return {
      id: c.id, name: c.name, metaCampaignId: c.meta_campaign_id, objective: c.objective,
      company: { id: c.company_id, name: c.company_name },
      current: !!c.held, externalAccess: c.external_access, superseded: !!c.superseded_at, lastSyncedAt: iso(c.last_synced_at),
      adAccount: c.account_ext ? { id: c.ad_account_id, externalId: c.account_ext, name: c.account_name, currency: cur } : null,
      pages: c.page_ids ?? [],
      status: { metaStatus: c.meta_status, effectiveStatus: c.effective_status, delivery, running: state === 'running' ? true : state === 'stopped' ? false : null },
      linkedCampaign: c.lead_campaign_id ? { id: c.lead_campaign_id, name: c.lc_name, active: c.lc_active, project: c.lc_project ? { id: c.lc_project, name: c.project_name } : null,
        channel: c.lc_channel ? { id: c.lc_channel, name: c.channel_name } : null } : null,
      budget: {
        currency: cur,
        level: c.daily_budget || c.lifetime_budget ? 'campaign' : sets2.some((s) => s.daily_budget || s.lifetime_budget) ? 'ad_set' : null,
        daily: c.daily_budget ? { minor: Number(c.daily_budget), amount: budgetAmount(Number(c.daily_budget), cur) } : null,
        lifetime: c.lifetime_budget ? { minor: Number(c.lifetime_budget), amount: budgetAmount(Number(c.lifetime_budget), cur) } : null,
        adSets: sets2.filter((s) => s.daily_budget || s.lifetime_budget).map((s) => ({ metaAdsetId: s.meta_adset_id, name: s.name, effectiveStatus: s.effective_status,
          daily: s.daily_budget ? { minor: Number(s.daily_budget), amount: budgetAmount(Number(s.daily_budget), cur) } : null,
          lifetime: s.lifetime_budget ? { minor: Number(s.lifetime_budget), amount: budgetAmount(Number(s.lifetime_budget), cur) } : null })),
      },
      // spend as Meta Insights reported it (campaign level, per day in the ad account's time zone), over the days actually read
      spend: {
        byCurrency: sp.map((x) => ({ currency: x.currency, amount: x.spend == null ? null : Number(x.spend), daysReported: x.days })),
        from: dayOf(c.insights_from), through: dayOf(c.insights_through),
        complete: !!(c.insights_from && c.insights_through && startDay && dayOf(c.insights_from)! <= startDay && dayOf(c.insights_through)! >= through),
      },
      start: c.meta_start_time ? { at: iso(c.meta_start_time), basis: 'meta_start_time' } : myRuns[0] ? { at: iso(myRuns[0].startedAt), basis: myRuns[0].startBasis } : null,
      createdOnMeta: iso(c.meta_created_time),
      scheduledStop: iso(c.meta_stop_time),
      stop: stopped ? { at: iso(stopped.stoppedAt), basis: stopped.stopBasis, status: stopped.stopStatus ?? null } : null,
      runs: myRuns.map((x) => ({ startedAt: iso(x.startedAt), startBasis: x.startBasis, stoppedAt: iso(x.stoppedAt), stopBasis: x.stopBasis, stopStatus: x.stopStatus ?? null })),
      // a period that began before VALUNIVO first read the campaign (created_at) may hide pauses it never saw: approximate
      operating: operatingDuration(myRuns, now, c.created_at ? new Date(c.created_at) : null),
      leads: { count: lead?.n ?? 0, lastAt: iso(lead?.last), attributedElsewhere: otherLeads, checkpoint: iso(c.leads_synced_at) },
    };
  });
}

// ------------------------------------------------------------------ the routes
export const metaAgencyModule: Module = (r, { db, clock }) => {
  type Who = Partner;
  const who = async (req: Req): Promise<Who> => {
    const p = await authenticatePartner(db, req);
    if (!(await agencyInstalled(db))) throw new AppError('conflict', 'ربط Meta للشركات محتاج تحديث قاعدة البيانات (124)', { reason: 'meta_agency_not_installed' });
    return p;
  };
  const need = (p: Who, action: AgencyAction) => {
    if (!agencyCan(p.role, action)) throw forbidden('دورك في الشركة مش بيسمح بده');
  };
  const tokenOr409 = async (p: Who) => {
    const t = await companyToken(db, p.companyId, clock());
    if (!t) throw new AppError('conflict', 'اربط (أو أعد ربط) حساب Meta بتاع الشركة الأول', { reason: 'meta_not_connected' });
    return t;
  };
  const metaFail = (e: unknown) => {
    if (e instanceof AppError) return e;
    return new AppError(isRateLimited(e) ? 'rate_limited' : 'conflict', `Meta: ${safeMetaError(e)}`, { reason: 'meta_error', meta: metaErrorInfo(e, safeMetaError, clock()) });
  };
  /** one of the company's ad accounts that it has SELECTED (and Meta still lets it use) */
  const selectedAccount = async (p: Who, id: unknown, field = 'adAccountId') => {
    if (typeof id !== 'string' || !isUuid(id)) throw invalid('اختار حساب إعلانات', { field });
    const a = await one(db, `SELECT * FROM meta_assets WHERE id = $1 AND company_id = $2 AND kind = 'ad_account'`, [id, p.companyId]);
    if (!a) throw invalid('حساب الإعلانات مش من حسابات الشركة', { field });
    if (!a.selected || !usableForAds(a)) throw invalid('اختار حساب الإعلانات ده لشركتك الأول (أو هو مبقاش متاح على Meta)', { field, reason: 'ad_account_not_selected' });
    return a;
  };
  const leadCampaign = async (p: Who, id: unknown) => {
    if (id == null || id === '') return null;
    if (typeof id !== 'string' || !isUuid(id) || !(await one(db, `SELECT 1 FROM lead_campaigns WHERE id = $1 AND marketing_company_id = $2`, [id, p.companyId]))) {
      throw invalid('اختار حملة من حملات الشركة', { field: 'leadCampaignId' });
    }
    return id;
  };
  const assetShape = (a: any, ctx: { verified: Set<string>; brand: Set<string> }) => ({
    id: a.id, kind: a.kind, externalId: a.external_id, name: a.name, access: a.access, businessId: a.business_id, ownerBusinessId: a.owner_business_id ?? null,
    parentId: a.parent_external_id, tasks: a.tasks ?? [], currency: a.currency, timezone: a.timezone_name, accountStatus: a.account_status,
    usable: usableForAds(a) && (a.kind !== 'ad_account' || accountUsable(a.account_status)), leadgenSubscribed: a.leadgen_subscribed,
    lastVerifiedAt: iso(a.last_verified_at), lastError: a.last_error,
    // 124: how the asset relates to the company (a Value brand page / in a portfolio the office verified as the company's /
    // access only) — computed now, never stored; and whether the company selected it
    relation: relationOfRow(a, ctx), selected: !!a.selected, selectedAt: iso(a.selected_at), releasedAt: iso(a.released_at), releaseReason: a.release_reason ?? null,
  });
  // ---------------------------------------------------------------- connection
  r.get('/partner/meta-ads/connection', async (req) => {
    const p = await who(req); need(p, 'connection.view');
    const c = await one(db, `SELECT * FROM meta_connections WHERE company_id = $1`, [p.companyId]);
    const now = clock();
    const counts = (await db.query(`SELECT kind, access, count(*)::int AS n FROM meta_assets WHERE company_id = $1 GROUP BY 1, 2`, [p.companyId])).rows;
    const sel = await one(db, `SELECT count(*) FILTER (WHERE kind = 'page')::int AS pages, count(*) FILTER (WHERE kind = 'ad_account')::int AS accounts
        FROM meta_assets WHERE company_id = $1 AND selected`, [p.companyId]);
    const scopes: string[] = c?.scopes ?? [];
    const expiresAt = c?.token_expires_at ? new Date(c.token_expires_at) : null;
    const can = Object.fromEntries((['connection.manage', 'assets.assign', 'campaign.import', 'campaign.link', 'insights.view'] as AgencyAction[])
      .map((k) => [k, agencyCan(p.role, k)]));
    return ok({
      configured: oauthConfig().ok, connected: c?.status === 'active', status: c?.status ?? 'not_connected', connectedAt: iso(c?.connected_at),
      expiresAt: iso(expiresAt), expiringSoon: !!expiresAt && expiresAt.getTime() - now.getTime() < 7 * 86_400_000,
      scopes, missingRequired: c ? META_SCOPES_REQUIRED.filter((s) => !scopes.includes(s)) : [], missingOptional: c ? META_SCOPES.filter((s) => !scopes.includes(s) && !(META_SCOPES_REQUIRED as readonly string[]).includes(s)) : [],
      insights: insightsGranted(scopes), lastDiscoveryAt: iso(c?.last_discovery_at), lastSyncAt: iso(c?.last_sync_at), lastSyncOk: c?.last_sync_ok ?? null,
      lastCheckedAt: iso(c?.last_checked_at), lastError: c?.last_error ? safeMetaError(c.last_error) : null,
      assets: counts.map((x) => ({ kind: x.kind, access: x.access, count: x.n })), selected: { pages: sel?.pages ?? 0, adAccounts: sel?.accounts ?? 0 }, role: p.role, can,
    });
  });

  r.post('/partner/meta-ads/connection/start', async (req) => {
    const p = await who(req); need(p, 'connection.manage');
    const c = oauthConfig();
    if (!c.ok) return ok({ configured: false, missing: c.missing });
    const now = clock();
    const recent = await one(db, `SELECT count(*)::int n FROM meta_oauth_states WHERE company_id = $1 AND created_at > $2::timestamptz - interval '10 minutes'`, [p.companyId, now]);
    if (recent.n >= 5) throw new AppError('rate_limited', 'استنى شوية وجرب تاني');
    const actor = companyActor(p.companyId, p.userId);
    const st = newState(actor, now);
    await db.query(`INSERT INTO meta_oauth_states (nonce_hash, company_id, user_id, created_at, expires_at) VALUES ($1,$2,$3,$4,$5)`,
      [companyNonceHash(actor, st.nonce), p.companyId, p.userId, now, new Date(now.getTime() + STATE_TTL_MS)]);
    await auditCo(db, p, 'oauth_started', 'meta_connection', null);
    return ok({ configured: true, url: dialogUrl(c.cfg, st.state), scopes: [...META_SCOPES] });
  });

  /** health: debug_token (validity, expiry, permissions) — the connection's state follows what Meta says now */
  r.post('/partner/meta-ads/connection/check', async (req) => {
    const p = await who(req); need(p, 'connection.view');
    const c = oauthConfig();
    const conn = await one(db, `SELECT * FROM meta_connections WHERE company_id = $1`, [p.companyId]);
    const token = conn ? unseal(conn.access_token) : null;
    if (!c.ok || !token) return ok({ checked: false, status: conn?.status ?? 'not_connected' });
    const now = clock();
    try {
      const d = (await graph(`debug_token?input_token=${encodeURIComponent(token)}`, `${c.cfg.appId}|${c.cfg.appSecret}`)).data ?? {};
      const valid = d.is_valid === true && String(d.app_id ?? '') === c.cfg.appId;
      const scopes = Array.isArray(d.scopes) ? [...new Set(d.scopes.map(String).filter((s: string) => /^[a-z_]{2,60}$/.test(s)))].sort() as string[] : conn.scopes;
      const exp = Number(d.expires_at ?? 0);
      const expired = exp > 0 && exp * 1000 <= now.getTime();
      const status = !valid ? (expired ? 'expired' : 'revoked') : 'active';
      await db.query(`UPDATE meta_connections SET status = $2, access_token = CASE WHEN $2 = 'active' THEN access_token ELSE NULL END, scopes = $3,
          missing_scopes = $4, token_expires_at = $5, last_checked_at = $6, last_error = $7, updated_at = $6 WHERE company_id = $1`,
        [p.companyId, status, scopes, META_SCOPES.filter((s) => !scopes.includes(s)), exp > 0 ? new Date(exp * 1000) : null, now,
          valid ? null : 'Meta: the token is no longer valid — reconnect']);
      if (!valid) await auditCo(db, p, 'token_invalid', 'meta_connection', conn.id, undefined, { status });
      return ok({ checked: true, status, scopes, expiresAt: exp > 0 ? new Date(exp * 1000).toISOString() : null });
    } catch (e) { throw metaFail(e); }
  });

  r.post('/partner/meta-ads/connection/disconnect', async (req) => {
    const p = await who(req); need(p, 'connection.manage');
    const conn = await one(db, `SELECT * FROM meta_connections WHERE company_id = $1`, [p.companyId]);
    if (!conn) throw notFound('مفيش ربط');
    const token = unseal(conn.access_token);
    let revokedAtMeta = false;
    // the app's permissions are revoked on Meta too (best effort: the token is forgotten here whatever Meta says)
    if (token) { try { await graph('me/permissions', token, { method: 'DELETE' }); revokedAtMeta = true; } catch { /* already invalid */ } }
    const now = clock();
    await db.tx(async (q) => {
      await pinTo(q, 'crm');   // Meta agency data is crm's: the lock / FOR UPDATE is taken there
      await q.query(`UPDATE meta_connections SET status = 'disconnected', access_token = NULL, meta_user_hash = NULL, disconnected_at = $2, updated_at = $2 WHERE id = $1`, [conn.id, now]);
      // a deliberate withdrawal: the company's claims end (released) — its campaigns, leads and audit stay
      const released = await releaseConnectionAssets(q, conn.id, 'disconnected', now);
      await auditCo(q, p, 'disconnected', 'meta_connection', conn.id, undefined, { revokedAtMeta, released });
    });
    return ok({ ok: true, revokedAtMeta });
  });


  // ---------------------------------------------------------------- discovery and selection (124)
  r.post('/partner/meta-ads/discover', async (req) => {
    const p = await who(req); need(p, 'connection.manage');
    const token = await tokenOr409(p);
    const job = await startJob(db, p.companyId, 'discover', p.userId);
    try {
      const out = await discoverAssets(db, p.companyId, token, clock());
      await endJob(db, job, out.complete ? 'succeeded' : 'partial', out, out.errors[0] ?? null, clock());
      await auditCo(db, p, 'discovered', 'meta_connection', null, undefined, { adAccounts: out.adAccounts, pages: out.pages, revoked: out.revoked });
      return ok(out);
    } catch (e) { await endJob(db, job, 'failed', {}, safeMetaError(e), clock()); throw metaFail(e); }
  });

  /**
   * What the company's Meta reaches, and what it chose: its business portfolios (with the office's verification of each as
   * the company's own), the Value brand pages it can select, the other pages it reaches (shown, never selectable), and its
   * ad accounts with how they relate to it and whether it selected each. An ad account another company selected is
   * marked as such without naming that company.
   */
  r.get('/partner/meta-ads/assets', async (req) => {
    const p = await who(req); need(p, 'assets.view');
    const ctx = await relationContext(db, p.companyId);
    const assets = (await db.query(`SELECT a.*, EXISTS (SELECT 1 FROM meta_assets o WHERE o.kind = 'ad_account' AND o.external_id = a.external_id AND o.selected
          AND o.company_id <> a.company_id) AS selected_elsewhere FROM meta_assets a WHERE a.company_id = $1 ORDER BY a.kind, a.access, a.name`, [p.companyId])).rows;
    const biz = (await db.query(`SELECT b.business_id, b.name, b.verification, b.access, b.last_seen_at, pf.status AS portfolio_status, pf.note AS portfolio_note
        FROM meta_businesses b LEFT JOIN meta_company_portfolios pf ON pf.company_id = b.company_id AND pf.business_id = b.business_id
        WHERE b.company_id = $1 ORDER BY b.name`, [p.companyId])).rows;
    const brand = (await db.query(`SELECT page_id, name, brand FROM meta_brand_pages WHERE active ORDER BY brand NULLS LAST, name`)).rows;
    return ok({
      businesses: biz.map((b) => ({ id: b.business_id, name: b.name, verification: b.verification, access: b.access, lastSeenAt: iso(b.last_seen_at),
        portfolio: b.portfolio_status ?? 'not_declared', portfolioNote: b.portfolio_note ?? null })),
      brandPages: brand.map((b) => {
        const mine = assets.find((a) => a.kind === 'page' && a.external_id === b.page_id);
        return { pageId: b.page_id, name: b.name, brand: b.brand, reachable: !!mine && usableForAds(mine), assetId: mine?.id ?? null, selected: !!mine?.selected };
      }),
      assets: assets.map((a) => ({ ...assetShape(a, ctx), selectedElsewhere: a.kind === 'ad_account' ? !!a.selected_elsewhere : undefined,
        selectable: a.kind === 'ad_account' ? usableForAds(a) && accountUsable(a.account_status) : a.kind === 'page' ? ctx.brand.has(a.external_id) && usableForAds(a) : false })),
    });
  });

  /** the company declares one of its business portfolios as its own; the office verifies (or rejects) it */
  r.post('/partner/meta-ads/portfolios', async (req) => {
    const p = await who(req); need(p, 'assets.assign');
    const id = String(obj(req.body).businessId ?? '');
    if (!META_ID.test(id) || !(await one(db, `SELECT 1 FROM meta_businesses WHERE company_id = $1 AND business_id = $2`, [p.companyId, id]))) {
      throw invalid('اختار بورتفوليو من اللي Meta بيوصّل له', { field: 'businessId' });
    }
    if (await one(db, `SELECT 1 FROM meta_brand_pages bp JOIN meta_assets a ON a.kind = 'page' AND a.external_id = bp.page_id AND a.owner_business_id = $1 LIMIT 1`, [id])) {
      throw invalid('البورتفوليو ده فيه صفحات Value — مش ممكن يتسجّل كملك الشركة', { field: 'businessId', reason: 'brand_portfolio' });
    }
    const row = await one(db, `INSERT INTO meta_company_portfolios (company_id, business_id, requested_by_user, requested_at) VALUES ($1,$2,$3,$4)
        ON CONFLICT (company_id, business_id) DO UPDATE SET status = 'pending', requested_by_user = EXCLUDED.requested_by_user, requested_at = EXCLUDED.requested_at,
          decided_by = NULL, decided_at = NULL, note = NULL WHERE meta_company_portfolios.status = 'rejected'
        RETURNING id, status`, [p.companyId, id, p.userId, clock()]);
    if (row) await auditCo(db, p, 'portfolio_declared', 'meta_company_portfolio', row.id, undefined, { businessId: id });
    const cur = await one(db, `SELECT status FROM meta_company_portfolios WHERE company_id = $1 AND business_id = $2`, [p.companyId, id]);
    return ok({ businessId: id, status: cur.status });
  });

  /**
   * The Value Group / Value Square pages the company works on (replaces its selection). Only active brand pages the
   * company's Meta reaches with a usable role; several agencies may select the same page. A newly selected page is
   * subscribed to «leadgen» with its page token so its leads arrive.
   */
  r.put('/partner/meta-ads/pages', async (req) => {
    const p = await who(req); need(p, 'assets.assign');
    const raw = obj(req.body).assetIds;
    if (!Array.isArray(raw) || raw.length > 50 || raw.some((x) => typeof x !== 'string' || !isUuid(x))) throw invalid('assetIds', { field: 'assetIds' });
    const ids = [...new Set(raw as string[])];
    const rows = ids.length ? (await db.query(`SELECT a.*, bp.page_id IS NOT NULL AS brand FROM meta_assets a LEFT JOIN meta_brand_pages bp ON bp.page_id = a.external_id AND bp.active
        WHERE a.id = ANY($1::uuid[]) AND a.company_id = $2 AND a.kind = 'page'`, [ids, p.companyId])).rows : [];
    if (rows.length !== ids.length) throw invalid('صفحة مش من صفحات الشركة', { field: 'assetIds' });
    const notBrand = rows.filter((a) => !a.brand);
    if (notBrand.length) throw invalid(`مش من صفحات Value المعتمدة: ${notBrand.map((a) => a.name || a.external_id).join('، ')}`, { field: 'assetIds', reason: 'not_brand_page' });
    const bad = rows.filter((a) => !usableForAds(a));
    if (bad.length) throw invalid(`مش متاحة لشركتك دلوقتي: ${bad.map((a) => a.name || a.external_id).join('، ')}`, { field: 'assetIds' });
    const now = clock();
    const before = (await db.query(`SELECT id FROM meta_assets WHERE company_id = $1 AND kind = 'page' AND selected`, [p.companyId])).rows.map((x) => x.id);
    await db.tx(async (q) => {
      await pinTo(q, 'crm');   // Meta agency data is crm's: the lock / FOR UPDATE is taken there
      await q.query(`UPDATE meta_assets SET selected = false, released_at = $3, release_reason = 'deselected' WHERE company_id = $1 AND kind = 'page' AND selected
          AND NOT (id = ANY($2::uuid[]))`, [p.companyId, ids, now]);
      await q.query(`UPDATE meta_assets SET selected = true, selected_at = $3, selected_by_user = $4, released_at = NULL, release_reason = NULL
          WHERE company_id = $1 AND id = ANY($2::uuid[]) AND NOT selected`, [p.companyId, ids, now, p.userId]);
      await auditCo(q, p, 'pages_selected', 'meta_connection', null, { pages: before }, { pages: ids });
    });
    const subscribed: { id: string; ok: boolean; error?: string }[] = [];
    for (const a of rows.filter((x) => !x.leadgen_subscribed)) {
      const t = unseal(a.page_token);
      if (!t) { subscribed.push({ id: a.id, ok: false, error: 'no page token (the page is not managed by the connected person)' }); continue; }
      try {
        await graph(`${a.external_id}/subscribed_apps?subscribed_fields=leadgen`, t, { method: 'POST' });
        await db.query(`UPDATE meta_assets SET leadgen_subscribed = true, last_error = NULL WHERE id = $1 AND company_id = $2`, [a.id, p.companyId]);
        subscribed.push({ id: a.id, ok: true });
      } catch (e) {
        await db.query(`UPDATE meta_assets SET last_error = $3 WHERE id = $1 AND company_id = $2`, [a.id, p.companyId, safeMetaError(e)]);
        subscribed.push({ id: a.id, ok: false, error: safeMetaError(e) });
      }
    }
    return ok({ assetIds: ids, subscribed });
  });

  r.post('/partner/meta-ads/ad-accounts/:id/select', async (req) => {
    const p = await who(req); need(p, 'assets.assign');
    if (!isUuid(req.params.id)) throw notFound();
    const now = clock();
    try {
      const out = await db.tx((q) => selectAdAccount(q, p, req.params.id, now));
      return ok({ changed: out.changed, asset: assetShape(out.asset, await relationContext(db, p.companyId)) });
    } catch (e) {
      if (!(e instanceof SelectionRefused)) throw e;
      // recorded after the rollback; the other company is never named to the claimant
      const conflictId = e.conflict ? await recordConflict(db, e.conflict, now) : null;
      throw new AppError('conflict', e.message, { reason: e.reason, ...(conflictId ? { conflictId } : {}) });
    }
  });

  r.post('/partner/meta-ads/ad-accounts/:id/deselect', async (req) => {
    const p = await who(req); need(p, 'assets.assign');
    if (!isUuid(req.params.id)) throw notFound();
    const changed = await db.tx((q) => deselectAdAccount(q, p, req.params.id, clock()));
    return ok({ changed });
  });

  // ---------------------------------------------------------------- Meta campaigns: import and association
  /** the Meta campaigns of one of the company's SELECTED ad accounts, to choose what to bring in (nothing is stored) */
  r.get('/partner/meta-ads/accounts/:id/remote-campaigns', async (req) => {
    const p = await who(req); need(p, 'campaign.import');
    const acct = await selectedAccount(p, req.params.id);
    const token = await tokenOr409(p);
    try {
      const list = await allOf(`act_${acct.external_id}/campaigns?fields=id,name,objective,status,effective_status,start_time,stop_time,updated_time&limit=100`, token, 10);
      const ids = list.data.map((m) => String(m?.id ?? '')).filter((x) => META_ID.test(x));
      const known = new Map((await db.query(`SELECT c.meta_campaign_id, c.company_id = $2 AS mine, c.id, c.lead_campaign_id, (${HELD}) AS held FROM meta_ad_campaigns c
          WHERE c.meta_campaign_id = ANY($1::text[]) AND c.superseded_at IS NULL`, [ids, p.companyId])).rows.map((x) => [x.meta_campaign_id, x]));
      return ok({ complete: list.complete, campaigns: list.data.filter((m) => META_ID.test(String(m?.id))).map((m) => {
        const k = known.get(String(m.id));
        return { metaCampaignId: String(m.id), name: String(m.name ?? ''), objective: m.objective ?? null, status: m.status ?? null, effectiveStatus: m.effective_status ?? null,
          startTime: m.start_time ?? null, stopTime: m.stop_time ?? null,
          state: !k ? 'new' : k.mine ? (k.lead_campaign_id ? 'linked' : 'imported') : k.held ? 'managed_elsewhere' : 'new', id: k?.mine ? k.id : null };
      }) });
    } catch (e) { throw metaFail(e); }
  });

  /**
   * Brings Meta campaigns of a selected ad account into VALUNIVO (read only). With leadCampaignId (and the chosen
   * metaCampaignIds) each one is then associated with that VALUNIVO campaign, one at a time, with the same checks as
   * PATCH …/link; a refusal is reported per campaign and changes nothing for it.
   */
  r.post('/partner/meta-ads/import', async (req) => {
    const p = await who(req); need(p, 'campaign.import');
    const b = obj(req.body);
    const acct = await selectedAccount(p, b.adAccountId);
    const lc = await leadCampaign(p, b.leadCampaignId);
    let only: string[] | null = null;
    if (b.metaCampaignIds !== undefined) {
      if (!Array.isArray(b.metaCampaignIds) || !b.metaCampaignIds.length || b.metaCampaignIds.length > 200 || b.metaCampaignIds.some((x) => !META_ID.test(String(x)))) {
        throw invalid('metaCampaignIds', { field: 'metaCampaignIds' });
      }
      only = [...new Set(b.metaCampaignIds.map(String))];
    }
    if (lc) { need(p, 'campaign.link'); if (!only) throw invalid('اختار حملات Meta اللي هتتربط بالحملة', { field: 'metaCampaignIds' }); }
    const token = await tokenOr409(p);
    const job = await startJob(db, p.companyId, 'import', p.userId);
    let out;
    try {
      out = await importAccount(db, p.companyId, acct.id, token, clock(), { only, userId: p.userId, budget: new Budget(20_000) });
      await endJob(db, job, out.complete ? 'succeeded' : 'partial', out, null, clock());
    } catch (e) { await endJob(db, job, 'failed', {}, safeMetaError(e), clock()); throw metaFail(e); }
    const linked: { metaCampaignId: string; ok: boolean; reason?: string; message?: string; conflictId?: string }[] = [];
    if (lc && only) {
      for (const mid of only) {
        const row = await one(db, `SELECT id FROM meta_ad_campaigns WHERE company_id = $1 AND meta_campaign_id = $2 AND superseded_at IS NULL`, [p.companyId, mid]);
        if (!row) { linked.push({ metaCampaignId: mid, ok: false, reason: 'not_imported', message: 'الحملة مش على حساب الإعلانات ده أو عند شركة تانية' }); continue; }
        try {
          await linkOne(p, row.id, lc, token);
          linked.push({ metaCampaignId: mid, ok: true });
        } catch (e) {
          if (!(e instanceof AppError)) throw e;
          linked.push({ metaCampaignId: mid, ok: false, reason: (e as any).details?.reason, message: e.message, conflictId: (e as any).details?.conflictId });
        }
      }
    }
    return ok({ ...out, linked });
  });

  /**
   * Associates one of the company's Meta campaign records with one of its VALUNIVO campaigns (or, with null, dissociates
   * it). The ad sets are read first (best effort) so the page check sees what the Meta campaign promotes. Leads already
   * received keep their campaign and attribution; only future leads follow the association.
   */
  const linkOne = async (p: Who, id: string, leadCampaignId: string | null, token: string | null) => {
    const c = await one(db, `SELECT id, meta_campaign_id FROM meta_ad_campaigns WHERE id = $1 AND company_id = $2`, [id, p.companyId]);
    if (!c) throw notFound();
    if (leadCampaignId && token && c.meta_campaign_id) { try { await importChildren(db, p.companyId, c.id, c.meta_campaign_id, token, clock()); } catch { /* checked without it */ } }
    try { await db.tx((q) => associate(q, p, c.id, leadCampaignId)); } catch (e) {
      if (e instanceof MappingConflict) throw await mappingRefused(db, p.companyId, e, clock(), 'link');
      if (mappingTaken(e)) throw new AppError('conflict', 'حملة Meta دي اتربطت بحملة VALUNIVO تانية في نفس اللحظة — ما اتغيرش أي حاجة', { reason: 'lead_mapping_conflict' });
      throw e;
    }
  };

  r.patch('/partner/meta-ads/campaigns/:id/link', async (req) => {
    const p = await who(req); need(p, 'campaign.link');
    if (!isUuid(req.params.id)) throw notFound();
    const b = obj(req.body);
    if (!('leadCampaignId' in b)) throw invalid('leadCampaignId', { field: 'leadCampaignId' });
    const lc = await leadCampaign(p, b.leadCampaignId);
    await linkOne(p, req.params.id, lc, lc ? await companyToken(db, p.companyId, clock()) : null);
    return ok({ campaign: (await campaignSummaries(db, 'c.id = $1 AND c.company_id = $2', [req.params.id, p.companyId], clock()))[0] ?? null });
  });

  r.post('/partner/meta-ads/sync', async (req) => {
    const p = await who(req); need(p, 'campaign.import');
    await tokenOr409(p);
    return ok(await syncCompany(db, p.companyId, clock(), new Budget(20_000), p.userId));
  });

  r.get('/partner/meta-ads/jobs', async (req) => {
    const p = await who(req); need(p, 'jobs.view');
    const rows = (await db.query(`SELECT * FROM meta_sync_jobs WHERE company_id = $1 ORDER BY started_at DESC LIMIT 50`, [p.companyId])).rows;
    return ok({ jobs: rows.map((j) => ({ id: j.id, kind: j.kind, status: j.status, startedAt: iso(j.started_at), finishedAt: iso(j.finished_at), stats: j.stats,
      error: j.error, scheduled: j.scheduled })) });
  });

  // ---------------------------------------------------------------- campaigns (read only)
  r.get('/partner/meta-ads/campaigns', async (req) => {
    const p = await who(req); need(p, 'campaign.view');
    const P: unknown[] = [p.companyId]; const w: string[] = ['c.company_id = $1'];
    const lcq = req.query.get('leadCampaignId'); if (lcq && isUuid(lcq)) { P.push(lcq); w.push(`c.lead_campaign_id = $${P.length}`); }
    const aq = req.query.get('adAccountId'); if (aq && isUuid(aq)) { P.push(aq); w.push(`c.ad_account_id = $${P.length}`); }
    const linkedQ = req.query.get('linked'); if (linkedQ === 'true') w.push('c.lead_campaign_id IS NOT NULL'); else if (linkedQ === 'false') w.push('c.lead_campaign_id IS NULL');
    return ok({ campaigns: await campaignSummaries(db, w.join(' AND '), P, clock()) });
  });

  r.get('/partner/meta-ads/campaigns/:id', async (req) => {
    const p = await who(req); need(p, 'campaign.view');
    if (!isUuid(req.params.id)) throw notFound();
    const [c] = await campaignSummaries(db, 'c.id = $1 AND c.company_id = $2', [req.params.id, p.companyId], clock());
    if (!c) throw notFound();
    const ads = (await db.query(`SELECT a.meta_ad_id, a.name, a.effective_status, s.meta_adset_id FROM meta_ads a JOIN meta_ad_sets s ON s.id = a.ad_set_id
        WHERE s.campaign_id = $1 AND a.company_id = $2 AND a.meta_ad_id IS NOT NULL ORDER BY a.created_at`, [req.params.id, p.companyId])).rows;
    return ok({ campaign: c, ads: ads.map((a) => ({ metaAdId: a.meta_ad_id, metaAdsetId: a.meta_adset_id, name: a.name, effectiveStatus: a.effective_status })) });
  });

  // ---------------------------------------------------------------- reports
  /**
   * Campaign level only. Three kinds of figures, never mixed: what Meta reported (summed over the days Meta reported them —
   * a metric Meta did not report stays null, never 0; reach is not additive over days), what the CRM holds (leads
   * attributed to the company's campaigns), and what is calculated from the two (each formula named).
   */
  r.get('/partner/meta-ads/reports', async (req) => {
    const p = await who(req); need(p, 'insights.view');
    const DAY = /^\d{4}-\d{2}-\d{2}$/;
    const now = clock();
    const to = DAY.test(req.query.get('to') ?? '') ? req.query.get('to')! : now.toISOString().slice(0, 10);
    const from = DAY.test(req.query.get('from') ?? '') ? req.query.get('from')! : new Date(Date.parse(`${to}T00:00:00Z`) - 29 * 86_400_000).toISOString().slice(0, 10);
    if (from > to) throw invalid('from بعد to', { field: 'from' });
    const P: unknown[] = [p.companyId];
    const w: string[] = ['c.company_id = $1', 'c.meta_campaign_id IS NOT NULL'];
    const cid = req.query.get('campaignId'); if (cid && isUuid(cid)) { P.push(cid); w.push(`c.id = $${P.length}`); }
    const lcq = req.query.get('leadCampaignId'); if (lcq && isUuid(lcq)) { P.push(lcq); w.push(`c.lead_campaign_id = $${P.length}`); }
    const camps = (await db.query(`SELECT c.id, c.name, c.meta_campaign_id, c.lead_campaign_id FROM meta_ad_campaigns c WHERE ${w.join(' AND ')}`, P)).rows;
    const ids = camps.map((c) => c.meta_campaign_id);
    const rows = ids.length ? (await db.query(`SELECT meta_campaign_id, day, currency, impressions, reach, clicks, spend, leads
        FROM meta_agency_insights_daily WHERE company_id = $1 AND level = 'campaign' AND meta_campaign_id = ANY($2::text[]) AND day BETWEEN $3 AND $4`, [p.companyId, ids, from, to])).rows : [];
    const crm = ids.length ? (await db.query(`SELECT meta_campaign_id, count(*)::int AS leads,
          count(*) FILTER (WHERE l.quality = 'qualified')::int AS qualified,
          count(*) FILTER (WHERE st.kind IN ('reserve', 'won'))::int AS closed
        FROM leads l LEFT JOIN lead_stages st ON st.key = l.stage
        WHERE l.attributed_company_id = $1 AND l.meta_campaign_id = ANY($2::text[]) AND (l.created_at AT TIME ZONE 'Africa/Cairo')::date BETWEEN $3 AND $4
        GROUP BY 1`, [p.companyId, ids, from, to])).rows : [];
    const out = camps.map((camp) => {
      const id = camp.meta_campaign_id;
      const d = rows.filter((x) => x.meta_campaign_id === id);
      const spend = sumOrNull(d.map((x) => x.spend)); const impressions = sumOrNull(d.map((x) => x.impressions)); const clicks = sumOrNull(d.map((x) => x.clicks));
      const metaLeads = sumOrNull(d.map((x) => x.leads));
      const c = crm.find((x) => x.meta_campaign_id === id); const crmLeads = c?.leads ?? 0;
      const days = new Set(d.map((x) => String(x.day))).size;
      return {
        metaObjectId: id, campaign: { id: camp.id, name: camp.name, leadCampaignId: camp.lead_campaign_id },
        meta: { currency: d.find((x) => x.currency)?.currency ?? null, daysReported: days, spend, impressions, clicks, leads: metaLeads,
          reach: days === 1 ? d[0].reach : null, reachNote: days > 1 ? 'reach is not additive across days — see the daily figures' : null },
        crm: { leads: crmLeads, qualified: c?.qualified ?? 0, closed: c?.closed ?? 0 },
        calculated: {
          ctr: impressions && clicks !== null ? Math.round((clicks / impressions) * 1_000_000) / 10_000 : null,
          cpc: costPer(spend, clicks), cpm: impressions && spend !== null ? Math.round((spend / impressions) * 1000 * 100) / 100 : null,
          costPerMetaLead: costPer(spend, metaLeads), costPerCrmLead: costPer(spend, crmLeads || null),
          crmQualifiedRate: crmLeads ? Math.round(((c?.qualified ?? 0) / crmLeads) * 10_000) / 100 : null,
        },
      };
    });
    return ok({ from, to, level: 'campaign', rows: out, definitions: {
      meta: 'as reported by Meta Insights (attribution per the ad account\'s settings); null = not reported', crm: 'VALUNIVO leads attributed to the campaign (created in the range, Cairo time)',
      calculated: 'ctr = clicks ÷ impressions × 100; cpc = spend ÷ clicks; cpm = spend ÷ impressions × 1000; cost per lead = spend ÷ leads',
    } });
  });

  // ---------------------------------------------------------------- the office
  const office = async (req: Req) => {
    const a = await authenticate(db, req);
    if (a.partner || !has(a, 'leads.config')) throw forbidden();
    if (!(await agencyInstalled(db))) throw new AppError('conflict', 'ربط Meta للشركات محتاج تحديث قاعدة البيانات (124)', { reason: 'meta_agency_not_installed' });
    return a;
  };

  r.get('/marketing-companies/:id/meta', async (req) => {
    const a = await authenticate(db, req);
    if (a.partner || (!has(a, 'leads.config') && !canOffice(a))) throw forbidden();
    if (!isUuid(req.params.id) || !(await one(db, `SELECT 1 FROM marketing_companies WHERE id = $1`, [req.params.id]))) throw notFound();
    if (!(await agencyInstalled(db))) return ok({ installed: false });
    const c = await one(db, `SELECT status, scopes, token_expires_at, connected_at, last_discovery_at, last_sync_at, last_sync_ok, last_error FROM meta_connections WHERE company_id = $1`, [req.params.id]);
    const assets = (await db.query(`SELECT kind, access, selected, count(*)::int AS n FROM meta_assets WHERE company_id = $1 GROUP BY 1, 2, 3`, [req.params.id])).rows;
    const portfolios = (await db.query(`SELECT business_id, status, decided_at, note FROM meta_company_portfolios WHERE company_id = $1 ORDER BY requested_at`, [req.params.id])).rows;
    return ok({ installed: true, connection: c ? { status: c.status, scopes: c.scopes, expiresAt: iso(c.token_expires_at), connectedAt: iso(c.connected_at),
      lastDiscoveryAt: iso(c.last_discovery_at), lastSyncAt: iso(c.last_sync_at), lastSyncOk: c.last_sync_ok, lastError: c.last_error ? safeMetaError(c.last_error) : null } : null,
      assets, portfolios: portfolios.map((x) => ({ businessId: x.business_id, status: x.status, decidedAt: iso(x.decided_at), note: x.note })),
      campaigns: await campaignSummaries(db, 'c.company_id = $1', [req.params.id], clock()) });
  });

  /**
   * The Value Group / Value Square pages agencies may select (seeded from the office's own connected pages, 124). The
   * office adds or retires them; retiring a page ends every company's selection of it (history kept).
   */
  r.get('/integrations/meta/brand-pages', async (req) => {
    await office(req);
    const rows = (await db.query(`SELECT bp.*, (SELECT count(*)::int FROM meta_assets a WHERE a.kind = 'page' AND a.external_id = bp.page_id AND a.selected) AS agencies
        FROM meta_brand_pages bp ORDER BY bp.active DESC, bp.brand NULLS LAST, bp.name`)).rows;
    return ok({ pages: rows.map((x) => ({ pageId: x.page_id, name: x.name, brand: x.brand, active: x.active, agencies: x.agencies, addedAt: iso(x.added_at) })) });
  });

  r.post('/integrations/meta/brand-pages', async (req) => {
    const a = await office(req);
    const b = obj(req.body);
    const pageId = String(b.pageId ?? '').trim();
    if (!META_ID.test(pageId)) throw invalid('رقم الصفحة على Meta', { field: 'pageId' });
    const name = String(b.name ?? '').trim().slice(0, 300);
    if (name.length < 2) throw invalid('اسم الصفحة', { field: 'name' });
    const brand = typeof b.brand === 'string' && b.brand.trim() ? b.brand.trim().slice(0, 80) : null;
    const row = await one(db, `INSERT INTO meta_brand_pages (page_id, name, brand, added_by, added_at, updated_at) VALUES ($1,$2,$3,$4,$5,$5)
        ON CONFLICT (page_id) DO NOTHING RETURNING page_id`, [pageId, name, brand, a.id, clock()]);
    if (!row) throw conflict('الصفحة دي متسجلة قبل كده');
    await audit(db, a.id, 'meta_agency.brand_page_added', 'meta_brand_page', null, undefined, { pageId, name, brand });
    return ok({ pageId });
  });

  r.patch('/integrations/meta/brand-pages/:pageId', async (req) => {
    const a = await office(req);
    const pageId = req.params.pageId;
    if (!META_ID.test(pageId)) throw notFound();
    const b = obj(req.body);
    const now = clock();
    await db.tx(async (q) => {
      await pinTo(q, 'crm');   // Meta agency data is crm's: the lock / FOR UPDATE is taken there
      const x = await one(q, `SELECT * FROM meta_brand_pages WHERE page_id = $1 FOR UPDATE`, [pageId]);
      if (!x) throw notFound();
      const active = typeof b.active === 'boolean' ? b.active : x.active;
      const name = typeof b.name === 'string' && b.name.trim().length >= 2 ? b.name.trim().slice(0, 300) : x.name;
      const brand = b.brand === null ? null : typeof b.brand === 'string' && b.brand.trim() ? b.brand.trim().slice(0, 80) : x.brand;
      await q.query(`UPDATE meta_brand_pages SET active = $2, name = $3, brand = $4, updated_at = $5 WHERE page_id = $1`, [pageId, active, name, brand, now]);
      let released = 0;
      if (x.active && !active) {
        released = (await q.query(`UPDATE meta_assets SET selected = false, released_at = $2, release_reason = 'office_decision'
            WHERE kind = 'page' AND external_id = $1 AND selected`, [pageId, now])).rowCount ?? 0;
      }
      await audit(q, a.id, 'meta_agency.brand_page_changed', 'meta_brand_page', null, { pageId, active: x.active, name: x.name, brand: x.brand }, { pageId, active, name, brand, released });
    });
    return ok({ ok: true });
  });

  /** portfolios agencies declared as their own: the office verifies (only then is an asset there shown as «owned») or rejects */
  r.get('/integrations/meta/portfolios', async (req) => {
    await office(req);
    const st = req.query.get('status');
    const P: unknown[] = []; let w = 'true';
    if (st && ['pending', 'verified', 'rejected'].includes(st)) { P.push(st); w = 'pf.status = $1'; }
    const rows = (await db.query(`SELECT pf.*, mc.name AS company_name, b.name AS business_name, b.verification FROM meta_company_portfolios pf
        JOIN marketing_companies mc ON mc.id = pf.company_id LEFT JOIN meta_businesses b ON b.company_id = pf.company_id AND b.business_id = pf.business_id
        WHERE ${w} ORDER BY pf.requested_at DESC LIMIT 300`, P)).rows;
    return ok({ portfolios: rows.map((x) => ({ id: x.id, company: { id: x.company_id, name: x.company_name }, businessId: x.business_id, businessName: x.business_name,
      metaVerification: x.verification, status: x.status, requestedAt: iso(x.requested_at), decidedAt: iso(x.decided_at), note: x.note })) });
  });

  r.post('/integrations/meta/portfolios/:id/decide', async (req) => {
    const a = await office(req);
    if (!isUuid(req.params.id)) throw notFound();
    const b = obj(req.body);
    const decision = String(b.decision ?? '');
    if (!['verified', 'rejected'].includes(decision)) throw invalid('decision: verified / rejected', { field: 'decision' });
    const note = typeof b.note === 'string' ? b.note.trim().slice(0, 500) || null : null;
    try {
      await db.tx(async (q) => {
        await pinTo(q, 'crm');   // Meta agency data is crm's: the lock / FOR UPDATE is taken there
        const x = await one(q, `SELECT * FROM meta_company_portfolios WHERE id = $1 FOR UPDATE`, [req.params.id]);
        if (!x) throw notFound();
        if (decision === 'verified' && await one(q, `SELECT 1 FROM meta_brand_pages bp JOIN meta_assets ma ON ma.kind = 'page' AND ma.external_id = bp.page_id
            AND ma.owner_business_id = $1 LIMIT 1`, [x.business_id])) {
          throw invalid('البورتفوليو ده فيه صفحات Value — مش ممكن يتعتمد كملك شركة تسويق', { field: 'decision', reason: 'brand_portfolio' });
        }
        await q.query(`UPDATE meta_company_portfolios SET status = $2, decided_by = $3, decided_at = $4, note = $5 WHERE id = $1`, [x.id, decision, a.id, clock(), note]);
        await audit(q, a.id, 'meta_agency.portfolio_decided', 'meta_company_portfolio', x.id, { status: x.status }, { status: decision, note, company: x.company_id, businessId: x.business_id });
      });
    } catch (e) {
      if ((e as any)?.code === '23505') throw conflict('البورتفوليو ده معتمد لشركة تانية');
      throw e;
    }
    return ok({ ok: true, decision });
  });

  /** every agency's Meta campaigns, read only, with what VALUNIVO synchronised (the same summary the agency sees) */
  r.get('/integrations/meta/campaign-report', async (req) => {
    await office(req);
    const P: unknown[] = []; const w: string[] = ['true'];
    const co = req.query.get('companyId'); if (co && isUuid(co)) { P.push(co); w.push(`c.company_id = $${P.length}`); }
    const pr = req.query.get('projectId'); if (pr && isUuid(pr)) { P.push(pr); w.push(`lc.project_id = $${P.length}`); }
    if (req.query.get('current') !== 'false') w.push(`(${HELD})`);
    return ok({ campaigns: await campaignSummaries(db, w.join(' AND '), P, clock()) });
  });
  /**
   * The migration's reconciliation report (read-only — it never assigns anything): every Meta campaign the CRM knows, with
   * its OLD owner (lead_campaigns.marketing_company_id, the office when NULL) and its NEW owner (the company whose own
   * connection manages it, meta_ad_campaigns). Where they disagree, or history cannot be placed, the row is flagged for an
   * administrator; historical leads are never re-attributed (092: attribution is set once).
   */
  r.get('/integrations/meta/reconciliation', async (req) => {
    const a = await authenticate(db, req);
    if (a.partner || !has(a, 'leads.config')) throw forbidden();
    const installedNow = await agencyInstalled(db);
    const rows = (await db.query(`
      WITH crm AS (
        SELECT unnest(lc.meta_campaign_ids) AS meta_campaign_id, lc.id AS lead_campaign_id, lc.name AS lead_campaign_name, lc.active,
               lc.marketing_company_id AS old_company FROM lead_campaigns lc WHERE cardinality(lc.meta_campaign_ids) > 0)
      SELECT crm.*, co.name AS old_company_name, ${installedNow ? `mc.company_id AS new_company, nc.name AS new_company_name, mc.origin, mc.lifecycle, mc.external_access` : `NULL::uuid AS new_company, NULL AS new_company_name, NULL AS origin, NULL AS lifecycle, NULL AS external_access`},
             (SELECT count(*)::int FROM leads l WHERE l.meta_campaign_id = crm.meta_campaign_id) AS leads,
             (SELECT count(*)::int FROM leads l WHERE l.meta_campaign_id = crm.meta_campaign_id AND l.attributed_company_id IS NULL) AS leads_unattributed,
             (SELECT count(DISTINCT l.attributed_company_id)::int FROM leads l WHERE l.meta_campaign_id = crm.meta_campaign_id AND l.attributed_company_id IS NOT NULL) AS lead_owners
        FROM crm LEFT JOIN marketing_companies co ON co.id = crm.old_company
        ${installedNow ? `LEFT JOIN meta_ad_campaigns mc ON mc.meta_campaign_id = crm.meta_campaign_id AND mc.superseded_at IS NULL LEFT JOIN marketing_companies nc ON nc.id = mc.company_id` : ''}
       ORDER BY crm.active DESC, crm.lead_campaign_name`)).rows;
    const out = rows.map((x) => {
      let state: string; let review = false;
      if (!x.new_company) state = x.old_company ? 'company_not_connected_yet' : 'office_legacy';
      else if (x.old_company === x.new_company) state = 'consistent';
      else { state = x.old_company ? 'owner_mismatch' : 'office_campaign_managed_by_company'; review = true; }
      if (x.lead_owners > 1 || (x.new_company && x.leads_unattributed > 0)) review = true;
      return { metaCampaignId: x.meta_campaign_id, crmCampaign: { id: x.lead_campaign_id, name: x.lead_campaign_name, active: x.active },
        oldOwner: x.old_company ? { id: x.old_company, name: x.old_company_name } : 'office', newOwner: x.new_company ? { id: x.new_company, name: x.new_company_name } : null,
        origin: x.origin, lifecycle: x.lifecycle, externalAccess: x.external_access, leads: x.leads, leadsUnattributed: x.leads_unattributed,
        leadOwners: x.lead_owners, state, needsReview: review };
    });
    const office = await one(db, `SELECT (access_token IS NOT NULL) AS connected, active FROM integrations WHERE source = 'meta'`);
    const officePages = (await db.query(`SELECT page_id, name FROM meta_pages ORDER BY added_at`)).rows;
    const sharedPages = installedNow && officePages.length ? (await db.query(`SELECT a.external_id, count(DISTINCT a.company_id)::int AS companies FROM meta_assets a
        WHERE a.kind = 'page' AND a.external_id = ANY($1::text[]) AND a.access IN ('OWNED', 'AGENCY_ACCESS') GROUP BY 1`, [officePages.map((p) => p.page_id)])).rows : [];
    return ok({
      installed: installedNow,
      office: { connection: office ? { connected: !!office.connected, active: !!office.active } : null,
        pages: officePages.map((p) => ({ id: p.page_id, name: p.name, alsoHeldByCompanies: sharedPages.find((s) => s.external_id === p.page_id)?.companies ?? 0 })) },
      openConflicts: installedNow ? Number((await one(db, `SELECT count(*)::int AS n FROM meta_ownership_conflicts WHERE status = 'open'`))!.n) : 0,
      campaigns: out, summary: { total: out.length, needsReview: out.filter((x) => x.needsReview).length,
        byState: out.reduce((m: Record<string, number>, x) => ({ ...m, [x.state]: (m[x.state] ?? 0) + 1 }), {}) },
    });
  });

  r.get('/integrations/meta/ownership-conflicts', async (req) => {
    const a = await authenticate(db, req);
    if (a.partner || !has(a, 'leads.config')) throw forbidden();
    if (!(await agencyInstalled(db))) return ok({ installed: false, conflicts: [] });
    const status = req.query.get('status') === 'resolved' ? 'resolved' : 'open';
    const rows = (await db.query(`SELECT x.*, cc.name AS claimant_name, hc.name AS holder_name, cl.name AS claimant_lc_name, hl.name AS holder_lc_name
        FROM meta_ownership_conflicts x JOIN marketing_companies cc ON cc.id = x.claimant_company_id LEFT JOIN marketing_companies hc ON hc.id = x.holder_company_id
        LEFT JOIN lead_campaigns cl ON cl.id = x.claimant_lead_campaign_id LEFT JOIN lead_campaigns hl ON hl.id = x.holder_lead_campaign_id
        WHERE x.status = $1 ORDER BY x.last_seen_at DESC LIMIT 300`, [status])).rows;
    return ok({ installed: true, conflicts: rows.map((x) => ({ id: x.id, kind: x.kind, externalId: x.external_id, status: x.status,
      claimant: { id: x.claimant_company_id, name: x.claimant_name }, holder: x.holder_company_id ? { id: x.holder_company_id, name: x.holder_name } : 'office',
      claimantLeadCampaign: x.claimant_lead_campaign_id ? { id: x.claimant_lead_campaign_id, name: x.claimant_lc_name } : null,
      holderLeadCampaign: x.holder_lead_campaign_id ? { id: x.holder_lead_campaign_id, name: x.holder_lc_name } : null,
      details: x.details, firstSeenAt: iso(x.first_seen_at), lastSeenAt: iso(x.last_seen_at), resolution: x.resolution, resolutionNote: x.resolution_note,
      resolvedAt: iso(x.resolved_at) })) });
  });

  /**
   * An administrator's decision on a conflict. «acknowledged»: closed, nothing changes. «lead_mapping_transferred» (lead
   * mappings only): the Meta campaign's FUTURE leads go to the claimant's CRM campaign — the id leaves the holder's CRM
   * campaign and joins the claimant's, in one transaction, audited with before / after. Historical leads keep their
   * campaign and attribution (set once, 092). Only when the claimant still holds the Meta campaign (a current record).
   * «ad_account_reassigned» (ad-account claims only, 124): the ad account's selection moves to the claimant (a reason
   * is required); nothing else of either company changes.
   */
  r.post('/integrations/meta/ownership-conflicts/:id/resolve', async (req) => {
    const a = await authenticate(db, req);
    if (a.partner || !has(a, 'leads.config')) throw forbidden();
    if (!isUuid(req.params.id) || !(await agencyInstalled(db))) throw notFound();
    const b = obj(req.body);
    const decision = String(b.decision ?? '');
    if (!['acknowledged', 'lead_mapping_transferred', 'ad_account_reassigned'].includes(decision)) {
      throw invalid('decision: acknowledged / lead_mapping_transferred / ad_account_reassigned', { field: 'decision' });
    }
    const note = typeof b.note === 'string' ? b.note.trim().slice(0, 500) : null;
    const now = clock();
    await db.tx(async (q) => {
      await pinTo(q, 'crm');   // Meta agency data is crm's: the lock / FOR UPDATE is taken there
      const x = await one(q, `SELECT * FROM meta_ownership_conflicts WHERE id = $1 FOR UPDATE`, [req.params.id]);
      if (!x) throw notFound();
      if (x.status !== 'open') throw conflict('اتقفل قبل كده');
      let moved: Record<string, unknown> | undefined;
      if (decision === 'lead_mapping_transferred') {
        if (x.kind !== 'lead_mapping' || !x.claimant_lead_campaign_id) throw invalid('النقل لربط حملات CRM بس', { field: 'decision' });
        if (!note || note.length < 3) throw invalid('اكتب سبب النقل', { field: 'note' });
        await q.query(`SELECT pg_advisory_xact_lock(hashtextextended('meta_campaign_link:' || $1, 0))`, [x.external_id]);
        const held = await one(q, `SELECT 1 FROM meta_ad_campaigns c WHERE c.meta_campaign_id = $1 AND c.company_id = $2 AND ${HELD}`, [x.external_id, x.claimant_company_id]);
        if (!held) throw conflict('الشركة اللي طالبة الربط مش ماسكة حملة Meta دي دلوقتي');
        const target = await one(q, `SELECT id FROM lead_campaigns WHERE id = $1 AND marketing_company_id = $2 FOR UPDATE`, [x.claimant_lead_campaign_id, x.claimant_company_id]);
        if (!target) throw conflict('حملة CRM بتاعة الشركة مش موجودة');
        const from = (await q.query(`UPDATE lead_campaigns SET meta_campaign_ids = array_remove(meta_campaign_ids, $1) WHERE $1 = ANY(meta_campaign_ids) AND id <> $2
            RETURNING id, marketing_company_id`, [x.external_id, target.id])).rows;
        await q.query(`UPDATE lead_campaigns SET meta_campaign_ids = array_append(meta_campaign_ids, $2) WHERE id = $1 AND NOT ($2 = ANY(meta_campaign_ids))`, [target.id, x.external_id]);
        await q.query(`UPDATE meta_ad_campaigns SET lead_campaign_id = $3 WHERE meta_campaign_id = $1 AND company_id = $2 AND superseded_at IS NULL`, [x.external_id, x.claimant_company_id, target.id]);
        moved = { metaCampaignId: x.external_id, from: from.map((f) => ({ leadCampaign: f.id, company: f.marketing_company_id ?? 'office' })), to: target.id };
      }
      if (decision === 'ad_account_reassigned') {
        // an ad account selected by one company and asked for by another: the office gives it to the claimant. The holder's
        // selection ends (office_decision) — its campaigns there stop syncing; its leads, VALUNIVO campaigns and their
        // associations stay as they are (a lead mapping moves only by its own decision, lead_mapping_transferred).
        if (x.kind !== 'ad_account_claim') throw invalid('إعادة التخصيص لطلبات حساب الإعلانات بس', { field: 'decision' });
        if (!note || note.length < 3) throw invalid('اكتب سبب القرار', { field: 'note' });
        await q.query(`SELECT pg_advisory_xact_lock(hashtextextended('meta_ad_account:' || $1, 0))`, [x.external_id]);
        const claimant = await one(q, `SELECT * FROM meta_assets WHERE company_id = $1 AND kind = 'ad_account' AND external_id = $2 FOR UPDATE`, [x.claimant_company_id, x.external_id]);
        if (!claimant || !usableForAds(claimant) || !accountUsable(claimant.account_status)) throw conflict('Meta مش بيدي الشركة الطالبة الحساب ده دلوقتي — خليها تعيد الاكتشاف الأول');
        const holders = (await q.query(`SELECT id, company_id FROM meta_assets WHERE kind = 'ad_account' AND external_id = $1 AND selected AND company_id <> $2`,
          [x.external_id, x.claimant_company_id])).rows;
        for (const h of holders) await deselectAdAccount(q, { companyId: h.company_id, userId: null }, h.id, now, 'office_decision');
        await q.query(`UPDATE meta_assets SET selected = true, selected_at = $2, selected_by_user = NULL, released_at = NULL, release_reason = NULL WHERE id = $1`, [claimant.id, now]);
        moved = { account: x.external_id, from: holders.map((h) => h.company_id), to: x.claimant_company_id };
      }
      await q.query(`UPDATE meta_ownership_conflicts SET status = 'resolved', resolution = $2, resolution_note = $3, resolved_at = $4, resolved_by = $5 WHERE id = $1`,
        [x.id, decision, note, now, a.id]);
      await audit(q, a.id, 'meta_agency.conflict_resolved', 'meta_ownership_conflict', x.id, { status: 'open', kind: x.kind }, { decision, note, ...(moved ? { moved } : {}) });
    });
    return ok({ ok: true, decision });
  });


  r.post('/integrations/meta/agency-sync/run', async (req) => {
    if (!hasBackupToken(req.headers)) {
      const a = await authenticate(db, req);
      if (a.partner || !has(a, 'leads.config')) throw forbidden();
    }
    return ok(await runAgencySync(db, clock()));
  });
};
