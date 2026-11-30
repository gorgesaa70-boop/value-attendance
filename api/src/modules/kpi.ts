import { ok, type Module } from '../ctx.ts';
import { one, type Q } from '../db.ts';
import { forbidden, invalid, notFound } from '../http/errors.ts';
import { bool, monthParam, num, obj, oneOf, reqStr, str, uuid, isUuid } from '../http/validate.ts';
import { assertCanRead, audit, authenticate, has, isInTeam, isOwnerOrAdminOfficer, readableIds, requireOwnerOrAdminOfficer, requirePerm, type Actor } from '../auth/context.ts';
import { addMonths, local } from '../lib/time.ts';
import { AppError } from '../http/errors.ts';
import { freshness, isClosed, isClosedForWrite, kpiPeriodsInstalled, periodState } from './kpi-periods.ts';

const MEASURES = ['count', 'percent', 'amount_egp', 'score'] as const;

export type KpiState = 'not_evaluated' | 'in_progress' | 'completed' | 'below_target';

export function achievement(actual: number | null, target: number, higherIsBetter: boolean): number | null {
  if (actual === null) return null;
  if (higherIsBetter) return Math.round((actual / target) * 1000) / 10;
  if (actual === 0) return 100;
  return Math.round((target / actual) * 1000) / 10;
}

/** Per-KPI view + set totals. Missing data stays null — never zero. */
export function summarize(rows: any[]) {
  const items = rows.map((r) => {
    const ach = achievement(r.actual, r.target_snapshot, r.higher_is_better);
    const weighted = ach === null ? null : Math.round(Math.min(ach, 100) * r.weight_snapshot) / 100;
    let state: KpiState = r.state;
    if (r.state === 'completed' && ach !== null && ach < 100) state = 'below_target';
    return { id: r.id, kpiId: r.kpi_id, key: r.key, nameAr: r.name_ar, nameEn: r.name_en, measurementType: r.measurement_type,
      weight: r.weight_snapshot, target: r.target_snapshot, actual: r.actual, achievementPercent: ach,
      weightedScore: weighted, state, updatedAt: r.updated_at, enteredBy: r.entered_by_name ?? null,
      source: r.source ?? 'manual', calculatedAt: r.calculated_at ?? null };
  });
  const evaluated = items.filter((i) => i.weightedScore !== null);
  const status = !items.length ? 'no_kpis'
    : !evaluated.length ? 'not_evaluated'
    : items.every((i) => i.state === 'completed' || i.state === 'below_target') ? 'completed' : 'in_progress';
  const score = evaluated.length ? Math.round(evaluated.reduce((s, i) => s + (i.weightedScore as number), 0) * 100) / 100 : null;
  const evaluatedWeight = evaluated.reduce((s, i) => s + i.weight, 0);
  return { items, status, weightedScore: score, evaluatedWeight,
    belowTarget: status === 'completed' && score !== null && score < 100 };
}

/** The set that applies to an employee: own employee-scoped set, else their job position's set, else their job title's set. */
async function activeSetFor(q: Q, employeeId: string) {
  return one(q, `
    SELECT s.* FROM kpi_sets s, employees e
     WHERE e.id = $1 AND s.active AND ((s.scope_type = 'employee' AND s.employee_id = e.id)
        OR (s.scope_type = 'position' AND s.position_key = COALESCE(e.position_key, e.role_key))
        OR (s.scope_type = 'job_title' AND s.job_title = e.job_title))
     ORDER BY CASE s.scope_type WHEN 'employee' THEN 0 WHEN 'position' THEN 1 ELSE 2 END LIMIT 1`, [employeeId]);
}

/** Snapshot the applicable set into result rows for a period (idempotent). Past snapshots are never touched. */
export async function ensurePeriod(q: Q, employeeId: string, period: string) {
  if (await isClosed(q, period)) return; // a closed month (proposed 100) gets no new snapshot rows
  const exists = await one(q, `SELECT 1 FROM kpi_results WHERE employee_id = $1 AND period = $2 LIMIT 1`, [employeeId, period]);
  if (exists) return;
  const set = await activeSetFor(q, employeeId);
  if (!set) return;
  await q.query(`
    INSERT INTO kpi_results (employee_id, period, set_id, kpi_id, weight_snapshot, target_snapshot)
    SELECT $1, $2, i.set_id, i.kpi_id, i.weight, i.target FROM kpi_set_items i WHERE i.set_id = $3
    ON CONFLICT (employee_id, period, kpi_id) DO NOTHING`, [employeeId, period, set.id]);
}

