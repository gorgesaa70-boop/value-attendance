import { Router } from './http/router.ts';
import type { Ctx, CtxInput } from './ctx.ts';
import { singleDbs } from './db-split.ts';
import { authModule } from './modules/auth.ts';
import { employeesModule } from './modules/employees.ts';
import { orgModule } from './modules/org.ts';
import { attendanceModule } from './modules/attendance.ts';
import { requestsModule } from './modules/requests.ts';
import { kpiModule } from './modules/kpi.ts';
import { evaluationsModule } from './modules/evaluations.ts';
import { reportsModule } from './modules/reports.ts';
import { financeModule } from './modules/finance.ts';
import { dashboardModule } from './modules/dashboard.ts';
import { notificationsModule } from './modules/notifications.ts';
import { trackingModule } from './modules/tracking.ts';
import { exitIncidentsModule } from './modules/exit-incidents.ts';
import { notificationPrefsModule } from './modules/notification-prefs.ts';
import { permissionsModule } from './modules/permissions.ts';
import { legacyModule } from './modules/legacy.ts';
import { outingsModule } from './modules/outings.ts';
import { companyModule } from './modules/company.ts';
import { custodyModule } from './modules/custody.ts';
import { formsModule } from './modules/forms.ts';
import { dataResetModule } from './modules/data-reset.ts';
import { ownerDashboardModule } from './modules/owner-dashboard.ts';
import { employeeCallModule } from './modules/employee-call.ts';
import { marketingModule } from './modules/marketing.ts';
import { exclusiveModule } from './modules/exclusive.ts';
import { projectFormsModule } from './modules/project-forms.ts';
import { appDocTemplatesModule } from './modules/app-doc-templates.ts';
import { leadsModule } from './modules/leads.ts';
import { leadsDailyModule } from './modules/leads-daily.ts';
import { leadsExtraModule } from './modules/leads2.ts';
import { leadsStagesDealsModule } from './modules/leads3.ts';
import { integrationsModule } from './modules/integrations.ts';
import { whatsappModule } from './modules/whatsapp.ts';
import { partnersModule } from './modules/partners.ts';
import { metaAgencyModule } from './modules/meta_agency.ts';
import { devicesModule } from './modules/devices.ts';
import { backupModule } from './modules/backup.ts';
import { payoutsModule } from './modules/payouts.ts';
import { commissionsModule } from './modules/commissions.ts';
import { cashModule } from './modules/cash.ts';
import { salesModule } from './modules/sales.ts';
import { payrollBatchesModule } from './modules/payroll-batches.ts';
import { financeDashboardModule } from './modules/finance-dashboard.ts';
import { yearClosingModule } from './modules/year-closing.ts';
import { companyPayoutsModule } from './modules/company-payouts.ts';
import { campaignSpendModule } from './modules/campaign-spend.ts';
import { campaignReportModule } from './modules/campaign-report.ts';
import { expenseClassesModule } from './modules/expense-classes.ts';
import { brokerageModule } from './modules/brokerage.ts';
import { walletModule } from './modules/wallet.ts';
import { pushEnabled } from './lib/fcm.ts';
import { mailEnabled } from './lib/mail.ts';
import { hasBackupToken } from './lib/backup-token.ts';

export function buildRouter(input: CtxInput): Router {
  const ctx: Ctx = { ...input, dbs: input.dbs ?? singleDbs(input.db) };
  const r = new Router();
  r.get('/healthz', async () => ({ json: { ok: true } }));
  /**
   * Speed check: how long a database round trip takes from here (a far database makes every screen slow). Anyone gets
   * only ok + the round trips (the keep-warm monitor reads the status code). Where the API and the database run
   * (regions, pooling) is infrastructure detail: only with the scheduler's X-Backup-Token (2026-11-24).
   */
  r.get('/healthz/latency', async (req) => {
    const ms: number[] = [];
    try {
      for (let i = 0; i < 4; i++) {
        const t0 = performance.now();
        await ctx.db.query('SELECT 1');
        ms.push(Math.round(performance.now() - t0));
      }
    } catch {
      return { status: 503, json: { ok: false } };
    }
    if (!hasBackupToken(req.headers)) return { json: { ok: true, dbRoundTripMs: ms } };
    let dbRegion = 'unknown';
    try { dbRegion = new URL(process.env.DATABASE_URL ?? '').hostname.split('.').slice(1, -2).join('.') || 'unknown'; } catch { /* keep */ }
    return { json: { ok: true, apiRegion: process.env.VERCEL_REGION ?? 'local', dbRegion,
      pooled: process.env.VA_DB_DIRECT !== '1', dbRoundTripMs: ms } };
  });
  r.get('/readyz', async () => {
    try {
      const x = await ctx.db.query(`SELECT count(*)::int AS n FROM schema_migrations`);
      return { json: { ok: true, migrations: x.rows[0].n, push: pushEnabled(), mail: mailEnabled(), backup: (process.env.BACKUP_TOKEN ?? '').length >= 24 } };
    } catch {
      return { status: 503, json: { ok: false } };
    }
  });
  for (const m of [authModule, devicesModule, employeesModule, orgModule, attendanceModule, requestsModule, kpiModule,
    evaluationsModule, reportsModule, financeModule, dashboardModule, notificationsModule, trackingModule, exitIncidentsModule, notificationPrefsModule, legacyModule, outingsModule, companyModule, custodyModule, backupModule, payoutsModule, commissionsModule, cashModule, salesModule, payrollBatchesModule, expenseClassesModule, brokerageModule, financeDashboardModule, yearClosingModule, companyPayoutsModule, campaignSpendModule, campaignReportModule, formsModule, projectFormsModule, appDocTemplatesModule, dataResetModule, ownerDashboardModule, employeeCallModule, exclusiveModule, integrationsModule, whatsappModule, marketingModule, partnersModule, metaAgencyModule, leadsStagesDealsModule, leadsExtraModule, leadsDailyModule, leadsModule, permissionsModule, walletModule]) m(r, ctx);
  return r;
}
