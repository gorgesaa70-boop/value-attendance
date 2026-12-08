import { ok, type Module } from '../ctx.ts';
import { one, type Q } from '../db.ts';
import { AppError, forbidden, notFound } from '../http/errors.ts';
import { obj, str, isUuid } from '../http/validate.ts';
import { adminOfficerSql, audit, authenticate, notSettled } from '../auth/context.ts';
import { notify, suppressedFor } from './notify.ts';

/**
 * 2026-12-08 (owner): «ابدأ عملك الآن» is never rung automatically any more. The general manager, the administrative
 * officer or the sales manager taps the employee in «الموظفين دلوقتي» and the employee's phone rings like a call
 * («Valunivo Call») with the message the sender chose («ابدأ عملك الآن» or their own words).
 */
export const MANAGER_CALL = 'manager_call';
export const DEFAULT_CALL_MESSAGE = 'ابدأ عملك الآن';
export const CALL_MESSAGE_MAX = 120;
/** one call per sender and employee per minute (a second tap in the same minute rings nothing) */
export const CALL_BUCKET_MS = 60_000;

export type CallerRole = 'general_manager' | 'admin_officer' | 'sales_manager';

/** the sender's role, before any employee is chosen: who sees the «رنّ عليه» action at all */
export async function callerRole(q: Q, callerId: string): Promise<CallerRole | null> {
  const r = await one(q, `
    SELECT c.role_key, ro.base_key, ${adminOfficerSql('c')} AS ao,
           EXISTS (SELECT 1 FROM employees x WHERE x.general_manager_id = c.id AND x.id <> c.id) AS gm_of_someone
      FROM employees c LEFT JOIN roles ro ON ro.key = COALESCE(c.position_key, c.role_key)
     WHERE c.id = $1 AND c.status = 'active' AND ${notSettled('c')}`, [callerId]);
  if (!r) return null;
  if (r.role_key === 'owner' || r.role_key === 'manager' || r.base_key === 'manager' || r.gm_of_someone) return 'general_manager';
  if (r.ao) return 'admin_officer';
  if (r.role_key === 'sales_manager' || r.base_key === 'sales_manager') return 'sales_manager';
  return null;
}

/**
 * May [callerId] ring [employeeId]? The owner / general manager (or the employee's own general manager) and the
 * administrative officer: any active employee; the sales manager: only the employees he manages (his team).
 */
export async function mayCall(q: Q, callerId: string, employeeId: string): Promise<CallerRole | null> {
  if (callerId === employeeId) return null;
  const r = await one(q, `
    SELECT c.role_key, ro.base_key, ${adminOfficerSql('c')} AS ao,
           (t.general_manager_id = c.id) AS my_gm,
           (NULLIF(COALESCE(t.sales_manager_id, tm.manager_id), t.id) = c.id) AS my_sm
      FROM employees c
      JOIN employees t ON t.id = $2 AND t.status = 'active' AND ${notSettled('t')}
      LEFT JOIN teams tm ON tm.id = t.team_id
      LEFT JOIN roles ro ON ro.key = COALESCE(c.position_key, c.role_key)
     WHERE c.id = $1 AND c.status = 'active' AND ${notSettled('c')}`, [callerId, employeeId]);
  if (!r) return null;
  if (r.role_key === 'owner' || r.role_key === 'manager' || r.base_key === 'manager' || r.my_gm) return 'general_manager';
  if (r.ao) return 'admin_officer';
  if ((r.role_key === 'sales_manager' || r.base_key === 'sales_manager') && r.my_sm) return 'sales_manager';
  return null;
}

/** the employees a sales manager may ring (his team) — the presence box shows him only them */
export async function salesTeamIds(q: Q, managerId: string): Promise<string[]> {
  const r = await q.query<{ id: string }>(`
    SELECT t.id FROM employees t LEFT JOIN teams tm ON tm.id = t.team_id
     WHERE t.status = 'active' AND ${notSettled('t')} AND NULLIF(COALESCE(t.sales_manager_id, tm.manager_id), t.id) = $1`, [managerId]);
  return r.rows.map((x) => x.id);
}

export const employeeCallModule: Module = (r, { db, clock }) => {
  r.post('/employees/:id/call', async (req) => {
    const a = await authenticate(db, req);
    if (!isUuid(req.params.id)) throw notFound();
    const role = await mayCall(db, a.id, req.params.id);
    if (!role) throw forbidden('Only the general manager, the administrative officer or the sales manager can ring this employee');
    const b = obj(req.body ?? {});
    const message = (str(b, 'message', { max: CALL_MESSAGE_MAX, optional: true }) ?? '').replace(/\s+/g, ' ').trim() || DEFAULT_CALL_MESSAGE;
    const now = clock();
    const me = await one(db, `SELECT full_name FROM employees WHERE id = $1`, [a.id]);
    // 2026-12-08: no notification is mandatory — an employee who turned off «الحضور والانصراف» is not rung; the sender is told
    if (await suppressedFor(db, req.params.id, 'attendance')) {
      throw new AppError('unprocessable', 'This employee turned off these notifications', { reason: 'muted' });
    }
    // one ring per sender and employee per minute: a double tap never rings twice
    const bucket = Math.floor(now.getTime() / CALL_BUCKET_MS);
    const res = await notify(db, {
      to: req.params.id, type: MANAGER_CALL, title: me?.full_name ?? 'Valunivo Call', body: message,
      entity: 'employee', entityId: a.id, dedupeKey: `${MANAGER_CALL}:${a.id}:${bucket}`,
    });
    if (!res) throw new AppError('rate_limited', 'You just rang this employee — try again in a minute');
    await audit(db, a.id, 'employee.call', 'employee', req.params.id, undefined,
      { role, message, fcm: { devices: res.fcm.devices, sent: res.fcm.sent, failed: res.fcm.failed } });
    return ok({ sent: true, devices: res.fcm.devices, delivered: res.fcm.sent }, 201);
  });
};
