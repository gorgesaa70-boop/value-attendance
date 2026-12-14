/**
 * The office Wi-Fi (103): a phone connected to an access point (BSSID) registered for an office is in that office.
 * Wi-Fi reaches a few tens of metres, so it is better evidence indoors than a GPS fix bouncing off the walls; it is
 * used NEXT TO the location (never alone against a fake location: a mocked reading stays refused / an exit).
 */
import { one, type Q } from '../db.ts';
import { atDomain } from '../split/outbox.ts';
import { createHmac } from 'node:crypto';
import { haversineM } from './geo.ts';

const MAC = /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/;
/** Android's placeholder when the app may not read the Wi-Fi, and the all-zero / broadcast addresses: never a match */
const NONE = new Set(['02:00:00:00:00:00', '00:00:00:00:00:00', 'ff:ff:ff:ff:ff:ff']);

export function normBssid(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim().toLowerCase().replace(/-/g, ':');
  return MAC.test(s) && !NONE.has(s) ? s : null;
}

/** an office access point as stored: + `farSeen` = when it was heard where the office is not (2026-12-03) */
export interface OfficeAp { bssid: string; ssid: string | null; farSeen?: FarSeen[] }
/**
 * One «heard far from the office» occasion. Older entries are a bare ISO time (observer unknown); since 2026-12-05 they
 * carry `by`, a one-way hash of the employee who heard it — never the id itself — so that one employee's own phone
 * (or own hotspot) can never untrust an office access point for everybody.
 */
export type FarSeen = string | { at: string; by: string };

/** validates the list an admin saves: [{ bssid, ssid?, trusted? }], at most 40, no duplicates */
export function validateWifi(v: unknown): { ok: true; list: (OfficeAp & { trusted?: boolean })[] } | { ok: false; error: string } {
  if (!Array.isArray(v)) return { ok: false, error: 'wifi must be a list' };
  if (v.length > 40) return { ok: false, error: 'At most 40 Wi-Fi access points per office' };
  const out: (OfficeAp & { trusted?: boolean })[] = [];
  for (const x of v) {
    const bssid = normBssid((x as any)?.bssid);
    if (!bssid) return { ok: false, error: `Invalid access point address (BSSID): ${String((x as any)?.bssid ?? '')}` };
    if (out.some((y) => y.bssid === bssid)) continue;
    const ssid = typeof (x as any)?.ssid === 'string' ? (x as any).ssid.replace(/^"|"$/g, '').trim().slice(0, 64) || null : null;
    out.push({ bssid, ssid, ...((x as any)?.trusted === true ? { trusted: true } : {}) });
  }
  return { ok: true, list: out };
}

/**
 * Saving the office's list keeps what was learnt about each access point («heard far from the office») unless the admin
 * marks it trusted again; an access point removed and added back keeps it too (it is the same device).
 */
export function mergeWifi(before: OfficeAp[] | null | undefined, next: (OfficeAp & { trusted?: boolean })[]): OfficeAp[] {
  const old = new Map((before ?? []).map((w) => [w.bssid, w]));
  return next.map(({ trusted, ...w }) => {
    const far = trusted ? [] : (old.get(w.bssid)?.farSeen ?? []);
    return far.length ? { ...w, farSeen: far } : { bssid: w.bssid, ssid: w.ssid };
  });
}

// ------------------------------------------------------------------------------------------------ 2026-12-03
// Production (12-02 / 12-03): phones were «inside» by the office Wi-Fi while a precise GPS fix (27–49 m) put them
// 1.9 km away, on three days and three people — one registered access point (a locally administered
// address: a phone hotspot / mobile router) travels with someone. A fixed router can not be heard 300 m away.

