/**
 * In-shift Confidence Engine (2026-11-30): no «left the office» verdict without enough evidence.
 *
 * Seen in production (28–29 Nov): 4 people raised ~100 exit alarms in two days. The phone's location kept flipping
 * between a precise GPS fix inside the office and network (Wi-Fi / cell) fixes outside it. A network fix comes back with
 * EXACTLY the same coordinates every time (the position of a Wi-Fi access point or a cell in Google's database), with a
 * «moderate» accuracy (28–375 m), and sometimes a jump of 2 km and back within minutes. One such reading used to be an
 * exit and the next GPS reading a «back in the office».
 *
 * The rules (pure — the ping handler applies them, tested on their own):
 *  1. Evidence filter: a reading counts as evidence of being OUTSIDE only when it is precise enough
 *     (≤ EXIT_EVIDENCE_MAX_ACC_M) and its whole accuracy circle is beyond the office + margin + a hysteresis band;
 *     a network «frozen point» (identical coordinates seen earlier, accuracy ≥ 25 m) and an impossible jump from the
 *     last trusted reading are never evidence at all.
 *  2. Hysteresis — leaving: one strong reading (≤ STRONG_ACC_M, clearly beyond the band) is enough; otherwise two
 *     outside readings at least CONFIRM_GAP_S apart, with no trusted inside reading between them. The phone is asked
 *     to send the second one quickly (recheckSeconds).
 *  3. Hysteresis — coming back: a precise inside reading (≤ RETURN_ACC_M), or two inside readings in a row.
 *  4. Readings in between say nothing: the state stays what it was.
 */
import { haversineM } from './geo.ts';

/** a reading less precise than this is never evidence of being outside */
export const EXIT_EVIDENCE_MAX_ACC_M = 75;
/** beyond the office + margin + the accuracy, a further band before a reading counts as outside (anti-jitter) */
export const EXIT_BAND_M = 15;
/** a reading this precise and clearly outside (≥ STRONG_BEYOND_M past the band) confirms an exit by itself */
export const STRONG_ACC_M = 20;
export const STRONG_BEYOND_M = 50;
/** two outside readings confirm an exit when at least this far apart in time (seconds) */
export const CONFIRM_GAP_S = 60;
/** an unconfirmed outside reading older than this no longer counts toward a confirmation (minutes) */
export const PENDING_MAX_MIN = 20;
/** a reading this precise confirms a return by itself */
export const RETURN_ACC_M = 35;
/** faster than this between two trusted readings = not a real move (km/h), judged past 500 m and 30 s */
export const TELEPORT_KMH = 150;
/** a «frozen point» (repeated identical coordinates) counts only at this accuracy or worse: a network fix */
export const FROZEN_MIN_ACC_M = 25;

export type Evidence = 'inside' | 'outside' | null;

export interface Reading { lat: number; lng: number; acc: number | null; at: Date }
export interface TrustedPoint { lat: number; lng: number; at: Date; inside: boolean }

/**
 * What one reading says. `distanceM` = signed distance to the nearest office (≤ 0 inside), `marginM` = the company's
 * away margin, `frozen` = these exact coordinates were already seen (network fix), `prev` = the last trusted reading.
 */
export function evidenceOf(r: Reading, distanceM: number | null, marginM: number, frozen: boolean, prev: TrustedPoint | null):
  { evidence: Evidence; why: string | null } {
  if (distanceM === null) return { evidence: null, why: 'no_office' };
  const acc = r.acc ?? Infinity;
  if (frozen && acc >= FROZEN_MIN_ACC_M) return { evidence: null, why: 'network_fix' };
  if (prev) {
    const dt = (r.at.getTime() - prev.at.getTime()) / 1000;
    const dm = haversineM(r.lat, r.lng, prev.lat, prev.lng);
    if (dt >= 30 && dm > 500 && (dm / 1000) / (dt / 3600) > TELEPORT_KMH) return { evidence: null, why: 'impossible_jump' };
  }
  if (distanceM <= marginM) return { evidence: acc <= 200 ? 'inside' : null, why: acc <= 200 ? null : 'weak' };
  if (acc > EXIT_EVIDENCE_MAX_ACC_M) return { evidence: null, why: 'weak' };
  if (distanceM > marginM + acc + EXIT_BAND_M) return { evidence: 'outside', why: null };
  return { evidence: null, why: 'edge' };
}

/** a precise reading clearly outside: an exit by itself */
export function strongOutside(r: Reading, distanceM: number, marginM: number): boolean {
  return (r.acc ?? Infinity) <= STRONG_ACC_M && distanceM >= marginM + (r.acc ?? 0) + EXIT_BAND_M + STRONG_BEYOND_M;
}

/**
 * The decision. `state` = the device's confirmed state (true inside / false outside / null unknown),
 * `pendingSince` = the first outside reading of the current unconfirmed run (null = none), `prevEvidence` = the
 * evidence of the device's previous reading.
 */
export function decide(o: { state: boolean | null; evidence: Evidence; reading: Reading; distanceM: number | null; marginM: number;
  pendingSince: Date | null; prevEvidence: Evidence }): { state: boolean | null; exitAt: Date | null; returned: boolean; recheckSeconds: number | null } {
  const { evidence, reading: r } = o;
  if (evidence === 'outside' && o.state !== false) {
    const pending = o.pendingSince && (r.at.getTime() - o.pendingSince.getTime()) <= PENDING_MAX_MIN * 60_000 ? o.pendingSince : null;
    if (strongOutside(r, o.distanceM!, o.marginM)) return { state: false, exitAt: pending ?? r.at, returned: false, recheckSeconds: null };
    if (pending && (r.at.getTime() - pending.getTime()) / 1000 >= CONFIRM_GAP_S) {
      return { state: false, exitAt: pending, returned: false, recheckSeconds: null };
    }
    // first outside reading (or too soon after it): not an exit yet — the phone sends another reading soon
    return { state: o.state, exitAt: null, returned: false, recheckSeconds: CONFIRM_GAP_S };
  }
  if (evidence === 'inside' && o.state === false) {
    const sure = (r.acc ?? Infinity) <= RETURN_ACC_M || o.prevEvidence === 'inside';
    return sure ? { state: true, exitAt: null, returned: true, recheckSeconds: null } : { state: false, exitAt: null, returned: false, recheckSeconds: CONFIRM_GAP_S };
  }
  if (evidence === 'inside') return { state: true, exitAt: null, returned: false, recheckSeconds: null };
  return { state: o.state, exitAt: null, returned: false, recheckSeconds: null };
}
