-- 123 — the 4-database split (plan «خطة تقسيم فاليو نيفو على 4 قواعد بيانات», phase 1 step 1): outbox / inbox.
--
-- PROPOSED — not applied anywhere. It runs in EACH of the 4 databases when the split is set up (phase 3), never on the
-- single production database before the owner's explicit approval. Additive only: three new tables and two functions;
-- nothing existing is changed or deleted.
--
-- How the databases stay in step without a transaction spanning two of them:
--   * outbox          — written in the SAME transaction as the change it announces, in the database that made it:
--                         kind 'replica' : rows of a replicated table changed here (the capture trigger writes it)
--                         kind 'notify'  : a notification for the core database (notify() in a crm / finance /
--                                          realestate transaction)
--                         kind 'command' : a follow-up write another database owns (e.g. a lead marked won when its
--                                          unit's contract is approved in finance) — api/src/split/commands.ts
--                       pending = the databases that have not received it yet; delivered_at once nobody is left.
--   * inbox_processed — in the RECEIVING database: one row per (source database, outbox id) applied, written in the
--                       same transaction as the apply → an event is applied exactly once even if the relay is
--                       interrupted between the two databases and runs again.
--   * split_identity  — one row: which of the 4 databases this is. The API refuses to start the split when a
--                       connection string points at the wrong database (a swapped variable can never write finance
--                       rows into the CRM database).
-- The relay (api/src/split/outbox.ts) runs right after each commit that wrote an event, and on the minute heartbeat.

CREATE TABLE IF NOT EXISTS split_identity (
  domain   text PRIMARY KEY CHECK (domain IN ('core', 'crm', 'finance', 'realestate')),
  one_row  boolean NOT NULL DEFAULT true UNIQUE CHECK (one_row)
);

CREATE TABLE IF NOT EXISTS outbox (
  id            bigserial PRIMARY KEY,
  kind          text NOT NULL CHECK (kind IN ('replica', 'notify', 'command')),
  payload       jsonb NOT NULL,
  pending       text[] NOT NULL,
  attempts      integer NOT NULL DEFAULT 0,
  last_error    text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  delivered_at  timestamptz
);
CREATE INDEX IF NOT EXISTS outbox_undelivered ON outbox (id) WHERE delivered_at IS NULL;

CREATE TABLE IF NOT EXISTS inbox_processed (
  source        text NOT NULL,
  outbox_id     bigint NOT NULL,
  processed_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (source, outbox_id)
);

-- Capture (installed only in the OWNER database of a replicated table, by installSplitTriggers):
-- one outbox row per statement with the primary keys it touched. The receiver re-reads those rows from the owner, so
-- the order in which events arrive never matters — a replica always converges to the owner's current row.
-- TG_ARGV = the primary-key columns.
CREATE OR REPLACE FUNCTION split_capture() RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE
  keys jsonb := '[]'::jsonb;
  cols text[] := TG_ARGV;
  targets text[];
BEGIN
  SELECT array_agg(d ORDER BY d) INTO targets
    FROM unnest(ARRAY['core', 'crm', 'finance', 'realestate']) d
   WHERE d NOT IN (SELECT domain FROM split_identity);
  IF targets IS NULL THEN RETURN NULL; END IF;
  IF TG_OP = 'TRUNCATE' THEN
    INSERT INTO outbox (kind, payload, pending) VALUES ('replica', jsonb_build_object('table', TG_TABLE_NAME, 'all', true), targets);
    RETURN NULL;
  END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    keys := keys || (SELECT coalesce(jsonb_agg(DISTINCT (SELECT jsonb_object_agg(c, to_jsonb(n) -> c) FROM unnest(cols) c)), '[]')
                       FROM new_rows n);
  END IF;
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    keys := keys || (SELECT coalesce(jsonb_agg(DISTINCT (SELECT jsonb_object_agg(c, to_jsonb(o) -> c) FROM unnest(cols) c)), '[]')
                       FROM old_rows o);
  END IF;
  IF jsonb_array_length(keys) > 0 THEN
    INSERT INTO outbox (kind, payload, pending) VALUES ('replica', jsonb_build_object('table', TG_TABLE_NAME, 'keys', keys), targets);
  END IF;
  RETURN NULL;
END $fn$;

-- Guard (installed on every REPLICA copy, in the databases that do not own the table): the copy is read-only. Only the
-- relay writes it, inside a transaction that set valunivo.replica_apply = on.
CREATE OR REPLACE FUNCTION split_replica_guard() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  IF coalesce(current_setting('valunivo.replica_apply', true), '') <> 'on' THEN
    RAISE EXCEPTION 'replica_read_only: % is a read-only copy here; it is written only in the % database', TG_TABLE_NAME, TG_ARGV[0]
      USING ERRCODE = 'P0001';
  END IF;
  RETURN NULL;
END $fn$;

-- Installs the triggers of ONE database (called by api/src/split/outbox.ts installSplitTriggers, idempotent):
--   this_domain : which of the 4 databases this is (recorded once in split_identity; a different answer is refused)
--   owners      : {"table": "owner domain", …} — the replicated tables (api/src/split/replicas.ts REPLICA_OWNER)
-- A table this database owns gets the capture triggers; a copy gets the read-only guard, and its own business
-- triggers are switched off (they already ran in the owner). Tables that do not exist here are skipped.
CREATE OR REPLACE FUNCTION split_install_triggers(this_domain text, owners jsonb) RETURNS void LANGUAGE plpgsql AS $fn$
DECLARE
  t text; owner text; pk text; tg record; who text;
BEGIN
  SELECT domain INTO who FROM split_identity;
  IF who IS NOT NULL AND who <> this_domain THEN RAISE EXCEPTION 'this database is %, not %', who, this_domain; END IF;
  IF who IS NULL THEN INSERT INTO split_identity (domain) VALUES (this_domain); END IF;
  FOR t, owner IN SELECT key, value #>> '{}' FROM jsonb_each(owners) LOOP
    CONTINUE WHEN to_regclass(format('public.%I', t)) IS NULL;
    EXECUTE format('DROP TRIGGER IF EXISTS split_capture_ins ON %I', t);
    EXECUTE format('DROP TRIGGER IF EXISTS split_capture_upd ON %I', t);
    EXECUTE format('DROP TRIGGER IF EXISTS split_capture_del ON %I', t);
    EXECUTE format('DROP TRIGGER IF EXISTS split_capture_trunc ON %I', t);
    EXECUTE format('DROP TRIGGER IF EXISTS split_replica_guard ON %I', t);
    IF owner = this_domain THEN
      SELECT string_agg(quote_literal(a.attname), ', ' ORDER BY k.n) INTO pk
        FROM pg_index i JOIN LATERAL unnest(i.indkey) WITH ORDINALITY k(attnum, n) ON true
        JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
       WHERE i.indrelid = format('public.%I', t)::regclass AND i.indisprimary;
      IF pk IS NULL THEN RAISE EXCEPTION 'replicated table % has no primary key', t; END IF;
      EXECUTE format('CREATE TRIGGER split_capture_ins AFTER INSERT ON %I REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION split_capture(%s)', t, pk);
      EXECUTE format('CREATE TRIGGER split_capture_upd AFTER UPDATE ON %I REFERENCING NEW TABLE AS new_rows OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION split_capture(%s)', t, pk);
      EXECUTE format('CREATE TRIGGER split_capture_del AFTER DELETE ON %I REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION split_capture(%s)', t, pk);
      EXECUTE format('CREATE TRIGGER split_capture_trunc AFTER TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION split_capture(%s)', t, pk);
    ELSE
      FOR tg IN SELECT tgname FROM pg_trigger WHERE tgrelid = format('public.%I', t)::regclass AND NOT tgisinternal LOOP
        EXECUTE format('ALTER TABLE %I DISABLE TRIGGER %I', t, tg.tgname);
      END LOOP;
      EXECUTE format('CREATE TRIGGER split_replica_guard BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION split_replica_guard(%L)', t, owner);
    END IF;
  END LOOP;
END $fn$;