/** a GPS fix this precise (m) … */
export const WIFI_CONFLICT_ACC_M = 50;
/** … this far beyond the office (m, plus its accuracy) contradicts any Wi-Fi «inside»: the Wi-Fi is not believed */
export const WIFI_CONFLICT_FAR_M = 300;
export const wifiConflict = (acc: number | null | undefined, distanceM: number | null | undefined) =>
  acc != null && Number.isFinite(acc) && acc <= WIFI_CONFLICT_ACC_M && distanceM != null && distanceM >= WIFI_CONFLICT_FAR_M + acc;

// ------------------------------------------------------------------------------------------------ 2026-12-05
// Production 12-05 (and every day since 11-28): phones INSIDE the office, hearing its router at −52…−72 dBm in a 0 s old
// scan, sent a «precise» location (14–35 m) 1.9 km away — the SAME point from three different phones,
// flipping back to the office within minutes. That is not a GPS fix: it is Android's network (Wi-Fi) location, which
// places the office routers' addresses 1.9 km away. The fused location the app reads cannot contradict the Wi-Fi it was
// itself computed from. Only an independent GPS-provider (GNSS) fix can — not proven satellite (GPS_PROVIDER carries no satellite count), so it sends to review, never confirms: the app (from 2026-12-05) sends its latest one as
// `gnss`; without it the disagreement is recorded for review and the office Wi-Fi decides.

/** a GPS-provider fix older than this (s) says nothing about where the phone is now */
export const GNSS_MAX_AGE_S = 60;

/** the phone's latest GPS-provider fix (`gnss`: {lat, lng, accuracyM, ageSec}) when fresh, else null */
export function gnssFixOf(v: unknown): { lat: number; lng: number; acc: number; ageS: number } | null {
  if (!v || typeof v !== 'object') return null;
  const g = v as Record<string, unknown>;
  const lat = g.lat, lng = g.lng, acc = g.accuracyM, age = g.ageSec;
  if (typeof lat !== 'number' || typeof lng !== 'number' || typeof acc !== 'number' || typeof age !== 'number') return null;
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  if (!Number.isFinite(acc) || acc <= 0 || !Number.isFinite(age) || age < 0 || age > GNSS_MAX_AGE_S) return null;
  return { lat, lng, acc, ageS: age };
}

/**
 * Does the location contradict the office Wi-Fi? `gnss` = the phone's fresh GPS-provider fix and its distance from the office
 * (only this can contradict); `fused` = the location the phone reported (Wi-Fi-derived indoors — never a contradiction by
 * itself). 'gnss' = contradicted (the Wi-Fi is not believed, the access point is remembered as heard far away);
 * 'fused_unverified' = only the fused location disagrees (recorded for review; the Wi-Fi decides); 'none'.
 */
export function wifiDisagreement(gnss: { acc: number; distanceM: number | null } | null, fused: { acc: number | null | undefined; distanceM: number | null | undefined }):
  'gnss' | 'fused_unverified' | 'none' {
  if (gnss && wifiConflict(gnss.acc, gnss.distanceM)) return 'gnss';
  if (wifiConflict(fused.acc, fused.distanceM)) return 'fused_unverified';
  return 'none';
}

/** what the phone said about its Wi-Fi scan (`wifiScan`): status / fresh count / newest age — numbers and a word only */
export const SCAN_STATUSES = ['ok', 'stale', 'failed', 'wifi_off', 'no_permission', 'location_off', 'unavailable'] as const;
export function scanReportOf(v: unknown): { status: (typeof SCAN_STATUSES)[number] | 'not_reported'; heard: number | null; ageS: number | null } {
  const s = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
  const heard = typeof s.fresh === 'number' && Number.isFinite(s.fresh) ? Math.max(0, Math.min(32767, Math.round(s.fresh))) : null;
  const ageS = typeof s.ageSec === 'number' && Number.isFinite(s.ageSec) && s.ageSec >= 0 ? Math.round(s.ageSec) : null;
  // an older build sends no status: nothing fresh while its newest reading is old = stale results, not «nothing heard»
  const status = (SCAN_STATUSES as readonly string[]).includes(s.status as string) ? s.status as (typeof SCAN_STATUSES)[number]
    : heard === null ? 'not_reported' : heard === 0 && ageS !== null && ageS > WIFI_MAX_AGE_S ? 'stale' : 'ok';
  return { status, heard, ageS };
}

