-- 122 rollback — removes the archive triggers and functions. NOTHING ARCHIVED IS DELETED: archived_rows and
-- archive_restores are kept, renamed with the rollback date, so every row ever archived stays in the database.
-- PREPARED, NOT APPLIED. Run only with the owner's approval, as the owner / migration role.
BEGIN;
DO $$ DECLARE r record; BEGIN
  FOR r IN SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'public' AND EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = c.oid AND t.tgname = 'zz_archive_before_delete')
  LOOP EXECUTE format('DROP TRIGGER IF EXISTS zz_archive_before_delete ON public.%I', r.relname); END LOOP;
  FOR r IN SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'public' AND EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = c.oid AND t.tgname = 'zz_archive_before_truncate')
  LOOP EXECUTE format('DROP TRIGGER IF EXISTS zz_archive_before_truncate ON public.%I', r.relname); END LOOP;
END $$;
DROP FUNCTION IF EXISTS archive_restore(bigint);
DROP FUNCTION IF EXISTS archive_uncovered_tables();
DROP FUNCTION IF EXISTS archive_attach_all();
DROP FUNCTION IF EXISTS archive_table_before_truncate();
DROP FUNCTION IF EXISTS archive_row_before_delete();
-- the append-only triggers stay: the kept archive remains impossible to change
ALTER TABLE IF EXISTS archived_rows    RENAME TO archived_rows_kept_105;
ALTER TABLE IF EXISTS archive_restores RENAME TO archive_restores_kept_105;
COMMIT;
