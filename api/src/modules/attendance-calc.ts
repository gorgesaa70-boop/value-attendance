import type { Q } from '../db.ts';
import { one } from '../db.ts';
import { settledFromSql } from '../auth/context.ts';
import { daysInMonth, isoDow, local, timeToMinutes } from '../lib/time.ts';
import type { AbsencePolicy } from '../lib/attendance-policy.ts';
import { foreign } from '../split/outbox.ts';

export interface AttendanceRow {
  id: string; work_date: string; check_in_at: Date; check_out_at: Date | null;
  schedule_start: string; schedule_end: string; late_grace_minutes: number; early_grace_minutes: number;
  overtime_enabled: boolean; overtime_min_minutes: number; corrected: boolean; source: string;
  original_check_in_at: Date; original_check_out_at: Date | null; geofence_status: string;
}

export interface DayMetrics {
  lateMinutes: number; earlyMinutes: number; workedMinutes: number; overtimeMinutes: number;
  isLate: boolean; isEarly: boolean; missingCheckout: boolean;
}

/** Late/early are counted from the schedule start/end once they exceed the grace period. */
export function metrics(a: AttendanceRow, today: string): DayMetrics {
  const start = timeToMinutes(a.schedule_start), end = timeToMinutes(a.schedule_end);
  const inMin = local(new Date(a.check_in_at)).minutes;
  const lateRaw = Math.max(0, inMin - start);
  const late = lateRaw > a.late_grace_minutes ? lateRaw : 0;
  let early = 0, worked = 0, overtime = 0;
  const missing = !a.check_out_at && a.work_date < today;
  if (a.check_out_at) {
    const outLocal = local(new Date(a.check_out_at));
    // a check-out after local midnight counts as end-of-day + overflow
    const outMin = outLocal.date > a.work_date ? 24 * 60 + outLocal.minutes : outLocal.minutes;
    const earlyRaw = Math.max(0, end - outMin);
    early = earlyRaw > a.early_grace_minutes ? earlyRaw : 0;
    worked = Math.max(0, Math.round((new Date(a.check_out_at).getTime() - new Date(a.check_in_at).getTime()) / 60000));
    const extra = outMin - end;
    overtime = a.overtime_enabled && extra >= a.overtime_min_minutes ? extra : 0;
  }
  return { lateMinutes: late, earlyMinutes: early, workedMinutes: worked, overtimeMinutes: overtime,
    isLate: late > 0, isEarly: early > 0, missingCheckout: missing };
}

/** An approved permission (إذن ساعات) / visit (معاينة) of the day — an extension is a row of its own. */
export interface OutingSpan {
  day: string; kind: 'permission' | 'visit'; from_at: Date | string; expected_return_at: Date | string; returned_at: Date | string | null;
}

/**
 * The late minutes an approved permission / visit covers (2026-12-01). Out on an approved outing when the shift starts
 * = not late for that time:
 *  - a permission (إذن ساعات) covers from its start to its APPROVED return time — coming back after it is late for the
 *    minutes past it (an approved extension moves it);
 *  - a visit (معاينة) has no fixed return: it covers from its start until he is back (the return / the check-in).
 * Only the minutes between the shift start and the check-in are looked at; a time before the outing began stays late.
 * Pure — the month view, the boards, the reports and the payroll all use it.
 */
export function outingLateCover(checkInAt: Date | string, scheduleStart: string, workDate: string, outs: OutingSpan[]): number {
  const start = timeToMinutes(scheduleStart);
  const inMin = local(new Date(checkInAt)).minutes;
  if (inMin <= start || !outs.length) return 0;
  const min = (v: Date | string) => { const l = local(new Date(v)); return l.date < workDate ? 0 : l.date > workDate ? 24 * 60 : l.minutes; };
  const spans = outs
    .map((o) => [min(o.from_at), o.kind === 'visit' ? (o.returned_at ? Math.max(min(o.returned_at), 0) : inMin) : min(o.expected_return_at)] as const)
    .map(([f, t]) => [Math.max(f, start), Math.min(t, inMin)] as const)
    .filter(([f, t]) => t > f)
    .sort((x, y) => x[0] - y[0]);
  let covered = 0, curF = -1, curT = -1;
  for (const [f, t] of spans) {
    if (f > curT) { covered += curT - curF; curF = f; curT = t; } else curT = Math.max(curT, t);
  }
  covered += curT - curF;
  return Math.max(0, covered);
}

