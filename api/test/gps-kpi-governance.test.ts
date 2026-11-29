// Phase 2 governance (owner decisions 2026-11-29): GPS enforcement and KPI month close / reopen belong to the Owner and
// the Administrative Officer («مسؤول إداري», role key admin_officer) ONLY — decided server-side by role key. HR, the
// accountant, sales managers, employees, the «manager» role, a look-alike role named «مسؤول إداري», a person given
// settings.manage / kpi.config / attendance.config one by one, and a settled administrative officer are all refused.
// Also: rentals count one deal with no value; templates never change a KPI's activation.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { harness, cast, insertEmployee, regrantAppRole, PW, type Harness } from './helpers.ts';
import { KPI_CALCULATORS } from '../src/modules/marketing.ts';

const sql = (n: string) => readFileSync(new URL(`../../db/proposed/${n}`, import.meta.url), 'utf8');
let h: Harness; let c: Awaited<ReturnType<typeof cast>>;
const t: Record<string, string> = {}; const ids: Record<string, string> = {};
const reason = (r: any) => r.body?.error?.details?.reason;
async function person(code: string, role: string, position: string | null = null) {
  const id = await insertEmployee(h.db, { code, name: code, role, joining: '2025-01-01' });
  if (position) await h.db.query(`UPDATE employees SET position_key = $2 WHERE id = $1`, [id, position]);
  ids[code] = id; t[code] = await h.login(code, PW);
}
let officeId = '';
const SQUARE = [{ lat: 30.0, lng: 31.0 }, { lat: 30.0, lng: 31.000416 }, { lat: 30.00036, lng: 31.000416 }, { lat: 30.00036, lng: 31.0 }];

before(async () => {
  h = await harness('2026-03-10T08:00:00Z'); c = await cast(h);
  await h.db.query(sql('087_brokerage_deals.sql'));
  await h.db.query(sql('099_gps_location_policy.sql'));
  await h.db.query(sql('100_kpi_role_templates_periods.sql'));
  await regrantAppRole(h);
  await person('AO_POS', 'accountant', 'admin_officer');   // administrative officer by position (how 057 assigns it)
  await person('AO_ROLE', 'admin_officer');                 // administrative officer by role
  await person('MGR', 'manager');
  await h.db.query(`INSERT INTO roles (key, name_ar, name_en, rank, base_key, builtin) VALUES ('lookalike', 'مسؤول إداري', 'Look-alike', 60, 'accountant', false)`);
  await person('LOOK', 'accountant', 'lookalike');          // same display name, other key
  await person('GRANTS', 'sales_employee');                 // given the general keys one by one
  for (const k of ['settings.manage', 'kpi.config', 'attendance.config']) {
    await h.db.query(`INSERT INTO employee_permissions (employee_id, perm_key, allow) VALUES ($1, $2, true)`, [ids.GRANTS, k]);
  }
  await person('AO_SETTLED', 'accountant', 'admin_officer');
  await h.db.query(`UPDATE employees SET legacy_fields = COALESCE(legacy_fields, '{}'::jsonb) || '{"status": "تم التصفيه"}' WHERE id = $1`, [ids.AO_SETTLED]);
  t.AO_SETTLED = await h.login('AO_SETTLED', PW).catch(() => '');
  Object.assign(t, { owner: c.t.owner, hr: c.t.hr, acc: c.t.acc, sm1: c.t.sm1, e1: c.t.e1 });
  officeId = (await h.call(c.t.owner, 'POST', '/work-locations', { name: 'المكتب', lat: 30.00018, lng: 31.000208, radiusM: 60 })).body.location.id;
});
after(async () => { await h.close(); });

const ALLOWED = ['owner', 'AO_POS', 'AO_ROLE'];
const REFUSED = ['hr', 'acc', 'sm1', 'e1', 'MGR', 'LOOK', 'GRANTS', 'AO_SETTLED'];

