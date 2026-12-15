import { createSign } from 'node:crypto';
import type { Q } from '../db.ts';
import { webPushTo } from './webpush.ts';

/**
 * Firebase Cloud Messaging (HTTP v1) sender — free, no card. Configured only by the
 * FCM_SERVICE_ACCOUNT environment variable (the service-account JSON, kept on Netlify, never in Git).
 * Without it, push is simply off and the in-app polling alerts keep working.
 */
interface ServiceAccount { project_id: string; client_email: string; private_key: string }

let account: ServiceAccount | null | undefined;
let cached: { token: string; exp: number } | null = null;

function sa(): ServiceAccount | null {
  if (account !== undefined) return account;
  try {
    const raw = process.env.FCM_SERVICE_ACCOUNT;
    const j = raw ? JSON.parse(raw.trim().startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8')) : null;
    account = j?.project_id && j?.client_email && j?.private_key ? j : null;
  } catch { account = null; }
  return account ?? null;
}

export const pushEnabled = () => sa() !== null;

const b64url = (s: string | Buffer) => Buffer.from(s).toString('base64url');

async function accessToken(a: ServiceAccount): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  if (cached && cached.exp - 60 > now) return cached.token;
  const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = b64url(JSON.stringify({ iss: a.client_email, scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 }));
  const sig = createSign('RSA-SHA256').update(`${head}.${claim}`).sign(a.private_key).toString('base64url');
  const r = await sendTwice(() => fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${head}.${claim}.${sig}` }),
    signal: AbortSignal.timeout(5000),
  }));
  if (!r?.ok) throw new Error(`fcm auth ${r?.status ?? 'unreachable'}`);
  const j = await r.json() as { access_token: string; expires_in: number };
  cached = { token: j.access_token, exp: now + j.expires_in };
  return j.access_token;
}

/**
 * Alerts that ring (full-screen, insistent) instead of a normal notification.
 * 2026-12-07 (owner): an employee's phone rings ONLY for their own unauthorized departure (`unauthorized_exit_self`,
 * confirmed Wi-Fi first — tracking.ts). The approver's alerts about their staff keep ringing (a request waiting for
 * them, an overdue return, a staff member's unauthorized exit). Everything else — the answer to the employee's own
 * request, their overdue-return reminder — is a normal notification.
 * 2026-12-08 (owner): «ابدأ عملك الآن» rings only when a manager sends it on purpose (`manager_call`, employee-call.ts):
 * never automatically.
 */
export const SELF_RING_TYPES: ReadonlySet<string> = new Set(['unauthorized_exit_self', 'manager_call']);
export const MANAGER_RING_TYPES: ReadonlySet<string> = new Set([
  'outing_awaiting', 'outing_extension_awaiting', 'outing_overdue_watch', 'unauthorized_exit',
]);
export const RING_TYPES: ReadonlySet<string> = new Set([...SELF_RING_TYPES, ...MANAGER_RING_TYPES]);

/**
 * 2026-12-15 (owner: high priority for the important ones only): news that needs nothing done now. Normal priority — a
 * sleeping phone shows it at its next wake-up instead of being woken for it. Every other type stays high.
 */
export const QUIET_TYPES: ReadonlySet<string> = new Set([
  'back_in_office', 'tracking_weak_gps', 'attendance_corrected', 'request_submitted', 'request_progress', 'lead_duplicate_resolved',
]);

/** Google busy or unreachable: one more try (a refusal is final). The same message twice shows once: its tag / id. */
async function sendTwice(send: () => Promise<Response>): Promise<Response | null> {
  const r = await send().catch(() => null);
  if (r && r.status !== 429 && r.status < 500) return r;
  await new Promise((f) => setTimeout(f, 400));
  return send().catch(() => null);
}

/** What a push did, device by device (diagnostics: dispatch ≠ delivery ≠ sound). */
export interface PushResult {
  fcm: { devices: number; sent: number; failed: number; removed: number; off?: boolean; error?: string };
  web: { devices: number; sent: number; failed: number; removed: number; off?: boolean };
}

/** Push one notification to every live device of an employee. Never throws (push is best-effort). */
/**
 * The push payload contract (v1): v · id (the notification row) · type · entity (what kind of record) · entityId
 * (which one). Strings only (FCM data). Additive: the current app reads id / type / entityId as before and ignores the
 * rest; a future in-app router may use `entity` to open the record.
 */
export interface PushMessage { id: string; type: string; title: string; body: string; entity?: string | null; entityId?: string | null }

export async function pushTo(q: Q, employeeId: string, m: PushMessage,
  only?: { sessionIds: string[] }): Promise<PushResult> {
  // [only]: just those signed-in phones (a phone of the account that is not being followed) — never the browser
  if (only) return { fcm: await fcmTo(q, employeeId, m, only.sessionIds), web: { devices: 0, sent: 0, failed: 0, removed: 0 } };
  const [fcm, web] = await Promise.all([fcmTo(q, employeeId, m), webPushTo(q, employeeId, { ...m, ring: RING_TYPES.has(m.type) })]);
  return { fcm, web };
}

async function fcmTo(q: Q, employeeId: string, m: PushMessage,
  sessionIds: string[] | null = null): Promise<PushResult['fcm']> {
  const out: PushResult['fcm'] = { devices: 0, sent: 0, failed: 0, removed: 0 };
  const a = sa();
  if (!a) return { ...out, off: true };
  try {
    const rows = await q.query<{ token: string }>(`
      SELECT p.token FROM push_tokens p JOIN sessions s ON s.id = p.session_id
       WHERE p.employee_id = $1 AND s.revoked_at IS NULL AND s.expires_at > now()
         AND ($2::uuid[] IS NULL OR s.id = ANY($2::uuid[]))`, [employeeId, sessionIds]);
    out.devices = rows.rows.length;
    if (!rows.rows.length) return out;
    const bearer = await accessToken(a);
    await Promise.all(rows.rows.map(async ({ token }) => {
      const r = await sendTwice(() => fetch(`https://fcm.googleapis.com/v1/projects/${a.project_id}/messages:send`, {
        method: 'POST', headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
        body: JSON.stringify({ message: RING_TYPES.has(m.type)
          // ring: data-only, so the app itself shows a full-screen ringing alert (even closed / locked)
          ? { token, data: { v: '1', id: m.id, type: m.type, entity: m.entity ?? '', entityId: m.entityId ?? '', title: m.title, body: m.body, ring: '1' },
              android: { priority: 'HIGH', ttl: '600s' } }
          // normal notification: shown by the system with the default sound
          : { token, notification: { title: m.title, body: m.body },
              data: { v: '1', id: m.id, type: m.type, entity: m.entity ?? '', entityId: m.entityId ?? '' },
              android: { priority: QUIET_TYPES.has(m.type) ? 'NORMAL' : 'HIGH', notification: { tag: m.id, channel_id: 'general_channel', default_sound: true, default_vibrate_timings: true } } } }),
        signal: AbortSignal.timeout(5000),
      }));
      if (r?.ok) { out.sent++; return; }
      out.failed++;
      if (r && (r.status === 404 || r.status === 400)) {
        const t = await r.text();
        // only a token Firebase says is dead goes (a bad message must never cost a working phone)
        if (/UNREGISTERED/.test(t) || (r.status === 400 && /registration token is not a valid FCM registration token/i.test(t))) {
          await q.query(`DELETE FROM push_tokens WHERE token = $1`, [token]);
          out.removed++;
        }
      }
    }));
  } catch (e) {
    // network / auth problem: the in-app alert still shows on the next poll
    out.error = e instanceof Error ? e.message.slice(0, 80) : 'error';
  }
  return out;
}
