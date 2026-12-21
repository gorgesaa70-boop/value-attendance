-- 125 — R2-only file storage, step 1 of 3: the references and metadata the remaining Postgres-stored files need.
-- PROPOSED: not applied anywhere; production only with the owner's approval. ADDITIVE ONLY: no row is changed, no
-- column dropped, nothing cleared. Needs 091 (file_objects). Safe to re-run. PostgreSQL 16 and 18.
--
--   126 (enforcement) forbids new content in every legacy column and embedded images in HTML (after the HTML backfill);
--   127 (lock) makes every legacy column NULL-only (validated) once the approved backfill switch emptied them.
--   Neither is part of this file.
--
-- What it adds:
--   1. file categories wallet_attachment (core), form_image (finance: project forms), doc_image (core: app documents);
--      image/gif becomes an accepted type (by its own bytes, like the others).
--   2. wallet_attachments.content_file_id (the receipt in R2); content becomes nullable; exactly one source.
--   3. employee_documents.form_data (jsonb): the generated forms (custody receipt, client intro) are structured
--      application data, not files; they move out of the bytea column (126 moves the 2 existing rows).
--   4. project_form_images / app_doc_images: one row per distinct image (SHA-256) a template or document refers to as
--      <img src="va-file:form_image/<uuid>"> / "va-file:doc_image/<uuid>". The image row holds the file's reference
--      (ref_count 1) for as long as any document may show it: never deleted.
--
-- Rollback: db/proposed/125_rollback.sql (refuses while any new column / table holds data).

DO $$ BEGIN
  IF to_regclass('public.file_objects') IS NULL THEN
    RAISE EXCEPTION '125 needs 091 (file_objects) installed first' USING ERRCODE = '55000';
  END IF;
  IF EXISTS (SELECT 1 FROM schema_migration_rollbacks WHERE name = '125_r2_only_refs.sql' AND reinstated_at IS NULL) THEN
    RAISE EXCEPTION '125_r2_only_refs.sql was rolled back on purpose (schema_migration_rollbacks); only an approved reinstatement migration may re-apply it'
      USING ERRCODE = '55000';
  END IF;
END $$;

-- 1. categories and types --------------------------------------------------------------------------------------------
ALTER TABLE file_objects DROP CONSTRAINT IF EXISTS file_objects_category_check;
ALTER TABLE file_objects ADD CONSTRAINT file_objects_category_check CHECK (category IN ('employee_photo', 'employee_document',
  'attendance_selfie', 'advance_attachment', 'receipt_attachment', 'expense_attachment', 'cash_attachment', 'adjustment_attachment',
  'unit_sale_attachment', 'lead_attachment', 'unit_file', 'marketing_company_file', 'project_image', 'developer_image', 'listing_photo',
  'company_logo', 'wallet_attachment', 'form_image', 'doc_image'));
ALTER TABLE file_objects DROP CONSTRAINT IF EXISTS file_objects_mime_check;
ALTER TABLE file_objects ADD CONSTRAINT file_objects_mime_check CHECK (mime IN ('image/jpeg', 'image/png', 'image/webp', 'image/gif',
  'application/pdf', 'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  -- migration 132 (WhatsApp files): listed here too, so applying this file after it never narrows the list
  'application/vnd.openxmlformats-officedocument.presentationml.presentation', 'application/vnd.ms-excel', 'application/vnd.ms-powerpoint',
  'text/plain', 'audio/ogg', 'audio/mpeg', 'audio/mp4', 'audio/aac', 'audio/amr', 'video/mp4', 'video/3gpp'));

