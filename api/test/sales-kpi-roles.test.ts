import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { harness, cast, type Harness } from './helpers.ts';
import { runAutoKpis } from '../src/modules/marketing.ts';

/**
 * 101 (owner, 2026-11-30): sales KPIs by role — «تحقيق التارجت» from the monthly targets of the sales dashboard, the
 * manager measured on his team (team target = the sum of the members' targets), the new «تحويل المؤهلين لفرص» KPI and
 * the manager set's approved weights.
 */
let h: Harness; let c: Awaited<ReturnType<typeof cast>>;
const MIG = readFileSync(new URL('../../db/migrations/101_sales_kpi_by_role.sql', import.meta.url), 'utf8');
const period = '2026-11-01';
const kpi = async (key: string) => (await h.db.query(`SELECT * FROM kpi_definitions WHERE key = $1`, [key])).rows[0];

before(async () => {
  h = await harness('2026-11-20T08:00:00Z');
  c = await cast(h);
});
after(async () => { await h?.close(); });

test('101 is a no-op without the sales sets', async () => {
  await h.db.query(MIG);
  assert.equal(await kpi('qualified_to_opportunity'), undefined);
  assert.equal((await kpi('sales_target')).calc_source, null);
});

test('101: definitions, approved calculators, a new manager version with the approved weights (idempotent)', async () => {
  const id = async (k: string) => (await kpi(k)).id;
  const oldMgr = await h.db.tx(async (q) => {
    const e = (await q.query(`INSERT INTO kpi_sets (name, scope_type, position_key, created_by) VALUES ('مؤشرات سيلز', 'position', 'sales_employee', $1) RETURNING id`, [c.ids.owner])).rows[0].id;
    await q.query(`INSERT INTO kpi_set_items (set_id, kpi_id, weight, target) VALUES ($1, $2, 80, 100), ($1, $3, 20, 200)`, [e, await id('sales_target'), await id('calls')]);
    const m = (await q.query(`INSERT INTO kpi_sets (name, scope_type, position_key, created_by) VALUES ('مؤشرات مدير مبيعات', 'position', 'sales_manager', $1) RETURNING id`, [c.ids.owner])).rows[0].id;
    await q.query(`INSERT INTO kpi_set_items (set_id, kpi_id, weight, target) VALUES ($1, $2, 50, 150), ($1, $3, 50, 100)`, [m, await id('calls'), await id('sales_target')]);
    return m;
  });
  await h.db.query(MIG);
  await h.db.query(MIG); // idempotent

  const st = await kpi('sales_target');
  assert.equal(st.measurement_type, 'percent');
  assert.equal(st.calc_source, 'sales_target_achievement');
  assert.ok(st.calc_approved_at);
  for (const [k, src] of [['team_sales_target', 'team_sales_target_achievement'], ['team_deals_target', 'team_deals_target'], ['qualified_to_opportunity', 'qualified_to_opportunity']]) {
    const d = await kpi(k);
    assert.ok(d?.active, k);
    assert.equal(d.calc_source, src);
  }
  const sets = (await h.db.query(`SELECT id, version, active FROM kpi_sets WHERE position_key = 'sales_manager' ORDER BY version`)).rows;
  assert.deepEqual(sets.map((s) => [s.version, s.active]), [[1, false], [2, true]]);
  assert.equal(sets[0].id, oldMgr);
  const items = Object.fromEntries((await h.db.query(`SELECT d.key, i.weight::float w, i.target::float t FROM kpi_set_items i JOIN kpi_definitions d ON d.id = i.kpi_id WHERE i.set_id = $1`, [sets[1].id])).rows
    .map((r) => [r.key, [r.w, r.t]]));
  assert.deepEqual(items, {
    attendance_commit: [5, 100], punctuality: [5, 95], team_deals_target: [20, 100], offers: [5, 100], qualified_leads: [5, 100],
    qualified_to_opportunity: [5, 100], team_sales_target: [25, 100], manager_rating: [5, 9], follow_up_quality: [10, 9],
    meetings: [5, 100], follow_ups: [3, 100], calls: [2, 150], viewings: [5, 100],
  });
  assert.equal(Object.values(items).reduce((s, [w]) => s + w, 0), 100);
  // the employee set is not touched
  assert.equal((await h.db.query(`SELECT count(*)::int n FROM kpi_sets WHERE position_key = 'sales_employee'`)).rows[0].n, 1);
});

