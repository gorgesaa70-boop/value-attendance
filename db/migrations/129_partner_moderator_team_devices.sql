-- 129 — owner request 2026-12-14 (additive only; PostgreSQL 16 and 18; safe to re-run):
--  1. a marketing company's team account may be a «moderator» (مودريتور): the campaigns, Meta links and leads like a
--     media buyer — never the money side, never the team (decided in code: auth/partner.ts canFinance / canManageTeam);
--  2. a team account may sign in from more than one device: a new device ASKS (like an employee's new phone) and, once
--     approved, is added to its devices (the first one stays); a refused device stays refused;
--  3. «شركات التسويق» is its own permission (marketing.companies), given to the administrative officer
--     (holders of cash.office keep it through the registry's splitFrom).
-- Rollback:
--   ALTER TABLE marketing_company_users DROP CONSTRAINT marketing_company_users_role_check;
--   ALTER TABLE marketing_company_users ADD CONSTRAINT marketing_company_users_role_check CHECK (role IN ('manager', 'media_buyer'));
--   ALTER TABLE marketing_company_users DROP COLUMN pending_device_id, DROP COLUMN pending_device_label, DROP COLUMN pending_device_at,
--     DROP COLUMN rejected_device_ids, DROP COLUMN device_ids;
--   DELETE FROM role_permissions WHERE perm_key = 'marketing.companies'; DELETE FROM permissions WHERE key = 'marketing.companies';

ALTER TABLE marketing_company_users DROP CONSTRAINT IF EXISTS marketing_company_users_role_check;
ALTER TABLE marketing_company_users ADD CONSTRAINT marketing_company_users_role_check CHECK (role IN ('manager', 'media_buyer', 'moderator'));

ALTER TABLE marketing_company_users
  ADD COLUMN IF NOT EXISTS device_ids           text[] NOT NULL DEFAULT '{}',   -- approved devices besides the first one (device_id)
  ADD COLUMN IF NOT EXISTS pending_device_id    text CHECK (pending_device_id IS NULL OR pending_device_id ~ '^[A-Za-z0-9_-]{16,100}$'),
  ADD COLUMN IF NOT EXISTS pending_device_label text,
  ADD COLUMN IF NOT EXISTS pending_device_at    timestamptz,
  ADD COLUMN IF NOT EXISTS rejected_device_ids  text[] NOT NULL DEFAULT '{}';

-- the permission rows: only in the database that owns these tables (one database, or core under the split — the other
-- three hold read-only copies that the relay fills)
DO $$ DECLARE owned boolean := true; BEGIN
  -- split_placements exists only under the split (read through EXECUTE: a plain reference fails where it does not exist)
  IF to_regclass('public.split_placements') IS NOT NULL THEN
    EXECUTE $q$SELECT EXISTS (SELECT 1 FROM split_placements WHERE table_name = 'permissions' AND placement = 'own')$q$ INTO owned;
  END IF;
  IF owned THEN
    INSERT INTO permissions (key, description) VALUES
      ('marketing.companies', 'Marketing companies: see and manage them, their team accounts and devices')
      ON CONFLICT (key) DO NOTHING;
    INSERT INTO role_permissions (role_key, perm_key)
    SELECT r.key, 'marketing.companies' FROM roles r WHERE r.key IN ('owner', 'manager', 'admin_officer')
    ON CONFLICT DO NOTHING;
  END IF;
END $$;
