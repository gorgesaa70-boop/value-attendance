-- 127 — R2-only, final step: every legacy bytes column may hold NULL only (a VALIDATED CHECK per column), and no
-- template / document HTML may embed an image (a VALIDATED CHECK per column). PROPOSED: NOT applied anywhere and NOT
-- part of any test template run on production data; only with the owner's explicit approval, after:
--   1. files-backfill.ts copy → verify (all 'match') → link { apply: true } emptied every legacy column, and
--   2. html-backfill.ts htmlConvert { apply: true } left no embedded image, and 126 is installed.
-- It REFUSES (and changes nothing) while a single row still holds file content: it never clears or deletes anything.
--
-- Dropping the then always-empty columns is a later, separate change (128): the API still names them in its write
-- statements (always with NULL), so the code must stop naming them first. Until then the columns exist, typed as
-- before, and can only be NULL — PostgreSQL holds no file content.
--
-- Rollback: db/proposed/127_rollback.sql (drops the constraints only). PostgreSQL 16 and 18. Safe to re-run.

DO $$
DECLARE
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
  i int; t text; c text; n bigint; remaining text := '';
BEGIN
  IF to_regproc('r2_only_refuse') IS NULL THEN RAISE EXCEPTION '127 needs 126 (the R2-only triggers)' USING ERRCODE = '55000'; END IF;
  -- first: nothing left anywhere (all or nothing)
  FOR i IN 1 .. array_length(inline, 1) LOOP
    t := inline[i][1]; c := inline[i][2];
    IF to_regclass('public.' || t) IS NULL THEN CONTINUE; END IF;
    EXECUTE format('SELECT count(*) FROM %I WHERE %I IS NOT NULL', t, c) INTO n;
    IF n > 0 THEN remaining := remaining || format(' %s.%s=%s', t, c, n); END IF;
  END LOOP;
  FOR i IN 1 .. array_length(html, 1) LOOP
    t := html[i][1]; c := html[i][2];
    IF to_regclass('public.' || t) IS NULL THEN CONTINUE; END IF;
    EXECUTE format('SELECT count(*) FROM %I WHERE %I::text LIKE %L', t, c, '%data:image/%') INTO n;
    IF n > 0 THEN remaining := remaining || format(' %s.%s=%s', t, c, n); END IF;
  END LOOP;
  IF remaining <> '' THEN
    RAISE EXCEPTION '127 refused: file content is still in PostgreSQL:% — finish the approved backfill first', remaining USING ERRCODE = '55000';
  END IF;
  -- then lock
  FOR i IN 1 .. array_length(inline, 1) LOOP
    t := inline[i][1]; c := inline[i][2];
    IF to_regclass('public.' || t) IS NULL THEN CONTINUE; END IF;
    EXECUTE format('ALTER TABLE %I DROP CONSTRAINT IF EXISTS %I', t, t || '_' || c || '_r2_only');
    EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I CHECK (%I IS NULL)', t, t || '_' || c || '_r2_only', c);
  END LOOP;
  FOR i IN 1 .. array_length(html, 1) LOOP
    t := html[i][1]; c := html[i][2];
    IF to_regclass('public.' || t) IS NULL THEN CONTINUE; END IF;
    EXECUTE format('ALTER TABLE %I DROP CONSTRAINT IF EXISTS %I', t, t || '_' || c || '_no_embedded');
    EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I CHECK (%I::text NOT LIKE %L)', t, t || '_' || c || '_no_embedded', c, '%data:image/%');
  END LOOP;
END $$;