test('the monthly targets of the sales dashboard drive «تحقيق التارجت» — per salesman, and summed for the manager\'s team', async () => {
  await h.db.query(`INSERT INTO lead_targets (employee_id, month, calls, meetings, deals) VALUES ($1, $3, 10, 4, 0), ($2, $3, 10, 0, 2)`, [c.ids.e1, c.ids.e2, period]);
  const lead = async (who: string) => (await h.db.query(`INSERT INTO leads (full_name, phone, phone_norm, assigned_to) VALUES ('عميل', '01011112222', '01011112222', $1) RETURNING id`, [who])).rows[0].id;
  const l1 = await lead(c.ids.e1), l2 = await lead(c.ids.e1), l3 = await lead(c.ids.e2);
  const act = (l: string, by: string, stage: string, at: string, auto = false) =>
    h.db.query(`INSERT INTO lead_actions (lead_id, stage, by_id, comment, created_at, auto) VALUES ($1, $2, $3, 'x', $4, $5)`, [l, stage, by, at, auto]);
  for (let i = 0; i < 6; i++) await act(l2, c.ids.e1, 'following', '2026-11-10T10:00:00Z');
  await act(l1, c.ids.e1, 'meeting', '2026-11-11T10:00:00Z');
  await act(l1, c.ids.e1, 'meeting', '2026-11-12T10:00:00Z');
  await act(l1, c.ids.e1, 'following', '2026-10-30T10:00:00Z');        // October: not this month
  await act(l1, c.ids.e1, 'reservation', '2026-11-13T10:00:00Z', true); // automatic: not an action by the salesman
  for (let i = 0; i < 12; i++) await act(l3, c.ids.e2, 'following', '2026-11-14T10:00:00Z');
  // qualified this month: l1 (reached a meeting) and l2 (did not)
  await h.db.query(`INSERT INTO lead_quality_events (lead_id, from_q, to_q, reason, at) VALUES ($1, 'unreviewed', 'qualified', '', '2026-11-05T10:00:00Z'),
    ($2, 'unreviewed', 'qualified', '', '2026-11-06T10:00:00Z')`, [l1, l2]);

  for (const who of ['e1', 'e2', 'sm1', 'sm2'] as const) {
    const r = await h.call(c.t.owner, 'GET', `/kpi/employees/${c.ids[who]}?month=2026-11`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
  }
  await runAutoKpis(h.db, period, h.now.value);
  const val = async (who: string, key: string) => (await h.db.query(`SELECT r.actual::float a, r.source FROM kpi_results r JOIN kpi_definitions d ON d.id = r.kpi_id
      WHERE r.employee_id = $1 AND r.period = $2 AND d.key = $3`, [who, period, key])).rows[0];
  // e1: calls 8/10, meetings 2/4 → (80 + 50) / 2
  assert.deepEqual(await val(c.ids.e1, 'sales_target'), { a: 65, source: 'auto' });
  // e2: calls 12/10 capped at 100, contracts 0/2 → (100 + 0) / 2
  assert.equal((await val(c.ids.e2, 'sales_target')).a, 50);
  // team A (sm1): calls 20/20, meetings 2/4, contracts 0/2
  assert.equal((await val(c.ids.sm1, 'team_sales_target')).a, 50);
  assert.equal((await val(c.ids.sm1, 'team_deals_target')).a, 0);
  assert.equal((await val(c.ids.sm1, 'qualified_to_opportunity')).a, 50);
  // team B set no target: no value, never a zero
  assert.equal((await val(c.ids.sm2, 'team_sales_target')).a, null);
  assert.equal((await val(c.ids.sm2, 'qualified_to_opportunity')).a, null);
  // the score is proportional and capped (summarize): 65 % of a 80-weight KPI = 52 points
  const e1 = await h.call(c.t.owner, 'GET', `/kpi/employees/${c.ids.e1}?month=2026-11`);
  const it = e1.body.current.items.find((i: any) => i.key === 'sales_target');
  assert.deepEqual([it.measurementType, it.achievementPercent, it.weightedScore], ['percent', 65, 52]);
});