-- access_class is a generated column (091); PostgreSQL 17+ can change its expression in place. On 16 the new
-- categories read NULL there (nothing in the API reads access_class; authorization is by the business row).
DO $$ BEGIN
  IF current_setting('server_version_num')::int >= 170000
     AND NOT EXISTS (SELECT 1 FROM pg_attrdef d JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum
                      WHERE d.adrelid = 'file_objects'::regclass AND a.attname = 'access_class'
                        AND pg_get_expr(d.adbin, d.adrelid) LIKE '%doc_image%') THEN
    EXECUTE $x$ALTER TABLE file_objects ALTER COLUMN access_class SET EXPRESSION AS (CASE category
      WHEN 'employee_photo' THEN 'hr' WHEN 'employee_document' THEN 'hr' WHEN 'attendance_selfie' THEN 'attendance'
      WHEN 'advance_attachment' THEN 'payroll' WHEN 'receipt_attachment' THEN 'finance' WHEN 'expense_attachment' THEN 'finance'
      WHEN 'cash_attachment' THEN 'finance' WHEN 'adjustment_attachment' THEN 'payroll' WHEN 'unit_sale_attachment' THEN 'contract'
      WHEN 'lead_attachment' THEN 'crm' WHEN 'unit_file' THEN 'contract' WHEN 'marketing_company_file' THEN 'contract'
      WHEN 'project_image' THEN 'business' WHEN 'developer_image' THEN 'business' WHEN 'listing_photo' THEN 'business'
      WHEN 'company_logo' THEN 'internal' WHEN 'wallet_attachment' THEN 'finance' WHEN 'form_image' THEN 'contract'
      WHEN 'doc_image' THEN 'internal' END)$x$;
  END IF;
END $$;