/**
 * Heard far from the office on FAR_HITS occasions at least FAR_GAP_MIN apart, within FAR_DAYS, AND by at least
 * FAR_OBSERVERS different employees = it moves: never office evidence. One employee alone can never untrust an access
 * point company-wide (their own hotspot, a cloned AP near their home, a faulty phone): that needs a second person, or an
 * admin (who can also re-trust it: `trusted: true` on save).
 */
export const FAR_HITS = 2;
export const FAR_GAP_MIN = 30;
export const FAR_DAYS = 14;
export const FAR_OBSERVERS = 2;

const farAt = (x: FarSeen) => new Date(typeof x === 'string' ? x : x?.at).getTime();
/** legacy entries (no observer recorded) count together as ONE unknown observer */
const farBy = (x: FarSeen) => (typeof x === 'string' || typeof x?.by !== 'string' ? '?' : x.by);

/** the «heard far away» occasions that count (within FAR_DAYS, one per FAR_GAP_MIN) and how many distinct observers */
function farHits(ap: OfficeAp, now: Date): { hits: number; observers: number } {
  const recent = (ap.farSeen ?? []).filter((x) => { const t = farAt(x); return Number.isFinite(t) && now.getTime() - t <= FAR_DAYS * 86_400_000; });
  const t = recent.map(farAt).sort((a, b) => a - b);
  let hits = 0, last = -Infinity;
  for (const x of t) if (x - last >= FAR_GAP_MIN * 60_000) { hits++; last = x; }
  return { hits, observers: new Set(recent.map(farBy)).size };
}
/** an access point that travels (a phone hotspot): heard far from the office on separate occasions, by different people */
export const movingAp = (ap: OfficeAp, now: Date = new Date()) => {
  const f = farHits(ap, now);
  return f.hits >= FAR_HITS && f.observers >= FAR_OBSERVERS;
};
/**
 * The tag of an observer kept in `farSeen`: an HMAC keyed by the database's own secret (company_settings.media_secret,
 * never sent to the app) — the office row is readable by every employee, and a plain hash of an id could be matched
 * against the ids they know. Only distinctness matters: the tag is never turned back into a person.
 */
export const observerTag = (employeeId: string, key: string) => createHmac('sha256', `far-seen:${key}`).update(employeeId).digest('hex').slice(0, 12);
/** a locally administered address (second bit of the first byte): phone hotspots, randomized / virtual APs — a warning only */
export const localMac = (bssid: string) => (parseInt(bssid.slice(0, 2), 16) & 0x02) === 0x02;

/** the access points of an office that count as evidence (the moving ones dropped) — what the phone is given too */
export const trustedBssids = (list: OfficeAp[] | null | undefined, now: Date = new Date()) =>
  (list ?? []).filter((w) => !movingAp(w, now)).map((w) => w.bssid);

/**
 * Heard where the office is not: remembered on each such access point (last 12 times, with who — hashed). Returns the access points that
 * just became «moving» (for the audit).
 */
export async function markFarSeen(q: Q, bssids: string[], now: Date, employeeId: string): Promise<string[]> {
  if (!bssids.length) return [];
  const key = String((await one(atDomain(q, 'core'), `SELECT media_secret FROM company_settings`))?.media_secret ?? '');
  if (key === '!replica') throw new Error('office-wifi: the secret was read from a read-only copy');
  const rows = (await q.query(`SELECT id, wifi_networks FROM work_locations WHERE wifi_networks IS NOT NULL FOR UPDATE`)).rows;
  const became: string[] = [];
  for (const r of rows) {
    const list: OfficeAp[] = Array.isArray(r.wifi_networks) ? r.wifi_networks : [];
    let changed = false;
    const next = list.map((w) => {
      if (!bssids.includes(w.bssid)) return w;
      changed = true;
      const was = movingAp(w, now);
      // the last 12 occasions (more than before: several people's sightings must fit in the window)
      const v = { ...w, farSeen: [...(w.farSeen ?? []), { at: now.toISOString(), by: observerTag(employeeId, key) }].slice(-12) };
      if (!was && movingAp(v, now)) became.push(w.bssid);
      return v;
    });
    if (changed) await q.query(`UPDATE work_locations SET wifi_networks = $2::jsonb WHERE id = $1`, [r.id, JSON.stringify(next)]);
  }
  return became;
}

