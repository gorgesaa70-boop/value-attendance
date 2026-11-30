// KPI role templates + monthly closing (proposed 100) on the ONE approved-calculator engine of 092 (marketing.ts):
// new calculators are candidates only (nothing written until the owner maps AND approves); valid closed deals exclude
// cancelled units and count approved brokerage deals; manual values are never overwritten; a closed month is frozen
// (no recalculation, no edit, no new snapshot) and reopening needs its own permission and a written reason.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { harness, cast, insertEmployee, regrantAppRole, type Harness } from './helpers.ts';
import { KPI_CALCULATORS } from '../src/modules/marketing.ts';

const sql = (n: string) => readFileSync(new URL(`../../db/proposed/${n}`, import.meta.url), 'utf8');
let h: Harness; let c: Awaited<ReturnType<typeof cast>>;
const reason = (r: any) => r.body?.error?.details?.reason;
const defId = async (key: string) => (await h.db.query(`SELECT id FROM kpi_definitions WHERE key = $1`, [key])).rows[0].id as string;
let proj = '';
const unit = async (sales: string, no: string, price: number, status: string, contractedAt: string | null, previous: string | null = null) => {
  await h.db.query(`INSERT INTO ex_units (project_id, unit_no, client_name, unit_price, deposit_amount, sales_id, total_pct, contract_pct, sales_pct,
                      manager_pct, status, payment_type, down_payment, contracted_by, contracted_at, previous_status)
                    VALUES ($1, $2, 'عميل', $3, 10000, $4, 2, 2, 1, 0, $5, 'cash', $3, $6, $7, $8)`,
    [proj, no, price, sales, status, c.ids.owner, contractedAt, previous]);
};
const deal = async (closer: string, kind: 'resale' | 'rental', price: number, status: string, decidedAt: string | null) => {
  await h.db.query(`INSERT INTO brokerage_deals (kind, property, owner_name, client_name, price_egp, rate_pct, arrangement, owner_commission_egp,
                      contributor_id, closer_id, proposed_by, status, decided_at)
                    VALUES ($1, 'عقار اختبار', 'مالك', 'عميل', $2, $3, $4, 1000, $5, $5, $5, $6, $7)`,
    [kind, price, kind === 'resale' ? 2 : null, kind === 'resale' ? 'percent' : 'owner_month', closer, status, decidedAt]);
};
const calc = async (key: string, emp: string, period: string) => {
  const n = (await h.db.query(KPI_CALCULATORS[key].sql, [emp, period])).rows[0].n;
  return n === null ? null : Number(n);
};

before(async () => {
  h = await harness('2026-03-10T08:00:00Z'); c = await cast(h);
  // brokerage deals (087) are in production; the shared test template leaves them out (suites apply them)
  await h.db.query(sql('087_brokerage_deals.sql'));
  await regrantAppRole(h);
  proj = (await h.db.query(`INSERT INTO commission_projects (name, kind, total_pct, sales_pct, manager_pct, company_pct, created_by)
                             VALUES ('مشروع', 'marketing', 2, 1, 0, 1, $1) RETURNING id`, [c.ids.owner])).rows[0].id;
  for (const k of ['closed_deals', 'calls']) assert.equal((await h.call(c.t.owner, 'PATCH', `/kpi/definitions/${await defId(k)}`, { active: true })).status, 200);
  // a sales-employee position set (as an owner would make it): closed deals 60 % (target 4), calls 40 % (target 100)
  const s = await h.call(c.t.owner, 'POST', '/kpi/sets', { scopeType: 'position', positionKey: 'sales_employee', name: 'مبيعات',
    items: [{ kpiId: await defId('closed_deals'), weight: 60, target: 4 }, { kpiId: await defId('calls'), weight: 40, target: 100 }] });
  assert.equal(s.status, 201, JSON.stringify(s.body));
});
after(async () => { await h.close(); });

test('before 100: KPI pages unchanged; closing and templates say the migration is pending', async () => {
  assert.equal((await h.call(c.t.owner, 'GET', `/kpi/employees/${c.ids.e1}?month=2026-02`)).status, 200);
  assert.equal((await h.call(c.t.owner, 'GET', '/kpi/periods')).body.installed, false);
  assert.equal(reason(await h.call(c.t.owner, 'POST', '/kpi/periods/2026-02/close')), 'migration_pending');
  assert.equal((await h.call(c.t.owner, 'GET', '/kpi/templates')).body.installed, false);
  await h.db.query(sql('100_kpi_role_templates_periods.sql'));
  await h.db.query(sql('100_kpi_role_templates_periods.sql')); // a second run changes nothing
  await regrantAppRole(h);
  assert.equal((await h.db.query(`SELECT count(*)::int n FROM kpi_templates`)).rows[0].n, 6);
});

