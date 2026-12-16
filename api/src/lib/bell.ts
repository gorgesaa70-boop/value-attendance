import { createHmac } from 'node:crypto';
import { mirrorKey } from '../auth/mirror-ip.ts';
import { local } from './time.ts';
import type { Q } from '../db.ts';

/**
 * The notification bell (2026-12-15, owner: «يستيقظ لما يوصل الاشعار فقط»). Every open app asked for its notifications
 * every 20 s, day and night, so the free database never slept. In the quiet hours it now asks the Cloudflare Worker's bell
 * (api/cloudflare-proxy/worker.js) and comes here only when the bell rang, or once an hour (which also runs the reminders).
 * On only when NOTIFY_BELL_URL (the Worker's address) and MIRROR_SIGNING_KEY are set.
 *
 * 2026-12-16 (owner: the follow-up «تتبع أثناء العمل» is off for everyone): with no phone sending its location every five
 * minutes core can sleep inside the shift too, so the apps watch the bell all day and the minute heartbeat rests until the
 * next thing that is due. Followed again → the working hours are exactly as they were (nobodyFollowed, tracking.ts).
 */
const url = () => (process.env.NOTIFY_BELL_URL ?? '').trim().replace(/\/+$/, '');

/** outside the staff's day in Cairo: 20:45–11:30, and all of Friday (the weekly holiday). Everybody's own shift is
 *  12:00–20:00 (employees.work_start / work_end, not the 10:00–18:00 default schedule), with its reminders until 20:30.
 *  ponytail: fixed hours, because a resting beat must not read the database — change them here when the shift changes. */
export function quiet(now: Date): boolean {
  const l = local(now);
  return l.isoDow === 5 || l.minutes >= 20 * 60 + 45 || l.minutes < 11 * 60 + 30;
}

/** the minute heartbeat in the quiet hours: one beat in fifteen reaches the database (only where the bell is on) */
export const restingBeat = (now: Date): boolean => !!url() && quiet(now) && now.getUTCMinutes() % 15 !== 0;

const idOf = (key: string, employeeId: string) => createHmac('sha256', key).update(`bell-id|${employeeId}`).digest('hex').slice(0, 32);

const HOUR = 3600_000, HALF = HOUR / 2;
/** what the app may do now: watch this bell for so many seconds; null = keep asking as before. Every app looks again at the
 *  same moment — the end of the hour (an app that says `hours`: of each third hour) or of the quiet hours — so the
 *  database wakes once for all of them */
export function bellFor(employeeId: string, now: Date, hours = 1, allDay = false): { url: string; seconds: number } | null {
  const key = mirrorKey(), base = url();
  if (!key || !base || !(allDay || quiet(now))) return null;
  const t = now.getTime();
  let end = (Math.floor(t / (hours * HOUR)) + 1) * hours * HOUR;
  for (let x = (Math.floor(t / HALF) + 1) * HALF; x < end; x += HALF) if (!allDay && !quiet(new Date(x))) { end = x; break; }
  return { url: `${base}/__bell/${idOf(key, employeeId)}`, seconds: Math.max(1, Math.round((end - t) / 1000)) };
}

const at = (id: string): string | null => { const k = mirrorKey(), b = url(); return k && b ? `${b}/__bell/${idOf(k, id)}` : null; };
const readBell = async (u: string): Promise<string | null> => {
  const r = await fetch(u, { signal: AbortSignal.timeout(2000) }).catch(() => null);
  return r?.ok ? r.text() : null;
};

/** something new for this person (and the heartbeat looks). Best-effort, never throws: a lost ring waits for the safety look */
export async function ring(employeeId: string, now = new Date()): Promise<void> {
  const u = at(employeeId);
  if (u) await Promise.all([ringAt(u, now), ringBeat(now)]);
}

/** the marketing companies' apps: their notifications are made from the leads when they look, so a changed lead rings them all */
export const PARTNERS = 'partners';
export async function ringPartners(now = new Date()): Promise<void> {
  const u = at(PARTNERS);
  if (u) await ringAt(u, now);
}

