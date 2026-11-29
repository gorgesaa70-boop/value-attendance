-- 100 rollback — for a failed install on a TEST copy only (never run by tests or by the deploy).
-- Removes only what 100 added. Losing it means: month closing history, the draft templates and the reopen permission.
-- KPI definitions 100 inserted are removed only when nothing uses them (no set item, no result); KPI sets created by
-- applying a template are ordinary sets and stay. Results, targets, weights and calculator approvals are untouched.
DROP TRIGGER IF EXISTS kpi_results_period_frozen ON kpi_results;
DROP FUNCTION IF EXISTS kpi_results_period_frozen();
DROP TRIGGER IF EXISTS kpi_period_events_immutable ON kpi_period_events;
DROP FUNCTION IF EXISTS kpi_period_events_immutable();
DROP TABLE IF EXISTS kpi_template_items;
DROP TABLE IF EXISTS kpi_templates;
DROP TABLE IF EXISTS kpi_period_events;
DROP TABLE IF EXISTS kpi_periods;
DELETE FROM kpi_definitions d WHERE d.key IN ('valid_closed_deals', 'valid_sales_value', 'team_closed_deals', 'team_sales_value',
    'tasks_on_time', 'hr_records_accuracy', 'attendance_processing', 'requests_followup', 'payroll_accuracy', 'reporting_accuracy',
    'procedure_compliance', 'management_followup')
  AND NOT EXISTS (SELECT 1 FROM kpi_set_items i WHERE i.kpi_id = d.id) AND NOT EXISTS (SELECT 1 FROM kpi_results r WHERE r.kpi_id = d.id);
DELETE FROM employee_permissions WHERE perm_key IN ('kpi.period_reopen');
DELETE FROM role_permissions WHERE perm_key IN ('kpi.period_reopen');
DELETE FROM permissions WHERE key IN ('kpi.period_reopen');
DELETE FROM schema_migrations WHERE name = '100_kpi_role_templates_periods.sql';
