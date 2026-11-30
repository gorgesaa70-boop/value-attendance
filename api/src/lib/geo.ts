/**
 * Office geofence geometry and the attendance location decision — pure functions (no database), shared by check-in,
 * «I'm back», and the in-shift follow-up. Checked against fixed vectors (api/test/fixtures/geo-vectors.json,
 * place-vectors.json). The Flutter app has NO mirror yet: its own exit alarm still uses the office circle (open item).
 *
 * Rules (2026-11-28, Workstream 1):
 *  - the office is a polygon of ordered vertices when one has been configured and validated; until then the existing
 *    circle (centre + radius) keeps working unchanged;
 *  - a point ON the boundary (within BOUNDARY_TOLERANCE_M) counts as inside — the same answer everywhere;
 *  - a location is accepted for attendance only when its centre is inside AND its accuracy is within the company's
 *    limit AND it is fresh; the boundary is never widened by the accuracy, and a centre outside is never accepted
 *    because its accuracy circle overlaps the office;
 *  - anything that cannot be established is "uncertain": not attendance — the employee is asked to retry.
 */

export interface LatLng { lat: number; lng: number }
export interface Office { lat: number; lng: number; radius_m: number; polygon?: LatLng[] | null }

export const BOUNDARY_TOLERANCE_M = 0.05;
export const MIN_VERTICES = 3;
export const MAX_VERTICES = 100;
/** a footprint smaller than this is a mistake (two taps on the same spot), larger is not an office */
export const MIN_AREA_M2 = 4;
export const MAX_AREA_M2 = 1_000_000;
const R = 6371000;
const RAD = Math.PI / 180;

export function haversineM(lat1: number, lng1: number, lat2: number, lng2: number) {
  const dLat = (lat2 - lat1) * RAD, dLng = (lng2 - lng1) * RAD;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * RAD) * Math.cos(lat2 * RAD) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}

/** metres east / north of an origin (equirectangular — exact enough for an office-sized area) */
function project(p: LatLng, o: LatLng): [number, number] {
  return [(p.lng - o.lng) * RAD * R * Math.cos(o.lat * RAD), (p.lat - o.lat) * RAD * R];
}

function origin(poly: LatLng[]): LatLng {
  return { lat: poly.reduce((s, v) => s + v.lat, 0) / poly.length, lng: poly.reduce((s, v) => s + v.lng, 0) / poly.length };
}

