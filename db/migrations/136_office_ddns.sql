-- 136 — the office's dynamic-DNS name (rollback: ALTER TABLE work_locations DROP COLUMN ddns_host)
-- (2026-12-19, owner): the office router keeps a DDNS name (e.g. a free no-ip name) pointing at the office's current
-- public address. A punch whose request comes from that address is on the office network — evidence next to the GPS and
-- the office Wi-Fi, for the iPhone web app (api/src/lib/office-ip.ts). NULL = not used (the punch works as before).
-- Additive; set by the owner / administrative officer from the office screen (PATCH /work-locations/:id ddnsHost).
ALTER TABLE work_locations ADD COLUMN IF NOT EXISTS ddns_host text;
