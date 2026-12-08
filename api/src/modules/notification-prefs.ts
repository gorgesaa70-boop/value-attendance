import { ok, type Module } from '../ctx.ts';
import { one, type Q } from '../db.ts';
import { AppError, invalid } from '../http/errors.ts';
import { obj } from '../http/validate.ts';
import { audit, authenticate, has, type Actor } from '../auth/context.ts';
import { CATEGORIES, CATEGORY_AR, type Category } from '../lib/notification-categories.ts';
import { forgetPrefsTable } from './notify.ts';

/**
 * «إعدادات الإشعارات» (2026-11-26, proposed 094): each person decides which categories of notifications HE receives.
 * A preference only silences; it never makes anyone a recipient of anything (that stays with the sending code and its
 * permission / team checks). No row = on: nobody is silenced by default.
 *  - categories offered: all of them (the exit alarm too: everyone gets their own «إنت برة المكتب»)
 *  - 2026-12-08 (owner): nothing is mandatory — anyone may turn off any category, whatever their role (`locked` is
 *    always false, kept for older app builds). Only the payment code is not a category (it is not an alert).
 */
async function prefsInstalled(q: Q) {
  return !!(await one(q, `SELECT to_regclass('public.notification_preferences') IS NOT NULL AS ok`))?.ok;
}

/** every category: the exit alarm reaches everyone too (their own «إنت برة المكتب»), so anyone may turn any off */
const relevantCategories = async (_q: Q, _a: Actor): Promise<Category[]> => [...CATEGORIES];

export const notificationPrefsModule: Module = (r, { db }) => {
  r.get('/me/notification-preferences', async (req) => {
    const a = await authenticate(db, req);
    const installed = await prefsInstalled(db);
    const saved = installed ? new Map((await db.query(`SELECT category, enabled FROM notification_preferences WHERE employee_id = $1`, [a.id]))
      .rows.map((x) => [x.category as string, x.enabled as boolean])) : new Map<string, boolean>();
    const categories = (await relevantCategories(db, a)).map((c) => {
      return { key: c, nameAr: CATEGORY_AR[c], enabled: saved.get(c) ?? true, locked: false };
    });
    return ok({ installed, categories });
  });

  r.put('/me/notification-preferences', async (req) => {
    const a = await authenticate(db, req);
    if (!(await prefsInstalled(db))) throw new AppError('unprocessable', 'Notification preferences need migration 094', { reason: 'not_installed' });
    const b = obj(req.body);
    const list = Array.isArray(b.categories) ? b.categories : null;
    if (!list || list.length > CATEGORIES.length) throw invalid('categories must be a list', { field: 'categories' });
    const relevant = new Set(await relevantCategories(db, a));
    const changes: { key: Category; enabled: boolean }[] = [];
    for (const x of list) {
      const key = (x as any)?.key, enabled = (x as any)?.enabled;
      if (typeof enabled !== 'boolean' || !CATEGORIES.includes(key)) throw invalid('Unknown category', { field: 'categories' });
      if (!relevant.has(key)) throw new AppError('forbidden', 'This category is not available for your role', { reason: 'not_available', category: key });
      changes.push({ key, enabled });
    }
    await db.tx(async (q) => {
      for (const c of changes) {
        await q.query(`INSERT INTO notification_preferences (employee_id, category, enabled) VALUES ($1,$2,$3)
                       ON CONFLICT (employee_id, category) DO UPDATE SET enabled = EXCLUDED.enabled, updated_at = now()`, [a.id, c.key, c.enabled]);
      }
      await audit(q, a.id, 'notification_preferences.update', 'employee', a.id, undefined, { changes });
    });
    forgetPrefsTable();
    return ok({ saved: changes.length });
  });
};
