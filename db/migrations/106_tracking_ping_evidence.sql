-- 106 (approved by the owner 2026-12-03): what each follow-up reading was evidence of, so the Wi-Fi-first presence can
-- be MEASURED on real phones (true / false exits, missed exits, Wi-Fi vs GPS share, scan freshness).
-- Additive, nullable columns only; nothing existing changes; older app versions keep working (their readings leave the
-- Wi-Fi columns empty). No neighbour network is ever stored: counts, signal levels and ages only.
-- Rollback:
--   ALTER TABLE tracking_pings DROP COLUMN IF EXISTS evidence_source, DROP COLUMN IF EXISTS evidence_why,
--     DROP COLUMN IF EXISTS wifi_side, DROP COLUMN IF EXISTS wifi_best_rssi, DROP COLUMN IF EXISTS wifi_scan_age_s,
--     DROP COLUMN IF EXISTS wifi_heard, DROP COLUMN IF EXISTS presence;
ALTER TABLE tracking_pings
  ADD COLUMN IF NOT EXISTS evidence_source text,      -- wifi_connected / wifi_scan / gps / none / mocked
  ADD COLUMN IF NOT EXISTS evidence_why    text,      -- why it was (not) evidence: office_wifi_near / weak / network_fix / edge / impossible_jump / wifi_conflict… / mocked
  ADD COLUMN IF NOT EXISTS wifi_side       text,      -- connected / strong / weak / absent / unavailable / conflict
  ADD COLUMN IF NOT EXISTS wifi_best_rssi  smallint,  -- the loudest OFFICE access point heard in a fresh scan (dBm)
  ADD COLUMN IF NOT EXISTS wifi_scan_age_s integer,   -- age of the freshest scan reading the phone had (seconds)
  ADD COLUMN IF NOT EXISTS wifi_heard      smallint,  -- how many access points the fresh scan heard (a count, never their names)
  ADD COLUMN IF NOT EXISTS presence        text;      -- inside_confirmed / inside_probable / exit_suspected / outside_confirmed / location_uncertain
