# VALUNIVO — Independent Review of the Multi-Agency Meta Integration

Reviewed: branch `claude/multi-agency-meta`, commit `f675bcaf96d7ff1338790b6464865e39bf276715`, against `main`
(`d4a5323`). Review date: 2026-12-12. Read-only review: no implementation file was changed. This document is the only
file written.

**Recommendation for `f675bca`: NO-GO** (merge blocked by two HIGH findings, F-1 and F-2; the fixes are small and listed in
§17). Production readiness is a separate and further-off question (§18): nothing here has been run against the real Meta API.

> **Status update (2026-12-12, after the review):** F-1 and F-2 were remediated on the same branch in a separate commit
> (migration 123 plus code and tests; F-7 and F-12 were fixed with them). See §20. The findings below are kept exactly as
> reviewed against `f675bca`. Whether the remediation is sufficient is for the next independent review to confirm.

---

## 1. Executive summary

The branch adds a separate Meta connection for each marketing company. It covers OAuth, asset discovery, assigning assets
to projects, a campaign builder with an approval flow, publishing, importing, live edits, a sync of leads and insights,
and reports. Tenant isolation on the `/partner/meta-ads/*` routes is sound: every query filters by the session's
`company_id`, a company id sent in a request is ignored, and tokens are sealed at rest and never returned. The office's
Meta token is never used for a marketing company's publish, import or sync. The new tables have no binary columns: ad
images go to R2 and are sent to Meta only in transit.

Two defects change **who receives leads** without anyone deciding it, and both are merge-blocking:

- **F-1 (HIGH)** — when a company publishes or imports a campaign, `linkLeadCampaign` removes that Meta campaign id from
  every *other* CRM campaign: the office's and other companies' too. Future leads for that Meta campaign then go to the
  company. This contradicts "never silently reassign".
- **F-2 (HIGH)** — an ad account belongs to whichever company discovers it first. There is no preference for the
  business that owns it. The claim is not released on disconnect, deauthorization or token expiry. Imported Meta
  campaigns follow the same first-come rule. A company with agency access can lock out the real owner indefinitely.

There are eight MEDIUM findings, mostly on robustness: the sync checkpoint is shared with the office, the ad-image files
are not tracked by R2 file tracking, the outcome after activation is unknown, there is a discovery race, and pages are
misclassified as OWNED. Every Meta request shape is **UNVERIFIED**: Meta's documentation could not be reached from this
environment, and no authorized Meta test was performed.

## 2. Scope & commit verification (executed)

| Check | Result |
|---|---|
| Current branch | `claude/multi-agency-meta` |
| HEAD | `f675bca…` = `origin/claude/multi-agency-meta` |
| Working tree | clean before this document |
| `origin/main` | `d4a5323` = merge-base (the branch is one commit ahead, nothing to rebase) |
| Diff vs main | 18 files, +4253 / −22 |

Files read in full: `db/migrations/122_multi_agency_meta.sql`, `api/src/lib/meta-agency.ts`,
`api/src/modules/meta_agency.ts` (all 1451 lines). Diffs read: `integrations.ts`, `meta_deletion.ts`, `data-reset.ts`,
`meta-oauth.ts`, `app.ts`, `meta-sync.yml`, role script, ops script, test helpers. Also traced: `meta_sync.ts`
(`takeMetaLead`, `syncMeta`), `lib/files.ts` (`storeFile`, `readFileBytes`, `fileHealth`), `091_r2_file_objects.sql`
(file reference triggers). Flutter: `meta_ads_page.dart` and the `partner_profile.dart` entry. These were checked by
static analysis only.

## 3. Architecture (as implemented, verified from the code)

- **Connection**: one `meta_connections` row per company. It holds a sealed long-lived user token, scopes, an expiry
  and `meta_user_hash`. OAuth reuses the office callback URL. The signed `state` carries a company actor
  (`parseCompanyActor`) and a single-use nonce (`meta_oauth_states`) (integrations.ts callback → `companyOAuthCallback`,
  meta_agency.ts:231–299).
- **Assets**: `meta_assets` has a row per company and Meta id (ad_account / page / instagram), with an `access` value
  (OWNED, AGENCY_ACCESS, PENDING, UNAVAILABLE, REVOKED). A partial unique index allows one claiming company per ad account.
- **Projects**: `meta_project_assets` (company, project, asset).
- **Campaigns**: `meta_ad_campaigns` → `meta_ad_sets` → `meta_ads` → `meta_ad_creatives`, with a `lifecycle` state
  machine. Meta ids are globally unique.
- **Leads**: unchanged routing in `takeMetaLead`. A lead goes to the CRM campaign whose `meta_campaign_ids` holds the
  lead's Meta campaign id, and is attributed once to that CRM campaign's `marketing_company_id`. Company publishing and
  importing write into `lead_campaigns.meta_campaign_ids` (`linkLeadCampaign`).
- **Sync**: `POST /integrations/meta/agency-sync/run`, called by `meta-sync.yml`. For each due company it syncs
  campaigns, then leads, then insights, using only that company's token.
- **Dormant until 122 is applied**: `agencyInstalled()` turns every new route into "not installed" until then.

## 4. Tenant isolation

Verified by inspection:
- `who(req)` → `authenticatePartner`. The company id comes from the session only. Every `SELECT/UPDATE/DELETE` in
  `/partner/meta-ads/*` carries `company_id = p.companyId`, including `mine()` (1019–1024), `asset()`, `leadCampaign()`,
  the status and live routes (1248, 1280), the creative image route (1167) and reports (1340–1353).
- `project()` accepts any active commission project. Projects are global by design. The project–asset link is checked
  per company (1067–1072).
- Child rows (`meta_ad_sets.company_id` etc.) are **not** constrained by the database to equal the parent's
  `company_id`. The application keeps them equal (F-13, LOW).
- Tests: `meta-agency.test.ts` covers cross-company reads and writes, and a company id in the body being ignored. All 17
  tests pass (fake Graph).
- **Cross-tenant effect found**: F-1. A company action changes the office's and other companies' `lead_campaigns`.

## 5. OAuth & token security

Verified:
- The nonce is consumed atomically (237–239). On callback the company, user and role are checked again. `debug_token`
  confirms the token belongs to this app. If a required scope is missing, nothing is saved.
- Tokens are stored sealed (`seal`). `GET /partner/meta-ads/connection` returns no token. Errors go through
  `safeMetaError`. The test asserts that the scheduled-run response contains no token.
- **The office token is never a fallback**: `companyToken` (49–57) reads only `meta_connections`. Publish, import,
  `syncCompany*` and the live routes use `tokenOr409(p)`, which is the company token. The one place where an office
  credential touches company data is the webhook (integrations.ts), which tries the office page token first for any
  page. That only *reads* a lead whose routing is decided by `takeMetaLead`, so attribution is unaffected. The office
  `syncMeta` also reads the company's Meta campaigns with the office token (F-5).
- Deauthorize and data deletion: `forgetCompanyMetaUser` nulls the token and page tokens and marks the connection
  revoked. Disconnect does the same, plus `DELETE me/permissions` as a best effort. **Neither releases the ad-account
  claims** (F-2).
- Reconnecting as a different Meta user clears the page tokens (287–289). If discovery then fails (297), the earlier
  identity's asset rows stay usable until the next discovery (F-15, LOW).
- `META_GRAPH_VERSION` defaults to `v25.0`: **UNVERIFIED**.

## 6. Meta ownership & asset permissions

- `discoverAssets` (135–223): `me/adaccounts` marks an account OWNED when it has no business or belongs to one of the
  person's businesses, and AGENCY_ACCESS otherwise. The rule for confirmed business ownership is reasonable but
  UNVERIFIED against real responses.
