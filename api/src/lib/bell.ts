import { createHmac } from 'node:crypto';
import { mirrorKey } from '../auth/mirror-ip.ts';
import { local } from './time.ts';
import type { Q } from '../db.ts';

/**
 * The notification bell (2026-12-15, owner: «يستيقظ لما يوصل الاشعار فقط»). Every open app asked for its notifications
 * every 20 s, day and night, so the free database never slept. In the quiet hours it now asks the Cloudflare Worker's bell
 * (api/cloudflare-proxy/worker.js) and comes here only when the bell rang, or once an hour (which also runs the reminders).
 * In working hours nothing changes. On only when NOTIFY_BELL_URL (the Worker's address) and MIRROR_SIGNING_KEY are set.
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
export function bellFor(employeeId: string, now: Date, hours = 1): { url: string; seconds: number } | null {
  const key = mirrorKey(), base = url();
  if (!key || !base || !quiet(now)) return null;
  const t = now.getTime();
  let end = (Math.floor(t / (hours * HOUR)) + 1) * hours * HOUR;
  for (let x = (Math.floor(t / HALF) + 1) * HALF; x < end; x += HALF) if (!quiet(new Date(x))) { end = x; break; }
  return { url: `${base}/__bell/${idOf(key, employeeId)}`, seconds: Math.max(1, Math.round((end - t) / 1000)) };
}

/** something new for this person. Best-effort, never throws: a lost ring waits for the hourly look. Outside the quiet
 *  hours nobody listens, so nothing is sent. */
export async function ring(employeeId: string, now = new Date()): Promise<void> {
  const b = bellFor(employeeId, now);
  if (b) await ringAt(b.url, now);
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
const vaUrl = () => { const k = mirrorKey(), b = url(); return k && b ? `${b}/__bell/${idOf(k, 'valueaqar-changes')}` : null; };
const VA_LOOK_MS = 3 * HOUR;
let vaNothing: { keyHash: string; after: number; bell: string; at: number } | null = null;
export async function valueAqarBell(): Promise<string | null> {
  const u = vaUrl();
  if (!u) return null;
  const r = await fetch(u, { signal: AbortSignal.timeout(2000) }).catch(() => null);
  return r?.ok ? r.text() : null;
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