-- 4 (first: the reference function below names them). Template / document images -------------------------------------
CREATE TABLE IF NOT EXISTS project_form_images (
  file_id     uuid PRIMARY KEY REFERENCES file_objects(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  sha256      text NOT NULL UNIQUE CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  -- a copied logo: the file it was copied from (developer_image / company_logo; another database after the split,
  -- so no foreign key) — the next document reuses the copy without downloading the logo again
  copied_from uuid UNIQUE,
  mime        text NOT NULL CHECK (mime IN ('image/jpeg', 'image/png', 'image/webp', 'image/gif')),
  size_bytes  integer NOT NULL CHECK (size_bytes BETWEEN 1 AND 2000000),
  created_by  uuid REFERENCES employees(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS app_doc_images (
  file_id     uuid PRIMARY KEY REFERENCES file_objects(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  sha256      text NOT NULL UNIQUE CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  -- a copied logo: the file it was copied from (developer_image / company_logo; another database after the split,
  -- so no foreign key) — the next document reuses the copy without downloading the logo again
  copied_from uuid UNIQUE,
  mime        text NOT NULL CHECK (mime IN ('image/jpeg', 'image/png', 'image/webp', 'image/gif')),
  size_bytes  integer NOT NULL CHECK (size_bytes BETWEEN 1 AND 2000000),
  created_by  uuid REFERENCES employees(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS project_form_images_created_by ON project_form_images (created_by);
CREATE INDEX IF NOT EXISTS app_doc_images_created_by ON app_doc_images (created_by);
COMMENT ON TABLE project_form_images IS 'R2 images of project-form templates / documents (125): referenced from HTML as va-file:form_image/<file_id>; never deleted.';
COMMENT ON TABLE app_doc_images IS 'R2 images of app document templates (125): referenced from HTML as va-file:doc_image/<file_id>; never deleted.';

-- 2. wallet receipts ---------------------------------------------------------------------------------------------------
ALTER TABLE wallet_attachments ADD COLUMN IF NOT EXISTS content_file_id uuid REFERENCES file_objects(id) ON DELETE RESTRICT ON UPDATE RESTRICT;
CREATE UNIQUE INDEX IF NOT EXISTS wallet_attachments_content_file_id_one ON wallet_attachments (content_file_id) WHERE content_file_id IS NOT NULL;
ALTER TABLE wallet_attachments ALTER COLUMN content DROP NOT NULL;
ALTER TABLE wallet_attachments DROP CONSTRAINT IF EXISTS wallet_attachments_mime_check;
ALTER TABLE wallet_attachments ADD CONSTRAINT wallet_attachments_mime_check
  CHECK (mime IN ('image/jpeg', 'image/png', 'image/webp', 'image/gif', 'application/pdf'));

-- a receipt stays append-only (102), with ONE exception: the approved backfill switch moving its old bytes to R2 —
-- content → NULL and content_file_id set, every other column unchanged (files-backfill.ts link)
DROP TRIGGER IF EXISTS wallet_attachments_append_only ON wallet_attachments;
DROP TRIGGER IF EXISTS wallet_attachments_append_only_delete ON wallet_attachments;
CREATE TRIGGER wallet_attachments_append_only BEFORE UPDATE ON wallet_attachments FOR EACH ROW
  WHEN (NOT (OLD.content IS NOT NULL AND NEW.content IS NULL AND OLD.content_file_id IS NULL AND NEW.content_file_id IS NOT NULL
             AND (NEW.id, NEW.transaction_id, NEW.repayment_id, NEW.shared_expense_id, NEW.uploaded_by, NEW.file_name, NEW.mime, NEW.size_bytes, NEW.created_at)
                 IS NOT DISTINCT FROM
                 (OLD.id, OLD.transaction_id, OLD.repayment_id, OLD.shared_expense_id, OLD.uploaded_by, OLD.file_name, OLD.mime, OLD.size_bytes, OLD.created_at)))
  EXECUTE FUNCTION wallet_append_only();
CREATE TRIGGER wallet_attachments_append_only_delete BEFORE DELETE ON wallet_attachments FOR EACH ROW EXECUTE FUNCTION wallet_append_only();

-- 3. structured form data ----------------------------------------------------------------------------------------------
ALTER TABLE employee_documents ADD COLUMN IF NOT EXISTS form_data jsonb;

-- the guards that keep a document / a closed year's record "exactly as recorded" allow exactly ONE more change each:
-- the approved backfill switch moving the old bytes to R2 (bytes → NULL, the R2 reference set, nothing else changed),
-- and, for a generated form, 126 moving its JSON from the bytea column to form_data (the same JSON). Nothing else.
-- employee_documents: 091's guard verbatim, plus those two moves and form_data as permanent as the content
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
  IF NOT (
       -- R2-only (125): the approved switch — the same document, its bytes now in R2
       (OLD.content IS NOT NULL AND NEW.content IS NULL AND OLD.content_file_id IS NULL AND NEW.content_file_id IS NOT NULL
        AND NEW.form_data IS NOT DISTINCT FROM OLD.form_data)
       -- R2-only (126): a generated form's JSON moved to form_data, unchanged
    OR (OLD.content IS NOT NULL AND NEW.content IS NULL AND OLD.content_file_id IS NULL AND NEW.content_file_id IS NULL
        AND OLD.form_data IS NULL AND OLD.mime = 'application/json' AND NEW.form_data = convert_from(OLD.content, 'UTF8')::jsonb))
     AND (NEW.content IS DISTINCT FROM OLD.content OR NEW.content_file_id IS DISTINCT FROM OLD.content_file_id
          OR NEW.form_data IS DISTINCT FROM OLD.form_data) THEN
    RAISE EXCEPTION 'Uploaded documents are preserved exactly as uploaded' USING ERRCODE = '42501';
  END IF;
  IF NEW.mime <> OLD.mime OR NEW.kind <> OLD.kind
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

-- a closed year's advance / salary adjustment (083's guard, when installed): its photo may move to R2, nothing else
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
    -- R2-only (125): the approved switch moving the record's photo to R2 (the same photo; nothing else changes)
    IF to_jsonb(OLD) ? 'attachment' AND to_jsonb(OLD) ? 'attachment_file_id'
       AND to_jsonb(OLD) ->> 'attachment' IS NOT NULL AND to_jsonb(NEW) ->> 'attachment' IS NULL
       AND to_jsonb(OLD) ->> 'attachment_file_id' IS NULL AND to_jsonb(NEW) ->> 'attachment_file_id' IS NOT NULL
       AND (to_jsonb(NEW) - ARRAY['attachment','attachment_file_id']) IS NOT DISTINCT FROM (to_jsonb(OLD) - ARRAY['attachment','attachment_file_id']) THEN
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

-- every reference of every category (091's function plus the three new ones)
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
    WHEN 'wallet_attachment' THEN tbl := 'wallet_attachments'; col := 'content_file_id';
    WHEN 'form_image' THEN tbl := 'project_form_images'; col := 'file_id';
    WHEN 'doc_image' THEN tbl := 'app_doc_images'; col := 'file_id';
    ELSE RAISE EXCEPTION 'unknown file category %', cat;
  END CASE;
  EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I WHERE %I = $1)', tbl, col) INTO hit USING fid;
  RETURN hit;
END $$;

DO $$ BEGIN
  -- wallet: exactly one source (the bytes, until the backfill, or the R2 file)
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'wallet_attachments_file_source') THEN
    ALTER TABLE wallet_attachments ADD CONSTRAINT wallet_attachments_file_source CHECK (num_nonnulls(content, content_file_id) = 1);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'wallet_attachments_file_ref' AND tgrelid = 'wallet_attachments'::regclass) THEN
    CREATE TRIGGER wallet_attachments_file_ref AFTER INSERT OR UPDATE OF content_file_id, size_bytes, mime OR DELETE ON wallet_attachments
      FOR EACH ROW EXECUTE FUNCTION file_ref_sync('wallet_attachment', 'content_file_id', 'size_bytes', 'mime');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'wallet_attachments_file_protect' AND tgrelid = 'wallet_attachments'::regclass) THEN
    CREATE TRIGGER wallet_attachments_file_protect BEFORE TRUNCATE ON wallet_attachments
      FOR EACH STATEMENT EXECUTE FUNCTION file_protect_truncate('content_file_id');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'wallet_attachments_file_ref_truncate' AND tgrelid = 'wallet_attachments'::regclass) THEN
    CREATE TRIGGER wallet_attachments_file_ref_truncate AFTER TRUNCATE ON wallet_attachments
      FOR EACH STATEMENT EXECUTE FUNCTION file_ref_truncate('wallet_attachment');
  END IF;

  -- employee documents: a file in Postgres (legacy), a file in R2, or a generated form's structured data — one of them
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'employee_documents_file_source'
                   AND pg_get_constraintdef(oid) LIKE '%form_data%') THEN
    ALTER TABLE employee_documents DROP CONSTRAINT IF EXISTS employee_documents_file_source;
    ALTER TABLE employee_documents ADD CONSTRAINT employee_documents_file_source CHECK (num_nonnulls(content, content_file_id, form_data) = 1);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'employee_documents_form_data_json') THEN
    ALTER TABLE employee_documents ADD CONSTRAINT employee_documents_form_data_json
      CHECK (form_data IS NULL OR (mime = 'application/json' AND jsonb_typeof(form_data) = 'object'));
  END IF;

  -- template / document images: the image row holds its file's one reference
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'project_form_images_file_ref' AND tgrelid = 'project_form_images'::regclass) THEN
    CREATE TRIGGER project_form_images_file_ref AFTER INSERT OR UPDATE OF file_id, size_bytes, mime OR DELETE ON project_form_images
      FOR EACH ROW EXECUTE FUNCTION file_ref_sync('form_image', 'file_id', 'size_bytes', 'mime');
    CREATE TRIGGER project_form_images_file_protect BEFORE TRUNCATE ON project_form_images
      FOR EACH STATEMENT EXECUTE FUNCTION file_protect_truncate('file_id');
    CREATE TRIGGER project_form_images_file_ref_truncate AFTER TRUNCATE ON project_form_images
      FOR EACH STATEMENT EXECUTE FUNCTION file_ref_truncate('form_image');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'app_doc_images_file_ref' AND tgrelid = 'app_doc_images'::regclass) THEN
    CREATE TRIGGER app_doc_images_file_ref AFTER INSERT OR UPDATE OF file_id, size_bytes, mime OR DELETE ON app_doc_images
      FOR EACH ROW EXECUTE FUNCTION file_ref_sync('doc_image', 'file_id', 'size_bytes', 'mime');
    CREATE TRIGGER app_doc_images_file_protect BEFORE TRUNCATE ON app_doc_images
      FOR EACH STATEMENT EXECUTE FUNCTION file_protect_truncate('file_id');
    CREATE TRIGGER app_doc_images_file_ref_truncate AFTER TRUNCATE ON app_doc_images
      FOR EACH STATEMENT EXECUTE FUNCTION file_ref_truncate('doc_image');
  END IF;