function segDist(px: number, py: number, ax: number, ay: number, bx: number, by: number) {
  const dx = bx - ax, dy = by - ay;
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function orient(ax: number, ay: number, bx: number, by: number, cx: number, cy: number) {
  const v = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
  return Math.abs(v) < 1e-9 ? 0 : v > 0 ? 1 : -1;
}

function onSeg(ax: number, ay: number, bx: number, by: number, cx: number, cy: number) {
  return Math.min(ax, bx) - 1e-9 <= cx && cx <= Math.max(ax, bx) + 1e-9 && Math.min(ay, by) - 1e-9 <= cy && cy <= Math.max(ay, by) + 1e-9;
}

function segmentsIntersect(a: [number, number], b: [number, number], c: [number, number], d: [number, number]) {
  const o1 = orient(a[0], a[1], b[0], b[1], c[0], c[1]), o2 = orient(a[0], a[1], b[0], b[1], d[0], d[1]);
  const o3 = orient(c[0], c[1], d[0], d[1], a[0], a[1]), o4 = orient(c[0], c[1], d[0], d[1], b[0], b[1]);
  if (o1 !== o2 && o3 !== o4) return true;
  if (o1 === 0 && onSeg(a[0], a[1], b[0], b[1], c[0], c[1])) return true;
  if (o2 === 0 && onSeg(a[0], a[1], b[0], b[1], d[0], d[1])) return true;
  if (o3 === 0 && onSeg(c[0], c[1], d[0], d[1], a[0], a[1])) return true;
  if (o4 === 0 && onSeg(c[0], c[1], d[0], d[1], b[0], b[1])) return true;
  return false;
}

export type PolygonCheck = { ok: true; vertices: LatLng[]; areaM2: number } | { ok: false; error: string; reason: string };

/**
 * Validates an office footprint: 3–100 ordered vertices (the closing vertex optional), real coordinates, no repeated
 * vertex, no self-intersection, a sensible area. Returns the cleaned vertex list (open ring, 7 decimals).
 */
export function validatePolygon(input: unknown): PolygonCheck {
  if (!Array.isArray(input)) return { ok: false, reason: 'polygon_not_list', error: 'The office boundary must be a list of points' };
  const pts: LatLng[] = [];
  for (const v of input) {
    const lat = Number((v as any)?.lat), lng = Number((v as any)?.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      return { ok: false, reason: 'polygon_bad_point', error: 'A boundary point has an invalid latitude / longitude' };
    }
    pts.push({ lat: Math.round(lat * 1e7) / 1e7, lng: Math.round(lng * 1e7) / 1e7 });
  }
  if (pts.length > 1 && pts[0].lat === pts[pts.length - 1].lat && pts[0].lng === pts[pts.length - 1].lng) pts.pop();
  if (pts.length < MIN_VERTICES) return { ok: false, reason: 'polygon_too_few', error: `The office boundary needs at least ${MIN_VERTICES} points` };
  if (pts.length > MAX_VERTICES) return { ok: false, reason: 'polygon_too_many', error: `The office boundary can have at most ${MAX_VERTICES} points` };
  const o = origin(pts);
  const xy = pts.map((p) => project(p, o));
  for (let i = 0; i < xy.length; i++) {
    for (let j = i + 1; j < xy.length; j++) {
      if (Math.hypot(xy[i][0] - xy[j][0], xy[i][1] - xy[j][1]) < 0.01) {
        return { ok: false, reason: 'polygon_duplicate_point', error: 'The office boundary repeats the same point' };
      }
    }
  }
  const n = xy.length;
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      // neighbouring edges share a vertex: not an intersection
      if (j === i + 1 || (i === 0 && j === n - 1)) continue;
      if (segmentsIntersect(xy[i], xy[(i + 1) % n], xy[j], xy[(j + 1) % n])) {
        return { ok: false, reason: 'polygon_self_intersecting', error: 'The office boundary crosses itself — draw the points in order around the office' };
      }
    }
  }
  let area2 = 0;
  for (let i = 0; i < n; i++) area2 += xy[i][0] * xy[(i + 1) % n][1] - xy[(i + 1) % n][0] * xy[i][1];
  const areaM2 = Math.abs(area2) / 2;
  if (areaM2 < MIN_AREA_M2) return { ok: false, reason: 'polygon_too_small', error: 'The office boundary is too small' };
  if (areaM2 > MAX_AREA_M2) return { ok: false, reason: 'polygon_too_large', error: 'The office boundary is too large' };
  return { ok: true, vertices: pts, areaM2: Math.round(areaM2 * 10) / 10 };
}

/**
 * Signed distance (metres) from a point to the polygon's boundary: ≤ 0 inside (a point within the tolerance of an edge
 * is 0 = on the boundary = inside), > 0 outside.
 */
