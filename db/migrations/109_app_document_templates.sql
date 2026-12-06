-- 109 — قوالب مستندات التطبيق (application document templates): an editable layout for the documents the app already
-- prints (إيصالات الصرف / التحويل، بيان الراتب …; the list is api/src/lib/app-doc-types.ts), with immutable versions,
-- and the issued copies that keep a printed document the same after the template changes.
-- Additive only: three new tables, triggers, three permission keys and their role grants. Nothing existing changes:
-- until a version of a document type is published, the app prints that document exactly as before (its built-in layout).
-- No foreign key to any table the owner's data reset or clean-ups empty (only employees and these tables).
-- Safe to re-run. PostgreSQL 16 and 18.
-- Rollback (nothing else depends on them):
--   DROP TABLE IF EXISTS app_doc_issues, app_doc_templates, app_doc_template_versions CASCADE;
--   DELETE FROM role_permissions WHERE perm_key LIKE 'doc_templates.%'; DELETE FROM permissions WHERE key LIKE 'doc_templates.%';

CREATE TABLE IF NOT EXISTS app_doc_templates (
  doc_type           text PRIMARY KEY,                       -- a key of the registry (app-doc-types.ts)
  current_version_id uuid,                                   -- NULL: the app prints its built-in layout
  draft_html         text NOT NULL DEFAULT '',
  draft_page         jsonb NOT NULL DEFAULT '{}'::jsonb,
  draft_rev          integer NOT NULL DEFAULT 1,
  created_by         uuid REFERENCES employees(id) ON DELETE SET NULL ON UPDATE CASCADE,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_by         uuid REFERENCES employees(id) ON DELETE SET NULL ON UPDATE CASCADE,
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT app_doc_templates_type CHECK (doc_type ~ '^[a-z][a-z0-9_]{1,59}$')
);

CREATE TABLE IF NOT EXISTS app_doc_template_versions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  doc_type    text NOT NULL REFERENCES app_doc_templates(doc_type) ON DELETE RESTRICT ON UPDATE CASCADE,
  version_no  integer NOT NULL,
  html        text NOT NULL,
  page        jsonb NOT NULL DEFAULT '{}'::jsonb,
  note        text NOT NULL DEFAULT '',
  created_by  uuid REFERENCES employees(id) ON DELETE NO ACTION ON UPDATE CASCADE,  -- NO ACTION (23503, which the clean-up scripts catch), not SET NULL (the guard refuses it) nor RESTRICT (23001 on PG 18)
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT app_doc_template_versions_no CHECK (version_no >= 1),
  CONSTRAINT app_doc_template_versions_unique UNIQUE (doc_type, version_no)
);
DROP TRIGGER IF EXISTS app_doc_template_versions_immutable ON app_doc_template_versions;
CREATE TRIGGER app_doc_template_versions_immutable BEFORE UPDATE OR DELETE ON app_doc_template_versions
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
DO $$ BEGIN
  ALTER TABLE app_doc_templates ADD CONSTRAINT app_doc_templates_current_version
    FOREIGN KEY (current_version_id) REFERENCES app_doc_template_versions(id) ON DELETE RESTRICT;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- An issued document: the template version it was printed with and the values written in. Printing the same record
-- with the same values again gives the same document, whatever the template has become since. It is found only by
-- someone who sends the same values (values_hash), so it never shows anyone a record they did not already have.
CREATE TABLE IF NOT EXISTS app_doc_issues (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  doc_type            text NOT NULL REFERENCES app_doc_templates(doc_type) ON DELETE RESTRICT ON UPDATE CASCADE,
  source_key          text NOT NULL,                         -- the record it is about, e.g. «expense:<id>»
  values_hash         text NOT NULL,                         -- sha256 of the type, the source and the values
  template_version_id uuid NOT NULL REFERENCES app_doc_template_versions(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  field_values        jsonb NOT NULL,
  issued_by           uuid REFERENCES employees(id) ON DELETE NO ACTION ON UPDATE CASCADE,  -- NO ACTION (23503, which the clean-up scripts catch), not SET NULL (the guard refuses it) nor RESTRICT (23001 on PG 18)
  issued_at           timestamptz NOT NULL DEFAULT now(),
  print_count         integer NOT NULL DEFAULT 1,
  last_printed_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT app_doc_issues_source CHECK (length(source_key) BETWEEN 1 AND 200),
  CONSTRAINT app_doc_issues_one UNIQUE (doc_type, values_hash)
);
CREATE INDEX IF NOT EXISTS app_doc_issues_source ON app_doc_issues (doc_type, source_key);

-- an issued document keeps what it was printed with (only its print count moves)
CREATE OR REPLACE FUNCTION app_doc_issues_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'an issued document is never deleted' USING ERRCODE = '42501'; END IF;
  IF NEW.doc_type IS DISTINCT FROM OLD.doc_type OR NEW.source_key IS DISTINCT FROM OLD.source_key OR NEW.values_hash IS DISTINCT FROM OLD.values_hash
     OR NEW.template_version_id IS DISTINCT FROM OLD.template_version_id OR NEW.field_values IS DISTINCT FROM OLD.field_values
     OR NEW.issued_by IS DISTINCT FROM OLD.issued_by OR NEW.issued_at IS DISTINCT FROM OLD.issued_at THEN
    RAISE EXCEPTION 'an issued document keeps what it was printed with' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS app_doc_issues_guard ON app_doc_issues;
CREATE TRIGGER app_doc_issues_guard BEFORE UPDATE OR DELETE ON app_doc_issues FOR EACH ROW EXECUTE FUNCTION app_doc_issues_guard();

INSERT INTO permissions (key, description) VALUES
  ('doc_templates.view', 'Document templates: view the application''s document templates and their versions'),
  ('doc_templates.edit', 'Document templates: edit a document template''s draft'),
  ('doc_templates.publish', 'Document templates: publish a version, restore an older one, or go back to the built-in layout')
ON CONFLICT (key) DO NOTHING;

INSERT INTO role_permissions (role_key, perm_key)
SELECT g.role_key, g.perm_key FROM (VALUES
  ('owner', 'doc_templates.view'), ('owner', 'doc_templates.edit'), ('owner', 'doc_templates.publish'),
  ('manager', 'doc_templates.view'), ('manager', 'doc_templates.edit'), ('manager', 'doc_templates.publish')
) AS g(role_key, perm_key)
WHERE EXISTS (SELECT 1 FROM roles r WHERE r.key = g.role_key)
ON CONFLICT DO NOTHING;