END $$;

-- 5. history that is never edited (template versions, final / superseded documents) -----------------------------------
-- Found in the rehearsal on the production copy (2026-12-13): 8 published template versions and 1 final document embed
-- images, and their guards (107 / 109: forbid_mutation, project_form_documents_guard) refuse ANY update — so the HTML
-- backfill could never convert them and 126 could never be installed. Exactly ONE change is allowed in addition:
--   * only while the HTML backfill runs (it sets va.html_backfill = 'on' for its own transaction — html-backfill.ts);
--   * every column other than html / page byte-identical (to_jsonb(NEW) minus them = to_jsonb(OLD) minus them);
--   * html and page each: html_images_only_changed(old, new) — the two texts are identical once every image source is
--     masked; nothing embedded is left; every va-file: reference exists in its image table.
-- Which bytes a reference holds is checked by the backfill itself (re-downloaded from R2, SHA-256 + size per image).
CREATE OR REPLACE FUNCTION html_images_only_changed(o text, n text) RETURNS boolean LANGUAGE plpgsql STABLE AS $$
DECLARE r record; tbl text; hit boolean;
  src constant text := 'data:image/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=[:space:]]+|va-file:(form_image|doc_image)/[0-9a-fA-F-]{36}|va-field:image';
BEGIN
  IF o IS NOT DISTINCT FROM n THEN RETURN true; END IF;
  IF o IS NULL OR n IS NULL THEN RETURN false; END IF;
  IF n ~* 'data:image/' THEN RETURN false; END IF;
  IF regexp_replace(o, src, E'\x01', 'gi') IS DISTINCT FROM regexp_replace(n, src, E'\x01', 'gi') THEN RETURN false; END IF;
  FOR r IN SELECT m[1] AS kind, m[2]::uuid AS id FROM regexp_matches(n, 'va-file:(form_image|doc_image)/([0-9a-fA-F-]{36})', 'g') AS m LOOP
    -- the image table of that kind, in THIS database (after the split each database holds one of them): none here → refused
    tbl := CASE r.kind WHEN 'form_image' THEN 'project_form_images' ELSE 'app_doc_images' END;
    IF to_regclass('public.' || tbl) IS NULL THEN RETURN false; END IF;
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I WHERE file_id = $1)', tbl) INTO hit USING r.id;
    IF NOT hit THEN RETURN false; END IF;
  END LOOP;
  RETURN true;
