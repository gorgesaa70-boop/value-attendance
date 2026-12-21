-- 135 — Forms: the confidentiality agreement (إقرار سرية المعلومات, file names 'confidentiality-N.json') can be deleted
-- like the other forms: through the API by HR / المدير / the owner (va.form_delete = its id) or by the owner's data reset
-- ('*'). Every other document stays undeletable, and nothing else in the guard changes.
--
-- The guard exists in two shapes (091's, and 125's with form_data), so this does not restate it: it takes the function as
-- it is in this database and adds the one prefix next to 'client-intro-%'. db/proposed/125 carries the same prefix, so
-- applying 125 afterwards keeps it. Safe to re-run (no change once the prefix is there). PostgreSQL 16, 17 and 18.
-- Rollback: the same edit backwards — replace " OR OLD.file_name LIKE 'confidentiality-%'" with '' in the function's
--   definition (pg_get_functiondef) and run it; or re-run the CREATE OR REPLACE of 091 / 125, whichever is installed.
DO $$
DECLARE
  def text := pg_get_functiondef('employee_documents_guard()'::regprocedure);
  anchor constant text := 'OLD.file_name LIKE ''client-intro-%''';
BEGIN
  IF position('confidentiality-%' IN def) > 0 THEN RETURN; END IF;
  IF position(anchor IN def) = 0 THEN
    RAISE EXCEPTION '135: employee_documents_guard() has no client-intro rule to extend';
  END IF;
  EXECUTE replace(def, anchor, anchor || ' OR OLD.file_name LIKE ''confidentiality-%''');
END $$;
