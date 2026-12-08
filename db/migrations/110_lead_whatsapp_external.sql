-- 110 — Value Aqar's WhatsApp messages inside the lead's «واتساب» tab.
-- Value Aqar (valueaqar.com) posts every WhatsApp message of its business number (the client's, its bot's, its team's)
-- to /public/hooks/valueaqar; each one is stored on the client's lead next to the ones the salesman logs himself.
-- Additive only: two nullable columns + one partial unique index. Existing rows are untouched (both stay NULL).
-- Safe to re-run. PostgreSQL 16 and 18.
-- Rollback:
--   DROP INDEX IF EXISTS lead_whatsapp_external;
--   ALTER TABLE lead_whatsapp DROP COLUMN IF EXISTS external_id, DROP COLUMN IF EXISTS sender;

-- Meta's message id (wamid…): the same message delivered twice is stored once
ALTER TABLE lead_whatsapp ADD COLUMN IF NOT EXISTS external_id text CHECK (external_id IS NULL OR length(external_id) BETWEEN 1 AND 200);
-- who wrote it on Value Aqar: the client, Value Aqar's bot or Value Aqar's team (NULL = logged in this app)
ALTER TABLE lead_whatsapp ADD COLUMN IF NOT EXISTS sender text CHECK (sender IS NULL OR sender IN ('customer', 'bot', 'staff'));
CREATE UNIQUE INDEX IF NOT EXISTS lead_whatsapp_external ON lead_whatsapp (external_id) WHERE external_id IS NOT NULL;
