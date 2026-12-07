import { walletSweep } from './wallet.ts';
import { ok, type Module } from '../ctx.ts';
import { assignWaiting } from './lead_routing.ts';
import { one, type Q } from '../db.ts';
import { conflict, invalid, notFound } from '../http/errors.ts';
import { isUuid, num, obj } from '../http/validate.ts';
import { audit, authenticate, can, notSettled, readableIds, requireCan, requirePerm } from '../auth/context.ts';
import { local, timeToMinutes, actionTime } from '../lib/time.ts';
import { punchRefusalOf } from './attendance.ts';
import { appUserAgent, appVersionOf, isBrowserRequest, notAPhone } from '../lib/client-platform.ts';
import { activeOffices } from './attendance-location.ts';
import { officePolygon, trackingPlace } from '../lib/geo.ts';
import { decide, evidenceOf, strongOutside, PENDING_MAX_MIN, type Evidence } from '../lib/tracking-confidence.ts';
import { agoSec, atEcho, attendanceState, departureAuthorized, lockExitEpisodes, openExitEpisode, departureProof, wifiFirstDeparture, wifiRingSide, WIFI_DEPARTURE_RUN_MAX_MIN, ECHO_RADIUS_M, gnssFixOf, officeEchoes, markFarSeen, scanReportOf, officeWifiPresence, parseSeen, trustedBssids, WIFI_MAX_AGE_S, wifiDisagreement, wifiSide } from '../lib/office-wifi.ts';
import { boardInside, isWeakFix, neverPingedDue, silentCause, SILENT_CAUSE_AR, WEAK_GPS_M, weakStreakDue, type SilentCause } from '../lib/tracking-health.ts';
import { generalManagerOf, holdersOf, notify } from './notify.ts';
import { WORK_TRACKING_SQL } from './employees.ts';
import { pushTo, type PushResult } from '../lib/fcm.ts';
import { leadsSweep } from './leads.ts';
import { leadsAutoReassign } from './leads2.ts';
import { activeOuting, markReturned } from './outings.ts';
import { shiftEligibility } from '../lib/attendance-policy.ts';
import { available, dayShifts } from './presence.ts';
import { closeEndedShifts, closeIncident, openIncident } from './exit-incidents.ts';

/** Who hears about an employee: HR/owner (attendance.read_all) + the employee's sales manager(s). */
async function watchersOf(q: Q, employeeId: string, now: Date = new Date()): Promise<string[]> {
  const all = await holdersOf(q, 'attendance.read_all', [employeeId]);
  // a sales manager on approved leave / recorded absence today hears nothing about his team (HR and the owner still do);
  // he is back in the list as soon as he is back at work
  const managers = await available(q, await directManagersOf(q, employeeId), now);
  return [...new Set([...all, ...managers])];
}

/** the employee's own managers: his team's manager and his sales manager (active) */
async function directManagersOf(q: Q, employeeId: string): Promise<string[]> {
  return (await q.query<{ id: string }>(`
    SELECT DISTINCT x.id FROM employees e
      LEFT JOIN teams t ON t.id = e.team_id
      JOIN employees x ON x.id IN (t.manager_id, e.sales_manager_id)
     WHERE e.id = $1 AND x.id <> $1 AND x.status = 'active' AND ${notSettled('x')}`, [employeeId])).rows.map((r) => r.id);
}

/**
 * Why an employee's locations stopped (or never started), from what the server already keeps: his signed-in Android
 * phones with the app (push tokens) and whether one of them talked to the server in the last [staleMin] minutes.
 */
async function silentCauseOf(q: Q, employeeId: string, now: Date, staleMin: number): Promise<SilentCause> {
  const r = await one(q, `
    SELECT count(DISTINCT COALESCE(s.device_id, s.id::text))::int AS phones,
           COALESCE(bool_or(s.last_seen_at > $2::timestamptz - make_interval(mins => $3)), false) AS seen
      FROM sessions s JOIN push_tokens p ON p.session_id = s.id AND p.platform = 'android'
     WHERE s.employee_id = $1 AND s.revoked_at IS NULL AND s.expires_at > $2`, [employeeId, now, staleMin]);
  return silentCause({ androidPhones: r?.phones ?? 0, androidSeenRecently: r?.seen === true });
}

async function tellWatchers(q: Q, employeeId: string, type: string, title: string, body: string, dedupeKey: string, now: Date = new Date()) {
  for (const to of await watchersOf(q, employeeId, now)) {
    await notify(q, { to, type, title, body, entity: 'employee', entityId: employeeId, dedupeKey });
  }
}

/**
 * Who hears a confirmed unauthorized exit (besides the employee): his general manager, the administrative officer(s),
 * and those who already followed him (HR / owner / his sales manager). Resolved from the RBAC data, never by guessing:
 *  - the general manager = employees.general_manager_id; when none is set, whoever holds the «manager» (المدير) role
 *    or a position based on it
 *  - the administrative officer = the «مسؤول إداري» position (key admin_officer, or the position named so)
 * One person once (several roles → one notification; his phones each get it once: tokens are unique).
 */
export async function exitRecipients(q: Q, employeeId: string, now: Date = new Date()): Promise<string[]> {
  const gm = await generalManagerOf(q, employeeId);
  const roles = await q.query<{ id: string }>(`
    SELECT e.id FROM employees e JOIN roles r ON r.key = COALESCE(e.position_key, e.role_key)
     WHERE e.status = 'active' AND ${notSettled('e')} AND e.id <> $1
       AND ((r.key = 'admin_officer' OR r.name_ar = 'مسؤول إداري')
            OR ($2::uuid IS NULL AND (r.key = 'manager' OR r.base_key = 'manager')))`, [employeeId, gm]);
  return [...new Set([...(gm ? [gm] : []), ...roles.rows.map((x) => x.id), ...await watchersOf(q, employeeId, now)])];
}

/**
 * The employee-side conditions of the alarm (the shift, the office and the permission are checked on each ping):
 * the company follow-up is on, «تتبع أثناء العمل» is on for him, and he has «حضور وانصراف».
 */
export async function trackingEligibility(q: Q, employeeId: string, now?: Date, opts: { ignoreAttendance?: boolean } = {}): Promise<{ on: boolean; reason: string | null; endsInMinutes?: number | null; startsInMinutes?: number | null; afterShift?: boolean; shiftEndsInMinutes?: number | null }> {
  const r = await one(q, `
    SELECT s.tracking_enabled AS company, ${WORK_TRACKING_SQL('e')} AS employee, NOT e.attendance_exempt AS attendance
      FROM employees e CROSS JOIN company_settings s WHERE e.id = $1`, [employeeId]);
  const reason = !r ? 'no_employee' : !r.company ? 'company_off' : !r.employee ? 'employee_off' : !r.attendance ? 'no_attendance' : null;
  if (reason || !now) return { on: reason === null, reason };
  // shift-based (2026-11-26): only inside his scheduled shift on a working day, between check-in and check-out, never on
  // an approved leave / absence or a holiday — the server decides, the app only follows its answer
  const sh = await shiftOf(q, employeeId, now, opts.ignoreAttendance === true);
  return { on: sh.eligible, reason: sh.reason, endsInMinutes: sh.endsInMinutes, startsInMinutes: sh.startsInMinutes ?? null,
    // minutes to the shift end (0 once past it, in the automatic check-out's follow-up)
    afterShift: (sh as { afterShift?: boolean }).afterShift === true,
    shiftEndsInMinutes: !sh.eligible ? null : (sh as { afterShift?: boolean }).afterShift === true ? 0 : sh.endsInMinutes };
}

/**
 * The employee's eligible working period right now: that day's SAVED schedule snapshot once he checked in (his current
 * schedule before), holiday, weekend, approved full-day leave, check-in / check-out.
 */
export async function shiftOf(q: Q, employeeId: string, now: Date, ignoreAttendance = false) {
  const l = local(now);
  const d = (await dayShifts(q, [employeeId], l.date)).get(employeeId);
  if (!d) return { eligible: false, reason: 'no_employee' as const, endsInMinutes: null, startsInMinutes: undefined };
  return shiftEligibility({ nowMinutes: l.minutes, isoDow: l.isoDow, weekendDays: d.weekendDays, holiday: d.holiday,
    onLeave: d.onLeave, shiftStart: d.start, shiftEnd: d.end,
    checkedIn: ignoreAttendance || !!d.attendance, checkedOut: !ignoreAttendance && !!d.attendance?.checkOutAt,
    afterShiftMinutes: await autoCheckoutWindow(q) });
}

