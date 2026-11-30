/**
 * GPS attendance location policy (proposed migration 099) on top of the attendance evidence of 096.
 *
 * One reading is judged twice, always, and both verdicts are written on the punch's attendance_events row
 * (location_check + review flags):
 *   - legacy: today's rule — the centre inside the office (circle, or the saved outline) and accuracy ≤ 200 m;
 *   - strict: the new model — the whole accuracy circle inside the office (± the administrator's tolerance), accuracy
 *     within the company limit, a fresh fix, a phone clock that agrees with the server.
 * Which one DECIDES is the company's `location_policy_mode`: 'monitor' (the default, and the only mode this release
 * runs in) keeps today's acceptance exactly; 'enforce' lets the strict verdict refuse. A weak or overlapping reading is
 * «uncertain», never «outside»; a confirmed mock location is refused in both modes (as before); check-out never
 * depends on the office — under 'enforce' it needs a valid, fresh, precise reading (Phase 2 final), in 'monitor' it is
 * judged and recorded only.
 *
 * Before 099 is installed every column read here is missing: the policy falls back to today's values and the punch
 * works exactly as before (the evidence row simply has no location_check).
 */
import { one, type Q } from '../db.ts';
import { AppError, invalid, type ErrorCode } from '../http/errors.ts';
import { num } from '../http/validate.ts';
import {
  assessLocation, LEGACY_MAX_ACCURACY_M, officePolygon, officeSignedDistanceM, type LocationEvidence, type LocationPolicy, type LocationReason,
  type LocationVerdict, type Office,
} from '../lib/geo.ts';

const POLICY_COLUMNS = ['location_policy_mode', 'location_max_accuracy_m', 'location_boundary_tolerance_m', 'location_max_age_seconds',
  'location_max_clock_skew_s', 'location_max_network_delay_s', 'location_require_fix_time'];

/** is migration 099 installed? (each column is checked: a half-installed schema counts as not installed) */
export async function locationPolicyInstalled(q: Q): Promise<boolean> {
  const r = await one(q, `
    SELECT count(*)::int AS n FROM information_schema.columns
     WHERE table_schema = current_schema() AND (
           (table_name = 'company_settings' AND column_name = ANY($1::text[]))
        OR (table_name = 'work_locations' AND column_name = 'polygon')
        OR (table_name = 'attendance_events' AND column_name IN ('fix_time', 'location_check')))`, [POLICY_COLUMNS]);
  return (r?.n ?? 0) === POLICY_COLUMNS.length + 3;
}

/** today's behaviour, as a policy (also the policy before 099 is installed) */
export const LEGACY_POLICY: LocationPolicy = {
  maxAccuracyM: LEGACY_MAX_ACCURACY_M, boundaryToleranceM: 0, maxAgeSeconds: 120, maxClockSkewSeconds: 120,
  maxNetworkDelaySeconds: 45, requireFixTime: false, mode: 'monitor',
};

export async function locationPolicy(q: Q): Promise<LocationPolicy & { installed: boolean }> {
  if (!(await locationPolicyInstalled(q))) return { ...LEGACY_POLICY, installed: false };
  const s = await one(q, `SELECT ${POLICY_COLUMNS.join(', ')} FROM company_settings`);
  return {
    installed: true,
    mode: s.location_policy_mode === 'enforce' ? 'enforce' : 'monitor',
    maxAccuracyM: s.location_max_accuracy_m, boundaryToleranceM: s.location_boundary_tolerance_m,
    maxAgeSeconds: s.location_max_age_seconds, maxClockSkewSeconds: s.location_max_clock_skew_s,
    maxNetworkDelaySeconds: s.location_max_network_delay_s, requireFixTime: s.location_require_fix_time === true,
  };
}

/** the active offices, each with its outline when one was saved (and 099 is installed), else its circle */
export async function activeOffices(q: Q): Promise<(Office & { id: string; name: string })[]> {
  const poly = await one(q, `SELECT 1 AS ok FROM information_schema.columns
                              WHERE table_schema = current_schema() AND table_name = 'work_locations' AND column_name = 'polygon'`);
  return (await q.query(`SELECT id, name, lat, lng, radius_m${poly ? ', polygon' : ', NULL::jsonb AS polygon'} FROM work_locations WHERE active`)).rows;
}

