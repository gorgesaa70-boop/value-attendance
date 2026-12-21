-- 122 — Multi-agency Meta (docs/MULTI_AGENCY_META.md).
--
-- Every marketing company (marketing_companies, 041/075) connects ITS OWN Meta identity through OAuth. Everything Meta it
-- reaches — business portfolios, its ad accounts, its clients' pages (partner access), Instagram accounts — and every
-- campaign / ad set / creative / ad it imports or publishes is stored here WITH its company_id, so no read or write can
-- cross companies. The office's existing connection (integrations 'meta', meta_pages, meta_insights_daily) is untouched:
-- it stays the legacy office connection and keeps working exactly as before.
--
-- Additive only: new tables, one new column on marketing_companies with a default. Nothing existing is rewritten, no
-- historical row is assigned to a company (see the reconciliation report, GET /integrations/meta/reconciliation).
-- Rollback: docs/MULTI_AGENCY_META.md, «Rollback» (drops only what this file creates; roll back 123 first).
-- No file contents are ever stored here: a creative's image lives in Cloudflare R2 (file_objects, 091) and on Meta
-- (its image hash); these tables hold references and metadata only.

-- ------------------------------------------------------------------ who may publish without a second person
ALTER TABLE marketing_companies ADD COLUMN IF NOT EXISTS meta_publish_policy text NOT NULL DEFAULT 'approval_required';
DO $$ BEGIN
  ALTER TABLE marketing_companies ADD CONSTRAINT marketing_companies_meta_publish_policy
    CHECK (meta_publish_policy IN ('approval_required', 'direct'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ------------------------------------------------------------------ the company's connection (one per company)
CREATE TABLE IF NOT EXISTS meta_connections (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id         uuid NOT NULL UNIQUE REFERENCES marketing_companies(id) ON DELETE CASCADE,
  status             text NOT NULL DEFAULT 'active'
                       CHECK (status IN ('active', 'expired', 'revoked', 'disconnected', 'error')),
  access_token       text,                         -- sealed (lib/secretbox.ts); NULL once disconnected / revoked
  token_expires_at   timestamptz,                  -- NULL: never expires or unknown
  meta_user_hash     text,                         -- sha256 of the Meta user id (deauthorization), never the id itself
  scopes             text[] NOT NULL DEFAULT '{}',
  missing_scopes     text[] NOT NULL DEFAULT '{}',
  connected_by_user  uuid REFERENCES marketing_company_users(id) ON DELETE SET NULL,   -- NULL = the company's own sign-in
  connected_at       timestamptz,
  last_checked_at    timestamptz,
  last_discovery_at  timestamptz,
  last_sync_at       timestamptz,                  -- the last COMPLETE successful sync
  last_sync_ok       boolean,
  sync_claimed_at    timestamptz,                  -- one scheduled sync at a time per connection
  last_error         text CHECK (last_error IS NULL OR length(last_error) <= 300),
  disconnected_at    timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT meta_connections_token CHECK (status IN ('active', 'error', 'expired') OR access_token IS NULL)
);
CREATE INDEX IF NOT EXISTS meta_connections_user ON meta_connections (meta_user_hash) WHERE meta_user_hash IS NOT NULL;

-- the OAuth state of a company's connection: single-use, bound to the company and the person who started it
-- (action_otps, used for the office, holds employees only)
CREATE TABLE IF NOT EXISTS meta_oauth_states (
  nonce_hash   text PRIMARY KEY CHECK (nonce_hash ~ '^[0-9a-f]{64}$'),
  company_id   uuid NOT NULL REFERENCES marketing_companies(id) ON DELETE CASCADE,
  user_id      uuid REFERENCES marketing_company_users(id) ON DELETE CASCADE,
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  used_at      timestamptz
);
CREATE INDEX IF NOT EXISTS meta_oauth_states_company ON meta_oauth_states (company_id, created_at DESC);

-- ------------------------------------------------------------------ what the connection reaches (verified with Meta)
CREATE TABLE IF NOT EXISTS meta_businesses (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id     uuid NOT NULL REFERENCES marketing_companies(id) ON DELETE CASCADE,
  connection_id  uuid NOT NULL REFERENCES meta_connections(id) ON DELETE CASCADE,
  business_id    text NOT NULL CHECK (business_id ~ '^[0-9]{3,30}$'),
  name           text NOT NULL DEFAULT '',
  verification   text,
  access         text NOT NULL CHECK (access IN ('OWNED', 'AGENCY_ACCESS', 'PENDING', 'REVOKED', 'UNAVAILABLE')),
  first_seen_at  timestamptz NOT NULL DEFAULT now(),
  last_seen_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, business_id)
);

CREATE TABLE IF NOT EXISTS meta_assets (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id          uuid NOT NULL REFERENCES marketing_companies(id) ON DELETE CASCADE,
  connection_id       uuid NOT NULL REFERENCES meta_connections(id) ON DELETE CASCADE,
  kind                text NOT NULL CHECK (kind IN ('ad_account', 'page', 'instagram')),
  external_id         text NOT NULL CHECK (external_id ~ '^[0-9]{3,30}$'),   -- an ad account without its «act_» prefix
  name                text NOT NULL DEFAULT '',
  business_id         text CHECK (business_id IS NULL OR business_id ~ '^[0-9]{3,30}$'),
  parent_external_id  text CHECK (parent_external_id IS NULL OR parent_external_id ~ '^[0-9]{3,30}$'),  -- an Instagram account's page
  access              text NOT NULL CHECK (access IN ('OWNED', 'AGENCY_ACCESS', 'PENDING', 'REVOKED', 'UNAVAILABLE')),
  tasks               text[] NOT NULL DEFAULT '{}',   -- what Meta lets this identity do on it (e.g. ADVERTISE, MANAGE)
  currency            text CHECK (currency IS NULL OR currency ~ '^[A-Z]{3}$'),
  timezone_name       text,
  account_status      int,                           -- Meta's ad account status (1 = active)
  page_token          text,                          -- sealed; pages only (lead reads, leadgen subscription)
  leadgen_subscribed  boolean NOT NULL DEFAULT false,
  first_seen_at       timestamptz NOT NULL DEFAULT now(),
  last_verified_at    timestamptz,
  last_error          text CHECK (last_error IS NULL OR length(last_error) <= 300),
  UNIQUE (company_id, kind, external_id),
  CONSTRAINT meta_assets_page_token CHECK (kind = 'page' OR page_token IS NULL)
);
CREATE INDEX IF NOT EXISTS meta_assets_external ON meta_assets (kind, external_id);
-- an ad account is the marketing company's own: usable (owned / granted) for ONE VALUNIVO company at a time. A second
-- company whose identity also reaches it sees it as UNAVAILABLE (claimed elsewhere) until the first loses access.
-- Pages are not limited this way: a client may grant several agencies access to its page.
CREATE UNIQUE INDEX IF NOT EXISTS meta_assets_ad_account_claim ON meta_assets (external_id)
  WHERE kind = 'ad_account' AND access IN ('OWNED', 'AGENCY_ACCESS');

-- a project (the client workspace — commission_projects, its client is the project's developer) and the company's
-- assets used for it: its ad account(s), the client's page(s), Instagram
CREATE TABLE IF NOT EXISTS meta_project_assets (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id  uuid NOT NULL REFERENCES marketing_companies(id) ON DELETE CASCADE,
  project_id  uuid NOT NULL REFERENCES commission_projects(id) ON DELETE CASCADE,
  asset_id    uuid NOT NULL REFERENCES meta_assets(id) ON DELETE CASCADE,
  created_by_user uuid REFERENCES marketing_company_users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, project_id, asset_id)
);
CREATE INDEX IF NOT EXISTS meta_project_assets_project ON meta_project_assets (project_id);

-- ------------------------------------------------------------------ the advertising hierarchy (Campaign → Ad Set → Creative → Ad)
-- lifecycle (lib/meta-agency.ts): DRAFT → PENDING_APPROVAL → APPROVED → PUBLISHING → ACTIVE / PAUSED; REJECTED, ARCHIVED, ERROR
CREATE TABLE IF NOT EXISTS meta_ad_campaigns (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id            uuid NOT NULL REFERENCES marketing_companies(id) ON DELETE CASCADE,
  ad_account_id         uuid NOT NULL REFERENCES meta_assets(id),
  project_id            uuid REFERENCES commission_projects(id) ON DELETE SET NULL,
  lead_campaign_id      uuid REFERENCES lead_campaigns(id) ON DELETE SET NULL,    -- the CRM campaign its leads go to
  meta_campaign_id      text CHECK (meta_campaign_id IS NULL OR meta_campaign_id ~ '^[0-9]{3,30}$'),
  origin                text NOT NULL CHECK (origin IN ('valunivo', 'imported')),
  lifecycle             text NOT NULL DEFAULT 'DRAFT' CHECK (lifecycle IN
                          ('DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'PUBLISHING', 'ACTIVE', 'PAUSED', 'REJECTED', 'ARCHIVED', 'ERROR')),
  external_access       text NOT NULL DEFAULT 'ok' CHECK (external_access IN ('ok', 'lost', 'changed')),
  name                  text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 400),
  objective             text,
  special_ad_categories text[] NOT NULL DEFAULT '{}',
  buying_type           text,
  daily_budget          bigint CHECK (daily_budget IS NULL OR daily_budget > 0),      -- account currency, minor units (Meta's)
  lifetime_budget       bigint CHECK (lifetime_budget IS NULL OR lifetime_budget > 0),
  bid_strategy          text,
  meta_status           text,                       -- configured status on Meta (ACTIVE / PAUSED / ARCHIVED / DELETED)
  effective_status      text,
  start_after_publish   boolean NOT NULL DEFAULT false,
  meta_created_time     timestamptz,
  meta_updated_time     timestamptz,
  last_synced_at        timestamptz,
  publish_attempts      int NOT NULL DEFAULT 0,
  publishing_since      timestamptz,
  last_error            jsonb,                      -- {message, code, subcode, userTitle, userMessage, at} — never a token
  created_by_user       uuid REFERENCES marketing_company_users(id) ON DELETE SET NULL,
  submitted_by_user     uuid REFERENCES marketing_company_users(id) ON DELETE SET NULL,
  submitted_at          timestamptz,
  decided_by_user       uuid REFERENCES marketing_company_users(id) ON DELETE SET NULL,
  decided_by_owner      boolean NOT NULL DEFAULT false,
  decided_at            timestamptz,
  decision_note         text CHECK (decision_note IS NULL OR length(decision_note) <= 500),
  published_at          timestamptz,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT meta_ad_campaigns_one_budget CHECK (daily_budget IS NULL OR lifetime_budget IS NULL),
  CONSTRAINT meta_ad_campaigns_imported CHECK (origin = 'valunivo' OR meta_campaign_id IS NOT NULL),
  CONSTRAINT meta_ad_campaigns_live CHECK (lifecycle NOT IN ('ACTIVE', 'PAUSED') OR meta_campaign_id IS NOT NULL)
);
-- a Meta campaign is managed by ONE VALUNIVO company (its leads and spend cannot be attributed twice)
CREATE UNIQUE INDEX IF NOT EXISTS meta_ad_campaigns_meta ON meta_ad_campaigns (meta_campaign_id) WHERE meta_campaign_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS meta_ad_campaigns_company ON meta_ad_campaigns (company_id, lifecycle);
CREATE INDEX IF NOT EXISTS meta_ad_campaigns_project ON meta_ad_campaigns (project_id) WHERE project_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS meta_ad_campaigns_lead_campaign ON meta_ad_campaigns (lead_campaign_id) WHERE lead_campaign_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS meta_ad_sets (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id         uuid NOT NULL REFERENCES marketing_companies(id) ON DELETE CASCADE,
  campaign_id        uuid NOT NULL REFERENCES meta_ad_campaigns(id) ON DELETE CASCADE,
  meta_adset_id      text CHECK (meta_adset_id IS NULL OR meta_adset_id ~ '^[0-9]{3,30}$'),
  name               text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 400),
  optimization_goal  text,
  billing_event      text,
  bid_strategy       text,
  bid_amount         bigint CHECK (bid_amount IS NULL OR bid_amount > 0),
  destination_type   text,
  daily_budget       bigint CHECK (daily_budget IS NULL OR daily_budget > 0),
  lifetime_budget    bigint CHECK (lifetime_budget IS NULL OR lifetime_budget > 0),
  start_time         timestamptz,
  end_time           timestamptz,
  targeting          jsonb NOT NULL DEFAULT '{}'::jsonb,
  promoted_object    jsonb,
  meta_status        text,
  effective_status   text,
  last_synced_at     timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT meta_ad_sets_one_budget CHECK (daily_budget IS NULL OR lifetime_budget IS NULL),
  CONSTRAINT meta_ad_sets_period CHECK (end_time IS NULL OR start_time IS NULL OR end_time > start_time)
);
CREATE UNIQUE INDEX IF NOT EXISTS meta_ad_sets_meta ON meta_ad_sets (meta_adset_id) WHERE meta_adset_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS meta_ad_sets_campaign ON meta_ad_sets (campaign_id);

CREATE TABLE IF NOT EXISTS meta_ad_creatives (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id         uuid NOT NULL REFERENCES marketing_companies(id) ON DELETE CASCADE,
  ad_account_id      uuid NOT NULL REFERENCES meta_assets(id),
  page_id            uuid REFERENCES meta_assets(id),
  instagram_id       uuid REFERENCES meta_assets(id),
  meta_creative_id   text CHECK (meta_creative_id IS NULL OR meta_creative_id ~ '^[0-9]{3,30}$'),
  name               text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 400),
  message            text CHECK (message IS NULL OR length(message) <= 5000),
  headline           text CHECK (headline IS NULL OR length(headline) <= 255),
  description        text CHECK (description IS NULL OR length(description) <= 255),
  link_url           text CHECK (link_url IS NULL OR (length(link_url) <= 2000 AND link_url ~ '^https://')),
  call_to_action     text,
  lead_form_id       text CHECK (lead_form_id IS NULL OR lead_form_id ~ '^[0-9]{3,30}$'),
  whatsapp           boolean NOT NULL DEFAULT false,
  image_file_id      uuid,                          -- file_objects.id (R2) — no FK: 091 may be absent on a database
  image_hash         text CHECK (image_hash IS NULL OR image_hash ~ '^[0-9a-f]{16,64}$'),   -- Meta's ad image hash
  image_mime         text,
  image_size_bytes   int CHECK (image_size_bytes IS NULL OR image_size_bytes > 0),
  image_sha256       text CHECK (image_sha256 IS NULL OR image_sha256 ~ '^[0-9a-f]{64}$'),
  created_by_user    uuid REFERENCES marketing_company_users(id) ON DELETE SET NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS meta_ad_creatives_meta ON meta_ad_creatives (meta_creative_id) WHERE meta_creative_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS meta_ad_creatives_company ON meta_ad_creatives (company_id);

CREATE TABLE IF NOT EXISTS meta_ads (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id         uuid NOT NULL REFERENCES marketing_companies(id) ON DELETE CASCADE,
  ad_set_id          uuid NOT NULL REFERENCES meta_ad_sets(id) ON DELETE CASCADE,
  creative_id        uuid REFERENCES meta_ad_creatives(id) ON DELETE SET NULL,
  meta_ad_id         text CHECK (meta_ad_id IS NULL OR meta_ad_id ~ '^[0-9]{3,30}$'),
  meta_creative_id   text,                          -- as Meta reports it (an imported ad's creative)
  name               text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 400),
  meta_status        text,
  effective_status   text,
  last_synced_at     timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS meta_ads_meta ON meta_ads (meta_ad_id) WHERE meta_ad_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS meta_ads_set ON meta_ads (ad_set_id);

-- ------------------------------------------------------------------ Meta-reported metrics, per company and level
-- (the office's meta_insights_daily stays as it is). NULL = Meta did not report it — never 0.
CREATE TABLE IF NOT EXISTS meta_agency_insights_daily (
  company_id     uuid NOT NULL REFERENCES marketing_companies(id) ON DELETE CASCADE,
  level          text NOT NULL CHECK (level IN ('campaign', 'adset', 'ad')),
  meta_object_id text NOT NULL CHECK (meta_object_id ~ '^[0-9]{3,30}$'),
  meta_campaign_id text NOT NULL CHECK (meta_campaign_id ~ '^[0-9]{3,30}$'),
  day            date NOT NULL,
  currency       text CHECK (currency IS NULL OR currency ~ '^[A-Z]{3}$'),
  impressions    bigint CHECK (impressions IS NULL OR impressions >= 0),
  reach          bigint CHECK (reach IS NULL OR reach >= 0),
  clicks         bigint CHECK (clicks IS NULL OR clicks >= 0),
  spend          numeric(16, 2) CHECK (spend IS NULL OR spend >= 0),
  cpm            numeric(16, 4),
  cpc            numeric(16, 4),
  ctr            numeric(12, 6),
  leads          bigint CHECK (leads IS NULL OR leads >= 0),
  cost_per_lead  numeric(16, 4),
  fetched_at     timestamptz NOT NULL,
  PRIMARY KEY (company_id, level, meta_object_id, day)
);
CREATE INDEX IF NOT EXISTS meta_agency_insights_campaign ON meta_agency_insights_daily (company_id, meta_campaign_id, day);

-- ------------------------------------------------------------------ sync / publish jobs (what ran, for whom, with what result)
CREATE TABLE IF NOT EXISTS meta_sync_jobs (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id    uuid NOT NULL REFERENCES marketing_companies(id) ON DELETE CASCADE,
  kind          text NOT NULL CHECK (kind IN ('discover', 'import', 'sync', 'insights', 'leads', 'publish')),
  status        text NOT NULL CHECK (status IN ('running', 'succeeded', 'partial', 'failed')),
  started_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz,
  stats         jsonb NOT NULL DEFAULT '{}'::jsonb,
  error         text CHECK (error IS NULL OR length(error) <= 300),
  requested_by_user uuid REFERENCES marketing_company_users(id) ON DELETE SET NULL,
  scheduled     boolean NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS meta_sync_jobs_company ON meta_sync_jobs (company_id, started_at DESC);