/** 104 — the automatic check-out's follow-up after the shift (minutes; Infinity = to the day's end), null = off */
export async function autoCheckoutWindow(q: Q): Promise<number | null> {
  const s = await one(q, `SELECT * FROM company_settings`);
  if (!s || s.auto_checkout_enabled !== true) return null;
  return s.auto_checkout_window_minutes === null || s.auto_checkout_window_minutes === undefined ? Infinity : Number(s.auto_checkout_window_minutes);
}

/** a short, location-free summary of what the pushes did (for the audit log) */
type PushSum = { fcm: { devices: number; sent: number; failed: number; removed: number }; web: { devices: number; sent: number; failed: number; removed: number }; duplicates: number; fcmOff: boolean };
const pushSum = (rs: (PushResult | null)[]) => rs.reduce<PushSum>((t, x) => {
  if (!x) { t.duplicates++; return t; }
  t.fcm.devices += x.fcm.devices; t.fcm.sent += x.fcm.sent; t.fcm.failed += x.fcm.failed; t.fcm.removed += x.fcm.removed;
  t.web.devices += x.web.devices; t.web.sent += x.web.sent; t.web.failed += x.web.failed; t.web.removed += x.web.removed;
  if (x.fcm.off) t.fcmOff = true;
  return t;
}, { fcm: { devices: 0, sent: 0, failed: 0, removed: 0 }, web: { devices: 0, sent: 0, failed: 0, removed: 0 }, duplicates: 0, fcmOff: false });

const SWEEP_EVERY_MS = 60 * 1000;

/**
 * Reminders and alerts: runs at most once a minute — called every minute by the owner's Google Apps Script
 * (POST /backup/sweep) and also triggered by normal traffic — tracking pings during shifts and managers opening boards.
 */
export async function sweep(q: Q, now: Date) {
  const claimed = await one(q, `
    UPDATE company_settings SET last_sweep_at = $1
     WHERE last_sweep_at IS NULL OR last_sweep_at < $1::timestamptz - make_interval(secs => $2)
     RETURNING checkin_reminder_minutes, tracking_enabled, tracking_stale_minutes, tracking_interval_minutes`, [now, SWEEP_EVERY_MS / 1000]);
  if (!claimed) return;
  // abandoned staged uploads (employee never created) are discarded after a day
  await q.query(`DELETE FROM employee_documents WHERE employee_id IS NULL AND created_at < $1::timestamptz - interval '1 day'`, [now]);
  // the leads' follow-ups, leads nobody acted on, tasks — every day (holidays too)
  await leadsSweep(q, now);
  await leadsAutoReassign(q, now);
  // a new lead that found no salesman online → the first chosen one who comes online
  await assignWaiting(q, now);
  // unauthorized-exit incidents still open when the scheduled shift ended are closed at the shift end
  await closeEndedShifts(q, now);
  // المحفظة الداخلية: due-date reminders (holidays too) — never allowed to stop the attendance reminders below
  await walletSweep(q, now).catch(() => { /* the next minute tries again */ });
  const l = local(now);
  if (await one(q, `SELECT 1 FROM holidays WHERE day = $1`, [l.date])) return;
  const rows = await q.query(`
    SELECT e.id, e.full_name, COALESCE(e.work_start, ws.start_time) AS start_time, COALESCE(e.work_end, ws.end_time) AS end_time, ws.weekend_days,
           a.id AS att_id, a.check_in_at, a.check_out_at, a.schedule_start::text AS snap_start, a.schedule_end::text AS snap_end,
           EXISTS (SELECT 1 FROM requests r WHERE r.employee_id = e.id AND r.status = 'approved'
                     AND r.type = 'full_day_absence' AND r.start_date <= $1 AND r.end_date >= $1) AS on_leave,
           EXISTS (SELECT 1 FROM attendance_breaks b WHERE b.attendance_id = a.id AND b.ended_at IS NULL) AS on_break,
           -- out on an approved permission (before its return time) / a visit (not back yet) right now
           EXISTS (SELECT 1 FROM outing_requests o WHERE o.employee_id = e.id AND o.work_date = $1 AND o.status = 'approved'
                     AND o.returned_at IS NULL AND COALESCE(o.starts_at, o.requested_at) <= $2
                     AND (o.kind = 'visit' OR o.expected_return_at > $2)) AS on_outing,
           (SELECT max(ts.last_ping_at) FROM tracking_state ts WHERE ts.employee_id = e.id AND ts.work_date = $1) AS last_ping_at,
           (SELECT ts.accuracy_m FROM tracking_state ts WHERE ts.employee_id = e.id AND ts.work_date = $1
             ORDER BY ts.last_ping_at DESC LIMIT 1) AS last_acc,
           ${WORK_TRACKING_SQL('e')} AS work_tracking
      FROM employees e
      JOIN work_schedules ws ON ws.id = COALESCE(e.schedule_id, (SELECT id FROM work_schedules WHERE is_default))
      LEFT JOIN attendance a ON a.employee_id = e.id AND a.work_date = $1
     WHERE e.status = 'active' AND NOT e.attendance_exempt AND ${notSettled('e')} AND e.joining_date <= $1`, [l.date, now]);
  // approved permission / visit whose return time passed: ring the employee and the approvers once
  const overdue = await q.query(`
    SELECT o.*, e.full_name FROM outing_requests o JOIN employees e ON e.id = o.employee_id
      LEFT JOIN attendance t ON t.employee_id = o.employee_id AND t.work_date = o.work_date
     WHERE (t.id IS NULL OR t.check_out_at IS NULL) AND o.work_date = $1 AND o.status = 'approved' AND o.returned_at IS NULL AND o.overdue_alerted_at IS NULL
       AND o.expected_return_at < $2 FOR UPDATE OF o`, [l.date, now]);
  for (const o of overdue.rows) {
    await q.query(`UPDATE outing_requests SET overdue_alerted_at = $2 WHERE id = $1`, [o.id, now]);
    await notify(q, { to: o.employee_id, type: 'outing_overdue', title: 'ميعاد رجوعك عدّى ⏰',
      body: 'سجّل رجوعك، أو اطلب تمديد، أو قدّم طلب جديد.', entity: 'outing_request', entityId: o.id, dedupeKey: `outing:${o.id}:overdue` });
    await tellWatchers(q, o.employee_id, 'outing_overdue_watch', `${o.full_name} لسه مرجعش`,
      `ميعاد الرجوع المعتمد عدّى.`, `outing:${o.id}:overdue_watch`, now);
  }

  const remind = claimed.checkin_reminder_minutes;
  for (const r of rows.rows) {
    if (r.on_leave || (r.weekend_days as number[]).includes(l.isoDow)) continue;
    const start = timeToMinutes(r.start_time), end = timeToMinutes(r.end_time);
    // out on an approved permission / visit since before checking in: no «didn't check in» reminder while it lasts
    if (remind > 0 && !r.att_id && !r.on_outing && l.minutes >= start + remind && l.minutes < end) {
      await notify(q, { to: r.id, type: 'checkin_reminder', title: 'سجّلت حضورك النهارده؟ ⏰', body: 'لسه مسجلتش حضور.',
        dedupeKey: `checkin_reminder:${l.date}` });
      await tellWatchers(q, r.id, 'not_checked_in', `${r.full_name} لسه مسجلش حضور`, `عدّى ${remind} دقيقة على ميعاد الحضور.`,
        `not_checked_in:${r.id}:${l.date}`, now);
    }
    if (remind > 0 && r.att_id && !r.check_out_at && !r.on_break && l.minutes >= end + remind) {
      await notify(q, { to: r.id, type: 'checkout_reminder', title: 'متنساش تسجّل انصراف 👋', body: 'ميعاد الانصراف عدّى.',
        dedupeKey: `checkout_reminder:${l.date}` });
      await tellWatchers(q, r.id, 'not_checked_out', `${r.full_name} مسجلش انصراف`, 'ميعاد الانصراف عدّى ولسه مسجلش.',
        `not_checked_out:${r.id}:${l.date}`, now);
    }
    const stale = claimed.tracking_stale_minutes;
    // the follow-up's own alerts run only inside the scheduled shift (after it ends nobody is followed)
    // (once checked in: that day's saved schedule snapshot decides, like /tracking/ping)
    const inShift = r.snap_start
      ? l.minutes >= timeToMinutes(r.snap_start) && l.minutes < timeToMinutes(r.snap_end)
      : l.minutes >= start && l.minutes < end;
    if (claimed.tracking_enabled && r.work_tracking && inShift && stale > 0 && r.att_id && r.check_in_at && !r.check_out_at) {
      const last = r.last_ping_at ? new Date(r.last_ping_at).getTime() : null;
      const silentMin = last === null ? null : Math.floor((now.getTime() - last) / 60000);
      if (silentMin !== null && silentMin >= stale) {
        const why = SILENT_CAUSE_AR[await silentCauseOf(q, r.id, now, stale)];
        await tellWatchers(q, r.id, 'tracking_stopped', `التتبع وقف عند ${r.full_name}`,
          `آخر موقع من ${silentMin} دقيقة — ${why}.`, `tracking_stopped:${r.id}:${l.date}:${Math.floor(last! / 3_600_000)}`, now);
      } else if (last === null && neverPingedDue(new Date(r.check_in_at), now, stale)) {
        // T2: checked in and not ONE location since — the watchers are told too (before, only his own phone rang);
        // one notification per person per day (the dedupe key), a later silence after pings resume is the case above
        const why = SILENT_CAUSE_AR[await silentCauseOf(q, r.id, now, stale)];
        const sinceMin = Math.floor((now.getTime() - new Date(r.check_in_at).getTime()) / 60000);
        await tellWatchers(q, r.id, 'tracking_stopped', `التتبع مش شغال عند ${r.full_name}`,
          `سجّل حضور من ${sinceMin} دقيقة ومفيش ولا موقع وصل — ${why}.`, `tracking_stopped:${r.id}:${l.date}:none`, now);
      } else if (last !== null && isWeakFix(r.last_acc === null ? null : Number(r.last_acc))) {
        // (2026-12-02: a reading that proved him inside — the office Wi-Fi — is usable whatever its GPS accuracy: next to
        // the office Wi-Fi nobody is told «location not precise»)
        // G2: locations arrive but none is usable (accuracy worse than 200 m — e.g. «الموقع التقريبي» on Android): nobody
        // can tell inside from outside. One weak sample never warns; a run of them since the last usable fix does.
        const w = await one(q, `
          WITH good AS (SELECT max(at) AS at FROM tracking_pings
                         WHERE employee_id = $1 AND at >= $2 AND (accuracy_m IS NULL OR accuracy_m <= $3 OR inside IS TRUE))
          SELECT good.at AS last_good,
                 (SELECT count(*)::int FROM tracking_pings p WHERE p.employee_id = $1 AND p.at >= $2 AND p.accuracy_m > $3
                     AND p.inside IS NOT TRUE AND p.at > COALESCE(good.at, '-infinity'::timestamptz)) AS weak
            FROM good`, [r.id, r.check_in_at, WEAK_GPS_M]);
        const lastGood = w?.last_good ? new Date(w.last_good) : null;
        if (weakStreakDue({ lastGoodAt: lastGood, checkInAt: new Date(r.check_in_at), now, staleMin: stale, weakSince: w?.weak ?? 0 })) {
          const from = lastGood ?? new Date(r.check_in_at);
          const mins = Math.floor((now.getTime() - from.getTime()) / 60000);
          await tellWatchers(q, r.id, 'tracking_weak_gps', `موقع ${r.full_name} مش دقيق`,
            `آخر ${w.weak} مواقع دقتها أضعف من ${WEAK_GPS_M} متر (من ${mins} دقيقة${lastGood ? ' من آخر موقع دقيق' : ' من الحضور'}) — مش معروف هو جوه ولا بره المكتب. ممكن يكون مشغّل «الموقع التقريبي» أو الـ GPS ضعيف.`,
            `tracking_weak:${r.id}:${l.date}:${Math.floor(from.getTime() / 3_600_000)}`, now);
        }
      }
    }
    // the account is open on more than one phone: EVERY phone must be followed, so whichever one leaves the office rings.
    // A signed-in Android phone that sends no location → that phone alone rings «افتح التطبيق» (opening it starts its follow-up)
    if (claimed.tracking_enabled && r.work_tracking && inShift && r.att_id && r.check_in_at && !r.check_out_at && !r.on_break) {
      // never shorter than two of the phone's own reporting intervals (a working phone is never rung)
      const grace = Math.max(10, stale > 0 ? stale : 15, 2 * (claimed.tracking_interval_minutes ?? 5) + 2);
      if (now.getTime() - new Date(r.check_in_at).getTime() >= grace * 60000) await nudgeSilentPhones(q, r.id, l.date, now, grace);
    }
  }
}