/** something happened that may have moved what is due: the heartbeat looks at its next beat */
let beatRung = 0;
export async function ringBeat(now = new Date()): Promise<void> {
  const u = at('heartbeat');
  // the bell takes one ring a second; a burst (one notification to many people) is one ring
  if (!u || Math.abs(now.getTime() - beatRung) < 5000) return;
  beatRung = now.getTime();
  await ringAt(u, now);
}

/**
 * The minute heartbeat: after a beat that looked, this instance knows when something is next due and what the bell said
 * before it looked. Until then, while the bell is silent, the beats end without a database. A new instance knows nothing:
 * it looks (in the quiet hours: one beat in fifteen, as before).
 */
let rest: { bell: string; until: number } | null = null;
export async function beatRests(now: Date): Promise<{ rests: boolean; bell: string | null; rang: boolean }> {
  const u = at('heartbeat');
  const bell = u ? await readBell(u) : null;
  if (bell === null) return { rests: restingBeat(now), bell, rang: false };
  if (!rest) return { rests: restingBeat(now), bell, rang: false };
  const rang = rest.bell !== bell;
  return { rests: !rang && now.getTime() < rest.until, bell, rang };
}
/** `due`: when something is next due (null: look at every beat). After a ring the next beat looks once more: what rang may
 *  still have been being saved */
export function beatLooked(now: Date, seen: { bell: string | null; rang: boolean }, due: Date | null): void {
  rest = seen.bell === null || !due ? null : { bell: seen.bell, until: seen.rang ? now.getTime() + 30_000 : due.getTime() };
}

async function ringAt(at: string, now = new Date()): Promise<void> {
  const key = mirrorKey();
  if (!key) return;
  const ts = Math.floor(now.getTime() / 1000);
  const sig = `v1.${ts}.${createHmac('sha256', key).update(`bell|${ts}|${at.slice(-32)}`).digest('hex')}`;
  for (let i = 0; i < 2; i++) {
    const r = await fetch(at, { method: 'POST', headers: { 'x-va-bell-sig': sig }, signal: AbortSignal.timeout(2000) }).catch(() => null);
    if (r?.ok) return;
  }
  console.warn('notification bell: not rung');
}

/**
 * Value Aqar asks every minute or two, day and night, what changed here (GET /public/hooks/valueaqar/changes): each time
 * crm (its key) and realestate (the changes) woke to answer «nothing». A change rings this bell; while it is silent the
 * instance that already answered «nothing after N» to this key answers it again by itself — for three hours at most.
 */
const vaUrl = () => at('valueaqar-changes');
const VA_LOOK_MS = 3 * HOUR;
let vaNothing: { keyHash: string; after: number; bell: string; at: number } | null = null;
export async function valueAqarBell(): Promise<string | null> {
  const u = vaUrl();
  return u ? readBell(u) : null;
}
export function valueAqarStillNothing(keyHash: string, after: number, bell: string | null, now: Date): boolean {
  return !!vaNothing && bell !== null && vaNothing.bell === bell && vaNothing.keyHash === keyHash && vaNothing.after === after
    && now.getTime() - vaNothing.at < VA_LOOK_MS;
}
export function valueAqarAnswered(keyHash: string, after: number, bell: string | null, nothing: boolean, now: Date): void {
  vaNothing = nothing && bell !== null ? { keyHash, after, bell, at: now.getTime() } : null;
}
/** after a commit in realestate: rings when partner_changes grew since this instance last looked */
let vaLast: number | null = null;
export async function valueAqarChanged(realestate: Q): Promise<void> {
  const u = vaUrl();
  if (!u) return;
  const r = await realestate.query<{ id: number | null }>(`SELECT max(id) AS id FROM partner_changes WHERE source = 'valueaqar'`);
  const last = Number(r.rows[0]?.id ?? 0);
  if (last === vaLast) return;
  await ringAt(u);
  vaLast = last;
}