test('GPS enforcement: only the owner and the administrative officer may switch the policy; everyone else is refused and nothing changes', async () => {
  const mode = async () => (await h.db.query(`SELECT location_policy_mode, location_require_fix_time FROM company_settings`)).rows[0];
  for (const who of REFUSED) {
    if (!t[who]) continue; // a settled account may not even sign in
    const r = await h.call(t[who], 'PATCH', '/attendance/location-policy', { locationPolicyMode: 'enforce' });
    assert.equal(r.status, 403, `${who}: ${JSON.stringify(r.body)}`);
    const r2 = await h.call(t[who], 'PATCH', '/attendance/location-policy', { locationRequireFixTime: true, locationMaxAccuracyM: 30 });
    assert.equal(r2.status, 403, `${who} (other enforcement settings)`);
    assert.deepEqual(await mode(), { location_policy_mode: 'monitor', location_require_fix_time: false }, who);
  }
  // the general settings route never carries the policy, whoever sends it
  assert.equal(reason(await h.call(t.GRANTS, 'PATCH', '/settings', { locationPolicyMode: 'enforce' })), 'location_policy_endpoint');
  assert.equal(reason(await h.call(t.owner, 'PATCH', '/settings', { locationPolicyMode: 'enforce' })), 'location_policy_endpoint');
  for (const who of ALLOWED) {
    const on = await h.call(t[who], 'PATCH', '/attendance/location-policy', { locationPolicyMode: 'enforce' });
    assert.equal(on.status, 200, `${who}: ${JSON.stringify(on.body)}`);
    assert.equal(on.body.policy.mode, 'enforce'); assert.equal(on.body.policy.requireFixTime, false, 'not switched on by itself');
    const off = await h.call(t[who], 'PATCH', '/attendance/location-policy', { locationPolicyMode: 'monitor' });
    assert.equal(off.body.policy.mode, 'monitor');
  }
  const log = (await h.db.query(`SELECT actor_id FROM audit_log WHERE action = 'attendance.location_policy_update'`)).rows.map((x) => x.actor_id);
  assert.deepEqual(new Set(log), new Set([c.ids.owner, ids.AO_POS, ids.AO_ROLE]), 'only the two roles appear in the audit');
  assert.deepEqual(await mode(), { location_policy_mode: 'monitor', location_require_fix_time: false }, 'back to monitor');
  // reading the policy: attendance / settings managers may look, and are told they cannot change it
  const look = await h.call(t.hr, 'GET', '/attendance/location-policy');
  assert.deepEqual([look.status, look.body.canChange, look.body.policy.mode], [200, false, 'monitor']);
  assert.equal((await h.call(t.e1, 'GET', '/attendance/location-policy')).status, 403);
});

test('the office outline (decides «inside» under enforce): the same two roles only', async () => {
  for (const who of ['hr', 'GRANTS', 'LOOK']) {
    assert.equal((await h.call(t[who], 'PATCH', `/work-locations/${officeId}`, { polygon: SQUARE })).status, 403, who);
  }
  assert.equal((await h.db.query(`SELECT polygon FROM work_locations`)).rows[0].polygon, null);
  assert.equal((await h.call(t.AO_POS, 'PATCH', `/work-locations/${officeId}`, { polygon: SQUARE })).status, 200);
  // HR still manages the office itself (name, circle) — only the outline is restricted
  assert.equal((await h.call(t.hr, 'PATCH', `/work-locations/${officeId}`, { name: 'المكتب الرئيسي' })).status, 200);
  assert.equal((await h.db.query(`SELECT jsonb_array_length(polygon) n FROM work_locations`)).rows[0].n, 4, 'the outline is untouched by the name change');
});

