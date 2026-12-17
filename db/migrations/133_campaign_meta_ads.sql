-- 133 — a campaign's Meta ads (owner 2026-12-17).
-- A Click-to-WhatsApp message carries the ad's id, not its campaign's. When VALUNIVO cannot ask Meta which campaign the
-- ad belongs to (the ad account is a marketing company's and is not shared), the office writes the ads' ids on the
-- campaign itself: a message from one of them joins that campaign. One ad feeds one campaign (checked by the API).
-- Additive and safe to re-run. PostgreSQL 16 and 18. crm owns lead_campaigns; the other databases hold a read-only copy
-- where this column is always empty (api/src/split/replicas.ts, REPLICA_REDACT).
-- Rollback: ALTER TABLE lead_campaigns DROP COLUMN IF EXISTS meta_ad_ids;

ALTER TABLE lead_campaigns ADD COLUMN IF NOT EXISTS meta_ad_ids text[] NOT NULL DEFAULT '{}';
DO $$ BEGIN
  ALTER TABLE lead_campaigns ADD CONSTRAINT lead_campaigns_meta_ad_ids CHECK (cardinality(meta_ad_ids) <= 200);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE INDEX IF NOT EXISTS lead_campaigns_meta_ad_ids ON lead_campaigns USING gin (meta_ad_ids);