test('valid closed deals: cancelled units out, a pending cancellation still in, approved / collected brokerage in, rent adds no value', async () => {
  await unit(c.ids.e1, 'A1', 1_000_000, 'contracted', '2026-02-05T10:00:00Z');
  await unit(c.ids.e1, 'A2', 2_000_000, 'cancelled', '2026-02-06T10:00:00Z', 'contracted');
  await unit(c.ids.e1, 'A3', 500_000, 'cancel_pending', '2026-02-07T10:00:00Z', 'contracted');
  await unit(c.ids.e1, 'A4', 700_000, 'reserved', null);
  await unit(c.ids.e1, 'A5', 900_000, 'contracted', '2026-01-31T21:30:00Z'); // 23:30 Cairo on Jan 31: January
  await deal(c.ids.e1, 'resale', 3_000_000, 'approved', '2026-02-10T10:00:00Z');
  await deal(c.ids.e1, 'rental', 20_000, 'collected', '2026-02-11T10:00:00Z');
  await deal(c.ids.e1, 'resale', 4_000_000, 'proposed', null);
  await deal(c.ids.e1, 'rental', 15_000, 'cancelled', '2026-02-12T10:00:00Z');
  await unit(c.ids.e2, 'B1', 800_000, 'contracted', '2026-02-08T10:00:00Z');
  await unit(c.ids.sm1, 'M1', 600_000, 'contracted', '2026-02-09T10:00:00Z');
  assert.equal(await calc('valid_closed_deals', c.ids.e1, '2026-02-01'), 4, 'A1 + A3 + resale + rental');
  assert.equal(await calc('valid_sales_value', c.ids.e1, '2026-02-01'), 1_000_000 + 500_000 + 3_000_000, 'rent is not a sale value');
  assert.equal(await calc('valid_closed_deals', c.ids.e1, '2026-01-01'), 1);
  assert.equal(await calc('team_valid_closed_deals', c.ids.sm1, '2026-02-01'), 5, 'e1 (4) + e2 (1); the manager\'s own unit excluded');
  assert.equal(await calc('team_valid_sales_value', c.ids.sm1, '2026-02-01'), 4_500_000 + 800_000);
  assert.equal(await calc('tasks_on_time', c.ids.e1, '2026-02-01'), null, 'no task due: no value (never zero)');
  // the established lead-stage counter keeps its own meaning (unchanged)
  assert.ok(/done_deal/.test(KPI_CALCULATORS.deals_won.sql));
});

test('the one engine: nothing is written until the owner maps AND approves; manual values are never overwritten', async () => {
  const closed = await defId('closed_deals');
  assert.equal((await h.call(c.t.owner, 'GET', `/kpi/employees/${c.ids.e1}?month=2026-02`)).status, 200); // snapshot Feb
  await h.call(c.t.owner, 'GET', `/kpi/employees/${c.ids.e2}?month=2026-02`);
  const run = async () => (await h.call(c.t.owner, 'POST', '/kpi/auto/run', { period: '2026-02-01' })).body;
  assert.equal((await run()).updated, 0, 'no calculator mapped');
  assert.equal((await h.call(c.t.owner, 'PATCH', `/kpi/definitions/${closed}/calc`, { calcSource: 'valid_closed_deals' })).status, 200);
  assert.equal((await run()).updated, 0, 'mapped but not approved');
  assert.equal((await h.call(c.t.hr, 'POST', `/kpi/definitions/${closed}/calc/approve`)).status, 403, 'approval is the owner\'s');
  // a value HR typed for e2 before the approval stays his
  const e2row = (await h.db.query(`SELECT id FROM kpi_results WHERE employee_id = $1 AND kpi_id = $2 AND period = '2026-02-01'`, [c.ids.e2, closed])).rows[0].id;
  assert.equal((await h.call(c.t.hr, 'PUT', `/kpi/results/${e2row}`, { actual: 3, state: 'in_progress' })).status, 200);
  assert.equal((await h.call(c.t.owner, 'POST', `/kpi/definitions/${closed}/calc/approve`)).status, 200);
  assert.ok((await run()).updated >= 1);
  const rows = (await h.db.query(`SELECT employee_id, actual, source, calculated_at, evidence FROM kpi_results WHERE kpi_id = $1 AND period = '2026-02-01'`, [closed])).rows;
  const e1 = rows.find((x) => x.employee_id === c.ids.e1)!, e2 = rows.find((x) => x.employee_id === c.ids.e2)!;
  assert.deepEqual([Number(e1.actual), e1.source, e1.evidence.calculator], [4, 'auto', 'valid_closed_deals']);
  assert.ok(e1.calculated_at);
  assert.deepEqual([Number(e2.actual), e2.source], [3, 'manual'], 'the manual entry is untouched');
  // weights / targets of the set are untouched by any of this
  const items = (await h.db.query(`SELECT weight, target FROM kpi_set_items i JOIN kpi_sets s ON s.id = i.set_id WHERE s.active AND i.kpi_id = $1`, [closed])).rows[0];
  assert.deepEqual([Number(items.weight), Number(items.target)], [60, 4]);
});

