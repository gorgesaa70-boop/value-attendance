import type { Domain } from '../db-domains.ts';

/**
 * Read-only copies kept in every database, synced from the owner database through the outbox:
 *   identity from core (employees, teams, roles, permissions, settings, work schedules — the payroll reads them), the project catalogue from realestate
 *   (commission_projects, developers) and the two sale records from finance (ex_units, brokerage_deals — read on the
 *   leads, projects and listings screens) and the marketing companies from crm (paid and credited in finance) — read
 *   everywhere, written only by the owner.
 */
export const REPLICA_OWNER: ReadonlyMap<string, Domain> = new Map<string, Domain>([
  ...['employees', 'teams', 'departments', 'roles', 'permissions', 'role_permissions', 'employee_permissions', 'company_settings',
    'work_schedules']
    .map((t) => [t, 'core'] as [string, Domain]),
  ...['commission_projects', 'developers'].map((t) => [t, 'realestate'] as [string, Domain]),
  ...['ex_units', 'brokerage_deals'].map((t) => [t, 'finance'] as [string, Domain]),
  // the marketing companies (crm): who is paid / credited on the finance screens and the unit sales
  ['marketing_companies', 'crm'],
]);
export const REPLICATED = new Set(REPLICA_OWNER.keys());
export const PER_DATABASE = new Set(['audit_log', 'schema_migrations', 'archived_rows', 'archive_restores', 'outbox',
  'inbox_processed', 'split_identity', 'action_otps', 'form_counters']);