- Pages found under `me/accounts` default to **OWNED** (173, 176) unless business data said otherwise. A client page
  that the agency employee administers personally is shown as OWNED (F-8).
- The ad-account claim is first-come (191–196), with no ownership priority and no release (F-2). The lock is per company
  (181), so two companies discovering at once collide on the unique index (F-7).
- `usableForAds` (ADVERTISE/MANAGE tasks, or none reported) and `accountUsable` (status 1/3/7/8/9/201) are
  UNVERIFIED as Meta semantics.

## 7. Campaign lifecycle & Meta API correctness

Verified in code:
- Drafts can be edited only while `origin = 'valunivo'`, the lifecycle is DRAFT/REJECTED/ERROR and `meta_campaign_id`
  is null (1155). An edit resets the lifecycle to DRAFT. Publish accepts only APPROVED, ERROR with `decided_at`, or a
  stale PUBLISHING (366–370). An edited campaign is DRAFT, so **the approval cannot be bypassed**.
- Two-person approval applies only to `approval_required` and only when the submitter is a media buyer. Owner or
  manager submissions become APPROVED immediately (1196). This matches the role design; it is a product decision, not a
  defect.
- Publishing creates everything PAUSED, then activates ads → ad sets → campaign (466–470). A failure or a lost answer
  during activation marks the campaign ERROR, although Meta may already be serving it (F-6).
- A retry looks objects up by name (`existing`, 348–355, `EQUAL` filter, created since the start minus 60 s) only on
  attempt > 1. On the first attempt a lost answer cannot cause a duplicate until the retry, and the retry relies on the
  name filter and read-after-write. **UNVERIFIED**.
- `outcomeUnknown` (lib 470–473) treats any error that has a Meta code as a definite outcome, including Meta's
  transient codes 1 and 2 (F-9, LOW; informational only, it does not change behaviour).
- Editing a draft deletes and re-creates its ad sets and ads (1110). Earlier creatives that are no longer named stay as
  orphan rows (F-14, LOW).

UNVERIFIED Meta request shapes (the fake Graph accepts whatever is sent):
1. `special_ad_categories: ['HOUSING']` without `special_ad_category_country`. The builder defaults to HOUSING, and Meta
   is believed to require the country field for special categories. Likely rejected → **must be verified before
   production**.
2. `is_adset_budget_sharing_enabled: false` when there is no campaign budget.
3. `destination_type` values ON_AD / WEBSITE / ON_POST / WHATSAPP, and the field being left out for AWARENESS.
4. The `filtering` `EQUAL` operator on `name` for campaigns, ad sets, ads and creatives.
5. `instagram_user_id` in `object_story_spec` (versus `instagram_actor_id`).
6. A lead ad's link defaulting to `https://www.facebook.com/{pageId}`, and the CTA carrying `lead_gen_form_id`.
7. Uploading `adimages` as base64 `bytes`.
8. Reading `{ad}/leads` with a user token. Field sets for insights.
9. Graph `v25.0`.

## 8. CRM / lead attribution

- `takeMetaLead` is unchanged. Attribution is set once (`attribution_source IS NULL`). Dedup by `meta_lead_id` plus an
  advisory lock is unchanged.
- **F-1**: `linkLeadCampaign` (495) runs
  `UPDATE lead_campaigns SET meta_campaign_ids = array_remove(...) WHERE $2 = ANY(meta_campaign_ids) AND id <> $1`
  with **no company filter**. It is called from publish (478), import (551) and link (1319). The `/link` route's own
  removal (1316) *is* company-scoped, which shows the intent.
- Shared checkpoint: `lead_campaigns.meta_synced_at` is advanced both by the office `syncMeta` (meta_sync.ts:176, for
  every active CRM campaign, the company-linked ones included) and by `syncCompany` (738). The office pass swallows
  failures reading `${mc}/ads` with the office token (meta_sync.ts `catch {}` in step 2), so it can mark a company
  campaign as synced when it read nothing. The company pass then starts from that later checkpoint (641) (F-4).
- Reports keep Meta figures, CRM figures and calculated figures apart. A figure Meta did not report stays null. Reach is
  not summed over days. (`cpm` was fixed before this review.)
- Reconciliation (`GET /integrations/meta/reconciliation`) is read-only and flags owner mismatches. It does **not**
  prevent F-1. It would only show the change after the fact, if the old mapping were still visible. Once F-1 removes the
  id from the office row, the old owner disappears from the report.

## 9. Migration 122 (production change)

Executed:
- All of `db/migrations` was applied to a fresh database with the repo's runner (`migrate-core.ts`), and 122 was then
  re-run on top: **it re-runs cleanly (idempotent)**.
- `information_schema` check: **no `bytea` column on any `meta*` table**.
- `release-migrations.test.ts` (part of the full suite) passes with 122 included.

Inspected:
- Additive only: new tables, `ADD COLUMN IF NOT EXISTS` with constant defaults (no table rewrite on PG ≥ 11), and CHECK
  constraints (each is validated by one scan of its table; `marketing_companies` and `lead_campaigns` are small).
- Line 11 comment: `Rollback: db/proposed/122_rollback.sql`. **That file does not exist.** The rollback SQL is in
  `docs/MULTI_AGENCY_META.md` (F-12, LOW, documentation).
- `meta_ad_campaigns.ad_account_id` and the creatives' asset FKs have no `ON DELETE`, while `meta_assets` cascades from
  `meta_connections`. Deleting a connection row (nothing in the code does) would fail while campaigns exist. This is
  safe but undocumented.
- `image_file_id uuid` has no FK and no 091 reference trigger (F-3).
- Applied only through the manual, approved `db-migrate.yml` (main only). The code tolerates 122 being absent.

## 10. R2 / binary storage compliance

Verified:
- `PUT /partner/meta-ads/creatives/:id/image` (1164–1186) refuses with 409 when R2 is not configured (1170, 1178).
  `storeFile` writes the bytes to R2 only. The database row holds metadata only: file id, MIME, size, sha256. **No
  bytes in PostgreSQL. No bytea fallback on this path.**
- Base64 appears only in transit: the upload request body, and the `adimages` request to Meta (bytes read from R2 by
  `readFileBytes(db, null, fileId)`).
- **F-3 (MEDIUM)**: the image is stored under category `marketing_company_file`, but `meta_ad_creatives.image_file_id`
  is not registered with 091's reference tracking (`file_ref_sync` trigger, `file_is_referenced`). So
  `file_objects.ref_count` stays 0. After an hour, `fileHealth` counts every ad image as `never_linked` and raises the
  storage alert. Replaced images are never released. Any future purge of never-linked files would remove images that
  creatives still reference. This does not break the no-bytes rule, but it bypasses the R2 file-lifecycle controls.

## 11. Workflow / scheduled sync

- `meta-sync.yml`: one extra `knock /integrations/meta/agency-sync/run`. The YAML parses (executed). Before 122 the
  server answers `{ran:false, reason:'not_installed'}`, which `knock` accepts. The `errors` array turns the run red.
  The endpoint accepts the backup token or an office `leads.config` user only.
- `runAgencySync`: at most 20 companies per run, a per-company claim (`sync_claimed_at`), and a shared time budget.
  One company's failure does not stop the others. Each company is read with its own token only.
- F-4 (shared checkpoint) and F-5 (the office sync also spends its budget, and the office token, on company campaigns)
  apply here.

## 12. Flutter / UI

Inspected only (no build, no run on a device):
- `flutter analyze lib/jph/pages/partner/` (Flutter 3.38.10): **No issues found** (executed).
- The page uses the partner API (`/partner/` paths). No token is ever received. Permission checks are server-side; the
  entry point is shown to all partner roles and the server answers 403.
- The builder makes one ad set with one ad. HOUSING is selected by default (see UNVERIFIED item 1). Budgets are entered
  ×100 as minor units. Reports show null as "—".
