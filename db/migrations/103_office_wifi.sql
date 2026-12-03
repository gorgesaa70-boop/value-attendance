-- 103 — the office Wi-Fi (rollback: ALTER TABLE work_locations DROP COLUMN wifi_networks)
-- (2026-11-30, owner): the access points of each office (BSSID, and the network name for
-- people). A phone connected to one of them is in the office — evidence used next to the GPS location by the in-shift
-- follow-up and by check-in. Additive; set by the owner / administrative officer from the office screen.
ALTER TABLE work_locations ADD COLUMN IF NOT EXISTS wifi_networks jsonb NOT NULL DEFAULT '[]'::jsonb;
