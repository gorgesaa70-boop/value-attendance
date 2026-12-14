-- rollback of 126_r2_only_enforce.sql: removes the R2-only triggers (the database then accepts inline content again —
-- only the API's own R2-only code keeps it out). The generated forms moved to form_data STAY there: the API reads
-- form_data, and moving them back would rewrite their JSON bytes (key order / spacing) — nothing is lost either way.
-- Never run by tests against a real database other than a throw-away one.
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT g.tgname, c.relname FROM pg_trigger g JOIN pg_class c ON c.oid = g.tgrelid
            WHERE NOT g.tgisinternal AND g.tgfoid = to_regproc('r2_only_refuse') LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I', r.tgname, r.relname);
  END LOOP;
END $$;
DROP FUNCTION IF EXISTS r2_only_refuse();
INSERT INTO schema_migration_rollbacks (name, reason) VALUES ('126_r2_only_enforce.sql', 'rolled back (126_rollback.sql): the R2-only triggers removed');
-- the schema_migrations row of 126 (if one was recorded) is KEPT on purpose, as 091's / 125's
