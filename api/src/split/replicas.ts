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
  // 120: the campaigns (crm) — their spend is paid and reported in finance (cash_expenses.campaign_id, campaign_spend_reports)
  ['lead_campaigns', 'crm'],
]);
export const REPLICATED = new Set(REPLICA_OWNER.keys());
export const PER_DATABASE = new Set(['audit_log', 'schema_migrations', 'archived_rows', 'archive_restores', 'outbox',
  'inbox_processed', 'split_identity', 'action_otps', 'form_counters', 'file_objects', 'file_purge_log']);


/**
 * Columns of a replicated table that never leave the owner database: the read-only copies hold a fixed stand-in
 * instead (SQL expression on the source row `x`). Chosen from the code that reads each column (2026-12-11 review):
 *   - password hashes are verified only by auth.ts, which reads them from the owner (a read of copied tables goes to
 *     their owner, db-router.ts); elsewhere only "has a login" is asked → a marker that matches no password;
 *   - the media signing secret is used by core only (lib/media.ts, office-wifi.ts);
 *   - an employee's bank details and emergency contact are read by the self-service and HR screens (core) only;
 *     the photo moves to R2 and is served by core;
 *   - a campaign's public form token and Meta identifiers are used by the lead intake / Meta sync (crm) only.
 * The relay, the switch-time copy and every comparison (verify, verifyReplicas, digests) use the same projection.
 */
export const REPLICA_REDACT: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  employees: {
    password_hash: `'!replica'`, photo: 'NULL', iban: 'NULL', account_number: 'NULL', account_holder: 'NULL', bank_name: 'NULL',
    emergency_contact_name: 'NULL', emergency_contact_phone: 'NULL',
  },
  marketing_companies: { password_hash: `CASE WHEN x.password_hash IS NULL THEN NULL ELSE '!replica' END` },
  company_settings: { media_secret: `'!replica'` },
  lead_campaigns: { form_token: 'NULL', meta_form_id: 'NULL', meta_campaign_ids: `'{}'::text[]`, meta_ad_ids: `'{}'::text[]`, meta_synced_at: 'NULL' },
};

/**
 * A replicated row as JSON, redacted (alias `x`): `to_jsonb(x) || {col: stand-in}` for the columns the table has.
 * `has` = the table's columns (a column listed above but missing in this schema is left out).
 */
export function replicaJson(table: string, has: readonly string[], alias = 'x'): string {
  const r = REPLICA_REDACT[table];
  const cols = r ? Object.keys(r).filter((c) => has.includes(c)) : [];
  if (!cols.length) return `to_jsonb(${alias})`;
  return `(to_jsonb(${alias}) || jsonb_build_object(${cols.map((c) => `'${c}', ${r![c].replaceAll('x.', `${alias}.`)}`).join(', ')}))`;
}
