-- 107 — استمارات مشاريع (Project Forms): per-project document templates (استمارة حجز / استمارة تعاقد), their immutable
-- versions, and the documents generated from them for a unit (ex_units: a reservation and its contract are one row).
-- Additive only: three new tables, triggers, eight permission keys and their role grants. Nothing existing is changed.
-- Safe to re-run (IF NOT EXISTS / CREATE OR REPLACE / ON CONFLICT / guarded DO blocks). PostgreSQL 16 and 18.
--
-- Rules kept by the database (the API keeps the rest):
--  - one default template per project and kind (partial unique index) — so provisioning can never duplicate it;
--  - a template version is immutable once written (no UPDATE / DELETE);
--  - a generated document is never deleted; a «final» one is never edited again (only superseded by a new one);
--  - one live (draft / final) document per unit and kind; older ones stay, marked superseded.
-- The default wording is NOT written here: the API creates each project's two default templates lazily and idempotently.
--
-- Historical references, not foreign keys, to the project and the unit: the owner's «مسح البيانات» (data-reset.ts) and
-- the year's clean-up empty commission_projects / ex_units with TRUNCATE. A foreign key here would make that refuse (or,
-- with CASCADE, silently delete the documents). Instead the templates and documents keep the ids they were made for plus
-- a snapshot of the names (project_name / unit_label), are never deleted, and stay readable by the office after their
-- project or unit is gone. The API checks that the project / unit exists when a template or document is created.

CREATE TABLE IF NOT EXISTS project_form_templates (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id         uuid NOT NULL,              -- commission_projects.id (a historical reference: see above)
  project_name       text NOT NULL DEFAULT '',   -- the project's name when the template was made
  kind               text NOT NULL,
  name               text NOT NULL,
  is_default         boolean NOT NULL DEFAULT false,
  status             text NOT NULL DEFAULT 'active',
  current_version_id uuid,
  draft_html         text NOT NULL DEFAULT '',
  draft_page         jsonb NOT NULL DEFAULT '{}'::jsonb,
  draft_rev          integer NOT NULL DEFAULT 1,
  created_by         uuid REFERENCES employees(id) ON DELETE SET NULL ON UPDATE CASCADE,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_by         uuid REFERENCES employees(id) ON DELETE SET NULL ON UPDATE CASCADE,
  updated_at         timestamptz NOT NULL DEFAULT now(),
  archived_by        uuid REFERENCES employees(id) ON DELETE SET NULL ON UPDATE CASCADE,
  archived_at        timestamptz,
  CONSTRAINT project_form_templates_kind CHECK (kind IN ('booking', 'contract')),
  CONSTRAINT project_form_templates_status CHECK (status IN ('active', 'archived')),
  CONSTRAINT project_form_templates_name CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  CONSTRAINT project_form_templates_default_active CHECK (NOT is_default OR status = 'active')
);
CREATE UNIQUE INDEX IF NOT EXISTS project_form_templates_one_default ON project_form_templates (project_id, kind) WHERE is_default;
CREATE INDEX IF NOT EXISTS project_form_templates_project ON project_form_templates (project_id, kind);

CREATE TABLE IF NOT EXISTS project_form_template_versions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  template_id uuid NOT NULL REFERENCES project_form_templates(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  version_no  integer NOT NULL,
  html        text NOT NULL,
  page        jsonb NOT NULL DEFAULT '{}'::jsonb,
  note        text NOT NULL DEFAULT '',
  created_by  uuid REFERENCES employees(id) ON DELETE NO ACTION ON UPDATE CASCADE,  -- NO ACTION (23503, which the clean-up scripts catch), not SET NULL (the guard refuses it) nor RESTRICT (23001 on PG 18)
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT project_form_template_versions_no CHECK (version_no >= 1),
  CONSTRAINT project_form_template_versions_unique UNIQUE (template_id, version_no)
);
DROP TRIGGER IF EXISTS project_form_template_versions_immutable ON project_form_template_versions;
CREATE TRIGGER project_form_template_versions_immutable BEFORE UPDATE OR DELETE ON project_form_template_versions
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