/** the active office whose Wi-Fi this phone is connected to, or null (also null before 103 is installed) */
export async function officeByWifi(q: Q, bssid: unknown, now: Date = new Date()): Promise<{ id: string; name: string } | null> {
  const b = normBssid(bssid);
  if (!b) return null;
  try {
    const rows = (await q.query(`SELECT id, name, wifi_networks FROM work_locations
                          WHERE active AND wifi_networks @> jsonb_build_array(jsonb_build_object('bssid', $1::text))`, [b])).rows;
    // an access point heard far from the office (it travels) is no evidence of being in it
    const o = rows.find((r: any) => trustedBssids(r.wifi_networks, now).includes(b));
    return o ? { id: o.id, name: o.name } : null;
  } catch (e: any) {
    if (e?.code === '42703') return null; // 103 not installed yet
    throw e;
  }
}

/** a signal at least this loud (dBm) = the phone is inside, a wall or two from the router (the app uses the same) */
export const WIFI_STRONG_RSSI = -75;
/** a scan older than this (seconds) says nothing */
export const WIFI_MAX_AGE_S = 180;

/** the access points a phone reports hearing (`wifiSeen`): [{ bssid, rssi, ageSec }] — at most 20, bad entries dropped */
export function parseSeen(v: unknown): { bssid: string; rssi: number; ageS: number }[] {
  if (!Array.isArray(v)) return [];
  const out: { bssid: string; rssi: number; ageS: number }[] = [];
  for (const x of v.slice(0, 20)) {
    const bssid = normBssid((x as any)?.bssid);
    const rssi = (x as any)?.rssi, age = (x as any)?.ageSec ?? 0;
    if (!bssid || typeof rssi !== 'number' || !Number.isFinite(rssi) || rssi > 0 || rssi < -127) continue;
    if (typeof age !== 'number' || !Number.isFinite(age) || age < 0) continue;
    out.push({ bssid, rssi, ageS: age });
  }
  return out;
}

/**
 * What the office Wi-Fi says (next to the GPS): «connected» to an office access point / «strong» = hears one loudly
 * (in the office) / «weak» = hears one faintly (near it) / null = hears none, or no office Wi-Fi is registered.
 */
export async function officeWifiPresence(q: Q, connected: unknown, seen: unknown, now: Date = new Date()):
  Promise<{ state: 'connected' | 'strong' | 'weak'; aps: string[]; heard?: number } | null> {
  const c = normBssid(connected);
  if (c && await officeByWifi(q, c, now)) return { state: 'connected', aps: [c] };
  // stale readings (an old scan Android hands back with the screen off) say nothing
  const fresh = parseSeen(seen).filter((s) => s.ageS <= WIFI_MAX_AGE_S);
  if (!fresh.length) return null;
  let known: string[];
  try {
    const rows = (await q.query(`SELECT wifi_networks FROM work_locations l WHERE l.active AND l.wifi_networks IS NOT NULL`)).rows;
    known = rows.flatMap((r: any) => trustedBssids(r.wifi_networks, now));
  } catch (e: any) {
    if (e?.code === '42703') return null; // 103 not installed yet
    throw e;
  }
  const mine = fresh.filter((s) => known.includes(s.bssid));
  if (!mine.length) return null;
  const loud = mine.filter((s) => s.rssi >= WIFI_STRONG_RSSI);
  // `heard`: how many registered office access points the fresh scan heard at all (mesh nodes / bands separately)
  const heard = new Set(mine.map((s) => s.bssid)).size;
  return loud.length ? { state: 'strong', aps: loud.map((s) => s.bssid), heard } : { state: 'weak', aps: mine.map((s) => s.bssid), heard };
}

