// «الموظفين دلوقتي» — where a checked-in employee is right now, from what his phones actually sent (2026-12-07).
//
// Production 2026-12-07: employees in the office (their every reading: the office Wi-Fi, connected, «inside_confirmed»)
// were listed «حاضر — مكانه مش متحدث» — the list had ONE answer for three different things:
//   1. «تتبع أثناء العمل» is off for him: the server never follows him, his phone sends nothing (by design);
//   2. his phone stopped sending (Android suspends the app in the background): the last reading, minutes ago, was a
//      confirmed office one;
//   3. no reading yet today (checked in early: the follow-up starts with the shift; or the phone never started).
// None of these is evidence of leaving. This says which one it is, with the time of the last reading, and tells a
// confirmed place (a fresh reading — the office Wi-Fi, or a precise fix) from a probable one (an older confirmed
// reading, or a fresh one that proves nothing new). It only describes: no exit, alarm, ring or deduction comes from it.

/** a reading this recent is «now» (the follow-up sends one every 5 minutes) */
export const PRESENCE_FRESH_MIN = 20;
/** a confirmed inside reading, followed by silence (nothing says he left), stays «probably inside» this long */
export const PRESENCE_HOLD_MIN = 60;

export type PresenceState = 'INSIDE_CONFIRMED' | 'INSIDE_PROBABLE' | 'OUTSIDE_CONFIRMED' | 'LOCATION_UNCERTAIN' | 'TRACKING_OFF';
export type PresenceReason = 'fresh' | 'phone_silent' | 'no_reading' | 'before_shift' | 'tracking_off';

export interface PresenceInput {
  now: Date;
  /** the company follow-up and his own «تتبع أثناء العمل» */
  trackingOn: boolean;
  /** today's shift start (minutes after local midnight), when known */
  shiftStartMin: number | null;
  /** now, in minutes after local midnight */
  nowMin: number;
  /** each of his phones today: its confirmed place (null = none yet) and its last reading */
  devices: { inside: boolean | null; lastPingAt: Date }[];
  /** his latest reading today (106 diagnosis): what the follow-up made of it and what the Wi-Fi side knew */
  lastPing: { at: Date; presence: string | null; wifiSide: string | null } | null;
  /** formats a time for the text (local HH:MM) */
  hhmm: (d: Date) => string;
}

export interface PresenceRow {
  status: string;
  tone: 'good' | 'info' | 'warn' | 'bad' | 'muted';
  state: PresenceState;
  reason: PresenceReason;
  /** the last reading this rests on (ISO), when there is one */
  since: string | null;
  qualifiers: string[];
}

const minutesBetween = (a: Date, b: Date) => (a.getTime() - b.getTime()) / 60000;

/** checked in, not checked out, no approved outing / leave: where his phones put him */
export function checkedInPresence(x: PresenceInput): PresenceRow {
  const row = (status: string, tone: PresenceRow['tone'], state: PresenceState, reason: PresenceReason, since: Date | null, qualifiers: string[] = []): PresenceRow =>
    ({ status, tone, state, reason, since: since ? since.toISOString() : null, qualifiers });
  const known = x.devices.filter((d) => d.inside !== null);
  const fresh = known.filter((d) => minutesBetween(x.now, d.lastPingAt) <= PRESENCE_FRESH_MIN);
  const newest = (ds: { lastPingAt: Date }[]) => ds.reduce<Date | null>((m, d) => (!m || d.lastPingAt > m ? d.lastPingAt : m), null);
  if (fresh.length) {
    // any phone confirmed outside right now = outside (unchanged: a confirmed exit, never a single weak reading)
    if (fresh.some((d) => d.inside === false)) return row('خارج المكتب بدون إذن', 'bad', 'OUTSIDE_CONFIRMED', 'fresh', newest(fresh.filter((d) => d.inside === false)));
    const at = newest(fresh)!;
    // the latest reading itself: confirmed (the office Wi-Fi / a precise fix) or only «still inside» (it proved nothing new)
    const lp = x.lastPing && minutesBetween(x.now, x.lastPing.at) <= PRESENCE_FRESH_MIN ? x.lastPing : null;
    const q = lp?.wifiSide === 'unavailable' ? ['WIFI_UNAVAILABLE'] : [];
    if (!lp || lp.presence === null || lp.presence === 'inside_confirmed') return row('داخل المكتب', 'good', 'INSIDE_CONFIRMED', 'fresh', at, q);
    return row(q.length ? 'غالبًا داخل المكتب — الواي فاي مش متاح على موبايله' : 'غالبًا داخل المكتب', 'info', 'INSIDE_PROBABLE', 'fresh', at, q);
  }
  // his phone reports, but nothing it sent today placed him (no office access point heard, a weak / edge GPS fix):
  // uncertain — never «outside» from that
  const reporting = x.devices.filter((d) => minutesBetween(x.now, d.lastPingAt) <= PRESENCE_FRESH_MIN);
  if (reporting.length) {
    const lp = x.lastPing && minutesBetween(x.now, x.lastPing.at) <= PRESENCE_FRESH_MIN ? x.lastPing : null;
    const off = lp?.wifiSide === 'unavailable';
    return row(off ? 'حاضر — مكانه مش مؤكد، الواي فاي مش متاح على موبايله' : 'حاضر — مكانه مش مؤكد', 'info', 'LOCATION_UNCERTAIN', 'fresh',
      newest(reporting), off ? ['WIFI_UNAVAILABLE'] : []);
  }
  // nothing fresh: never «outside» from silence
  if (!x.trackingOn) return row('حاضر — متابعة المكان مقفولة له', 'muted', 'TRACKING_OFF', 'tracking_off', null);
  const last = newest(x.devices);
  if (last) {
    const lastKnown = known.length ? known.reduce((m, d) => (d.lastPingAt > m.lastPingAt ? d : m)) : null;
    if (lastKnown?.inside === true && !known.some((d) => d.inside === false) && minutesBetween(x.now, lastKnown.lastPingAt) <= PRESENCE_HOLD_MIN) {
      return row(`غالبًا داخل المكتب — آخر تأكيد ${x.hhmm(lastKnown.lastPingAt)}`, 'info', 'INSIDE_PROBABLE', 'phone_silent', lastKnown.lastPingAt, ['STALE']);
    }
    return row(`حاضر — موبايله مبعتش مكانه من ${x.hhmm(last)}`, 'info', 'LOCATION_UNCERTAIN', 'phone_silent', last, ['STALE']);
  }
  if (x.shiftStartMin !== null && x.nowMin < x.shiftStartMin) {
    const h = Math.floor(x.shiftStartMin / 60), m = x.shiftStartMin % 60;
    return row(`حاضر — المتابعة تبدأ ${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`, 'info', 'LOCATION_UNCERTAIN', 'before_shift', null);
  }
  return row('حاضر — موبايله لسه مبعتش مكانه', 'info', 'LOCATION_UNCERTAIN', 'no_reading', null);
}
