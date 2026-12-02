-- 104 — automatic check-out (2026-12-02, owner-approved).
-- Rollback: ALTER TABLE company_settings DROP COLUMN auto_checkout_window_minutes, DROP COLUMN auto_checkout_enabled;
-- When on, the shift follow-up keeps going after the shift end (for auto_checkout_window_minutes, NULL = until the end
-- of the day) while the employee is still checked in, and the confirmed exit from the office records his check-out at
-- the time he left. Off by default: nothing changes until the company switches it on (settings → خصم التأخير).
-- Additive only: no existing row or value is changed.
ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS auto_checkout_enabled boolean NOT NULL DEFAULT false;
ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS auto_checkout_window_minutes integer
  CHECK (auto_checkout_window_minutes IS NULL OR auto_checkout_window_minutes BETWEEN 30 AND 1440);
