-- split/000 — the 4-database split, phase 3 (plan «خطة تقسيم فاليو نيفو على 4 قواعد بيانات»): the layout of ONE database.
--
-- PROPOSED — applied only to the four split databases (first on Neon test branches, with the owner's approval), never
-- to today's single production database. It runs after the schema clone, 122 (archive instead of delete) and 123
-- (outbox), in each of the 4 databases, then db/proposed/split/<domain>/001_layout.sql calls split_apply_layout().
-- Nothing here deletes data: no DROP TABLE, no DROP COLUMN, no DELETE, no TRUNCATE (test/split-phase3.test.ts checks
-- every file of db/proposed/split/). The only things removed are foreign-key CONSTRAINTS that would point into
-- another database — each one is first written, with its full definition, into split_soft_refs.
--
-- Every database keeps the whole schema. The layout (api/src/split/layout.ts, as JSON) says where each table lives:
--   own      — tables of this database's domain
--   replica  — read-only copies of another domain's tables (123 installs their guard and their owner's capture)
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

-- the DATABASE OWNERSHIP REGISTRY of this database (written by split_apply_layout, every time it runs): where each
-- table lives here. The API checks it at start-up (split/outbox.ts checkIdentity): the runtime role may not read a table
-- this database does not hold — a statement sent to the wrong database fails loudly instead of reading an empty table.
CREATE TABLE IF NOT EXISTS split_placements (
  table_name    text PRIMARY KEY,
  placement     text NOT NULL CHECK (placement IN ('own', 'replica', 'per-db', 'absent')),
  owner_domain  text,                                  -- the database that writes it (NULL for per-db)
  placed_at     timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE split_placements IS 'Database ownership registry of the 4-database split: own / replica / per-db / absent for every table.';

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

-- R2 file registry (091) in the split: a file record lives only in the database of its category (api/src/split/
-- file-domains.ts). TG_ARGV = the categories of this database; any other category is refused, so a file can never be
-- recorded (and later linked or purged) in a database whose tables cannot reference it.
CREATE OR REPLACE FUNCTION split_file_category_guard() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  IF NOT (NEW.category = ANY (TG_ARGV)) THEN
    RAISE EXCEPTION 'file_not_in_this_database: % files live in another database, not here', NEW.category USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $fn$;

-- 116 (Value Aqar both ways) in the split. 116's va_deal_changed runs on ex_units (finance) and reads ex_inventory /
-- writes partner_changes + ex_inventory (realestate): in finance those tables are absent. split_apply_layout replaces
-- that trigger IN FINANCE ONLY by split_va_deal_forward, which puts the unit's row in the outbox (same transaction) as
-- the command valueaqar.unit_deal (api/src/split/db-commands.ts); realestate applies it with split_va_deal_apply —
-- 116's logic, line for line, on the forwarded row. The test split-guards.test.ts runs the same reservations in one
-- database and in the split and compares the Value Aqar feed.
CREATE OR REPLACE FUNCTION split_va_deal_forward() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  IF va_remote() THEN RETURN NULL; END IF;
  IF TG_OP = 'UPDATE' AND NEW.status IS NOT DISTINCT FROM OLD.status AND NEW.inventory_id IS NOT DISTINCT FROM OLD.inventory_id THEN RETURN NULL; END IF;
  INSERT INTO outbox (kind, payload, pending) VALUES ('command',
    jsonb_build_object('name', 'valueaqar.unit_deal', 'args', jsonb_build_object('unit', to_jsonb(NEW),
      'old', CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) END)), '{realestate}');
  RETURN NULL;
END $fn$;

CREATE OR REPLACE FUNCTION split_va_deal_apply(u jsonb, o jsonb) RETURNS void LANGUAGE plpgsql AS $fn$
DECLARE inv record; st text;
  u_id uuid := (u ->> 'id')::uuid; u_project uuid := (u ->> 'project_id')::uuid; u_inv uuid := (u ->> 'inventory_id')::uuid;
  u_no text := u ->> 'unit_no'; u_status text := u ->> 'status';
BEGIN
  IF to_regclass('public.partner_changes') IS NULL THEN RETURN; END IF;
  SELECT i.id, i.unit_no, i.external_ref INTO inv FROM ex_inventory i
   WHERE i.project_id = u_project AND i.external_ref LIKE 'valueaqar:%'
     AND (i.id = u_inv OR (u_inv IS NULL AND lower(trim(i.unit_no)) = lower(trim(u_no))))
   LIMIT 1;
  IF inv.id IS NULL THEN RETURN; END IF;
  IF u_status = 'cancelled' THEN
    -- another live reservation on the same unit keeps it taken (the other units: realestate's read-only copy of ex_units,
    -- brought up to date by the relay before this command in the same batch)
    IF EXISTS (SELECT 1 FROM ex_units x WHERE x.project_id = u_project AND x.id <> u_id AND x.status <> 'cancelled'
                 AND (x.inventory_id = inv.id OR (x.inventory_id IS NULL AND lower(trim(x.unit_no)) = lower(trim(inv.unit_no))))) THEN
      RETURN;
    END IF;
    st := 'available';
  ELSIF u_status = 'contracted' THEN st := 'sold';
  ELSE st := 'reserved';
  END IF;
  PERFORM va_change(inv.external_ref, 'unit', st, '{}'::jsonb);
  UPDATE ex_inventory SET external_state = NULL WHERE id = inv.id AND external_state IS NOT NULL;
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
  r record; c record; n_soft int := 0; n_guard int := 0; n_unguard int := 0; n_revoked int := 0; place text; unknown text;
  cats text[]; who text;