- Not verified: the UX of revoked or UNAVAILABLE assets, error states on real devices, RTL layout at runtime.

## 13. Regression review

- Office flow: `integrations.ts` routes the callback to the company path only when `state` parses as a company actor.
  Office state is still a uuid, so the office path is unchanged. Webhook: the office page token is still tried first.
  Pages held by a company are now also processed (new behaviour, and intended). `forgetMetaUser` and the deletion
  request now also clear company connections.
- `data-reset.ts`: when present, the 122 tables are emptied together with the rest of the reset. The tests are updated.
- Least-privilege role script: DELETE is granted on `meta_project_assets` and `meta_ad_sets` only. Everything else is
  as the generic grants give.
- Full suite unchanged apart from the 26 new tests. The baseline before the branch was 1053 tests / 1050 pass.

## 14. Actual test results (executed in this review, 2026-12-12)

| Check | Kind | Result |
|---|---|---|
| `npx tsc --noEmit -p .` (api) | executed | clean |
| `npm test` (api) | executed; fake Meta Graph + fake R2 | 1079 tests: **1076 pass, 0 fail, 3 skipped** |
| Least-privilege run (`TEST_APP_ROLE=1`, CI skip pattern) | executed; restricted DB role | 1078 tests: **1076 pass, 0 fail, 2 skipped** |
| Migration 122 on a fresh DB + re-run | executed (local Postgres 16) | OK, idempotent, 0 bytea |
| `flutter analyze lib/jph/pages/partner/` | executed | No issues found |
| `meta-sync.yml` YAML parse | executed | OK (workflow not run) |
| Flutter build / device run | not executed | — |
| `db-migrate.yml` on production | not executable here | — |
| Real Meta API | **not executed** | — |

All Meta behaviour in the tests comes from a fake Graph keyed by fake tokens, and all R2 behaviour from a fake store.
They prove VALUNIVO's own logic, not Meta's acceptance of the requests.

## 15. Real Meta verification status

**None performed.** `developers.facebook.com` was not reachable from this environment. Graph version, every field and
enum in §7, permission semantics, App Review and Advanced Access (`ads_management`, `ads_read`, `business_management`,
`pages_manage_ads`, `pages_manage_metadata`, `pages_read_engagement`, `pages_show_list`, `leads_retrieval`) and Business
Verification are all **UNVERIFIED**. Nothing in this branch may be described as working with Meta.

## 16. Findings

| ID | Severity | Blocks merge | Confirmed / unverified |
|---|---|---|---|
| F-1 | HIGH | yes | confirmed by code inspection — **remediated, §20** |
| F-2 | HIGH | yes | confirmed by code inspection — **remediated, §20** |
| F-3 | MEDIUM | no (before production) | confirmed by code + 091 inspection |
| F-4 | MEDIUM | no (before production) | confirmed by code inspection |
| F-5 | MEDIUM | no | confirmed by code inspection |
| F-6 | MEDIUM | no (before production) | confirmed by code inspection |
| F-7 | MEDIUM | no | confirmed by code inspection — **remediated with F-2, §20** |
| F-8 | MEDIUM | no | confirmed in code; Meta semantics unverified |
| F-10 | MEDIUM | no (before production) | unverified (Meta) |
| F-11 | MEDIUM | no | confirmed |
| F-9, F-12 … F-16 | LOW | no | confirmed (F-12 comment corrected, §20) |

**F-1 — HIGH — a company action re-routes the office's and other companies' leads**
- Where: `api/src/modules/meta_agency.ts:495` (`linkLeadCampaign`), called from 478 (publish), 551 (import) and 1319
  (link).
- What: `array_remove` runs on every `lead_campaigns` row holding the Meta campaign id, with no
  `marketing_company_id` filter.
- Reproduction: the office CRM campaign `L0` has `meta_campaign_ids = ['X']`. Company A's connection can see the ad
  account that runs X. A imports X with `leadCampaignId = L_A`. Result: `L0.meta_campaign_ids = []`,
  `L_A = ['X']`. The next lead of X goes to `L_A` and is attributed to A.
- Impact: lead ownership, and therefore commission, moves from the office or another agency to A, with no approval and
  no audit on the affected row.
- Fix: scope the removal to `marketing_company_id = $company`. If an office or other-company CRM campaign already holds
  the id, refuse with 409, flag it for reconciliation and leave the routing alone. Add a test for both cases.

**F-2 — HIGH — first-come ad-account claim; no owner priority; never released**
- Where: `meta_agency.ts:181` (per-company lock), `191–196` (claim check); the 122 index `meta_assets_ad_account_claim`;
  disconnect `858–872` and `forgetCompanyMetaUser` `79–88` (asset access unchanged). Import uses the same first-come
  rule through the global unique `meta_campaign_id`.
- Reproduction: agency B has AGENCY_ACCESS to account `act_1`, which agency A owns. B connects first, so B's row is
  AGENCY_ACCESS and A's discovery marks `act_1` UNAVAILABLE for A. B then disconnects or its token expires: B's row
  stays AGENCY_ACCESS, and A still cannot use its own account. B's imported campaigns keep their `meta_campaign_id`, so
  A cannot import them either.
- Impact: an owner can be locked out of its own ad account in VALUNIVO, and campaigns and leads attach to the wrong
  agency. This is the ownership model the specification rules out.
- Fix (minimum): (a) OWNED beats AGENCY_ACCESS; when it does, the other claim is demoted and recorded for the
  administrator. (b) On disconnect, deauthorize or a REVOKED/expired connection, set the company's claiming assets to
  REVOKED so they are released. (c) A transfer of imported campaigns stays an explicit administrator action. Tests for
  each.

**F-3 — MEDIUM — ad images bypass R2 file-reference tracking (091)**
- Where: `meta_agency.ts:1177, 1181`; 122 line 208 (`image_file_id` with no FK and no trigger); `091:186–210,
  420–460`; `lib/files.ts:fileHealth`.
- Impact: storage-health alerts go off for every ad image after an hour (`never_linked`), hiding real problems. Replaced
  images are never released, and future purge tooling could delete images that are still referenced.
- Fix: a dedicated category (for example `meta_ad_image`) registered in 091's `file_is_referenced`, plus a
  `file_ref_sync` trigger on `meta_ad_creatives.image_file_id` (in a new migration), or an equivalent explicit link
  step.

**F-4 — MEDIUM — the office sync advances the company campaigns' lead checkpoint**
- Where: `meta_sync.ts:110–176` (`catch {}` on `${mc}/ads`; checkpoint for all CRM campaigns), `meta_agency.ts:641`.
- Reproduction: company sync fails for a day (expired token). The office sync runs hourly, cannot read the company's
  ads and swallows the error, then sets `meta_synced_at = now` on the company's CRM campaigns. After the company
  reconnects, its sync starts from one hour before that, and the earlier leads are never fetched (unless they came by
  webhook).
- Fix: exclude company-linked CRM campaigns (those with a `meta_ad_campaigns` row) from the office `wanted` set and its
  checkpoint, or give the company sync its own checkpoint column.

**F-5 — MEDIUM — the office sync spends the office token and budget on company campaigns** (same code). The leads still
route correctly. This is a credential and budget separation issue. It is fixed together with F-4.

**F-6 — MEDIUM — activation failure is recorded as ERROR while Meta may be serving the campaign**
- Where: `meta_agency.ts:466–474`, `481–485`.
- Impact: the UI shows ERROR while money is being spent. A retry re-posts ACTIVE (harmless), but nobody is told the
  campaign may be live.
- Fix: on an activation failure, read the effective status back (or mark the state "unknown" and trigger
  `syncCompanyCampaigns`), and show "may be live" in the UI.

