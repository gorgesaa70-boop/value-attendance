import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { isProductionRuntime } from './meta-signature.ts';
import { META_REQUEST_TIMEOUT_MS } from './meta-sync-limits.ts';

/**
 * Official Meta (Facebook Login) OAuth for the office's Meta connection — the manual-flow "code" grant, done on the server
 * (https://developers.facebook.com/docs/facebook-login/guides/advanced/manual-flow):
 *   1. an authorized person asks the API for the login dialog URL; the API signs a short-lived `state` bound to that person;
 *   2. Meta redirects the browser to the ONE configured redirect URI with `code` + `state`;
 *   3. the API checks the state, exchanges the code (server side, with the app secret) and keeps the long-lived token sealed.
 * The state is single-use: its nonce is recorded (hashed) in action_otps (082) at the start and consumed atomically at the
 * callback (modules/integrations.ts). Apart from metaFetch, nothing here talks to the network or the database, so every rule
 * is unit-tested on its own (test/meta-oauth.test.ts).
 *
 * Configuration (host environment, never in the repository — see docs/MARKETING_INTELLIGENCE_PROGRESS.md):
 *   META_APP_ID              the Meta app id (digits)
 *   META_APP_SECRET          that app's secret (its own setting — not META_APP_SECRETS, the webhook signing secrets)
 *   META_OAUTH_REDIRECT_URI  exactly the "Valid OAuth Redirect URI" registered on the Meta app: https://<api host>/public/meta/oauth/callback
 *   META_GRAPH_VERSION       optional, e.g. v26.0 (default below)
 *   SECRETS_KEY              required: signs the state and seals the token at rest (lib/secretbox.ts)
 */

/**
 * The Graph / Marketing API version of every Meta call (OAuth dialog and exchange, debug_token, pages, lead forms and
 * leads, webhooks subscription, campaign ads, campaign Insights). v25.0 (released 2026-02-18): the public changelogs of
 * v22.0–v25.0 list no change to any endpoint, field or parameter used here (review 2026-11-26; see
 * docs/MARKETING_INTELLIGENCE_PROGRESS.md). v21.0 is removed by Meta on 2027-01-21 and the Marketing API v21–v24 are
 * already past or near their end. Not yet exercised against Meta itself (no credentials here).
 */
export const DEFAULT_GRAPH_VERSION = 'v25.0';
const VERSION = /^v[0-9]{2}\.0$/;

export function graphVersion(env: Record<string, string | undefined> = process.env): string {
  const v = (env.META_GRAPH_VERSION ?? '').trim();
  return VERSION.test(v) ? v : DEFAULT_GRAPH_VERSION;
}
export const graphBase = (env: Record<string, string | undefined> = process.env) => `https://graph.facebook.com/${graphVersion(env)}`;

/**
 * Least privilege — every permission maps to an operation the code performs today, per Meta's Lead Ads guides
 * (https://developers.facebook.com/docs/marketing-api/guides/lead-ads/retrieving, …/quickstart/webhooks-integration):
 *  - pages_show_list, pages_read_engagement  list the pages (me/accounts) and read their lead forms (leadgen_forms)
 *  - pages_manage_metadata                   subscribe the app to a page's «leadgen» webhook (subscribed_apps)
 *  - leads_retrieval                         read the leads (bulk read + webhook lead fetch)
 *  - pages_manage_ads                        Meta lists it for retrieving all lead data and ad-level data
 *  - ads_management                          Meta requires it to read a lead's ad fields (campaign_id, ad_id) — the
 *                                            attribution to our campaigns depends on campaign_id; the guide offers no
 *                                            read-only alternative. Also covers listing the ad accounts' campaigns.
 *  - business_management (optional)          only to reach pages owned through a business portfolio (me/businesses)
 *  - ads_read (Insights feature)             GET /{campaign}/insights — Meta's Insights API states ads_read as its
 *                                            permission. Requested, but NOT required: declined, the connection and
 *                                            Lead Ads work; only Insights is off and reported as unavailable.
 * Several need Meta App Review (Advanced Access) before people outside the app's roles can grant them.
 */
