// Phase 2 final — KPI month closing integrity (proposed 100):
//  • close / reopen are atomic under the month's row lock: racing requests give exactly one success and one event /
//    audit entry each, never a duplicate or contradictory one (and the database refuses such an event by itself);
//  • the history survives a legitimate employee deletion (ON DELETE SET NULL is allowed; the name is kept);
//  • a closed month accepts no INSERT / UPDATE / DELETE of KPI results through any API path or directly in the
//    database — as the table owner and as the restricted runtime role (TEST_APP_ROLE=1).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { harness, cast, insertEmployee, regrantAppRole, PW, type Harness } from './helpers.ts';

const sql = (n: string) => readFileSync(new URL(`../../db/proposed/${n}`, import.meta.url), 'utf8');
let h: Harness; let c: Awaited<ReturnType<typeof cast>>;
let ao = '', aoTok = '';
const reason = (r: any) => r.body?.error?.details?.reason;
const defId = async (key: string) => (await h.db.query(`SELECT id FROM kpi_definitions WHERE key = $1`, [key])).rows[0].id as string;
const events = async (period: string) => (await h.db.query(`SELECT action FROM kpi_period_events WHERE period = $1::date`, [period])).rows.map((x) => x.action);
const audits = async (period: string) => (await h.db.query(
  `SELECT action FROM audit_log WHERE action LIKE 'kpi.period_%' AND after->>'period' = $1`, [period])).rows.map((x) => x.action);
const status = async (period: string) => (await h.db.query(`SELECT status FROM kpi_periods WHERE period = $1::date`, [period])).rows[0]?.status;
/** run a write as the restricted runtime role when the suite runs with it, else as the owner — the trigger decides both */
const asRuntime = (text: string, params: unknown[]) => h.db.tx(async (q) => {
  if (process.env.TEST_APP_ROLE === '1') await q.query(`SET LOCAL ROLE va_app_test`);
  return q.query(text, params);
});

before(async () => {
  h = await harness('2026-06-10T08:00:00Z'); c = await cast(h);
  await h.db.query(sql('087_brokerage_deals.sql'));
  await h.db.query(sql('100_kpi_role_templates_periods.sql'));
  await regrantAppRole(h);
  ao = await insertEmployee(h.db, { code: 'AO1', name: 'المسؤول الإداري', role: 'admin_officer', joining: '2025-01-01' });
  aoTok = await h.login('AO1', PW);
  const closed = await defId('closed_deals');
  assert.equal((await h.call(c.t.owner, 'PATCH', `/kpi/definitions/${closed}`, { active: true })).status, 200);
  const s = await h.call(c.t.owner, 'POST', '/kpi/sets', { scopeType: 'position', positionKey: 'sales_employee', name: 'مبيعات',
    items: [{ kpiId: closed, weight: 100, target: 4 }] });
  assert.equal(s.status, 201, JSON.stringify(s.body));
  // snapshot April for e1 (rows exist before the month is closed)
  assert.equal((await h.call(c.t.owner, 'GET', `/kpi/employees/${c.ids.e1}?month=2026-04`)).status, 200);
});
after(async () => { await h.close(); });

test('concurrent closes of the same month: exactly one succeeds; one close event, one audit entry', async () => {
  const rs = await Promise.all([c.t.owner, aoTok, c.t.owner, aoTok, c.t.owner, aoTok].map((t) => h.call(t, 'POST', '/kpi/periods/2026-04/close')));
  const codes = rs.map((r) => r.status).sort();
  assert.deepEqual(codes, [200, 409, 409, 409, 409, 409], JSON.stringify(rs.map((r) => [r.status, reason(r)])));
  assert.ok(rs.filter((r) => r.status === 409).every((r) => reason(r) === 'period_closed'));
  assert.deepEqual(await events('2026-04-01'), ['close']);
  assert.deepEqual(await audits('2026-04-01'), ['kpi.period_close']);
  assert.equal(await status('2026-04-01'), 'closed');
});

