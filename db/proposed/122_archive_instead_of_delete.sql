-- 122 — ARCHIVE INSTEAD OF DELETE (owner decision 2026-11-30: «أي مسح من جوه التطبيق يبقى أرشفة بدل مسح نهائي»).
-- PREPARED, NOT APPLIED. Lives in db/proposed only; moves to db/migrations (which every deploy applies) only with approval.
--
-- What it does, for every table of schema public except the EXCLUDED list below:
--   * a row-level BEFORE DELETE trigger copies the whole row (to_jsonb) into archived_rows, then lets the delete go on —
--     the row leaves the screens exactly as today, but nothing is lost. Cascaded deletes (ON DELETE CASCADE) fire the
--     trigger of every child table too, so children are archived with their parent.
--   * a statement-level BEFORE TRUNCATE trigger copies every row of the table into archived_rows first (the owner's
--     one-time data reset empties tables with TRUNCATE; with this it keeps a full copy of everything it empties).
--   * archived_rows itself can never be updated, deleted or truncated (trigger), and the runtime role cannot read it:
--     the triggers write through SECURITY DEFINER functions owned by the migration owner.
--   * archive_restore(id) puts one archived row back into its table (owner / migration role only).
--   * archive_attach_all() attaches the triggers to every table that does not have them yet — every later migration
--     that creates a table calls it, and test/archive-on-delete.test.ts fails if any table is left without them.
--
-- EXCLUDED (never archived, deleted for real as today) — short-lived security material that must not be kept:
--   sessions, partner_sessions (login tokens), password_otps, action_otps, partner_email_otps (one-time codes),
--   login_throttle (failed-login counters), schema_migrations, schema_migration_rollbacks, archived_rows, archive_restores.
--
-- Rollback: 122_rollback.sql removes the triggers and functions and KEEPS archived_rows and its data (renamed).
BEGIN;

CREATE TABLE IF NOT EXISTS archived_rows (
  id          bigserial PRIMARY KEY,
  table_name  text        NOT NULL,
  row_key     jsonb       NOT NULL,           -- the primary-key columns of the row, e.g. {"id": "…"} or {"employee_id": …, "year": …}
  row_data    jsonb       NOT NULL,           -- the whole row as it was just before the delete
  via         text        NOT NULL CHECK (via IN ('delete', 'truncate')),
  archived_at timestamptz NOT NULL DEFAULT now(),
  archived_by text        NOT NULL DEFAULT session_user,
  app_actor   text        NULL,               -- current_setting('app.actor') when the API sets it
  txid        bigint      NOT NULL DEFAULT txid_current()
);
CREATE INDEX IF NOT EXISTS archived_rows_table_idx ON archived_rows (table_name, archived_at DESC);
CREATE INDEX IF NOT EXISTS archived_rows_key_idx   ON archived_rows USING gin (row_key);

CREATE TABLE IF NOT EXISTS archive_restores (
  archive_id  bigint      PRIMARY KEY REFERENCES archived_rows (id),
  restored_at timestamptz NOT NULL DEFAULT now(),
  restored_by text        NOT NULL DEFAULT session_user
);

REVOKE ALL ON archived_rows, archive_restores FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'valunivo_app')    THEN REVOKE ALL ON archived_rows, archive_restores FROM valunivo_app; END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'valunivo_app_v3') THEN REVOKE ALL ON archived_rows, archive_restores FROM valunivo_app_v3; END IF;
END $$;

CREATE OR REPLACE FUNCTION archive_excluded_tables() RETURNS text[] LANGUAGE sql IMMUTABLE AS $$
  SELECT ARRAY['sessions','partner_sessions','password_otps','action_otps','partner_email_otps','login_throttle',
               'schema_migrations','schema_migration_rollbacks','archived_rows','archive_restores']::text[]
$$;

-- the archive is append-only: no UPDATE, DELETE or TRUNCATE, by anyone, while this trigger exists
CREATE OR REPLACE FUNCTION archive_refuse_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'archive is append-only: % on % refused', TG_OP, TG_TABLE_NAME USING ERRCODE = '42501';
END $$;
DROP TRIGGER IF EXISTS archived_rows_append_only ON archived_rows;
CREATE TRIGGER archived_rows_append_only BEFORE UPDATE OR DELETE ON archived_rows
  FOR EACH ROW EXECUTE FUNCTION archive_refuse_change();
DROP TRIGGER IF EXISTS archived_rows_no_truncate ON archived_rows;
CREATE TRIGGER archived_rows_no_truncate BEFORE TRUNCATE ON archived_rows
  FOR EACH STATEMENT EXECUTE FUNCTION archive_refuse_change();
DROP TRIGGER IF EXISTS archive_restores_append_only ON archive_restores;
CREATE TRIGGER archive_restores_append_only BEFORE UPDATE OR DELETE ON archive_restores
  FOR EACH ROW EXECUTE FUNCTION archive_refuse_change();
DROP TRIGGER IF EXISTS archive_restores_no_truncate ON archive_restores;
CREATE TRIGGER archive_restores_no_truncate BEFORE TRUNCATE ON archive_restores
  FOR EACH STATEMENT EXECUTE FUNCTION archive_refuse_change();