BEGIN
  IF this_domain NOT IN ('core', 'crm', 'finance', 'realestate') THEN RAISE EXCEPTION 'unknown domain %', this_domain; END IF;
  -- which database this is: recorded once, a different answer refused (123 split_install_triggers checks it again)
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

  -- 3. replica copies (read-only guard) and the capture of the tables this database owns (123)
  PERFORM split_install_triggers(this_domain, layout -> 'replicas');

  -- 4. the ownership registry: one row per table, rewritten every time (a table placed differently is updated)
  INSERT INTO split_placements (table_name, placement, owner_domain)
  SELECT t.relname, split_placement(layout, this_domain, t.relname),
         CASE WHEN split_placement(layout, this_domain, t.relname) = 'per-db' THEN NULL ELSE split_table_domain(layout, t.relname) END
    FROM pg_class t WHERE t.relnamespace = 'public'::regnamespace AND t.relkind IN ('r', 'p')
  ON CONFLICT (table_name) DO UPDATE SET placement = EXCLUDED.placement, owner_domain = EXCLUDED.owner_domain, placed_at = now()
    WHERE (split_placements.placement, split_placements.owner_domain) IS DISTINCT FROM (EXCLUDED.placement, EXCLUDED.owner_domain);
  -- (no row is ever removed: this file deletes nothing, and tables are archived, never dropped — see 122)

  -- 5. the R2 file registry holds only this database's categories (091 installed: file_objects exists)
  IF to_regclass('public.file_objects') IS NOT NULL THEN
    SELECT coalesce(array_agg(key ORDER BY key), '{}') INTO cats FROM jsonb_each_text(coalesce(layout -> 'fileCategories', '{}')) WHERE value = this_domain;
    EXECUTE 'DROP TRIGGER IF EXISTS aa_split_file_category ON public.file_objects';
    EXECUTE format('CREATE TRIGGER aa_split_file_category BEFORE INSERT OR UPDATE OF category ON public.file_objects FOR EACH ROW EXECUTE FUNCTION split_file_category_guard(%s)',
                   coalesce((SELECT string_agg(quote_literal(k.cat), ', ') FROM unnest(cats) AS k(cat)), ''));
    SELECT string_agg(DISTINCT f.category, ', ') INTO unknown FROM file_objects f WHERE NOT (f.category = ANY (cats));
    IF unknown IS NOT NULL THEN RAISE EXCEPTION 'split layout: file records of other databases here (%)', unknown; END IF;
  END IF;

  -- 6. database triggers that would cross two databases, rerouted through the outbox (findings of src/split/db-audit.ts)
  IF this_domain = 'finance' AND EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'va_deal_changed' AND tgrelid = 'public.ex_units'::regclass) THEN
    EXECUTE 'DROP TRIGGER va_deal_changed ON public.ex_units';
  END IF;
  IF this_domain = 'finance' AND to_regclass('public.partner_changes') IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'aa_split_va_deal_forward' AND tgrelid = 'public.ex_units'::regclass) THEN
    EXECUTE 'CREATE TRIGGER aa_split_va_deal_forward AFTER INSERT OR UPDATE ON public.ex_units FOR EACH ROW EXECUTE FUNCTION split_va_deal_forward()';
  END IF;

  -- 7. the runtime role(s) may not touch a table this database does not hold: reading one fails ("permission denied")
  --    instead of returning nothing. (A table placed here again later needs its GRANT back by hand: nothing here grants.)
  FOR who IN SELECT jsonb_array_elements_text(coalesce(layout -> 'runtimeRoles', '[]')) LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = who);
    FOR r IN SELECT p.table_name, p.placement FROM split_placements p ORDER BY 1 LOOP
      IF r.placement = 'absent' AND to_regclass(format('public.%I', r.table_name)) IS NOT NULL THEN
        EXECUTE format('REVOKE ALL ON public.%I FROM %I', r.table_name, who);
        n_revoked := n_revoked + 1;
      END IF;
      -- a read-only copy is written by the relay (src/split/outbox.ts applyReplica: upsert, then DELETE of the keys the
      -- owner no longer has), connected as the runtime role: it needs DELETE as well. Nothing else can use it — the
      -- copy's split_replica_guard refuses INSERT / UPDATE / DELETE / TRUNCATE outside a relay transaction.
      IF r.placement = 'replica' AND to_regclass(format('public.%I', r.table_name)) IS NOT NULL THEN
        EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO %I', r.table_name, who);
      END IF;
    END LOOP;
  END LOOP;
  EXECUTE 'REVOKE ALL ON split_placements FROM PUBLIC';
  FOR who IN SELECT jsonb_array_elements_text(coalesce(layout -> 'runtimeRoles', '[]')) LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = who);
    -- read-only on the registry and the identity (the default privileges would also give INSERT/UPDATE); nothing on the
    -- tool's own tables. outbox / inbox_processed keep SELECT, INSERT, UPDATE: the API and its triggers write them.
    EXECUTE format('REVOKE ALL ON split_placements, split_identity, split_soft_refs, split_copy_log FROM %I', who);
    EXECUTE format('GRANT SELECT ON split_placements, split_identity TO %I', who);
  END LOOP;

  RETURN jsonb_build_object('softened', n_soft, 'guarded', n_guard, 'unguarded', n_unguard, 'revoked', n_revoked);
END $fn$;

-- only the migration owner may run it
REVOKE ALL ON FUNCTION split_apply_layout(text, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION split_sequence_floor(text, bigint) FROM PUBLIC;
