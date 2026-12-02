-- 105 — a marketing company's team accounts (2026-12-02, owner-approved).
-- Rollback: ALTER TABLE partner_sessions DROP COLUMN user_id; DROP TABLE marketing_company_users;
-- A company keeps its own sign-in (marketing_companies.login_*: its general manager, every right) and may have more
-- people signing in, each with a role:
--   * manager     — مدير عام: everything the company's own sign-in has (the money side and its team included);
--   * media_buyer — ميديا باير: the campaigns, Meta links and leads (phones, adding a lead / a campaign) — never the
--                   money side (percentage, monthly fee, contract, payments and their codes, money notifications).
-- Made by the office (شركات التسويق) or by the company's managers from their app. A session of a team member carries
-- his id (partner_sessions.user_id); NULL = the company's own sign-in, as before. Additive: no existing row changes.
CREATE TABLE marketing_company_users (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id           uuid NOT NULL REFERENCES marketing_companies(id) ON DELETE CASCADE,
  name                 text NOT NULL CHECK (length(btrim(name)) BETWEEN 2 AND 80),
  role                 text NOT NULL CHECK (role IN ('manager', 'media_buyer')),
  login_email          text CHECK (login_email IS NULL OR length(login_email) <= 160),
  login_phone          text CHECK (login_phone IS NULL OR length(login_phone) <= 30),
  login_phone_norm     text,
  password_hash        text NOT NULL,
  must_change_password boolean NOT NULL DEFAULT true,
  failed_logins        int NOT NULL DEFAULT 0,
  locked_until         timestamptz,
  active               boolean NOT NULL DEFAULT true,
  device_id            text,                    -- his phone, when the company is «linked to the device»
  device_label         text,
  created_at           timestamptz NOT NULL DEFAULT now(),
  created_by           uuid REFERENCES employees(id) ON DELETE SET NULL,           -- made by the office
  created_by_user      uuid REFERENCES marketing_company_users(id) ON DELETE SET NULL, -- made by one of the company's managers
  CONSTRAINT marketing_company_users_login CHECK (login_email IS NOT NULL OR login_phone IS NOT NULL)
);
CREATE UNIQUE INDEX marketing_company_users_email ON marketing_company_users (lower(login_email)) WHERE login_email IS NOT NULL;
CREATE UNIQUE INDEX marketing_company_users_phone ON marketing_company_users (login_phone_norm) WHERE login_phone_norm IS NOT NULL;
CREATE INDEX marketing_company_users_company ON marketing_company_users (company_id);

ALTER TABLE partner_sessions ADD COLUMN IF NOT EXISTS user_id uuid REFERENCES marketing_company_users(id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS partner_sessions_user ON partner_sessions (user_id) WHERE user_id IS NOT NULL;
