-- rollback of 125_r2_only_refs.sql. Refuses while anything 125 added holds data (a receipt in R2, a form's data, an
-- image row, a file record of a new category): rolling back then would lose a reference, so it is never done silently.
-- Never run by tests against a real database other than a throw-away one.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM wallet_attachments WHERE content_file_id IS NOT NULL)
     OR EXISTS (SELECT 1 FROM employee_documents WHERE form_data IS NOT NULL)
     OR (to_regclass('public.project_form_images') IS NOT NULL AND EXISTS (SELECT 1 FROM project_form_images))
     OR (to_regclass('public.app_doc_images') IS NOT NULL AND EXISTS (SELECT 1 FROM app_doc_images))
     OR EXISTS (SELECT 1 FROM file_objects WHERE category IN ('wallet_attachment', 'form_image', 'doc_image') OR mime = 'image/gif') THEN
    RAISE EXCEPTION '125 rollback refused: R2 references / form data created under 125 exist (move them back first)' USING ERRCODE = '55000';
  END IF;
END $$;
DROP TRIGGER IF EXISTS wallet_attachments_file_ref ON wallet_attachments;
DROP TRIGGER IF EXISTS wallet_attachments_file_protect ON wallet_attachments;
DROP TRIGGER IF EXISTS wallet_attachments_file_ref_truncate ON wallet_attachments;
ALTER TABLE wallet_attachments DROP CONSTRAINT IF EXISTS wallet_attachments_file_source;
ALTER TABLE wallet_attachments DROP CONSTRAINT IF EXISTS wallet_attachments_mime_check;
ALTER TABLE wallet_attachments ADD CONSTRAINT wallet_attachments_mime_check CHECK (mime IN ('image/jpeg', 'image/png', 'image/webp', 'application/pdf'));
DROP TRIGGER IF EXISTS wallet_attachments_append_only_delete ON wallet_attachments;
DROP TRIGGER IF EXISTS wallet_attachments_append_only ON wallet_attachments;
CREATE TRIGGER wallet_attachments_append_only BEFORE UPDATE OR DELETE ON wallet_attachments
  FOR EACH ROW EXECUTE FUNCTION wallet_append_only();   -- as 102 left it
DROP INDEX IF EXISTS wallet_attachments_content_file_id_one;
ALTER TABLE wallet_attachments DROP COLUMN IF EXISTS content_file_id;
ALTER TABLE wallet_attachments ALTER COLUMN content SET NOT NULL;
ALTER TABLE employee_documents DROP CONSTRAINT IF EXISTS employee_documents_form_data_json;
ALTER TABLE employee_documents DROP CONSTRAINT IF EXISTS employee_documents_file_source;
ALTER TABLE employee_documents ADD CONSTRAINT employee_documents_file_source CHECK (num_nonnulls(content, content_file_id) = 1);
ALTER TABLE employee_documents DROP COLUMN IF EXISTS form_data;
DROP TABLE IF EXISTS project_form_images;
DROP TABLE IF EXISTS app_doc_images;
-- file_is_referenced / the constraints of file_objects: as 091 left them
CREATE OR REPLACE FUNCTION file_is_referenced(fid uuid, cat text) RETURNS boolean LANGUAGE plpgsql VOLATILE AS $$
DECLARE tbl text; col text; hit boolean;
BEGIN
  CASE cat
    WHEN 'employee_photo' THEN tbl := 'employees'; col := 'photo_file_id';
    WHEN 'employee_document' THEN tbl := 'employee_documents'; col := 'content_file_id';
    WHEN 'attendance_selfie' THEN tbl := 'attendance_selfies'; col := 'image_file_id';
    WHEN 'advance_attachment' THEN tbl := 'advance_requests'; col := 'attachment_file_id';
    WHEN 'receipt_attachment' THEN tbl := 'cash_receipts'; col := 'attachment_file_id';
    WHEN 'expense_attachment' THEN tbl := 'cash_expenses'; col := 'attachment_file_id';
    WHEN 'cash_attachment' THEN tbl := 'cash_attachments'; col := 'attachment_file_id';
    WHEN 'adjustment_attachment' THEN tbl := 'salary_adjustments'; col := 'attachment_file_id';
    WHEN 'unit_sale_attachment' THEN tbl := 'unit_sales'; col := 'attachment_file_id';
    WHEN 'lead_attachment' THEN tbl := 'lead_attachments'; col := 'data_file_id';
    WHEN 'unit_file' THEN tbl := 'ex_unit_files'; col := 'data_file_id';
    WHEN 'marketing_company_file' THEN tbl := 'marketing_company_files'; col := 'data_file_id';
    WHEN 'project_image' THEN tbl := 'project_images'; col := 'data_file_id';
    WHEN 'developer_image' THEN tbl := 'developer_images'; col := 'data_file_id';
    WHEN 'listing_photo' THEN tbl := 'brokerage_listing_photos'; col := 'data_file_id';
    WHEN 'company_logo' THEN tbl := 'company_assets'; col := 'data_file_id';
    ELSE RAISE EXCEPTION 'unknown file category %', cat;
  END CASE;
  EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I WHERE %I = $1)', tbl, col) INTO hit USING fid;
  RETURN hit;