test('KPI month close / reopen: only the owner and the administrative officer; kpi.config (HR) is not enough; who / when / why recorded', async () => {
  for (const who of REFUSED) {
    if (!t[who]) continue;
    assert.equal((await h.call(t[who], 'POST', '/kpi/periods/2026-02/close')).status, 403, `${who} close`);
  }
  h.now.value = new Date('2026-03-10T09:00:00Z');
  const cl = await h.call(t.AO_POS, 'POST', '/kpi/periods/2026-02/close');
  assert.equal(cl.status, 200, JSON.stringify(cl.body));
  for (const who of REFUSED) {
    if (!t[who]) continue;
    assert.equal((await h.call(t[who], 'POST', '/kpi/periods/2026-02/reopen', { reason: 'تصحيح بيانات الشهر' })).status, 403, `${who} reopen`);
  }
  assert.equal((await h.call(t.AO_ROLE, 'POST', '/kpi/periods/2026-02/reopen', {})).status, 400, 'the written reason is mandatory');
  h.now.value = new Date('2026-03-10T10:00:00Z');
  assert.equal((await h.call(t.AO_ROLE, 'POST', '/kpi/periods/2026-02/reopen', { reason: 'تصحيح صفقة اتسجلت غلط' })).status, 200);
  h.now.value = new Date('2026-03-10T11:00:00Z');
  assert.equal((await h.call(t.owner, 'POST', '/kpi/periods/2026-02/close')).status, 200, 'the owner closes it again');
  const ev = (await h.db.query(`SELECT action, by_id, at, reason FROM kpi_period_events WHERE period = '2026-02-01' ORDER BY at, action`)).rows;
  assert.deepEqual(ev.map((x) => [x.action, x.by_id]), [['close', ids.AO_POS], ['reopen', ids.AO_ROLE], ['close', c.ids.owner]]);
  assert.equal(ev[1].reason, 'تصحيح صفقة اتسجلت غلط'); assert.ok(ev.every((x) => x.at instanceof Date));
  const aud = (await h.db.query(`SELECT action, actor_id FROM audit_log WHERE action LIKE 'kpi.period_%' ORDER BY at`)).rows.map((x) => [x.action, x.actor_id]);
  assert.deepEqual(aud, [['kpi.period_close', ids.AO_POS], ['kpi.period_reopen', ids.AO_ROLE], ['kpi.period_close', c.ids.owner]]);
  // frozen: the calculator and edits refuse the closed month
  assert.equal((await h.call(t.owner, 'POST', '/kpi/auto/run', { period: '2026-02-01' })).body.closed, true);
  // no permission row exists for it (decided by role, not grantable)
  assert.equal((await h.db.query(`SELECT count(*)::int n FROM permissions WHERE key LIKE 'kpi.period%'`)).rows[0].n, 0);
});

test('rentals (approved «one_no_value»): a valid rental adds one closed deal and nothing to sales value', async () => {
  const count = async () => Number((await h.db.query(KPI_CALCULATORS.valid_closed_deals.sql, [c.ids.e1, '2026-03-01'])).rows[0].n);
  const value = async () => Number((await h.db.query(KPI_CALCULATORS.valid_sales_value.sql, [c.ids.e1, '2026-03-01'])).rows[0].n);
  const deal = (kind: string, price: number, status: string) => h.db.query(`INSERT INTO brokerage_deals (kind, property, owner_name, client_name, price_egp,
      rate_pct, arrangement, owner_commission_egp, contributor_id, closer_id, proposed_by, status, decided_at)
    VALUES ($1, 'عقار', 'مالك', 'عميل', $2, $3, $4, 1000, $5, $5, $5, $6, '2026-03-05T10:00:00Z')`,
    [kind, price, kind === 'resale' ? 2 : null, kind === 'resale' ? 'percent' : 'owner_month', c.ids.e1, status]);
  const [n0, v0] = [await count(), await value()];
  await deal('rental', 25_000, 'approved');
  assert.equal(await count(), n0 + 1, 'the rental counts as one deal');
  assert.equal(await value(), v0, 'the rental adds nothing to sales value');
  await deal('rental', 30_000, 'collected');
  assert.deepEqual([await count(), await value()], [n0 + 2, v0]);
  await deal('rental', 40_000, 'cancelled');
  assert.equal(await count(), n0 + 2, 'a cancelled rental does not count');
  await deal('resale', 2_000_000, 'approved');
  assert.deepEqual([await count(), await value()], [n0 + 3, v0 + 2_000_000], 'a resale counts and adds its price');
});