/** today, no check-in yet: out on an approved permission (before its return time) / a visit (not back yet) right now */
export function outingOpenAt(nowMin: number, workDate: string, outs: OutingSpan[]): boolean {
  const min = (v: Date | string) => { const l = local(new Date(v)); return l.date < workDate ? 0 : l.date > workDate ? 24 * 60 : l.minutes; };
  return outs.some((o) => min(o.from_at) <= nowMin && (o.kind === 'visit' ? !o.returned_at : nowMin < min(o.expected_return_at)));
}

export type DayStatus =
  | 'present' | 'absent' | 'weekend' | 'holiday' | 'approved_absence' | 'unpaid_absence'
  | 'mission' | 'before_joining' | 'future' | 'inactive'
  /** today, no check-in yet and the shift (start + grace) has not passed yet: not an absence (yet), not counted */
  | 'not_yet';

export interface DayEntry {
  date: string; status: DayStatus; holidayName?: string; absenceType?: string;
  attendance?: { id: string; checkIn: Date; checkOut: Date | null; corrected: boolean; hasSelfie: boolean } & DayMetrics;
  hourlyPermissionMinutes: number;
  /** late minutes covered by an approved permission / visit he was out on when the shift started (outingLateCover) */
  outingLateCoverMinutes?: number;
}

export interface MonthSummary {
  period: string; complete: boolean; throughDate: string | null;
  workingDays: number; attendedDays: number; absenceDays: number; approvedAbsenceDays: number;
  unapprovedAbsenceDays: number; unpaidAbsenceDays: number; missionDays: number;
  lateArrivals: number; lateMinutes: number; earlyDepartures: number; earlyMinutes: number;
  missingCheckouts: number; workedMinutes: number; overtimeMinutes: number;
  hourlyPermissions: number; hourlyPermissionMinutes: number; attendancePercent: number | null;
}

/**
 * Builds the day-by-day calendar for one employee and month from stored data only.
 * Working days are counted up to `today` (inclusive) so a running month is labelled incomplete.
 */
/** Everything computeMonth reads for one employee and month (fetched one employee at a time, or for many at once). */
export interface MonthData {
  emp: { joining_date: string; status: string; weekend_days: number[] | null; settled_from: string | null;
         /** 2026-12-03 — the days his sign-in was turned off («تعطيل تسجيل الدخول»): [from, to] Cairo dates, to null = still off */
         disabled?: [string, string | null][] | null;
         /** the employee's shift start 'HH:MM' and late grace (his own hours, else his / the default schedule) */
         start_time?: string | null; late_grace?: number | null } | null;
  att: (AttendanceRow & { has_selfie: boolean })[];
  hol: { day: string; name: string }[];
  abs: { start_date: string; end_date: string; absence_type: string }[];
  hourly: { day: string; duration_minutes: number }[];
  /** approved permissions / visits (outing_requests) of the month */
  outs?: OutingSpan[];
  weekendRule: boolean;
  /** the company's absence threshold (proposed 094) — informational here: it never changes a day's status (an absence is
   *  only ever what the employee registers and HR approves) */
  absencePolicy?: AbsencePolicy | null;
}

/** company_settings read schema-tolerantly: the 094 columns may not exist yet */
const CFG_SQL = `SELECT to_jsonb(s) AS j FROM company_settings s LIMIT 1`;
function cfgOf(rows: any[]): { weekendRule: boolean; absencePolicy: AbsencePolicy | null } {
  const j = rows[0]?.j ?? {};
  const mode = j.absence_threshold_mode === 'fixed_hours' || j.absence_threshold_mode === 'half_shift' ? j.absence_threshold_mode : null;
  return { weekendRule: j.weekend_absence_rule === true,
    absencePolicy: mode ? { mode, hours: j.absence_threshold_hours === null || j.absence_threshold_hours === undefined ? null : Number(j.absence_threshold_hours) } : null };
}

