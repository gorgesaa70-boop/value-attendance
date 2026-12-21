import { randomBytes } from 'node:crypto';
import { ok, type Module } from '../ctx.ts';
import { one } from '../db.ts';
import { AppError, forbidden, invalid, notFound } from '../http/errors.ts';
import { bool, date, num, obj, reqStr, str, time, uuid, isUuid } from '../http/validate.ts';
import { audit, authenticate, has, isOwnerOrAdminOfficer, requireOwnerOrAdminOfficer, requirePerm, notSettled } from '../auth/context.ts';
import { assertDelegable, assertNoLockout, assertNotOwnProfile } from '../auth/permission-admin.ts';
import { isRegistered } from '../lib/permission-registry.ts';
import { validateExitTiers } from '../lib/attendance-policy.ts';
import { validatePolygon } from '../lib/geo.ts';
import { mergeWifi, type OfficeAp, validateWifi } from '../lib/office-wifi.ts';
import { normalizeDdnsHost } from '../lib/office-ip.ts';

function dayDivisor(b: Record<string, unknown>) {
  if (b.dayDivisor === undefined) return undefined;
  if (b.dayDivisor !== 26 && b.dayDivisor !== 30) throw invalid('dayDivisor must be 26 or 30', { field: 'dayDivisor' });
  return b.dayDivisor;
}
function deductionMode(b: Record<string, unknown>) {
  if (b.deductionMode === undefined) return undefined;
  if (!['per_minute', 'tiers', 'hourly'].includes(b.deductionMode as string)) throw invalid('deductionMode must be per_minute, tiers or hourly', { field: 'deductionMode' });
  return b.deductionMode;
}
/** 0–6 tiers of { afterMinutes 1–600, amount 1–100000 }, distinct minutes. */
function tiers(b: Record<string, unknown>, field: string) {
  const v = b[field];
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.length > 6) throw invalid(`${field} must be a list of up to 6 tiers`, { field });
  const out = v.map((t: any) => {
    const m = Number(t?.afterMinutes), a = Number(t?.amount);
    if (!Number.isInteger(m) || m < 1 || m > 600 || !Number.isFinite(a) || a <= 0 || a > 100000) throw invalid(`${field}: minutes 1–600 and a positive amount`, { field });
    return { afterMinutes: m, amount: Math.round(a * 100) / 100 };
  }).sort((x, y) => x.afterMinutes - y.afterMinutes);
  if (new Set(out.map((t) => t.afterMinutes)).size !== out.length) throw invalid(`${field}: each tier needs different minutes`, { field });
  return out;
}

/** the company settings as any signed-in employee may read them: never the key that signs media links (with it, a
 *  link to anyone's photo / selfie could be made for any viewer) */
function publicSettings<T extends Record<string, unknown> | null>(row: T): T {
  if (!row) return row;
  const { media_secret: _hidden, ...rest } = row as Record<string, unknown>;
  return rest as T;
}

/** the GPS location policy fields (proposed 099) — changed only through PATCH /attendance/location-policy */
const LOCATION_LIMITS: [string, string, number, number][] = [
  ['locationMaxAccuracyM', 'location_max_accuracy_m', 10, 500], ['locationBoundaryToleranceM', 'location_boundary_tolerance_m', 0, 100],
  ['locationMaxAgeSeconds', 'location_max_age_seconds', 15, 900], ['locationMaxClockSkewS', 'location_max_clock_skew_s', 30, 600],
  ['locationMaxNetworkDelayS', 'location_max_network_delay_s', 10, 300]];
const LOCATION_POLICY_FIELDS = ['locationPolicyMode', 'locationRequireFixTime', ...LOCATION_LIMITS.map((x) => x[0])];
const locationPolicyOf = (s: Record<string, any>) => ({
  mode: s.location_policy_mode, maxAccuracyM: s.location_max_accuracy_m, boundaryToleranceM: s.location_boundary_tolerance_m,
  maxAgeSeconds: s.location_max_age_seconds, maxClockSkewSeconds: s.location_max_clock_skew_s,
  maxNetworkDelaySeconds: s.location_max_network_delay_s, requireFixTime: s.location_require_fix_time });

