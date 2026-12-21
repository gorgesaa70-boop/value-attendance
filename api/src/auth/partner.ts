import type { Q } from '../db.ts';
import { hasColumn, one } from '../db.ts';
import { AppError } from '../http/errors.ts';
import type { Req } from '../http/router.ts';
import { sha256 } from './password.ts';
import { SESSION_TTL_HOURS } from './context.ts';

/**
 * A marketing company signed in (see db/migrations/075_marketing_partners.sql). It is not an employee: its sessions are
 * in partner_sessions, so `authenticate` (every employee endpoint) never accepts its token — only /partner/… and the
 * shared /auth/logout, /auth/change-password and /me (which answer it in its own shape).
 */
export interface Partner {
  companyId: string;
  name: string;
  sessionId: string;
  mustChangePassword: boolean;
  /** 105 — a team member's own sign-in (null = the company's own sign-in, its general manager) */
  userId: string | null;
  userName: string | null;
  /** owner = the company's own sign-in; manager = مدير عام; media_buyer = ميديا باير */
  role: PartnerRole;
}

/** 129 (owner 2026-12-14): moderator = مودريتور — a media buyer's reach (campaigns, Meta, leads), never money or the team */
export type PartnerRole = 'owner' | 'manager' | 'media_buyer' | 'moderator';

/** the money side (percentage, monthly fee, contract, payments and their codes, money notifications): never a media buyer */
export const canFinance = (p: { role: PartnerRole }) => p.role === 'owner' || p.role === 'manager';
/** the company's team accounts: its own sign-in and its managers */
export const canManageTeam = (p: { role: PartnerRole }) => p.role === 'owner' || p.role === 'manager';
/** the company's own sign-in (its e-mail / mobile, password): only that sign-in changes it */
export const isCompanyLogin = (p: { userId: string | null }) => p.userId === null;

let teamInstalled: boolean | null = null;
/** 105 installed (partner_sessions.user_id) — read once */
export async function partnerTeamInstalled(q: Q): Promise<boolean> {
  if (teamInstalled === null) {
    teamInstalled = await hasColumn(q, 'partner_sessions', 'user_id');
  }
  return teamInstalled;
}

const bearer = (req: Req) => {
  const h = req.headers.authorization;
  if (!h || !h.startsWith('Bearer ')) return null;
  const t = h.slice(7).trim();
  return t && t.length <= 200 ? t : null;
};

/** the marketing company behind this request's token, or null (not a partner token) */
export async function partnerOf(q: Q, req: Req): Promise<Partner | null> {
  const token = bearer(req);
  if (!token) return null;
  const team = await partnerTeamInstalled(q);
  const row = await one(q, `
    SELECT s.id AS session_id, (s.last_seen_at IS NULL OR s.last_seen_at < now() - interval '5 minutes') AS stale,
           c.id, c.name, c.status = 'active' AND c.login_active AS active, c.must_change_password
           ${team ? `, u.id AS user_id, u.name AS user_name, u.role AS user_role, u.active AS user_active, u.must_change_password AS user_must_change` : ''}
      FROM partner_sessions s JOIN marketing_companies c ON c.id = s.company_id
      ${team ? 'LEFT JOIN marketing_company_users u ON u.id = s.user_id' : ''}
     WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > now()`, [sha256(token)]);
  if (!row) return null;
  if (!row.active) throw new AppError('unauthenticated', 'This account is deactivated');
  if (row.user_id && row.user_active !== true) throw new AppError('unauthenticated', 'This account is deactivated');
  if (row.stale) {
    await q.query(`UPDATE partner_sessions SET last_seen_at = now(), expires_at = now() + make_interval(hours => $2) WHERE id = $1`,
      [row.session_id, SESSION_TTL_HOURS]);
  }
  const userId: string | null = row.user_id ?? null;
  return { companyId: row.id, name: row.name, sessionId: row.session_id,
    mustChangePassword: userId ? row.user_must_change === true : row.must_change_password,
    userId, userName: userId ? row.user_name : null, role: userId ? (row.user_role as PartnerRole) : 'owner' };
}

/** /partner/… : the signed-in marketing company (401 otherwise) */
export async function authenticatePartner(q: Q, req: Req, opts: { allowPasswordChange?: boolean } = {}): Promise<Partner> {
  const p = await partnerOf(q, req);
  if (!p) throw new AppError('unauthenticated', 'Sign in required');
  if (p.mustChangePassword && !opts.allowPasswordChange) {
    throw new AppError('forbidden', 'You must change your password first', { reason: 'must_change_password' });
  }
  return p;
}

/** a valid partner token used on an employee endpoint: refused (403, not 401 — the app must not sign it out) */
export async function isPartnerToken(q: Q, token: string): Promise<boolean> {
  return !!(await one(q, `SELECT 1 FROM partner_sessions WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > now()`, [sha256(token)]));
}
