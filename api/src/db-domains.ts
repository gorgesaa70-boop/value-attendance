/**
 * Which of the 4 databases owns each table (plan «خطة تقسيم فاليو نيفو على 4 قواعد بيانات», 2026-11-30):
 *   core       → valunivo-attendance-eu : employees, permissions, sign-in, attendance, requests, KPIs, notifications,
 *                                          settings, audit log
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
 * 2026-12-11 (migrations 107–121 of main):
 *   core       ← app_doc_templates / _template_versions / _issues (109): the app's own print registry for every domain
 *                (vouchers, payslips, custody forms, quotes); written in its own transaction, never inside a money one
 *   finance    ← project_form_templates / _template_versions / _documents (107): a booking / contract form is generated
 *                for a SALE (ex_units, finance) under that sale's row lock, from its payments and refunds (finance)
 *   finance    ← campaign_spend_reports (120): what the marketing company reports spending of the ad budget the office
 *                handed it (cash_expenses, finance) — «with the company» = handed − reported is a money balance, computed
 *                in one database; lead_campaigns is read there from its read-only copy (crm owns it)
 *   crm        ← lead_imports (108)
 *   realestate ← partner_agent_links (112), partner_changes (116): the Value Aqar sync of units, listings and projects
 * Every table of every migration must be listed here: test/db-domains.test.ts fails on a table without a domain.
 */
export type Domain = 'core' | 'crm' | 'finance' | 'realestate';
export const DOMAINS: readonly Domain[] = ['core', 'crm', 'finance', 'realestate'];

const LIST: Record<Domain, string> = {
  core: `employees departments teams roles role_permissions permissions employee_permissions sessions login_throttle
    password_otps action_otps employee_devices push_tokens web_push_subscriptions notifications notification_preferences
    company_settings audit_log schema_migration_rollbacks attendance
    attendance_breaks attendance_corrections attendance_events attendance_selfies holidays leave_balances outing_requests
    requests request_actions tracking_pings tracking_state unauthorized_exit_incidents work_locations work_schedules
    employee_documents evaluations kpi_definitions kpi_results kpi_set_items kpi_sets form_counters
    kpi_templates kpi_template_items kpi_periods kpi_period_events kpi_m100_owned_definitions
    wallet_transactions wallet_transaction_events wallet_repayments wallet_shared_expenses
    wallet_shared_expense_participants wallet_attachments
    app_doc_templates app_doc_template_versions app_doc_issues app_doc_images job_runs`,
  finance: `advance_deductions advance_requests cash_adjustments cash_attachments cash_bank_moves cash_expenses cash_receipts
    cash_transfers commission_entitlements commission_requests company_assets company_owner_shares company_owners
    custody_assets custody_items employee_salaries expense_categories expense_group_categories expense_groups
    fixed_expenses fy_closings fy_issues fy_opening_balances fy_reconciliations fy_review_items payouts
    payroll_batch_lines payroll_batches salary_adjustments
    unit_sales sale_installments ex_installments ex_payments ex_commission_transfers brokerage_shares ex_units brokerage_deals
    project_form_templates project_form_template_versions project_form_documents project_form_images campaign_spend_reports`,
  crm: `leads lead_actions lead_attachments lead_campaign_owners lead_campaigns lead_cancel_reasons lead_channels lead_checkins
    lead_exports lead_logs lead_quality_events lead_referrals lead_requests lead_routes lead_stages lead_targets
    lead_templates lead_whatsapp deals tasks marketing_companies marketing_company_files meta_data_deletion_requests
    meta_insights_daily meta_pages meta_seen_campaigns integrations partner_email_otps partner_notifications
    partner_sessions marketing_company_users lead_imports
    meta_connections meta_oauth_states meta_businesses meta_assets meta_project_assets meta_ad_campaigns meta_ad_sets
    meta_ad_creatives meta_ads meta_agency_insights_daily meta_sync_jobs meta_ownership_conflicts meta_brand_pages
    meta_company_portfolios meta_campaign_runs
    whatsapp_numbers whatsapp_events whatsapp_conversations whatsapp_media lead_touches`,
  realestate: `brokerage_listing_photos brokerage_listings developers developer_images ex_inventory
    ex_unit_files project_images partner_projects partner_units commission_projects partner_agent_links partner_changes`,
};

/**
 * Tables that exist in EVERY one of the 4 databases (each database has its own): the R2 file registry (091: each file
 * record lives only in the database of its category — split/file-domains.ts), migration bookkeeping, the archive of
 * its own deletes (proposed 122), the outbox / inbox of the cross-database events, and the read-only copy of the
 * employee directory (synced from core; never written by the API outside the sync).
 */
export const IN_EVERY_DATABASE = ['schema_migrations', 'archived_rows', 'archive_restores', 'outbox', 'inbox_processed',
  'split_identity', 'directory_employees', 'file_objects', 'file_purge_log'] as const;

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
