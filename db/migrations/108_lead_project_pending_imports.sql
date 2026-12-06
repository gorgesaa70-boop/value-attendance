-- 108 — Leads: «هيتحدد بعد المكالمة» as a stored state, and safe (idempotent) Excel / CSV imports.
-- Additive only: one column with a default, one check, one trigger, one new table. No existing row changes meaning:
-- every existing lead gets project_pending = false (a lead added earlier with «هيتحدد بعد المكالمة» was stored with no
-- project and nothing else, so it cannot be told apart now — it stays «no project»).
-- Safe to re-run. PostgreSQL 16 and 18.
-- Rollback:
--   DROP TRIGGER IF EXISTS leads_project_pending_clear ON leads; DROP FUNCTION IF EXISTS leads_project_pending_clear();
--   ALTER TABLE leads DROP CONSTRAINT IF EXISTS leads_project_pending_no_project, DROP COLUMN IF EXISTS project_pending;
--   DROP TABLE IF EXISTS lead_imports;

-- «هيتحدد بعد المكالمة»: the lead has no project YET, on purpose (decided after the first call). A lead with no project
-- for another reason (a Meta / website form, a marketing company, an old record) keeps project_pending = false.
-- No fake project, no invalid reference: project_id stays NULL while it is pending.
ALTER TABLE leads ADD COLUMN IF NOT EXISTS project_pending boolean NOT NULL DEFAULT false;
DO $$ BEGIN
  ALTER TABLE leads ADD CONSTRAINT leads_project_pending_no_project CHECK (NOT project_pending OR project_id IS NULL);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- whichever screen sets the real project later (the lead's edit, «تعديل جماعي», a deal …), the pending mark goes with it
CREATE OR REPLACE FUNCTION leads_project_pending_clear() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.project_id IS NOT NULL THEN NEW.project_pending := false; END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS leads_project_pending_clear ON leads;
CREATE TRIGGER leads_project_pending_clear BEFORE INSERT OR UPDATE OF project_id, project_pending ON leads
  FOR EACH ROW EXECUTE FUNCTION leads_project_pending_clear();

-- One row per import request (each chunk of a file has its own key, made by the app before the first try).
-- A retry with the same key — after a lost connection, a time-out, a double tap — returns the stored result and adds
-- nothing. The result holds counts and row numbers with reasons only (no names or phone numbers).
CREATE TABLE IF NOT EXISTS lead_imports (
  import_key  uuid PRIMARY KEY,
  actor_id    uuid NOT NULL REFERENCES employees(id) ON DELETE NO ACTION ON UPDATE CASCADE,
  file_name   text NOT NULL DEFAULT '',
  row_count   integer NOT NULL,
  result      jsonb NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS lead_imports_actor ON lead_imports (actor_id, created_at DESC);