/**
 * What the Wi-Fi side knew at a reading (for the answer and the review): the office's Wi-Fi (connected / strong / weak),
 * `absent` = a fresh scan heard access points but none of the office's, `unavailable` = no fresh scan (Wi-Fi off,
 * scanning throttled or not allowed, an older app) — never evidence of leaving by itself.
 */
export function wifiSide(presence: { state: string } | null, scan: unknown): 'connected' | 'strong' | 'weak' | 'absent' | 'unavailable' {
  if (presence) return presence.state as 'connected' | 'strong' | 'weak';
  const heard = (scan as any)?.fresh;
  return typeof heard === 'number' && heard > 0 ? 'absent' : 'unavailable';
}

/**
 * The office Wi-Fi at a punch (2026-12-02): connected to an office access point, or hearing one loudly in a fresh scan
 * (the same rule as the shift follow-up) — the office it belongs to, and how it was known. null = neither.
 */
export async function officeByWifiEvidence(q: Q, connected: unknown, seen: unknown, now: Date = new Date()):
  Promise<{ id: string; name: string; via: 'connected' | 'scan'; bssid: string } | null> {
  const c = normBssid(connected);
  const byConnection = c ? await officeByWifi(q, c, now) : null;
  if (byConnection) return { ...byConnection, via: 'connected', bssid: c! };
  const loud = parseSeen(seen).filter((s) => s.ageS <= WIFI_MAX_AGE_S && s.rssi >= WIFI_STRONG_RSSI).sort((x, y) => y.rssi - x.rssi);
  for (const s of loud) {
    const o = await officeByWifi(q, s.bssid, now);
    if (o) return { ...o, via: 'scan', bssid: s.bssid };
  }
  return null;
}

// ------------------------------------------------------------------------------------------------ 2026-12-05
// ONE Wi-Fi-first reading of the evidence, for the punch (location_check.decision.state) and the background ping (its
// reply): the registered office BSSID first, the location fix second. It labels the evidence; it never changes what is
// accepted or refused (that stays with checkPunchLocation / the tracking decision), so the review workflows are unchanged.
// GNSS_UNAVAILABLE / WIFI_UNAVAILABLE are also qualifiers: a missing GPS-provider fix never makes the Wi-Fi less true,
// and a failed / stale / off scan is never evidence of being outside.

export const ATTENDANCE_STATES = ['INSIDE_CONFIRMED', 'INSIDE_PROBABLE', 'OUTSIDE_CONFIRMED', 'LOCATION_UNCERTAIN',
  'WIFI_UNAVAILABLE', 'GNSS_UNAVAILABLE', 'REVIEW_REQUIRED'] as const;
export type AttendanceState = (typeof ATTENDANCE_STATES)[number];

export interface StateEvidence {
  /** a mocked / fake location reported by the phone */
  mocked: boolean;
  /** wifiDisagreement(): 'gnss' = a fresh precise GPS-provider fix far away contradicts the office Wi-Fi */
  conflict: 'gnss' | 'fused_unverified' | 'none';
  /** the office Wi-Fi as it counts (after a GNSS conflict dropped it): connected / heard loudly / heard faintly / not */
  wifi: 'connected' | 'strong' | 'weak' | null;
  /** the phone's scan status (scanReportOf) */
  scan: string;
  /** the fresh GPS-provider fix, if any: its accuracy and distance beyond the office (m) */
  gnss: { acc: number; distanceM: number | null } | null;
  /** what the location fix the phone reported says on its own */
  gps: 'inside' | 'outside' | 'uncertain' | null;
}