export async function loadPeriod(q: Q, employeeId: string, period: string) {
  const rows = await q.query(`
    SELECT r.*, d.key, d.name_ar, d.name_en, d.measurement_type, d.higher_is_better, x.full_name AS entered_by_name
      FROM kpi_results r JOIN kpi_definitions d ON d.id = r.kpi_id LEFT JOIN employees x ON x.id = r.entered_by
     WHERE r.employee_id = $1 AND r.period = $2 ORDER BY r.weight_snapshot DESC, d.name_ar`, [employeeId, period]);
  return summarize(rows.rows);
}

/**
 * ensurePeriod for many employees in ONE statement (R4): same rule — an employee with no result row for the period gets
 * the snapshot of the set that applies to them (own employee set, else position set, else job-title set; one active set
 * per scope is enforced by unique indexes), idempotent through the same ON CONFLICT. Past snapshots are never touched.
 */
export async function ensurePeriods(q: Q, employeeIds: string[], period: string) {
  if (!employeeIds.length) return;
  if (await isClosed(q, period)) return; // a closed month (proposed 100) gets no new snapshot rows
  await q.query(`
    WITH missing AS (
      SELECT e.id, e.position_key, e.role_key, e.job_title FROM employees e
       WHERE e.id = ANY($1::uuid[])
         AND NOT EXISTS (SELECT 1 FROM kpi_results r WHERE r.employee_id = e.id AND r.period = $2::date)),
    pick AS (
      SELECT DISTINCT ON (m.id) m.id AS employee_id, s.id AS set_id
        FROM missing m JOIN kpi_sets s ON s.active AND ((s.scope_type = 'employee' AND s.employee_id = m.id)
          OR (s.scope_type = 'position' AND s.position_key = COALESCE(m.position_key, m.role_key))
          OR (s.scope_type = 'job_title' AND s.job_title = m.job_title))
       ORDER BY m.id, CASE s.scope_type WHEN 'employee' THEN 0 WHEN 'position' THEN 1 ELSE 2 END)
    INSERT INTO kpi_results (employee_id, period, set_id, kpi_id, weight_snapshot, target_snapshot)
    SELECT p.employee_id, $2::date, i.set_id, i.kpi_id, i.weight, i.target FROM pick p JOIN kpi_set_items i ON i.set_id = p.set_id
    ON CONFLICT (employee_id, period, kpi_id) DO NOTHING`, [employeeIds, period]);
}

/** loadPeriod for many employees in one query (R4): the same rows, the same order per employee, the same summarize(). */
export async function loadPeriods(q: Q, employeeIds: string[], period: string) {
  const out = new Map<string, ReturnType<typeof summarize>>();
  if (!employeeIds.length) return out;
  const rows = await q.query(`
    SELECT r.*, d.key, d.name_ar, d.name_en, d.measurement_type, d.higher_is_better, x.full_name AS entered_by_name
      FROM kpi_results r JOIN kpi_definitions d ON d.id = r.kpi_id LEFT JOIN employees x ON x.id = r.entered_by
     WHERE r.employee_id = ANY($1::uuid[]) AND r.period = $2 ORDER BY r.employee_id, r.weight_snapshot DESC, d.name_ar`, [employeeIds, period]);
  const by = new Map<string, any[]>();
  for (const r of rows.rows) { const l = by.get(r.employee_id); l ? l.push(r) : by.set(r.employee_id, [r]); }
  for (const id of employeeIds) out.set(id, summarize(by.get(id) ?? []));
  return out;
}

async function canEnter(q: Q, a: Actor, employeeId: string) {
  if (employeeId === a.id) return false;
  if (has(a, 'kpi.enter_all')) return true;
  return has(a, 'kpi.enter_team') && await isInTeam(q, a.id, employeeId);
}

