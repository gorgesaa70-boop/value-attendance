// Phase 2 final — migration 100 on a throw-away database: apply, apply again, roll back, apply again. The rollback
// removes only the KPI definitions 100 itself created (kpi_m100_owned_definitions); a definition that existed before
// 100 — even under one of 100's keys — survives untouched, and no attendance / KPI result data changes.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { harness, cast, type Harness } from './helpers.ts';

const sql = (n: string) => readFileSync(new URL(`../../db/proposed/${n}`, import.meta.url), 'utf8');
let h: Harness;
const KEYS = ['valid_closed_deals', 'valid_sales_value', 'team_closed_deals', 'team_sales_value', 'tasks_on_time', 'hr_records_accuracy',
  'attendance_processing', 'requests_followup', 'payroll_accuracy', 'reporting_accuracy', 'procedure_compliance', 'management_followup'];

before(async () => { h = await harness('2026-03-10T08:00:00Z'); await cast(h); await h.db.query(sql('087_brokerage_deals.sql')); });
after(async () => { await h.close(); });

test('100: apply, re-apply, rollback, re-apply — pre-existing definitions are never deleted', async () => {
  // a company-made definition that happens to use one of 100's keys, created BEFORE 100
  const pre = (await h.db.query(`INSERT INTO kpi_definitions (key, name_ar, name_en, measurement_type, higher_is_better, active)
                                 VALUES ('tasks_on_time', 'مهام الشركة', 'Company tasks', 'percent', true, true) RETURNING *`)).rows[0];
  const snap = async () => (await h.db.query(`SELECT (SELECT count(*)::int FROM kpi_definitions) d,
      (SELECT md5(coalesce(string_agg(t::text, ',' ORDER BY id), '')) FROM kpi_results t) k,
      (SELECT md5(coalesce(string_agg(t::text, ',' ORDER BY id), '')) FROM attendance t) a`)).rows[0];
  const before = await snap();
  const owned = async () => (await h.db.query(`SELECT d.key FROM kpi_m100_owned_definitions o JOIN kpi_definitions d ON d.id = o.kpi_id ORDER BY d.key`)).rows.map((x) => x.key);

  await h.db.query(sql('100_kpi_role_templates_periods.sql'));
  await h.db.query(sql('100_kpi_role_templates_periods.sql'));
  const mid = await snap();
  assert.equal(mid.d, before.d + 11, 'eleven new definitions; the existing key is left alone');
  assert.deepEqual(await owned(), KEYS.filter((k) => k !== 'tasks_on_time').sort(), 'ownership recorded once, without the pre-existing key');
  assert.deepEqual((await h.db.query(`SELECT * FROM kpi_definitions WHERE id = $1`, [pre.id])).rows[0], pre, 'pre-existing row untouched');
  assert.equal((await h.db.query(`SELECT count(*)::int n FROM kpi_templates`)).rows[0].n, 6);

  await h.db.query(sql('100_rollback.sql'));
  const back = await snap();
  assert.deepEqual(back, before, 'definitions, results and attendance exactly as before 100');
  assert.deepEqual((await h.db.query(`SELECT * FROM kpi_definitions WHERE id = $1`, [pre.id])).rows[0], pre, 'the pre-existing definition survives the rollback');
  const left = (await h.db.query(`SELECT count(*)::int n FROM information_schema.tables WHERE table_name IN
      ('kpi_periods', 'kpi_period_events', 'kpi_templates', 'kpi_template_items', 'kpi_m100_owned_definitions')`)).rows[0].n;
  assert.equal(left, 0, 'no 100 table left');

  await h.db.query(sql('100_kpi_role_templates_periods.sql'));
  assert.equal((await snap()).d, before.d + 11, 're-apply after rollback');
  assert.equal((await owned()).length, 11);
});

test('100 rollback keeps a definition 100 created once something uses it', async () => {
  const kpi = (await h.db.query(`SELECT id FROM kpi_definitions WHERE key = 'payroll_accuracy'`)).rows[0].id;
  const owner = (await h.db.query(`SELECT id FROM employees WHERE role_key = 'owner' LIMIT 1`)).rows[0].id;
  await h.db.tx(async (q) => {
    const set = (await q.query(`INSERT INTO kpi_sets (scope_type, position_key, name, active, version, created_by)
                                VALUES ('position', 'accountant', 'محاسبة', true, 1, $1) RETURNING id`, [owner])).rows[0].id;
    await q.query(`INSERT INTO kpi_set_items (set_id, kpi_id, weight, target) VALUES ($1, $2, 100, 95)`, [set, kpi]);
  });
  await h.db.query(sql('100_rollback.sql'));
  assert.equal((await h.db.query(`SELECT count(*)::int n FROM kpi_definitions WHERE id = $1`, [kpi])).rows[0].n, 1, 'in use: kept');
  assert.equal((await h.db.query(`SELECT count(*)::int n FROM kpi_definitions WHERE key = ANY($1)`, [KEYS])).rows[0].n, 2, 'the used one + the pre-existing one');
});
