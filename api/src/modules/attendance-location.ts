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
import { atEcho, attendanceState, type AttendanceState, gnssFixOf, officeEchoes, markFarSeen, officeByWifiEvidence, officeWifiPresence, parseSeen, scanReportOf, WIFI_MAX_AGE_S, wifiDisagreement } from '../lib/office-wifi.ts';
import { one, type Q } from '../db.ts';
import { officeByIp, type OfficeIpMatch } from '../lib/office-ip.ts';
import { AppError, invalid, type ErrorCode } from '../http/errors.ts';
import { num } from '../http/validate.ts';
import {
  assessLocation, haversineM, LEGACY_MAX_ACCURACY_M, officePolygon, officeSignedDistanceM, type LocationEvidence, type LocationPolicy, type LocationReason,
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
export async function activeOffices(q: Q): Promise<(Office & { id: string; name: string; wifi_networks?: { bssid: string; ssid: string | null }[]; ddns_host?: string | null })[]> {
  const cols = new Set((await q.query(`SELECT column_name FROM information_schema.columns
                              WHERE table_schema = current_schema() AND table_name = 'work_locations' AND column_name IN ('polygon', 'wifi_networks', 'ddns_host')`)).rows
    .map((r) => r.column_name));
  return (await q.query(`SELECT id, name, lat, lng, radius_m${cols.has('polygon') ? ', polygon' : ', NULL::jsonb AS polygon'}
                              ${cols.has('wifi_networks') ? ', wifi_networks' : ", '[]'::jsonb AS wifi_networks"}
                              ${cols.has('ddns_host') ? ', ddns_host' : ', NULL::text AS ddns_host'} FROM work_locations WHERE active`)).rows;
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
    samples: typeof b.fixSamples === 'number' && Number.isFinite(b.fixSamples) ? Math.max(0, Math.round(b.fixSamples)) : null,
    spreadM: typeof b.fixSpreadM === 'number' && Number.isFinite(b.fixSpreadM) ? Math.max(0, b.fixSpreadM) : null,
    stable: typeof b.fixStable === 'boolean' ? b.fixStable : null,
    approximate: b.approximate === true, frozen: b.fixFrozen === true,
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
  approximate_location: ['unprocessable', 'الموبايل بيدي موقع تقريبي بس — فعّل «الموقع الدقيق» (Precise location) للتطبيق وجرّب تاني'],
  location_suspicious: ['unprocessable', 'قراءة الموقع مش طبيعية — اقفل أي برنامج بيغيّر الموقع وجرّب تاني'],
};

/** a previous known place of the same person (attendance step or in-shift ping), to catch an impossible jump */
export interface PrevPoint { lat: number; lng: number; at: Date }

/** km/h needed to get from the previous known place to this reading; null when not comparable (too close in space or
 *  time, or none) — a jump is only judged beyond 3 km and within 6 hours */
export function jumpSpeedKmh(e: LocationEvidence, prev: PrevPoint | null | undefined, now: Date): number | null {
  if (!prev || !Number.isFinite(e.lat) || !Number.isFinite(e.lng)) return null;
  const hours = (now.getTime() - prev.at.getTime()) / 3_600_000;
  if (hours <= 0 || hours > 6) return null;
  const km = haversineM(e.lat, e.lng, prev.lat, prev.lng) / 1000;
  if (km < 3) return null;
  return Math.round(km / Math.max(hours, 1 / 60));
}

/** faster than this (km/h) between two known places = not a real trip */
export const IMPOSSIBLE_KMH = 300;

/** the person's latest known place before now: his last attendance step with a location, or his last in-shift ping */
export async function previousPoint(q: Q, employeeId: string, now: Date): Promise<PrevPoint | null> {
  const r = await one(q, `
    SELECT lat, lng, at FROM (
      SELECT lat, lng, server_received_at AS at FROM attendance_events
       WHERE employee_id = $1 AND lat IS NOT NULL AND lng IS NOT NULL AND state = 'accepted'
         AND server_received_at < $2 AND server_received_at > $2::timestamptz - interval '6 hours'
      UNION ALL
      SELECT lat, lng, at FROM tracking_pings
       WHERE employee_id = $1 AND at < $2 AND at > $2::timestamptz - interval '6 hours'
    ) x ORDER BY at DESC LIMIT 1`, [employeeId, now]);
  return r ? { lat: Number(r.lat), lng: Number(r.lng), at: new Date(r.at) } : null;
}

/** what one punch's attendance_events row keeps about its location (never edited afterwards) */
export interface LocationCheck {
  step: string; mode: 'monitor' | 'enforce'; decidedBy: 'legacy' | 'strict' | 'evidence' | 'not_checked';
  method: 'polygon' | 'circle' | null; officeId: string | null;
  distanceM: number | null; accuracyM: number | null;
  legacy: string; strict: string; strictReason: string | null; timeStatus: string;
  ageSeconds: number | null; serverAgeSeconds: number | null; clockSkewSeconds: number | null;
  mock: 'mocked' | 'clean' | 'unavailable' | 'not_reported';
  /** how the phone got the fix (locationSchema 3), and the speed from the previous known place */
  samples: number | null; spreadM: number | null; stable: boolean | null; approximate: boolean; frozen: boolean; jumpKmh: number | null;
  /** connected to this office's Wi-Fi at the punch (103), or hearing it loudly in a scan (2026-12-02) */
  wifiOffice?: string | null;
  wifiVia?: 'connected' | 'scan';
  /** 2026-12-19 — the request came from this office's public address (its DDNS name, lib/office-ip.ts) */
  officeIp?: string | null;
  /** 2026-12-05 — what the Wi-Fi side knew at this attempt (office access points' signal and counts only: never a
   *  neighbour network) and which evidence decided */
  wifi?: PunchWifiDiagnosis;
  decision?: { source: 'wifi_connected' | 'wifi_scan' | 'office_ip' | 'gps' | 'not_checked'; reason: string;
    /** 2026-12-05 — the Wi-Fi-first reading of the evidence (attendanceState): a label for review, it decides nothing */
    state?: AttendanceState; qualifiers?: AttendanceState[] };
  policy: { maxAccuracyM: number; boundaryToleranceM: number; maxAgeSeconds: number; maxClockSkewSeconds: number; maxNetworkDelaySeconds: number; requireFixTime: boolean };
}

/** the Wi-Fi side of one punch attempt (location_check.wifi) */
export interface PunchWifiDiagnosis {
  /** the phone's own scan: ok / stale / failed / wifi_off / no_permission / location_off / unavailable / not_reported */
  scan: string; scanAgeS: number | null; heard: number | null;
  /** a registered (trusted) office access point heard in a fresh scan, its loudest signal, connected to one */
  officeDetected: boolean; bestRssi: number | null; connected: boolean;
  /** how many registered office access points the fresh scan heard (mesh nodes / bands count separately) */
  officeAps: number;
  /** what counted at this punch: connected / scan (loud) / null */
  via: 'connected' | 'scan' | null;
  /** 'gnss' = a fresh GPS-provider fix far away contradicted the Wi-Fi; 'fused_unverified' = only the phone's fused
   *  (Wi-Fi-derived indoors) location disagreed — recorded, the Wi-Fi decided; 'none' */
  conflict: 'gnss' | 'fused_unverified' | 'none';
  gnss: { accuracyM: number; distanceM: number | null; ageS: number } | null;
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
  if (c.stable === false) f.push('location_unstable');
  if (c.wifiOffice) f.push('office_wifi');
  if (c.officeIp) f.push('office_ip');
  if (c.wifi?.conflict === 'fused_unverified') f.push('wifi_gps_disagree');
  if (c.wifi?.conflict === 'gnss') f.push('wifi_gnss_conflict');
  if (c.approximate) f.push('location_approximate');
  if (c.frozen) f.push('location_frozen');
  if (c.jumpKmh !== null && c.jumpKmh > IMPOSSIBLE_KMH) f.push('impossible_jump');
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
  step: string, enforce: boolean | 'evidence', prev?: PrevPoint | null): { check: LocationCheck; refusal: AppError | null } {
  const jumpKmh = jumpSpeedKmh(e, prev, serverNow);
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
    samples: e.samples ?? null, spreadM: e.spreadM ?? null, stable: e.stable ?? null, approximate: e.approximate === true,
    frozen: e.frozen === true, jumpKmh,
    policy: { maxAccuracyM: policy.maxAccuracyM, boundaryToleranceM: policy.boundaryToleranceM, maxAgeSeconds: policy.maxAgeSeconds,
      maxClockSkewSeconds: policy.maxClockSkewSeconds, maxNetworkDelaySeconds: policy.maxNetworkDelaySeconds, requireFixTime: policy.requireFixTime },
  };
  const refuse = (reason: LocationReason, extra: Record<string, unknown> = {}) => {
    const [code, msg] = LOCATION_ERRORS[reason];
    return new AppError(code, msg, { reason, ...extra });
  };
  // under «enforce» (the strict rules): an approximate location or a fake-looking one can never prove a place
  const suspicious = e.frozen === true || (jumpKmh !== null && jumpKmh > IMPOSSIBLE_KMH);
  if (evidenceOnly && offices.length) {
    // check-out under «enforce»: the reading must be real, fresh and precise enough — the office never decides
    if (e.mocked || e.mockDetection === 'mocked') return { check, refusal: refuse('mock_location') };
    if (e.approximate) return { check, refusal: refuse('approximate_location') };
    if (suspicious) return { check, refusal: refuse('location_suspicious', { jumpKmh }) };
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
  if (e.approximate) return { check, refusal: refuse('approximate_location') };
  if (suspicious) return { check, refusal: refuse('location_suspicious', { jumpKmh }) };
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
export async function checkPunchLocation(q: Q, body: Record<string, unknown>,
  opts: { step: string; enforce: boolean; now: Date; employeeId?: string; clientIp?: string | null }) {
  const s = await one(q, `SELECT gps_required FROM company_settings`);
  const lat = num(body, 'lat', { optional: true, min: -90, max: 90 });
  const lng = num(body, 'lng', { optional: true, min: -180, max: 180 });
  const acc = num(body, 'accuracyM', { optional: true, min: 0, max: 100000 });
  const notRequired = { status: 'not_required' as const, lat: lat ?? null, lng: lng ?? null, acc: acc ?? null, officeIp: null as string | null };
  if (!s.gps_required) return { ...notRequired, check: null as LocationCheck | null };
  const offices = await activeOffices(q);
  const policy = await locationPolicy(q);
  const reading = readingOf(body);
  const prev = reading && opts.employeeId && policy.installed ? await previousPoint(q, opts.employeeId, opts.now) : null;
  // the office Wi-Fi — connected (103), or heard loudly in the phone's fresh scan (2026-12-02, the shift follow-up's
  // rule): recorded on the evidence; at a punch it stands in for a GPS fix that is too weak / on the edge / bounced
  // outside indoors — never for a fake, stale, approximate or suspicious one
  const heard = await officeByWifiEvidence(q, body.wifiBssid, body.wifiSeen, opts.now);
  // 2026-12-03 / 12-05: only an independent GPS-provider fix far from every office contradicts the Wi-Fi (an office access
  // point that travels): the Wi-Fi covers nothing then, and the access point is remembered as heard far away. The fused
  // location the phone reports indoors is computed FROM the Wi-Fi (production 12-05: the office routers are placed 1.9 km
  // away by the network location) — its disagreement is recorded for review, never a reason to drop the Wi-Fi.
  const farFrom = (lat: number, lng: number) => offices.length
    ? Math.min(...offices.map((o) => haversineM(lat, lng, o.lat, o.lng) - o.radius_m)) : null;
  const gnss = gnssFixOf(body.gnss);
  const gnssFar = gnss ? farFrom(gnss.lat, gnss.lng) : null;
  const disagreement = heard ? wifiDisagreement(gnss ? { acc: gnss.acc, distanceM: gnssFar } : null,
    { acc, distanceM: reading && Number.isFinite(reading.lat) && Number.isFinite(reading.lng) ? farFrom(reading.lat, reading.lng) : null }) : 'none';
  const conflict = disagreement === 'gnss';
  // remembered with WHO heard it (hashed): one employee alone never untrusts an office access point (FAR_OBSERVERS)
  // 2026-12-06: never when that fix sits on the office's network echo (it is the Wi-Fi location again, not independent);
  // the punch's own decision is unchanged here (acceptance rules are not part of this change)
  if (conflict && !atEcho(gnss, await officeEchoes(q, opts.now))) await markFarSeen(q, [heard!.bssid], opts.now, opts.employeeId ?? 'unknown');
  const wifiOffice = conflict ? null : heard;
  // the diagnosis of the Wi-Fi side (office access points only)
  const scan = scanReportOf(body.wifiScan);
  const presence = await officeWifiPresence(q, body.wifiBssid, body.wifiSeen, opts.now);
  const officeRssi = presence ? parseSeen(body.wifiSeen).filter((x) => x.ageS <= WIFI_MAX_AGE_S && presence.aps.includes(x.bssid)).map((x) => x.rssi) : [];
  const wifiDiag: PunchWifiDiagnosis = {
    scan: scan.status, scanAgeS: scan.ageS, heard: scan.heard,
    officeDetected: officeRssi.length > 0, officeAps: presence?.heard ?? officeRssi.length,
    bestRssi: officeRssi.length ? Math.max(...officeRssi) : null, connected: presence?.state === 'connected',
    via: wifiOffice?.via ?? null, conflict: disagreement,
    gnss: gnss ? { accuracyM: Math.round(gnss.acc * 10) / 10, distanceM: gnssFar === null ? null : Math.round(gnssFar), ageS: Math.round(gnss.ageS) } : null,
  };
  // which evidence decided: the office Wi-Fi first (connected / heard loudly, not contradicted), else the GPS
  const stateOf = (c: LocationCheck) => attendanceState({
    mocked: c.mock === 'mocked', conflict: disagreement,
    wifi: conflict ? null : presence?.state ?? null, scan: scan.status,
    gnss: gnss ? { acc: gnss.acc, distanceM: gnssFar } : null,
    gps: c.strict === 'inside' || c.strict === 'outside' ? c.strict : c.decidedBy === 'not_checked' && !reading ? null : 'uncertain',
  });
  const decision = (c: LocationCheck, refused: AppError | null, wifiCovered: boolean, ipCovered: boolean): LocationCheck['decision'] => {
    const d = decisionSource(c, refused, wifiCovered, ipCovered);
    const st = stateOf(c);
    return d && { ...d, state: st.state, qualifiers: st.qualifiers };
  };
  const decisionSource = (c: LocationCheck, refused: AppError | null, wifiCovered: boolean, ipCovered: boolean): LocationCheck['decision'] => {
    if (refused) return { source: 'gps', reason: String((refused as AppError & { details?: { reason?: string } }).details?.reason ?? 'refused') };
    // 2026-12-19: the request came from the office's public address and that alone covered the GPS
    if (ipCovered && !wifiCovered) return { source: 'office_ip', reason: 'office_ip_gps_insufficient' };
    // a check-out is never decided by the office (any place is accepted): the Wi-Fi is credited only where it stood in
    // for a GPS too weak indoors (review 2026-12-05: it was labelled «wifi_scan» on every check-out in the office's Wi-Fi)
    if (!opts.enforce && !wifiCovered) return c.decidedBy === 'not_checked' ? { source: 'not_checked', reason: 'not_checked' }
      : { source: 'gps', reason: 'location_recorded' };
    if (wifiOffice) return { source: wifiOffice.via === 'connected' ? 'wifi_connected' : 'wifi_scan',
      reason: disagreement === 'fused_unverified' ? 'office_wifi_fused_location_disagrees' : wifiCovered ? 'office_wifi_gps_insufficient' : 'office_wifi_gps_agrees' };
    if (c.decidedBy === 'not_checked') return { source: 'not_checked', reason: 'not_checked' };
    return { source: 'gps', reason: conflict ? 'wifi_contradicted_by_gnss' : 'gps_inside' };
  };
  // 2026-12-19: the office's public address (its DDNS name, lib/office-ip.ts) — asked only when the punch would otherwise
  // be refused or carries no location (a DNS look-up per punch is not needed when the GPS / Wi-Fi already decided)
  let ipMemo: Promise<OfficeIpMatch | null> | undefined;
  const ipOffice = () => (ipMemo ??= officeByIp(offices, opts.clientIp, opts.now.getTime()));
  const reasonOf = (e: AppError | null) => String((e as AppError & { details?: { reason?: string } } | null)?.details?.reason ?? '');
  const withWifi = (c: LocationCheck | null, refused: AppError | null = null, wifiDecided = false, ip: OfficeIpMatch | null = null) => (c
    ? { ...c, ...(wifiOffice ? { wifiOffice: wifiOffice.name, wifiVia: wifiOffice.via } : {}), ...(ip ? { officeIp: ip.name } : {}),
        wifi: wifiDiag, decision: decision(c, refused, wifiDecided, !!ip) }
    : c);
  if (!opts.enforce && offices.length && policy.installed && policy.mode === 'enforce') {
    // check-out under «enforce»: a valid, fresh GPS reading is required (never the office itself) — or the request comes
    // from the office's own network (2026-12-19), which proves where the person is better than a GPS indoors
    if (lat === undefined || lng === undefined || acc === undefined) {
      const ip = await ipOffice();
      if (ip) return { ...notRequired, check: null as LocationCheck | null, officeIp: ip.name };
      throw invalid('لازم الموقع عشان تسجّل الانصراف — شغّل الـ GPS وجرّب تاني', { field: 'lat', reason: 'location_required' });
    }
    const { check, refusal } = judgeReading(reading!, offices, policy, opts.now, opts.step, 'evidence', prev);
    // in the office's Wi-Fi: a GPS too weak indoors does not block the check-out (a fake / stale / approximate one still does)
    const wifiCoversOut = refusal && wifiOffice && reasonOf(refusal) === 'accuracy_insufficient';
    const ipOut = refusal && !wifiCoversOut && IP_COVERS.has(reasonOf(refusal)) ? await ipOffice() : null;
    if (refusal && !wifiCoversOut && !ipOut) { (refusal as AppError & { locationCheck?: LocationCheck }).locationCheck = withWifi(check, refusal)!; throw refusal; }
    return { ...notRequired, check: withWifi(check, null, !!wifiCoversOut, ipOut), officeIp: ipOut?.name ?? null };
  }
  if (!offices.length || !opts.enforce) {
    // never blocks: the reading (if any) is still judged and recorded
    const check = reading && offices.length ? judgeReading(reading, offices, policy, opts.now, opts.step, false, prev).check : null;
    return { ...notRequired, check: policy.installed ? withWifi(check) : null };
  }
  if (lat === undefined || lng === undefined || acc === undefined) {
    // no location at all (a browser that could not get one): the office's own network is enough on its own
    const ip = await ipOffice();
    if (ip) return { status: 'inside' as const, lat: null, lng: null, acc: null, check: null as LocationCheck | null, officeIp: ip.name };
    throw invalid('لازم الموقع عشان تسجّل الحضور — شغّل الـ GPS وجرّب تاني', { field: 'lat', reason: 'location_required' });
  }
  const { check, refusal } = judgeReading(reading!, offices, policy, opts.now, opts.step, true, prev);
  const wifiCovers = refusal && wifiOffice && ['outside_office', 'location_uncertain', 'accuracy_insufficient'].includes(reasonOf(refusal));
  const ipCovers = refusal && !wifiCovers && IP_COVERS.has(reasonOf(refusal)) ? await ipOffice() : null;
  if (refusal && !wifiCovers && !ipCovers) { (refusal as AppError & { locationCheck?: LocationCheck }).locationCheck = policy.installed ? withWifi(check, refusal)! : undefined; throw refusal; }
  return { status: 'inside' as const, lat, lng, acc, check: policy.installed ? withWifi(check, null, !!wifiCovers, ipCovers) : null,
    officeIp: ipCovers?.name ?? null };
}

/**
 * 2026-12-19 — the refusals the office's public address covers: where the GPS cannot tell indoors (weak, on the edge,
 * bounced outside, approximate as a browser gives it, too old, or an older client without fix times). Never a fake
 * location, a frozen / impossible-jump one, a wrong phone clock or a delayed request.
 */
export const IP_COVERS = new Set(['outside_office', 'location_uncertain', 'accuracy_insufficient', 'approximate_location', 'location_stale',
  'location_time_missing', 'app_update_required']);

/** the outline an office row carries (for the settings screen and the phone) — null = circle */
export { officePolygon };