/** a KPI set (or a new version replacing the active one for the same scope) — shared by POST /kpi/sets and template apply */
async function createSet(q: Q, a: Actor, x: { scopeType: 'job_title' | 'employee' | 'position'; jobTitle: string | null; positionKey: string | null;
  employeeId: string | null; name: string; items: { kpiId: string; weight: number; target: number }[] }, extra: Record<string, unknown> = {}) {
  const { scopeType, jobTitle, positionKey, employeeId, name, items } = x;
  if (!items.length || items.length > 20) throw invalid('items must list 1–20 KPIs', { field: 'items' });
  if (new Set(items.map((i) => i.kpiId)).size !== items.length) throw invalid('A KPI appears twice', { field: 'items' });
  const total = Math.round(items.reduce((t, i) => t + i.weight, 0) * 100) / 100;
  if (total !== 100) throw invalid(`Weights must total 100% (currently ${total}%)`, { field: 'items', total });
  const defs = await q.query(`SELECT id FROM kpi_definitions WHERE id = ANY($1::uuid[]) AND active`, [items.map((i) => i.kpiId)]);
  if (defs.rowCount !== items.length) throw invalid('Every KPI must exist and be active', { field: 'items' });
  if (employeeId && !(await one(q, `SELECT 1 FROM employees WHERE id = $1`, [employeeId]))) throw invalid('Employee not found', { field: 'employeeId' });
  if (positionKey && !(await one(q, `SELECT 1 FROM roles WHERE key = $1 AND active`, [positionKey]))) throw invalid('Job position not found', { field: 'positionKey' });
  const prev = await one(q, `SELECT * FROM kpi_sets WHERE active AND scope_type = $1
                               AND (job_title = $2 OR employee_id = $3 OR position_key = $4) FOR UPDATE`, [scopeType, jobTitle, employeeId, positionKey]);
  if (prev) await q.query(`UPDATE kpi_sets SET active = false, retired_at = now() WHERE id = $1`, [prev.id]);
  const s = await one(q, `INSERT INTO kpi_sets (name, scope_type, job_title, employee_id, position_key, version, created_by)
                          VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`, [name, scopeType, jobTitle, employeeId, positionKey, (prev?.version ?? 0) + 1, a.id]);
  for (const it of items) await q.query(`INSERT INTO kpi_set_items (set_id, kpi_id, weight, target) VALUES ($1,$2,$3,$4)`, [s.id, it.kpiId, it.weight, it.target]);
  await audit(q, a.id, prev ? 'kpi.set_new_version' : 'kpi.set_create', 'kpi_set', s.id, prev ? { previous: prev.id } : undefined, { name, scopeType, jobTitle, employeeId, positionKey, items, ...extra });
  return s;
}

