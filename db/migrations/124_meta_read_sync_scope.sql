-- 124 — Multi-agency Meta: final scope (docs/MULTI_AGENCY_META.md, «Scope correction (124)»).
--
-- VALUNIVO connects each agency's own Meta, lets it select the Value Group / Value Square pages it works on and the ad
-- account(s) it advertises from, and associates a Meta campaign (created and run by the agency in Meta Ads Manager) with
-- one of its VALUNIVO campaigns (lead_campaigns, with an existing project and channel). VALUNIVO then READS leads,
-- budgets, spend, start, status and stop from Meta. It never creates, edits, pauses or budgets anything on Meta.
--
-- Additive: new tables and nullable / defaulted columns; constraints only widened; one index replaced (see Rollback).
-- Nothing existing is deleted or reassigned. Rows that 122/123 wrote for the removed publishing workflow
-- (drafts, ad sets / creatives / ads built here, approval columns) stay as inert history.
-- Rollback: docs/MULTI_AGENCY_META.md, «Rollback of 124».

-- ------------------------------------------------------------------ the Value Group / Value Square pages agencies may select
-- Kept by the office. A page on this list belongs to Value (never to an agency, whatever access an agency's Meta has).
-- Seeded with the pages the office already connected (meta_pages, 081): those are Value's own pages.
CREATE TABLE IF NOT EXISTS meta_brand_pages (
  page_id     text PRIMARY KEY CHECK (page_id ~ '^[0-9]{3,30}$'),
  name        text NOT NULL DEFAULT '' CHECK (length(name) <= 300),
  brand       text CHECK (brand IS NULL OR length(brand) BETWEEN 1 AND 80),   -- e.g. «Value Group», «Value Square»
  active      boolean NOT NULL DEFAULT true,
  added_by    uuid REFERENCES employees(id) ON DELETE SET NULL,
  added_at    timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
INSERT INTO meta_brand_pages (page_id, name, added_at)
  SELECT page_id, left(name, 300), added_at FROM meta_pages WHERE page_id ~ '^[0-9]{3,30}$'
  ON CONFLICT (page_id) DO NOTHING;

-- ------------------------------------------------------------------ an agency's own Business Portfolio(s)
-- Membership of a portfolio is NOT ownership (an agency employee may be a member of a client's portfolio). An agency
-- declares which portfolio is its own; the office verifies it. Only a VERIFIED portfolio makes its ad accounts / pages
-- «owned» by that agency. One portfolio can be verified for one company only.
CREATE TABLE IF NOT EXISTS meta_company_portfolios (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id         uuid NOT NULL REFERENCES marketing_companies(id) ON DELETE CASCADE,
  business_id        text NOT NULL CHECK (business_id ~ '^[0-9]{3,30}$'),
  status             text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'verified', 'rejected')),
  requested_by_user  uuid REFERENCES marketing_company_users(id) ON DELETE SET NULL,   -- NULL = the company's own sign-in
  requested_at       timestamptz NOT NULL DEFAULT now(),
  decided_by         uuid REFERENCES employees(id) ON DELETE SET NULL,
  decided_at         timestamptz,
  note               text CHECK (note IS NULL OR length(note) <= 500),
  UNIQUE (company_id, business_id),
  CONSTRAINT meta_company_portfolios_decided CHECK ((status = 'pending') = (decided_at IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS meta_company_portfolios_verified ON meta_company_portfolios (business_id) WHERE status = 'verified';

-- ------------------------------------------------------------------ assets: what the agency SELECTED (not what Meta lets it see)
-- 122/123 claimed every ad account discovery saw. Now discovery only records what Meta grants; the agency selects the
-- ad account(s) it advertises from (one company per ad account) and the brand pages it works on (shared).
ALTER TABLE meta_assets ADD COLUMN IF NOT EXISTS selected boolean NOT NULL DEFAULT false;
ALTER TABLE meta_assets ADD COLUMN IF NOT EXISTS selected_at timestamptz;
ALTER TABLE meta_assets ADD COLUMN IF NOT EXISTS selected_by_user uuid REFERENCES marketing_company_users(id) ON DELETE SET NULL;
-- the existing holder keeps what it holds today (the 122 claim index guaranteed one holder per ad account)
UPDATE meta_assets SET selected = true, selected_at = COALESCE(last_verified_at, first_seen_at)
  WHERE kind = 'ad_account' AND access IN ('OWNED', 'AGENCY_ACCESS') AND NOT selected;
-- a brand page a company had assigned to a project keeps being selected
UPDATE meta_assets a SET selected = true, selected_at = COALESCE(a.last_verified_at, a.first_seen_at)
  WHERE a.kind = 'page' AND NOT a.selected AND a.access IN ('OWNED', 'AGENCY_ACCESS')
    AND EXISTS (SELECT 1 FROM meta_brand_pages b WHERE b.page_id = a.external_id)
    AND EXISTS (SELECT 1 FROM meta_project_assets pa WHERE pa.asset_id = a.id);
DROP INDEX IF EXISTS meta_assets_ad_account_claim;
CREATE UNIQUE INDEX IF NOT EXISTS meta_assets_ad_account_selected ON meta_assets (external_id) WHERE kind = 'ad_account' AND selected;

ALTER TABLE meta_assets DROP CONSTRAINT IF EXISTS meta_assets_release_reason;
ALTER TABLE meta_assets ADD CONSTRAINT meta_assets_release_reason CHECK (release_reason IS NULL OR release_reason IN
  ('disconnected', 'deauthorized', 'data_deletion', 'access_removed', 'displaced_by_owner', 'deselected', 'office_decision'));

-- ------------------------------------------------------------------ conflicts: the office can now reassign an ad account
ALTER TABLE meta_ownership_conflicts DROP CONSTRAINT IF EXISTS meta_ownership_conflicts_resolution_check;
ALTER TABLE meta_ownership_conflicts ADD CONSTRAINT meta_ownership_conflicts_resolution_check CHECK (resolution IS NULL OR resolution IN
  ('acknowledged', 'lead_mapping_transferred', 'ad_account_reassigned'));

-- ------------------------------------------------------------------ the VALUNIVO campaign: its page(s) and ad account
ALTER TABLE lead_campaigns ADD COLUMN IF NOT EXISTS meta_ad_account_id text;
ALTER TABLE lead_campaigns ADD COLUMN IF NOT EXISTS meta_page_ids text[] NOT NULL DEFAULT '{}';
DO $$ BEGIN
  ALTER TABLE lead_campaigns ADD CONSTRAINT lead_campaigns_meta_ad_account CHECK (meta_ad_account_id IS NULL OR meta_ad_account_id ~ '^[0-9]{3,30}$');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ------------------------------------------------------------------ one Meta campaign feeds ONE VALUNIVO campaign
-- Enforced in the database for every writer (office screens, the company picker, linking, imports): a Meta campaign
-- id ADDED to a campaign's list is refused while another campaign maps it. The check runs under the same transaction
-- lock the application takes («meta_campaign_link:<id>»), so two writers at the same moment are decided one after the
-- other. Ids already duplicated before 124 are not touched (the reconciliation report lists them for review).
CREATE OR REPLACE FUNCTION lead_campaigns_meta_campaign_unique() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE m text; other uuid; added text[];
BEGIN
  IF TG_OP = 'INSERT' THEN added := NEW.meta_campaign_ids;
  ELSE added := ARRAY(SELECT x FROM unnest(NEW.meta_campaign_ids) x WHERE NOT (x = ANY(COALESCE(OLD.meta_campaign_ids, '{}'::text[]))));
  END IF;
  FOR m IN SELECT DISTINCT x FROM unnest(added) x ORDER BY 1 LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended('meta_campaign_link:' || m, 0));
    SELECT id INTO other FROM lead_campaigns WHERE id <> NEW.id AND m = ANY(meta_campaign_ids) LIMIT 1;
    IF other IS NOT NULL THEN
      RAISE EXCEPTION 'Meta campaign % already feeds another VALUNIVO campaign', m
        USING ERRCODE = 'unique_violation', CONSTRAINT = 'lead_campaigns_meta_campaign_unique', DETAIL = m;
    END IF;
  END LOOP;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS lead_campaigns_meta_campaign_unique ON lead_campaigns;
CREATE TRIGGER lead_campaigns_meta_campaign_unique BEFORE INSERT OR UPDATE OF meta_campaign_ids ON lead_campaigns
  FOR EACH ROW EXECUTE FUNCTION lead_campaigns_meta_campaign_unique();

-- ------------------------------------------------------------------ what VALUNIVO reads about a Meta campaign
ALTER TABLE meta_ad_campaigns ADD COLUMN IF NOT EXISTS meta_start_time timestamptz;   -- Meta's start_time (not created_time)
ALTER TABLE meta_ad_campaigns ADD COLUMN IF NOT EXISTS meta_stop_time timestamptz;    -- Meta's scheduled stop_time, when set
ALTER TABLE meta_ad_campaigns ADD COLUMN IF NOT EXISTS page_ids text[] NOT NULL DEFAULT '{}';   -- pages its ad sets promote
ALTER TABLE meta_ad_campaigns ADD COLUMN IF NOT EXISTS leads_synced_at timestamptz;   -- the company's own lead pull checkpoint
ALTER TABLE meta_ad_campaigns ADD COLUMN IF NOT EXISTS insights_through date;         -- last complete day fully read
ALTER TABLE meta_ad_campaigns ADD COLUMN IF NOT EXISTS insights_from date;            -- first day of the fully read range
ALTER TABLE meta_ad_campaigns ADD COLUMN IF NOT EXISTS lifecycle_checked_at timestamptz;

-- the periods the campaign actually ran, as far as VALUNIVO can establish them. A boundary is either Meta's own
-- timestamp (start_time / a passed stop_time) or the time VALUNIVO first observed the change (sync time) — never mixed up.
-- A closed period is never rewritten; a resumed campaign opens a new period.
CREATE TABLE IF NOT EXISTS meta_campaign_runs (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id            uuid NOT NULL REFERENCES marketing_companies(id) ON DELETE CASCADE,
  campaign_id           uuid NOT NULL REFERENCES meta_ad_campaigns(id) ON DELETE CASCADE,
  started_at            timestamptz NOT NULL,
  start_basis           text NOT NULL CHECK (start_basis IN ('meta_start_time', 'observed')),
  last_seen_running_at  timestamptz NOT NULL,
  stopped_at            timestamptz,
  stop_basis            text CHECK (stop_basis IS NULL OR stop_basis IN ('meta_stop_time', 'observed')),
  stop_status           text CHECK (stop_status IS NULL OR length(stop_status) <= 40),   -- Meta's effective_status when seen stopped
  created_at            timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT meta_campaign_runs_stop CHECK ((stopped_at IS NULL) = (stop_basis IS NULL) AND (stopped_at IS NULL OR stopped_at >= started_at))
);
CREATE UNIQUE INDEX IF NOT EXISTS meta_campaign_runs_open ON meta_campaign_runs (campaign_id) WHERE stopped_at IS NULL;
CREATE INDEX IF NOT EXISTS meta_campaign_runs_campaign ON meta_campaign_runs (campaign_id, started_at);

-- ------------------------------------------------------------------ lead attribution: the ad account too (set once, 092)
ALTER TABLE leads ADD COLUMN IF NOT EXISTS meta_ad_account_id text;
DO $$ BEGIN
  ALTER TABLE leads ADD CONSTRAINT leads_meta_ad_account CHECK (meta_ad_account_id IS NULL OR meta_ad_account_id ~ '^[0-9]{3,30}$');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE OR REPLACE FUNCTION leads_attribution_once() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.attribution_source IS NOT NULL AND (
       NEW.attribution_source IS DISTINCT FROM OLD.attribution_source OR NEW.attributed_at IS DISTINCT FROM OLD.attributed_at
    OR NEW.attributed_company_id IS DISTINCT FROM OLD.attributed_company_id OR NEW.meta_page_id IS DISTINCT FROM OLD.meta_page_id
    OR NEW.meta_form_id IS DISTINCT FROM OLD.meta_form_id OR NEW.meta_campaign_id IS DISTINCT FROM OLD.meta_campaign_id
    OR NEW.meta_adset_id IS DISTINCT FROM OLD.meta_adset_id OR NEW.meta_ad_id IS DISTINCT FROM OLD.meta_ad_id
    OR NEW.meta_ad_account_id IS DISTINCT FROM OLD.meta_ad_account_id) THEN
    -- the only change allowed: a company that was deleted (ON DELETE SET NULL)
    IF NOT (NEW.attributed_company_id IS NULL AND OLD.attributed_company_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM marketing_companies WHERE id = OLD.attributed_company_id)
        AND NEW.attribution_source IS NOT DISTINCT FROM OLD.attribution_source AND NEW.attributed_at IS NOT DISTINCT FROM OLD.attributed_at
        AND NEW.meta_page_id IS NOT DISTINCT FROM OLD.meta_page_id AND NEW.meta_form_id IS NOT DISTINCT FROM OLD.meta_form_id
        AND NEW.meta_campaign_id IS NOT DISTINCT FROM OLD.meta_campaign_id AND NEW.meta_adset_id IS NOT DISTINCT FROM OLD.meta_adset_id
        AND NEW.meta_ad_id IS NOT DISTINCT FROM OLD.meta_ad_id AND NEW.meta_ad_account_id IS NOT DISTINCT FROM OLD.meta_ad_account_id) THEN
      RAISE EXCEPTION 'a lead''s attribution is set once and never rewritten' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$;
