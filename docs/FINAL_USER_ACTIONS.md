# FINAL_USER_ACTIONS — VALUNIVO (do all at the final stage, in this order)

Everything else is implemented and verified on branch `cloudflare/worker-migration`. Each action below needs your
account, a dashboard, a credential, or an approval. Never paste secret values in chat; type them only into the
provider's own dashboard. After each step I verify read-only and report.

| # | Action | Why | Depends on | Prepared |
|---|---|---|---|---|
| 1 | **Approve + do Netlify containment**: Netlify → Deploys → drag-and-drop `deploy/netlify-retired/` files → "Lock to stop auto publishing" → Build settings → "Stop builds" | Legacy API is public and holds live DB / mail / push credentials | — | stub files, rollback, verification (`PRODUCTION_READINESS.md` §5) |
| 2 | **Run the Neon role audit**: Neon → SQL editor → paste `db/checks/role_audit.sql` → run → send me the result tables (no passwords in them) | Real privileges are unknown; I only proved what the app needs | — | SELECT-only script |
| 3 | **GitHub secrets / variables** (Settings → Secrets and variables → Actions): secrets `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_ANALYTICS_TOKEN` (Account Analytics: Read only), `CLOUDFLARE_API_TOKEN` (Workers Scripts: Edit + Account Analytics: Read); variables `CF_MIRROR_SCRIPT=value-attendance-api`, `CF_GATEWAY_STAGING=on`; then rerun workflow "Cloudflare — …" on the branch | 14-day traffic, real CPU probe, real visitor-IP / signature checks on isolated staging | — | workflow, isolation gates, cleanup |
| 4 | **GitHub environment `production-db`** with required reviewer (you) and secret `MIGRATION_DATABASE_URL` (owner URL) | Migrations leave the runtime role; owner credential never on Vercel | 2 | `.github/workflows/db-migrate.yml` (only on `main`) |
| 5 | **Credential rotation** (order and per-credential status: `CREDENTIAL_ROTATION_RECORD.md` §4–§6; 0 rotated so far — each step needs your provider console and a Vercel redeploy; runbook `PRODUCTION_READINESS.md` §3): DB (create `valunivo_app`, Vercel both projects, redeploy, verify, reset `neondb_owner`), VAPID then Firebase, Brevo, backup token (Vercel + Apps Script) — revoke each old one only after I verify | Old values were exposed | 1, 2 | runbook + consumer map |
| 6 | **Approve the least-privilege grants**: run `db/roles/valunivo_app_least_privilege.sql` as owner | Removes CREATE / extra DELETE; proven sufficient by the full suite under that role | 2, 4, 5 | script (applies cleanly on scratch) |
| 7 | **Recovery test**: create a Neon *branch* (copy, not production) and give me its connection in Vercel/GitHub secret form, or run `api/scripts/backup-restore.mjs` yourself with the latest Drive backup | No real backup has ever been restored | 5 | script + procedure (§4) |
| 8 | **Approve production release**: merge order (release PR #9, then this branch — conflicts: `vercel.json` / `api/vercel.json` (union of `deploymentEnabled`) and, since the R3/R6 remediation, `api/src/modules/cash.ts` + `sales.ts` (resolution written in `SPEED_ENGINEER_AUDIT.md` §7A; merged preview: API 466 tests 0 failures, app 62/62)), Vercel deploy with `VA_GATEWAY_SECRET`, replace mirror Worker code with `gateway.ts` + same secret | Signed visitor IP fixes the company-wide sign-in lockout risk via the mirror | 1–7 | merge dry-run with the remediation (local, not pushed): API 466 tests, 464 pass, 0 fail, 2 skipped; app 62/62 |
| 10 | Paste the text of `speed-engineer-SKILL.md` into the chat or commit it (it has not arrived yet) | The speed audit could not read its required method file; checklist items are BLOCKED until then | — | `SPEED_ENGINEER_AUDIT.md` §2 |
| 11 | Approve a few read-only production calls: `valunivo.vercel.app/healthz/latency` ×3 and 3 requests with `accept-encoding` | Real DB round trip and real compression decide how bad the N+1 reports are in production | — | `SPEED_ENGINEER_AUDIT.md` §10 |
| 12 | Flutter profiling on one Android phone (profile build + DevTools on your PC) | Startup, frame time, memory and battery cannot be measured here | — | `SPEED_ENGINEER_AUDIT.md` §3 |
| 13 | Tell me the expected growth: employees in 1–2 years, leads per month, branches, how long attendance / notifications / audit history must be kept | Sets the performance tier and when indexes / pagination changes become necessary (`SPEED_ENGINEER_AUDIT.md` §2–3) | — | assumptions listed |
| 14 | **After the release (8): install the new app build on every phone, and paste the updated `backup/google-drive-backup.gs` into Apps Script** (R1–R7 approved and implemented: `SPEED_ENGINEER_AUDIT.md` §7A) | R1 (offline cross-user data), R2 (stale balances) and R7 (error states) only take effect in a new app build; the Drive backup uses the R6 cursor only with the updated script (until then it still works, by key + offset) | 8 | done on the branch: code, tests, before/after evidence |
| 15 | **Email (temporary Gmail SMTP)**: (a) a dedicated Gmail account with 2-Step Verification and an **App Password**; (b) enter `SMTP_USER` and `SMTP_PASS` (Sensitive) in Vercel Production of both projects (Claude can add `SMTP_HOST=smtp.gmail.com`, `SMTP_PORT=465`, `SMTP_SECURE=true`); (c) approve the activation deploy of `hotfix/gmail-smtp` and, later, its merge into `main`. Until then, production email is not delivered: approve a Vercel Instant Rollback to `dpl_4trXq…` / `dpl_BtQAq…` (old Brevo key) if codes must work now. Long term: buy + authenticate a company domain and move off Gmail | the new Brevo key's account has no authenticated sender (`CREDENTIAL_ROTATION_RECORD.md` §6B) | — | code + 9 tests done; not deployed (§6C) |
| 9 | Optional, after 1–8 are stable: approve deleting the Netlify site and its variables | Final cleanup | 1, 5 | — |

Note for 8: after merging, proposed migration 086 (release branch) adds `expense_group_categories`, which the API deletes
from; rerun the role script (6) after 086 is applied so that table gets DELETE. Everything else in the merged tree passed
the least-privilege run too, except those four 086 tests (DELETE on that table).

## Android 1.0.155 (integration release, 2026-11-23)

* Branch `release-prep/integration-2026-11-23` = `main` @ `d457faf` + PR #9 (`31c1800`) + R1–R7 + security fixes
  (d3a96f4) + least-privilege role work (4b79bea, 67d8c4e) + integration fixes. Cloudflare gateway / staging code not included.
* APK 1.0.155 (versionCode 155), built from `0bfb89e` (run 45144467818), sha256
  `c72b22850a42760769188d22cbc1877d414fab976665647c57e39c29418af413`, 89,120,436 bytes, same signing certificate as 1.0.150.
  Published by run 45148611808 to `jaurea.com/valunivo/android/` and `jaurea.com/value-attendance/android/`; web unchanged.
* Backup of 1.0.150 on the server: `~/va-backups/android-20261123T093722Z`. Rollback: Actions → App → Run workflow on this
  branch with `android_rollback_from = android-20261123T093722Z` (phones that already installed 1.0.155 keep it).
* **Backend not deployed**: production still runs `main` @ `d457faf`. Until the backend of this branch is deployed (needs
  approval) and migrations 083 → 087 are applied (each needs the owner's approval, see FINANCIAL_INTEGRITY), the app shows
  resale / rental as «needs 087», hides expense groups, and R3–R6 server speed-ups are not live.

## Backend + web deployed (2026-11-23 10:05Z)

* `main` fast-forwarded `d457faf → d4073bb` (owner-approved). Vercel production: value-attendance `dpl_58SBwBmHtAC5Zy75YJPbrLcc2XKc`,
  value-attendance-api `dpl_Hs4BEU2c3LxBRF9RNva9z7sz7aZT`; migrations «already up to date» (73), seed skipped. Web on
  Hostinger = web-1.0.157 (same code). Android stays 1.0.155. Gmail SMTP sender name: VALUNIVO.
* Backend rollback: promote `dpl_Cz1hmuKfsHPFkzza6dbiGCvPawhE` / `dpl_CTXwXhj7yLhEZ5hY3WN6rLdcz5fW` (main @ d457faf).
* Still waiting for the owner: migrations 083 → 087 (decisions: the 2026-11-18 clean-up yes / no; 085 baseline month).

## 2026-11-23 12:50Z — backend 923ff6d + Android 1.0.158

* `main` → `923ff6d` (owner-approved): Vercel `dpl_J9MH2scYtfCGB4GFVzjDw7aiAaGu` / `dpl_2hZzi2GsV42NCfSb2pEQtpA44MCD`, no migration;
  web redeployed. Features: repeated-lead «إنجاز», المشاريع / إعادة بيع / إيجار bar, admin officer «الموظفين دلوقتي», unit quote print.
* Android 1.0.158 (sha256 `ea630fd35fd5564cdb46adeb40d0cbd2e5dcdf13a86c4b6dd24c5335a7a9a207`, 89,366,196 bytes) published;
  1.0.155 backed up in `~/va-backups/android-20261123T093722Z`… and `android-20261123T125032Z` (rollback input).
* Owner: the clean-up counts sales + installments, commission requests and advances as financial transactions (as written).

## 2026-11-23 13:30Z — migrations 066 / 083–087 applied in production (owner-approved)

* Backup first: Neon branch `backup-before-066-087` (`br-bold-credit-bawwsez9`, parent `production` at 13:29:43Z, no compute).
* Pre-checks (read-only): 73 migrations, no duplicate live payouts, first money month 2026-11, 2 owners = 100%.
* `main` → `051f152`; the Vercel build applied 066, 083, 084, 085, 086, 087 at 13:30:32–34Z → 79 migrations; owner shares
  copied from 2026-11-01 (50 / 50), stated month in the audit log; 59 employees and 5 receipts unchanged; `/readyz` ok.
* OTP «stopped»: the account that tests it reached the limit (8 codes in 24 h, first at 09:05 Cairo) — 3 later requests
  were refused by design; it frees up from 09:05 tomorrow. Not a fault.

## 2026-11-23 14:12Z — backend b73e503 + Android 1.0.161

* `main` → `b73e503`: Vercel `dpl_8K9f4LN831bZPQfqbDXZLv3L6ryM` / `dpl_21JahbjND7LUpB6jbULYVgH4Nhtj`, no migration (79), web redeployed.
  OTP limit answered plainly (429 «وصلت للحد المسموح به»), resale / rental «إضافة» for everyone on the pages, their
  search / sort / view kept, expense groups follow the cashbox page's top filter.
* Android 1.0.161 (sha256 `3bad025786614635e886387fca574c0cb46c81e4c109dc63c9c672f484886f91`, 89,038,512 bytes) published;
  1.0.158 backed up in `~/va-backups/android-20261123T141242Z` (rollback input).

## 2026-11-23 18:10 Cairo — resale / rental listings (088) + Android 1.0.164 (owner-approved)
- Neon backup branch before the migration: `backup-before-088` (`br-sweet-paper-bagauybe`, no compute).
- `main` fast-forwarded b73e503 → 01e7dc3; Vercel applied `088_brokerage_listings.sql` (80 migrations; `/readyz` ok on both).
  Checked after: 59 employees and 5 receipts unchanged; old resale rule replaced by `brokerage_deals_resale_terms`.
- Android 1.0.164 published (sha256 e9e6206c66e046992ae23a94b39c8cfc2ddd4acd0bad1d865ab2af5e0230d6fb), both public paths verified;
  previous 1.0.161 backed up to `~/va-backups/android-20261123T161655Z`; GitHub release v1.0.164 → 01e7dc3.
- Rollback: DB `db/proposed/088_rollback.sql` (test copy / owner decision only) or restore from the backup branch;
  Android: `android_rollback_from=android-20261123T161655Z`.

## 2026-11-23 19:45 Cairo — admin officer presence box, position titles, online users for managers only + Android 1.0.167 (owner-approved)
- `main` 01e7dc3 → 01f328d (no migration; 80 applied). Vercel prod: dpl_CpZnupSvH4VRwhijPcZzAviePmzn (web) / dpl_Ftc1jpBNLvduHKXTpxgbCDRv4hbK (api); `/readyz` ok.
- Android 1.0.167 published (sha256 93eec1466f27eb60c0bdd18a5ee55e074228f2f769f5e456f26ff2ea3428db86), both public paths verified;
  1.0.164 backed up to `~/va-backups/android-20261123T174531Z` (rollback: `android_rollback_from=android-20261123T174531Z`).

## 2026-11-23 ~20:15 Cairo — Windows 1.0.41 published (owner-approved)
- windows.yml run 41 on main 01f328d: build, smoke test, signed exe + updater, install/uninstall and in-app update test passed, published.
- jaurea.com/valunivo/windows/latest.json → 1.0.41, installer VALUNIVO-Setup-1.0.41.exe sha256 130cbac3c6ea95dae0bb40581c603606620e3e81ee39915d9e64f05d57312964 (verified live);
  permanent copy: release windows-v1.0.41. Previous 1.0.36 stays available (rollback: windows.yml rollback_to=1.0.36).

## 2026-11-23 ~22:10 Cairo — units from Excel, «ليد جديد» box, daily leads email + Android 1.0.173 + Windows 1.0.42 (owner-approved)
- `main` 01f328d → 00b8052 (no migration; 80 applied); `/readyz` ok on both; `POST /leads/daily-report/run` answers not_due outside 23:55–06:00.
- Daily leads email: workflow `leads-daily-report.yml` (active) knocks at 20:59 / 21:59 / 22:30 UTC; the server sends once per Cairo day
  to the owners / GM and the administrative officer (audit_log action `leads.daily_report`, entity_id = the date).
- Android 1.0.173 (sha256 d8f6d113843576616bc5f03f4860bfec9031bbfa385b40b5038d088b96748cdd) both paths verified; 1.0.167 backed up to
  `~/va-backups/android-20261123T194307Z`.
- Windows 1.0.42 (VALUNIVO-Setup-1.0.42.exe sha256 2c3881b5bf84e62e9baee5f94ac65902124ab0a7b8ef47ec8e234aec77e14576) verified live; 1.0.41 remains for rollback.

## 2026-11-23 ~23:50 Cairo — help pages, Egyptian law, translations, «عرض سعر» for any property + Android 1.0.177 + Windows 1.0.43 (owner-approved)
- `main` 00b8052 → d356b8e (no migration; 80 applied); `/readyz` ok on both; web deployed.
- Android 1.0.177 (sha256 ffa88206f72e9da03e043652d3f43911c04097d20d273162668d5caea6ef7f88) both paths verified; 1.0.173 backed up to
  `~/va-backups/android-20261123T212739Z`.
- Windows 1.0.43 (VALUNIVO-Setup-1.0.43.exe sha256 a8c5b728d8cd4e06d6ae2809bd1747ccc46441cddd2cc9dfd0671718166732fc) verified live; 1.0.42 remains for rollback.

## 2026-11-23 ~23:55 Cairo — clean-up run in production (owner's order «شغل اسكربت التنظيف»)
- Script `db/ops/2026-11-23-clear-attendance-finance-former-employees.sql` (+ a guard: a listing pending on a deleted deal is offered again).
- Dry run first on production (ended with a deliberate error → rolled back), then a Neon backup branch
  `backup-before-cleanup-2026-11-23` (`br-withered-lab-bap5ke5h`, no compute), then the real run in one transaction.
- Removed: 119 attendance rows; every money transaction (5 receipts, 3 expenses, 7 transfers, 1 bank move, 4 payouts,
  2 advances, 3 commission requests, 4 entitlements, 1 unit sale + 1 installment, 4 ex payments, 8 ex installments,
  1 commission transfer); 51 «تم التصفيه» / inactive employees → all 51 left as anonymous «موظف سابق» stubs (the audit log
  points at them), with their sessions (51), leave balances (51), notifications (57), device (1).
- Kept: 8 active employees, 25 leads, 5 projects, 2 units, 3 listings, 2 owner shares, 8 custody records, 2 fixed expenses,
  the audit log (1023 + 1 entry recording this run). No trigger left disabled. Restore = Neon backup branch above.

## 4-database split — what only the owner can do (phase 3 prepared on `feature/db-split-4-2026-11-30`, 2026-11-30)

Nothing below is done yet; each step needs your approval. The tool and its order: `tools/split/README.md`.

| # | Action | Why |
|---|---|---|
| S1 | **Done 2026-11-30 13:35 Cairo** (owner-approved): six finished test branches of `valunivo-attendance-eu` deleted on the owner's list; created the source copy `split-source-2026-11-30` (attendance project, database `neondb`) and the empty targets — core: database `split_core` on that same branch; crm / finance / realestate: branch `split-test-2026-11-30`, database `neondb`. **Left for the owner**: put the five owner connection strings (Neon → each project → Connect → that branch + database, role `neondb_owner`) in GitHub → Settings → Environments → **split-drill** as secrets `SPLIT_SOURCE_URL`, `SPLIT_URL_CORE`, `SPLIT_URL_CRM`, `SPLIT_URL_FINANCE`, `SPLIT_URL_REALESTATE`; then I run «DB split drill» with `schema prepare copy verify` | The workspace cannot reach Neon; the drill runs on GitHub (`db-split-drill.yml`, its self-test already passes) |
| S2 | GitHub secrets for the daily backup (`db-backup-r2.yml`): `R2_BACKUP_ACCOUNT_ID`, `R2_BACKUP_ACCESS_KEY_ID`, `R2_BACKUP_SECRET_ACCESS_KEY` (an R2 token for the `valunivo-files` bucket only), `BACKUP_ENCRYPTION_KEY` (the same as Vercel's), and `BACKUP_DB_URL_SINGLE` (a read-only connection string) — later `BACKUP_DB_URL_CORE` / `_CRM` / `_FINANCE` / `_REALESTATE` | Daily encrypted full backup of each database on R2 |
| S3 | Cloudflare → R2 → `valunivo-files` → Settings → **Bucket lock rule** on prefix `backups/` (retain indefinitely) | Even a leaked token cannot delete a backup |
| S4 | Run `db/roles/valunivo_app_least_privilege.sql` in each of the 4 databases (after `prepare`) and create the runtime / migration roles per project | The runtime role of each database gets only what the app needs |
| S5 | Vercel: `DATABASE_URL_CORE` / `_CRM` / `_FINANCE` / `_REALESTATE` and `MIGRATION_DATABASE_URL_*` on a **Preview** first | The four-database preview before any switch |
