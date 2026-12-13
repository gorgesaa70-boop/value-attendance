# Multi-agency Meta: connection, association and read-only synchronisation (migrations 122, 123, 124)

Status: **implemented and tested against a simulated Meta only. Not verified against the real Meta API.**
No authorized Meta test was performed (no app credentials, no test business or ad account, and Meta's hosts are not
reachable from the build environment). Wherever this document says "Meta returns X", it means the request / answer
shape the code is written for. That shape is exercised by an in-memory fake in `api/test/meta-agency-workflow.test.ts`.

## Scope (124 — final, fixed by the owner)

VALUNIVO is the internal campaign, attribution, CRM and synchronisation system. **Meta Ads Manager remains the system
where advertising is created and managed.** VALUNIVO does not create, publish, edit, pause or resume Meta campaigns,
ad sets, creatives or ads. It does not change objectives or budgets, and it has no approval workflow for Meta ads.

The workflow:

1. A marketing agency connects **its own** Meta (OAuth, its own token, sealed at rest).
2. It selects the eligible **Value Group / Value Square** Facebook pages it works on. The office keeps the list of
   these pages. Several agencies may select the same page.
3. It selects the ad account(s) it advertises from. Each ad account is selected by one agency at a time.
4. It creates a VALUNIVO campaign (`lead_campaigns`) on an **existing** project and channel, naming its page(s) and its
   ad account.