export const META_SCOPES_REQUIRED = [
  'pages_show_list', 'pages_read_engagement', 'pages_manage_metadata', 'pages_manage_ads', 'leads_retrieval', 'ads_management',
] as const;
export const META_SCOPES_OPTIONAL = ['business_management'] as const;
/** the Ads Insights feature only (marketing.ts syncInsights runs only when it is granted) */
export const META_SCOPES_INSIGHTS = ['ads_read'] as const;
/** what the login dialog asks for (required + optional + Insights) */
export const META_SCOPES = [...META_SCOPES_REQUIRED, ...META_SCOPES_OPTIONAL, ...META_SCOPES_INSIGHTS] as const;
/** Insights is usable only when every Insights permission is among the granted ones */
export const insightsGranted = (granted: readonly string[] | null | undefined): boolean =>
  !!granted && META_SCOPES_INSIGHTS.every((s) => granted.includes(s));

export interface OAuthConfig { appId: string; appSecret: string; redirectUri: string; version: string }

/** the configuration, or the names (never the values) of what is missing or invalid */
export function oauthConfig(env: Record<string, string | undefined> = process.env): { ok: true; cfg: OAuthConfig } | { ok: false; missing: string[] } {
  const missing: string[] = [];
  const appId = (env.META_APP_ID ?? '').trim();
  if (!/^[0-9]{5,30}$/.test(appId)) missing.push('META_APP_ID');
  // the app secret for the OAuth exchange is its own setting: never borrowed from META_APP_SECRETS (the webhook signing secrets)
  const appSecret = (env.META_APP_SECRET ?? '').trim();
  if (appSecret.length < 16) missing.push('META_APP_SECRET');
  const redirectUri = (env.META_OAUTH_REDIRECT_URI ?? '').trim();
  if (!redirectUriOk(redirectUri, env)) missing.push('META_OAUTH_REDIRECT_URI');
  if (!stateKey(env)) missing.push('SECRETS_KEY');
  return missing.length ? { ok: false, missing } : { ok: true, cfg: { appId, appSecret, redirectUri, version: graphVersion(env) } };
}

/** https, no credentials / fragment, ends at our callback path; plain http only for a local, non-production API */
export function redirectUriOk(uri: string, env: Record<string, string | undefined> = process.env): boolean {
  let u: URL;
  try { u = new URL(uri); } catch { return false; }
  if (u.username || u.password || u.hash || u.search) return false;
  if (u.pathname !== '/public/meta/oauth/callback') return false;
  if (u.protocol === 'https:') return true;
  return u.protocol === 'http:' && !isProductionRuntime(env) && ['localhost', '127.0.0.1'].includes(u.hostname);
}

// ------------------------------------------------------------------ state (CSRF protection, bound to the person)
const STATE_TTL_MS = 10 * 60_000;
const b64u = (b: Buffer) => b.toString('base64url');

/** a key used only for the OAuth state, derived from SECRETS_KEY (no key → OAuth is off: tokens could not be sealed) */
function stateKey(env: Record<string, string | undefined> = process.env): Buffer | null {
  const raw = Buffer.from(env.SECRETS_KEY ?? '', 'base64');
  if (raw.length !== 32) return null;
  return createHmac('sha256', raw).update('valunivo/meta-oauth-state/v1').digest();
}

export const STATE_ACTION = 'meta_oauth_state';

/** a signed state for a known nonce and expiry (exported for tests; routes use newState) */
export function signStateWith(actorId: string, nonce: string, expiresMs: number, env: Record<string, string | undefined> = process.env): string {
  const k = stateKey(env);
  if (!k) throw new Error('SECRETS_KEY is not configured');
  const payload = b64u(Buffer.from(JSON.stringify({ a: actorId, n: nonce, e: expiresMs }), 'utf8'));
  return `${payload}.${b64u(createHmac('sha256', k).update(payload).digest())}`;
}

