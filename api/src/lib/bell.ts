import { createHmac } from 'node:crypto';
import { mirrorKey } from '../auth/mirror-ip.ts';
import { local } from './time.ts';

/**
 * The notification bell (2026-12-15, owner: «يستيقظ لما يوصل الاشعار فقط»). Every open app asked for its notifications
 * every 20 s, day and night, so the free database never slept. In the quiet hours it now asks the Cloudflare Worker's bell
 * (api/cloudflare-proxy/worker.js) and comes here only when the bell rang, or once an hour (which also runs the reminders).
 * In working hours nothing changes. On only when NOTIFY_BELL_URL (the Worker's address) and MIRROR_SIGNING_KEY are set.
 */
const url = () => (process.env.NOTIFY_BELL_URL ?? '').trim().replace(/\/+$/, '');

/** the staff's quiet hours in Cairo: 21:00–08:00, and all of Friday (the weekly holiday) */
export function quiet(now: Date): boolean {
  const l = local(now);
  return l.isoDow === 5 || l.minutes >= 21 * 60 || l.minutes < 8 * 60;
}

const idOf = (key: string, employeeId: string) => createHmac('sha256', key).update(`bell-id|${employeeId}`).digest('hex').slice(0, 32);

/** what the app may do now: watch this bell for so many seconds (to the end of the hour); null = keep asking as before */
export function bellFor(employeeId: string, now: Date): { url: string; seconds: number } | null {
  const key = mirrorKey(), base = url();
  if (!key || !base || !quiet(now)) return null;
  return { url: `${base}/__bell/${idOf(key, employeeId)}`, seconds: 3600 - Math.floor(now.getTime() / 1000) % 3600 };
}

/** something new for this person. Best-effort, never throws: a lost ring waits for the hourly look. Outside the quiet
 *  hours nobody listens, so nothing is sent. */
export async function ring(employeeId: string, now = new Date()): Promise<void> {
  const b = bellFor(employeeId, now), key = mirrorKey();
  if (!b || !key) return;
  const ts = Math.floor(now.getTime() / 1000);
  const sig = `v1.${ts}.${createHmac('sha256', key).update(`bell|${ts}|${b.url.slice(-32)}`).digest('hex')}`;
  for (let i = 0; i < 2; i++) {
    const r = await fetch(b.url, { method: 'POST', headers: { 'x-va-bell-sig': sig }, signal: AbortSignal.timeout(2000) }).catch(() => null);
    if (r?.ok) return;
  }
  console.warn('notification bell: not rung');
}