5. It creates the advertisement in **Meta Ads Manager**.
6. It associates that Meta campaign with its VALUNIVO campaign.
7. VALUNIVO then synchronises automatically:
   - **leads** into the existing CRM campaign, project and channel, with attribution: agency, page, ad account, Meta
     campaign, ad set and ad;
   - **budgets**, kept as read: daily and lifetime, at campaign or ad-set level;
   - **spend**, as reported by Meta Insights, with the period it covers;
   - the **start** (Meta's `start_time`, not the creation time);
   - **running / stopped** status and the **stop**;
   - the **actual operating duration** (the sum of the running periods).

## Phase 1 — scope reconciliation (what 122 / 123 had, and what 124 does with it)

| Area | Before 124 | 124 |
|---|---|---|
| OAuth per agency, sealed token, single-use signed state, debug_token health, deauthorize / data deletion | satisfies | **kept** unchanged (`3_oauth` part of `meta_agency.ts`, `integrations.ts`) |
| Discovery of businesses, ad accounts and pages | **needed correction**: every ad account seen was *claimed*; an "owner" could *displace* another agency (123), decided by Meta membership, not by the office | discovery only **records** what Meta grants (`access`, `owner_business_id`). It claims and displaces nothing. The agency **selects** its ad account. A contested selection becomes a conflict, and the office decides it (`ad_account_reassigned`) |
| Ownership vs partner access | `ownership` business / personal / delegated, inferred from Meta | **relation computed at read time**: `brand` (a Value page — never an agency's), `owned` (only in a portfolio **the office verified** as that agency's), `access` (anything else). Membership of a portfolio is not ownership |
| Eligible pages | none (any page the agency reached) | `meta_brand_pages` (office-managed, seeded from the office's own connected pages) |
| Project assets (`meta_project_assets`) | asset → project assignment | **out of scope** (the VALUNIVO campaign already names the project). Route removed; rows kept as history |
| Campaign builder, drafts, creatives, image upload to R2, submit / approve / reject, publish, pause / resume, live budget edits, publish policy | implemented | **out of scope — removed** (routes, lib validators, Flutter screens). Tables and columns kept as inert history; nothing deleted |
| Import of existing Meta campaigns | imported and linked in one step | **kept**: import is a read. Association is a separate, checked step (ad account and page must match the VALUNIVO campaign) |
| Mapping a Meta campaign to a VALUNIVO campaign | app checks in the agency routes only. The office form and the «الربط» picker could still strip another owner's mapping; a partner could type **any** Meta campaign id (review R2-1 / R2-2) | **database trigger** (`lead_campaigns_meta_campaign_unique`) for every writer, plus `guardMappingWrite` in the two older routes: another owner's mapping is never removed; a partner maps only a Meta campaign it holds on an ad account it selected |
| Lead pull | per company, but it moved `lead_campaigns.meta_synced_at`, the **same checkpoint as the office pull** (one could skip the other's window) | **per Meta campaign** checkpoint `meta_ad_campaigns.leads_synced_at`. It moves only after every ad was read and every lead processed; ads are re-read on every pass for associated campaigns |
| Budgets / spend | stored, never shown together; spend summed with no coverage information | summary shows daily and lifetime separately, the level (campaign or ad set) and the minor unit. Spend is shown with the **fully read range** (`insights_from` … `insights_through`) and whether it covers the campaign's whole life |
| Start / stop / duration | `created_time` only; status overwritten | Meta's `start_time` / `stop_time`; **running periods** (`meta_campaign_runs`), each boundary marked `meta_*` or `observed`; a closed period is never rewritten; resumption opens a new period |
| Lead attribution | agency, page, form, campaign, ad set, ad | + **ad account** (`leads.meta_ad_account_id`), set once with the rest (092 trigger extended) |
| Office review | conflicts list, acknowledge / transfer lead mapping | + `ad_account_reassigned`, portfolio verification, brand-page list, cross-agency campaign report |

Review findings still relevant after 124 (`MULTI_AGENCY_META_REVIEW.md` §21):
- R2-1 / R2-2 (older routes bypass the mapping guard): **fixed**.
- CC-2 (concurrent discovery double-claim): **obsolete**, because discovery no longer claims. Concurrent *selection* is
  serialised by a per-account lock and a unique index, and is tested.
- F2-x (displacement edge cases): **obsolete**, because there is no automatic displacement.
- The shared lead checkpoint: **fixed**.
- Real Meta verification: **still open**.

## Architecture

`db/migrations/124_meta_read_sync_scope.sql` (additive: new tables, defaulted columns, widened CHECKs, one index replaced):

| Object | Purpose |
|---|---|
| `meta_brand_pages` | the Value pages agencies may select (office; `active`, `brand`) |
| `meta_company_portfolios` | portfolios an agency declares as its own: `pending` / `verified` / `rejected` by the office. A portfolio is verified for one company only |
| `meta_assets.selected`, `selected_at`, `selected_by_user` | the agency's selection. `meta_assets_ad_account_selected`: one company per selected ad account. Replaces 122's `meta_assets_ad_account_claim` |
| `lead_campaigns.meta_ad_account_id`, `meta_page_ids` | what the VALUNIVO campaign advertises from (Meta ids) |
| trigger `lead_campaigns_meta_campaign_unique` | a Meta campaign id **added** to a campaign is refused while another campaign maps it (same advisory lock as the app). Duplicates that existed before 124 are left for review |
| `meta_ad_campaigns.meta_start_time`, `meta_stop_time`, `page_ids`, `leads_synced_at`, `insights_from`, `insights_through`, `lifecycle_checked_at` | what VALUNIVO reads, plus the per-campaign checkpoints |
| `meta_campaign_runs` | running periods: `started_at` + basis, `last_seen_running_at`, `stopped_at` + basis + Meta status. At most one open period per campaign |
| `leads.meta_ad_account_id` | attribution, set once |

Kept from 122 / 123 and still used:
- `meta_connections`, `meta_oauth_states`, `meta_businesses`, `meta_assets`;
- `meta_ad_campaigns`, `meta_ad_sets` and `meta_ads` (now filled only by reading Meta);
- `meta_agency_insights_daily` (campaign level), `meta_sync_jobs`, `meta_ownership_conflicts`.

Kept but no longer written: `meta_project_assets`, `meta_ad_creatives`, `marketing_companies.meta_publish_policy`, and
the draft / approval columns of `meta_ad_campaigns`.

No file content is stored in PostgreSQL. The read-only scope has no uploads at all. The removed creative-image route was
the only Meta path that stored a file, and it stored it in R2.

Code:
- `api/src/lib/meta-agency.ts`: pure rules — roles (`agencyCan`), `relationOf`, `runState` / `runStep` (periods),
  `operatingDuration`, `budgetAmount`, discovery merge, errors. The campaign-specification validators were removed.
- `api/src/modules/meta_agency.ts`:
  - discovery, selection, association and guards (`associate`, `guardMappingWrite`, `guardCompanyChange`,
    `withMappingGuard`);
  - read-only import and sync (`importAccount`, `syncCompanyCampaigns`, `syncCompanyLeads`, `syncCompanyInsights`,
    `observeRun`, `runAgencySync`);
  - the summary (`campaignSummaries`) and the routes.
- `api/src/modules/partners.ts`: `PATCH /leads/campaigns/:id/partner` guarded; `/partner/campaigns` accepts
  `metaAdAccountId` and `metaPageIds`; new read-only `GET /partner/campaigns/options` (the form's choices).
- `api/src/modules/leads.ts`: the office campaign form is guarded and runs in one transaction.
- `api/src/modules/meta_sync.ts`: `takeMetaLead` sets `meta_ad_account_id` with the rest of the attribution.

### Roles (`agencyCan`)

| Action | Company sign-in / manager | Media buyer |
|---|---|---|
| View connection, assets, campaigns, reports, jobs; import (read) Meta campaigns; run a sync | ✓ | ✓ |
| Connect / reconnect / disconnect / discover; select pages and ad accounts; declare a portfolio | ✓ | — |
| Associate / dissociate a Meta campaign with a VALUNIVO campaign | ✓ | — |

### API (agency: `/partner/meta-ads/…`, the company comes from the session, never from the request)

| Route | |
|---|---|
| `GET connection`, `POST connection/start`, `POST connection/check`, `POST connection/disconnect` | OAuth and health (unchanged; no policy any more) |
| `POST discover` | read businesses, ad accounts and pages from Meta |
| `GET assets` | portfolios (with the office's verification), Value pages (reachable / selected), assets with `relation`, `selected`, `selectable`, and for ad accounts `selectedElsewhere` (the other agency is never named) |
| `POST portfolios {businessId}` | declare a portfolio as the agency's own (refused if it holds a Value page) |
| `PUT pages {assetIds}` | the selected Value pages (replaces the selection; subscribes newly selected pages to `leadgen`) |
| `POST ad-accounts/:id/select`, `…/deselect` | select / stop using an ad account; `409 ad_account_in_use` + conflict when another agency selected it |
| `GET accounts/:id/remote-campaigns` | the Meta campaigns of a selected account (nothing stored) |
| `POST import {adAccountId, metaCampaignIds?, leadCampaignId?}` | read them in; with `leadCampaignId`, associate each (result per campaign) |
| `PATCH campaigns/:id/link {leadCampaignId \| null}` | associate / dissociate (checks: current record, selected ad account, VALUNIVO campaign active and the agency's own, ad account and page match; another owner's mapping → `409 lead_mapping_conflict` + conflict) |
| `POST sync`, `GET jobs` | the agency's own pass now, and its history |
| `GET campaigns[?leadCampaignId&adAccountId&linked]`, `GET campaigns/:id` | the read-only summary (below) |
| `GET reports` | campaign level: Meta figures, CRM figures and calculated figures, kept apart |

`/partner/campaigns` (the agency's VALUNIVO campaigns, 098) also takes `metaAdAccountId` (one of its selected ad
accounts) and `metaPageIds` (its selected Value pages). The ad account or pages cannot be changed while an associated
Meta campaign does not match them (`409 associated_mismatch`).

`GET /partner/campaigns/options` (read only) gives the form its choices:
- the active projects and channels (existing records only — the form never creates one);
- when 124 is installed, the ad accounts and Value pages **this** company selected.

Nothing of another company is listed.

Office (`leads.config`):
- `GET|POST /integrations/meta/brand-pages` and `PATCH /integrations/meta/brand-pages/:pageId` (deactivating a page ends
  every agency's selection of it);
- `GET /integrations/meta/portfolios[?status]` and `POST /integrations/meta/portfolios/:id/decide {verified|rejected, note}`;
- `GET /integrations/meta/campaign-report[?companyId&projectId&current=false]`;
- `GET /integrations/meta/ownership-conflicts` and `POST …/:id/resolve` with `acknowledged`,
  `lead_mapping_transferred` (future leads only) or `ad_account_reassigned` (a reason is required; the holder's
  selection ends with `office_decision` and the claimant's begins; leads, campaigns and associations of both stay);
- `GET /integrations/meta/reconciliation`;
- `GET /marketing-companies/:id/meta`, which also includes the campaign summaries;
- `POST /integrations/meta/agency-sync/run` (scheduler, `X-Backup-Token`).

Removed (404 now): `POST/PUT /partner/meta-ads/campaigns[/:id]`, `PUT creatives/:id/image`,
`POST campaigns/:id/submit|approve|reject|publish`, `POST :level/:id/status`, `PATCH :level/:id/live`, `PATCH policy`,
`GET projects`, and `PUT projects/:projectId/assets`.

### The campaign summary

```
adAccount {externalId, name, currency}   pages [page ids its ad sets promote]
status {metaStatus, effectiveStatus, running: true|false|null}
linkedCampaign {id, name, active, project {id,name}, channel {id,name}}
budget {currency, level: campaign|ad_set|null, daily {minor, amount}, lifetime {minor, amount}, adSets [...]}
spend {byCurrency [{currency, amount, daysReported}], from, through, complete}
start {at, basis: meta_start_time|observed}   createdOnMeta   scheduledStop
stop {at, basis: meta_stop_time|observed, status} | null   runs [...]
operating {ms, days, approximate, running}
leads {count, lastAt, attributedElsewhere, checkpoint}
```

Rules for this summary:

- **Budget.** VALUNIVO reads budgets and never sets them. `amount = minor / 100`, except for Meta's zero-decimal
  currencies (only EGP and USD were checked).
- **Spend.**
  - It is what Meta Insights reported, per complete day, at campaign level.
  - A day with impressions or spend missing is not counted as complete.
  - `complete` means that the fully read range starts on or before the start day and reaches yesterday, or the stop
    day if earlier.
- **Start.** Meta's `start_time`. Only when Meta did not give one is the first observed start shown, marked `observed`.
- **Stop and operating duration.**
  - A period closes with `meta_stop_time` only when the campaign is still ACTIVE on Meta and its `stop_time` has
    passed (it ended by its schedule).
  - A pause in Ads Manager gives no timestamp, so the stop is the time VALUNIVO first saw it stopped, marked `observed`.
    This is accurate to the sync interval.
  - Statuses that say nothing about delivery (`IN_PROCESS`, `WITH_ISSUES`, anything new) change nothing.
  - A campaign first seen already paused has no known period, so its operating duration is `null`, never 0.
  - `approximate` is true when any boundary was observed rather than given by Meta.

### Synchronisation (per agency, its own token)

Order: new campaigns on the selected accounts → each held campaign → leads → spend.

- **Each held campaign** is read for status, budgets, start / stop and running periods. The ad sets and ads of an
  *associated* campaign are re-read every pass.
- **Leads.** For each associated campaign, VALUNIVO reads the leads of each of its ads since `leads_synced_at − 1 h`
  (the first pass reads 90 days). It runs `takeMetaLead`:
  - a Meta lead is taken once;
  - the same phone on the same campaign on the same day is taken once;
  - the attribution is set once;
  - the VALUNIVO campaign's project, channel and distribution are applied.
- **The lead checkpoint** moves only when every page of every ad was read and every lead was processed. A lead Meta
  sent without a phone is reported and counts as processed. A Meta error, the time budget, a storage error, or ads that
  could not be refreshed leave the checkpoint, so the window is read again.
- **Webhook.** Leads also arrive in real time through the page webhook, read with any page token that can read them.
  The webhook and the pull deduplicate on the Meta lead id.
- **Scheduler.** It claims each connection for a few minutes, so one pass runs per agency.
- **Isolation.** One agency's failure never stops another's, and no agency's data is read with another agency's token
  or with the office token.

## Ownership and access rules

- A Value page is `brand`. Neither an agency's portfolio declaration nor Meta's access makes it the agency's. A portfolio
  holding a Value page cannot be declared or verified as an agency's.
- `owned` requires a portfolio the **office** verified. Meta access (client accounts, a person's role, membership of a
  client's portfolio) is `access`.
- An agency cannot claim another company's ad account because Meta grants it access. Selection is one company per
  account, decided under a per-account lock. A second request is refused and recorded, and only the office reassigns.
- A selection ends when:
  - the agency deselects;
  - a complete discovery shows Meta withdrew access (`access_removed`);
  - the agency disconnects, its person deauthorises, or a data-deletion request arrives;
  - or the office decides.
- A selection does not end when a token expires, a Meta request fails, or a discovery pass is incomplete. Records,
  leads and audit stay in every case.
- One Meta campaign feeds one VALUNIVO campaign (enforced by the database for every writer). An agency moves only its
  own mapping. The office's or another agency's mapping is moved only by an office decision.
- A changed association routes only **future** leads. Leads already received keep their campaign and attribution
  (092 trigger).
- Tenant isolation: every agency query carries the session's company id. Another company's id answers 404 / 400.

## Deploying (staged; nothing is reassigned)

1. Deploy the code. Without 124, every agency route answers `meta_agency_not_installed`, and the older routes work as
   before.
2. Run `db-migrate.yml` (owner approval). 124 applies:
   - existing ad-account holders keep their account as **selected**;
   - brand pages that an agency had assigned to a project stay selected;
   - the office's connected pages become the initial Value page list.
3. **Rerun `db/roles/valunivo_app_least_privilege.sql`**. It now *revokes* `DELETE` on `meta_project_assets` and
   `meta_ad_sets`, which the API no longer deletes from.
4. The office reviews `brand-pages` and `portfolios`, then `reconciliation`, which lists Meta ids mapped twice from
   before 124.

### Rollback of 124 (owner approval only)

Before dropping anything, the rollback copies what only 124 holds into tables that stay:
- `meta_campaign_runs_rollback_124`: the running periods;
- `meta_company_portfolios_rollback_124`: the office's portfolio decisions and notes;
- `meta_brand_pages_rollback_124`: the Value page list;
- `meta_124_columns_rollback_124`: per row, `leads.meta_ad_account_id`, the VALUNIVO campaigns' ad account / pages,
  the selections, and the Meta start / stop / pages of each Meta campaign.

Drop them by hand once they are no longer needed. The live schema loses all of this. What it keeps: leads, campaigns,
mappings, conflicts and audit. Where several agencies now have access to one ad account, the agency that
selected it keeps 122's claim and the others become `UNAVAILABLE` (122's meaning: claimed elsewhere). No row is deleted.
The widened CHECKs (`release_reason`, conflict `resolution`) are left wide, so rows written under 124 stay valid.

```sql
BEGIN;
-- keep what only 124 holds (R2-8: a rollback must not silently discard decisions or history)
CREATE TABLE IF NOT EXISTS meta_campaign_runs_rollback_124 AS SELECT * FROM meta_campaign_runs;
CREATE TABLE IF NOT EXISTS meta_company_portfolios_rollback_124 AS SELECT * FROM meta_company_portfolios;
CREATE TABLE IF NOT EXISTS meta_brand_pages_rollback_124 AS SELECT * FROM meta_brand_pages;
CREATE TABLE IF NOT EXISTS meta_124_columns_rollback_124 AS
  SELECT 'leads' AS tbl, id::text AS row_id, jsonb_build_object('meta_ad_account_id', meta_ad_account_id) AS data FROM leads WHERE meta_ad_account_id IS NOT NULL
  UNION ALL SELECT 'lead_campaigns', id::text, jsonb_build_object('meta_ad_account_id', meta_ad_account_id, 'meta_page_ids', meta_page_ids) FROM lead_campaigns
    WHERE meta_ad_account_id IS NOT NULL OR cardinality(meta_page_ids) > 0
  UNION ALL SELECT 'meta_assets', id::text, jsonb_build_object('selected', selected, 'selected_at', selected_at, 'selected_by_user', selected_by_user) FROM meta_assets
    WHERE selected OR selected_at IS NOT NULL
  UNION ALL SELECT 'meta_ad_campaigns', id::text, jsonb_build_object('meta_start_time', meta_start_time, 'meta_stop_time', meta_stop_time, 'page_ids', page_ids,
      'leads_synced_at', leads_synced_at, 'insights_from', insights_from, 'insights_through', insights_through) FROM meta_ad_campaigns;
DROP TRIGGER IF EXISTS lead_campaigns_meta_campaign_unique ON lead_campaigns;
DROP FUNCTION IF EXISTS lead_campaigns_meta_campaign_unique();
CREATE OR REPLACE FUNCTION leads_attribution_once() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.attribution_source IS NOT NULL AND (
       NEW.attribution_source IS DISTINCT FROM OLD.attribution_source OR NEW.attributed_at IS DISTINCT FROM OLD.attributed_at
    OR NEW.attributed_company_id IS DISTINCT FROM OLD.attributed_company_id OR NEW.meta_page_id IS DISTINCT FROM OLD.meta_page_id
    OR NEW.meta_form_id IS DISTINCT FROM OLD.meta_form_id OR NEW.meta_campaign_id IS DISTINCT FROM OLD.meta_campaign_id
    OR NEW.meta_adset_id IS DISTINCT FROM OLD.meta_adset_id OR NEW.meta_ad_id IS DISTINCT FROM OLD.meta_ad_id) THEN
    IF NOT (NEW.attributed_company_id IS NULL AND OLD.attributed_company_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM marketing_companies WHERE id = OLD.attributed_company_id)
        AND NEW.attribution_source IS NOT DISTINCT FROM OLD.attribution_source AND NEW.attributed_at IS NOT DISTINCT FROM OLD.attributed_at
        AND NEW.meta_page_id IS NOT DISTINCT FROM OLD.meta_page_id AND NEW.meta_form_id IS NOT DISTINCT FROM OLD.meta_form_id
        AND NEW.meta_campaign_id IS NOT DISTINCT FROM OLD.meta_campaign_id AND NEW.meta_adset_id IS NOT DISTINCT FROM OLD.meta_adset_id
        AND NEW.meta_ad_id IS NOT DISTINCT FROM OLD.meta_ad_id) THEN
      RAISE EXCEPTION 'a lead''s attribution is set once and never rewritten' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$;
ALTER TABLE leads DROP CONSTRAINT IF EXISTS leads_meta_ad_account, DROP COLUMN IF EXISTS meta_ad_account_id;
DROP TABLE IF EXISTS meta_campaign_runs;
ALTER TABLE meta_ad_campaigns DROP COLUMN IF EXISTS meta_start_time, DROP COLUMN IF EXISTS meta_stop_time, DROP COLUMN IF EXISTS page_ids,
  DROP COLUMN IF EXISTS leads_synced_at, DROP COLUMN IF EXISTS insights_through, DROP COLUMN IF EXISTS insights_from,
  DROP COLUMN IF EXISTS lifecycle_checked_at;
ALTER TABLE lead_campaigns DROP CONSTRAINT IF EXISTS lead_campaigns_meta_ad_account, DROP COLUMN IF EXISTS meta_ad_account_id,
  DROP COLUMN IF EXISTS meta_page_ids;
UPDATE meta_assets a SET access = 'UNAVAILABLE'
 WHERE a.kind = 'ad_account' AND a.access IN ('OWNED', 'AGENCY_ACCESS')
   AND EXISTS (SELECT 1 FROM meta_assets o WHERE o.kind = 'ad_account' AND o.external_id = a.external_id AND o.id <> a.id
     AND o.access IN ('OWNED', 'AGENCY_ACCESS')
     AND ((o.selected AND NOT a.selected) OR (o.selected = a.selected AND (o.first_seen_at, o.id) < (a.first_seen_at, a.id))));
DROP INDEX IF EXISTS meta_assets_ad_account_selected;
CREATE UNIQUE INDEX meta_assets_ad_account_claim ON meta_assets (external_id) WHERE kind = 'ad_account' AND access IN ('OWNED', 'AGENCY_ACCESS');
ALTER TABLE meta_assets DROP COLUMN IF EXISTS selected_by_user, DROP COLUMN IF EXISTS selected_at, DROP COLUMN IF EXISTS selected;
DROP TABLE IF EXISTS meta_company_portfolios, meta_brand_pages;
DELETE FROM schema_migrations WHERE name = '124_meta_read_sync_scope.sql';
COMMIT;
```

Then deploy the previous build. The code before 124 needs 122's claim index; the code after 124 refuses to run
without 124 (`meta_agency_not_installed`). Re-applying 124 afterwards is safe: the migration is idempotent, and it was
checked by applying it, rolling it back and applying it again.

The check is `api/test/review/meta-124-migration-check.ts` (run it by hand against a scratch PostgreSQL; it creates
and drops its own databases). It:
- applies all migrations to a fresh database, re-runs 124, and finds no `bytea` column on a `meta*` table;
- applies 124 to a 123-state database with data, and checks that:
  - the holder's account is selected, another company's UNAVAILABLE row is not, and a project page is selected;
  - the brand pages are seeded from the office pages;
  - existing campaign rows are unchanged;
  - an id mapped twice before 124 is left alone, and a new duplicate is refused;
- runs the rollback SQL above, taken from this file: the 122 claim index is restored and the selecting company keeps the
  account; the records are kept, and the `_rollback_124` copies hold the brand pages, selections and campaign columns;
- re-applies 124.

Earlier rollbacks: 123, then 122 (see git history of this file at commit 8574fa8). Run the 124 rollback first.

## Flutter (app/)

- `lib/jph/pages/partner/meta_ads_page.dart` («إعلانات Meta», the agency), rewritten:
  - **الربط**: connect / check / discover / disconnect, plus a fixed note that VALUNIVO does not publish or manage ads.
  - **الصفحات والحسابات**: select Value pages, select / deselect ad accounts (their relation is shown: Value page /
    owned / access only), and declare a portfolio.
  - **الحملات**: «اربط حملات من Ads Manager» (account → its Meta campaigns → link to a VALUNIVO campaign, with the
    result per campaign), and sync. Each campaign shows a read-only summary: status, the linked campaign with its
    project and channel, budgets, spend with its period, start with its basis, stop, periods, operating days and leads.
    The only change it allows is which VALUNIVO campaign the Meta campaign feeds.
  - **التقارير**: unchanged.
  - Removed: the approval-policy selector, the campaign builder, submit / approve / reject / publish, the budget and
    status buttons, and the creative image upload.
- `lib/jph/pages/leads/leads_integrations.dart`:
  - the agency's campaign form now chooses an existing project and channel, and its ad account and Value pages, from
    `/partner/campaigns/options`;
  - for an agency, the «حملات Meta» button only shows the links and opens «إعلانات Meta» (typing a Meta id was the
    office's tool; the server refuses an agency's unheld id anyway);
  - the office gets a «Meta للشركات» button.
- `lib/jph/pages/leads/meta_agencies_office_page.dart` (new, office): Value pages (add / stop), portfolios (verify /
  reject), disputes (acknowledge / give the ad account / move future leads — with a reason), and every agency's campaigns
  (read only).
- `flutter analyze`: no errors. In the touched files the only finding is the unused `_campaignPicker`, which was already
  on main. `test/lead_page_layout_test.dart` passes. No widget test exercises the new screens, and English translations
  of the new strings were not added (they show in Arabic).

## Security

- Tokens:
  - sealed with AES-256-GCM (`SECRETS_KEY`);
  - never returned to a client (Flutter receives no token), never logged, never in the audit log;
  - Meta errors are redacted (`safeMetaError`).
- Every agency call uses the agency's own token. The office token is never used for an agency, and an agency token is
  never used for the office.
- All authorisation is server-side. The company always comes from the session, so another company's id gains nothing
  (404 / 400). The other company is never named in a refusal.
- OAuth state: HMAC-signed and single use, with a hashed nonce bound to the company and the person, valid 10 minutes.
  If a required permission is missing, nothing is kept.
- Every decision is audited as `meta_agency.*`: selections, association, portfolio, brand page, conflict resolution.

## Meta permissions and configuration (UNVERIFIED against Meta)

- The requested scopes are unchanged (`lib/meta-oauth.ts`, shared with the office connection):
  `pages_show_list`, `pages_read_engagement`, `pages_manage_metadata` (webhook subscription), `pages_manage_ads`,
  `leads_retrieval`, `ads_management`, `business_management` (optional) and `ads_read` (Insights).
- The read-only scope may need fewer: `ads_read` for campaigns and Insights, plus the lead permissions. Removing
  `ads_management` was **not** done, because it was not verified whether Meta's ad-level `/{ad-id}/leads` read works
  without it. Check this during App Review.
- The app needs Advanced Access for these permissions, Business Verification, and Live mode.
- Each Value page must give the agency's business **Partner access with leads access**, so that the page token can read
  leads and the page can be subscribed to `leadgen`.
- **Graph API version not verified**: the default is `v25.0`, overridable with `META_GRAPH_VERSION`.
- A real end-to-end check with a test business, a test ad account and a test lead form is required before enabling
  this for agencies (see below).

## Tests (2026-12-12, local PostgreSQL 16 — all Meta behaviour is a FAKE)

- `npx tsc --noEmit`: clean.
- `api/test/review/meta-124-migration-check.ts`: passed (fresh / existing / rollback / re-apply, see «Rollback of 124»).
- `api/test/review/meta-ownership-probes-124.ts`: 13/13 on 3 runs. These are the §21 probes, same scenarios, with
  124's selection step; see the review's §22.
- `api/test/meta-agency-unit.test.ts`: 9/9 (pure rules).
- `api/test/meta-agency-workflow.test.ts`: 23/23 with **mocked Meta**. It covers the 15 required scenarios, plus OAuth
  hardening, concurrency, access withdrawal, deleted campaigns, token lifecycle, deauthorisation / data deletion,
  disconnect, the office view and the reconciliation. It also asserts that the only requests VALUNIVO sent to Meta that
  were not reads were the `leadgen` page subscriptions and the disconnect.
- The full suite (`npm test`) passes, both normally and as the least-privilege role. For exact figures see
  `MULTI_AGENCY_META_REVIEW.md` §22.
- Retired: `meta-agency.test.ts` and `meta-agency-ownership.test.ts` (the builder / publishing / auto-displacement
  model). The cases that still apply were ported to the workflow test.
- **Real Meta: not tested.** No credentials or test assets were available. The complete business workflow is verified
  against a simulated Meta only.

## Known limitations

- Running periods come from observations every sync interval. Pauses and resumptions done in Ads Manager are
  accurate to the interval and are marked `observed`. Meta's campaign activity log could give exact times; it was not
  used because it was not verified.
- Spend is per day in the ad account's time zone. The coverage check compares it with UTC days, so it can be off by one
  day near midnight.
- Budget conversion beyond EGP / USD is unverified; the raw minor value is always returned.
- The agency's ad-account selection is per account, not per campaign. A Meta campaign of a client account that two
  agencies both use cannot be split between them.
- Meta campaign ids mapped twice before 124 are not changed by the migration; the reconciliation report lists them.
- The office's own Meta connection (`integrations`, `meta_pages`, `meta_seen_campaigns`, `meta_insights_daily`) works as
  before alongside the agencies'.