export function attendanceState(e: StateEvidence): { state: AttendanceState; qualifiers: AttendanceState[] } {
  const q: AttendanceState[] = [];
  const scanUsable = e.scan === 'ok' || e.wifi === 'connected';
  if (!scanUsable) q.push('WIFI_UNAVAILABLE');
  if (!e.gnss) q.push('GNSS_UNAVAILABLE');
  const out = (state: AttendanceState) => ({ state, qualifiers: q.filter((x) => x !== state) });
  if (e.mocked || e.conflict === 'gnss') return out('REVIEW_REQUIRED');
  if (e.wifi === 'connected' || e.wifi === 'strong') {
    if (e.conflict !== 'fused_unverified') return out('INSIDE_CONFIRMED');
    // the reported location is far, as indoors it is computed from the Wi-Fi itself: a GPS-provider fix in the office
    // settles it; without one the Wi-Fi still decides, but as «probable» (flagged wifi_gps_disagree for review)
    const gnssAgrees = e.gnss !== null && e.gnss.distanceM !== null && e.gnss.distanceM <= e.gnss.acc;
    return out(gnssAgrees ? 'INSIDE_CONFIRMED' : 'INSIDE_PROBABLE');
  }
  if (e.gps === 'inside') return out('INSIDE_PROBABLE');
  if (e.wifi === 'weak') return out('LOCATION_UNCERTAIN');
  if (!scanUsable) return out('WIFI_UNAVAILABLE');
  if (e.gps === 'outside') return out('OUTSIDE_CONFIRMED');
  return out('LOCATION_UNCERTAIN');
}

// ------------------------------------------------------------------------------------------------ 2026-12-06
// The office's NETWORK ECHO: the remote point where the phones' network (Wi-Fi) location puts the office routers.
// Production 12-05 / 12-06: the fused location — and on some phones the GPS_PROVIDER fix too (14.8 m, fresh) — came
// back at the SAME point ~1.9 km away, on different phones, while they were connected to / hearing the office router.
// A reading there is the office's own Wi-Fi seen through a wrong database, not a place the employee went:
//  • it never confirms an exit (tracking, the phone's own alarm, the automatic check-out) — unless a fresh, working scan
//    did NOT hear the office at that reading (then it is ordinary GPS evidence again);
//  • a GPS-provider fix there is not independent: it never contradicts the Wi-Fi, never marks an access point as
//    «heard far away».
// Learnt only from the evidence: readings where a registered office access point was connected / heard loudly while
// the fused location was far (evidence_why «…:fused_far», 106), by at least ECHO_OBSERVERS different employees within
// ECHO_DAYS — so one person's travelling hotspot never turns their home into an «echo».

/** a reading this close to a learnt echo point (m) is that echo — the echo repeats to the digit (frozen network point);
 *  150 m covers its reported accuracy (14–49 m in production) twice over, far below the 1.9 km it sits from the office */
export const ECHO_RADIUS_M = 150;
export const ECHO_OBSERVERS = 2;
export const ECHO_DAYS = 14;

/** the learnt echo points (rounded to ~11 m; at most 10), [] before 106 */
export async function officeEchoes(q: Q, now: Date): Promise<{ lat: number; lng: number }[]> {
  try {
    const rows = (await q.query(`
      SELECT round(lat::numeric, 4)::float8 AS lat, round(lng::numeric, 4)::float8 AS lng
        FROM tracking_pings
       WHERE at > $1::timestamptz - make_interval(days => $2) AND at <= $1 AND evidence_why LIKE 'office_wifi%:fused_far%'
       GROUP BY 1, 2 HAVING count(DISTINCT employee_id) >= $3
       ORDER BY count(*) DESC LIMIT 10`, [now, ECHO_DAYS, ECHO_OBSERVERS])).rows;
    return rows.map((r: any) => ({ lat: Number(r.lat), lng: Number(r.lng) }));
  } catch (e: any) {
    if (e?.code === '42703' || e?.code === '42P01') return []; // 106 not installed
    throw e;
  }
}

