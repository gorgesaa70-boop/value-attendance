-- 126 — R2-only ENFORCED by the database (owner policy 2026-12-12). PROPOSED: not applied anywhere; with the owner's
-- approval, after 125 and after the HTML backfill (api/src/lib/html-backfill.ts, htmlConvert apply) left no embedded image.
--
-- 1. The 17 legacy bytes columns (16 of 091 + wallet_attachments.content of 125) accept NO new or changed content: a
--    trigger per column refuses an INSERT with bytes and an UPDATE that writes different bytes. Rows that still hold
--    their old bytes keep them, untouched and readable, until the approved backfill switch (files-backfill.ts link)
--    moves each one to R2 — a NOT VALID CHECK would also refuse unrelated edits of such a row, a trigger does not.
-- 2. Template / document HTML and its page / field values (the 6 tables of html-backfill.ts) accept no embedded image
--    (data:image/…): an image is an R2 reference (va-file:<kind>/<id>). Refused if any row still embeds one.
-- 3. The 2 generated forms stored as application/json in employee_documents.content (structured data, not a file)
--    move to employee_documents.form_data (jsonb, 125); each one compared (jsonb equality) before its content is cleared.
--
-- Additive (triggers + 1 function) except step 3, which is verified row by row; the whole file is one transaction.
-- Rollback: db/proposed/126_rollback.sql. PostgreSQL 16 and 18. Safe to re-run.

DO $$ BEGIN
  IF to_regclass('public.project_form_images') IS NULL THEN RAISE EXCEPTION '126 needs 125 (R2-only references)'; END IF;
  IF EXISTS (SELECT 1 FROM schema_migration_rollbacks WHERE name = '126_r2_only_enforce.sql' AND reinstated_at IS NULL) THEN
    RAISE EXCEPTION '126_r2_only_enforce.sql was rolled back on purpose (schema_migration_rollbacks); only an approved reinstatement migration may re-apply it'
      USING ERRCODE = '55000';
  END IF;
END $$;

-- 1 ----------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION r2_only_refuse() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'R2-only: %.% holds no file content — store the file in R2 and keep its reference', TG_TABLE_NAME, TG_ARGV[0]
    USING ERRCODE = 'check_violation', HINT = TG_ARGV[1];
END $$;
COMMENT ON FUNCTION r2_only_refuse() IS 'R2-only (126): refuses file content (or an embedded image) written to PostgreSQL';

DO $$
DECLARE
  x record;
  inline constant text[][] := ARRAY[
    ['employees', 'photo'], ['employee_documents', 'content'], ['attendance_selfies', 'image'], ['advance_requests', 'attachment'],
    ['cash_receipts', 'attachment'], ['cash_expenses', 'attachment'], ['cash_attachments', 'attachment'],
    ['salary_adjustments', 'attachment'], ['unit_sales', 'attachment'], ['lead_attachments', 'data'], ['ex_unit_files', 'data'],
    ['marketing_company_files', 'data'], ['project_images', 'data'], ['developer_images', 'data'],
    ['brokerage_listing_photos', 'data'], ['company_assets', 'data'], ['wallet_attachments', 'content']];
  html constant text[][] := ARRAY[
    ['project_form_templates', 'draft_html'], ['project_form_templates', 'draft_page'],
    ['project_form_template_versions', 'html'], ['project_form_template_versions', 'page'],
    ['project_form_documents', 'html'], ['project_form_documents', 'page'], ['project_form_documents', 'field_values'],
    ['app_doc_templates', 'draft_html'], ['app_doc_templates', 'draft_page'],
    ['app_doc_template_versions', 'html'], ['app_doc_template_versions', 'page'], ['app_doc_issues', 'field_values']];
  i int; t text; c text; n bigint;
BEGIN
  FOR i IN 1 .. array_length(inline, 1) LOOP
    t := inline[i][1]; c := inline[i][2];
    IF to_regclass('public.' || t) IS NULL THEN CONTINUE; END IF;   -- a table of a release this database does not have
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I', t || '_r2_only_ins', t);
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I', t || '_r2_only_upd', t);
    EXECUTE format('CREATE TRIGGER %I BEFORE INSERT ON %I FOR EACH ROW WHEN (NEW.%I IS NOT NULL) EXECUTE FUNCTION r2_only_refuse(%L, %L)',
      t || '_r2_only_ins', t, c, c, 'bytes column');
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OF %I ON %I FOR EACH ROW WHEN (NEW.%I IS NOT NULL AND NEW.%I IS DISTINCT FROM OLD.%I) EXECUTE FUNCTION r2_only_refuse(%L, %L)',
      t || '_r2_only_upd', c, t, c, c, c, c, 'bytes column');
  END LOOP;

  -- 2: nothing embedded left (the HTML backfill ran) — otherwise publishing / generating from such a row would fail
  FOR i IN 1 .. array_length(html, 1) LOOP
    t := html[i][1]; c := html[i][2];
    IF to_regclass('public.' || t) IS NULL THEN CONTINUE; END IF;
    EXECUTE format('SELECT count(*) FROM %I WHERE %I::text LIKE %L', t, c, '%data:image/%') INTO n;
    IF n > 0 THEN
      RAISE EXCEPTION '126: %.% still embeds images in % row(s) — run the HTML backfill (htmlConvert, apply) first', t, c, n;
    END IF;
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I', t || '_' || c || '_r2_only', t);
    EXECUTE format('CREATE TRIGGER %I BEFORE INSERT OR UPDATE OF %I ON %I FOR EACH ROW WHEN (NEW.%I::text LIKE %L) EXECUTE FUNCTION r2_only_refuse(%L, %L)',
      t || '_' || c || '_r2_only', c, t, c, '%data:image/%', c, 'embedded image (data: URL)');
  END LOOP;
END $$;

-- 3 ----------------------------------------------------------------------------------------------------------------------
DO $$
DECLARE r record; v jsonb; moved int := 0;
BEGIN
  FOR r IN SELECT id, content FROM employee_documents
            WHERE mime = 'application/json' AND content IS NOT NULL AND content_file_id IS NULL AND form_data IS NULL FOR UPDATE LOOP
    BEGIN
      v := convert_from(r.content, 'UTF8')::jsonb;
    EXCEPTION WHEN others THEN
      RAISE EXCEPTION '126: employee document % is not valid JSON — nothing moved', r.id;
    END;
    IF jsonb_typeof(v) <> 'object' THEN RAISE EXCEPTION '126: employee document % is JSON but not an object — nothing moved', r.id; END IF;
    UPDATE employee_documents SET form_data = v, content = NULL WHERE id = r.id;
    -- verified: what is stored now is exactly the JSON the bytes held
    IF (SELECT form_data FROM employee_documents WHERE id = r.id) IS DISTINCT FROM convert_from(r.content, 'UTF8')::jsonb THEN
      RAISE EXCEPTION '126: employee document % did not move exactly — nothing moved', r.id;
    END IF;
    moved := moved + 1;
  END LOOP;
  RAISE NOTICE '126: % generated form(s) moved to form_data', moved;
END $$;