/** a fresh state: the caller records nonceHash(actorId, nonce) with expiresAt before handing the URL out */
export function newState(actorId: string, now: Date, env: Record<string, string | undefined> = process.env) {
  const nonce = b64u(randomBytes(16));
  const expiresAt = new Date(now.getTime() + STATE_TTL_MS);
  return { state: signStateWith(actorId, nonce, expiresAt.getTime(), env), nonce, expiresAt };
}

/** what is stored for a nonce: a hash bound to the person (the nonce itself is never stored) */
export const nonceHash = (actorId: string, nonce: string) => createHash('sha256').update(`${STATE_ACTION}:${actorId}:${nonce}`).digest('hex');

export type StateCheck = { ok: true; actorId: string; nonce: string } | { ok: false; reason: 'malformed' | 'bad_signature' | 'expired' | 'no_key' };

/**
 * Signature, shape and lifetime only. A state that passes must still be CONSUMED (its nonce marked used, atomically, once)
 * before anything else happens — that is what makes it single-use.
 */
export function verifyState(state: unknown, now: Date, env: Record<string, string | undefined> = process.env): StateCheck {
  const k = stateKey(env);
  if (!k) return { ok: false, reason: 'no_key' };
  if (typeof state !== 'string' || state.length > 600) return { ok: false, reason: 'malformed' };
  const [payload, sig, extra] = state.split('.');
  if (!payload || !sig || extra !== undefined) return { ok: false, reason: 'malformed' };
  const want = createHmac('sha256', k).update(payload).digest();
  const got = Buffer.from(sig, 'base64url');
  if (got.length !== want.length || !timingSafeEqual(got, want)) return { ok: false, reason: 'bad_signature' };
  let p: any;
  try { p = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); } catch { return { ok: false, reason: 'malformed' }; }
  if (typeof p?.a !== 'string' || typeof p?.e !== 'number' || typeof p?.n !== 'string' || !/^[A-Za-z0-9_-]{16,64}$/.test(p.n)) return { ok: false, reason: 'malformed' };
  if (p.e <= now.getTime() || p.e > now.getTime() + STATE_TTL_MS + 60_000) return { ok: false, reason: 'expired' };
  return { ok: true, actorId: p.a, nonce: p.n };
}

// ------------------------------------------------------------------ the URLs and the answers
export function dialogUrl(cfg: OAuthConfig, state: string): string {
  const u = new URL(`https://www.facebook.com/${cfg.version}/dialog/oauth`);
  u.searchParams.set('client_id', cfg.appId);
  u.searchParams.set('redirect_uri', cfg.redirectUri);
  u.searchParams.set('state', state);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('scope', META_SCOPES.join(','));
  // a permission declined earlier is asked again on a reconnection
  u.searchParams.set('auth_type', 'rerequest');
  return u.toString();
}

/** the code → token exchange (server side; the secret goes to Meta only, never to a client) */
export function codeExchangeUrl(cfg: OAuthConfig, code: string): string {
  const u = new URL(`https://graph.facebook.com/${cfg.version}/oauth/access_token`);
  u.searchParams.set('client_id', cfg.appId);
  u.searchParams.set('redirect_uri', cfg.redirectUri);
  u.searchParams.set('client_secret', cfg.appSecret);
  u.searchParams.set('code', code);
  return u.toString();
}

/** a short-lived user token → a long-lived one (about 60 days) */
export function longLivedUrl(cfg: OAuthConfig, shortToken: string): string {
  const u = new URL(`https://graph.facebook.com/${cfg.version}/oauth/access_token`);
  u.searchParams.set('grant_type', 'fb_exchange_token');
  u.searchParams.set('client_id', cfg.appId);
  u.searchParams.set('client_secret', cfg.appSecret);
  u.searchParams.set('fb_exchange_token', shortToken);
  return u.toString();
}

/** the permissions granted (from GET /me/permissions → data[{permission, status}]), sorted; only permission-like names */
export function grantedScopes(perms: unknown): string[] {
  return [...new Set((Array.isArray((perms as any)?.data) ? (perms as any).data : [])
    .filter((p: any) => p?.status === 'granted').map((p: any) => String(p.permission))
    .filter((p: string) => /^[a-z_]{2,60}$/.test(p)))].sort() as string[];
}