END $$;
COMMENT ON FUNCTION html_images_only_changed(text, text) IS 'R2-only (125): true when only image sources changed (embedded → R2 reference / field placeholder)';

-- the backfill's one change to a row that is otherwise never edited
CREATE OR REPLACE FUNCTION html_backfill_change(o jsonb, n jsonb) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT current_setting('va.html_backfill', true) = 'on'
     AND (o - 'html' - 'page') = (n - 'html' - 'page')
     AND html_images_only_changed(o ->> 'html', n ->> 'html')
     AND html_images_only_changed((o -> 'page')::text, (n -> 'page')::text)
$$;

-- template versions: append-only (forbid_mutation, 107 / 109) except that change
CREATE OR REPLACE FUNCTION template_version_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND html_backfill_change(to_jsonb(OLD), to_jsonb(NEW)) THEN RETURN NEW; END IF;
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = '42501';
END $$;
DO $$ BEGIN
  IF to_regclass('public.project_form_template_versions') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS project_form_template_versions_immutable ON project_form_template_versions;
    CREATE TRIGGER project_form_template_versions_immutable BEFORE UPDATE OR DELETE ON project_form_template_versions
      FOR EACH ROW EXECUTE FUNCTION template_version_guard();
  END IF;
  IF to_regclass('public.app_doc_template_versions') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS app_doc_template_versions_immutable ON app_doc_template_versions;
    CREATE TRIGGER app_doc_template_versions_immutable BEFORE UPDATE OR DELETE ON app_doc_template_versions
      FOR EACH ROW EXECUTE FUNCTION template_version_guard();
  END IF;
END $$;

-- generated documents: 107's guard verbatim, plus that change (also for a final or superseded document)
DO $do$ BEGIN
  IF to_regproc('project_form_documents_guard') IS NOT NULL THEN
    EXECUTE $fn$
CREATE OR REPLACE FUNCTION project_form_documents_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'a generated document is never deleted' USING ERRCODE = '42501';
  END IF;
  -- R2-only (125): the HTML backfill replacing embedded images by their R2 references, nothing else
  IF html_backfill_change(to_jsonb(OLD), to_jsonb(NEW)) THEN
    RETURN NEW;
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