/** is this point one of the office's echo points? */
export function atEcho(p: { lat: number; lng: number } | null | undefined, echoes: { lat: number; lng: number }[]): boolean {
  if (!p || !Number.isFinite(p.lat) || !Number.isFinite(p.lng)) return false;
  return echoes.some((e) => haversineM(p.lat, p.lng, e.lat, e.lng) <= ECHO_RADIUS_M);
}

// ------------------------------------------------------------------------------------------------ 2026-12-06
// 104 — the automatic check-out records a departure only when it is PROVEN (it closes the attendance record): a
// confirmed exit alone (enough for the alarm) is not. Proof, Wi-Fi first:
//  • the office has registered access points: a fresh, working scan did not hear any of them AND the location is
//    outside (OUTSIDE_CONFIRMED) — never a stale / failed / missing / switched-off scan;
//  • the office has none (the Wi-Fi cannot speak): a fresh, precise GPS-provider fix outside, next to a reported
//    location outside (two readings agreeing; the fused location alone is never proof);
//  • never on the office's network echo, never a fake location.
// Anything else = uncertain: the record stays open, the follow-up keeps watching (the departure time is kept, so the
// check-out, once proven, is at the time he actually left).
export const PROOF_GNSS_ACC_M = 50;
export function departureProof(e: { mocked: boolean; evidence: 'inside' | 'outside' | null; echo: boolean; state: AttendanceState | null;
  officeHasWifi: boolean; gnss: { acc: number; distanceM: number | null } | null; marginM: number }): 'office_wifi_absent' | 'gnss' | null {
  if (e.mocked || e.echo || e.evidence !== 'outside') return null;
  if (e.officeHasWifi) return e.state === 'OUTSIDE_CONFIRMED' ? 'office_wifi_absent' : null;
  const g = e.gnss;
  return g && g.acc <= PROOF_GNSS_ACC_M && g.distanceM !== null && g.distanceM > e.marginM + g.acc ? 'gnss' : null;
}

// ------------------------------------------------------------------------------------------------ 2026-12-07
// The employee's ring (owner, 2026-12-07): the phone rings ONLY for an unauthorized departure, and the departure is
// established Wi-Fi FIRST. Per reading of one phone, the office Wi-Fi is:
//  • present     — connected to a registered office access point, or a fresh scan heard one (loud or faint);
//  • absent      — a fresh, SUCCESSFUL scan (status ok, it heard other networks) heard none of the registered ones;
//  • unavailable — anything else: a failed / stale / missing scan, Wi-Fi off, no permission, location off, an older app,
//                  a GPS-provider fix that contradicts the Wi-Fi (a travelling access point). NEVER a disappearance.
// A departure is confirmed when
//  • 'wifi_absent_twice': two successful scans at least WIFI_DEPARTURE_GAP_S apart heard none of the office's access
//    points, with no scan hearing one in between (unavailable readings in between neither count nor break the run); or
//  • 'wifi_absent_gps':   a successful scan heard none AND the location says outside (GPS supports, never decides).
// GPS alone, a fake location alone, or an office with no registered access point never rings.
export const WIFI_DEPARTURE_GAP_S = 60;
export const WIFI_DEPARTURE_RUN_MAX_MIN = 20;
export type WifiRingSide = 'present' | 'absent' | 'unavailable';

/** the office Wi-Fi at one reading, for the ring (from wifiSide() and the phone's scan status) */
export function wifiRingSide(side: string, scanStatus: string, radioOff = false): WifiRingSide {
  if (side === 'connected' || side === 'strong' || side === 'weak') return 'present';
  // 2026-12-07: a scan made with the Wi-Fi switched off («scanning always available») still proves the office is heard,
  // but never that it is gone — Wi-Fi off is no departure evidence
  if (side === 'absent' && scanStatus === 'ok' && !radioOff) return 'absent';
  return 'unavailable';
}