test('concurrent reopens: exactly one succeeds; the history alternates and matches the state', async () => {
  h.now.value = new Date('2026-06-10T09:00:00Z');
  const rs = await Promise.all([0, 1, 2, 3, 4].map((i) => h.call(i % 2 ? aoTok : c.t.owner, 'POST', '/kpi/periods/2026-04/reopen', { reason: 'تصحيح بيانات الشهر' })));
  assert.deepEqual(rs.map((r) => r.status).sort(), [200, 409, 409, 409, 409]);
  assert.ok(rs.filter((r) => r.status === 409).every((r) => reason(r) === 'period_open'));
  assert.deepEqual(await events('2026-04-01'), ['close', 'reopen']);
  assert.deepEqual((await audits('2026-04-01')).sort(), ['kpi.period_close', 'kpi.period_reopen']);
  assert.equal(await status('2026-04-01'), 'open');
});

test('racing closes and reopens together never leave a contradictory history', async () => {
  h.now.value = new Date('2026-06-10T10:00:00Z');
  for (let round = 0; round < 3; round++) {
    await Promise.all([
      h.call(c.t.owner, 'POST', '/kpi/periods/2026-04/close'), h.call(aoTok, 'POST', '/kpi/periods/2026-04/close'),
      h.call(c.t.owner, 'POST', '/kpi/periods/2026-04/reopen', { reason: 'تصحيح بيانات الشهر' }),
      h.call(aoTok, 'POST', '/kpi/periods/2026-04/reopen', { reason: 'تصحيح بيانات الشهر' }),
    ]);
  }
  const ev = await events('2026-04-01');
  const closes = ev.filter((x) => x === 'close').length, reopens = ev.filter((x) => x === 'reopen').length;
  assert.ok(closes - reopens === 0 || closes - reopens === 1, JSON.stringify(ev));
  assert.equal(await status('2026-04-01'), closes > reopens ? 'closed' : 'open', 'the state is the last event');
  const au = await audits('2026-04-01');
  assert.equal(au.filter((x) => x === 'kpi.period_close').length, closes);
  assert.equal(au.filter((x) => x === 'kpi.period_reopen').length, reopens);
  // leave April closed for the write tests
  if ((await status('2026-04-01')) !== 'closed') assert.equal((await h.call(c.t.owner, 'POST', '/kpi/periods/2026-04/close')).status, 200);
});

test('GET /kpi/periods tells the app who may close / reopen (server answer, by role key)', async () => {
  const owner = (await h.call(c.t.owner, 'GET', '/kpi/periods')).body;
  const aoList = await h.call(aoTok, 'GET', '/kpi/periods');
  const hr = (await h.call(c.t.hr, 'GET', '/kpi/periods')).body;
  assert.deepEqual([owner.canManage, aoList.status, aoList.body.canManage, hr.canManage], [true, 200, true, false]);
  assert.equal((await h.call(c.t.e1, 'GET', '/kpi/periods')).status, 403);
});

test('the database itself refuses a duplicate or out-of-order event', async () => {
  await assert.rejects(h.db.query(`INSERT INTO kpi_period_events (period, action, by_id) VALUES ('2026-04-01', 'close', $1)`, [c.ids.owner]), /already closed/);
  await assert.rejects(h.db.query(`INSERT INTO kpi_period_events (period, action, by_id, reason) VALUES ('2026-01-01', 'reopen', $1, 'سبب كافي')`, [c.ids.owner]), /already open/);
});