/** the employee's signed-in Android phones (one row per phone) — optionally only those that sent no location for [grace]
 *  minutes today, and never [except] (the phone the employee is using right now) */
async function androidPhones(q: Q, employeeId: string, now: Date, opts: { date?: string; grace?: number; except?: string | null } = {}) {
  return (await q.query<{ session_id: string; label: string | null }>(`
    SELECT DISTINCT ON (COALESCE(s.device_id, s.id::text)) s.id AS session_id, d.label
      FROM sessions s JOIN push_tokens p ON p.session_id = s.id AND p.platform = 'android'
      LEFT JOIN employee_devices d ON d.employee_id = s.employee_id AND d.device_id = s.device_id
     WHERE s.employee_id = $1 AND s.revoked_at IS NULL AND s.expires_at > $2
       AND ($5::uuid IS NULL OR (s.id <> $5 AND COALESCE(s.device_id, '') IS DISTINCT FROM
                                  (SELECT COALESCE(x.device_id, '') FROM sessions x WHERE x.id = $5 AND x.device_id IS NOT NULL)))
       AND ($4::int IS NULL OR NOT EXISTS (SELECT 1 FROM tracking_state t WHERE t.employee_id = s.employee_id
              AND t.device_key = COALESCE(s.device_id, '') AND t.work_date = $3 AND t.last_ping_at > $2::timestamptz - make_interval(mins => $4)))
     ORDER BY COALESCE(s.device_id, s.id::text), s.last_seen_at DESC`,
    [employeeId, now, opts.date ?? null, opts.grace ?? null, opts.except ?? null])).rows;
}

/** «Valunivo Call»: rings like an incoming call on those phones only (the app shows its own call screen); one notification
 *  row per phone and [bucket] so it never rings twice for the same thing */
async function callPhones(q: Q, employeeId: string, phones: { session_id: string; label: string | null }[], type: string,
  title: string, body: string, bucket: string, auditAction: string) {
  for (const ph of phones) {
    const n = await q.query<{ id: string }>(`
      INSERT INTO notifications (recipient_id, type, title, body, entity, entity_id, dedupe_key)
      SELECT $1, $6, $2, $3, 'employee', $5, $4 WHERE EXISTS (SELECT 1 FROM employees WHERE id = $1 AND status = 'active')
      ON CONFLICT (recipient_id, dedupe_key) DO NOTHING RETURNING id`,
      [employeeId, title, body, `${type}:${ph.session_id}:${bucket}`, employeeId, type]);
    if (!n.rows[0]) continue;
    const res = await pushTo(q, employeeId, { id: n.rows[0].id, type, title, body, entity: 'employee', entityId: employeeId }, { sessionIds: [ph.session_id] });
    await audit(q, employeeId, auditAction, 'employee', employeeId, undefined, { device: ph.label, fcm: res.fcm });
  }
}

/** each signed-in Android phone of the employee that sent no location for [grace] minutes: rings on that phone only
 *  (at most once every 3 hours per phone) */
async function nudgeSilentPhones(q: Q, employeeId: string, date: string, now: Date, grace: number) {
  const phones = await androidPhones(q, employeeId, now, { date, grace });
  await callPhones(q, employeeId, phones, 'tracking_phone_off', 'Valunivo Call', 'ابدأ عملك الآن',
    `${date}:${Math.floor(now.getTime() / 10_800_000)}`, 'tracking.phone_nudged');
}

/** right after check-in on one phone: every OTHER signed-in Android phone of the account rings like a call («ابدأ عملك
 *  الآن»); answering it opens the app there, so that phone is followed too. Only when he is followed during work. */