export const orgModule: Module = (r, { db }) => {
  // ---------------------------------------------------------------- departments
  r.get('/departments', async (req) => {
    await authenticate(db, req);
    const rows = await db.query(`
      SELECT d.*, (SELECT count(*)::int FROM employees e WHERE e.department_id = d.id AND e.status = 'active' AND ${notSettled('e')}) AS employee_count
        FROM departments d ORDER BY d.active DESC, d.name_ar`);
    return ok({ departments: rows.rows });
  });
  r.post('/departments', async (req) => {
    const a = await authenticate(db, req); requirePerm(a, 'org.manage');
    const b = obj(req.body);
    const d = await one(db, `INSERT INTO departments (name_ar, name_en) VALUES ($1,$2) RETURNING *`,
      [reqStr(b, 'nameAr', { min: 2, max: 80 }), str(b, 'nameEn', { optional: true, max: 80 }) ?? '']);
    await audit(db, a.id, 'department.create', 'department', d.id, undefined, d);
    return ok({ department: d }, 201);
  });
  r.patch('/departments/:id', async (req) => {
    const a = await authenticate(db, req); requirePerm(a, 'org.manage');
    if (!isUuid(req.params.id)) throw notFound();
    const b = obj(req.body);
    const before = await one(db, `SELECT * FROM departments WHERE id = $1`, [req.params.id]);
    if (!before) throw notFound();
    const d = await one(db, `UPDATE departments SET name_ar = $2, name_en = $3, active = $4 WHERE id = $1 RETURNING *`, [
      before.id, str(b, 'nameAr', { optional: true, min: 2, max: 80 }) ?? before.name_ar,
      str(b, 'nameEn', { optional: true, max: 80 }) ?? before.name_en, bool(b, 'active') ?? before.active]);
    await audit(db, a.id, 'department.update', 'department', d.id, before, d);
    return ok({ department: d });
  });

  // ---------------------------------------------------------------- teams
  r.get('/teams', async (req) => {
    const a = await authenticate(db, req);
    const rows = await db.query(`
      SELECT t.*, d.name_ar AS department_name, m.full_name AS manager_name,
             (SELECT count(*)::int FROM employees e WHERE e.team_id = t.id AND e.status = 'active' AND ${notSettled('e')}) AS member_count
        FROM teams t LEFT JOIN departments d ON d.id = t.department_id LEFT JOIN employees m ON m.id = t.manager_id
       ORDER BY t.active DESC, t.name`);
    // P-1 (owner decision 2026-11-26): every signed-in employee sees the team directory — team, department, manager's
    // name, member count. The ids an editor needs (department_id / manager_id) and the record dates go to org.manage only;
    // never a salary, contact detail or identifier of the manager or the members.
    if (has(a, 'org.manage')) return ok({ teams: rows.rows });
    return ok({ teams: rows.rows.map((t) => ({ id: t.id, name: t.name, active: t.active, department_name: t.department_name,
      manager_name: t.manager_name, member_count: t.member_count })) });
  });
  r.post('/teams', async (req) => {
    const a = await authenticate(db, req); requirePerm(a, 'org.manage');
    const b = obj(req.body);
    const t = await one(db, `INSERT INTO teams (name, department_id, manager_id) VALUES ($1,$2,$3) RETURNING *`,
      [reqStr(b, 'name', { min: 2, max: 80 }), uuid(b, 'departmentId', true) ?? null, uuid(b, 'managerId', true) ?? null]);
    await audit(db, a.id, 'team.create', 'team', t.id, undefined, t);
    return ok({ team: t }, 201);
  });
  r.patch('/teams/:id', async (req) => {
    const a = await authenticate(db, req); requirePerm(a, 'org.manage');
    if (!isUuid(req.params.id)) throw notFound();
    const b = obj(req.body);
    const before = await one(db, `SELECT * FROM teams WHERE id = $1`, [req.params.id]);
    if (!before) throw notFound();
    const t = await one(db, `UPDATE teams SET name = $2, department_id = $3, manager_id = $4, active = $5 WHERE id = $1 RETURNING *`, [
      before.id, str(b, 'name', { optional: true, min: 2, max: 80 }) ?? before.name,
      'departmentId' in b ? uuid(b, 'departmentId', true) ?? null : before.department_id,
      'managerId' in b ? uuid(b, 'managerId', true) ?? null : before.manager_id,
      bool(b, 'active') ?? before.active]);
    await audit(db, a.id, 'team.update', 'team', t.id, before, t);
    return ok({ team: t });
  });

  // ---------------------------------------------------------------- schedules
  r.get('/schedules', async (req) => {
    await authenticate(db, req);
    return ok({ schedules: (await db.query(`SELECT * FROM work_schedules ORDER BY is_default DESC, name`)).rows });
  });
  const scheduleBody = (b: Record<string, unknown>, before?: any) => {
    const weekend = b.weekendDays ?? before?.weekend_days ?? [5];
    if (!Array.isArray(weekend) || weekend.some((d) => !Number.isInteger(d) || d < 1 || d > 7) || weekend.length > 3) {
      throw invalid('weekendDays must be ISO weekdays 1–7 (max 3)', { field: 'weekendDays' });
    }
    return [
      str(b, 'name', { optional: !!before, min: 2, max: 60 }) ?? before?.name,
      time(b, 'startTime', !!before) ?? before?.start_time,
      time(b, 'endTime', !!before) ?? before?.end_time,
      num(b, 'lateGraceMinutes', { optional: true, int: true, min: 0, max: 240 }) ?? before?.late_grace_minutes ?? 15,
      num(b, 'earlyGraceMinutes', { optional: true, int: true, min: 0, max: 240 }) ?? before?.early_grace_minutes ?? 0,
      weekend,
      bool(b, 'overtimeEnabled') ?? before?.overtime_enabled ?? false,
      num(b, 'overtimeMinMinutes', { optional: true, int: true, min: 0, max: 600 }) ?? before?.overtime_min_minutes ?? 30,
    ];
  };
  r.post('/schedules', async (req) => {
    const a = await authenticate(db, req); requirePerm(a, 'attendance.config');
    const s = await one(db, `INSERT INTO work_schedules (name, start_time, end_time, late_grace_minutes, early_grace_minutes,
      weekend_days, overtime_enabled, overtime_min_minutes) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`, scheduleBody(obj(req.body)));
    await audit(db, a.id, 'schedule.create', 'schedule', s.id, undefined, s);
    return ok({ schedule: s }, 201);
  });
  r.patch('/schedules/:id', async (req) => {
    const a = await authenticate(db, req); requirePerm(a, 'attendance.config');
    if (!isUuid(req.params.id)) throw notFound();
    const before = await one(db, `SELECT * FROM work_schedules WHERE id = $1`, [req.params.id]);
    if (!before) throw notFound();
    // past attendance keeps its snapshot; only future days use the new values
    const s = await one(db, `UPDATE work_schedules SET name=$2, start_time=$3, end_time=$4, late_grace_minutes=$5,
      early_grace_minutes=$6, weekend_days=$7, overtime_enabled=$8, overtime_min_minutes=$9 WHERE id = $1 RETURNING *`,
      [before.id, ...scheduleBody(obj(req.body), before)]);
    await audit(db, a.id, 'schedule.update', 'schedule', s.id, before, s);
    return ok({ schedule: s });
  });

  // ---------------------------------------------------------------- holidays
  r.get('/holidays', async (req) => {
    await authenticate(db, req);
    const year = req.query.get('year');
    const rows = year && /^\d{4}$/.test(year)
      ? await db.query(`SELECT * FROM holidays WHERE extract(year FROM day) = $1 ORDER BY day`, [Number(year)])
      : await db.query(`SELECT * FROM holidays ORDER BY day DESC LIMIT 100`);
    return ok({ holidays: rows.rows });
  });
  r.post('/holidays', async (req) => {
    const a = await authenticate(db, req); requirePerm(a, 'attendance.config');
    const b = obj(req.body);
    const h = await one(db, `INSERT INTO holidays (day, name) VALUES ($1,$2) RETURNING *`, [date(b, 'day'), reqStr(b, 'name', { min: 2, max: 80 })]);
    await audit(db, a.id, 'holiday.create', 'holiday', h.id, undefined, h);
    return ok({ holiday: h }, 201);
  });
  r.delete('/holidays/:id', async (req) => {
    const a = await authenticate(db, req); requirePerm(a, 'attendance.config');
    if (!isUuid(req.params.id)) throw notFound();
    const h = await one(db, `DELETE FROM holidays WHERE id = $1 RETURNING *`, [req.params.id]);
    if (!h) throw notFound();
    await audit(db, a.id, 'holiday.delete', 'holiday', h.id, h, undefined);
    return ok({ ok: true });
  });

  // ---------------------------------------------------------------- work locations
  r.get('/work-locations', async (req) => {
    await authenticate(db, req);
    return ok({ locations: (await db.query(`SELECT * FROM work_locations ORDER BY active DESC, name`)).rows });
  });
  r.post('/work-locations', async (req) => {
    const a = await authenticate(db, req); requirePerm(a, 'attendance.config');
    const b = obj(req.body);
    // a single office (معلومات الشركة): adding when one exists is not allowed — edit it instead
    if (await one(db, `SELECT 1 FROM work_locations`)) throw new AppError('conflict', 'The office location already exists — edit it', { reason: 'office_exists' });
    const l = await one(db, `INSERT INTO work_locations (name, lat, lng, radius_m) VALUES ($1,$2,$3,$4) RETURNING *`, [
      reqStr(b, 'name', { min: 2, max: 80 }), num(b, 'lat', { min: -90, max: 90 }), num(b, 'lng', { min: -180, max: 180 }),
      num(b, 'radiusM', { int: true, min: 5, max: 5000 })]);
    await audit(db, a.id, 'location.create', 'work_location', l.id, undefined, l);
    return ok({ location: l }, 201);
  });
  r.patch('/work-locations/:id', async (req) => {
    const a = await authenticate(db, req); requirePerm(a, 'attendance.config');
    if (!isUuid(req.params.id)) throw notFound();
    const b = obj(req.body);
    const before = await one(db, `SELECT * FROM work_locations WHERE id = $1`, [req.params.id]);
    if (!before) throw notFound();
    // the office outline (proposed 099): validated here (3–100 points in order, no crossing, a sensible area); null =
    // back to the circle. Refused, not ignored, before 099 is installed. Never changed unless it is sent.
    let polygon: { set: boolean; value: unknown } = { set: false, value: null };
    if (b.polygon !== undefined) {
      if (!('polygon' in before)) throw new AppError('unprocessable', 'The office outline needs migration 099', { reason: 'not_installed' });
      // the outline decides who is «inside» once GPS is enforced: the same two approved roles as the policy itself
      await requireOwnerOrAdminOfficer(db, a);
      if (b.polygon === null) polygon = { set: true, value: null };
      else {
        const v = validatePolygon(b.polygon);
        if (!v.ok) throw invalid(v.error, { field: 'polygon', reason: v.reason });
        polygon = { set: true, value: v.vertices };
      }
    }
    // the office Wi-Fi (103): the access points that put a connected phone in this office — the same two roles
    let wifi: OfficeAp[] | null = null;
    if (b.wifi !== undefined) {
      if (!('wifi_networks' in before)) throw new AppError('unprocessable', 'The office Wi-Fi needs migration 103', { reason: 'not_installed' });
      await requireOwnerOrAdminOfficer(db, a);
      const v = validateWifi(b.wifi);
      if (!v.ok) throw invalid(v.error, { field: 'wifi' });
      // what was learnt about each access point (heard far from the office) stays, unless the admin trusts it again
      wifi = mergeWifi(before.wifi_networks, v.list);
    }
    // the office's dynamic-DNS name (136): the router keeps it pointing at the office's public address — a punch from that
    // address is on the office network (lib/office-ip.ts). '' / null = not used. The same two roles as the Wi-Fi.
    let ddns: { set: boolean; value: string | null } = { set: false, value: null };
    if (b.ddnsHost !== undefined) {
      if (!('ddns_host' in before)) throw new AppError('unprocessable', 'The office DDNS name needs migration 136', { reason: 'not_installed' });
      await requireOwnerOrAdminOfficer(db, a);
      if (b.ddnsHost === null || b.ddnsHost === '') ddns = { set: true, value: null };
      else {
        const h = normalizeDdnsHost(b.ddnsHost);
        if (!h) throw invalid('اسم الـ DDNS مش صحيح — اكتبه زي office.ddns.net', { field: 'ddnsHost' });
        ddns = { set: true, value: h };
      }
    }
    let l = await one(db, `UPDATE work_locations SET name=$2, lat=$3, lng=$4, radius_m=$5, active=$6 WHERE id = $1 RETURNING *`, [
      before.id, str(b, 'name', { optional: true, min: 2, max: 80 }) ?? before.name,
      num(b, 'lat', { optional: true, min: -90, max: 90 }) ?? before.lat, num(b, 'lng', { optional: true, min: -180, max: 180 }) ?? before.lng,
      num(b, 'radiusM', { optional: true, int: true, min: 5, max: 5000 }) ?? before.radius_m, bool(b, 'active') ?? before.active]);
    if (polygon.set) {
      l = await one(db, `UPDATE work_locations SET polygon = $2::jsonb, polygon_updated_at = now(), polygon_updated_by = $3 WHERE id = $1 RETURNING *`,
        [l.id, polygon.value === null ? null : JSON.stringify(polygon.value), a.id]);
    }
    if (wifi) l = await one(db, `UPDATE work_locations SET wifi_networks = $2::jsonb WHERE id = $1 RETURNING *`, [l.id, JSON.stringify(wifi)]);
    if (ddns.set) l = await one(db, `UPDATE work_locations SET ddns_host = $2 WHERE id = $1 RETURNING *`, [l.id, ddns.value]);
    await audit(db, a.id, 'location.update', 'work_location', l.id, before, l);
    return ok({ location: l });
  });

  // ---------------------------------------------------------------- settings
  r.get('/settings', async (req) => {
    await authenticate(db, req);
    return ok({ settings: publicSettings(await one(db, `SELECT * FROM company_settings`)) });
  });
  // ---------------------------------------------------------------- GPS location policy (proposed 099)
  // Read: whoever manages attendance or settings. Change: ONLY the owner or the administrative officer (approved
  // 2026-11-29) — server-side, by role key; settings.manage / attendance.config alone are not enough. Only the fields
  // sent change; the mode stays 'monitor' and «require fix time» stays off unless one of them sends otherwise.
  r.get('/attendance/location-policy', async (req) => {
    const a = await authenticate(db, req);
    if (!(await isOwnerOrAdminOfficer(db, a))) requirePerm(a, 'settings.manage', 'attendance.config');
    const s = await one(db, `SELECT * FROM company_settings`);
    if (!('location_policy_mode' in s)) return ok({ installed: false });
    return ok({ installed: true, canChange: await isOwnerOrAdminOfficer(db, a), policy: locationPolicyOf(s) });
  });
  r.patch('/attendance/location-policy', async (req) => {
    const a = await authenticate(db, req);
    await requireOwnerOrAdminOfficer(db, a);
    const b = obj(req.body);
    const before = await one(db, `SELECT * FROM company_settings`);
    if (!('location_policy_mode' in before)) throw new AppError('unprocessable', 'The location policy needs migration 099', { reason: 'not_installed' });
    if (!LOCATION_POLICY_FIELDS.some((f) => b[f] !== undefined)) throw invalid('Nothing to change', { field: 'locationPolicyMode' });
    const mode = b.locationPolicyMode === undefined ? before.location_policy_mode
      : b.locationPolicyMode === 'monitor' || b.locationPolicyMode === 'enforce' ? b.locationPolicyMode
      : (() => { throw invalid('locationPolicyMode: monitor or enforce', { field: 'locationPolicyMode' }); })();
    const next: Record<string, unknown> = { location_policy_mode: mode, location_require_fix_time: bool(b, 'locationRequireFixTime') ?? before.location_require_fix_time };
    for (const [f, col, min, max] of LOCATION_LIMITS) next[col] = num(b, f, { optional: true, int: true, min, max }) ?? before[col];
    const cols = Object.keys(next);
    const after = await one(db, `UPDATE company_settings SET ${cols.map((c, i) => `${c} = $${i + 1}`).join(', ')} RETURNING *`, cols.map((c) => next[c]));
    await audit(db, a.id, 'attendance.location_policy_update', 'settings', null, locationPolicyOf(before), locationPolicyOf(after));
    return ok({ policy: locationPolicyOf(after) });
  });

  r.patch('/settings', async (req) => {
    const a = await authenticate(db, req); requirePerm(a, 'settings.manage');
    const b = obj(req.body);
    const before = await one(db, `SELECT * FROM company_settings`);
    // 2026-11-26 attendance policies (proposed 094): the absence threshold and «شرائح خروج بدون إذن». Nothing here has a
    // default value: off / empty until the company sets them; refused (not silently ignored) before 094 is installed.
    // Validated before anything is written (a refused value changes no setting).
    let policy: { mode: string | null; hours: number | null; exitTiers: unknown; exitOn: boolean } | null = null;
    if (['absenceThresholdMode', 'absenceThresholdHours', 'unauthorizedExitTiers', 'unauthorizedExitDeduction'].some((f) => b[f] !== undefined)) {
      if (!('absence_threshold_mode' in before)) {
        throw new AppError('unprocessable', 'These attendance policies need migration 094', { reason: 'not_installed' });
      }
      const mode = b.absenceThresholdMode === undefined ? before.absence_threshold_mode
        : b.absenceThresholdMode === null || b.absenceThresholdMode === 'off' ? null
        : b.absenceThresholdMode === 'fixed_hours' || b.absenceThresholdMode === 'half_shift' ? b.absenceThresholdMode as string
        : (() => { throw invalid('absenceThresholdMode: off, fixed_hours or half_shift', { field: 'absenceThresholdMode' }); })();
      const hours = b.absenceThresholdHours === undefined ? before.absence_threshold_hours
        : b.absenceThresholdHours === null ? null : num(b, 'absenceThresholdHours', { min: 0.25, max: 24 })!;
      if (mode === 'fixed_hours' && (hours === null || hours === undefined)) {
        throw invalid('The fixed threshold needs its number of hours', { field: 'absenceThresholdHours' });
      }
      const exitTiers = b.unauthorizedExitTiers === undefined ? before.unauthorized_exit_tiers : validateExitTiers(b.unauthorizedExitTiers);
      const exitOn = bool(b, 'unauthorizedExitDeduction') ?? before.unauthorized_exit_deduction;
      // the deduction is switched on only with at least one enabled tier (never a deduction without configured amounts)
      if (exitOn && !(exitTiers as any[]).some((t) => t.enabled !== false)) {
        throw invalid('Add at least one enabled tier before switching the deduction on', { field: 'unauthorizedExitDeduction', reason: 'no_tiers' });
      }
      policy = { mode, hours: hours === null || hours === undefined ? null : Number(hours), exitTiers, exitOn };
    }
    // 104 — automatic check-out: on / off and how long after the shift end it keeps following (null = to the day's end).
    // Refused before 104 is installed (never silently ignored); validated before anything is written.
    let autoOut: { on: boolean; window: number | null } | null = null;
    if (b.autoCheckoutEnabled !== undefined || b.autoCheckoutWindowMinutes !== undefined) {
      if (!('auto_checkout_enabled' in before)) throw new AppError('unprocessable', 'Automatic check-out needs migration 104', { reason: 'not_installed' });
      const window = b.autoCheckoutWindowMinutes === undefined ? before.auto_checkout_window_minutes
        : b.autoCheckoutWindowMinutes === null ? null : num(b, 'autoCheckoutWindowMinutes', { int: true, min: 30, max: 1440 })!;
      autoOut = { on: bool(b, 'autoCheckoutEnabled') ?? before.auto_checkout_enabled, window: window === null || window === undefined ? null : Number(window) };
    }
    // the GPS location policy (proposed 099) is not a general setting: it has its own endpoint, open only to the owner
    // and the administrative officer (PATCH /attendance/location-policy) — refused here, never silently ignored
    if (LOCATION_POLICY_FIELDS.some((f) => b[f] !== undefined)) {
      throw new AppError('forbidden', 'The GPS location policy is changed from its own screen by the owner or the administrative officer',
        { reason: 'location_policy_endpoint' });
    }
    const lateRule = [
      num(b, 'lateFixedAfterMinutes', { optional: true, int: true, min: 0, max: 59 }) ?? before.late_fixed_after_minutes,
      num(b, 'lateFixedAmount', { optional: true, min: 0, max: 100000 }) ?? before.late_fixed_amount,
      num(b, 'lateHourAmount', { optional: true, min: 0, max: 100000 }) ?? before.late_hour_amount];
    const s = await one(db, `UPDATE company_settings SET company_name_ar=$1, company_name_en=$2, gps_required=$3,
      request_backdate_days=$4, break_minutes=$5, payroll_auto_deductions=$6, day_divisor=$7, deduction_mode=$8,
      late_tiers=$9::jsonb, early_tiers=$10::jsonb, absence_penalty_days=$11, allow_pin=$12, device_binding=$13,
      selfie_required=$14, selfie_retention_days=$15, checkin_reminder_minutes=$16, tracking_enabled=$17,
      tracking_interval_minutes=$18, tracking_stale_minutes=$19, away_margin_m=$20, updated_at = now() RETURNING *`, [
      str(b, 'companyNameAr', { optional: true, min: 2, max: 120 }) ?? before.company_name_ar,
      str(b, 'companyNameEn', { optional: true, min: 2, max: 120 }) ?? before.company_name_en,
      bool(b, 'gpsRequired') ?? before.gps_required,
      num(b, 'requestBackdateDays', { optional: true, int: true, min: 0, max: 365 }) ?? before.request_backdate_days,
      num(b, 'breakMinutes', { optional: true, int: true, min: 0, max: 240 }) ?? before.break_minutes,
      bool(b, 'payrollAutoDeductions') ?? before.payroll_auto_deductions,
      dayDivisor(b) ?? before.day_divisor,
      deductionMode(b) ?? before.deduction_mode,
      JSON.stringify(tiers(b, 'lateTiers') ?? before.late_tiers),
      JSON.stringify(tiers(b, 'earlyTiers') ?? before.early_tiers),
      num(b, 'absencePenaltyDays', { optional: true, min: 0, max: 5 }) ?? before.absence_penalty_days,
      bool(b, 'allowPin') ?? before.allow_pin,
      bool(b, 'deviceBinding') ?? before.device_binding,
      bool(b, 'selfieRequired') ?? before.selfie_required,
      num(b, 'selfieRetentionDays', { optional: true, int: true, min: 1, max: 365 }) ?? before.selfie_retention_days,
      num(b, 'checkinReminderMinutes', { optional: true, int: true, min: 0, max: 240 }) ?? before.checkin_reminder_minutes,
      bool(b, 'trackingEnabled') ?? before.tracking_enabled,
      num(b, 'trackingIntervalMinutes', { optional: true, int: true, min: 1, max: 30 }) ?? before.tracking_interval_minutes,
      num(b, 'trackingStaleMinutes', { optional: true, int: true, min: 0, max: 240 }) ?? before.tracking_stale_minutes,
      num(b, 'awayMarginM', { optional: true, int: true, min: 0, max: 5000 }) ?? before.away_margin_m]);
    // the company-wide phone lock switches every (non-owner) employee at once; HR fine-tunes per employee after
    if (typeof b.deviceBinding === 'boolean' && b.deviceBinding !== before.device_binding) {
      await db.query(`UPDATE employees SET device_lock = $1 WHERE role_key <> 'owner'`, [b.deviceBinding]);
    }
    if (typeof b.selfieRequired === 'boolean' && b.selfieRequired !== before.selfie_required) {
      await db.query(`UPDATE employees SET selfie_required = $1`, [b.selfieRequired]);
    }
    // simple lateness rule (late > N min → fixed amount; late ≥ 1 h → amount per hour)
    const s2 = await one(db, `UPDATE company_settings SET late_fixed_after_minutes = $1, late_fixed_amount = $2, late_hour_amount = $3,
        early_deduction = $4, weekend_absence_rule = $5 RETURNING *`,
      [...lateRule, bool(b, 'earlyDeduction') ?? before.early_deduction, bool(b, 'weekendAbsenceRule') ?? before.weekend_absence_rule]);
    let s3 = s2;
    if (policy) {
      s3 = await one(db, `UPDATE company_settings SET absence_threshold_mode = $1, absence_threshold_hours = $2,
          unauthorized_exit_tiers = $3::jsonb, unauthorized_exit_deduction = $4 RETURNING *`, [policy.mode, policy.hours, JSON.stringify(policy.exitTiers), policy.exitOn]);
    }
    if (autoOut) {
      s3 = await one(db, `UPDATE company_settings SET auto_checkout_enabled = $1, auto_checkout_window_minutes = $2 RETURNING *`, [autoOut.on, autoOut.window]);
    }
    await audit(db, a.id, 'settings.update', 'settings', null, publicSettings(before), publicSettings(s3));
    return ok({ settings: publicSettings(s3) });
  });

  // ---------------------------------------------------------------- roles & permissions
  r.get('/roles', async (req) => {
    const a = await authenticate(db, req);
    if (!['roles.manage', 'employee.manage', 'positions.manage', 'kpi.config'].some((p) => has(a, p))) throw forbidden();
    const roles = await db.query(`
      SELECT r.*, b.name_ar AS base_name_ar,
             COALESCE((SELECT array_agg(rp.perm_key ORDER BY rp.perm_key) FROM role_permissions rp WHERE rp.role_key = r.key), '{}') AS permissions,
             (SELECT count(*)::int FROM employees e WHERE e.status = 'active' AND ${notSettled('e')}
                AND COALESCE(e.position_key, e.role_key) = r.key) AS employee_count
        FROM roles r LEFT JOIN roles b ON b.key = r.base_key
       ORDER BY r.active DESC, COALESCE(b.rank, r.rank) DESC, r.builtin DESC, r.name_ar`);
    const perms = await db.query(`SELECT * FROM permissions ORDER BY key`);
    return ok({ roles: roles.rows, permissions: perms.rows, canEditPermissions: has(a, 'roles.manage'),
      canManagePositions: has(a, 'positions.manage') || has(a, 'roles.manage') });
  });

  /** Active positions for employee forms (any signed-in user with employee.manage sees all; others just names). */
  r.get('/positions', async (req) => {
    await authenticate(db, req);
    const rows = await db.query(`SELECT key, name_ar, name_en, description, base_key, builtin, COALESCE(base_key, key) AS system_role
                                   FROM roles WHERE active ORDER BY rank DESC, name_ar`);
    return ok({ positions: rows.rows });
  });

  /** New job position: follows one system role; starts with exactly that role's permissions (never more). */
  r.post('/roles', async (req) => {
    const a = await authenticate(db, req); requirePerm(a, 'positions.manage', 'roles.manage');
    const b = obj(req.body);
    const baseKey = reqStr(b, 'baseKey', { max: 40 });
    if (!['manager', 'hr_manager', 'accountant', 'sales_manager', 'sales_employee'].includes(baseKey)) throw invalid('Choose the system role this position follows', { field: 'baseKey' });
    if (['hr_manager', 'accountant'].includes(baseKey) && !has(a, 'roles.manage')) throw forbidden('Only the owner can create admin positions');
    const nameAr = reqStr(b, 'nameAr', { min: 2, max: 80 });
    const role = await db.tx(async (q) => {
      if (await one(q, `SELECT 1 FROM roles WHERE lower(name_ar) = lower($1)`, [nameAr])) throw invalid('A position with this name already exists', { field: 'nameAr' });
      const base = await one(q, `SELECT * FROM roles WHERE key = $1`, [baseKey]);
      const key = 'pos_' + randomBytes(5).toString('hex');
      const r2 = await one(q, `INSERT INTO roles (key, name_ar, name_en, rank, description, base_key, created_by)
                               VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`, [key, nameAr,
        str(b, 'nameEn', { optional: true, max: 80 }) || nameAr, base.rank - 1, str(b, 'description', { optional: true, max: 500 }) ?? '', baseKey, a.id]);
      await q.query(`INSERT INTO role_permissions (role_key, perm_key) SELECT $1, perm_key FROM role_permissions WHERE role_key = $2`, [key, baseKey]);
      await audit(q, a.id, 'position.create', 'role', key, undefined, r2);
      return r2;
    });
    return ok({ role }, 201);
  });

  r.patch('/roles/:key', async (req) => {
    const a = await authenticate(db, req); requirePerm(a, 'positions.manage', 'roles.manage');
    const b = obj(req.body);
    const before = await one(db, `SELECT * FROM roles WHERE key = $1`, [req.params.key]);
    if (!before) throw notFound();
    if (before.builtin && 'active' in b && b.active === false) throw forbidden('Built-in roles cannot be disabled');
    if (before.builtin && !has(a, 'roles.manage')) throw forbidden('Only the owner can rename built-in roles');
    const active = bool(b, 'active') ?? before.active;
    if (!active && before.active) {
      const n = await one(db, `SELECT count(*)::int AS n FROM employees WHERE status = 'active' AND position_key = $1`, [before.key]);
      if (n.n) throw invalid(`Move the ${n.n} employee(s) in this position first`, { field: 'active', employees: n.n });
    }
    const r2 = await one(db, `UPDATE roles SET name_ar = $2, name_en = $3, description = $4, active = $5 WHERE key = $1 RETURNING *`, [before.key,
      str(b, 'nameAr', { optional: true, min: 2, max: 80 }) ?? before.name_ar, str(b, 'nameEn', { optional: true, max: 80 }) ?? before.name_en,
      str(b, 'description', { optional: true, max: 500 }) ?? before.description, active]);
    await audit(db, a.id, 'position.update', 'role', before.key, before, r2);
    return ok({ role: r2 });
  });

  r.put('/roles/:key/permissions', async (req) => {
    const a = await authenticate(db, req); requirePerm(a, 'roles.manage');
    if (req.params.key === 'owner') throw forbidden('The owner role always has every permission');
    const b = obj(req.body);
    const list = b.permissions;
    if (!Array.isArray(list) || list.some((p) => typeof p !== 'string')) throw invalid('permissions must be a list', { field: 'permissions' });
    const known = new Set((await db.query(`SELECT key FROM permissions`)).rows.map((x) => x.key));
    for (const p of list) if (!known.has(p) || !isRegistered(p)) throw invalid(`Unknown permission ${p}`, { field: 'permissions' });
    if (req.params.key === 'sales_employee' && list.length) throw invalid('Sales employees are self-service only');
    await assertNotOwnProfile(db, a, req.params.key);
    await db.tx(async (q) => {
      const role = await one(q, `SELECT key FROM roles WHERE key = $1`, [req.params.key]);
      if (!role) throw notFound();
      const before = (await q.query(`SELECT perm_key FROM role_permissions WHERE role_key = $1 ORDER BY 1`, [role.key])).rows.map((x) => x.perm_key);
      // delegation: only what the administrator holds can be added or taken away
      const next = new Set(list as string[]);
      assertDelegable(a, [...[...next].filter((p) => !before.includes(p)), ...before.filter((p: string) => !next.has(p))]);
      await q.query(`DELETE FROM role_permissions WHERE role_key = $1`, [role.key]);
      for (const p of new Set(list as string[])) await q.query(`INSERT INTO role_permissions VALUES ($1,$2)`, [role.key, p]);
      await audit(q, a.id, 'role.permissions', 'role', role.key, before, [...new Set(list)].sort());
      await assertNoLockout(q);
    });
    return ok({ ok: true });
  });

  // ---------------------------------------------------------------- audit log
  r.get('/audit', async (req) => {
    const a = await authenticate(db, req); requirePerm(a, 'audit.read');
    const vals: unknown[] = []; const where: string[] = [];
    const entity = req.query.get('entity'); if (entity) { vals.push(entity); where.push(`l.entity = $${vals.length}`); }
    const entityId = req.query.get('entityId'); if (entityId) { vals.push(entityId); where.push(`l.entity_id = $${vals.length}`); }
    const limit = Math.min(Math.max(Math.trunc(Number(req.query.get('limit') ?? 100)) || 100, 1), 500);
    const rows = await db.query(`SELECT l.*, x.full_name AS actor_name FROM audit_log l LEFT JOIN employees x ON x.id = l.actor_id
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY l.id DESC LIMIT ${limit}`, vals);
    // salary values are visible only to salary readers
    const canSalary = has(a, 'employee.salary_read');
    // older «settings.update» rows still hold the media-link key: never shown (it is not usable alone any more either)
    const scrub = (v: any) => (v && typeof v === 'object' && 'media_secret' in v ? publicSettings(v) : v);
    return ok({ entries: rows.rows.map((e) => e.action === 'employee.salary_set' && !canSalary ? { ...e, before: null, after: null }
      : { ...e, before: scrub(e.before), after: scrub(e.after) }) });
  });
};