export const kpiModule: Module = (r, { db, clock }) => {
  const currentPeriod = () => local(clock()).date.slice(0, 7) + '-01';

  // ---------------------------------------------------------------- definitions
  r.get('/kpi/definitions', async (req) => {
    await authenticate(db, req);
    return ok({ definitions: (await db.query(`SELECT * FROM kpi_definitions ORDER BY active DESC, name_ar`)).rows });
  });
  r.post('/kpi/definitions', async (req) => {
    const a = await authenticate(db, req); requirePerm(a, 'kpi.config');
    const b = obj(req.body);
    const d = await one(db, `INSERT INTO kpi_definitions (key, name_ar, name_en, measurement_type, higher_is_better, created_by)
      VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`, [reqStr(b, 'key', { pattern: /^[a-z0-9_]{2,40}$/ }),
      reqStr(b, 'nameAr', { min: 2, max: 80 }), str(b, 'nameEn', { optional: true, max: 80 }) ?? '',
      oneOf(b, 'measurementType', MEASURES), bool(b, 'higherIsBetter') ?? true, a.id]);
    await audit(db, a.id, 'kpi.definition_create', 'kpi_definition', d.id, undefined, d);
    return ok({ definition: d }, 201);
  });
  r.patch('/kpi/definitions/:id', async (req) => {
    const a = await authenticate(db, req); requirePerm(a, 'kpi.config');
    if (!isUuid(req.params.id)) throw notFound();
    const b = obj(req.body);
    const before = await one(db, `SELECT * FROM kpi_definitions WHERE id = $1`, [req.params.id]);
    if (!before) throw notFound();
    // measurement semantics of a used KPI are frozen; names and activity may change
    const d = await one(db, `UPDATE kpi_definitions SET name_ar = $2, name_en = $3, active = $4 WHERE id = $1 RETURNING *`,
      [before.id, str(b, 'nameAr', { optional: true, min: 2, max: 80 }) ?? before.name_ar,
       str(b, 'nameEn', { optional: true, max: 80 }) ?? before.name_en, bool(b, 'active') ?? before.active]);
    await audit(db, a.id, 'kpi.definition_update', 'kpi_definition', d.id, before, d);
    return ok({ definition: d });
  });

  // ---------------------------------------------------------------- sets (versioned)
  r.get('/kpi/sets', async (req) => {
    const a = await authenticate(db, req);
    requirePerm(a, 'kpi.config', 'kpi.read_all', 'kpi.read_team');
    const includeRetired = req.query.get('includeRetired') === '1';
    const sets = await db.query(`
      SELECT s.*, e.full_name AS employee_name, p.name_ar AS position_name,
             json_agg(json_build_object('kpiId', i.kpi_id, 'nameAr', d.name_ar, 'nameEn', d.name_en,
               'measurementType', d.measurement_type, 'weight', i.weight, 'target', i.target) ORDER BY i.weight DESC) AS items
        FROM kpi_sets s JOIN kpi_set_items i ON i.set_id = s.id JOIN kpi_definitions d ON d.id = i.kpi_id
        LEFT JOIN employees e ON e.id = s.employee_id LEFT JOIN roles p ON p.key = s.position_key
       ${includeRetired ? '' : 'WHERE s.active'} GROUP BY s.id, e.full_name, p.name_ar ORDER BY s.active DESC, s.name, s.version DESC`);
    return ok({ sets: sets.rows });
  });

  /**
   * Create a set, or a new version replacing the active set for the same scope.
   * Items + weights are validated together; the DB re-checks the 100 % rule at COMMIT.
   */
  r.post('/kpi/sets', async (req) => {
    const a = await authenticate(db, req); requirePerm(a, 'kpi.config');
    const b = obj(req.body);
    const scopeType = oneOf(b, 'scopeType', ['job_title', 'employee', 'position'] as const)!;
    const jobTitle = scopeType === 'job_title' ? reqStr(b, 'jobTitle', { min: 2, max: 80 }) : null;
    const positionKey = scopeType === 'position' ? reqStr(b, 'positionKey', { max: 40 }) : null;
    const employeeId = scopeType === 'employee' ? uuid(b, 'employeeId')! : null;
    const name = reqStr(b, 'name', { min: 2, max: 80 });
    if (!Array.isArray(b.items) || !b.items.length || b.items.length > 20) throw invalid('items must list 1–20 KPIs', { field: 'items' });
    const items = b.items.map((it: any, i: number) => {
      const o = obj(it);
      return { kpiId: uuid(o, 'kpiId')!, weight: num(o, 'weight', { min: 0.01, max: 100 })!, target: num(o, 'target', { min: 0.01, max: 1e12 })!, i };
    });
    const set = await db.tx((q) => createSet(q, a, { scopeType, jobTitle, positionKey, employeeId, name, items }));
    return ok({ set }, 201);
  });

  r.post('/kpi/sets/:id/retire', async (req) => {
    const a = await authenticate(db, req); requirePerm(a, 'kpi.config');
    if (!isUuid(req.params.id)) throw notFound();
    const s = await one(db, `UPDATE kpi_sets SET active = false, retired_at = now() WHERE id = $1 AND active RETURNING id`, [req.params.id]);
    if (!s) throw notFound();
    await audit(db, a.id, 'kpi.set_retire', 'kpi_set', s.id);
    return ok({ ok: true });
  });

  // ---------------------------------------------------------------- results
  r.get('/kpi/employees/:id', async (req) => {
    const a = await authenticate(db, req);
    if (!isUuid(req.params.id)) throw notFound();
    await assertCanRead(db, a, req.params.id, 'kpi');
    const period = req.query.get('month') ? monthParam(req.query.get('month')) : currentPeriod();
    if (period <= currentPeriod()) await ensurePeriod(db, req.params.id, period);
    const cur = await loadPeriod(db, req.params.id, period);
    const prev = await loadPeriod(db, req.params.id, addMonths(period, -1));
    const trend: { period: string; weightedScore: number | null; status: string }[] = [];
    for (let i = 5; i >= 0; i--) {
      const p = addMonths(period, -i);
      const s = await loadPeriod(db, req.params.id, p);
      trend.push({ period: p, weightedScore: s.weightedScore, status: s.status });
    }
    return ok({ period, current: cur, previous: { period: addMonths(period, -1), weightedScore: prev.weightedScore, status: prev.status },
      change: cur.weightedScore !== null && prev.weightedScore !== null ? Math.round((cur.weightedScore - prev.weightedScore) * 100) / 100 : null,
      trend, canEnter: await canEnter(db, a, req.params.id),
      // proposed 100: is the month frozen, and when were its automatic values last calculated
      periodState: await periodState(db, period), freshness: await freshness(db, period, [req.params.id]) });
  });

  r.put('/kpi/results/:id', async (req) => {
    const a = await authenticate(db, req);
    if (!isUuid(req.params.id)) throw notFound();
    const b = obj(req.body);
    const state = oneOf(b, 'state', ['not_evaluated', 'in_progress', 'completed'] as const)!;
    const actual = state === 'not_evaluated' ? null : num(b, 'actual', { min: 0, max: 1e12 })!;
    await db.tx(async (q) => {
      const row = await one(q, `SELECT * FROM kpi_results WHERE id = $1 FOR UPDATE`, [req.params.id]);
      if (!row) throw notFound();
      if (!(await canEnter(q, a, row.employee_id))) {
        if (row.employee_id === a.id) throw forbidden('You cannot enter your own KPI results');
        await assertCanRead(q, a, row.employee_id, 'kpi');
        throw forbidden();
      }
      const rp = typeof row.period === 'string' ? row.period : local(row.period).date.slice(0, 7) + '-01';
      if (await isClosedForWrite(q, rp)) throw new AppError('conflict', 'الشهر ده اتقفل — لازم يتفتح الأول عشان يتعدل', { reason: 'period_closed' });
      await q.query(`UPDATE kpi_results SET actual = $2, state = $3, entered_by = $4, source = 'manual', calculated_at = NULL, updated_at = now() WHERE id = $1`, [row.id, actual, state, a.id]);
      await audit(q, a.id, 'kpi.result_update', 'kpi_result', row.id, { actual: row.actual, state: row.state }, { actual, state });
    });
    return ok({ ok: true });
  });

  /** Team/company KPI overview for a month. */
  r.get('/kpi/overview', async (req) => {
    const a = await authenticate(db, req);
    requirePerm(a, 'kpi.read_all', 'kpi.read_team');
    const period = req.query.get('month') ? monthParam(req.query.get('month')) : currentPeriod();
    const ids = await readableIds(db, a, 'kpi');
    const emps = await db.query(`SELECT e.id, e.full_name, e.code, e.job_title, t.name AS team_name,
       COALESCE(e.position_key, e.role_key) AS position_key, p.name_ar AS position_name FROM employees e
       JOIN roles p ON p.key = COALESCE(e.position_key, e.role_key)
       LEFT JOIN teams t ON t.id = e.team_id WHERE e.status = 'active' AND e.role_key <> 'owner'
       AND ($1::uuid[] IS NULL OR e.id = ANY($1::uuid[])) AND e.id <> $2 ORDER BY e.full_name`, [ids, a.id]);
    const out = [];
    const empIds = emps.rows.map((e) => e.id as string);
    if (period <= currentPeriod()) await ensurePeriods(db, empIds, period);
    const all = await loadPeriods(db, empIds, period);
    for (const e of emps.rows) {
      const s = all.get(e.id)!;
      out.push({ employee: e, status: s.status, weightedScore: s.weightedScore, belowTarget: s.belowTarget, kpiCount: s.items.length });
    }
    return ok({ period, employees: out, periodState: await periodState(db, period), freshness: await freshness(db, period, empIds) });
  });

  // ---------------------------------------------------------------- monthly closing (proposed 100)
  const monthOf = (v: string | undefined) => monthParam(v ?? null);
  r.get('/kpi/periods', async (req) => {
    const a = await authenticate(db, req);
    // canManage: the server's own answer (owner / administrative officer by role key) — the app shows the close /
    // reopen controls from it, never from a role label; those two may read the list too (they are the ones who act)
    const canManage = await isOwnerOrAdminOfficer(db, a);
    if (!canManage) requirePerm(a, 'kpi.config', 'kpi.read_all', 'kpi.read_team');
    if (!(await kpiPeriodsInstalled(db))) return ok({ installed: false, canManage, periods: [] });
    const rows = await db.query(`
      SELECT p.period::text AS period, p.status, p.closed_at, c.full_name AS closed_by_name,
             (SELECT json_agg(json_build_object('action', x.action, 'at', x.at, 'by', COALESCE(b.full_name, x.by_name), 'reason', x.reason) ORDER BY x.at)
                FROM kpi_period_events x LEFT JOIN employees b ON b.id = x.by_id WHERE x.period = p.period) AS history
        FROM kpi_periods p LEFT JOIN employees c ON c.id = p.closed_by ORDER BY p.period DESC LIMIT 36`);
    return ok({ installed: true, canManage, periods: rows.rows });
  });
  r.post('/kpi/periods/:month/close', async (req) => {
    // approved 2026-11-29: only the owner or the administrative officer (by role key) — kpi.config is not enough
    const a = await authenticate(db, req); await requireOwnerOrAdminOfficer(db, a);
    const period = monthOf(req.params.month);
    if (!(await kpiPeriodsInstalled(db))) throw new AppError('conflict', 'KPI month closing needs migration 100', { reason: 'migration_pending' });
    if (period >= currentPeriod()) throw new AppError('conflict', 'مينفعش يتقفل الشهر الجاري أو شهر جاي — يتقفل بعد ما يخلص', { reason: 'period_not_over' });
    const { runAutoKpis } = await import('./marketing.ts');
    // one transaction holding the month's row lock: a racing close / reopen waits, then sees the new state — exactly one
    // close event and one audit entry, never two contradictory ones
    const last = await db.tx(async (q) => {
      await q.query(`INSERT INTO kpi_periods (period, status, updated_at) VALUES ($1::date, 'open', $2) ON CONFLICT (period) DO NOTHING`, [period, clock()]);
      const cur = await one(q, `SELECT status FROM kpi_periods WHERE period = $1::date FOR UPDATE`, [period]);
      if (cur.status === 'closed') throw new AppError('conflict', 'الشهر ده مقفول بالفعل', { reason: 'period_closed' });
      // the owner-approved calculators run one last time (under the lock), then the month is frozen
      const run = await runAutoKpis(q, period, clock());
      await q.query(`UPDATE kpi_periods SET status = 'closed', closed_at = $2, closed_by = $3, updated_at = $2 WHERE period = $1::date`, [period, clock(), a.id]);
      await q.query(`INSERT INTO kpi_period_events (period, action, by_id, at) VALUES ($1::date, 'close', $2, $3)`, [period, a.id, clock()]);
      await audit(q, a.id, 'kpi.period_close', 'kpi_period', null, undefined, { period, lastRun: run });
      return run;
    });
    return ok({ period, status: 'closed', lastRun: last });
  });
  r.post('/kpi/periods/:month/reopen', async (req) => {
    const a = await authenticate(db, req); await requireOwnerOrAdminOfficer(db, a);
    const period = monthOf(req.params.month);
    const b = obj(req.body ?? {});
    const reason = reqStr(b, 'reason', { min: 5, max: 500 });
    if (!(await kpiPeriodsInstalled(db))) throw new AppError('conflict', 'KPI month closing needs migration 100', { reason: 'migration_pending' });
    await db.tx(async (q) => {
      const cur = await one(q, `SELECT status FROM kpi_periods WHERE period = $1::date FOR UPDATE`, [period]);
      if (cur?.status !== 'closed') throw new AppError('conflict', 'الشهر ده مش مقفول', { reason: 'period_open' });
      await q.query(`UPDATE kpi_periods SET status = 'open', updated_at = $2 WHERE period = $1::date`, [period, clock()]);
      await q.query(`INSERT INTO kpi_period_events (period, action, by_id, at, reason) VALUES ($1::date, 'reopen', $2, $3, $4)`, [period, a.id, clock(), reason]);
      await audit(q, a.id, 'kpi.period_reopen', 'kpi_period', null, { status: 'closed' }, { period, status: 'open', reason });
    });
    return ok({ period, status: 'open' });
  });

  // ---------------------------------------------------------------- role templates (proposed 100) — drafts, never auto-applied
  r.get('/kpi/templates', async (req) => {
    const a = await authenticate(db, req); requirePerm(a, 'kpi.config');
    const t = await one(db, `SELECT 1 AS ok FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'kpi_templates'`);
    if (!t) return ok({ installed: false, templates: [] });
    const rows = await db.query(`
      SELECT t.id, t.role_key, r.name_ar AS role_name, t.name, t.note, t.applied_at, t.applied_set_id,
             json_agg(json_build_object('kpiId', d.id, 'key', d.key, 'nameAr', d.name_ar, 'measurementType', d.measurement_type,
               'active', d.active, 'suggestedCalc', i.suggested_calc, 'calcSource', d.calc_source, 'calcApproved', d.calc_approved_at IS NOT NULL)
               ORDER BY i.sort) AS items
        FROM kpi_templates t JOIN roles r ON r.key = t.role_key JOIN kpi_template_items i ON i.template_id = t.id
        JOIN kpi_definitions d ON d.id = i.kpi_id GROUP BY t.id, r.name_ar ORDER BY t.role_key, t.name`);
    return ok({ installed: true, templates: rows.rows });
  });
  /**
   * Apply a template to its job position: the person gives every weight and target (none are invented here); only KPIs
   * of the template may be used; the usual set rules apply (weights total 100, a new version replaces the active set,
   * past months keep their snapshots). No KPI's activation is changed (an inactive one is refused, named), and no
   * calculator is mapped or approved.
   */
  r.post('/kpi/templates/:id/apply', async (req) => {
    const a = await authenticate(db, req); requirePerm(a, 'kpi.config');
    if (!isUuid(req.params.id)) throw notFound();
    const b = obj(req.body);
    if (!Array.isArray(b.items) || !b.items.length || b.items.length > 20) throw invalid('items must list 1–20 KPIs', { field: 'items' });
    const items = b.items.map((it: any) => {
      const o = obj(it);
      return { kpiId: uuid(o, 'kpiId')!, weight: num(o, 'weight', { min: 0.01, max: 100 })!, target: num(o, 'target', { min: 0.01, max: 1e12 })! };
    });
    // the set rules are checked before anything else, so a wrong weight is answered as such
    const total = Math.round(items.reduce((x: number, i: { weight: number }) => x + i.weight, 0) * 100) / 100;
    if (total !== 100) throw invalid(`Weights must total 100% (currently ${total}%)`, { field: 'items', total });
    const set = await db.tx(async (q) => {
      const t = await one(q, `SELECT * FROM kpi_templates WHERE id = $1 FOR UPDATE`, [req.params.id]);
      if (!t) throw notFound();
      const allowed = new Set((await q.query(`SELECT kpi_id FROM kpi_template_items WHERE template_id = $1`, [t.id])).rows.map((x) => x.kpi_id));
      if (items.some((i: { kpiId: string }) => !allowed.has(i.kpiId))) throw invalid('Only KPIs of this template can be used', { field: 'items' });
      // approved 2026-11-29 («preserve_inactive»): applying a template never changes any KPI's activation. A KPI that is
      // still inactive cannot be part of the set (the set rules need active KPIs): it is named, and stays inactive until
      // someone activates it through the normal definition screen.
      const inactive = (await q.query(`SELECT key, name_ar FROM kpi_definitions WHERE id = ANY($1::uuid[]) AND NOT active ORDER BY name_ar`,
        [items.map((i: { kpiId: string }) => i.kpiId)])).rows;
      if (inactive.length) {
        throw new AppError('unprocessable', `مؤشرات غير مفعّلة: ${inactive.map((x) => x.name_ar).join('، ')} — فعّلها الأول من شاشة المؤشرات أو شيلها من القائمة`,
          { reason: 'kpi_inactive', keys: inactive.map((x) => x.key) });
      }
      const s = await createSet(q, a, { scopeType: 'position', jobTitle: null, positionKey: t.role_key, employeeId: null,
        name: str(b, 'name', { optional: true, min: 2, max: 80 }) ?? t.name, items }, { template: t.id });
      await q.query(`UPDATE kpi_templates SET applied_at = now(), applied_by = $2, applied_set_id = $3 WHERE id = $1`, [t.id, a.id, s.id]);
      return s;
    });
    return ok({ set }, 201);
  });
};