END $$;
ALTER TABLE file_objects DROP CONSTRAINT IF EXISTS file_objects_category_check;
ALTER TABLE file_objects ADD CONSTRAINT file_objects_category_check CHECK (category IN ('employee_photo', 'employee_document',
  'attendance_selfie', 'advance_attachment', 'receipt_attachment', 'expense_attachment', 'cash_attachment', 'adjustment_attachment',
  'unit_sale_attachment', 'lead_attachment', 'unit_file', 'marketing_company_file', 'project_image', 'developer_image', 'listing_photo',
  'company_logo'));
ALTER TABLE file_objects DROP CONSTRAINT IF EXISTS file_objects_mime_check;
ALTER TABLE file_objects ADD CONSTRAINT file_objects_mime_check CHECK (mime IN ('image/jpeg', 'image/png', 'image/webp', 'application/pdf',
  'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'));
-- the guards as 091 / 083 left them
CREATE OR REPLACE FUNCTION employee_documents_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.employee_id IS NULL THEN RETURN OLD; END IF;  -- abandoned staged upload
    -- a form (استمارة), deleted through the API by someone allowed to (va.form_delete = that form's id, or '*' for the reset)
    IF OLD.kind = 'other' AND current_setting('va.form_delete', true) IN (OLD.id::text, '*')
       AND (OLD.file_name LIKE 'custody-receipt-%' OR OLD.file_name LIKE 'laptop-receipt-%' OR OLD.file_name LIKE 'client-intro-%'
            OR OLD.file_name LIKE 'confidentiality-%') THEN  -- 135
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'Employee documents are never deleted; replace them instead' USING ERRCODE = '42501';
  END IF;
  IF NEW.content IS DISTINCT FROM OLD.content OR NEW.content_file_id IS DISTINCT FROM OLD.content_file_id OR NEW.mime <> OLD.mime OR NEW.kind <> OLD.kind
     OR NEW.file_name <> OLD.file_name OR NEW.uploaded_by <> OLD.uploaded_by OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'Uploaded documents are preserved exactly as uploaded' USING ERRCODE = '42501';
  END IF;
  IF OLD.employee_id IS NOT NULL AND NEW.employee_id IS DISTINCT FROM OLD.employee_id THEN
    RAISE EXCEPTION 'A document cannot move to another employee' USING ERRCODE = '42501';
  END IF;
  IF OLD.replaced_at IS NOT NULL AND (NEW.replaced_at IS DISTINCT FROM OLD.replaced_at
       OR (OLD.replaced_by IS NOT NULL AND NEW.replaced_by IS DISTINCT FROM OLD.replaced_by)) THEN
    RAISE EXCEPTION 'Document history is permanent' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
DO $do$ BEGIN
  IF to_regproc('fy_closed_period_guard') IS NOT NULL THEN
    EXECUTE $fn$
CREATE OR REPLACE FUNCTION fy_closed_period_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  y_new int := CASE WHEN TG_OP IN ('INSERT','UPDATE') THEN extract(year FROM NEW.period)::int END;
  y_old int := CASE WHEN TG_OP IN ('UPDATE','DELETE') THEN extract(year FROM OLD.period)::int END;
  hit int;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    -- only what changes the money matters: the month, the amount, the status (a note / a decision stamp alone is fine)
    IF (to_jsonb(NEW) - ARRAY['note','reason','decided_at','decided_by','cancelled_at','cancelled_by','included_at','submitted_at','return_reason'])
       IS NOT DISTINCT FROM (to_jsonb(OLD) - ARRAY['note','reason','decided_at','decided_by','cancelled_at','cancelled_by','included_at','submitted_at','return_reason'])
       AND NEW.period IS NOT DISTINCT FROM OLD.period THEN
      RETURN NEW;
    END IF;
  END IF;
  SELECT fiscal_year INTO hit FROM fy_closings
   WHERE status = 'closed' AND fiscal_year IN (y_new, y_old) ORDER BY fiscal_year LIMIT 1;
  IF hit IS NOT NULL THEN
    RAISE EXCEPTION 'السنة المالية % مقفولة — مينفعش تضيف أو تعدّل أو تمسح سجل مالي لشهر جواها', hit USING ERRCODE = '42501';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$;
$fn$;
  END IF;
END $do$;
-- 5: the history guards exactly as 107 / 109 made them
DO $$ BEGIN
  IF to_regclass('public.project_form_template_versions') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS project_form_template_versions_immutable ON project_form_template_versions;
    CREATE TRIGGER project_form_template_versions_immutable BEFORE UPDATE OR DELETE ON project_form_template_versions
      FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
  END IF;
  IF to_regclass('public.app_doc_template_versions') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS app_doc_template_versions_immutable ON app_doc_template_versions;
    CREATE TRIGGER app_doc_template_versions_immutable BEFORE UPDATE OR DELETE ON app_doc_template_versions
      FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
  END IF;
END $$;
DO $do$ BEGIN
  IF to_regproc('project_form_documents_guard') IS NOT NULL THEN
    EXECUTE $fn$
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
$fn$;
  END IF;
END $do$;
DROP FUNCTION IF EXISTS template_version_guard();
DROP FUNCTION IF EXISTS html_backfill_change(jsonb, jsonb);
DROP FUNCTION IF EXISTS html_images_only_changed(text, text);
INSERT INTO schema_migration_rollbacks (name, reason) VALUES ('125_r2_only_refs.sql', 'rolled back (125_rollback.sql) before any 125 reference existed');
-- the schema_migrations row of 125 (if it was applied by migrate-core) is KEPT on purpose, as 091's
