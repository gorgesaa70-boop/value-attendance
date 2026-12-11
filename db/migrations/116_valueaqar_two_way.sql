-- 116 — Value Aqar both ways (owner, 2026-12-11): what the office does here shows on Value Aqar, and what Value Aqar
-- says about a unit (reserved / sold there) shows here instead of switching it off.
--   * partner_changes: every change of a Value Aqar item made HERE (a reservation / contract / cancellation on an adopted
--     unit, a resale / rental deal or withdrawal of an imported listing, an edit of a unit / listing / adopted project, a
--     unit added to an adopted project). Value Aqar reads them (GET /public/hooks/valueaqar/changes?after=N, its key).
--     A change Value Aqar itself sent (the webhook sets va.remote) is never written back.
--   * ex_inventory.external_state / brokerage_listings.external_state: reserved / sold ON VALUE AQAR (NULL: free there).
--     Shown as «محجوزة / مباعة على فاليو عقار»; such a unit / listing can't be reserved here.
-- Additive only. The listing parts need 088 + 112 (skipped when brokerage_listings is not there; re-run after them).
-- Safe to re-run. PostgreSQL 16 and 18.
-- Rollback:
--   DROP TRIGGER IF EXISTS va_inventory_changed ON ex_inventory; DROP TRIGGER IF EXISTS va_deal_changed ON ex_units;
--   DROP TRIGGER IF EXISTS va_project_changed ON commission_projects; DROP TRIGGER IF EXISTS va_listing_changed ON brokerage_listings;
--   DROP FUNCTION IF EXISTS va_inventory_changed(), va_deal_changed(), va_project_changed(), va_listing_changed(), va_remote(), va_change(text, text, text, jsonb);
--   DROP TABLE IF EXISTS partner_changes;
--   ALTER TABLE ex_inventory DROP COLUMN IF EXISTS external_state; ALTER TABLE brokerage_listings DROP COLUMN IF EXISTS external_state;