export function wifiFirstDeparture(e: { officeHasWifi: boolean; wifi: WifiRingSide; gpsOutside: boolean;
  absentSince: Date | null; at: Date }): 'wifi_absent_twice' | 'wifi_absent_gps' | null {
  if (!e.officeHasWifi || e.wifi !== 'absent') return null;
  if (e.gpsOutside) return 'wifi_absent_gps';
  const since = e.absentSince;
  if (!since) return null;
  const s = (e.at.getTime() - since.getTime()) / 1000;
  return s >= WIFI_DEPARTURE_GAP_S && s <= WIFI_DEPARTURE_RUN_MAX_MIN * 60 ? 'wifi_absent_twice' : null;
}

/** an approved permission / visit covers a departure that started at [runStart]: no ring (an overdue return is the
 *  managers' «outing_overdue_watch», never a ring on the employee's phone) */
export function departureAuthorized(outing: { expected_return_at: Date | string } | null | undefined, runStart: Date): boolean {
  return !!outing && runStart.getTime() <= new Date(outing.expected_return_at).getTime();
}

// ------------------------------------------------------------------------------------------------ 2026-12-07 (2)
// ONE DEPARTURE = ONE RING FOR THE EMPLOYEE, HOWEVER MANY PHONES. The departure belongs to the employee, not to a phone:
// the server owns it. A «departure episode» opens with the employee's ring (its `unauthorized_exit_self` notification,
// keyed `unauthorized_exit_self:<employee>:<run start ms>`) and stays open the rest of that day until the phone asking
// for a new one has heard the office Wi-Fi since (it came back) — so a second phone, a sliding 20-minute window, a
// replayed or late reading never open a second one. Decided under a per-employee transaction lock: two phones asking at
// the same moment get one «yes».

export const EXIT_RING_KEY = /^unauthorized_exit_self:[^:]+:([0-9]+)$/;

/** a per-employee lock held until the transaction ends (two phones' readings are decided one after the other) */
export async function lockExitEpisodes(q: Q, employeeId: string): Promise<void> {
  await q.query(`SELECT pg_advisory_xact_lock(hashtext('exit_ring:' || $1::text))`, [employeeId]);
}

/**
 * The start of the employee's open departure episode — the latest ring of [sameDay] — unless the phone [deviceKey] heard
 * the office Wi-Fi after it (returned: its reading «connected / strong / weak», or the phone's own word that it heard it
 * [presentAgoSec] seconds ago). null = no open episode for this phone: a confirmed departure of it is a new one.
 */
export async function openExitEpisode(q: Q, e: { employeeId: string; deviceKey: string; now: Date; sameDay: (d: Date) => boolean;
  presentAgoSec: number | null; diag: boolean }): Promise<Date | null> {
  const r = await one(q, `SELECT max(substring(dedupe_key from '^unauthorized_exit_self:[^:]+:([0-9]+)$')::bigint) AS t
                            FROM notifications WHERE recipient_id = $1 AND type = 'unauthorized_exit_self'`, [e.employeeId]);
  const t = r?.t == null ? null : new Date(Number(r.t));
  if (!t || !e.sameDay(t) || t.getTime() > e.now.getTime()) return null;
  if (e.presentAgoSec !== null && e.now.getTime() - e.presentAgoSec * 1000 > t.getTime()) return null;
  if (e.diag) {
    const back = await one(q, `SELECT 1 FROM tracking_pings WHERE employee_id = $1 AND device_key = $2 AND at > $3 AND at <= $4
                                  AND wifi_side IN ('connected', 'strong', 'weak') LIMIT 1`, [e.employeeId, e.deviceKey, t, e.now]);
    if (back) return null;
  }
  return t;
}

/** the phone's «N seconds ago» numbers (a claim's run start, its last office Wi-Fi): a whole number in range, else null */
export function agoSec(v: unknown, max: number): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= max ? Math.round(v) : null;
}