/** the asked permissions the person did not grant (from GET /me/permissions → data[{permission, status}]) */
export function missingScopes(perms: unknown, wanted: readonly string[] = META_SCOPES): string[] {
  const granted = new Set((Array.isArray((perms as any)?.data) ? (perms as any).data : [])
    .filter((p: any) => p?.status === 'granted').map((p: any) => String(p.permission)));
  return wanted.filter((s) => !granted.has(s));
}

/** the access token of a token-endpoint answer, validated (a string of token characters) — else an error, never a guess */
export function tokenFrom(answer: unknown): { token: string; expiresIn: number | null } {
  const t = (answer as any)?.access_token;
  if (typeof t !== 'string' || !/^[A-Za-z0-9|_.-]{20,4096}$/.test(t)) throw new Error('Meta returned no valid access token');
  const e = (answer as any)?.expires_in;
  return { token: t, expiresIn: typeof e === 'number' && Number.isFinite(e) && e > 0 ? e : null };
}

/** debug_token's answer: a valid USER token issued to OUR app (a token of another app is never accepted) */
export function tokenIsOurs(debug: unknown, appId: string): boolean {
  const d = (debug as any)?.data ?? {};
  // the type must be stated and be USER: a missing type, a PAGE / APP / SYSTEM_USER token is refused
  return d.is_valid === true && String(d.app_id ?? '') === appId && d.type === 'USER';
}

/**
 * A server-side call to Meta whose URL may carry a token, a code or the app secret. It never logs, and a failure is a
 * plain message: Meta's error text (redacted by the caller) or the HTTP status — never the URL, never a network error's
 * cause (which can include the request).
 */
export async function metaFetch(url: string, init?: RequestInit): Promise<any> {
  let res: Response;
  try { res = await fetch(url, { ...init, signal: AbortSignal.timeout(META_REQUEST_TIMEOUT_MS) }); } catch (e: any) {
    throw new Error(e?.name === 'TimeoutError' ? 'Meta did not answer in time' : 'Meta could not be reached');
  }
  const g: any = await res.json().catch(() => ({}));
  if (!res.ok || g?.error) {
    const err: any = new Error(typeof g?.error?.message === 'string' ? g.error.message : `Meta ${res.status}`);
    err.metaCode = Number(g?.error?.code) || null;   // Meta's error code (rate limits: 4, 17, 32, 613, 80000–80014)
    err.metaSubcode = Number(g?.error?.error_subcode) || null;
    // Meta's own explanation for the person (Marketing API validation errors): kept for diagnostics, redacted by the caller
    if (typeof g?.error?.error_user_title === 'string') err.metaUserTitle = g.error.error_user_title;
    if (typeof g?.error?.error_user_msg === 'string') err.metaUserMessage = g.error.error_user_msg;
    err.httpStatus = res.status;
    throw err;
  }
  return g ?? {};
}

/** Meta's documented throttling answers (application / user / page / ads-account limits) */
/** Meta refused for a missing / revoked permission (code 10, or 200–299 "Permissions error") */
export function isPermissionError(e: unknown): boolean {
  const c = Number((e as any)?.metaCode);
  return c === 10 || (c >= 200 && c <= 299);
}

/** Meta: the object does not exist, or this token cannot see it (code 100, subcode 33) — a wrong or foreign ID */
export function isUnreadableObject(e: unknown): boolean {
  return Number((e as any)?.metaCode) === 100 && Number((e as any)?.metaSubcode) === 33;
}

export function isRateLimited(e: unknown): boolean {
  const c = Number((e as any)?.metaCode);
  return [4, 17, 32, 613].includes(c) || (c >= 80000 && c <= 80014) || (e as any)?.httpStatus === 429;
}

