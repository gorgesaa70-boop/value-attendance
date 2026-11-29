-- 099 — GPS attendance location policy on top of the attendance evidence of 096 (2026-11-29).
-- PROPOSED: not in db/migrations, so no deploy applies it. Promote it only after it was validated on a copy of the
-- production database and approved.
--
-- What it adds, and why the existing records are not enough:
--  • work_locations.polygon (+ who / when): the office today is a circle (lat, lng, radius_m); a building outline cannot
--    be stored in those columns. NULL = the circle keeps working exactly as before.
--  • company_settings.location_*: the policy is configurable; nothing in company_settings holds it today. The defaults
--    reproduce today's behaviour: mode 'monitor' (today's acceptance rule decides, the stricter verdict is only
--    recorded), accuracy 200 m (today's hard-coded limit), boundary tolerance 0, and the fix-time requirement OFF.
--    Nothing here switches 'enforce' on — that is an owner decision made later in the settings screen.
--  • attendance_events.fix_time + location_check: migration 096 keeps the phone's claims and the server's facts
--    (device_time, server_received_at, lat, lng, accuracy_m, mocked, flags). It has no place for the time the GPS fix
--    itself was taken (needed to tell a stale reading from a fresh one) nor for the decision made on the reading
--    (method, distance to the boundary, legacy vs strict verdict, the policy in force) — `flags` is a list of labels and
--    cannot hold numbers or which rule decided. Both are added to the SAME table: no second evidence table.
-- Existing rows: untouched (the new columns are NULL / the defaults); no data is deleted, rewritten or back-filled.

ALTER TABLE work_locations ADD COLUMN IF NOT EXISTS polygon jsonb;
ALTER TABLE work_locations ADD COLUMN IF NOT EXISTS polygon_updated_at timestamptz;
ALTER TABLE work_locations ADD COLUMN IF NOT EXISTS polygon_updated_by uuid REFERENCES employees(id) ON DELETE SET NULL ON UPDATE CASCADE;
DO $$ BEGIN
  ALTER TABLE work_locations ADD CONSTRAINT work_locations_polygon_shape
    CHECK (polygon IS NULL OR (jsonb_typeof(polygon) = 'array' AND jsonb_array_length(polygon) BETWEEN 3 AND 100));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS location_policy_mode text NOT NULL DEFAULT 'monitor';
ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS location_max_accuracy_m int NOT NULL DEFAULT 200;
ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS location_boundary_tolerance_m int NOT NULL DEFAULT 0;
ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS location_max_age_seconds int NOT NULL DEFAULT 120;
ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS location_max_clock_skew_s int NOT NULL DEFAULT 120;
ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS location_max_network_delay_s int NOT NULL DEFAULT 45;
ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS location_require_fix_time boolean NOT NULL DEFAULT false;
DO $$ BEGIN
  ALTER TABLE company_settings ADD CONSTRAINT company_settings_location_policy CHECK (
        location_policy_mode IN ('monitor', 'enforce')
    AND location_max_accuracy_m BETWEEN 10 AND 500
    AND location_boundary_tolerance_m BETWEEN 0 AND 100
    AND location_max_age_seconds BETWEEN 15 AND 900
    AND location_max_clock_skew_s BETWEEN 30 AND 600
    AND location_max_network_delay_s BETWEEN 10 AND 300);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE attendance_events ADD COLUMN IF NOT EXISTS fix_time timestamptz;
ALTER TABLE attendance_events ADD COLUMN IF NOT EXISTS location_check jsonb;