/**
 * 2026-12-03 (owner): while his sign-in is off he has no check-in / check-out, no absence and no salary for those days.
 * The periods come from the deactivate / activate audit entries (Cairo dates; the day it was turned off and the day it was
 * turned back on both count as off unless he has attendance that day). Turned off before this was audited: from the day
 * after his last attendance (no attendance at all — nothing is assumed).
 */
const DISABLED_SQL = (e: string) => `(
    SELECT COALESCE(jsonb_agg(jsonb_build_array(x.f, x.t) ORDER BY x.f), '[]'::jsonb) FROM (
      SELECT to_char((l.at AT TIME ZONE 'Africa/Cairo')::date, 'YYYY-MM-DD') AS f,
             to_char(((SELECT min(n.at) FROM audit_log n WHERE n.entity = 'employee' AND n.entity_id = l.entity_id
                         AND n.action = 'employee.activate' AND n.at > l.at) AT TIME ZONE 'Africa/Cairo')::date, 'YYYY-MM-DD') AS t
        FROM audit_log l WHERE l.entity = 'employee' AND l.entity_id = ${e}.id::text AND l.action = 'employee.deactivate'
      UNION ALL
      SELECT to_char((SELECT max(x2.work_date) + 1 FROM attendance x2 WHERE x2.employee_id = ${e}.id), 'YYYY-MM-DD'), NULL
       WHERE ${e}.status = 'inactive' AND EXISTS (SELECT 1 FROM attendance x3 WHERE x3.employee_id = ${e}.id) AND NOT EXISTS (SELECT 1 FROM audit_log l2 WHERE l2.entity = 'employee' AND l2.entity_id = ${e}.id::text
                                                      AND l2.action = 'employee.deactivate')
    ) x)`;

const EMP_MONTH_SQL = (where: string) => `
    SELECT e.id, e.joining_date, e.status, COALESCE(ws.weekend_days, dws.weekend_days) AS weekend_days,
           to_char(${settledFromSql('e')}, 'YYYY-MM-DD') AS settled_from,
           ${DISABLED_SQL('e')} AS disabled,
           to_char(COALESCE(e.work_start, ws.start_time, dws.start_time), 'HH24:MI') AS start_time,
           COALESCE(ws.late_grace_minutes, dws.late_grace_minutes, 0) AS late_grace
      FROM employees e
      LEFT JOIN work_schedules ws ON ws.id = e.schedule_id
      LEFT JOIN work_schedules dws ON dws.is_default
     WHERE ${where}`;

/** the approved permissions / visits of a period (an extension is its own row: its own start and return time) */
const OUTS_SQL = (where: string) => `
    SELECT employee_id, to_char(work_date, 'YYYY-MM-DD') AS day, kind, COALESCE(starts_at, requested_at) AS from_at,
           expected_return_at, returned_at
      FROM outing_requests WHERE ${where} AND status = 'approved' AND work_date BETWEEN $2 AND $3`;

/** the approved permissions / visits of some employees between two days (for the day views: today, the board, a range) */
export async function fetchOuts(q: Q, employeeIds: string[], from: string, to: string): Promise<(OutingSpan & { employee_id: string })[]> {
  if (!employeeIds.length) return [];
  return (await foreign(q).query(OUTS_SQL('employee_id = ANY($1::uuid[])'), [employeeIds, from, to])).rows;   // core (outing requests)
}

/** one day's metrics with the late minutes an approved permission / visit covers taken off (the month view's rule) */
export function metricsWithOutings(a: AttendanceRow, today: string, outs: OutingSpan[]): DayMetrics {
  const m = metrics(a, today);
  const cover = outingLateCover(a.check_in_at, a.schedule_start, String(a.work_date).slice(0, 10), outs);
  if (cover && m.isLate) {
    const left = Math.max(0, local(new Date(a.check_in_at)).minutes - timeToMinutes(a.schedule_start) - cover);
    m.lateMinutes = left > a.late_grace_minutes ? left : 0;
    m.isLate = m.lateMinutes > 0;
  }
  return m;
}