DO $$ BEGIN
  ALTER TABLE project_form_templates ADD CONSTRAINT project_form_templates_current_version
    FOREIGN KEY (current_version_id) REFERENCES project_form_template_versions(id) ON DELETE RESTRICT;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS project_form_documents (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  unit_id             uuid NOT NULL,             -- ex_units.id (a historical reference: see above)
  project_id          uuid NOT NULL,             -- commission_projects.id (a historical reference)
  project_name        text NOT NULL DEFAULT '',  -- the project's name when the document was generated
  unit_label          text NOT NULL DEFAULT '',  -- the unit's number when the document was generated
  kind                text NOT NULL,
  template_id         uuid NOT NULL REFERENCES project_form_templates(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  template_version_id uuid NOT NULL REFERENCES project_form_template_versions(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  version_no          integer NOT NULL,
  -- the snapshot: the template version's page settings and the values written in when it was generated
  html                text NOT NULL,
  page                jsonb NOT NULL DEFAULT '{}'::jsonb,
  field_values        jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- the document holds the client's contact / identity details (seen only with exclusive.view_client)
  restricted          boolean NOT NULL DEFAULT false,
  status              text NOT NULL DEFAULT 'draft',
  rev                 integer NOT NULL DEFAULT 1,
  created_by          uuid REFERENCES employees(id) ON DELETE NO ACTION ON UPDATE CASCADE,  -- NO ACTION (23503, which the clean-up scripts catch), not SET NULL (the guard refuses it) nor RESTRICT (23001 on PG 18)
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_by          uuid REFERENCES employees(id) ON DELETE NO ACTION ON UPDATE CASCADE,
  updated_at          timestamptz NOT NULL DEFAULT now(),
  finalized_by        uuid REFERENCES employees(id) ON DELETE NO ACTION ON UPDATE CASCADE,
  finalized_at        timestamptz,
  superseded_at       timestamptz,
  CONSTRAINT project_form_documents_kind CHECK (kind IN ('booking', 'contract')),
  CONSTRAINT project_form_documents_status CHECK (status IN ('draft', 'final', 'superseded'))
);
CREATE UNIQUE INDEX IF NOT EXISTS project_form_documents_one_live ON project_form_documents (unit_id, kind) WHERE status <> 'superseded';
CREATE INDEX IF NOT EXISTS project_form_documents_unit ON project_form_documents (unit_id, created_at DESC);
CREATE INDEX IF NOT EXISTS project_form_documents_project ON project_form_documents (project_id);

-- a generated document is never deleted; a final one changes only to «superseded» (its content stays as it was)
CREATE OR REPLACE FUNCTION project_form_documents_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'a generated document is never deleted' USING ERRCODE = '42501';
  END IF;
  IF OLD.status = 'superseded' THEN
    RAISE EXCEPTION 'a superseded document is kept as it was' USING ERRCODE = '42501';
  END IF;
  IF NEW.unit_id IS DISTINCT FROM OLD.unit_id OR NEW.project_id IS DISTINCT FROM OLD.project_id OR NEW.kind IS DISTINCT FROM OLD.kind
     OR NEW.project_name IS DISTINCT FROM OLD.project_name OR NEW.unit_label IS DISTINCT FROM OLD.unit_label
     OR NEW.template_id IS DISTINCT FROM OLD.template_id OR NEW.template_version_id IS DISTINCT FROM OLD.template_version_id
     OR NEW.version_no IS DISTINCT FROM OLD.version_no OR NEW.field_values IS DISTINCT FROM OLD.field_values
     OR NEW.created_by IS DISTINCT FROM OLD.created_by OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'a generated document keeps its origin' USING ERRCODE = '42501';
  END IF;
  IF OLD.status = 'final' AND (NEW.status <> 'superseded' OR NEW.html IS DISTINCT FROM OLD.html OR NEW.page IS DISTINCT FROM OLD.page) THEN
    RAISE EXCEPTION 'a final document is not edited' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS project_form_documents_guard ON project_form_documents;
CREATE TRIGGER project_form_documents_guard BEFORE UPDATE OR DELETE ON project_form_documents
  FOR EACH ROW EXECUTE FUNCTION project_form_documents_guard();

-- ============================================================ permissions (module «الاستمارات»)
INSERT INTO permissions (key, description) VALUES
  ('forms.templates.view', 'Project forms: view the projects'' form templates'),
  ('forms.templates.edit', 'Project forms: edit, rename and duplicate templates'),
  ('forms.templates.versions', 'Project forms: publish a template version and choose the current one'),
  ('forms.templates.archive', 'Project forms: archive / restore templates'),
  ('forms.documents.generate_booking', 'Project forms: generate a unit''s booking form'),
  ('forms.documents.generate_contract', 'Project forms: generate a unit''s contract form'),
  ('forms.documents.edit', 'Project forms: edit and finalize a generated document'),
  ('forms.documents.export', 'Project forms: preview, print and export generated documents')
ON CONFLICT (key) DO NOTHING;

INSERT INTO role_permissions (role_key, perm_key)
SELECT g.role_key, g.perm_key FROM (VALUES
  ('owner', 'forms.templates.view'), ('owner', 'forms.templates.edit'), ('owner', 'forms.templates.versions'), ('owner', 'forms.templates.archive'),
  ('owner', 'forms.documents.generate_booking'), ('owner', 'forms.documents.generate_contract'), ('owner', 'forms.documents.edit'), ('owner', 'forms.documents.export'),
  ('manager', 'forms.templates.view'), ('manager', 'forms.templates.edit'), ('manager', 'forms.templates.versions'), ('manager', 'forms.templates.archive'),
  ('manager', 'forms.documents.generate_booking'), ('manager', 'forms.documents.generate_contract'), ('manager', 'forms.documents.edit'), ('manager', 'forms.documents.export'),
  ('sales_manager', 'forms.templates.view'), ('sales_manager', 'forms.documents.generate_booking'), ('sales_manager', 'forms.documents.generate_contract'),
  ('sales_manager', 'forms.documents.edit'), ('sales_manager', 'forms.documents.export'),
  ('sales_employee', 'forms.documents.generate_booking'), ('sales_employee', 'forms.documents.edit'), ('sales_employee', 'forms.documents.export'),
  ('admin_officer', 'forms.templates.view'), ('admin_officer', 'forms.documents.generate_booking'), ('admin_officer', 'forms.documents.edit'),
  ('admin_officer', 'forms.documents.export'),
  ('accountant', 'forms.documents.export')
) AS g(role_key, perm_key)
WHERE EXISTS (SELECT 1 FROM roles r WHERE r.key = g.role_key)
ON CONFLICT DO NOTHING;