export async function ringOtherPhonesAtCheckIn(q: Q, employeeId: string, exceptSession: string, date: string, now: Date) {
  try {
    const e = await trackingEligibility(q, employeeId, now);
    if (!e.on || e.afterShift) return;
    const phones = await androidPhones(q, employeeId, now, { except: exceptSession });
    await callPhones(q, employeeId, phones, 'checkin_other_phone', 'Valunivo Call', 'ابدأ عملك الآن', date, 'tracking.checkin_call');
  } catch { /* a ring must never undo a check-in */ }
}

/**
 * 104 — the automatic check-out: the attendance row gets its check-out at the time he left (never before the check-in),
 * with the reading that showed it; the punch evidence gets an «auto_checkout» row; an open exit incident ends there;
 * he is told. Returns the check-out time, or null when he had already checked out.
 */
export async function autoCheckOut(q: Q, x: { employeeId: string; attendanceId: string; leftAt: Date; detectedAt: Date; lat: number; lng: number;
  acc: number | null; sessionId: string; deviceId: string | null; deviceLabel: string | null;
  /** 2026-12-06: when the server got it (≠ detectedAt for a reading kept offline), whether it was kept offline, and what proved it */
  receivedAt?: Date; offline?: boolean; proof?: string }): Promise<Date | null> {
  const offline = x.offline === true, receivedAt = x.receivedAt ?? x.detectedAt;
  const open = await one(q, `SELECT * FROM attendance WHERE id = $1 FOR UPDATE`, [x.attendanceId]);
  if (!open || open.check_out_at) return null;
  const inAt = new Date(open.check_in_at).getTime();
  const at = new Date(Math.max(x.leftAt.getTime(), inAt + 60_000));
  await q.query(`UPDATE attendance SET check_out_at = $2, original_check_out_at = $2, check_out_lat = $3, check_out_lng = $4,
                   check_out_accuracy_m = $5, check_out_offline = $6 WHERE id = $1`, [open.id, at, x.lat, x.lng, x.acc, offline]);
  await audit(q, x.employeeId, 'attendance.auto_check_out', 'attendance', open.id, undefined,
    { at, detectedAt: x.detectedAt, receivedAt, offline, proof: x.proof ?? null, lat: x.lat, lng: x.lng, acc: x.acc, device: x.deviceLabel });
  await (await import('./exit-incidents.ts')).closeIncident(q, x.employeeId, at, 'checked_out');
  await q.query(`
    INSERT INTO attendance_events (employee_id, step, server_received_at, used_time, offline, lat, lng, accuracy_m, session_id, device_id,
                                   state, flags, reply_status)
    VALUES ($1, 'check_out', $2, $3, $10, $4, $5, $6, $7, $8, 'accepted', $9, 200)`,
    [x.employeeId, receivedAt, at, x.lat, x.lng, x.acc, x.sessionId, x.deviceId, ['auto_checkout', ...(x.proof ? [`proof:${x.proof}`] : [])], offline]);
  const m = local(at).minutes;
  const hhmm = `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  await notify(q, { to: x.employeeId, type: 'auto_check_out', title: 'اتسجل انصرافك تلقائي ✅',
    body: `خرجت من المكتب الساعة ${hhmm} بعد نهاية الشيفت، فاتسجل انصرافك بالوقت ده.`, entity: 'attendance', entityId: open.id,
    dedupeKey: `auto_check_out:${open.id}` });
  return at;
}

/** 106 installed (the reading's diagnosis columns) — checked once per process, then cached */
let diagCache: boolean | null = null;
export async function pingDiagnosisInstalled(q: Q): Promise<boolean> {
  if (diagCache === true) return true;
  const r = await one(q, `SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'tracking_pings' AND column_name = 'presence'`);
  diagCache = !!r;
  return diagCache;
}

/**
 * The state of one phone as the follow-up sees it now (2026-12-03), for the app and the review:
 * inside_confirmed (the office Wi-Fi, or a precise reading, says in) · inside_probable (confirmed in before, this reading
 * says nothing) · exit_suspected (an outside reading not confirmed yet) · outside_confirmed · location_uncertain (no
 * confirmed place). A missing / stale Wi-Fi scan is never an exit by itself.
 */
export function presenceOf(state: boolean | null, evidence: Evidence, pendingOut: boolean, wifi: string):
  'inside_confirmed' | 'inside_probable' | 'exit_suspected' | 'outside_confirmed' | 'location_uncertain' {
  if (state === false) return 'outside_confirmed';
  if (pendingOut) return 'exit_suspected';
  if (state === true) return evidence === 'inside' || wifi === 'connected' || wifi === 'strong' ? 'inside_confirmed' : 'inside_probable';
  return 'location_uncertain';
}

export const trackingModule: Module = (r, { db, clock }) => {
  /** The app reports its position while the employee is checked in (Android keeps doing it in the background). */
  r.post('/tracking/ping', async (req) => {
    const a = await authenticate(db, req);
    const b = obj(req.body);
    const lat = num(b, 'lat', { min: -90, max: 90 })!;
    const lng = num(b, 'lng', { min: -180, max: 180 })!;
    const acc = num(b, 'accuracyM', { optional: true, min: 0, max: 100000 }) ?? null;
    const { at: now, offline } = actionTime(b, clock()); const l = local(now);
    const cfg = await one(db, `SELECT tracking_enabled, tracking_interval_minutes, away_margin_m FROM company_settings`);
    // the company follow-up + «تتبع أثناء العمل» + «حضور وانصراف»: otherwise nothing is followed (the app stops)
    // (check-in / check-out keep their own answer below: 409, as before)
    const elig = await trackingEligibility(db, a.id, now, { ignoreAttendance: true });
    if (!elig.on) {
      // outside the eligible period nothing is kept; an exit incident still open is closed at its shift end by the sweep
      return ok({ tracking: false, reason: elig.reason });
    }
    // G1: a session whose device may not record attendance does not feed the follow-up either (its office location could
    // hide a silent phone) — answered like «not followed», so the app simply stops sending; nothing is kept
    if (await punchRefusalOf(db, a, req)) return ok({ tracking: false, reason: 'device_not_authorized' });
    // 2026-12-02: only the Android app feeds the follow-up — a computer / a browser is answered «not followed» (the app
    // stops sending; nothing is kept). The phone's app version is noted on its session (the devices list shows it).
    const sd = await one(db, `SELECT s.user_agent, d.label FROM sessions s
                                LEFT JOIN employee_devices d ON d.employee_id = s.employee_id AND d.device_id = s.device_id
                               WHERE s.id = $1`, [a.sessionId]);
    if (notAPhone({ label: sd?.label, browser: isBrowserRequest(req.headers), platform: b.platform })) return ok({ tracking: false, reason: 'not_a_phone' });
    const appVer = appVersionOf(b.app);
    if (appVer && sd && sd.user_agent !== appUserAgent(appVer)) {
      await db.query(`UPDATE sessions SET user_agent = $2 WHERE id = $1`, [a.sessionId, appUserAgent(appVer)]);
    }
    // the phone rang by itself (it saw the office left with no permission) — logged, no location kept
    const localAlarm = b.localAlarm === true;
    const att = await one(db, `SELECT id, check_out_at FROM attendance WHERE employee_id = $1 AND work_date = $2`, [a.id, l.date]);
    if (!att || att.check_out_at) throw conflict('Tracking runs only between check-in and check-out');
    // the office outline when one was saved (099), else the circle — the same geometry as check-in (lib/geo.ts)
    const place = trackingPlace({ lat, lng, accuracyM: acc ?? 0 }, await activeOffices(db), cfg.away_margin_m ?? 0, WEAK_GPS_M);
    const outside = place.distanceM;
    // poor GPS fixes never count as "left the office"
    // a location from a fake-location app counts as «not in the office» (the alarm runs as for a real exit) and the
    // owners are told once a day per employee
    const mocked = b.mocked === true;
    if (mocked) {
      const { securityAlert } = await import('../auth/alerts.ts');
      await securityAlert(db, `mock:${a.id}:${l.date}`, 'تنبيه: موقع متزيّف', `${a.fullName} — الموبايل بيبعت موقع من برنامج تغيير الموقع أثناء الشغل`);
      await audit(db, a.id, 'tracking.mock_location', 'employee', a.id, undefined, { lat, lng });
    }
    // a weak fix (> 200 m) is neither inside nor outside: kept with its accuracy (evidence), never an exit, never a proof of
    // staying — the board shows «unknown» and a run of them warns the watchers (sweep, G2)
    // and a reading whose accuracy circle still reaches the office (+ margin) is not «outside» either: only a whole circle
    // beyond it is (a weak or overlapping reading is never reported as an exit)
    // the Confidence Engine (lib/tracking-confidence.ts): what this reading is evidence of — a network «frozen point»,
    // an impossible jump, a weak or edge reading is evidence of nothing; a confirmed exit needs a strong reading or two
    const distAll = trackingPlace({ lat, lng, accuracyM: 0 }, await activeOffices(db), cfg.away_margin_m ?? 0, Infinity).distanceM;
    const reading = { lat, lng, acc, at: now };
    // 2026-12-05: the phone's fresh GPS-provider fix (if any) — the only location that can contradict the office Wi-Fi
    // 2026-12-06: … unless it sits on the office's network echo (the remote point the Wi-Fi location gives the office
    // routers): then it is that Wi-Fi location again, not an independent fix — it contradicts nothing, marks nothing
    const echoes = b.mocked === true ? [] : await officeEchoes(db, now);
    const gnssRaw = gnssFixOf(b.gnss);
    const gnssEcho = !!gnssRaw && atEcho(gnssRaw, echoes);
    const gnss = gnssEcho ? null : gnssRaw;
    const gnssDist = gnss ? trackingPlace({ lat: gnss.lat, lng: gnss.lng, accuracyM: 0 }, await activeOffices(db), cfg.away_margin_m ?? 0, Infinity).distanceM : null;
    // every phone of the account is followed on its own: any phone that leaves the office raises the alert
    const dv = await one(db, `
      SELECT COALESCE(s.device_id, '') AS key, d.label,
             (SELECT count(*)::int FROM employee_devices x WHERE x.employee_id = s.employee_id AND x.status = 'approved') AS phones
        FROM sessions s LEFT JOIN employee_devices d ON d.employee_id = s.employee_id AND d.device_id = s.device_id
       WHERE s.id = $1`, [a.sessionId]);
    const deviceKey: string = dv?.key ?? '';
    const deviceLabel: string | null = dv?.label ?? null;
    const onPhone = (dv?.phones ?? 0) > 1 && deviceLabel ? ` (من جهاز: ${deviceLabel})` : '';
    let departure = false; // this ping opened a new «left the office» event (its record already says localAlarm)
    // 2026-12-07 (2): the phone's departure claim — a phone that confirmed the employee's departure asks before it rings
    // (`exitClaim: true`); a current phone always says whether it asks (`exitClaim: false`), an older one says nothing
    const claimCapable = typeof b.exitClaim === 'boolean', claim = b.exitClaim === true;
    let exitRing: boolean | null = null, exitReason: string | null = null;
    let inside: boolean | null = null, evidence: Evidence = null, evidenceWhy: string | null = null, recheckSeconds: number | null = null;
    let wifiNow: string = 'unavailable', pendingOut = false, source: string = 'none';
    let attState: ReturnType<typeof attendanceState> | null = null, officeAps = 0;
    // 104: after the shift (automatic check-out on) the follow-up only waits for him to leave: that records his check-out
    const afterShift = elig.afterShift === true;
    let autoOut: Date | null = null;
    const diag = await pingDiagnosisInstalled(db);
    await db.tx(async (q) => {
      const prev = await one(q, `SELECT * FROM tracking_state WHERE employee_id = $1 AND device_key = $2 FOR UPDATE`, [a.id, deviceKey]);
      if (offline && prev && new Date(prev.last_ping_at) > now) {
        // a point recorded offline that is older than what we already know: history only, no alerts
        await q.query(`INSERT INTO tracking_pings (employee_id, at, lat, lng, accuracy_m, inside, offline, device_key) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [a.id, now, lat, lng, acc, inside, offline, deviceKey]);
        return;
      }
      const sameDay = prev && prev.work_date === l.date;
      let awaySince: Date | null = sameDay && prev.away_since ? new Date(prev.away_since) : null;
      let awayMinutes = sameDay ? prev.away_minutes : 0;
      const wasInside: boolean | null = sameDay ? prev.inside : null;
      const marginM = cfg.away_margin_m ?? 0;
      // the readings of this device today: the last trusted one, the previous evidence, the start of an outside run
      const hist = await one(q, `
        SELECT (SELECT json_build_object('lat', lat, 'lng', lng, 'at', at, 'inside', inside) FROM tracking_pings
                 WHERE employee_id = $1 AND device_key = $2 AND inside IS NOT NULL AND at < $3 AND at > $3::timestamptz - interval '30 minutes'
                 ORDER BY at DESC LIMIT 1) AS trusted,
               (SELECT inside FROM tracking_pings WHERE employee_id = $1 AND device_key = $2 AND at < $3 AND at > $3::timestamptz - interval '30 minutes'
                 ORDER BY at DESC LIMIT 1) AS prev_evidence,
               (SELECT min(at) FROM tracking_pings x WHERE x.employee_id = $1 AND x.device_key = $2 AND x.inside = false AND x.at < $3
                   AND x.at > $3::timestamptz - make_interval(mins => $6)
                   AND x.at > COALESCE((SELECT max(at) FROM tracking_pings y WHERE y.employee_id = $1 AND y.device_key = $2 AND y.inside = true AND y.at < $3), '-infinity')) AS pending_since,
               EXISTS (SELECT 1 FROM tracking_pings z WHERE z.employee_id = $1 AND z.lat = $4 AND z.lng = $5 AND z.at < $3::timestamptz - interval '30 seconds'
                         AND z.at > $3::timestamptz - interval '14 days') AS frozen`,
        [a.id, deviceKey, now, lat, lng, PENDING_MAX_MIN]);
      const trusted = hist?.trusted ? { lat: Number(hist.trusted.lat), lng: Number(hist.trusted.lng), at: new Date(hist.trusted.at), inside: hist.trusted.inside === true } : null;
      // the office Wi-Fi (connected, or heard in the phone's scan): loud = in the office whatever the GPS says indoors;
      // faint = near it, so only a strong GPS reading counts as outside; not heard = the GPS decides (a fake location
      // still is an exit)
      const wp = mocked ? null : await officeWifiPresence(q, b.wifiBssid, b.wifiSeen, now);
      let wifi = wp?.state ?? null;
      // 2026-12-03: the Wi-Fi and a precise GPS disagree by hundreds of metres — a fixed office router is not heard that
      // far: the Wi-Fi is not believed for this reading (the GPS decides) and the access point is remembered as heard far
      // away; twice on separate occasions = it travels (a phone hotspot) and stops counting as the office
      // 2026-12-05: … but only a fresh GPS-provider fix can say so — the fused location indoors is computed from the Wi-Fi
      // itself (production: the office routers placed 1.9 km away); its disagreement is kept on the reading, the Wi-Fi decides
      let conflict = false;
      const disagreement = wp ? wifiDisagreement(gnss ? { acc: gnss.acc, distanceM: gnssDist } : null, { acc, distanceM: distAll }) : 'none';
      if (disagreement === 'gnss') {
        conflict = true;
        const became = await markFarSeen(q, wp!.aps, now, a.id);
        await audit(q, null, 'office_wifi.far_seen', 'employee', a.id, undefined, { bssids: wp!.aps, gnssAcc: gnss!.acc, distanceM: Math.round(gnssDist!) });
        if (became.length) await audit(q, null, 'office_wifi.moving', 'employee', a.id, undefined, { bssids: became, gnssAcc: gnss!.acc, distanceM: Math.round(gnssDist!) });
        wifi = null;
      }
      wifiNow = conflict ? 'conflict' : wifiSide(wp, b.wifiScan);
      // 2026-12-07: a fake location never makes the Wi-Fi «absent» — the office access points it heard are read as usual
      // (for the employee's ring and the reading's history; the GPS side of a fake reading still counts for nothing)
      if (mocked) wifiNow = wifiSide(await officeWifiPresence(q, b.wifiBssid, b.wifiSeen, now), b.wifiScan);
      const viaWifi = wifi === 'connected' || wifi === 'strong';
      let ev = mocked ? { evidence: 'outside' as Evidence, why: 'mocked' as string | null }
        : viaWifi ? { evidence: 'inside' as Evidence, why: wifi === 'connected' ? 'office_wifi' : 'office_wifi_scan' }
        : evidenceOf(reading, distAll, marginM, hist?.frozen === true, trusted);
      if (conflict) ev = { evidence: ev.evidence, why: ev.why ? `wifi_conflict:${ev.why}` : 'wifi_conflict' };
      else if (disagreement === 'fused_unverified' && viaWifi) ev = { evidence: ev.evidence, why: `${ev.why}:fused_far` };
      // 2026-12-06: a reading on the office's network echo is never evidence of having left — whatever the scan said
      // (stale, failed, off: never a proof of being outside) — unless a fresh, working scan did NOT hear the office then
      const scanStatus = scanReportOf(b.wifiScan).status;
      const echoReading = !mocked && !viaWifi && atEcho(reading, echoes) && !(scanStatus === 'ok' && !wp);
      if (echoReading && ev.evidence === 'outside') ev = { evidence: null, why: 'network_echo' };
      if (gnssEcho && ev.why) ev = { evidence: ev.evidence, why: `${ev.why}:gnss_echo` };
      // 2026-12-05 — the same Wi-Fi-first reading of the evidence as at a punch (a label: the decision below is unchanged)
      const gpsAlone0 = mocked ? null : evidenceOf(reading, distAll, marginM, hist?.frozen === true, trusted).evidence;
      const gpsAlone = echoReading && gpsAlone0 === 'outside' ? null : gpsAlone0;
      attState = attendanceState({ mocked, conflict: disagreement, wifi, scan: scanStatus,
        gnss: gnss ? { acc: gnss.acc, distanceM: gnssDist ?? null } : null, gps: gpsAlone });
      officeAps = wp?.heard ?? 0;
      // 106 — what decided this reading
      source = mocked ? 'mocked' : viaWifi ? (wifi === 'connected' ? 'wifi_connected' : 'wifi_scan') : ev.evidence ? 'gps' : 'none';
      if (wifi === 'weak' && ev.evidence === 'outside' && !strongOutside(reading, distAll!, marginM)) ev = { evidence: null, why: 'office_wifi_near' };
      const dec = mocked
        ? { state: false, exitAt: wasInside === false ? null : now, returned: false, recheckSeconds: null }
        : decide({ state: wasInside, evidence: ev.evidence, reading: viaWifi ? { ...reading, acc: 0 } : reading, distanceM: distAll, marginM,
            pendingSince: hist?.pending_since ? new Date(hist.pending_since) : null,
            prevEvidence: hist?.prev_evidence === true ? 'inside' : hist?.prev_evidence === false ? 'outside' : null });
      recheckSeconds = dec.recheckSeconds;
      pendingOut = ev.evidence === 'outside' && dec.state !== false && !dec.exitAt;
      inside = dec.state;
      evidence = ev.evidence;
      // the reading itself, for the review: what it was evidence of, and why not when it was not
      evidenceWhy = ev.why;
      const outing = await activeOuting(q, a.id, l.date, now);
      const authorized = !!outing && new Date(outing.expected_return_at) > now;
      const hhmm = (d: Date) => { const m = local(d).minutes; return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`; };
      // 104 — after the shift: the confirmed exit (or a phone already confirmed outside, e.g. left a little before the
      // end) records the check-out at the time he left. No exit alarm, no incident, no deduction after the shift; a
      // fake location never checks anyone out.
      // 2026-12-06: the departure is kept as soon as it is confirmed (its time: the first outside reading), back inside
      // clears it; the check-out itself waits for a reading that PROVES it (departureProof: Wi-Fi first — a stale /
      // failed / missing scan, the network echo, the fused location alone never do). Uncertain = the record stays open.
      if (afterShift && !mocked) {
        if (dec.exitAt) awaySince = dec.exitAt;
        else if (dec.returned || dec.state === true) awaySince = null;
      }
      const proof = afterShift ? departureProof({ mocked, evidence: ev.evidence, echo: echoReading, state: attState?.state ?? null,
        officeHasWifi: (await activeOffices(q)).some((o) => Array.isArray(o.wifi_networks) && o.wifi_networks.length > 0),
        gnss: gnss ? { acc: gnss.acc, distanceM: gnssDist ?? null } : null, marginM }) : null;
      const leftAt = afterShift && proof && dec.state === false ? awaySince : null;
      if (afterShift) {
        if (leftAt) {
          autoOut = await autoCheckOut(q, { employeeId: a.id, attendanceId: att.id, leftAt, detectedAt: now, receivedAt: clock(), offline,
            proof: proof!, lat, lng, acc, sessionId: a.sessionId, deviceId: deviceKey || null, deviceLabel });
          if (autoOut) { awaySince = null; inside = false; }
        }
      } else if (dec.exitAt) {
        // confirmed: the exit started at the first outside reading of the run
        awaySince = dec.exitAt;
        departure = true;
        // stages (location-free): departure detected → eligibility verified (above) → permission checked
        const stages = { departure: true, eligible: true, permission: authorized ? 'approved' : outing ? 'expired' : 'none', localAlarm, device: deviceLabel };
        if (authorized) {
          // approved permission / visit: expected exit, no violation
          await audit(q, a.id, 'tracking.authorized_exit', 'outing_request', outing.id, undefined, { at: now, ...stages });
        } else {
          const where = `على بُعد ${Math.round(outside!)} متر من المكتب — الساعة ${hhmm(now)}`;
          const why = outing ? 'عدّى ميعاد الرجوع المسموح' : 'من غير إذن أو معاينة معتمدة';
          await audit(q, a.id, 'tracking.unauthorized_exit', 'employee', a.id, undefined, { at: now, lat, lng, acc, outsideM: Math.round(outside!), ...stages });
          // the verified exit is recorded as an incident (once: one open incident per employee, one per exit instant)
          await openIncident(q, { employeeId: a.id, workDate: l.date, exitAt: now, deviceKey });
          // the alarm: the employee (all his phones) + his general manager + the administrative officer (+ his watchers)
          const event = `${a.id}:${deviceKey}:${now.getTime()}`;
          const to = await exitRecipients(q, a.id, now);
          const sent: (PushResult | null)[] = [];
          for (const r of to) {
            sent.push(await notify(q, { to: r, type: 'unauthorized_exit', title: `خروج غير مصرح: ${a.fullName}${onPhone}`, body: `${why}. ${where}.`,
              entity: 'employee', entityId: a.id, dedupeKey: `unauthorized_exit:${event}` }));
          }
          // 2026-12-07: the employee's own ring is no longer sent here — it follows the Wi-Fi-first rule below
          // dispatched → what each push service said (accepted ≠ shown ≠ heard: those happen on the phone)
          await audit(q, a.id, 'tracking.alert_dispatch', 'employee', a.id, undefined,
            { event, recipients: to.length, others: pushSum(sent) });
        }
      } else if (evidence === 'outside' && wasInside === false && outing && !authorized) {
        // 2026-11-26: he left on an approved permission / visit and its return time passed while he is still outside →
        // normal geofence enforcement resumes: this ping (the first outside one with no valid permission) is the verified
        // unauthorized exit. One open incident per employee — later pings, replays and his other phones add nothing.
        // The alerts for it are the existing «outing overdue» ones (sweep), not a second alarm.
        const id = await openIncident(q, { employeeId: a.id, workDate: l.date, exitAt: now, deviceKey });
        if (id) {
          await audit(q, a.id, 'tracking.unauthorized_exit', 'employee', a.id, undefined,
            { at: now, lat, lng, acc, outsideM: outside === null ? null : Math.round(outside), permission: 'expired', after: 'outing_expired', outingId: outing.id, device: deviceLabel });
        }
      } else if (dec.returned && awaySince) {
        // back inside: an open unauthorized-exit incident ends now (unless another of his phones is still outside)
        const stillOut = await one(q, `SELECT 1 FROM tracking_state WHERE employee_id = $1 AND device_key <> $2 AND work_date = $3
                                         AND inside = false AND last_ping_at > $4::timestamptz - interval '15 minutes'`, [a.id, deviceKey, l.date, now]);
        if (!stillOut) await closeIncident(q, a.id, now, 'returned');
        const mins = Math.max(0, Math.round((now.getTime() - awaySince.getTime()) / 60000));
        awayMinutes += mins; awaySince = null;
        await tellWatchers(q, a.id, 'back_in_office', `${a.fullName} رجع المكتب${onPhone}`, `كان برة ${mins} دقيقة.`,
          `back_in_office:${a.id}:${deviceKey}:${now.getTime()}`, now);
      }
      // 2026-12-07 (owner) — THE EMPLOYEE'S RING: only an unauthorized departure, established Wi-Fi FIRST
      // (lib/office-wifi.ts wifiFirstDeparture): the registered office access points gone from two successful scans a
      // minute apart, or from one successful scan with the location outside. A failed / stale / missing / switched-off
      // scan is never a disappearance; GPS alone, a fake location alone, an office with no registered access point never
      // ring.
      // 2026-12-07 (2) — ONE RING PER DEPARTURE FOR THE EMPLOYEE, HOWEVER MANY PHONES (lib/office-wifi.ts openExitEpisode):
      // the departure is the employee's, decided here under a per-employee lock; only the first phone to confirm it gets
      // «ring» — every other phone, later reading, replay or the 20-minute window sliding on gets «already rung».
      //  • a current phone rings by itself only once this answer says so (`exitRing`), and is never pushed the ring;
      //  • an older phone (no `exitClaim`): the server decides; the ring is pushed to THAT phone only (none when it
      //    already rang by itself, `localAlarm`) — never to every phone of the account nor to a browser.
      const scanRadioOff = (b.wifiScan as Record<string, unknown> | undefined)?.radioOff === true;
      const ringSide = wifiRingSide(wifiNow, scanStatus, scanRadioOff);
      if (!afterShift && ringSide === 'absent') {
        const officeHasWifi = (await activeOffices(q)).some((o) => trustedBssids(o.wifi_networks, now).length > 0);
        const run = diag ? await one(q, `
          SELECT min(at) AS since FROM tracking_pings x
           WHERE x.employee_id = $1 AND x.device_key = $2 AND x.wifi_side = 'absent' AND x.at < $3
             AND x.at > $3::timestamptz - make_interval(mins => $4)
             AND x.at > COALESCE((SELECT max(at) FROM tracking_pings y WHERE y.employee_id = $1 AND y.device_key = $2 AND y.at < $3
                                    AND y.wifi_side IN ('connected', 'strong', 'weak', 'conflict')), '-infinity')`,
          [a.id, deviceKey, now, WIFI_DEPARTURE_RUN_MAX_MIN]) : null;
        const absentSince = run?.since ? new Date(run.since) : null;
        const serverWhy = wifiFirstDeparture({ officeHasWifi, wifi: ringSide, gpsOutside: !mocked && !echoReading && ev.evidence === 'outside',
          absentSince, at: now });
        // a current phone's own confirmation counts (it saw every reading; the server only the ones sent) — on this very
        // reading being a fresh, successful scan without the office; without its claim a current phone is never rung
        const ringWhy = claimCapable ? (claim && officeHasWifi ? serverWhy ?? 'phone_confirmed' : null) : serverWhy;
        const claimAgo = agoSec(b.exitRunStartAgoSec, WIFI_DEPARTURE_RUN_MAX_MIN * 60);
        const runStart = absentSince ?? (claim && claimAgo !== null ? new Date(now.getTime() - claimAgo * 1000) : now);
        if (ringWhy && departureAuthorized(outing, runStart)) {
          exitReason = 'authorized';
        } else if (ringWhy) {
          await lockExitEpisodes(q, a.id);
          const open = await openExitEpisode(q, { employeeId: a.id, deviceKey, now, sameDay: (d) => local(d).date === l.date,
            presentAgoSec: agoSec(b.wifiPresentAgoSec, 24 * 3600), diag });
          if (open) {
            exitReason = 'rung';
            if (claim || localAlarm) await audit(q, a.id, 'tracking.exit_ring_dup', 'employee', a.id, undefined,
              { why: ringWhy, episode: open.toISOString(), claim, localAlarm, device: deviceLabel });
          } else {
            const self = await notify(q, { to: a.id, type: 'unauthorized_exit_self', title: 'إنت برة المكتب من غير إذن معتمد',
              body: `لو خارج لشغل أو مشوار اطلب «معاينة» أو «إذن ساعات» من التطبيق.${onPhone}`, entity: 'employee', entityId: a.id,
              dedupeKey: `unauthorized_exit_self:${a.id}:${runStart.getTime()}`,
              push: claimCapable || localAlarm ? false : { sessionIds: [a.sessionId] } });
            exitRing = claim;
            exitReason = 'opened';
            await audit(q, a.id, 'tracking.exit_ring', 'employee', a.id, undefined,
              { why: ringWhy, by: claimCapable ? 'phone' : localAlarm ? 'phone_local' : 'push', localAlarm, device: deviceLabel, employee: self ? pushSum([self]) : null });
          }
        }
      }
      // back inside while out on a permission / visit → it is closed automatically — unless another of his
      // phones is still outside right now (a tablet left at the desk must not end a visit)
      // 2026-12-02: only when he really LEFT after it started — a permission / visit approved while he is still at his
      // desk was closed by his very next inside reading (before he went out), so going out then raised «خروج غير مصرح».
      // «Left» = a reading of his (any phone) showed him outside since the outing began.
      const leftSinceStart = evidence === 'inside' && inside === true && outing
        && !!(await one(q, `SELECT 1 FROM tracking_pings WHERE employee_id = $1 AND inside = false AND at >= $2 AND at <= $3 LIMIT 1`,
          [a.id, outing.starts_at ?? outing.decided_at ?? outing.requested_at, now]));
      if (leftSinceStart) {
        const otherOut = await one(q, `SELECT 1 FROM tracking_state WHERE employee_id = $1 AND device_key <> $2 AND work_date = $3
                                         AND inside = false AND last_ping_at > $4::timestamptz - interval '15 minutes'`, [a.id, deviceKey, l.date, now]);
        if (!otherOut) await markReturned(q, outing, now, null, 'geofence');
      }
      await q.query(`
        INSERT INTO tracking_state (employee_id, work_date, last_ping_at, lat, lng, accuracy_m, inside, distance_m, away_since, away_minutes, device_key, device_label)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
        ON CONFLICT (employee_id, device_key) DO UPDATE SET work_date = EXCLUDED.work_date, last_ping_at = EXCLUDED.last_ping_at, device_label = EXCLUDED.device_label,
          lat = EXCLUDED.lat, lng = EXCLUDED.lng, accuracy_m = EXCLUDED.accuracy_m,
          inside = COALESCE(EXCLUDED.inside, tracking_state.inside), distance_m = EXCLUDED.distance_m,
          away_since = EXCLUDED.away_since, away_minutes = EXCLUDED.away_minutes`,
        [a.id, l.date, now, lat, lng, acc, inside ?? (sameDay ? prev.inside : null), outside === null ? null : Math.max(0, Math.round(outside)), awaySince, awayMinutes, deviceKey, deviceLabel]);
      // 106 — the reading's diagnosis (office access points' signal and the scan's age / size only: no neighbour network)
      const officeSeen = parseSeen(b.wifiSeen).filter((x) => x.ageS <= WIFI_MAX_AGE_S);
      const scan = (b.wifiScan ?? {}) as Record<string, unknown>;
      const heardN = typeof scan.fresh === 'number' && Number.isFinite(scan.fresh) ? Math.max(0, Math.min(32767, Math.round(scan.fresh))) : null;
      const ages = [...officeSeen.map((x) => x.ageS), ...(typeof scan.ageSec === 'number' && Number.isFinite(scan.ageSec) && scan.ageSec >= 0 ? [scan.ageSec] : [])];
      await q.query(`INSERT INTO tracking_pings (employee_id, at, lat, lng, accuracy_m, inside, offline, device_key${diag ? ', evidence_source, evidence_why, wifi_side, wifi_best_rssi, wifi_scan_age_s, wifi_heard, presence' : ''})
                     VALUES ($1,$2,$3,$4,$5,$6,$7,$8${diag ? ',$9,$10,$11,$12,$13,$14,$15' : ''})`,
        [a.id, now, lat, lng, acc, evidence === null ? null : evidence === 'inside', offline, deviceKey,
          ...(diag ? [source, evidenceWhy, wifiNow, officeSeen.length ? Math.max(...officeSeen.map((x) => x.rssi)) : null,
            ages.length ? Math.round(Math.min(...ages)) : null, heardN, presenceOf(inside, evidence, pendingOut, wifiNow)] : [])]);
      await q.query(`DELETE FROM tracking_pings WHERE at < $1::timestamptz - interval '14 days'`, [now]);
    });
    // a ring the phone did by itself that did not open a new event here (e.g. the server already knew him outside)
    if (localAlarm && !departure && !afterShift) await audit(db, a.id, 'tracking.local_alarm', 'employee', a.id, undefined, { at: now, device: deviceLabel, inside });
    await sweep(db, clock());
    // 104: checked out automatically — the phone stops following
    if (autoOut) return ok({ tracking: false, reason: 'auto_checked_out', checkedOutAt: (autoOut as Date).toISOString(), inside: false, state: false, evidenceWhy });
    // `inside`: what this reading says (null = it proves nothing); `state`: the confirmed place of this phone
    return ok({ tracking: true, inside: evidence === null ? null : evidence === 'inside', state: inside, evidenceWhy,
      // 2026-12-03: the follow-up's reading of this phone (Wi-Fi first, the GPS second) and what the Wi-Fi side knew
      presence: presenceOf(inside, evidence, pendingOut, wifiNow), wifi: wifiNow,
      ...((st) => st ? { attendanceState: st.state, stateQualifiers: st.qualifiers, officeAps } : {})(attState as ReturnType<typeof attendanceState> | null),
      intervalMinutes: cfg.tracking_interval_minutes,
      // 2026-12-07 (2): the answer to the phone's departure claim — ring (this phone, and no other, rings), or why not
      ...(claim ? { exitRing: exitRing === true, exitReason: exitReason ?? 'not_confirmed' } : {}),
      // an outside reading not confirmed yet: send the next one soon (the exit is confirmed or dropped quickly)
      ...(recheckSeconds ? { recheckSeconds } : {}) });
  });

  /** Tracking settings the app needs (any signed-in user). */
  r.get('/tracking/config', async (req) => {
    const a = await authenticate(db, req);
    const s = await one(db, `SELECT tracking_enabled, tracking_interval_minutes, away_margin_m FROM company_settings`);
    // this person: the company follow-up + his «تتبع أثناء العمل» + «حضور وانصراف» (reason = why not, for diagnostics)
    // the shift window, holidays and leave decide; check-in / check-out are the app's own start and stop (as before)
    const elig = await trackingEligibility(db, a.id, clock(), { ignoreAttendance: true });
    // office areas so the phone can ring by itself when it leaves them, even with no internet
    const locs = await activeOffices(db);
    return ok({ enabled: elig.on, reason: elig.reason, endsInMinutes: elig.endsInMinutes ?? null, startsInMinutes: elig.startsInMinutes ?? null, intervalMinutes: s.tracking_interval_minutes,
      // 104: past the shift end, still followed only for the automatic check-out — the phone never rings «outside» then
      afterShift: elig.afterShift === true, shiftEndsInMinutes: elig.shiftEndsInMinutes ?? null,
      awayMarginM: s.away_margin_m ?? 0, weakFixM: WEAK_GPS_M,
      // 2026-12-06: the office's network echo points — a reading there never rings «outside» on the phone either
      networkEchoes: await officeEchoes(db, clock()), echoRadiusM: ECHO_RADIUS_M,
      // + the office Wi-Fi access points: connected to one of them = in the office (103)
      offices: locs.map((l) => ({ lat: l.lat, lng: l.lng, radiusM: l.radius_m, polygon: officePolygon(l),
        wifi: trustedBssids(l.wifi_networks, clock()) })) });
  });

  /** In-shift follow-up board for HR / owner / sales managers (their team only). */
  r.get('/tracking/live', async (req) => {
    const a = await authenticate(db, req);
    requirePerm(a, 'attendance.read_all', 'attendance.read_team');
    const seeLoc = can(a, 'attendance.view_location', ['attendance.read_all', 'attendance.read_team']);
    const now = clock(); const l = local(now);
    await sweep(db, now);
    const ids = await readableIds(db, a, 'attendance');
    const cfg = await one(db, `SELECT tracking_enabled, tracking_stale_minutes FROM company_settings`);
    // one line per employee: the phone that is outside wins (any phone out = he is out); "last seen" = his latest phone
    const rows = await db.query(`
      SELECT e.id, e.full_name, e.code, (e.photo_mime IS NOT NULL) AS has_photo, t.name AS team_name, a.check_in_at, a.check_out_at,
             ts.lat, ts.lng, ts.accuracy_m, ts.inside, ts.distance_m, ts.away_since, ts.away_minutes, ts.device_label,
             (SELECT max(z.last_ping_at) FROM tracking_state z WHERE z.employee_id = e.id AND z.work_date = $1) AS last_ping_at,
             (SELECT COALESCE(json_agg(json_build_object('label', z.device_label, 'inside', z.inside, 'distanceM', z.distance_m,
                       'lastPingAt', z.last_ping_at, 'accuracyM', z.accuracy_m) ORDER BY z.last_ping_at DESC), '[]')
                FROM tracking_state z WHERE z.employee_id = e.id AND z.work_date = $1) AS devices
        FROM employees e
        LEFT JOIN teams t ON t.id = e.team_id
        JOIN attendance a ON a.employee_id = e.id AND a.work_date = $1
        LEFT JOIN LATERAL (SELECT * FROM tracking_state z WHERE z.employee_id = e.id AND z.work_date = $1
                            ORDER BY (z.inside IS FALSE) DESC, z.last_ping_at DESC LIMIT 1) ts ON true
       WHERE e.status = 'active' AND e.id <> $3 AND ($2::uuid[] IS NULL OR e.id = ANY($2::uuid[]))
       ORDER BY ts.inside NULLS FIRST, e.full_name`, [l.date, ids, a.id]);
    const live = rows.rows.map((x) => {
      const silent = x.last_ping_at ? Math.floor((now.getTime() - new Date(x.last_ping_at).getTime()) / 60000) : null;
      const awayNow = x.away_since ? Math.round((now.getTime() - new Date(x.away_since).getTime()) / 60000) : 0;
      // G2: a device whose LAST fix was weak is not shown as «inside» (unknown instead); «outside» stays outside
      const acc = x.accuracy_m === null || x.accuracy_m === undefined ? null : Number(x.accuracy_m);
      const devices = (x.devices ?? []).map((d: any) => ({ ...d, inside: boardInside(d.inside ?? null, d.accuracyM ?? null), weakGps: isWeakFix(d.accuracyM ?? null) }));
      return {
        devices, outDevice: x.inside === false ? x.device_label : null, weakGps: isWeakFix(acc),
        employeeId: x.id, fullName: x.full_name, code: x.code, hasPhoto: x.has_photo, teamName: x.team_name,
        checkIn: x.check_in_at, checkOut: x.check_out_at, lastPingAt: x.last_ping_at, silentMinutes: silent,
        stopped: !x.check_out_at && cfg.tracking_stale_minutes > 0 && (silent === null || silent >= cfg.tracking_stale_minutes),
        inside: boardInside(x.inside, acc), distanceM: x.distance_m, awayMinutesToday: x.away_minutes + awayNow,
        // the place itself only with «عرض مواقع الموظفين» (inside / outside and minutes away stay)
        position: x.lat === null || !(seeLoc || x.id === a.id) ? null : { lat: x.lat, lng: x.lng, accuracyM: x.accuracy_m },
      };
    });
    return ok({ date: l.date, trackingEnabled: cfg.tracking_enabled, live });
  });

  /** Today's path for one employee (privacy: only people who may read that employee's attendance). */
  r.get('/tracking/employee/:id', async (req) => {
    const a = await authenticate(db, req);
    if (!isUuid(req.params.id)) throw notFound();
    const ids = await readableIds(db, a, 'attendance');
    if (ids && !ids.includes(req.params.id)) throw notFound('Employee not found');
    // another employee's location points: «عرض مواقع الموظفين»
    if (req.params.id !== a.id) requireCan(a, 'attendance.view_location', ['attendance.read_all', 'attendance.read_team']);
    const day = req.query.get('date') ?? local(clock()).date;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw invalid('date must be YYYY-MM-DD');
    const pts = await db.query(`
      SELECT at, lat, lng, accuracy_m, inside FROM tracking_pings
       WHERE employee_id = $1 AND (at AT TIME ZONE 'Africa/Cairo')::date = $2 ORDER BY at`, [req.params.id, day]);
    return ok({ date: day, points: pts.rows });
  });
};

