-- 123 — Multi-agency Meta: ownership of ad accounts and of CRM lead mappings (review findings F-1 / F-2,
-- docs/MULTI_AGENCY_META_REVIEW.md). Needs 122; the API treats the multi-agency feature as installed only when both are.
--
-- Additive and backward compatible:
--   * new nullable columns on meta_assets (how the company's Meta identity holds an ad account, and why a claim ended)
--     and on meta_ad_campaigns (a record kept as history once another company holds the Meta campaign);
--   * a new table of ownership conflicts for an administrator to review (nothing is ever reassigned by itself);
--   * the uniqueness of Meta ids changes form only: a Meta campaign is still held by ONE company at a time (now: among
--     the records that are not superseded), and its ad sets / creatives / ads are unique per company (the company that
--     holds the campaign) — every existing row satisfies both, nothing is rewritten or deleted.
-- Rollback (drops only what this file adds, and restores 122's indexes): docs/MULTI_AGENCY_META.md, «Rollback of 123».
-- No file contents are stored here (R2 only, 091).

-- ------------------------------------------------------------------ how an ad account is held
-- ownership: 'business'  — owned by a Business Portfolio the connected identity belongs to (owned_ad_accounts)
--            'personal'  — the person's own account, under no portfolio
--            'delegated' — another business's account the identity reaches through partner (agency) access
-- A verified owner ('business' / 'personal') outranks a delegated claim; between equal ranks the earlier claim stays and the
-- newcomer's attempt becomes a conflict for review. A claim ends (released_at / release_reason) only when the company
-- withdraws (disconnect, the person removed the app, a data-deletion request), when a COMPLETE discovery shows Meta no
-- longer grants it, or when a verified owner displaces a delegated claim — never because a token expired or a call failed.
ALTER TABLE meta_assets ADD COLUMN IF NOT EXISTS ownership text;
ALTER TABLE meta_assets ADD COLUMN IF NOT EXISTS owner_business_id text;
ALTER TABLE meta_assets ADD COLUMN IF NOT EXISTS released_at timestamptz;
ALTER TABLE meta_assets ADD COLUMN IF NOT EXISTS release_reason text;
DO $$ BEGIN
  ALTER TABLE meta_assets ADD CONSTRAINT meta_assets_ownership CHECK (ownership IS NULL OR ownership IN ('business', 'personal', 'delegated'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE meta_assets ADD CONSTRAINT meta_assets_owner_business CHECK (owner_business_id IS NULL OR owner_business_id ~ '^[0-9]{3,30}$');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE meta_assets ADD CONSTRAINT meta_assets_release_reason CHECK (release_reason IS NULL OR release_reason IN
    ('disconnected', 'deauthorized', 'data_deletion', 'access_removed', 'displaced_by_owner'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ------------------------------------------------------------------ a Meta campaign once held by another company
ALTER TABLE meta_ad_campaigns ADD COLUMN IF NOT EXISTS superseded_at timestamptz;
ALTER TABLE meta_ad_campaigns ADD COLUMN IF NOT EXISTS superseded_by uuid REFERENCES meta_ad_campaigns(id) ON DELETE SET NULL;
-- one holder at a time among the current records; the company's own history stays unique per company
DROP INDEX IF EXISTS meta_ad_campaigns_meta;
CREATE UNIQUE INDEX IF NOT EXISTS meta_ad_campaigns_meta_current ON meta_ad_campaigns (meta_campaign_id)
  WHERE meta_campaign_id IS NOT NULL AND superseded_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS meta_ad_campaigns_meta_company ON meta_ad_campaigns (company_id, meta_campaign_id)
  WHERE meta_campaign_id IS NOT NULL;
DROP INDEX IF EXISTS meta_ad_sets_meta;
CREATE UNIQUE INDEX IF NOT EXISTS meta_ad_sets_meta_company ON meta_ad_sets (company_id, meta_adset_id) WHERE meta_adset_id IS NOT NULL;
DROP INDEX IF EXISTS meta_ad_creatives_meta;
CREATE UNIQUE INDEX IF NOT EXISTS meta_ad_creatives_meta_company ON meta_ad_creatives (company_id, meta_creative_id) WHERE meta_creative_id IS NOT NULL;
DROP INDEX IF EXISTS meta_ads_meta;
CREATE UNIQUE INDEX IF NOT EXISTS meta_ads_meta_company ON meta_ads (company_id, meta_ad_id) WHERE meta_ad_id IS NOT NULL;

-- ------------------------------------------------------------------ conflicts an administrator reviews
-- kind: 'ad_account_claim'     — the claimant's identity reaches an ad account another company holds (equal rank)
--       'ad_account_displaced' — the claimant's delegated claim was ended by the account's verified owner
--       'lead_mapping'         — the claimant asked to route a Meta campaign's leads to its CRM campaign while the office
--                                or another company's CRM campaign already maps it (nothing was changed)
--       'campaign_held'        — the claimant tried to import a Meta campaign another company still holds
-- holder_company_id NULL = the office. One OPEN row per (kind, Meta id, claimant): seen again, it is only refreshed.
CREATE TABLE IF NOT EXISTS meta_ownership_conflicts (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind                 text NOT NULL CHECK (kind IN ('ad_account_claim', 'ad_account_displaced', 'lead_mapping', 'campaign_held')),
  external_id          text NOT NULL CHECK (external_id ~ '^[0-9]{3,30}$'),   -- the ad account (without «act_») or the Meta campaign
  claimant_company_id  uuid NOT NULL REFERENCES marketing_companies(id) ON DELETE CASCADE,
  holder_company_id    uuid REFERENCES marketing_companies(id) ON DELETE CASCADE,
  claimant_lead_campaign_id uuid REFERENCES lead_campaigns(id) ON DELETE SET NULL,
  holder_lead_campaign_id   uuid REFERENCES lead_campaigns(id) ON DELETE SET NULL,
  details              jsonb NOT NULL DEFAULT '{}',
  status               text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  resolution           text CHECK (resolution IS NULL OR resolution IN ('acknowledged', 'lead_mapping_transferred')),
  resolution_note      text CHECK (resolution_note IS NULL OR length(resolution_note) <= 500),
  first_seen_at        timestamptz NOT NULL DEFAULT now(),
  last_seen_at         timestamptz NOT NULL DEFAULT now(),
  resolved_at          timestamptz,
  resolved_by          uuid REFERENCES employees(id) ON DELETE SET NULL,
  CONSTRAINT meta_ownership_conflicts_resolved CHECK ((status = 'open') = (resolved_at IS NULL) AND (status = 'open') = (resolution IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS meta_ownership_conflicts_open ON meta_ownership_conflicts (kind, external_id, claimant_company_id) WHERE status = 'open';
CREATE INDEX IF NOT EXISTS meta_ownership_conflicts_status ON meta_ownership_conflicts (status, last_seen_at DESC);
