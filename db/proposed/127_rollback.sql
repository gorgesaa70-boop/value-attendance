-- rollback of 127_r2_only_lock.sql: drops the NULL-only / no-embedded-image constraints (nothing else; no data changes).
-- Never run by tests against a real database other than a throw-away one.
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT conname, conrelid::regclass AS t FROM pg_constraint
            WHERE contype = 'c' AND (conname LIKE '%\_r2\_only' OR conname LIKE '%\_no\_embedded') LOOP
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', r.t, r.conname);
  END LOOP;
END $$;
INSERT INTO schema_migration_rollbacks (name, reason) VALUES ('127_r2_only_lock.sql', 'rolled back (127_rollback.sql): the NULL-only constraints removed');
