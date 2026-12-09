-- 112 — Value Aqar import (owner, 2026-12-09): a Value Aqar property (resale / rental) imported into «إعادة بيع» /
-- «إيجار» keeps the property's own Value Aqar id, so importing it again (or its later changes) never makes a second
-- listing; and each salesperson can be linked to his Value Aqar account, so the properties he posted there come in
-- under his name.
-- Additive only: one nullable column (+ a partial unique index) and one new table. Existing rows are untouched.
-- Safe to re-run. PostgreSQL 16 and 18.
-- Rollback:
--   DROP TABLE IF EXISTS partner_agent_links;
--   DROP INDEX IF EXISTS brokerage_listings_external;
--   ALTER TABLE brokerage_listings DROP COLUMN IF EXISTS external_ref;

-- 'valueaqar:<the property's id on Value Aqar>' (NULL: typed in the app, as before)
ALTER TABLE brokerage_listings ADD COLUMN IF NOT EXISTS external_ref text
  CHECK (external_ref IS NULL OR length(external_ref) BETWEEN 3 AND 200);
CREATE UNIQUE INDEX IF NOT EXISTS brokerage_listings_external ON brokerage_listings (external_ref) WHERE external_ref IS NOT NULL;

-- a salesperson ↔ his account on Value Aqar (one account per person, one person per account). Unlinking clears
-- employee_id (the runtime role has no DELETE here).
CREATE TABLE IF NOT EXISTS partner_agent_links (
  source       text NOT NULL CHECK (source IN ('valueaqar')),
  external_id  text NOT NULL CHECK (length(trim(external_id)) BETWEEN 1 AND 120),
  employee_id  uuid REFERENCES employees(id),
  linked_by    uuid REFERENCES employees(id),
  linked_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (source, external_id),
  UNIQUE (source, employee_id)
);