test('history survives a legitimate employee deletion: the reference becomes NULL, the name and the rest stay', async () => {
  const gone = await insertEmployee(h.db, { code: 'TMP1', name: 'موظف سابق', role: 'admin_officer', joining: '2025-01-01' });
  await h.db.query(`INSERT INTO kpi_periods (period, status, closed_at, closed_by) VALUES ('2026-02-01', 'closed', now(), $1)`, [gone]);
  await h.db.query(`INSERT INTO kpi_period_events (period, action, by_id, at) VALUES ('2026-02-01', 'close', $1, '2026-03-01T10:00:00Z')`, [gone]);
  // a legitimate deletion of an employee who has no other records (the bootstrap leave balances go first)
  await h.db.query(`DELETE FROM leave_balances WHERE employee_id = $1`, [gone]);
  await h.db.query(`DELETE FROM employees WHERE id = $1`, [gone]);   // must not be blocked by the append-only rule
  const ev = (await h.db.query(`SELECT action, by_id, by_name, at FROM kpi_period_events WHERE period = '2026-02-01'`)).rows;
  assert.deepEqual(ev.map((x) => [x.action, x.by_id, x.by_name, x.at.toISOString()]), [['close', null, 'موظف سابق', '2026-03-01T10:00:00.000Z']]);
  const p = (await h.call(c.t.owner, 'GET', '/kpi/periods')).body.periods.find((x: any) => x.period === '2026-02-01');
  assert.equal(p.history[0].by, 'موظف سابق');
  // everything else is still immutable
  await assert.rejects(h.db.query(`UPDATE kpi_period_events SET reason = 'x' WHERE period = '2026-02-01'`), /cannot be changed/);
  await assert.rejects(h.db.query(`UPDATE kpi_period_events SET by_name = 'x' WHERE period = '2026-02-01'`), /cannot be changed/);
  await assert.rejects(h.db.query(`DELETE FROM kpi_period_events WHERE period = '2026-02-01'`), /cannot be changed/);
});

test('a closed month: no API path and no direct write can insert, update or delete a KPI result', async () => {
  const closed = await defId('closed_deals');
  const row = (await h.db.query(`SELECT * FROM kpi_results WHERE employee_id = $1 AND period = '2026-04-01'`, [c.ids.e1])).rows[0];
  assert.ok(row, 'April was snapshotted before the close');
  const snapshot = async () => (await h.db.query(`SELECT count(*)::int n, md5(string_agg(r::text, ',' ORDER BY id)) m FROM kpi_results r WHERE period = '2026-04-01'`)).rows[0];
  const before = await snapshot();
  // API: manual edit, recalculation, new snapshots (employee page, overview)
  assert.equal(reason(await h.call(c.t.hr, 'PUT', `/kpi/results/${row.id}`, { actual: 2, state: 'in_progress' })), 'period_closed');
  assert.equal((await h.call(c.t.owner, 'POST', '/kpi/auto/run', { period: '2026-04-01' })).body.closed, true);
  assert.equal((await h.call(c.t.owner, 'GET', `/kpi/employees/${c.ids.e2}?month=2026-04`)).status, 200);
  assert.equal((await h.call(c.t.owner, 'GET', '/kpi/overview?month=2026-04')).status, 200);
  assert.deepEqual(await snapshot(), before, 'no API path changed the closed month');
  // database: insert, update, delete — as the owner and as the runtime role
  await assert.rejects(asRuntime(`INSERT INTO kpi_results (employee_id, period, set_id, kpi_id, weight_snapshot, target_snapshot)
                                  VALUES ($1, '2026-04-01', $2, $3, 100, 4)`, [c.ids.e2, row.set_id, closed]), /closed|permission denied/);
  await assert.rejects(asRuntime(`UPDATE kpi_results SET actual = 3, state = 'in_progress' WHERE id = $1`, [row.id]), /closed/);
  await assert.rejects(asRuntime(`DELETE FROM kpi_results WHERE id = $1`, [row.id]), /closed|permission denied/);
  await assert.rejects(h.db.query(`INSERT INTO kpi_results (employee_id, period, set_id, kpi_id, weight_snapshot, target_snapshot)
                                   VALUES ($1, '2026-04-01', $2, $3, 100, 4)`, [c.ids.e2, row.set_id, closed]), /closed/, 'owner insert');
  await assert.rejects(h.db.query(`DELETE FROM kpi_results WHERE id = $1`, [row.id]), /closed/, 'owner delete');
  assert.deepEqual(await snapshot(), before);
  // an open month is unaffected
  assert.equal((await h.call(c.t.owner, 'GET', `/kpi/employees/${c.ids.e1}?month=2026-05`)).status, 200);
  const may = (await h.db.query(`SELECT id FROM kpi_results WHERE employee_id = $1 AND period = '2026-05-01'`, [c.ids.e1])).rows[0];
  assert.equal((await h.call(c.t.hr, 'PUT', `/kpi/results/${may.id}`, { actual: 2, state: 'in_progress' })).status, 200);
});