async function fetchMonth(q: Q, employeeId: string, period: string): Promise<MonthData> {
  const emp = await one(foreign(q), EMP_MONTH_SQL('e.id = $1'), [employeeId]);   // core (attendance, the file's audit)
  const days = daysInMonth(period);
  const first = days[0], last = days[days.length - 1];
  const [att, hol, abs, hourly, cfg, outs] = await Promise.all([
    foreign(q).query<AttendanceRow & { has_selfie: boolean }>(`SELECT a.*, EXISTS (SELECT 1 FROM attendance_selfies s WHERE s.attendance_id = a.id) AS has_selfie
                                FROM attendance a WHERE a.employee_id = $1 AND a.work_date BETWEEN $2 AND $3`, [employeeId, first, last]),
    foreign(q).query(`SELECT day, name FROM holidays WHERE day BETWEEN $1 AND $2`, [first, last]),
    foreign(q).query(`SELECT start_date, end_date, absence_type FROM requests
              WHERE employee_id = $1 AND type = 'full_day_absence' AND status = 'approved'
                AND start_date <= $3 AND end_date >= $2`, [employeeId, first, last]),
    foreign(q).query(`SELECT day, duration_minutes FROM requests
              WHERE employee_id = $1 AND type IN ('hourly_permission','short_leave','emergency_permission')
                AND status = 'approved' AND day BETWEEN $2 AND $3`, [employeeId, first, last]),
    q.query(CFG_SQL),
    foreign(q).query(OUTS_SQL('employee_id = $1'), [employeeId, first, last]),   // core (outing requests)
  ]);
  return { emp: emp ?? null, att: att.rows, hol: hol.rows, abs: abs.rows, hourly: hourly.rows, outs: outs.rows, ...cfgOf(cfg.rows) };
}

/**
 * The same reads as fetchMonth, for many employees in a fixed number of queries (no query per employee).
 * Rows are grouped per employee; the calculation (buildMonth) is the very same function.
 */
export async function fetchMonthMany(q: Q, employeeIds: string[], period: string): Promise<Map<string, MonthData>> {
  const days = daysInMonth(period);
  const first = days[0], last = days[days.length - 1];
  const [emps, att, hol, abs, hourly, cfg, outs] = await Promise.all([
    foreign(q).query(EMP_MONTH_SQL('e.id = ANY($1::uuid[])'), [employeeIds]),   // core (attendance, the file's audit)
    foreign(q).query(`SELECT a.*, EXISTS (SELECT 1 FROM attendance_selfies s WHERE s.attendance_id = a.id) AS has_selfie
               FROM attendance a WHERE a.employee_id = ANY($1::uuid[]) AND a.work_date BETWEEN $2 AND $3`, [employeeIds, first, last]),
    foreign(q).query(`SELECT day, name FROM holidays WHERE day BETWEEN $1 AND $2`, [first, last]),
    foreign(q).query(`SELECT employee_id, start_date, end_date, absence_type FROM requests
              WHERE employee_id = ANY($1::uuid[]) AND type = 'full_day_absence' AND status = 'approved'
                AND start_date <= $3 AND end_date >= $2`, [employeeIds, first, last]),
    foreign(q).query(`SELECT employee_id, day, duration_minutes FROM requests
              WHERE employee_id = ANY($1::uuid[]) AND type IN ('hourly_permission','short_leave','emergency_permission')
                AND status = 'approved' AND day BETWEEN $2 AND $3`, [employeeIds, first, last]),
    q.query(CFG_SQL),
    foreign(q).query(OUTS_SQL('employee_id = ANY($1::uuid[])'), [employeeIds, first, last]),   // core (outing requests)
  ]);
  const group = <T extends { employee_id: string }>(rows: T[]) => {
    const m = new Map<string, Omit<T, 'employee_id'>[]>();
    for (const r of rows) {
      const { employee_id, ...rest } = r;
      const list = m.get(employee_id) ?? [];
      list.push(rest); m.set(employee_id, list);
    }
    return m;
  };
  const attBy = group(att.rows), absBy = group(abs.rows), hourlyBy = group(hourly.rows), outsBy = group(outs.rows);
  const empBy = new Map(emps.rows.map((e) => { const { id, ...rest } = e; return [id as string, rest]; }));
  const { weekendRule, absencePolicy } = cfgOf(cfg.rows);
  const out = new Map<string, MonthData>();
  for (const id of employeeIds) {
    out.set(id, { emp: (empBy.get(id) as any) ?? null, att: (attBy.get(id) ?? []) as any, hol: hol.rows, abs: (absBy.get(id) ?? []) as any,
      hourly: (hourlyBy.get(id) ?? []) as any, outs: (outsBy.get(id) ?? []) as any, weekendRule, absencePolicy });
  }
  return out;
}