/** Meta's error text without anything token-like (a message is shown to admins and kept in integrations.last_error) */
export function safeMetaError(e: unknown): string {
  return String((e as any)?.message ?? e ?? 'Meta error')
    .replace(/EAA[A-Za-z0-9]{10,}/g, '[token]')
    .replace(/(access_token|client_secret|code)=[^&\s]+/gi, '$1=[redacted]')
    .slice(0, 300);
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

/** the page the browser lands on after Meta (Arabic, RTL, no script, no token) */
export function callbackPage(ok: boolean, title: string, detail: string, appFooter = true): string {
  return `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${esc(title)}</title>
<style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1rem;text-align:center;color:#1f2937}
h1{font-size:1.25rem;color:${ok ? '#047857' : '#b91c1c'}}p{line-height:1.7}</style></head>
<body><h1>${esc(title)}</h1><p>${esc(detail)}</p>${appFooter ? '<p>ارجع للتطبيق — حالة الربط بتظهر في إعدادات الربط (Meta).</p>' : ''}</body></html>`;
}

// ------------------------------------------------------------------ deauthorization / data deletion (Phase A)
/**
 * Meta's signed_request (Deauthorize and Data Deletion callbacks): "<base64url HMAC-SHA256 of the payload segment>.<base64url
 * JSON payload>", signed with the app secret. Returns the payload only if the signature is ours and the algorithm is
 * HMAC-SHA256; anything else is null.
 */
export function parseSignedRequest(sr: unknown, appSecret: string): { user_id: string; issued_at?: number } | null {
  if (typeof sr !== 'string' || sr.length > 4096 || !appSecret) return null;
  const [sig, payload, extra] = sr.split('.');
  if (!sig || !payload || extra !== undefined) return null;
  const want = createHmac('sha256', appSecret).update(payload).digest();
  const got = Buffer.from(sig, 'base64url');
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  let p: any;
  try { p = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); } catch { return null; }
  if (String(p?.algorithm ?? '').toUpperCase() !== 'HMAC-SHA256' || !/^[0-9]{3,30}$/.test(String(p?.user_id ?? ''))) return null;
  return { user_id: String(p.user_id), issued_at: typeof p.issued_at === 'number' ? p.issued_at : undefined };
}

/** the Meta user who connected, kept only as a hash (to match a later deauthorization / deletion request) */
export const metaUserHash = (userId: string) => createHash('sha256').update(`valunivo/meta-user/v1:${userId}`).digest('hex');

// ------------------------------------------------------------------ one explicit connection state (2026-11-26)
export const META_STATES = ['not_configured', 'not_connected', 'authorization_pending', 'connected', 'permission_denied',
  'token_expired_or_revoked', 'sync_failed', 'sync_succeeded'] as const;
export type MetaState = typeof META_STATES[number];

/**
 * The one state the integrations page shows, from facts the status route already has. A connection is not a sync: «connected»
 * stays until a sync pass after that connection recorded its outcome (sync_succeeded only for a complete pass with no
 * error). Token problems and missing required permissions come first; with no token, an authorization still open (an
 * unused, unexpired state) is «pending», and the last OAuth outcome tells «denied» / «revoked» from «never connected».
 */
export function metaConnectionState(x: {
  configured: boolean; hasToken: boolean; tokenValid: boolean | null; expiresAt: string | null; now: Date;
  missingRequired: readonly string[] | null; pendingAuthorization: boolean;
  lastOAuth: 'connected' | 'declined' | 'incomplete' | 'failed' | 'deauthorized' | null;
  connectedAt: Date | null; lastSync: { ok: boolean; at: Date } | null;
}): MetaState {
  if (!x.configured) return 'not_configured';
  if (x.hasToken) {
    if (x.tokenValid === false || (x.expiresAt && new Date(x.expiresAt).getTime() > 0 && new Date(x.expiresAt) <= x.now)) return 'token_expired_or_revoked';
    if (x.missingRequired?.length) return 'permission_denied';
    if (x.lastSync && (!x.connectedAt || x.lastSync.at >= x.connectedAt)) return x.lastSync.ok ? 'sync_succeeded' : 'sync_failed';
    return 'connected';
  }
  if (x.pendingAuthorization) return 'authorization_pending';
  if (x.lastOAuth === 'declined' || x.lastOAuth === 'incomplete') return 'permission_denied';
  if (x.lastOAuth === 'deauthorized') return 'token_expired_or_revoked';
  return 'not_connected';
}

