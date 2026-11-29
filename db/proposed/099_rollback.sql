-- 099 rollback — for a failed install on a TEST copy only (never run by tests or by the deploy).
-- Drops only what 099 added. Losing it means: saved office outlines, the location policy settings and the per-punch
-- location decision / fix time are gone; attendance, attendance_events rows and every other record stay.
-- Check before running on anything but a copy: SELECT count(*) FROM work_locations WHERE polygon IS NOT NULL;
ALTER TABLE attendance_events DROP COLUMN IF EXISTS location_check;
ALTER TABLE attendance_events DROP COLUMN IF EXISTS fix_time;
ALTER TABLE company_settings DROP CONSTRAINT IF EXISTS company_settings_location_policy;
ALTER TABLE company_settings DROP COLUMN IF EXISTS location_require_fix_time;
ALTER TABLE company_settings DROP COLUMN IF EXISTS location_max_network_delay_s;
ALTER TABLE company_settings DROP COLUMN IF EXISTS location_max_clock_skew_s;
ALTER TABLE company_settings DROP COLUMN IF EXISTS location_max_age_seconds;
ALTER TABLE company_settings DROP COLUMN IF EXISTS location_boundary_tolerance_m;
ALTER TABLE company_settings DROP COLUMN IF EXISTS location_max_accuracy_m;
ALTER TABLE company_settings DROP COLUMN IF EXISTS location_policy_mode;
ALTER TABLE work_locations DROP CONSTRAINT IF EXISTS work_locations_polygon_shape;
ALTER TABLE work_locations DROP COLUMN IF EXISTS polygon_updated_by;
ALTER TABLE work_locations DROP COLUMN IF EXISTS polygon_updated_at;
ALTER TABLE work_locations DROP COLUMN IF EXISTS polygon;
DELETE FROM schema_migrations WHERE name = '099_gps_location_policy.sql';