CREATE TABLE IF NOT EXISTS partner_changes (
  id     bigserial PRIMARY KEY,
  source text NOT NULL DEFAULT 'valueaqar' CHECK (source IN ('valueaqar')),
  ref    text NOT NULL CHECK (length(ref) BETWEEN 3 AND 120),        -- 'valueaqar:<its id there>'
  kind   text NOT NULL CHECK (kind IN ('unit', 'listing', 'project', 'new_unit')),
  state  text CHECK (state IS NULL OR state IN ('available', 'reserved', 'sold', 'rented', 'withdrawn', 'inactive')),
  data   jsonb NOT NULL DEFAULT '{}',
  at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS partner_changes_ref ON partner_changes (source, ref, id DESC);

ALTER TABLE ex_inventory ADD COLUMN IF NOT EXISTS external_state text
  CHECK (external_state IS NULL OR external_state IN ('reserved', 'sold'));

-- a change that came from Value Aqar is not sent back to it
CREATE OR REPLACE FUNCTION va_remote() RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT coalesce(current_setting('va.remote', true), '') = '1'
$$;

-- one change for Value Aqar; a state equal to the last one sent for the same item is not repeated
CREATE OR REPLACE FUNCTION va_change(_ref text, _kind text, _state text, _data jsonb) RETURNS void LANGUAGE plpgsql AS $$
DECLARE last_state text;
BEGIN
  IF _state IS NOT NULL THEN
    SELECT c.state INTO last_state FROM partner_changes c WHERE c.source = 'valueaqar' AND c.ref = _ref AND c.state IS NOT NULL ORDER BY c.id DESC LIMIT 1;
    IF last_state IS NOT DISTINCT FROM _state THEN _state := NULL; END IF;
  END IF;
  IF _state IS NULL AND coalesce(_data, '{}'::jsonb) = '{}'::jsonb THEN RETURN; END IF;
  INSERT INTO partner_changes (ref, kind, state, data) VALUES (_ref, _kind, _state, coalesce(_data, '{}'::jsonb));
END $$;

-- an adopted unit edited here / switched on or off; a unit added here to an adopted project
CREATE OR REPLACE FUNCTION va_inventory_changed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE d jsonb := '{}'::jsonb; st text; pref text;
BEGIN
  IF va_remote() THEN RETURN NULL; END IF;
  IF NEW.external_ref LIKE 'valueaqar:%' AND TG_OP = 'UPDATE' AND OLD.external_ref IS NOT DISTINCT FROM NEW.external_ref THEN
    IF NEW.unit_no IS DISTINCT FROM OLD.unit_no THEN d := d || jsonb_build_object('unit_no', NEW.unit_no); END IF;
    IF NEW.unit_type IS DISTINCT FROM OLD.unit_type THEN d := d || jsonb_build_object('unit_type', NEW.unit_type); END IF;
    IF NEW.floor IS DISTINCT FROM OLD.floor THEN d := d || jsonb_build_object('floor', NEW.floor); END IF;
    IF NEW.area_m2 IS DISTINCT FROM OLD.area_m2 THEN d := d || jsonb_build_object('area_m2', NEW.area_m2); END IF;
    IF NEW.unit_price IS DISTINCT FROM OLD.unit_price THEN d := d || jsonb_build_object('price', NEW.unit_price); END IF;
    IF NEW.active IS DISTINCT FROM OLD.active THEN
      st := CASE WHEN NOT NEW.active THEN 'inactive' ELSE 'available' END;
    END IF;
    PERFORM va_change(NEW.external_ref, 'unit', st, jsonb_strip_nulls(d));
  ELSIF TG_OP = 'INSERT' AND NEW.external_ref IS NULL THEN
    SELECT pp.external_id INTO pref FROM partner_projects pp
     WHERE pp.source = 'valueaqar' AND pp.project_id = NEW.project_id AND pp.status = 'adopted' LIMIT 1;
    IF pref IS NOT NULL THEN
      INSERT INTO partner_changes (ref, kind, data) VALUES ('valueaqar:' || pref, 'new_unit', jsonb_strip_nulls(jsonb_build_object(
        'valunivo_id', NEW.id::text, 'unit_no', NEW.unit_no, 'unit_type', NEW.unit_type, 'floor', NEW.floor,
        'area_m2', NEW.area_m2, 'price', NEW.unit_price)));
    END IF;
  END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS va_inventory_changed ON ex_inventory;
CREATE TRIGGER va_inventory_changed AFTER INSERT OR UPDATE ON ex_inventory FOR EACH ROW EXECUTE FUNCTION va_inventory_changed();

-- a reservation / contract / cancellation on an adopted unit
CREATE OR REPLACE FUNCTION va_deal_changed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE inv record; st text;
BEGIN
  IF va_remote() THEN RETURN NULL; END IF;
  IF TG_OP = 'UPDATE' AND NEW.status IS NOT DISTINCT FROM OLD.status AND NEW.inventory_id IS NOT DISTINCT FROM OLD.inventory_id THEN RETURN NULL; END IF;
  SELECT i.id, i.unit_no, i.external_ref INTO inv FROM ex_inventory i
   WHERE i.project_id = NEW.project_id AND i.external_ref LIKE 'valueaqar:%'
     AND (i.id = NEW.inventory_id OR (NEW.inventory_id IS NULL AND lower(trim(i.unit_no)) = lower(trim(NEW.unit_no))))
   LIMIT 1;
  IF inv.id IS NULL THEN RETURN NULL; END IF;
  IF NEW.status = 'cancelled' THEN
    -- another live reservation on the same unit keeps it taken
    IF EXISTS (SELECT 1 FROM ex_units u WHERE u.project_id = NEW.project_id AND u.id <> NEW.id AND u.status <> 'cancelled'
                 AND (u.inventory_id = inv.id OR (u.inventory_id IS NULL AND lower(trim(u.unit_no)) = lower(trim(inv.unit_no))))) THEN
      RETURN NULL;
    END IF;
    st := 'available';
  ELSIF NEW.status = 'contracted' THEN st := 'sold';
  ELSE st := 'reserved';
  END IF;
  PERFORM va_change(inv.external_ref, 'unit', st, '{}'::jsonb);
  -- the office's own reservation is what counts for this unit now
  UPDATE ex_inventory SET external_state = NULL WHERE id = inv.id AND external_state IS NOT NULL;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS va_deal_changed ON ex_units;
CREATE TRIGGER va_deal_changed AFTER INSERT OR UPDATE ON ex_units FOR EACH ROW EXECUTE FUNCTION va_deal_changed();

-- an adopted project renamed here
CREATE OR REPLACE FUNCTION va_project_changed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE pref text;
BEGIN
  IF va_remote() OR NEW.name IS NOT DISTINCT FROM OLD.name THEN RETURN NULL; END IF;
  SELECT pp.external_id INTO pref FROM partner_projects pp
   WHERE pp.source = 'valueaqar' AND pp.project_id = NEW.id AND pp.status = 'adopted' LIMIT 1;
  IF pref IS NOT NULL THEN PERFORM va_change('valueaqar:' || pref, 'project', NULL, jsonb_build_object('name', NEW.name)); END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS va_project_changed ON commission_projects;
CREATE TRIGGER va_project_changed AFTER UPDATE ON commission_projects FOR EACH ROW EXECUTE FUNCTION va_project_changed();

-- an imported resale / rental listing: its deal, its withdrawal, its edits (needs 088 + 112)
DO $do$
BEGIN
  IF to_regclass('public.brokerage_listings') IS NULL OR NOT EXISTS (SELECT 1 FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'brokerage_listings' AND column_name = 'external_ref') THEN
    RAISE NOTICE '116: brokerage_listings / its external_ref not there yet — the listing parts wait for 088 + 112';
    RETURN;
  END IF;
  ALTER TABLE brokerage_listings ADD COLUMN IF NOT EXISTS external_state text
    CHECK (external_state IS NULL OR external_state IN ('reserved', 'sold'));
  CREATE OR REPLACE FUNCTION va_listing_changed() RETURNS trigger LANGUAGE plpgsql AS $f$
  DECLARE d jsonb := '{}'::jsonb; st text;
  BEGIN
    IF va_remote() OR NEW.external_ref IS NULL OR NEW.external_ref NOT LIKE 'valueaqar:%' THEN RETURN NULL; END IF;
    IF NEW.title IS DISTINCT FROM OLD.title THEN d := d || jsonb_build_object('title', NEW.title); END IF;
    IF NEW.price_egp IS DISTINCT FROM OLD.price_egp THEN d := d || jsonb_build_object('price', NEW.price_egp); END IF;
    IF NEW.area_m2 IS DISTINCT FROM OLD.area_m2 THEN d := d || jsonb_build_object('area_m2', NEW.area_m2); END IF;
    IF NEW.description IS DISTINCT FROM OLD.description THEN d := d || jsonb_build_object('description', NEW.description); END IF;
    IF NEW.status IS DISTINCT FROM OLD.status THEN
      st := CASE NEW.status WHEN 'available' THEN 'available' WHEN 'pending' THEN 'reserved' WHEN 'withdrawn' THEN 'withdrawn'
                            WHEN 'sold' THEN CASE WHEN NEW.kind = 'rental' THEN 'rented' ELSE 'sold' END END;
    END IF;
    PERFORM va_change(NEW.external_ref, 'listing', st, jsonb_strip_nulls(d));
    RETURN NULL;
  END $f$;
  DROP TRIGGER IF EXISTS va_listing_changed ON brokerage_listings;
  CREATE TRIGGER va_listing_changed AFTER UPDATE ON brokerage_listings FOR EACH ROW EXECUTE FUNCTION va_listing_changed();
END $do$;
