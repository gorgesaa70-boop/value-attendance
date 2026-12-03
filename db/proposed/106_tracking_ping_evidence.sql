-- 106 (PROPOSED — not applied; needs the owner's approval): what each follow-up reading was evidence of, so the
-- Wi-Fi-first presence can be MEASURED on real phones (false exits / false «inside» per phone, Wi-Fi vs GPS share,
-- scan freshness) instead of inferred from coordinates.
-- Additive, nullable columns only; nothing existing changes; old app versions keep working.
-- Rollback: ALTER TABLE tracking_pings DROP COLUMN evidence_why, DROP COLUMN wifi_side, DROP COLUMN wifi_best_rssi,
--           DROP COLUMN wifi_heard, DROP COLUMN presence;
ALTER TABLE tracking_pings
  ADD COLUMN IF NOT EXISTS evidence_why   text,      -- office_wifi / office_wifi_scan / office_wifi_near / weak / network_fix / edge / wifi_conflict:… / mocked
  ADD COLUMN IF NOT EXISTS wifi_side      text,      -- connected / strong / weak / absent / unavailable / conflict
  ADD COLUMN IF NOT EXISTS wifi_best_rssi smallint,  -- the loudest office access point heard (dBm), null = none
  ADD COLUMN IF NOT EXISTS wifi_heard     smallint,  -- how many access points the phone's fresh scan heard (count only)
  ADD COLUMN IF NOT EXISTS presence       text;      -- inside_confirmed / inside_probable / exit_suspected / outside_confirmed / location_uncertain