-- row trigger: TG_ARGV = the primary-key column names (fixed when the trigger is attached)
CREATE OR REPLACE FUNCTION archive_row_before_delete() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_row jsonb := to_jsonb(OLD); v_key jsonb := '{}'::jsonb; i int;
BEGIN
  FOR i IN 0 .. TG_NARGS - 1 LOOP v_key := v_key || jsonb_build_object(TG_ARGV[i], v_row -> TG_ARGV[i]); END LOOP;
  IF TG_NARGS = 0 THEN v_key := v_row; END IF;
  INSERT INTO archived_rows (table_name, row_key, row_data, via, app_actor)
  VALUES (TG_TABLE_NAME, v_key, v_row, 'delete', nullif(current_setting('app.actor', true), ''));
  RETURN OLD;
END $$;

-- statement trigger before TRUNCATE: copy every row first
CREATE OR REPLACE FUNCTION archive_table_before_truncate() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_key text := '';  i int;
BEGIN
  FOR i IN 0 .. TG_NARGS - 1 LOOP
    v_key := v_key || format('%s%L, to_jsonb(t) -> %L', CASE WHEN i > 0 THEN ', ' ELSE '' END, TG_ARGV[i], TG_ARGV[i]);
  END LOOP;
  EXECUTE format('INSERT INTO archived_rows (table_name, row_key, row_data, via, app_actor)
                  SELECT %L, %s, to_jsonb(t), ''truncate'', $1 FROM %I.%I t',
                 TG_TABLE_NAME, CASE WHEN TG_NARGS = 0 THEN 'to_jsonb(t)' ELSE 'jsonb_build_object(' || v_key || ')' END,
                 TG_TABLE_SCHEMA, TG_TABLE_NAME)
    USING nullif(current_setting('app.actor', true), '');
  RETURN NULL;
END $$;

-- attach both triggers to every table of public that is not excluded and does not have them yet; returns the tables done
CREATE OR REPLACE FUNCTION archive_attach_all() RETURNS SETOF text LANGUAGE plpgsql AS $$
DECLARE r record; v_args text;
BEGIN
  FOR r IN
    SELECT c.oid, c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND NOT c.relispartition
       AND c.relname <> ALL (archive_excluded_tables())
     ORDER BY c.relname
  LOOP
    SELECT coalesce(string_agg(quote_literal(a.attname), ', ' ORDER BY k.ord), '') INTO v_args
      FROM pg_index i CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord)
      JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
     WHERE i.indrelid = r.oid AND i.indisprimary;
    IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = r.oid AND tgname = 'zz_archive_before_delete') THEN
      EXECUTE format('CREATE TRIGGER zz_archive_before_delete BEFORE DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION archive_row_before_delete(%s)', r.relname, v_args);
      EXECUTE format('CREATE TRIGGER zz_archive_before_truncate BEFORE TRUNCATE ON public.%I FOR EACH STATEMENT EXECUTE FUNCTION archive_table_before_truncate(%s)', r.relname, v_args);
      RETURN NEXT r.relname;
    END IF;
  END LOOP;
END $$;

-- tables of public (not excluded) that are missing either trigger — must always be empty
CREATE OR REPLACE FUNCTION archive_uncovered_tables() RETURNS SETOF text LANGUAGE sql STABLE AS $$
  SELECT c.relname::text FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND NOT c.relispartition
     AND c.relname <> ALL (archive_excluded_tables())
     AND (NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = c.oid AND t.tgname = 'zz_archive_before_delete')
       OR NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = c.oid AND t.tgname = 'zz_archive_before_truncate'))
   ORDER BY 1
$$;

-- put one archived row back (owner / migration role). Refuses if it was already restored or the row exists again.
CREATE OR REPLACE FUNCTION archive_restore(p_id bigint) RETURNS void LANGUAGE plpgsql AS $$
DECLARE a archived_rows; v_cols text; v_ident boolean;
BEGIN
  SELECT * INTO a FROM archived_rows WHERE id = p_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'archive row % not found', p_id; END IF;
  IF EXISTS (SELECT 1 FROM archive_restores WHERE archive_id = p_id) THEN RAISE EXCEPTION 'archive row % already restored', p_id; END IF;
  IF to_regclass(format('public.%I', a.table_name)) IS NULL THEN RAISE EXCEPTION 'table % no longer exists', a.table_name; END IF;
  SELECT string_agg(quote_ident(attname), ', ' ORDER BY attnum), bool_or(attidentity = 'a') INTO v_cols, v_ident
    FROM pg_attribute WHERE attrelid = format('public.%I', a.table_name)::regclass AND attnum > 0 AND NOT attisdropped AND attgenerated = '';
  EXECUTE format('INSERT INTO public.%I (%s) %s SELECT %s FROM jsonb_populate_record(NULL::public.%I, $1)',
                 a.table_name, v_cols, CASE WHEN v_ident THEN 'OVERRIDING SYSTEM VALUE' ELSE '' END, v_cols, a.table_name)
    USING a.row_data;
  INSERT INTO archive_restores (archive_id) VALUES (p_id);
END $$;

REVOKE ALL ON FUNCTION archive_restore(bigint), archive_attach_all() FROM PUBLIC;

SELECT count(*) AS tables_attached FROM archive_attach_all();

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM archive_uncovered_tables()) THEN
    RAISE EXCEPTION '122: tables left without archive triggers: %', (SELECT string_agg(t, ', ') FROM archive_uncovered_tables() t);
  END IF;
END $$;

COMMIT;
