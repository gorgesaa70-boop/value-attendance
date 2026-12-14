-- rollback of 123_split_outbox.sql (only in a database where the split was set up and then abandoned):
-- the capture / guard triggers split_install_triggers created, the business triggers of a copy switched back on,
-- then the functions and the three tables. No business table or row is touched.
DO $$ DECLARE t record; BEGIN
  FOR t IN SELECT DISTINCT tgrelid::regclass AS rel, bool_or(tgname = 'split_replica_guard') OVER (PARTITION BY tgrelid) AS copy
             FROM pg_trigger WHERE NOT tgisinternal AND tgname LIKE 'split\_%' LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS split_capture_ins ON %s', t.rel);
    EXECUTE format('DROP TRIGGER IF EXISTS split_capture_upd ON %s', t.rel);
    EXECUTE format('DROP TRIGGER IF EXISTS split_capture_del ON %s', t.rel);
    EXECUTE format('DROP TRIGGER IF EXISTS split_capture_trunc ON %s', t.rel);
    EXECUTE format('DROP TRIGGER IF EXISTS split_replica_guard ON %s', t.rel);
    IF t.copy THEN EXECUTE format('ALTER TABLE %s ENABLE TRIGGER USER', t.rel); END IF;
  END LOOP;
END $$;
DROP FUNCTION IF EXISTS split_install_triggers(text, jsonb);
DROP FUNCTION IF EXISTS split_capture();
DROP FUNCTION IF EXISTS split_replica_guard();
DROP TABLE IF EXISTS inbox_processed;
DROP TABLE IF EXISTS outbox;
DROP TABLE IF EXISTS split_identity;