const timeOrNull = (v: unknown): Date | null => {
  if (typeof v !== 'string' || !v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
};

/**
 * The reading as the phone sent it. `fixAt` = when the GPS fix was taken, `deviceTime` = the phone's clock at the tap
 * (096), `locationSchema` 2 = a build that always sends both; `mockDetection` = what the phone could tell about mock
 * locations ('clean' / 'mocked' / 'unavailable'); an older build sends only `mocked`.
 */
export function readingOf(b: Record<string, unknown>): LocationEvidence | null {
  const lat = typeof b.lat === 'number' ? b.lat : NaN, lng = typeof b.lng === 'number' ? b.lng : NaN;
  const acc = typeof b.accuracyM === 'number' ? b.accuracyM : NaN;
  if (b.lat === undefined && b.lng === undefined && b.accuracyM === undefined) return null;
  const md = b.mockDetection;
  return {
    lat, lng, accuracyM: acc, fixAt: timeOrNull(b.fixAt), clientAt: timeOrNull(b.deviceTime),
    schema: typeof b.locationSchema === 'number' ? b.locationSchema : null, mocked: b.mocked === true,
    mockDetection: md === 'clean' || md === 'mocked' || md === 'unavailable' ? md : null,
  };
}

/** Arabic messages, one per reason — the same words on every screen (the app shows the server's message) */
export const LOCATION_ERRORS: Record<LocationReason, [ErrorCode, string]> = {
  location_invalid: ['validation_failed', 'الموقع اللي وصل مش سليم — اقفل الـ GPS وافتحه تاني وجرّب'],
  mock_location: ['unprocessable', 'الموبايل بيقول إن الموقع جاي من برنامج تغيير موقع — اقفل البرنامج ده وجرّب تاني'],
  location_time_missing: ['unprocessable', 'قراءة الموقع وصلت من غير وقتها — حدّث التطبيق وجرّب تاني'],
  app_update_required: ['unprocessable', 'نسخة التطبيق دي قديمة ومش بتبعت بيانات التحقق من الموقع — حدّث التطبيق وجرّب تاني'],
  location_time_invalid: ['unprocessable', 'وقت قراءة الموقع مش منطقي — اتأكد إن وقت الموبايل «تلقائي» وجرّب تاني'],
  device_clock_mismatch: ['unprocessable', 'ساعة الموبايل مختلفة عن الوقت الصحيح — خلّي التاريخ والوقت «تلقائي» من الإعدادات وجرّب تاني'],
  submission_delayed: ['unprocessable', 'الطلب اتأخر في الوصول بسبب النت — اتأكد من النت وجرّب تاني'],
  location_stale: ['unprocessable', 'قراءة الموقع قديمة — جرّب تاني عشان ناخد قراءة جديدة'],
  accuracy_insufficient: ['unprocessable', 'إشارة الـ GPS ضعيفة ومش كفاية نتأكد إنك في المكتب — قرّب من شباك واستنى ثواني وجرّب تاني'],
  location_uncertain: ['unprocessable', 'القراءة مش كفاية نتأكد إنك جوه المكتب — استنى ثواني لحد ما الإشارة تتحسن وجرّب تاني'],
  outside_office: ['unprocessable', 'موقعك برة نطاق المكتب — سجّل وإنت جوه المكتب'],
};

/** what one punch's attendance_events row keeps about its location (never edited afterwards) */
export interface LocationCheck {
  step: string; mode: 'monitor' | 'enforce'; decidedBy: 'legacy' | 'strict' | 'evidence' | 'not_checked';
  method: 'polygon' | 'circle' | null; officeId: string | null;
  distanceM: number | null; accuracyM: number | null;
  legacy: string; strict: string; strictReason: string | null; timeStatus: string;
  ageSeconds: number | null; serverAgeSeconds: number | null; clockSkewSeconds: number | null;
  mock: 'mocked' | 'clean' | 'unavailable' | 'not_reported';
  policy: { maxAccuracyM: number; boundaryToleranceM: number; maxAgeSeconds: number; maxClockSkewSeconds: number; maxNetworkDelaySeconds: number; requireFixTime: boolean };
}

/** review flags (attendance_events.flags) from the decision — labels only, the numbers are in location_check */
export function locationFlags(c: LocationCheck | null): string[] {
  if (!c) return [];
  const f: string[] = [];
  if (c.strict === 'outside') f.push('location_outside');
  if (c.strict === 'uncertain') f.push(c.strictReason === 'accuracy_insufficient' ? 'location_weak' : 'location_uncertain');
  if (c.timeStatus === 'stale') f.push('location_stale');
  if (c.timeStatus === 'invalid') f.push('location_time_invalid');
  if (c.timeStatus === 'clock_mismatch') f.push('device_clock_mismatch');
  if (c.timeStatus === 'delayed') f.push('submission_delayed');
  if (c.timeStatus === 'missing') f.push('location_time_missing');
  if (c.mock === 'not_reported' || c.mock === 'unavailable') f.push('mock_unknown');
  if (c.legacy !== c.strict) f.push('strict_differs');
  return f;
}

const TIME_STATUS: Partial<Record<LocationReason, string>> = {
  location_stale: 'stale', location_time_invalid: 'invalid', device_clock_mismatch: 'clock_mismatch',
  submission_delayed: 'delayed', location_time_missing: 'missing', app_update_required: 'missing',
};

/**
 * Judge one reading. Returns the check to record and, when the reading must be refused under the policy in force, the
 * refusal (an AppError with an Arabic message and the reason). `enforcePlace` false = a step that only records the
 * place (check-out): nothing about the office can refuse it.
 */
export function judgeReading(e: LocationEvidence, offices: (Office & { id?: string })[], policy: LocationPolicy, serverNow: Date,
  step: string, enforce: boolean | 'evidence'): { check: LocationCheck; refusal: AppError | null } {
  const enforcePlace = enforce === true, evidenceOnly = enforce === 'evidence';
  // the strict verdict is computed with the full new rules (enforce semantics) whatever the mode: it is recorded always
  const strict: LocationVerdict = assessLocation(e, offices, { ...policy, mode: 'enforce' }, serverNow);
  const legacyPlace = strict.legacy;
  let nearestId: string | null = null, best = Infinity;
  if (Number.isFinite(e.lat) && Number.isFinite(e.lng)) {
    for (const o of offices) {
      const d = officeSignedDistanceM(e, o);
      if (d < best) { best = d; nearestId = o.id ?? null; }
    }
  }
  const timeStatus = strict.reason && TIME_STATUS[strict.reason] ? TIME_STATUS[strict.reason]! : 'ok';
  const check: LocationCheck = {
    step, mode: policy.mode, decidedBy: evidenceOnly ? 'evidence' : !enforcePlace ? 'not_checked' : policy.mode === 'enforce' ? 'strict' : 'legacy',
    method: offices.length ? strict.method : null, officeId: nearestId,
    distanceM: Number.isFinite(strict.distanceM) ? strict.distanceM : null, accuracyM: Number.isFinite(e.accuracyM) ? e.accuracyM : null,
    legacy: legacyPlace.status, strict: strict.strict.status, strictReason: strict.strict.reason ?? null, timeStatus,
    ageSeconds: strict.ageSeconds, serverAgeSeconds: strict.serverAgeSeconds, clockSkewSeconds: strict.clockSkewSeconds, mock: strict.mock,
    policy: { maxAccuracyM: policy.maxAccuracyM, boundaryToleranceM: policy.boundaryToleranceM, maxAgeSeconds: policy.maxAgeSeconds,
      maxClockSkewSeconds: policy.maxClockSkewSeconds, maxNetworkDelaySeconds: policy.maxNetworkDelaySeconds, requireFixTime: policy.requireFixTime },
  };
  const refuse = (reason: LocationReason, extra: Record<string, unknown> = {}) => {
    const [code, msg] = LOCATION_ERRORS[reason];
    return new AppError(code, msg, { reason, ...extra });
  };
  if (evidenceOnly && offices.length) {
    // check-out under «enforce»: the reading must be real, fresh and precise enough — the office never decides
    if (e.mocked || e.mockDetection === 'mocked') return { check, refusal: refuse('mock_location') };
    if (strict.status === 'invalid' || strict.status === 'refused' || strict.status === 'stale') {
      return { check, refusal: refuse(strict.reason ?? 'location_invalid') };
    }
    if (!(e.accuracyM <= policy.maxAccuracyM)) {
      return { check, refusal: refuse('accuracy_insufficient', { accuracyM: e.accuracyM, maxAccuracyM: policy.maxAccuracyM }) };
    }
    return { check, refusal: null };
  }
  if (!enforcePlace || !offices.length) return { check, refusal: null };
  // a confirmed fake location: refused in both modes (as before 099)
  if (e.mocked || e.mockDetection === 'mocked') return { check, refusal: refuse('mock_location') };
  if (policy.mode === 'monitor') {
    // today's rule, unchanged: accuracy within 200 m and the centre inside
    if (e.accuracyM > LEGACY_MAX_ACCURACY_M) return { check, refusal: refuse('accuracy_insufficient', { accuracyM: e.accuracyM, maxAccuracyM: LEGACY_MAX_ACCURACY_M }) };
    if (legacyPlace.status !== 'inside') return { check, refusal: refuse('outside_office', { distanceOutsideM: Math.max(0, Math.round(strict.distanceM)) }) };
    // an old build without fix times under «require fix time»: the owner's explicit setting, honoured in monitor too
    if (policy.requireFixTime && !e.fixAt) return { check, refusal: refuse('app_update_required') };
    return { check, refusal: null };
  }
  if (strict.status === 'inside') return { check, refusal: null };
  const reason = strict.reason ?? 'location_uncertain';
  return { check, refusal: refuse(reason, {
    ...(reason === 'outside_office' || reason === 'location_uncertain' ? { distanceOutsideM: Math.max(0, Math.round(strict.distanceM)) } : {}),
    ...(reason === 'accuracy_insufficient' ? { accuracyM: e.accuracyM, maxAccuracyM: policy.maxAccuracyM } : {}),
  }) };
}

/**
 * The punch's location step, replacing the old geofence(): returns the place to store on the attendance row and the
 * check for the evidence row; throws the refusal. The company switch «GPS required» off, or no office saved, keeps
 * today's 'not_required'.
 */
export async function checkPunchLocation(q: Q, body: Record<string, unknown>, opts: { step: string; enforce: boolean; now: Date }) {
  const s = await one(q, `SELECT gps_required FROM company_settings`);
  const lat = num(body, 'lat', { optional: true, min: -90, max: 90 });
  const lng = num(body, 'lng', { optional: true, min: -180, max: 180 });
  const acc = num(body, 'accuracyM', { optional: true, min: 0, max: 100000 });
  const notRequired = { status: 'not_required' as const, lat: lat ?? null, lng: lng ?? null, acc: acc ?? null };
  if (!s.gps_required) return { ...notRequired, check: null as LocationCheck | null };
  const offices = await activeOffices(q);
  const policy = await locationPolicy(q);
  const reading = readingOf(body);
  if (!opts.enforce && offices.length && policy.installed && policy.mode === 'enforce') {
    // check-out under «enforce»: a valid, fresh GPS reading is required (never the office itself)
    if (lat === undefined || lng === undefined || acc === undefined) {
      throw invalid('لازم الموقع عشان تسجّل الانصراف — شغّل الـ GPS وجرّب تاني', { field: 'lat', reason: 'location_required' });
    }
    const { check, refusal } = judgeReading(reading!, offices, policy, opts.now, opts.step, 'evidence');
    if (refusal) { (refusal as AppError & { locationCheck?: LocationCheck }).locationCheck = check; throw refusal; }
    return { ...notRequired, check };
  }
  if (!offices.length || !opts.enforce) {
    // never blocks: the reading (if any) is still judged and recorded
    const check = reading && offices.length ? judgeReading(reading, offices, policy, opts.now, opts.step, false).check : null;
    return { ...notRequired, check: policy.installed ? check : null };
  }
  if (lat === undefined || lng === undefined || acc === undefined) throw invalid('لازم الموقع عشان تسجّل الحضور — شغّل الـ GPS وجرّب تاني', { field: 'lat', reason: 'location_required' });
  const { check, refusal } = judgeReading(reading!, offices, policy, opts.now, opts.step, true);
  if (refusal) { (refusal as AppError & { locationCheck?: LocationCheck }).locationCheck = policy.installed ? check : undefined; throw refusal; }
  return { status: 'inside' as const, lat, lng, acc, check: policy.installed ? check : null };
}

/** the outline an office row carries (for the settings screen and the phone) — null = circle */
export { officePolygon };