test('freshness: the employee page and the overview say when the month was last calculated and whether it is closed', async () => {
  const e = (await h.call(c.t.owner, 'GET', `/kpi/employees/${c.ids.e1}?month=2026-02`)).body;
  assert.equal(e.periodState.status, 'open');
  assert.ok(e.freshness.lastCalculatedAt); assert.ok(e.freshness.auto >= 1);
  const o = (await h.call(c.t.owner, 'GET', '/kpi/overview?month=2026-02')).body;
  assert.equal(o.periodState.status, 'open'); assert.ok(o.freshness.lastCalculatedAt);
});

test('closing: kpi.config only; not the running month; a last calculation, then frozen (no recalculation, no edit, no new snapshot)', async () => {
  assert.equal((await h.call(c.t.e1, 'POST', '/kpi/periods/2026-02/close')).status, 403);
  assert.equal(reason(await h.call(c.t.owner, 'POST', '/kpi/periods/2026-03/close')), 'period_not_over');
  // new data after the last run: the close takes it one last time
  await unit(c.ids.e1, 'A6', 400_000, 'contracted', '2026-02-20T10:00:00Z');
  const cl = await h.call(c.t.owner, 'POST', '/kpi/periods/2026-02/close');
  assert.equal(cl.status, 200, JSON.stringify(cl.body));
  const closed = await defId('closed_deals');
  const v = async () => Number((await h.db.query(`SELECT actual FROM kpi_results WHERE employee_id = $1 AND kpi_id = $2 AND period = '2026-02-01'`, [c.ids.e1, closed])).rows[0].actual);
  assert.equal(await v(), 5);
  assert.equal(reason(await h.call(c.t.owner, 'POST', '/kpi/periods/2026-02/close')), 'period_closed');
  // frozen
  await unit(c.ids.e1, 'A7', 400_000, 'contracted', '2026-02-21T10:00:00Z');
  assert.equal((await h.call(c.t.owner, 'POST', '/kpi/auto/run', { period: '2026-02-01' })).body.closed, true);
  assert.equal(await v(), 5, 'not recalculated');
  const row = (await h.db.query(`SELECT id FROM kpi_results WHERE employee_id = $1 AND kpi_id = $2 AND period = '2026-02-01'`, [c.ids.e1, closed])).rows[0].id;
  assert.equal(reason(await h.call(c.t.hr, 'PUT', `/kpi/results/${row}`, { actual: 9, state: 'completed' })), 'period_closed');
  await assert.rejects(h.db.query(`UPDATE kpi_results SET actual = 9 WHERE id = $1`, [row]), /closed/, 'the database refuses too');
  const late = await insertEmployee(h.db, { code: 'E9', role: 'sales_employee', jobTitle: 'مستشار عقاري' });
  assert.equal((await h.call(c.t.owner, 'GET', `/kpi/employees/${late}?month=2026-02`)).status, 200);
  await h.call(c.t.owner, 'GET', '/kpi/overview?month=2026-02');
  assert.equal((await h.db.query(`SELECT count(*)::int n FROM kpi_results WHERE employee_id = $1 AND period = '2026-02-01'`, [late])).rows[0].n, 0, 'no new snapshot');
  assert.equal((await h.call(c.t.owner, 'GET', `/kpi/employees/${c.ids.e1}?month=2026-02`)).body.periodState.status, 'closed');
});

