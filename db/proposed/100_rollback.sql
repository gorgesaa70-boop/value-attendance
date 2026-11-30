-- 100 rollback — for a failed install on a TEST copy only (never run by tests or by the deploy).
-- Removes only what 100 added. Losing it means: month closing history and the draft templates.
-- KPI definitions 100 created (recorded in kpi_m100_owned_definitions) are removed only when nothing uses them (no set
-- item, no result); definitions that existed before 100 are never removed; KPI sets created by
-- applying a template are ordinary sets and stay. Results, targets, weights and calculator approvals are untouched.
DROP TRIGGER IF EXISTS kpi_results_period_frozen ON kpi_results;
DROP FUNCTION IF EXISTS kpi_results_period_frozen();
DROP TRIGGER IF EXISTS kpi_period_events_immutable ON kpi_period_events;
DROP FUNCTION IF EXISTS kpi_period_events_immutable();
DROP TABLE IF EXISTS kpi_template_items;
DROP TABLE IF EXISTS kpi_templates;
DROP TABLE IF EXISTS kpi_period_events;
DROP TABLE IF EXISTS kpi_periods;
DROP FUNCTION IF EXISTS kpi_period_events_append();
-- only the definitions 100 itself created (kpi_m100_owned_definitions), and of those only the unused ones; a definition
-- that existed before 100 — even with the same key — is never touched
DO $$ BEGIN
  IF to_regclass('kpi_m100_owned_definitions') IS NOT NULL THEN
    DELETE FROM kpi_definitions d USING kpi_m100_owned_definitions o WHERE d.id = o.kpi_id
      AND NOT EXISTS (SELECT 1 FROM kpi_set_items i WHERE i.kpi_id = d.id) AND NOT EXISTS (SELECT 1 FROM kpi_results r WHERE r.kpi_id = d.id);
  END IF;
END $$;
DROP TABLE IF EXISTS kpi_m100_owned_definitions;
DELETE FROM schema_migrations WHERE name = '100_kpi_role_templates_periods.sql';
