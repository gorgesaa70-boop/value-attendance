-- split/000 — the 4-database split, phase 3 (plan «خطة تقسيم فاليو نيفو على 4 قواعد بيانات»): the layout of ONE database.
--
-- PROPOSED — applied only to the four split databases (first on Neon test branches, with the owner's approval), never
-- to today's single production database. It runs after the schema clone, 105 (archive instead of delete) and 106
-- (outbox), in each of the 4 databases, then db/proposed/split/<domain>/001_layout.sql calls split_apply_layout().
-- Nothing here deletes data: no DROP TABLE, no DROP COLUMN, no DELETE, no TRUNCATE (test/split-phase3.test.ts checks
-- every file of db/proposed/split/). The only things removed are foreign-key CONSTRAINTS that would point into
-- another database — each one is first written, with its full definition, into split_soft_refs.
--
-- Every database keeps the whole schema. The layout (api/src/split/layout.ts, as JSON) says where each table lives:
--   own      — tables of this database's domain
--   replica  — read-only copies of another domain's tables (106 installs their guard and their owner's capture)
--   per-db   — bookkeeping each database keeps for itself
--   absent   — tables of the other domains: empty here forever; a row trigger refuses any write
--
-- split_apply_layout() is idempotent: the migration runner of the split (api/src/split/migrate-split.ts) calls it
-- again after every later migration, so a foreign key or a table added later is placed the same way.

CREATE TABLE IF NOT EXISTS split_soft_refs (
  child_table      text        NOT NULL,
  constraint_name  text        NOT NULL,
  child_columns    text[]      NOT NULL,
  parent_table     text        NOT NULL,
  parent_columns   text[]      NOT NULL,
  parent_domain    text        NOT NULL,
  reason           text        NOT NULL CHECK (reason IN ('other_database', 'replica_copy')),
  definition       text        NOT NULL,              -- pg_get_constraintdef: enough to add the constraint back
  softened_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (child_table, constraint_name)
);
COMMENT ON TABLE split_soft_refs IS
  'Foreign keys of the single database that point into another of the 4 databases (or out of a read-only copy). '
  'Kept as data: the API checks the row before writing, the daily orphan check (tools/split verify) finds any left.';

-- one row per table the copy tool (tools/split) filled in this database: aggregate figures only, never row data
CREATE TABLE IF NOT EXISTS split_copy_log (
  table_name  text        NOT NULL,
  mode        text        NOT NULL CHECK (mode IN ('copy', 'reverse')),
  rows        bigint      NOT NULL,
  digest      text        NOT NULL,              -- md5 over the rows' md5 in key order (the same figure verify compares)
  source      text        NOT NULL,              -- the source database's name (never a connection string)
  copied_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (table_name, mode, copied_at)
);