test('reopening: its own permission and a written reason; the history and the audit keep both steps', async () => {
  h.now.value = new Date('2026-03-12T09:00:00Z');
  assert.equal((await h.call(c.t.hr, 'POST', '/kpi/periods/2026-02/reopen', { reason: 'تصحيح صفقة' })).status, 403);
  assert.equal((await h.call(c.t.owner, 'POST', '/kpi/periods/2026-02/reopen', { reason: 'لا' })).status, 400, 'a reason of at least 5 characters');
  assert.equal((await h.call(c.t.owner, 'POST', '/kpi/periods/2026-02/reopen', {})).status, 400);
  const r = await h.call(c.t.owner, 'POST', '/kpi/periods/2026-02/reopen', { reason: 'تصحيح صفقة اتسجلت غلط' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const p = (await h.call(c.t.owner, 'GET', '/kpi/periods')).body.periods.find((x: any) => x.period === '2026-02-01');
  assert.deepEqual(p.history.map((x: any) => x.action), ['close', 'reopen']);
  assert.equal(p.history[1].reason, 'تصحيح صفقة اتسجلت غلط');
  await assert.rejects(h.db.query(`DELETE FROM kpi_period_events`), /cannot be changed/);
  const aud = (await h.db.query(`SELECT action FROM audit_log WHERE action LIKE 'kpi.period_%' ORDER BY at`)).rows.map((x) => x.action);
  assert.deepEqual(aud, ['kpi.period_close', 'kpi.period_reopen']);
  // open again: the calculation resumes
  assert.equal((await h.call(c.t.owner, 'POST', '/kpi/auto/run', { period: '2026-02-01' })).body.closed, undefined);
});

test('role templates: drafts for the six positions with no weights or targets; applying needs kpi.config and the person\'s own weights, and never changes a KPI\'s activation', async () => {
  const t = (await h.call(c.t.owner, 'GET', '/kpi/templates')).body.templates;
  assert.deepEqual(t.map((x: any) => x.role_key).sort(), ['accountant', 'admin_officer', 'hr_manager', 'manager', 'sales_employee', 'sales_manager']);
  assert.equal((await h.call(c.t.e1, 'GET', '/kpi/templates')).status, 403);
  const hr = t.find((x: any) => x.role_key === 'hr_manager');
  assert.ok(hr.items.every((i: any) => !i.calcApproved), 'no calculator approved by the templates');
  const tasks = hr.items.find((i: any) => i.key === 'tasks_on_time');
  assert.equal(tasks.suggestedCalc, 'tasks_on_time'); assert.equal(tasks.calcSource, null, 'a suggestion only — nothing mapped');
  const pick = hr.items.slice(0, 3).map((i: any) => i.kpiId);
  // only the template's KPIs; weights must total 100
  const foreign = await defId('valid_sales_value');
  assert.equal((await h.call(c.t.owner, 'POST', `/kpi/templates/${hr.id}/apply`, { items: [{ kpiId: foreign, weight: 100, target: 1 }] })).status, 400);
  assert.equal((await h.call(c.t.owner, 'POST', `/kpi/templates/${hr.id}/apply`, { items: pick.map((k: string) => ({ kpiId: k, weight: 30, target: 100 })) })).status, 400);
  assert.equal((await h.call(c.t.e1, 'POST', `/kpi/templates/${hr.id}/apply`, { items: [] })).status, 403);
  // «preserve_inactive»: the template's KPIs are inactive (100 inserts them so) — applying refuses and activates nothing
  const state = async () => (await h.db.query(`SELECT key, active FROM kpi_definitions ORDER BY key`)).rows;
  const before = await state();
  const refused = await h.call(c.t.owner, 'POST', `/kpi/templates/${hr.id}/apply`,
    { items: [{ kpiId: pick[0], weight: 40, target: 100 }, { kpiId: pick[1], weight: 30, target: 95 }, { kpiId: pick[2], weight: 30, target: 90 }] });
  assert.deepEqual([refused.status, refused.body.error?.details?.reason], [422, 'kpi_inactive'], JSON.stringify(refused.body));
  assert.deepEqual(await state(), before, 'no KPI activation changed');
  // the owner activates them through the normal definition screen; applying then changes no activation either
  for (const k of pick) assert.equal((await h.call(c.t.owner, 'PATCH', `/kpi/definitions/${k}`, { active: true })).status, 200);
  const mid = await state();
  const ok = await h.call(c.t.owner, 'POST', `/kpi/templates/${hr.id}/apply`,
    { items: [{ kpiId: pick[0], weight: 40, target: 100 }, { kpiId: pick[1], weight: 30, target: 95 }, { kpiId: pick[2], weight: 30, target: 90 }] });
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  const set = (await h.db.query(`SELECT scope_type, position_key, active FROM kpi_sets WHERE id = $1`, [ok.body.set.id])).rows[0];
  assert.deepEqual(set, { scope_type: 'position', position_key: 'hr_manager', active: true });
  assert.deepEqual(await state(), mid, 'applying the template changed no KPI activation (active stay active, inactive stay inactive)');
  assert.ok(mid.some((d: any) => !d.active), 'other template KPIs are still inactive');
  const hrPage = (await h.call(c.t.owner, 'GET', `/kpi/employees/${c.ids.hr}?month=2026-03`)).body;
  assert.deepEqual(hrPage.current.items.map((i: any) => i.kpiId).sort(), [...pick].sort(), 'HR sees HR metrics, not sales ones');
  const sales = (await h.call(c.t.owner, 'GET', `/kpi/employees/${c.ids.e1}?month=2026-03`)).body;
  assert.ok(!sales.current.items.some((i: any) => pick.includes(i.kpiId)), 'a salesman does not get HR metrics');
});