**F-7 — MEDIUM — two companies discovering the same ad account at once** — the lock is per company (181). The second
transaction gets a unique violation from `meta_assets_ad_account_claim` and its whole discovery fails (it is reported
in `last_error`). Fix: also take a per-external-id advisory lock (or `ON CONFLICT` handling) for ad-account claims.

**F-8 — MEDIUM — personal page admins are treated as OWNED** (173, 176). Ownership drives the UI and the
reconciliation's expectations. Fix: use the page's `business` field when present. Otherwise mark the page with unknown
ownership rather than OWNED.

**F-10 — MEDIUM (UNVERIFIED Meta) — HOUSING without `special_ad_category_country`** (`meta_agency.ts:398`). The builder
defaults to HOUSING. If Meta requires the country (which is believed, but unverified here), every default campaign fails
at publish. It must be checked against Meta before production, together with the other items in §7.

**F-11 — MEDIUM — insights first insert ignores `dayComplete`** (`meta_agency.ts:662–701`). Only the conflict update is
guarded, so a partial day is stored on first sight and shown as if complete until it is overwritten. Fix: store a
`complete` flag, or skip incomplete days.

**LOW**
- F-9 `outcomeUnknown` treats Meta's transient codes 1 and 2 as definite (lib 470–473). Informational only.
- F-12 `122_multi_agency_meta.sql:11` points to a rollback file that does not exist. The rollback is in
  `docs/MULTI_AGENCY_META.md`. Not changed here, because it is in a migration file and changing it alters the
  migration checksum.
- F-13 Child tables' `company_id` is not enforced by the database to equal the parent's (application-enforced).
- F-14 Editing a draft leaves unreferenced creative rows (1110).
- F-15 Reconnecting as another Meta user when discovery then fails leaves the old identity's assets usable until the
  next discovery (287–297).
- F-16 `existing()` could adopt a same-named object created by hand in the minute before publishing (348–355).
- Test gap: no test covers F-1, F-2, F-4 or F-7.

## 17. Required fixes before merge

1. F-1: scope `linkLeadCampaign` to the company, and refuse or flag when the office or another company holds the id.
   Add tests.
2. F-2: owner priority for ad-account claims, and release of claims on disconnect, deauthorize or revoke. Add tests.

Both are local changes inside `meta_agency.ts`. No schema change is needed for F-1. F-2 needs none if REVOKED is used
for release. Everything else can follow in later work before production.

## 18. Remaining work before production

- F-3 (a new migration for the image category and reference trigger), F-4/F-5, F-6, F-7, F-8, F-10, F-11.
- Verify every item in §7 against current Meta documentation, then run a real authorized test with a sandbox or test ad
  account: connect, discover, publish PAUSED, activate, pause, import, a webhook lead, the lead sync, insights.
- Meta App Review / Advanced Access for the eight permissions, plus Business Verification.
- Apply 122 through `db-migrate.yml`, then re-run the least-privilege role script. Monitor `fileHealth` and
  `meta-sync.yml`.
- A Flutter build and a device check of the Meta Ads page.

## 19. Rollback / recovery

- **Code**: revert the merge commit. Before 122, the new routes are inert (`installed:false`).
- **Schema**: the rollback SQL in `docs/MULTI_AGENCY_META.md` drops only 122's objects (not
  `db/proposed/122_rollback.sql`, as the migration header says). It destroys connections, assets and campaign records,
  so export them first. Campaigns already created on Meta are not affected by a rollback and must be paused on Meta by
  their owners.
- **Lead routing**: once F-1 has run in production, recovery means restoring the removed ids from audit or backup. The
  current code does not record the removed mappings, so they must be reconstructed from the reconciliation report or a
  backup. This is a further reason F-1 must be fixed before any production use.

---

**Recommendation: NO-GO** for merging into `main` as is. Once F-1 and F-2 are fixed and tested, the branch would be
mergeable (code dormant until 122 is applied). Production use additionally requires §18.


## 20. Remediation of F-1 and F-2 (after the review)

Done in one commit on `claude/multi-agency-meta`, after the review commit; `f675bca` was not rewritten. This section
reports what was changed. It does not re-review the result.

### 20.1 Files changed

| File | Change |
|---|---|
| `db/migrations/123_meta_agency_ownership.sql` (new) | Additive. `meta_assets`: `ownership` (business / personal / delegated), `owner_business_id`, `released_at`, `release_reason`. `meta_ad_campaigns`: `superseded_at`, `superseded_by`. Meta-id uniqueness: one *current* holder per Meta campaign; ad sets, creatives and ads unique per company. New table `meta_ownership_conflicts`. |
| `db/migrations/122_multi_agency_meta.sql` | Header comment only: the rollback location (F-12). No SQL change. |
| `api/src/modules/meta_agency.ts` | Discovery records ownership; owner priority; per-account transaction locks; release rules; `linkLeadCampaign` refuses foreign mappings (`MappingConflict`); import supersedes a former holder's record only when that company's claim has ended; publish keeps a Meta-created campaign and reports a refused link; live routes and syncs act only on held accounts; office endpoints `GET /integrations/meta/ownership-conflicts` and `POST …/:id/resolve`; reconciliation shows `openConflicts`; assets API shows `ownership` / `releaseReason`; `agencyInstalled` requires 122 **and** 123. |
| `api/src/lib/meta-agency.ts` | `Sighting.ownership` / `ownerBusinessId`, merged by strength. |
| `api/src/modules/integrations.ts`, `meta_deletion.ts` | Deauthorization and data deletion release claims, in a transaction, with their own reason. |
| `api/src/modules/data-reset.ts`, `db/ops/2026-11-18-keep-active-employees.sql` | `meta_ownership_conflicts` emptied with the other 122/123 rows. |
| `api/test/meta-agency-ownership.test.ts` (new) | 11 regression tests (fake Meta). |
| `docs/MULTI_AGENCY_META.md` | Ownership rules, conflict review, the rollback of 123. |

No Flutter file changed. No binary data is stored: 123 adds no `bytea` column (checked), and R2 handling is unchanged.

### 20.2 F-1: lead campaign ownership

- `linkLeadCampaign` takes a lock per Meta campaign, then reads **every** CRM campaign that maps the id, whether active
  or not. A mapping that belongs to the company itself is moved to the requested CRM campaign. A mapping that belongs to
  the office or to another company is never touched: `MappingConflict` → the transaction is rolled back → a
  `lead_mapping` conflict is recorded → `409 lead_mapping_conflict`, with `holder: office | another_company`. The other
  company is never named to the caller.
- Import with a chosen list is checked before anything is read or written. An import of the whole account skips only
  the conflicting campaign (`leadMappingConflicts`). A publish keeps the campaign it created on Meta and reports
  `leadLink.linked = false`.
- Historical leads, their CRM campaign and their attribution are never changed. The only way routing moves between
  owners is the office's explicit `lead_mapping_transferred` decision. That decision needs a reason, is audited with
  before and after, and changes future routing only.

### 20.3 F-2: ad-account ownership and claims

- Verified ownership is recorded apart from partner access (`ownership`). A verified owner (`business` / `personal`)
  displaces a `delegated` claim, whatever the order of discovery. Between equal ranks the earlier claim stays and the
  newcomer's attempt becomes a conflict. Both outcomes are deterministic and recorded.
- Concurrency: each pass takes `pg_advisory_xact_lock` on every ad account it may claim, in sorted order. The holder row
  is read `FOR UPDATE`. The partial unique index stays as the last guard.
- A claim is released on disconnect, deauthorization, data deletion, or a **complete** discovery pass that no longer
  sees the account. It is **not** released when a token expires, a request fails or a pass is incomplete.
- Records are never deleted or reassigned. A displaced company's campaigns are marked `external_access = lost`. Its lead
  mapping stays, so its leads still route until the office decides. An importer that now holds the account supersedes
  the former holder's record, which is kept, along with its ad sets and ads.
