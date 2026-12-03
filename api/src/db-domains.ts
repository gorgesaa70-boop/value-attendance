/**
 * Which of the 4 databases owns each table (plan «خطة تقسيم فاليو نيفو على 4 قواعد بيانات», 2026-11-30):
 *   core       → valunivo-attendance-eu : employees, permissions, sign-in, attendance, requests, KPIs, notifications,
 *                                          settings, audit log, file index (file_objects; the files themselves are on R2)
 *   crm        → valunivo-crm-eu        : leads, campaigns, deals, tasks, marketing companies, partner portal, Meta
 *   finance    → valunivo-finance-eu    : cash, expenses, payroll, advances, commissions, owners, fiscal year — AND the
 *                                          real-estate money tables (sales, installments, payments, shares), so every
 *                                          money operation commits inside one database. 2026-11-30 (phase 1): also the
 *                                          two SALE records — ex_units (an exclusive project's unit sale: client,
 *                                          price, deposit, payment plan, contract, commission) and brokerage_deals (a
 *                                          brokerage deal and its commission) — for the same reason; the inventory
 *                                          (ex_inventory) and the listings stay in realestate — confirmed by the owner 2026-11-30
 *   core also holds the KPI templates / periods (100) and the internal wallet (102: personal debts between coworkers,
 *   never company money — it touches no finance table)
 *   realestate → valunivo-realestate-eu : developers, projects, units, inventory, brokerage listings and deals, images
 * Every table of every migration must be listed here: test/db-domains.test.ts fails on a table without a domain.
 */
export type Domain = 'core' | 'crm' | 'finance' | 'realestate';
export const DOMAINS: readonly Domain[] = ['core', 'crm', 'finance', 'realestate'];

const LIST: Record<Domain, string> = {
  core: `employees departments teams roles role_permissions permissions employee_permissions sessions login_throttle
    password_otps action_otps employee_devices push_tokens web_push_subscriptions notifications notification_preferences
    company_settings audit_log file_objects file_purge_log schema_migration_rollbacks attendance
    attendance_breaks attendance_corrections attendance_events attendance_selfies holidays leave_balances outing_requests
    requests request_actions tracking_pings tracking_state unauthorized_exit_incidents work_locations work_schedules
    employee_documents evaluations kpi_definitions kpi_results kpi_set_items kpi_sets form_counters
    kpi_templates kpi_template_items kpi_periods kpi_period_events kpi_m100_owned_definitions
    wallet_transactions wallet_transaction_events wallet_repayments wallet_shared_expenses
    wallet_shared_expense_participants wallet_attachments`,
  finance: `advance_deductions advance_requests cash_adjustments cash_attachments cash_bank_moves cash_expenses cash_receipts
    cash_transfers commission_entitlements commission_requests company_assets company_owner_shares company_owners
    custody_assets custody_items employee_salaries expense_categories expense_group_categories expense_groups
    fixed_expenses fy_closings fy_issues fy_opening_balances fy_reconciliations fy_review_items payouts
    payroll_batch_lines payroll_batches salary_adjustments
    unit_sales sale_installments ex_installments ex_payments ex_commission_transfers brokerage_shares ex_units brokerage_deals`,
  crm: `leads lead_actions lead_attachments lead_campaign_owners lead_campaigns lead_cancel_reasons lead_channels lead_checkins
    lead_exports lead_logs lead_quality_events lead_referrals lead_requests lead_routes lead_stages lead_targets
    lead_templates lead_whatsapp deals tasks marketing_companies marketing_company_files meta_data_deletion_requests
    meta_insights_daily meta_pages meta_seen_campaigns integrations partner_email_otps partner_notifications
    partner_sessions marketing_company_users`,
  realestate: `brokerage_listing_photos brokerage_listings developers developer_images ex_inventory
    ex_unit_files project_images partner_projects partner_units commission_projects`,
};

/**
 * Tables that exist in EVERY one of the 4 databases (each database has its own): migration bookkeeping, the archive of
 * its own deletes (proposed 107), the outbox / inbox of the cross-database events, and the read-only copy of the
 * employee directory (synced from core; never written by the API outside the sync).
 */
export const IN_EVERY_DATABASE = ['schema_migrations', 'archived_rows', 'archive_restores', 'outbox', 'inbox_processed',
  'split_identity', 'directory_employees'] as const;

/** table name → its domain */
export const TABLE_DOMAIN: ReadonlyMap<string, Domain> = (() => {
  const m = new Map<string, Domain>();
  for (const d of DOMAINS) for (const t of LIST[d].split(/\s+/).filter(Boolean)) {
    if ((IN_EVERY_DATABASE as readonly string[]).includes(t)) throw new Error(`db-domains: ${t} is in every database, not one domain`);
    if (m.has(t)) throw new Error(`db-domains: ${t} is listed twice (${m.get(t)} and ${d})`);
    m.set(t, d);
  }
  return m;
})();

export function domainOf(table: string): Domain | undefined { return TABLE_DOMAIN.get(table); }