/**
 * Builds the day-by-day calendar for one employee and month from stored data only.
 * Working days are counted up to `today` (inclusive) so a running month is labelled incomplete.
 */
export async function computeMonth(q: Q, employeeId: string, period: string, today: string): Promise<{ days: DayEntry[]; summary: MonthSummary }> {
  return buildMonth(await fetchMonth(q, employeeId, period), period, today);
}

/** The month's calculation itself — pure, from the data fetched above. */
export function buildMonth(data: MonthData, period: string, now: string): { days: DayEntry[]; summary: MonthSummary } {
  const { emp } = data;
  // `now` is today's date, or 'YYYY-MM-DDTHH:MM' (nowKey) — then today does not become an absence before the shift
  // (start + grace) has passed
  const today = now.slice(0, 10);
  const nowMin = now.length >= 16 ? timeToMinutes(now.slice(11, 16)) : null;
  const shiftStarted = nowMin === null || !emp?.start_time || nowMin >= timeToMinutes(emp.start_time) + (emp.late_grace ?? 0);
  const days = daysInMonth(period);
  const last = days[days.length - 1];
  const att = { rows: data.att }, hol = { rows: data.hol }, abs = { rows: data.abs }, hourly = { rows: data.hourly };
  const weekendRule = data.weekendRule;
  const attBy = new Map(att.rows.map((a) => [a.work_date, a]));
  const holBy = new Map(hol.rows.map((h) => [h.day, h.name]));
  const hourlyBy = new Map<string, number>();
  for (const h of hourly.rows) hourlyBy.set(h.day, (hourlyBy.get(h.day) ?? 0) + h.duration_minutes);
  const outsBy = new Map<string, OutingSpan[]>();
  for (const o of data.outs ?? []) outsBy.set(o.day, [...(outsBy.get(o.day) ?? []), o]);
  const weekend: number[] = emp?.weekend_days ?? [5];

  const s: MonthSummary = {
    period, complete: last < today, throughDate: null, workingDays: 0, attendedDays: 0, absenceDays: 0,
    approvedAbsenceDays: 0, unapprovedAbsenceDays: 0, unpaidAbsenceDays: 0, missionDays: 0,
    lateArrivals: 0, lateMinutes: 0, earlyDepartures: 0, earlyMinutes: 0, missingCheckouts: 0,
    workedMinutes: 0, overtimeMinutes: 0, hourlyPermissions: 0, hourlyPermissionMinutes: 0, attendancePercent: null,
  };

  const out: DayEntry[] = [];
  for (const d of days) {
    const a = attBy.get(d);
    const entry: DayEntry = { date: d, status: 'absent', hourlyPermissionMinutes: hourlyBy.get(d) ?? 0 };
    const absence = abs.rows.find((x) => x.start_date <= d && x.end_date >= d);
    if (a) {
      const m = metrics(a, today);
      // out on an approved permission / visit when the shift started: not late for that time (outingLateCover)
      const cover = outingLateCover(a.check_in_at, a.schedule_start, d, outsBy.get(d) ?? []);
      if (cover) entry.outingLateCoverMinutes = cover;
      // an approved hourly permission (إذن ساعات) covers late arrival first — the same rule as the payroll
      if ((entry.hourlyPermissionMinutes || cover) && m.isLate) {
        const lateRaw = Math.max(0, local(new Date(a.check_in_at)).minutes - timeToMinutes(a.schedule_start) - cover);
        const left = Math.max(0, lateRaw - entry.hourlyPermissionMinutes);
        m.lateMinutes = left > a.late_grace_minutes ? left : 0;
        m.isLate = m.lateMinutes > 0;
      }
      entry.status = 'present';
      entry.attendance = { id: a.id, checkIn: a.check_in_at, checkOut: a.check_out_at, corrected: a.corrected, hasSelfie: (a as any).has_selfie === true, ...m };
    }
    if (d > today) entry.status = a ? entry.status : 'future';
    else if (emp && d < emp.joining_date) entry.status = 'before_joining';
    // «تم التصفيه»: from the day he was settled, a day without attendance is neither an absence nor a working day
    else if (emp?.settled_from && d >= emp.settled_from && !a) entry.status = 'inactive';
    // his sign-in turned off that day: neither an absence nor a working (paid) day
    else if (!a && (emp?.disabled ?? []).some(([f, t]) => d >= f && (t === null || d <= t))) entry.status = 'inactive';
    else if (holBy.has(d) && !a) { entry.status = 'holiday'; entry.holidayName = holBy.get(d); }
    else if (weekend.includes(isoDow(d)) && !a) entry.status = 'weekend';
    else if (!a && absence) {
      entry.absenceType = absence.absence_type;
      entry.status = absence.absence_type === 'mission' ? 'mission' : absence.absence_type === 'unpaid' ? 'unpaid_absence' : 'approved_absence';
    }
    else if (!a && d === today && !shiftStarted) entry.status = 'not_yet';
    // out on an approved permission / visit since before checking in: not an absence while it lasts
    else if (!a && d === today && nowMin !== null && outingOpenAt(nowMin, d, outsBy.get(d) ?? [])) entry.status = 'not_yet';
    out.push(entry);
  }

  // قاعدة الإجازة الأسبوعية: absent (no excuse) the working day before AND the working day after the weekly rest
  // (e.g. Thursday and Saturday) → the rest day(s) between them (Friday) become absence. One of them only, or both
  // attended → it stays a weekly rest.
  const sandwiched = new Set<string>();
  if (weekendRule) {
    for (let i = 0; i < out.length; i++) {
      if (out[i].status !== 'weekend') continue;
      let j = i;
      while (j + 1 < out.length && out[j + 1].status === 'weekend') j++;
      const before = out[i - 1], after = out[j + 1];
      if (before?.status === 'absent' && after?.status === 'absent') {
        for (let k = i; k <= j; k++) { out[k].status = 'absent'; sandwiched.add(out[k].date); }
      }
      i = j;
    }
  }

  for (const entry of out) {
    const d = entry.date;
    if (entry.hourlyPermissionMinutes) { s.hourlyPermissions++; s.hourlyPermissionMinutes += entry.hourlyPermissionMinutes; }
    const isWorkingDay = d <= today && !(emp && d < emp.joining_date) && entry.status !== 'inactive' && entry.status !== 'not_yet' && !holBy.has(d) && (!weekend.includes(isoDow(d)) || sandwiched.has(d));
    if (isWorkingDay) {
      s.workingDays++; s.throughDate = d;
      if (entry.status === 'present' || entry.status === 'mission') s.attendedDays++;
      if (entry.status === 'mission') s.missionDays++;
      if (entry.status === 'absent') { s.absenceDays++; s.unapprovedAbsenceDays++; }
      if (entry.status === 'approved_absence') { s.absenceDays++; s.approvedAbsenceDays++; }
      if (entry.status === 'unpaid_absence') { s.absenceDays++; s.approvedAbsenceDays++; s.unpaidAbsenceDays++; }
    }
    if (entry.attendance) {
      const m = entry.attendance;
      if (m.isLate) { s.lateArrivals++; s.lateMinutes += m.lateMinutes; }
      if (m.isEarly) { s.earlyDepartures++; s.earlyMinutes += m.earlyMinutes; }
      if (m.missingCheckout) s.missingCheckouts++;
      s.workedMinutes += m.workedMinutes; s.overtimeMinutes += m.overtimeMinutes;
    }
  }
  s.attendancePercent = s.workingDays ? Math.round((s.attendedDays / s.workingDays) * 1000) / 10 : null;
  return { days: out, summary: s };
}