export function signedDistanceToPolygonM(p: LatLng, poly: LatLng[]): number {
  const o = origin(poly);
  const [px, py] = project(p, o);
  const xy = poly.map((v) => project(v, o));
  let min = Infinity, inside = false;
  for (let i = 0, j = xy.length - 1; i < xy.length; j = i++) {
    const [xi, yi] = xy[i], [xj, yj] = xy[j];
    min = Math.min(min, segDist(px, py, xi, yi, xj, yj));
    if ((yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) inside = !inside;
  }
  if (min <= BOUNDARY_TOLERANCE_M) return 0;
  return inside ? -min : min;
}

export type PointPlace = 'inside' | 'boundary' | 'outside';
export function pointInPolygon(p: LatLng, poly: LatLng[]): PointPlace {
  const d = signedDistanceToPolygonM(p, poly);
  return d === 0 ? 'boundary' : d < 0 ? 'inside' : 'outside';
}

/** the polygon an office row carries, when it is a valid one (anything else → the circle is used) */
export function officePolygon(o: Office): LatLng[] | null {
  if (!o.polygon) return null;
  const v = validatePolygon(o.polygon);
  return v.ok ? v.vertices : null;
}

/** Signed distance to the office: polygon when configured, else the circle (distance − radius). ≤ 0 = inside. */
export function officeSignedDistanceM(p: LatLng, o: Office): number {
  const poly = officePolygon(o);
  if (poly) return signedDistanceToPolygonM(p, poly);
  const d = haversineM(p.lat, p.lng, o.lat, o.lng) - o.radius_m;
  return Math.abs(d) <= BOUNDARY_TOLERANCE_M ? 0 : d;
}

export function geofenceMethod(o: Office): 'polygon' | 'circle' {
  return officePolygon(o) ? 'polygon' : 'circle';
}

// ------------------------------------------------------------------ the attendance decision
//
// What a phone reading can prove. The reported accuracy (Android: the radius of ~68 % confidence) is a circle around
// the centre point; the person is somewhere in that circle. So:
//   - verified INSIDE   the circle lies inside the office (within an explicit, administrator-set boundary tolerance);
//   - verified OUTSIDE  the whole circle is outside the office;
//   - UNCERTAIN         anything else (the circle crosses the boundary, or the accuracy is worse than the limit) —
//                       never "outside", never accepted: the employee is asked for a fresh reading.
// The polygon is never grown to absorb a weak reading: a tolerance, when the company sets one, is a visible setting
// recorded with every decision.

/** how strictly the new model decides (until the owner switches to `enforce`, decisions keep today's acceptance rule) */
export type LocationPolicyMode = 'monitor' | 'enforce';

/** today's acceptance rule (the API before 090): centre inside the office and accuracy within 200 m */
export const LEGACY_MAX_ACCURACY_M = 200;

export interface LocationPolicy {
  /** enforce: a reading whose accuracy is worse than this can never verify presence */
  maxAccuracyM: number;
  /** enforce: how far (m) the accuracy circle may reach past the office boundary and still count as inside */
  boundaryToleranceM: number;
  /** a reading older than this when it was sent (or, on the server's clock, older than this + the clock tolerance) is stale */
  maxAgeSeconds: number;
  /** the phone's clock may differ from the server's by at most this (network delay included) */
  maxClockSkewSeconds: number;
  /** a request that took longer than this to reach the server is a delayed submission (retry) */
  maxNetworkDelaySeconds: number;
  /** a request without location time metadata (an old app build) is refused */
  requireFixTime: boolean;
  /** monitor: today's acceptance rule decides, the new verdict is recorded beside it · enforce: the new verdict decides */
  mode: LocationPolicyMode;
}

export interface LocationEvidence {
  lat: number; lng: number; accuracyM: number;
  /** the time the GPS fix was taken (device clock), when the app sent it */
  fixAt?: Date | null;
  /** the device's own time when it sent the request (device clock) */
  clientAt?: Date | null;
  /** the app declares the new location format (fix time + send time always present) */
  schema?: number | null;
  /** the device said the fix comes from a mock provider */
  mocked: boolean;
  /** what the device could tell about mock detection: 'clean' (checked, not mocked) / 'unavailable' / null (old app) */
  mockDetection?: 'clean' | 'mocked' | 'unavailable' | null;
  /** locationSchema 3: how the phone got the fix — readings kept, their spread (m), whether they settled, whether the
   *  OS gave only an approximate location, whether every reading was identical */
  samples?: number | null; spreadM?: number | null; stable?: boolean | null; approximate?: boolean; frozen?: boolean;
}

export type LocationReason =
  | 'mock_location' | 'location_invalid' | 'location_time_missing' | 'app_update_required' | 'location_time_invalid'
  | 'device_clock_mismatch' | 'submission_delayed' | 'location_stale'
  | 'accuracy_insufficient' | 'location_uncertain' | 'outside_office'
  /** the phone gave only an approximate location (precise location off for the app) */
  | 'approximate_location'
  /** readings a fake-location app would give: frozen to the last digit, or a jump no one can travel */
  | 'location_suspicious';

export type LocationStatus = 'inside' | 'outside' | 'uncertain' | 'stale' | 'invalid' | 'refused';

export interface PlaceVerdict { status: 'inside' | 'outside' | 'uncertain'; reason?: 'accuracy_insufficient' | 'location_uncertain' | 'outside_office' }

export interface LocationVerdict {
  status: LocationStatus;
  /** why it is not 'inside' (absent when inside) */
  reason?: LocationReason;
  method: 'polygon' | 'circle';
  /** signed distance to the nearest office (≤ 0 inside), rounded to 0.1 m */
  distanceM: number;
  accuracyM: number;
  /** fix age on the device clock (send time − fix time) */
  ageSeconds: number | null;
  /** fix age on the server's clock (server receive time − fix time) */
  serverAgeSeconds: number | null;
  /** device clock − server clock at receipt (negative = phone behind, or the network delay) */
  clockSkewSeconds: number | null;
  mode: LocationPolicyMode;
  /** the new model's verdict on the place (recorded in both modes; decides in enforce) */
  strict: PlaceVerdict;
  /** today's acceptance rule on the place (decides in monitor) */
  legacy: PlaceVerdict;
  /** what the evidence record keeps about mock detection */
  mock: 'mocked' | 'clean' | 'unavailable' | 'not_reported';
  /** odd values worth a look by an administrator — never a fraud verdict by themselves */
  signals: string[];
}

/**
 * The new place rule — geometric, same in the app and the server. `d` = signed distance from the centre to the office
 * boundary (≤ 0 inside), `acc` = the reported accuracy radius.
 */
export function strictPlace(d: number, acc: number, maxAccuracyM: number, toleranceM: number): PlaceVerdict {
  if (d > 0 && d >= acc) return { status: 'outside', reason: 'outside_office' };      // the whole circle is outside
  if (acc > maxAccuracyM) return { status: 'uncertain', reason: 'accuracy_insufficient' };
  if (d <= 0 && acc + d <= toleranceM) return { status: 'inside' };                  // the circle stays inside (± tolerance)
  return { status: 'uncertain', reason: 'location_uncertain' };                      // the circle crosses the boundary
}

/** today's rule, with one correction: a centre just outside with a wide circle is «uncertain», not «outside» */
export function legacyPlace(d: number, acc: number): PlaceVerdict {
  if (d > 0) return d >= acc ? { status: 'outside', reason: 'outside_office' } : { status: 'uncertain', reason: 'location_uncertain' };
  if (acc > LEGACY_MAX_ACCURACY_M) return { status: 'uncertain', reason: 'accuracy_insufficient' };
  return { status: 'inside' };
}

/**
 * Decides whether one location reading proves the employee is inside the office. Pure: the caller passes the server's
 * receive time, the offices and the policy. Order: invalid data → confirmed mock → time (against the server clock) →
 * place. A new app build (schema ≥ 2) is always held to the time checks; an old build without time metadata is
 * accepted only while the company still allows it (requireFixTime off and mode monitor), and is marked as such.
 */
export function assessLocation(e: LocationEvidence, offices: Office[], policy: LocationPolicy, serverNow: Date = new Date()): LocationVerdict {
  const signals: string[] = [];
  const mock: LocationVerdict['mock'] = e.mocked ? 'mocked'
    : e.mockDetection === 'clean' ? 'clean' : e.mockDetection === 'unavailable' ? 'unavailable' : 'not_reported';
  const nearest = offices.reduce<{ d: number; o: Office | null }>((best, o) => {
    const d = officeSignedDistanceM(e, o);
    return d < best.d ? { d, o } : best;
  }, { d: Infinity, o: null });
  const method = nearest.o ? geofenceMethod(nearest.o) : 'circle';
  const distanceM = Number.isFinite(nearest.d) ? Math.round(nearest.d * 10) / 10 : Infinity;
  const acc = e.accuracyM;
  const strict = strictPlace(nearest.d, acc, policy.maxAccuracyM, policy.boundaryToleranceM);
  const legacy = legacyPlace(nearest.d, acc);
  let ageSeconds: number | null = null, serverAgeSeconds: number | null = null, clockSkewSeconds: number | null = null;
  const out = (status: LocationStatus, reason?: LocationReason): LocationVerdict =>
    ({ status, reason, method, distanceM, accuracyM: acc, ageSeconds, serverAgeSeconds, clockSkewSeconds, mode: policy.mode, strict, legacy, mock, signals });
  const sec = (ms: number) => Math.round(ms / 100) / 10;

  // invalid / inconsistent data
  if (!Number.isFinite(e.lat) || !Number.isFinite(e.lng) || !Number.isFinite(acc) || acc < 0 || (e.lat === 0 && e.lng === 0)) {
    return out('invalid', 'location_invalid');
  }
  if (acc === 0) signals.push('accuracy_zero');
  if (e.mocked || e.mockDetection === 'mocked') return out('refused', 'mock_location');

  // time, checked against the server's clock
  const now = serverNow.getTime();
  const newClient = (e.schema ?? 0) >= 2;
  if (e.clientAt) {
    clockSkewSeconds = sec(e.clientAt.getTime() - now);
    if (Math.abs(clockSkewSeconds) > policy.maxClockSkewSeconds) return out('invalid', 'device_clock_mismatch');
    if (-clockSkewSeconds > policy.maxNetworkDelaySeconds) return out('stale', 'submission_delayed');
  } else if (newClient) {
    return out('invalid', 'location_time_missing');
  }
  if (e.fixAt) {
    serverAgeSeconds = sec(now - e.fixAt.getTime());
    if (e.clientAt) {
      ageSeconds = sec(e.clientAt.getTime() - e.fixAt.getTime());
      if (ageSeconds < -5) return out('invalid', 'location_time_invalid'); // taken after it was sent: impossible
    } else {
      signals.push('client_time_missing');
    }
    if (serverAgeSeconds < -policy.maxClockSkewSeconds) return out('invalid', 'location_time_invalid'); // in the future
    if ((ageSeconds !== null && ageSeconds > policy.maxAgeSeconds) || serverAgeSeconds > policy.maxAgeSeconds + policy.maxClockSkewSeconds) {
      return out('stale', 'location_stale');
    }
  } else if (newClient) {
    return out('invalid', 'location_time_missing');
  } else {
    // an old app build: no time metadata at all
    signals.push('unverified_client');
    if (policy.requireFixTime || policy.mode === 'enforce') return out('invalid', 'app_update_required');
  }

  const place = policy.mode === 'enforce' ? strict : legacy;
  if (policy.mode === 'monitor' && strict.status !== legacy.status) signals.push(`strict_${strict.status}`);
  return place.status === 'inside' ? out('inside') : out(place.status, place.reason);
}

/**
 * One in-shift reading, for the exit follow-up: 'outside' only when the reading is trustworthy (accuracy within the
 * limit) and its whole accuracy circle is beyond the office + margin; 'inside' when the centre is within the office +
 * margin; else null
 * (unknown — never an exit, never a proof of staying).
 */
export function trackingPlace(p: LatLng & { accuracyM: number | null }, offices: Office[], marginM: number, maxAccuracyM: number): {
  place: 'inside' | 'outside' | null; distanceM: number | null;
} {
  if (!offices.length) return { place: null, distanceM: null };
  const d = Math.min(...offices.map((o) => officeSignedDistanceM(p, o)));
  const acc = p.accuracyM;
  if (acc === null || acc > maxAccuracyM) return { place: null, distanceM: d };
  // the company's «away margin» stays what it was: within it the employee still counts as in the office
  if (d <= marginM) return { place: 'inside', distanceM: d };
  if (d > marginM + acc) return { place: 'outside', distanceM: d };
  return { place: null, distanceM: d };
}
