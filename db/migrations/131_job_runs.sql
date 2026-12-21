-- 2026-12-15 (Neon compute): when each timed job last ran and when it is next due. The minute sweep kept its clock in
-- company_settings.last_sweep_at; company_settings is copied to crm, finance and realestate, so every minute woke all
-- four databases to copy a timestamp nobody reads there (1,490 of core's 1,495 outbox events in its first 27 hours).
-- Owned by core, never copied. due_at: a job of another database wakes it only from then on.
CREATE TABLE IF NOT EXISTS job_runs (
  name   text PRIMARY KEY,
  ran_at timestamptz,
  due_at timestamptz NOT NULL DEFAULT '-infinity'
);
