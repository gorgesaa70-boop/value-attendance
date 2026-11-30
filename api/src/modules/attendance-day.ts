import type { Q } from '../db.ts';
import { notSettled } from '../auth/context.ts';
import { buildMonth, fetchMonthMany, type DayStatus } from './attendance-calc.ts';

/**
 * ONE definition of "late", "absent", "on leave" for a day — the same calculation as the monthly attendance report
 * and the payroll (attendance-calc.ts buildMonth), so the dashboards, the today list, the reports and their counts
 * agree. It takes into account: the employee's schedule (weekly rest days), official holidays, approved full-day
 * leave and missions, approved hourly permissions (which cover a late arrival first), the grace period, the joining
 * date, the «تم التصفيه» date and the weekly-rest rule — all on the Cairo calendar date.
 *
 * Today, a working day with no check-in is «not yet» (not_yet) until the shift start + grace has passed, then an
 * absence — when `today` carries the time (nowKey). A day with a check-in is attended even on a rest day or a holiday.
 */
export type DayClass = 'present' | 'late' | 'absent' | 'not_yet' | 'on_leave' | 'mission' | 'weekend' | 'holiday' | 'not_counted';

export interface DayClassification {
  employeeId: string;
  status: DayClass;
  /** the report's own status for the day */
  reportStatus: DayStatus;
  lateMinutes: number;
}

export function classOf(status: DayStatus, isLate: boolean): DayClass {
  switch (status) {
    case 'present': return isLate ? 'late' : 'present';
    case 'mission': return 'mission';
    case 'approved_absence': case 'unpaid_absence': return 'on_leave';
    case 'weekend': return 'weekend';
    case 'holiday': return 'holiday';
    case 'absent': return 'absent';
    case 'not_yet': return 'not_yet';
    default: return 'not_counted'; // before joining, after «تم التصفيه», a future day
  }
}

/** Classifies one Cairo date for the given employees (any number, a fixed number of queries). */
export async function classifyDay(q: Q, employeeIds: string[], date: string, today: string): Promise<Map<string, DayClassification>> {
  const out = new Map<string, DayClassification>();
  if (!employeeIds.length) return out;
  const period = date.slice(0, 7);
  const data = await fetchMonthMany(q, employeeIds, period);
  for (const id of employeeIds) {
    const d = data.get(id);
    if (!d) continue;
    const day = buildMonth(d, period, today).days.find((x) => x.date === date);
    if (!day) continue;
    const late = day.attendance?.isLate === true;
    out.set(id, { employeeId: id, status: classOf(day.status, late), reportStatus: day.status, lateMinutes: late ? day.attendance!.lateMinutes : 0 });
  }
  return out;
}

export interface DayBoardRow { id: string; full_name: string; status: DayClass; lateMinutes: number }

/**
 * The people a day board counts (active, uses attendance, not settled; within `scope` when given) and their class.
 * counts.* are exactly the lengths of the corresponding lists: a dashboard number always equals its list.
 */
export async function dayBoard(q: Q, date: string, today: string, scope: string[] | null = null) {
  const people = await q.query<{ id: string; full_name: string }>(`
    SELECT e.id, e.full_name FROM employees e
     WHERE e.status = 'active' AND NOT e.attendance_exempt AND ${notSettled('e')} AND ($1::uuid[] IS NULL OR e.id = ANY($1::uuid[]))
     ORDER BY e.full_name`, [scope]);
  const cls = await classifyDay(q, people.rows.map((p) => p.id), date, today);
  const rows: DayBoardRow[] = people.rows.map((p) => ({ id: p.id, full_name: p.full_name,
    status: cls.get(p.id)?.status ?? 'not_counted', lateMinutes: cls.get(p.id)?.lateMinutes ?? 0 }));
  const count = (s: DayClass) => rows.filter((r) => r.status === s).length;
  return {
    rows,
    counts: { active: rows.length, present: count('present') + count('late'), late: count('late'), absent: count('absent'), notYet: count('not_yet'),
      onLeave: count('on_leave'), mission: count('mission'), weekend: count('weekend'), holiday: count('holiday') },
  };
}

export interface RangeRow { date: string; employeeId: string; status: DayClass; lateMinutes: number }

/**
 * The same classification for every Cairo date of [from, to] (≤ 4 months), for the people a day board counts. Used by
 * the charts and the monthly figures, so «late this month», the late chart and today's tile all come from one
 * calculation. Fixed number of queries per month touched.
 */
export async function rangeBoard(q: Q, from: string, to: string, today: string, scope: string[] | null = null): Promise<RangeRow[]> {
  const people = await q.query<{ id: string }>(`
    SELECT e.id FROM employees e
     WHERE e.status = 'active' AND NOT e.attendance_exempt AND ${notSettled('e')} AND ($1::uuid[] IS NULL OR e.id = ANY($1::uuid[]))`, [scope]);
  const ids = people.rows.map((p) => p.id);
  const out: RangeRow[] = [];
  if (!ids.length || from > to) return out;
  const periods: string[] = [];
  for (let p = from.slice(0, 7); p <= to.slice(0, 7);) {
    periods.push(p);
    const [y, m] = p.split('-').map(Number);
    p = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
    if (periods.length > 5) break;
  }
  for (const period of periods) {
    const data = await fetchMonthMany(q, ids, period);
    for (const id of ids) {
      const d = data.get(id);
      if (!d) continue;
      for (const day of buildMonth(d, period, today).days) {
        if (day.date < from || day.date > to) continue;
        const late = day.attendance?.isLate === true;
        out.push({ date: day.date, employeeId: id, status: classOf(day.status, late), lateMinutes: late ? day.attendance!.lateMinutes : 0 });
      }
    }
  }
  return out;
}

/** per-date counts of a range: present (in the office, late included), late, absent */
export function countsByDate(rows: RangeRow[]): Map<string, { present: number; late: number; absent: number }> {
  const m = new Map<string, { present: number; late: number; absent: number }>();
  for (const r of rows) {
    const c = m.get(r.date) ?? { present: 0, late: 0, absent: 0 };
    if (r.status === 'present' || r.status === 'late') c.present++;
    if (r.status === 'late') c.late++;
    if (r.status === 'absent') c.absent++;
    m.set(r.date, c);
  }
  return m;
}