-- where a table lives in database `here` (NULL: the table is not in the layout at all)
CREATE OR REPLACE FUNCTION split_placement(layout jsonb, here text, t text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN layout -> 'every' ? t                                            THEN 'per-db'
    WHEN layout -> 'tables' ->> t = here                                  THEN 'own'
    WHEN layout -> 'replicas' ? t AND layout -> 'replicas' ->> t <> here  THEN 'replica'
    WHEN layout -> 'tables' ? t OR layout -> 'replicas' ? t               THEN 'absent'
  END
$$;

-- the domain a table belongs to (for messages and split_soft_refs.parent_domain)
CREATE OR REPLACE FUNCTION split_table_domain(layout jsonb, t text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT coalesce(layout -> 'tables' ->> t, layout -> 'replicas' ->> t, CASE WHEN layout -> 'every' ? t THEN 'every' END)
$$;

-- row guard on an absent table: this database never holds its rows. Row level (not statement level) so that a cascade
-- from a table that lives here into an empty absent table, which touches no row, is not refused.
CREATE OR REPLACE FUNCTION split_absent_guard() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  RAISE EXCEPTION 'not_in_this_database: % lives in the % database, not here', TG_TABLE_NAME, TG_ARGV[0]
    USING ERRCODE = 'P0001';
END $fn$;

-- a per-database sequence never goes back and starts at least at `floor` (each database numbers its own rows from a
-- separate range: ids of the 4 databases never collide)
CREATE OR REPLACE FUNCTION split_sequence_floor(seq text, floor bigint) RETURNS void LANGUAGE plpgsql AS $fn$
DECLARE cur bigint; called boolean;
BEGIN
  IF to_regclass(format('public.%I', seq)) IS NULL THEN RETURN; END IF;
  EXECUTE format('SELECT last_value, is_called FROM %I', seq) INTO cur, called;
  IF cur < floor THEN PERFORM setval(format('public.%I', seq)::regclass, floor, false); END IF;
END $fn$;

-- the foreign keys a database would still have across two databases (must be none after split_apply_layout)
CREATE OR REPLACE FUNCTION split_crossing_keys(this_domain text, layout jsonb)
RETURNS TABLE (child_table text, constraint_name text, parent_table text, why text) LANGUAGE sql STABLE AS $$
  SELECT cl.relname::text, con.conname::text, pl.relname::text,
         CASE WHEN split_placement(layout, this_domain, cl.relname) = 'replica' THEN 'replica_copy' ELSE 'other_database' END
    FROM pg_constraint con
    JOIN pg_class cl ON cl.oid = con.conrelid AND cl.relnamespace = 'public'::regnamespace
    JOIN pg_class pl ON pl.oid = con.confrelid
   WHERE con.contype = 'f'
     AND split_placement(layout, this_domain, cl.relname) IN ('own', 'replica', 'per-db')
     AND (split_placement(layout, this_domain, cl.relname) = 'replica'
          OR coalesce(split_placement(layout, this_domain, pl.relname), 'absent') = 'absent')
$$;

-- applies the layout to THIS database. Returns what it did: {"softened": n, "guarded": n, "unguarded": n}.
CREATE OR REPLACE FUNCTION split_apply_layout(this_domain text, layout jsonb) RETURNS jsonb LANGUAGE plpgsql AS $fn$
DECLARE
  r record; c record; n_soft int := 0; n_guard int := 0; n_unguard int := 0; place text; unknown text;
BEGIN
  IF this_domain NOT IN ('core', 'crm', 'finance', 'realestate') THEN RAISE EXCEPTION 'unknown domain %', this_domain; END IF;
  -- which database this is: recorded once, a different answer refused (106 split_install_triggers checks it again)
  IF EXISTS (SELECT 1 FROM split_identity WHERE domain <> this_domain) THEN
    RAISE EXCEPTION 'this database is %, not %', (SELECT domain FROM split_identity), this_domain;
  END IF;
  INSERT INTO split_identity (domain) VALUES (this_domain) ON CONFLICT DO NOTHING;

  -- every table must be placed: a table nobody placed would be written in an unknown database
  SELECT string_agg(t.relname, ', ' ORDER BY t.relname) INTO unknown
    FROM pg_class t WHERE t.relnamespace = 'public'::regnamespace AND t.relkind IN ('r', 'p')
     AND split_placement(layout, this_domain, t.relname) IS NULL;
  IF unknown IS NOT NULL THEN RAISE EXCEPTION 'split layout: no domain for table(s) %', unknown; END IF;

  -- 1. foreign keys that would cross two databases → recorded soft references
  FOR c IN SELECT * FROM split_crossing_keys(this_domain, layout) LOOP
    SELECT con.oid, pg_get_constraintdef(con.oid) AS def,
           ARRAY(SELECT a.attname::text FROM unnest(con.conkey) WITH ORDINALITY k(n, i) JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.n ORDER BY k.i) AS ccols,
           ARRAY(SELECT a.attname::text FROM unnest(con.confkey) WITH ORDINALITY k(n, i) JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.n ORDER BY k.i) AS pcols
      INTO r
      FROM pg_constraint con WHERE con.conname = c.constraint_name AND con.conrelid = format('public.%I', c.child_table)::regclass;
    INSERT INTO split_soft_refs (child_table, constraint_name, child_columns, parent_table, parent_columns, parent_domain, reason, definition)
    VALUES (c.child_table, c.constraint_name, r.ccols, c.parent_table, r.pcols, coalesce(split_table_domain(layout, c.parent_table), '?'), c.why, r.def)
    ON CONFLICT (child_table, constraint_name) DO UPDATE SET definition = EXCLUDED.definition, reason = EXCLUDED.reason,
      parent_table = EXCLUDED.parent_table, parent_columns = EXCLUDED.parent_columns, child_columns = EXCLUDED.child_columns,
      parent_domain = EXCLUDED.parent_domain, softened_at = now();
    EXECUTE format('ALTER TABLE public.%I DROP CONSTRAINT %I', c.child_table, c.constraint_name);
    n_soft := n_soft + 1;
  END LOOP;

  -- 2. absent tables: a row guard (and a TRUNCATE guard); a table that lives here again loses its guard
  FOR r IN SELECT t.relname FROM pg_class t WHERE t.relnamespace = 'public'::regnamespace AND t.relkind = 'r' ORDER BY 1 LOOP
    place := split_placement(layout, this_domain, r.relname);
    IF place = 'absent' THEN
      -- already guarded for the same owner: nothing to do (no lock taken on every deploy)
      CONTINUE WHEN EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = format('public.%I', r.relname)::regclass
        AND tgname = 'aa_split_absent_guard' AND tgargs = convert_to(split_table_domain(layout, r.relname), 'UTF8') || '\x00'::bytea);
      EXECUTE format('DROP TRIGGER IF EXISTS aa_split_absent_guard ON public.%I', r.relname);
      EXECUTE format('DROP TRIGGER IF EXISTS aa_split_absent_truncate ON public.%I', r.relname);
      EXECUTE format('CREATE TRIGGER aa_split_absent_guard BEFORE INSERT OR UPDATE OR DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION split_absent_guard(%L)',
                     r.relname, split_table_domain(layout, r.relname));
      EXECUTE format('CREATE TRIGGER aa_split_absent_truncate BEFORE TRUNCATE ON public.%I FOR EACH STATEMENT EXECUTE FUNCTION split_absent_guard(%L)',
                     r.relname, split_table_domain(layout, r.relname));
      n_guard := n_guard + 1;
    ELSIF EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = format('public.%I', r.relname)::regclass AND tgname = 'aa_split_absent_guard') THEN
      EXECUTE format('DROP TRIGGER IF EXISTS aa_split_absent_guard ON public.%I', r.relname);
      EXECUTE format('DROP TRIGGER IF EXISTS aa_split_absent_truncate ON public.%I', r.relname);
      n_unguard := n_unguard + 1;
    END IF;
  END LOOP;

  -- 3. replica copies (read-only guard) and the capture of the tables this database owns (106)
  PERFORM split_install_triggers(this_domain, layout -> 'replicas');

  RETURN jsonb_build_object('softened', n_soft, 'guarded', n_guard, 'unguarded', n_unguard);
END $fn$;

-- only the migration owner may run it
REVOKE ALL ON FUNCTION split_apply_layout(text, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION split_sequence_floor(text, bigint) FROM PUBLIC;