- A company acts (pause / resume / live edit / sync / import / publish) only on ad accounts it currently holds
  (`account_not_held` 409).

### 20.4 Test evidence (executed 2026-12-12, local PostgreSQL 16, **fake Meta**)

| Check | Result |
|---|---|
| `npx tsc --noEmit -p .` | clean |
| `test/meta-agency-ownership.test.ts` | **11 / 11 pass** |
| `meta-agency-ownership` + `meta-agency` + `meta-agency-unit` | 37 / 37 pass |
| Full `npm test` | 1090 tests: **1087 pass, 0 fail, 3 skipped** (before: 1079 / 1076 / 0 / 3) |
| Least-privilege run (`TEST_APP_ROLE=1`, CI skip pattern) | 1089 tests: **1087 pass, 0 fail, 2 skipped** |
| Fresh database: all 112 migrations + 123 re-run | OK; 0 `bytea` columns on `meta*` tables |
| Existing-schema database (122 applied with data, then 123) | 123 applied; existing rows unchanged; re-run OK |
| Documented rollback of 123, then 123 again | OK (122's indexes restored, data kept, 123 re-applied) |
| Flutter analysis | not needed: no Flutter file changed |

The regression tests cover:
- an office-owned mapping (import with a list, a whole-account import, link, an inactive office campaign);
- another agency's mapping (import and link);
- duplicate imports (the campaign is linked once) and moving a mapping between the company's own CRM campaigns;
- another company's CRM campaign being refused;
- a verified owner against partner access, in both orders;
- equal-rank claims;
- simultaneous discoveries: a parallel run, plus a deterministic test with an uncommitted competing claim;
- token expiry and an incomplete pass (no release);
- a complete pass losing access (release);
- disconnect and deauthorization (release, records kept);
- rediscovery, including the owner coming back;
- takeover with a superseded record kept;
- the office review endpoints (only the office; acknowledge; transfer keeps historical leads).

Mutation check: each fix was temporarily reverted to confirm the tests catch it. Reverting the F-1 foreign-mapping check
fails 4 tests. Removing owner priority fails 4. Removing the release on disconnect/deauthorization fails 1. Removing the
per-account lock fails the deterministic concurrency test. The code was restored and re-verified afterwards.

These tests use a fake Graph API. They prove VALUNIVO's rules. They do **not** show that Meta returns `owned_ad_accounts`,
`client_ad_accounts` or the account's `business` field the way the code reads them. That is UNVERIFIED, as in §15.

### 20.5 Remaining risks (F-1 / F-2 area)

1. **Portfolio membership is not the same as being the agency's own portfolio.** If an agency employee is added as a
   member of a *client's* Business Portfolio, that portfolio's owned accounts are recorded as `business` for the agency.
   This gives the same rank as the real owner, so the earlier claim wins and a conflict is recorded. Telling them apart
   needs the company to declare its own portfolio. That is an owner decision.
2. The office's own CRM screens can still edit `lead_campaigns.meta_campaign_ids` without the per-Meta-campaign lock.
   An office edit at the same instant as a company link could map one id twice. This is the office's own action and was
   not changed here; I did not check whether the office UI prevents duplicate ids.
3. Conflicts are only listed (endpoint plus `openConflicts` in reconciliation). Nothing alerts the office. A displaced
   agency's leads keep routing to it until the office decides. That is by design (no silent reassignment), but it needs
   an operating routine.
4. The Flutter app does not show `ownership`, `releaseReason` or the new 409 reasons specifically. It shows the
   server's message.
5. Rolling back 123 after a takeover needs a manual decision for each duplicated Meta id (documented). The rollback never
   deletes records by itself.
6. F-3, F-4/F-5, F-6, F-8, F-10, F-11 and the LOW items other than F-12 are unchanged. They were never merge-blocking;
   they remain production blockers (§18).

### 20.6 Status

- **F-1: resolved in code**, covered by fake-service regression tests.
- **F-2: resolved in code**, within the limits in 20.5 (item 1 is a product decision, not a code defect), covered by
  fake-service regression tests.
- Known merge blockers remaining from this review: **none**, other than the independent re-review of this remediation.
- **The branch is ready for another independent review.** It is not merged and no PR was opened. Production readiness
  is unchanged (§18): there is still no real Meta verification.

---

## 21. Second independent review — ownership remediation (2026-12-12)

**Scope:** branch `claude/multi-agency-meta` at `7f52ac45fd94a2b79081a34c9b658f6c79e650dc`, checked against origin before
the review. Chain: `d4a5323` (main, merge-base) → `f675bca` → `fe69aae` → `7f52ac4`. I re-read the code and ran my own
probes. I did not rely on §20's claims. No implementation file was changed in this review.

**Evidence.**
- Probes: `api/test/review/meta-ownership-probes.ts`. They sit outside CI's `test/*.test.ts` glob, use the fake Graph only
  and run against a real PostgreSQL 16.
- Command: `TEST_PG_URL=postgres://postgres:dev@127.0.0.1:5432/postgres node --import tsx --test test/review/meta-ownership-probes.ts`.
- Each probe asserts the **correct** behaviour, so a failing probe is a finding.
- Last three runs: **13 probes, 1–2 pass, 11–12 fail**. The spread comes only from CC-2, a real race: in 4 runs it mapped
  one Meta campaign twice 3 times. CC-1 and CC-3 are its deterministic versions and fail every time.
- **No real Meta API call was made.** Whether Meta's `owned_ad_accounts` / `client_ad_accounts` / `business` fields
  behave as the fake does is still UNVERIFIED.

| Probe | Observed (actual output) | Result |
|---|---|---|
| F2-1 client portfolio, A (partner) first, B (member of the client's portfolio) second | B recorded `OWNED business 7900`; **B displaces A** | FAIL |
| F2-2 same, opposite order | B holds; B `business` | FAIL (same wrong outcome in both orders) |
| F2-3 role on someone else's personal ad account | B `OWNED personal`, **displaces A's partner access** | FAIL |
| F2-4 agency's own account vs a member of its portfolio, both orders | A first → A holds; **D first → D holds, the real owner A gets `UNAVAILABLE`** + `ad_account_claim` conflict | FAIL (order-dependent) |
| F2-5 ambiguous ownership stays pending | D (no proof) recorded `ownership='business'` | FAIL |
| F2-6 expiry keeps claim; office can release a stale or wrong claim | expiry keeps claim (correct); **no decision exists** to release/reassign an ad-account claim | FAIL |
| F2-7 revoke releases only that company's claim | correct | PASS |
| F1-1 legacy picker `PATCH /leads/campaigns/:id/partner` on another agency's unlinked Meta campaign | **200**; C's lead **attributed to A**; C's own link afterwards **409** | FAIL |
| F1-2 office `PATCH /leads/campaigns/:id` with an agency's Meta id | 200; agency mapping **silently emptied**; **0 conflicts recorded** | FAIL |
| F1-3 office changes `companyId` of an agency's CRM campaign | 200; agency C's Meta leads **now attributed to A** | FAIL |
| CC-1 agency link in flight + office save | **both CRM campaigns map 54001** | FAIL |
| CC-2 two partners, legacy picker, parallel | 2 of 3 last runs: **both 200, both mapped** | FAIL (race) |
| CC-3 legacy picker while an agency link holds the lock | 200; **mapped twice** | FAIL |

### 21.1 Findings

**R2-1 — HIGH — F-1 bypass through the legacy company picker.**
- *Where:* `api/src/modules/partners.ts:133–186`, check at `:164`, strip at `:169`. The route is open to partner tokens
  through `partnerRoute`.
- *Reproduction:* probe F1-1.
- *Defect:* the only check is "is the id in another lead campaign". It does not ask who holds the Meta campaign in
  `meta_ad_campaigns`, takes no `meta_campaign_link:` lock and records no conflict. Any agency can type, or pick from
  `meta_seen_campaigns`, the id of another agency's imported or published campaign that has no lead link yet.
- *Impact:* that agency then receives the other agency's leads (`takeMetaLead`, `meta_sync.ts:50`). The real owner's own
  link then fails with 409, holder = the squatter.
- *Correction:* route every write of `meta_campaign_ids` through one shared function, like `linkLeadCampaign`. It takes the
  same advisory lock, refuses an id currently HELD by another company or mapped by another owner (the office included),
  and records a `lead_mapping` conflict.
- *Merge:* **blocks merge.**

**R2-2 — HIGH — F-1 bypass through the office CRM routes.**
- *Where:* `api/src/modules/leads.ts:1037–1051` (`campaignMeta`), used by POST `:1059` and PATCH `:1063–1075`. Also the
  office branch of the partners route (`partners.ts:164` skips its check for non-partners) and `companyId` changes in PATCH.
- *Reproduction:* probes F1-2, F1-3.
- *Defect:* the office silently strips an agency's mapping, or moves future leads by re-assigning the CRM campaign's
  company. There is no reason, no conflict row and no check of `meta_ad_campaigns`. There is only a generic
  `lead.campaign.update` audit.
- *Impact:* an agency's leads move to the office or another company by an ordinary edit. §20 promised "a deliberate,
  audited, reasoned office decision"; that holds only for the new resolve endpoint.
- *Correction:* when an id is held by an agency (or mapped by another owner), the office routes must refuse with 409 and
  point to `POST /integrations/meta/ownership-conflicts/:id/resolve`. Same for `companyId` changes on a campaign that maps
  agency-held ids.
- *Merge:* **blocks merge.** It undoes F-1 for every office user with `leads.config`.

**R2-3 — HIGH — no shared DB-level guard: one Meta campaign can map to two CRM owners.**
- *Where:* the lock is taken only in `linkLeadCampaign`, publish, import and resolve. `campaignMeta` and the partners
  route take none. No constraint covers `lead_campaigns.meta_campaign_ids`.
- *Reproduction:* CC-1 and CC-3 (deterministic), CC-2 (race, reproduced).
- *Impact:* `takeMetaLead` picks an arbitrary row for `$1 = ANY(meta_campaign_ids)`, so attribution is non-deterministic
  between owners.
- *Smallest correction:*
  1. Every writer takes `pg_advisory_xact_lock(hashtextextended('meta_campaign_link:'||id,0))` per id, in sorted order,
     before reading. That is one helper for 4 call sites.
  2. Back it with a DB guarantee. Preferred: a tiny table `meta_campaign_mappings(meta_campaign_id text PRIMARY KEY,
     lead_campaign_id uuid)`, kept by the same helper. Alternative: a trigger on `lead_campaigns` that takes the same lock
     and refuses overlap.
- *Merge:* **blocks merge.** The lock alone is not enough while any writer forgets it.

**R2-4 — HIGH — F-2: portfolio membership is still treated as ownership.**
- *Where:* `api/src/modules/meta_agency.ts:214–217`. `owned_ad_accounts` of **every** business in `me/businesses` →
  `OWNED/business`. `:223–227`: in `me/adaccounts` a `business` among `me/businesses` → `business`.
- *Reproduction:* F2-1, F2-2, F2-5.
- *Defect:* `me/businesses` lists every portfolio the connecting person is a member of, including a client's. Nothing
  records which portfolio is the agency's own.
- *Impact:* an agency whose employee was added to a client's portfolio outranks the agency that legitimately manages the
  client through partner access (rank 2 > 1). It takes the account, the HELD gate and all the client's leads, in either
  discovery order. §20.5 item 1 calls this a "product decision". This review disagrees: the request says membership must
  not be treated as proof, and the code currently does.
- *Correction:*
  1. Each marketing company registers its own Business Portfolio id(s). Store them in a new additive table, unique across
     companies, verified by the office (approved_by / approved_at).
  2. Only `owned_ad_accounts` of a **registered and verified** portfolio of *that* company count as `business`.
  3. Accounts of any other portfolio the person belongs to count as `unverified` (rank 0). They stay `PENDING` /
     review-required and are never usable or HELD until the office decides.
- *Merge:* **blocks merge.**

**R2-5 — HIGH — F-2: `personal` is assigned without proof.**
- *Where:* `meta_agency.ts:227`, rank at `:73`.
- *Reproduction:* F2-3.
- *Defect:* `me/adaccounts` returns every account the person has a **role** on. An account without a business is not
  necessarily the person's own, and it is never proof that it belongs to the agency. Yet it gets rank 2 and displaces
  delegated access.
- *Correction:* treat it as `unverified` (pending review), or rank it no higher than delegated. Never let it displace.
- *Merge:* **blocks merge.**

**R2-6 — HIGH — F-2: the outcome depends on discovery order between equal ranks.**
- *Where:* `meta_agency.ts:265–266`. With `mine > holder` the earlier claim wins a tie.
- *Reproduction:* F2-4. When a member of A's portfolio connects first, the real owner A is locked out (`UNAVAILABLE`),
  and the office has no tool to give the account back (R2-7).
- *Correction:* registered portfolios make true ties impossible. Two verified owners of the same portfolio cannot exist
  if the registration is unique. Every remaining tie must become pending for *both* sides, not first-come.
- *Merge:* **blocks merge.**

**R2-7 — MEDIUM — no administrative remedy for ad-account claims.**
- *Where:* `meta_agency.ts:1673–1712`. The resolve endpoint knows only `acknowledged` and `lead_mapping_transferred`.
- *Reproduction:* F2-6.
- *Defect:* an `ad_account_claim` / `ad_account_displaced` conflict can only be acknowledged. A wrong holder (R2-4 to R2-6)
  or a stale holder with an expired token (expiry correctly does not release) keeps the account forever, unless that
  company itself disconnects.
- *Correction:* add an audited, reasoned decision `ad_account_reassigned`. It releases the holder (`release_reason` such
  as `office_decision`), never deletes history, and leaves the claimant to claim on its next discovery.
- *Merge:* a production blocker. It becomes a merge blocker once R2-4 is fixed, because pending accounts then need a
  decision path.

**R2-8 — LOW — rollback of 123 discards the ownership audit trail.**
- *Where:* `docs/MULTI_AGENCY_META.md:196–210`: `DROP TABLE meta_ownership_conflicts` and dropping `released_at` /
  `release_reason` / `superseded_*`.
- *Note:* `audit_log` keeps the actions, so history is not lost completely. But the conflict decisions, notes and release
  reasons are lost.
- *Correction:* before the DROP, export to a table (e.g. `CREATE TABLE meta_ownership_conflicts_rollback_<date> AS
  SELECT …`), or say plainly that rollback is a last resort.
- *Merge:* not blocking.

**Rechecked and found sound (my own reading, plus the probes where named):**
- Release on revoke touches only the company's own rows (F2-7).
- Expiry does not release (F2-6, first half).
- The resolve endpoint: office only (`!a.partner && leads.config`), reasoned (note ≥ 3), takes the link lock, checks HELD,
  audits with the actor, never deletes.
- Migration 123 is additive: no row deleted or rewritten; the `CHECK`s accept existing rows.
- 122's header points to the rollback order.
- data-reset and the keep-active-employees ops script both include `meta_ownership_conflicts` before its FK parents.
- The least-privilege role gets the table through the generic grant (verified in the earlier run). The table needs no
  DELETE grant: rows are only updated.
- Syncs, insights and lead sync filter on HELD.
- Superseded records are excluded from the remote list and reconciliation.
- Tokens are untouched by this change.
- No binary columns were added.

### 21.2 Decisions

| # | Question | Decision |
|---|---|---|
| 1 | F-1 resolved? | **NO.** New paths are protected. The legacy partner picker and the office CRM routes still remove, take or redirect another owner's mapping (R2-1, R2-2). |
| 2 | F-2 resolved? | **NO.** Portfolio membership and personal roles are still treated as ownership, and equal claims are decided by discovery order (R2-4, R2-5, R2-6). Ownership is not explicitly registered or verified. |
| 3 | Office/agency concurrency | **NOT PROTECTED.** No shared lock or constraint across all writers; double mapping reproduced (R2-3). |
| 4 | Migration 123 safety | **SAFE TO APPLY** (additive; verified fresh, on 122 data and re-run in §20.4; re-read here). Rollback works but loses ownership history (R2-8, LOW). |
| 5 | Merge readiness | **NOT READY.** Six HIGH findings (R2-1 to R2-6). |
| 6 | Production readiness | **NOT READY.** As above, plus R2-7 and the §18 items. There is still no authorized real-Meta test. |

**Final recommendation: NO-GO.**

The smallest path to re-review:
1. One mapping helper, used by all six writers (link, publish, import, resolve, partners PATCH, leads POST/PATCH). It takes
   the shared lock and is backed by a unique mapping table.
2. A registered and verified own-portfolio table. Every other membership or role → `unverified` / pending.
3. An office reassign decision for ad-account claims.
4. Turn the probes in `api/test/review/` into CI tests.

## 22. Scope correction and implementation of migration 124 (2026-12-12)

**This is not an independent review.** It records the implementation of the owner's final scope correction («VALUNIVO —
Final Scope Correction & Implementation Plan»), with the evidence I produced for it. An independent re-review is still
needed before any merge. Base: `8574fa8`. The work is uncommitted at the time of writing.

**Scope now:**
- VALUNIVO does not create, publish, pause or budget Meta ads.
- Each agency connects its own Meta, selects the Value pages and its own ad account(s), and creates its VALUNIVO campaign
  on an existing project and channel.
- It links its Ads Manager campaign to that VALUNIVO campaign. VALUNIVO then syncs leads, budget, spend, start, status,
  stop and operating time.

Details are in `MULTI_AGENCY_META.md` (Phase 1 table, API, rollback).

### 22.1 Evidence (all local, PostgreSQL 16; Meta is a FAKE throughout)

| Check | Command (from `api/` unless noted) | Result |
|---|---|---|
| Types | `npx tsc --noEmit -p .` | clean |
| Full suite | `npm test` | **1085 tests, 1082 pass, 0 fail, 3 skipped** |
| Full suite, least-privilege role | `TEST_APP_ROLE=1 node --import tsx --test --test-concurrency=4 --test-skip-pattern="owner only; dry run changes nothing" test/*.test.ts` | **1084 tests, 1082 pass, 0 fail, 2 skipped** |
| Required scenarios 1–15 (+ OAuth, concurrency, withdrawal, token lifecycle, deauthorisation, disconnect, office) | `test/meta-agency-workflow.test.ts` (in the suite) | **23/23** |
| Pure rules | `test/meta-agency-unit.test.ts` (in the suite) | **9/9** |
| Migration 124: fresh, on 123 data, documented rollback, re-apply | `node --import tsx test/review/meta-124-migration-check.ts` | **passed** |
| §21 probes as written (123 model) | `node --import tsx --test test/review/meta-ownership-probes.ts` | 13: 6 pass, 7 fail — **not applicable as written** (22.2) |
| §21 probes carried to 124 | `node --import tsx --test test/review/meta-ownership-probes-124.ts` | **13/13, three runs** |
| Flutter | `flutter analyze` (in `app/`) | **0 errors**; touched files: one warning, `_campaignPicker` unused, already on main |
| Flutter test | `flutter test test/lead_page_layout_test.dart` | 12 pass |
| Real Meta | — | **NOT PERFORMED** — no credentials or test assets |

The workflow test also asserts that the only requests VALUNIVO sent to Meta that were not reads were:
- the page `leadgen` subscriptions;
- the permission revoke on disconnect.

### 22.2 Why the §21 probe file fails as written, and what replaced it

The §21 file encodes the 123 model:
- `holderOf` counts every `OWNED` / `AGENCY_ACCESS` row as a claim;
- imports need no selection;
- it tries decision names that never existed (`release_claim`, `ad_account_released`).

Under 124, an access row is what Meta reports and **is not a claim**. A company holds an ad account only by
**selecting** it, and an import needs a selected account. Per failing probe:
- **F2-1, F2-3, F2-4:** both companies have access rows, so `holderOf` returns two.
- **F2-6:** the decision names do not exist.
- **F1-1, F1-2, F1-3:** they stop at setup with `400 ad_account_not_selected`.

The file is left unchanged as the historical record. `meta-ownership-probes-124.ts` is a copy that keeps each
scenario and its intent, and adds the explicit selection step (and, for F2-5 / F2-6, the portfolio and office decisions).
Observed:

| Probe | Observed under 124 | Result |
|---|---|---|
| F2-1 | B (member of the client's portfolio 7900) tries to select 3800 after A: **409**; A holds; B's relation `access` | PASS |
| F2-2 | B first: B holds, A **409** and recorded for the office; B's relation `access` | PASS (first explicit selection; office decides) |
| F2-3 | role on a personal account: relation `access`; B **409**; A holds | PASS |
| F2-4 | D (member of A's portfolio) selects 4220 first; A asks → **409** + `ad_account_claim`; office `ad_account_reassigned` with a reason → A holds | PASS |
| F2-5 | nobody's portfolio verified: all `access`. A declares 7501, office verifies → A `owned`, D stays `access`; verifying 7501 for D too → **409** | PASS |
| F2-6 | expired holder keeps its selection; reassign without a reason → **400**; with a reason → moved | PASS |
| F2-7 | revoke: A's 4200 `REVOKED`, `selected=false`, `access_removed`; other rows unchanged | PASS |
| F1-1 | A's legacy picker on C's Meta campaign → **409**; C links its own afterwards → 200 | PASS |
| F1-2 | office edit taking C's mapping → **409**; C's mapping kept (no conflict row is written for an office edit — the office gets the refusal directly) | PASS |
| F1-3 | office changing the CRM campaign's company → **409**; the next lead is attributed to C | PASS |
| CC-1, CC-3 | office / legacy write while an agency link holds the lock → **409**; one mapping | PASS |
| CC-2 | both legacy writes **409** (neither company holds 55001), so the race is not reached | PASS, but weaker than in §21 — CC-1 / CC-3 and the DB trigger cover the race |

### 22.3 §21 findings

| Finding | Status | How |
|---|---|---|
| R2-1 legacy picker | **fixed** | `guardMappingWrite` on `PATCH /leads/campaigns/:id/partner`: an agency may map only a Meta campaign it holds (F1-1, CC-2, CC-3). The Flutter picker is read-only for agencies |
| R2-2 office CRM routes | **fixed** | `POST`/`PATCH /leads/campaigns` guarded in one transaction; a company change is checked (`guardCompanyChange`) (F1-2, F1-3) |
| R2-3 no shared guard | **fixed** | trigger `lead_campaigns_meta_campaign_unique` on every writer, under the same advisory lock as the app (CC-1, CC-3, migration check) |
| R2-4 membership as ownership | **fixed by design** | ownership = a portfolio the office verified (`meta_company_portfolios`); membership is never `owned` (F2-1, F2-5) |
| R2-5 `personal` without proof | **fixed by design** | no automatic ownership classes; relation `access` (F2-3) |
| R2-6 discovery order | **fixed by design** | discovery decides nothing; the first explicit selection holds, any other claim is refused and recorded, and the office decides (F2-2, F2-4) |
| R2-7 no administrative remedy | **fixed** | `ad_account_reassigned` (reason required), plus the office screen «Meta للشركات» (F2-4, F2-6) |
| R2-8 rollback loses history | **fixed for 124** | the 124 rollback first copies portfolios, brand pages, runs and the 124 columns into `_rollback_124` tables (checked) |

### 22.4 What is not verified

- **Nothing was tested against Meta.** Unverified:
  - field names and paging (`owned_ad_accounts`, `client_ad_accounts`, `start_time`, `stop_time`, ad-set budgets,
    Insights);
  - permission behaviour, App Review, and whether `ads_management` can be dropped.
- Running periods are observed at each sync; stops come from Meta's `stop_time` only when the campaign ended by schedule.
- No widget test covers the new Flutter screens. English strings for them were not added.

**Status:** the complete business workflow is verified **against a simulated Meta only**. Merge and production readiness
need (1) an independent review of this change and (2) an authorised test with a real Meta app, business and ad account.

## 23. Third independent review — read-and-sync scope (2026-12-12, base `1626a88`)

Reviewer independent of the 124 implementation.

**Verdict: NO-GO for merge and production.** The mandatory gate fails on real Meta:
- this environment has no Meta app credentials, test Business, pages or ad account;
- its network refuses `graph.facebook.com`.

Every Meta result below is still **against the in-memory fake only**.

### 23.1 Reproduced independently (local PostgreSQL 16.15, Meta FAKE)

| Check | Result |
|---|---|
| `npx tsc --noEmit -p .` | clean |
| `npm test` (`TEST_PG_URL` set; without it `backup-restore` fails on an unset URL, an environment issue only) | 1086 tests, **1083 pass, 0 fail**, 3 skipped |
| least-privilege role (`TEST_APP_ROLE=1`, as in §22.1) | 1085 tests, **1083 pass, 0 fail**, 2 skipped |
| `test/review/meta-ownership-probes-124.ts` | 13/13 |
| `test/review/meta-124-migration-check.ts` (fresh, on 123 data, rollback, re-apply) | passed |
| `flutter analyze` (Flutter 3.38.10, as CI) | 0 errors; Meta screens (`meta_ads_page`, `meta_agencies_office_page`, `leads_integrations`, `partner_profile`): no issues |
| `flutter test` | 289 pass |

### 23.2 Confirmed defects (fixed in this review, with regression tests)

| ID | Severity | Defect | Fix | Test |
|---|---|---|---|---|
| R3-1 | High (lead loss) | `syncCompanyLeads` read an ad's leads with a 10-page cap (1000 leads); a capped read keeps the checkpoint, so the next pass re-read the same window from the same first page — an ad with >1000 leads in its window never received the rest, on every pass | leads are read page by page under the time budget (`eachPage`, cap 500 pages); the checkpoint rule is unchanged (moves only after the last page) | workflow: «an ad with more than 1000 leads…» (1050 leads, fake now pages like Meta); fails on `1626a88` |
| R3-2 | Medium (misleading report) | a running period starting at Meta's `start_time` was reported **exact** even when VALUNIVO first read the campaign much later — pauses in between were never observed (Meta keeps no pause history) | `operatingDuration(…, observedSince)`: a period starting more than one hour before the record's first read is `approximate`; the import now stamps `created_at` from the app clock | unit (duration); workflow 10/11 now expects `approximate: true` for B (Meta start 12-11, first read 12-12) |

### 23.3 Reviewed, no defect found

- Agency routes: `who` + `agencyCan` on each; company scoping in every query.
- Office routes: `leads.config` / `canOffice`.
- Every mapping writer (`partners.ts`, `leads.ts`, associate) goes through `guardMappingWrite` / the DB trigger.
- Lead checkpoint: it is the pass start time, with 1 h overlap. It is not moved on any error, ads not refreshed, or a partial page.
- Insights spend:
  - Meta-reported, per complete day, with `insights_from` / `insights_through`;
  - a 2-day re-read corrects days that were incomplete in the account's time zone;
  - kept apart from budgets (minor units).
- Start is `start_time`, never `created_time`. A stop is Meta's `stop_time` only when the campaign ended by schedule, otherwise «observed». Closed periods are never rewritten.

### 23.4 Open, needs real Meta (not fixed — cannot be verified here)

- **Ad-set-level pause.** A campaign whose ad sets are all paused can still report `effective_status = ACTIVE`; it would be counted as running.
- **Ads edge filtering.** Whether `/{campaign}/ads` omits archived / deleted ads; leads of such an ad first seen after archiving would not be read.
- **Leads edge.** Order and `time_created` filtering of `/{ad}/leads`.
- **Field names and paging.** Everything listed in §22.4: field names, paging, permissions and App Review.
- **Flutter.** No widget tests yet for the new Meta screens, and no English strings.

### 23.5 Gate

| Condition | Status |
|---|---|
| critical / high findings resolved | yes (R3-1, R3-2) |
| automated tests, least-privilege, migration check | pass (local) |
| **real Meta integration tests** | **NOT PERFORMED — blocker** |
| end-to-end with two real Meta identities | **NOT PERFORMED — blocker** |
| production migration / web / Android / Windows | not started (gate failed) |

**What is needed to proceed:**
1. A Meta app in development mode with its app ID / secret stored as environment secrets (never in the repo).
2. Two test Meta users, each with a test Business, an ad account, and a Value test page shared to it.
3. Leads permissions granted (`leads_retrieval`, `ads_read`, pages permissions).
4. A session whose network allows `graph.facebook.com` and `www.facebook.com`.
5. A person to build and stop the test campaigns in Ads Manager.

## 24. Final code verification of the §23.4 concerns (2026-12-12, base `c69e279`)

Fixed on the code side, against the fake (each new test fails on `c69e279`):

| §23.4 concern | Code-side resolution | Test |
|---|---|---|
| 1. all ad sets paused, campaign still `ACTIVE` | `deliveryStatus`: an `ACTIVE` campaign whose ad sets (as last read) are ALL `PAUSED` / `ARCHIVED` / `DELETED` is `ADSETS_PAUSED`, i.e. stopped. Any other ad-set state leaves the campaign's status. The run is observed after the ad sets are read. The summary returns `status.delivery`; the screens show it in Arabic | unit «delivery…»; workflow «every ad set paused…» (period closes, observed; un-pausing opens a new one) |
| 2. archived / deleted ads | the ads and ad-sets edges ask for every `effective_status`, archived and deleted included. If Meta refuses the filter (code 100), the edge is read without it, so the filter cannot fail a sync | workflow «an ad archived … before VALUNIVO first read it» (fake lists archived only on request, as Meta does) |
| 3. lead order and date filter | no dependency left: every page is read (R3-1), the checkpoint is the pass start minus 1 h, and a filter Meta ignores only re-reads (no duplicates; paging test) | §23 paging test |
| 4. fields, paging, permissions | Graph version is `v25.0` by default, configurable with `META_GRAPH_VERSION`. `ads_management` is kept: the code documents it as needed to read a lead's ad fields, and dropping it cannot be verified without Meta | — still needs real Meta |

Flutter:
- **New widget tests:** `app/test/meta_pages_test.dart` (6), covering:
  - agency not connected;
  - campaign list and detail;
  - read-only (GET only, no publish / pause / budget controls);
  - a 360-wide phone;
  - 403 on both screens.
- **Layout bug the tests found:** at 360 logical px the campaign row's status pill overflowed. It now sits under the text and scales down.

Results (local PostgreSQL 16, Meta FAKE):
- API: 1089 tests, 1086 pass, 0 fail.
- Least-privilege role: 1088 tests, 1086 pass, 0 fail.
- Probes: 13/13. Migration check: passed.
- `flutter analyze`: 0 errors. `flutter test`: 295 pass.

Real Meta: still **not performed** (§23.5).
