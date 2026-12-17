-- 134 — Leads: a lead is about a project OR one listed property (إعادة بيع / إيجار) (owner 2026-12-17).
-- The lead form's «المشروع» picker has three buttons: مشاريع / إعادة بيع / إيجار. Picking a listed property links the
-- lead to it instead of a project. The listings live in realestate and the leads in crm, so there is no foreign key:
-- the id, its kind and its title as it was when picked (shown on the lead without reading another database).
-- Additive only: three nullable columns, one check, and the DELETE grant of PR 130 (below). No existing row changes. Safe to re-run. PostgreSQL 16, 17 and 18.
-- Rollback:
--   ALTER TABLE leads DROP CONSTRAINT IF EXISTS leads_listing_kind, DROP COLUMN IF EXISTS listing_id,
--     DROP COLUMN IF EXISTS listing_kind, DROP COLUMN IF EXISTS listing_title;

ALTER TABLE leads ADD COLUMN IF NOT EXISTS listing_id uuid;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS listing_kind text;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS listing_title text;
DO $$ BEGIN
  ALTER TABLE leads ADD CONSTRAINT leads_listing_kind CHECK (
    (listing_id IS NULL AND listing_kind IS NULL) OR (listing_id IS NOT NULL AND listing_kind IN ('resale', 'rental')));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE INDEX IF NOT EXISTS leads_listing ON leads (listing_id) WHERE listing_id IS NOT NULL;

-- PR 130 (a stopped WhatsApp number deleted from its card): the runtime role deletes the number, its conversations and its
-- media rows (as db/roles/valunivo_app_least_privilege.sql). Only where the role already writes to the table — the
-- database that holds it (crm); a database where the layout took the table back gets nothing.
DO $$ DECLARE t text; BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'valunivo_app') THEN
    FOREACH t IN ARRAY ARRAY['whatsapp_numbers', 'whatsapp_conversations', 'whatsapp_media'] LOOP
      IF to_regclass('public.' || t) IS NOT NULL AND has_table_privilege('valunivo_app', 'public.' || t, 'INSERT') THEN
        EXECUTE format('GRANT DELETE ON %I TO valunivo_app', t);
      END IF;
    END LOOP;
  END IF;
END $$;
