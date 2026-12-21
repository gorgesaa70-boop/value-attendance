-- 4-database split: the runtime role may DELETE in the read-only copies (databases prepared before this file).
--
-- The relay (api/src/split/outbox.ts applyReplica) writes a copy as the runtime role: an upsert of the owner's rows,
-- then a DELETE of the keys the owner no longer has — always run, even when it removes nothing. Without DELETE the whole
-- batch failed ("permission denied for table teams", the Neon staging run of 2026-12-13) and no copy ever followed its
-- owner. 000_split_layout.sql grants it from now on; this file gives it to databases prepared earlier. Idempotent.
-- Safe: the copy's split_replica_guard refuses INSERT / UPDATE / DELETE / TRUNCATE outside a relay transaction.
DO $$
DECLARE t text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'valunivo_app') THEN RETURN; END IF;
  FOR t IN SELECT table_name FROM split_placements WHERE placement = 'replica' ORDER BY 1 LOOP
    CONTINUE WHEN to_regclass(format('public.%I', t)) IS NULL;
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO valunivo_app', t);
  END LOOP;
END $$;
