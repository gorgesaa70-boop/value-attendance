import { ok, type Module } from '../ctx.ts';
import { hasColumn, one, type Db, type Q } from '../db.ts';
import { AppError, conflict, forbidden, invalid, notFound } from '../http/errors.ts';
import { emailChangeMail, mailEnabled, sendMail } from '../lib/mail.ts';
import { createHash, randomInt } from 'node:crypto';
import { date, isUuid, obj, str } from '../http/validate.ts';
import { adminOfficerSql, audit, authenticate, has } from '../auth/context.ts';
import { effectiveSql } from '../auth/permission-admin.ts';
import { authenticatePartner, canFinance, canManageTeam, isCompanyLogin, partnerTeamInstalled, type Partner } from '../auth/partner.ts';
import { hashPassword, passwordPolicyError } from '../auth/password.ts';
import { clearAccount } from '../auth/throttle.ts';
import type { Req } from '../http/router.ts';
import { duplicateWatchers, insertLead, phoneNorm, readLead, refuseExisting, stageShape, stagesOf } from './leads.ts';
import { notify } from './notify.ts';
import { deliverLead, type RouteMode } from './lead_routing.ts';
import { canOffice } from './cash.ts';
import { agencyInstalled, guardAdIdsWrite, guardCompanyChange, guardMappingWrite, withMappingGuard } from './meta_agency.ts';
import { readFileBytes, storeFile, withFile } from '../lib/files.ts';
import { pinTo } from '../split/outbox.ts';

/**
 * شركات التسويق (db/migrations/075_marketing_partners.sql).
 *  - /marketing-companies…  (leads.config): the companies, their sign-in, which of our campaigns each runs, and which Meta
 *    campaigns feed each of our campaigns.
 *  - /partner/…             (the company's own sign-in): its dashboard, the leads of its campaigns (read-only: stage, the
 *    salesman, the comments, closed or not) and adding a lead to one of its campaigns — no action, no distribution.
 * A company sees a lead when the lead's campaign is linked to it, or when it added the lead itself.
 */
const iso = (d: unknown) => (d ? new Date(d as string).toISOString() : null);
const META_ID = /^[0-9]{3,30}$/;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

/** SQL (aliases l = leads, cp = lead_campaigns) for the leads company $n sees */
const SEES = (n: number) => `(cp.marketing_company_id = $${n} OR l.partner_company_id = $${n})`;

export const partnersModule: Module = (r, { db, clock }) => {
  // the company's file is kept by whoever manages the marketing companies (المالك / المدير العام — cash.office) or the leads settings
  const admin = async (req: Req) => {
    const a = await authenticate(db, req);
    if (!has(a, 'leads.config') && !canOffice(a) && !has(a, 'marketing.companies')) throw forbidden('شركات التسويق للمالك / المدير العام / المسؤول الإداري / إعدادات الليدز');
    return a;
  };

  // ================================================================== the office's side
  // the companies themselves (name, kind, fee / %) are managed where they always were (exclusive.ts «شركات التسويق»);
  // here: their sign-in, and which of our campaigns each runs
  const companyShape = (c: any) => ({
    id: c.id, name: c.name, kind: c.kind, status: c.status, active: c.status === 'active',
    loginEmail: c.login_email, loginPhone: c.login_phone, hasLogin: !!c.password_hash, mustChangePassword: c.must_change_password,
    campaigns: (c.campaigns ?? []).filter((x: any) => x && x.id), leads: Number(c.leads ?? 0),
  });

  r.get('/leads/partners', async (req) => {
    await admin(req);
    const rows = await db.query(`
      SELECT c.*,
             COALESCE((SELECT json_agg(json_build_object('id', cp.id, 'name', cp.name) ORDER BY cp.created_at DESC)
                         FROM lead_campaigns cp WHERE cp.marketing_company_id = c.id), '[]') AS campaigns,
             (SELECT count(*) FROM leads l LEFT JOIN lead_campaigns cp ON cp.id = l.campaign_id
               WHERE cp.marketing_company_id = c.id OR l.partner_company_id = c.id) AS leads
        FROM marketing_companies c ORDER BY c.status, c.name`);
    return ok({ companies: rows.rows.map(companyShape) });
  });

  /** e-mail / mobile used by an employee or another company → refused (a sign-in must lead to one account only) */
  async function loginFree(q: Q, email: string | null, norm: string | null, self: string, selfUser: string | null = null) {
    if (email && await one(q, `SELECT 1 FROM employees WHERE lower(email) = $1`, [email])) throw conflict('الإيميل ده بتاع موظف');
    if (norm && await one(q, `SELECT 1 FROM employees WHERE length(regexp_replace(coalesce(phone, ''), '\D', '', 'g')) >= 10
                                 AND right(regexp_replace(coalesce(phone, ''), '\D', '', 'g'), 10) = right($1, 10)`, [norm])) {
      throw conflict('الموبايل ده بتاع موظف');
    }
    if (email && await one(q, `SELECT 1 FROM marketing_companies WHERE lower(login_email) = $1 AND id <> $2`, [email, self])) throw conflict('الإيميل ده مستخدم لشركة تانية');
    if (norm && await one(q, `SELECT 1 FROM marketing_companies WHERE right(login_phone_norm, 10) = right($1, 10) AND id <> $2`, [norm, self])) {
      throw conflict('الموبايل ده مستخدم لشركة تانية');
    }
    // 105 — a team account (of this company or another) has its own sign-in; a team member's sign-in is never the company's own one
    if (await partnerTeamInstalled(q)) {
      {
        const sid = selfUser ?? '00000000-0000-0000-0000-000000000000';
        if (email && await one(q, `SELECT 1 FROM marketing_company_users WHERE lower(login_email) = $1 AND id <> $2`, [email, sid])) throw conflict('الإيميل ده مستخدم لحساب تاني');
        if (norm && await one(q, `SELECT 1 FROM marketing_company_users WHERE right(login_phone_norm, 10) = right($1, 10) AND id <> $2`, [norm, sid])) {
          throw conflict('الموبايل ده مستخدم لحساب تاني');
        }
      }
      if (selfUser) {
        if (email && await one(q, `SELECT 1 FROM marketing_companies WHERE lower(login_email) = $1`, [email])) throw conflict('الإيميل ده بتاع دخول شركة');
        if (norm && await one(q, `SELECT 1 FROM marketing_companies WHERE right(login_phone_norm, 10) = right($1, 10)`, [norm])) throw conflict('الموبايل ده بتاع دخول شركة');
      }
    }
  }

  /** 105 — sessions of the company's OWN sign-in (its team members' sessions are theirs) */
  const MAIN_ONLY = async (q: Q) => ((await partnerTeamInstalled(q)) ? 'AND user_id IS NULL' : '');

  /** the company's sign-in: e-mail and / or mobile + a first password (it changes it on the first sign-in); off = no sign-in */
  r.patch('/leads/partners/:id/login', async (req) => {
    const a = await admin(req);
    if (!isUuid(req.params.id)) throw notFound();
    const b = obj(req.body);
    const off = b.off === true;
    const email = off ? null : ((str(b, 'email', { optional: true, max: 160 }) ?? '').trim().toLowerCase() || null);
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw invalid('الإيميل مش صحيح', { field: 'email' });
    const phone = off ? null : ((str(b, 'phone', { optional: true, max: 30 }) ?? '').trim() || null);
    const norm = phone ? phoneNorm(phone) : null;
    if (phone && norm!.length < 10) throw invalid('رقم الموبايل مش صحيح', { field: 'phone' });
    if (!off && !email && !phone) throw invalid('اكتب إيميل أو موبايل للدخول', { field: 'email' });
    let hash: string | undefined;
    if (!off && b.password !== undefined && b.password !== null && b.password !== '') {
      const err = passwordPolicyError(b.password);
      if (err) throw invalid(err, { field: 'password' });
      hash = await hashPassword(String(b.password));
    }
    const c = await db.tx(async (q) => {
      await pinTo(q, 'crm');
      const before = await one(q, `SELECT * FROM marketing_companies WHERE id = $1 FOR UPDATE`, [req.params.id]);
      if (!before) throw notFound();
      if (!off && !hash && !before.password_hash) throw invalid('اكتب كلمة مرور أول مرة', { field: 'password' });
      await loginFree(q, email, norm, before.id);
      const row = off
        ? await one(q, `UPDATE marketing_companies SET login_email = NULL, login_phone = NULL, login_phone_norm = NULL, password_hash = NULL WHERE id = $1 RETURNING *`, [before.id])
        : await one(q, `UPDATE marketing_companies SET login_email = $2, login_phone = $3, login_phone_norm = $4,
                          password_hash = COALESCE($5, password_hash), must_change_password = (must_change_password OR $5 IS NOT NULL),
                          failed_logins = CASE WHEN $5 IS NULL THEN failed_logins ELSE 0 END,
                          locked_until = CASE WHEN $5 IS NULL THEN locked_until ELSE NULL END
                         WHERE id = $1 RETURNING *`, [before.id, email, phone, norm, hash ?? null]);
      // turned off or a new password: every device is signed out
      if (off || hash) await q.query(`UPDATE partner_sessions SET revoked_at = now() WHERE company_id = $1 AND revoked_at IS NULL ${await MAIN_ONLY(q)}`, [before.id]);
      if (hash) await clearAccount(q, `c:${before.id}`);
      await audit(q, a.id, 'marketing_company.login', 'marketing_company', before.id,
        { email: before.login_email, phone: before.login_phone, hasLogin: !!before.password_hash },
        { email: row.login_email, phone: row.login_phone, hasLogin: !!row.password_hash, passwordReset: !!hash });
      return row;
    });
    return ok({ company: companyShape(c) });
  });

  /** which company runs one of our campaigns, and which Meta campaigns feed it */
  r.patch('/leads/campaigns/:id/partner', async (req) => {
    // a marketing company (from «الربط») chooses only which Meta campaigns feed its own campaign
    const a = await authenticate(db, req);
    if (!a.partner && !has(a, 'leads.config') && !canOffice(a)) throw forbidden('شركات التسويق للمالك / المدير العام / إعدادات الليدز');
    if (!isUuid(req.params.id)) throw notFound();
    const b = obj(req.body);
    if (a.partner && b.companyId !== undefined) throw forbidden('مش مسموح تغيّر الشركة');
    const set: Record<string, unknown> = {};
    if (b.companyId !== undefined) {
      const id = b.companyId === null || b.companyId === '' ? null : String(b.companyId);
      if (id && (!isUuid(id) || !(await one(db, `SELECT 1 FROM marketing_companies WHERE id = $1`, [id])))) throw invalid('شركة التسويق مش موجودة', { field: 'companyId' });
      set.marketing_company_id = id;
    }
    if (b.metaCampaignIds !== undefined) {
      if (!Array.isArray(b.metaCampaignIds) || b.metaCampaignIds.length > 50) throw invalid('حملات Meta مش صحيحة', { field: 'metaCampaignIds' });
      const ids = [...new Set(b.metaCampaignIds.map((x) => String(x).trim()))];
      if (ids.some((x) => !META_ID.test(x))) throw invalid('رقم حملة Meta لازم يكون أرقام بس', { field: 'metaCampaignIds' });
      set.meta_campaign_ids = ids;
    }
    // 133: the ads (Ad ID) whose Click-to-WhatsApp messages come to the campaign — one ad, one campaign
    if (b.metaAdIds !== undefined) {
      if (!Array.isArray(b.metaAdIds) || b.metaAdIds.length > 200) throw invalid('أرقام الإعلانات مش صحيحة', { field: 'metaAdIds' });
      const ids = [...new Set(b.metaAdIds.map((x) => String(x).trim()).filter((x) => x))];
      if (ids.some((x) => !META_ID.test(x))) throw invalid('رقم الإعلان لازم يكون أرقام بس', { field: 'metaAdIds' });
      // before 133 an empty list changes nothing (the screens send it with every save); ids are refused until it is applied
      if (await hasColumn(db, 'lead_campaigns', 'meta_ad_ids')) set.meta_ad_ids = ids;
      else if (ids.length) throw new AppError('conflict', 'ربط الإعلانات محتاج تحديث قاعدة البيانات (133) الأول', { reason: 'migration_133_missing' });
    }
    const keys = Object.keys(set);
    if (!keys.length) throw invalid('مفيش تغيير');
    const row = await withMappingGuard(db, clock(), () => db.tx(async (q) => {
      await pinTo(q, 'crm');   // lead_campaigns is copied to every database: the lock is the owner's row
      const before = await one(q, `SELECT * FROM lead_campaigns WHERE id = $1 FOR UPDATE`, [req.params.id]);
      if (!before || (a.partner && before.marketing_company_id !== a.partner)) throw notFound();
      if (set.meta_ad_ids) {
        const other = (set.meta_ad_ids as string[]).length ? await one(q, `SELECT name, ARRAY(SELECT x FROM unnest(meta_ad_ids) x WHERE x = ANY($2::text[])) AS ads
            FROM lead_campaigns WHERE id <> $1 AND meta_ad_ids && $2::text[] LIMIT 1`, [before.id, set.meta_ad_ids]) : null;
        // a company is not told the name of another owner's campaign
        if (other) throw new AppError('conflict', a.partner ? `الإعلان ${other.ads[0]} مربوط بحملة تانية` : `الإعلان ${other.ads[0]} مربوط بحملة «${other.name}»`, { field: 'metaAdIds', reason: 'ad_in_other_campaign' });
      }
      // a campaign runs with ONE company: moving it from one company to another is refused — free it first (companyId: null)
      if (set.marketing_company_id && before.marketing_company_id && set.marketing_company_id !== before.marketing_company_id) {
        throw new AppError('conflict', 'الحملة دي شغالة مع شركة تانية — شيلها من الشركة دي الأول', { reason: 'campaign_taken', field: 'companyId' });
      }
      // the owner after this change (the office when null)
      const owner = (set.marketing_company_id !== undefined ? set.marketing_company_id : before.marketing_company_id) as string | null;
      const nextIds = (set.meta_campaign_ids ?? before.meta_campaign_ids ?? []) as string[];
      // 124 (review R2-1 / R2-2): each Meta campaign id ADDED is checked under its lock — one mapped by another owner is
      // refused (and, for a company, recorded for the office); a company may add only a Meta campaign it holds on an ad
      // account it selected; the office may not take one a company holds
      if (set.meta_campaign_ids) await guardMappingWrite(q, { id: before.id, company: owner, asPartner: !!a.partner }, nextIds, before.meta_campaign_ids ?? []);
      // FZ-03: an Ad ID ADDED is held to the same ownership rule (a company: only an ad on an ad account it selected)
      if (set.meta_ad_ids) await guardAdIdsWrite(q, { company: owner, asPartner: !!a.partner }, set.meta_ad_ids as string[], before.meta_ad_ids ?? []);
      if (set.marketing_company_id !== undefined && owner !== before.marketing_company_id) await guardCompanyChange(q, before.id, nextIds, owner);
      // a Meta campaign feeds one of our campaigns only (a company cannot take one another owner's campaign already has)
      if (set.meta_campaign_ids && a.partner && await one(q, `SELECT 1 FROM lead_campaigns WHERE id <> $1 AND meta_campaign_ids && $2::text[]
          AND marketing_company_id IS DISTINCT FROM $3`, [before.id, set.meta_campaign_ids, owner])) {
        throw conflict('حملة Meta دي مربوطة بحملة تانية');
      }
      // moving a mapping between campaigns of the SAME owner only; another owner's mapping is never stripped here
      if (set.meta_campaign_ids) {
        await q.query(`UPDATE lead_campaigns SET meta_campaign_ids = ARRAY(SELECT x FROM unnest(meta_campaign_ids) x WHERE NOT x = ANY($2::text[]))
                        WHERE id <> $1 AND meta_campaign_ids && $2::text[] AND marketing_company_id IS NOT DISTINCT FROM $3`, [before.id, set.meta_campaign_ids, owner]);
      }
      // a Meta campaign newly linked: pulled again from its last 90 days
      if (set.meta_campaign_ids && !(set.meta_campaign_ids as string[]).every((x) => (before.meta_campaign_ids ?? []).includes(x))) {
        await q.query(`UPDATE lead_campaigns SET meta_synced_at = NULL WHERE id = $1`, [before.id]);
      }
      const after = await one(q, `UPDATE lead_campaigns SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')} WHERE id = $1
                                   RETURNING *`, [before.id, ...keys.map((k) => set[k])]);
      await audit(q, a.partner ? null : a.id, 'lead_campaign.partner_link', 'lead_campaign', before.id,
        { companyId: before.marketing_company_id, meta: before.meta_campaign_ids, ...(set.meta_ad_ids ? { ads: before.meta_ad_ids ?? [] } : {}) },
        { companyId: after.marketing_company_id, meta: after.meta_campaign_ids, ...(set.meta_ad_ids ? { ads: after.meta_ad_ids ?? [] } : {}) });
      return after;
   }));
    if ((row.meta_campaign_ids ?? []).length) {
      const { syncMeta } = await import('./meta_sync.ts');
      await syncMeta(db, clock(), { campaignId: row.id, deadlineMs: 8000 }).catch(() => undefined);
    }
    return ok({ campaign: { id: row.id, name: row.name, companyId: row.marketing_company_id, metaCampaignIds: row.meta_campaign_ids, metaAdIds: row.meta_ad_ids ?? [] } });
  });

  // ------------------------------------------------------------------ the company's file (076)
  const FILE_KINDS = ['contract', 'financial_plan', 'execution_vision', 'logo'] as const;
  const FILE_MIMES = ['application/pdf', 'image/jpeg', 'image/png', 'image/webp'];

/** an uploaded company file: its name, type and bytes — an image for the logo, a PDF for the documents, at most 3 MB,
 *  and the content must be what it says (a PDF starts with %PDF, an image with its own signature) */
function readCompanyFile(body: unknown, kind: string): { name: string; mime: string; data: Buffer } {
  const b = obj(body);
  const name = str(b, 'fileName', { min: 1, max: 200 })!.trim();
  const mime = String(b.mime ?? '');
  if (!FILE_MIMES.includes(mime) || (kind === 'logo' ? mime === 'application/pdf' : mime !== 'application/pdf')) {
    throw invalid(kind === 'logo' ? 'اللوجو لازم يكون صورة' : 'المستند لازم يكون ملف PDF', { field: 'mime' });
  }
  const data = Buffer.from(String(b.data ?? ''), 'base64');
  if (!data.length || data.length > 3 * 1024 * 1024) throw invalid('الملف فاضي أو أكبر من 3 ميجا', { field: 'data' });
  const magic = data.subarray(0, 12).toString('latin1');
  const okMagic = mime === 'application/pdf' ? magic.startsWith('%PDF') : mime === 'image/png' ? magic.startsWith('\x89PNG')
    : mime === 'image/jpeg' ? data[0] === 0xff && data[1] === 0xd8 : magic.startsWith('RIFF') && magic.slice(8, 12) === 'WEBP';
  if (!okMagic) throw invalid('محتوى الملف مش مطابق لنوعه', { field: 'data' });
  return { name, mime, data };
}

  /** the choices of a company's file: المدير العام (a general manager / the owner), المدير المباشر (an «مسؤول إداري»), the campaigns */
  async function companyOptions() {
    const campaigns = await db.query(`SELECT id, name, active, marketing_company_id FROM lead_campaigns ORDER BY active DESC, created_at DESC`);
    const people = await db.query(`SELECT e.id, e.full_name, e.role_key, e.position_key, ${adminOfficerSql('e')} AS admin_officer FROM employees e
                                    WHERE e.status = 'active' AND (e.legacy_fields->>'status') IS DISTINCT FROM 'تم التصفيه' ORDER BY e.full_name`);
    return {
      generalManagers: people.rows.filter((e) => ['manager', 'owner'].includes(e.role_key)).map((e) => ({ id: e.id, name: e.full_name })),
      managers: people.rows.filter((e) => e.admin_officer === true).map((e) => ({ id: e.id, name: e.full_name })),
      campaigns: campaigns.rows.map((x) => ({ id: x.id, name: x.name, active: x.active, companyId: x.marketing_company_id })),
    };
  }

  r.get('/marketing-companies/options', async (req) => {
    await admin(req);
    return ok({ options: await companyOptions() });
  });

  r.get('/marketing-companies/:id', async (req) => {
    await admin(req);
    if (!isUuid(req.params.id)) throw notFound();
    const c = await one(db, `
      SELECT c.*, g.full_name AS gm_name, m.full_name AS manager_name
        FROM marketing_companies c LEFT JOIN employees g ON g.id = c.general_manager_id LEFT JOIN employees m ON m.id = c.manager_id
       WHERE c.id = $1`, [req.params.id]);
    if (!c) throw notFound();
    const files = await db.query(`SELECT kind, file_name, mime, uploaded_at, octet_length(data) AS bytes FROM marketing_company_files WHERE company_id = $1`, [c.id]);
    const options = await companyOptions();
    return ok({
      company: {
        id: c.id, name: c.name, kind: c.kind, defaultPct: Number(c.default_pct), monthlyFee: Number(c.monthly_fee), phone: c.phone, status: c.status,
        loginEmail: c.login_email, loginPhone: c.login_phone, hasLogin: !!c.password_hash, mustChangePassword: c.must_change_password,
        generalManager: c.general_manager_id ? { id: c.general_manager_id, name: c.gm_name } : null,
        manager: c.manager_id ? { id: c.manager_id, name: c.manager_name } : null,
        contractDate: c.contract_date ? new Date(c.contract_date).toISOString().slice(0, 10) : null,
        deviceLock: c.device_lock, deviceLabel: c.device_id ? (c.device_label ?? 'جهاز') : null, loginActive: c.login_active,
        campaignIds: options.campaigns.filter((x) => x.companyId === c.id).map((x) => x.id),
        files: Object.fromEntries(files.rows.map((f) => [f.kind, { fileName: f.file_name, mime: f.mime, bytes: Number(f.bytes), uploadedAt: iso(f.uploaded_at) }])),
      },
      options,
    });
  });

  /** المدير العام / المدير المباشر / تاريخ التعاقد / its campaigns */
  r.patch('/marketing-companies/:id/profile', async (req) => {
    const a = await admin(req);
    if (!isUuid(req.params.id)) throw notFound();
    const b = obj(req.body);
    const person = async (k: string, ok: (e: any) => boolean, msg: string) => {
      if (b[k] === undefined) return undefined;
      if (b[k] === null || b[k] === '') return null;
      const id = String(b[k]);
      const e = isUuid(id) ? await one(db, `SELECT e.id, e.role_key, e.position_key, ${adminOfficerSql('e')} AS admin_officer FROM employees e
                                             WHERE e.id = $1 AND e.status = 'active'`, [id]) : null;
      if (!e || !ok(e)) throw invalid(msg, { field: k });
      return id;
    };
    const gm = await person('generalManagerId', (e) => ['manager', 'owner'].includes(e.role_key), 'المدير العام لازم يكون مدير عام أو المالك');
    const mgr = await person('managerId', (e) => e.admin_officer === true, 'المدير المباشر لازم يكون مسؤول إداري');
    const contract = b.contractDate === null || b.contractDate === '' ? null : date(b, 'contractDate', true);
    let campaigns: string[] | undefined;
    if (b.campaignIds !== undefined) {
      if (!Array.isArray(b.campaignIds) || b.campaignIds.length > 200 || b.campaignIds.some((x) => !isUuid(String(x)))) throw invalid('الحملات مش صحيحة', { field: 'campaignIds' });
      campaigns = [...new Set(b.campaignIds.map(String))];
    }
    await db.tx(async (q) => {
      await pinTo(q, 'crm');
      const before = await one(q, `SELECT * FROM marketing_companies WHERE id = $1 FOR UPDATE`, [req.params.id]);
      if (!before) throw notFound();
      const set: Record<string, unknown> = {};
      if (gm !== undefined) set.general_manager_id = gm;
      if (mgr !== undefined) set.manager_id = mgr;
      if (b.contractDate !== undefined) set.contract_date = contract ?? null;
      if (typeof b.deviceLock === 'boolean') set.device_lock = b.deviceLock;
      if (b.resetDevice === true || b.deviceLock === false) { set.device_id = null; set.device_label = null; set.pending_device_id = null; set.pending_device_label = null; set.pending_device_at = null; }
      if (typeof b.loginActive === 'boolean') set.login_active = b.loginActive;
      const keys = Object.keys(set);
      if (keys.length) await q.query(`UPDATE marketing_companies SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')} WHERE id = $1`, [before.id, ...keys.map((k) => set[k])]);
      // login turned off / its device freed: every device signs out
      // (its sign-in turned off closes its team's too; its own device freed signs out its own sign-in only)
      if (set.login_active === false) {
        await q.query(`UPDATE partner_sessions SET revoked_at = now() WHERE company_id = $1 AND revoked_at IS NULL`, [before.id]);
      } else if (set.device_id === null && before.device_id) {
        await q.query(`UPDATE partner_sessions SET revoked_at = now() WHERE company_id = $1 AND revoked_at IS NULL ${await MAIN_ONLY(q)}`, [before.id]);
      }
      if (campaigns) {
        // its campaigns = exactly these. A campaign runs with ONE company only: one that another company runs is refused
        // (it is never moved silently) — free it from that company's file first. Locked so two saves cannot both take it.
        const taken = campaigns.length ? (await q.query(
          `SELECT cp.name, mc.name AS company FROM lead_campaigns cp JOIN marketing_companies mc ON mc.id = cp.marketing_company_id
            WHERE cp.id = ANY($1::uuid[]) AND cp.marketing_company_id <> $2 ORDER BY cp.name FOR UPDATE OF cp`, [campaigns, before.id])).rows : [];
        if (taken.length) {
          throw new AppError('conflict', `الحملة دي شغالة مع شركة تانية: ${taken.map((t) => `${t.name} (${t.company})`).join('، ')}`,
            { reason: 'campaign_taken', field: 'campaignIds' });
        }
        await q.query(`UPDATE lead_campaigns SET marketing_company_id = NULL WHERE marketing_company_id = $1 AND NOT id = ANY($2::uuid[])`, [before.id, campaigns]);
        await q.query(`UPDATE lead_campaigns SET marketing_company_id = $1 WHERE id = ANY($2::uuid[]) AND marketing_company_id IS NULL`, [before.id, campaigns]);
      }
      await audit(q, a.id, 'marketing_company.profile', 'marketing_company', before.id,
        { gm: before.general_manager_id, manager: before.manager_id, contract: before.contract_date }, { ...set, campaigns });
    });
    return ok({ ok: true });
  });

  r.put('/marketing-companies/:id/files/:kind', async (req) => {
    const a = await admin(req);
    const kind = req.params.kind as (typeof FILE_KINDS)[number];
    if (!isUuid(req.params.id) || !FILE_KINDS.includes(kind)) throw notFound();
    const { name, mime, data } = readCompanyFile(req.body, kind);
    if (!(await one(db, `SELECT 1 FROM marketing_companies WHERE id = $1`, [req.params.id]))) throw notFound();
    const fileId = await storeFile(db, { category: 'marketing_company_file', bytes: data, mime, name, createdBy: a.id });
    await db.tx(async (q) => {
      if (!(await one(q, `SELECT 1 FROM marketing_companies WHERE id = $1`, [req.params.id]))) throw notFound();
      await q.query(...withFile(`INSERT INTO marketing_company_files (company_id, kind, file_name, mime, data, uploaded_by) VALUES ($1,$2,$3,$4,$5,$6)
                     ON CONFLICT (company_id, kind) DO UPDATE SET file_name = EXCLUDED.file_name, mime = EXCLUDED.mime, data = EXCLUDED.data,
                       uploaded_by = EXCLUDED.uploaded_by, uploaded_at = now()`, [req.params.id, kind, name, mime, null, a.id], 'data', fileId));
      await audit(q, a.id, 'marketing_company.file', 'marketing_company', req.params.id, undefined, { kind, name, bytes: data.length });
    });
    return ok({ ok: true });
  });

  r.get('/marketing-companies/:id/files/:kind', async (req) => {
    await admin(req);
    if (!isUuid(req.params.id) || !FILE_KINDS.includes(req.params.kind as any)) throw notFound();
    const f = await one(db, `SELECT * FROM marketing_company_files WHERE company_id = $1 AND kind = $2`, [req.params.id, req.params.kind]);
    if (!f) throw notFound('مفيش ملف');
    return ok({ fileName: f.file_name, mime: f.mime, data: (await readFileBytes(db, f.data, f.data_file_id, 'marketing_company_file')).toString('base64') });
  });

  r.delete('/marketing-companies/:id/files/:kind', async (req) => {
    const a = await admin(req);
    if (!isUuid(req.params.id) || !FILE_KINDS.includes(req.params.kind as any)) throw notFound();
    await db.query(`DELETE FROM marketing_company_files WHERE company_id = $1 AND kind = $2`, [req.params.id, req.params.kind]);
    await audit(db, a.id, 'marketing_company.file_delete', 'marketing_company', req.params.id, undefined, { kind: req.params.kind });
    return ok({ ok: true });
  });

  // ================================================================== the company's own pages
  const partner = (req: Req) => authenticatePartner(db, req);

  /** its campaigns (linked to it) */
  const campaignsOf = async (p: Partner) => (await db.query(`
      SELECT cp.id, cp.name, cp.active, pr.name AS project_name
        FROM lead_campaigns cp LEFT JOIN commission_projects pr ON pr.id = cp.project_id
       WHERE cp.marketing_company_id = $1 ORDER BY cp.active DESC, cp.created_at DESC`, [p.companyId])).rows;

  // ------------------------------------------------------------------ its profile (like an employee's «الملف الشخصي»)
  r.get('/partner/profile', async (req) => {
    const p = await partner(req);
    const c = await one(db, `
      SELECT c.*, g.full_name AS gm_name, m.full_name AS manager_name
        FROM marketing_companies c LEFT JOIN employees g ON g.id = c.general_manager_id LEFT JOIN employees m ON m.id = c.manager_id
       WHERE c.id = $1`, [p.companyId]);
    const files = await db.query(`SELECT kind, file_name, uploaded_at FROM marketing_company_files WHERE company_id = $1`, [p.companyId]);
    // 105 — the agreement (its %, its monthly fee, the contract date and documents) is for its owner / manager only
    // the agreement (%, monthly fee, contract date and documents) is shown on the company's OWN sign-in only — never to a
    // team account (manager or media buyer); a manager still gets the payments and their codes (canFinance)
    const fin = isCompanyLogin(p);
    const me = p.userId ? await one(db, `SELECT name, login_email, login_phone FROM marketing_company_users WHERE id = $1`, [p.userId]) : null;
    return ok({
      profile: {
        name: c.name, email: me ? me.login_email : c.login_email, phone: me ? me.login_phone : (c.login_phone ?? c.phone), kind: c.kind,
        defaultPct: fin ? Number(c.default_pct) : null, monthlyFee: fin ? Number(c.monthly_fee) : null, status: c.status,
        contractDate: fin && c.contract_date ? new Date(c.contract_date).toISOString().slice(0, 10) : null,
        manager: c.manager_name ?? null, generalManager: c.gm_name ?? null,
        campaigns: (await campaignsOf(p)).map((x) => ({ id: x.id, name: x.name, active: x.active })),
        files: Object.fromEntries(files.rows.filter((f) => fin || f.kind === 'logo').map((f) => [f.kind, { fileName: f.file_name, uploadedAt: iso(f.uploaded_at) }])),
        me: { name: p.userName ?? c.name, role: p.role, canFinance: canFinance(p), canSeeAgreement: fin, canManageTeam: canManageTeam(p), companyLogin: isCompanyLogin(p) },
      },
    });
  });

  /** its own logo / documents (read-only) */
  r.get('/partner/files/:kind', async (req) => {
    const p = await partner(req);
    if (!['contract', 'financial_plan', 'execution_vision', 'logo'].includes(req.params.kind)) throw notFound();
    if (req.params.kind !== 'logo' && !isCompanyLogin(p)) throw forbidden('ملفات التعاقد بتظهر على حساب الشركة نفسه بس');
    const f = await one(db, `SELECT * FROM marketing_company_files WHERE company_id = $1 AND kind = $2`, [p.companyId, req.params.kind]);
    if (!f) throw notFound('مفيش ملف');
    return ok({ fileName: f.file_name, mime: f.mime, data: (await readFileBytes(db, f.data, f.data_file_id, 'marketing_company_file')).toString('base64') });
  });

  /** «تعديل الحساب» → its photo: the company changes its own logo (the documents stay the office's to upload) */
  r.put('/partner/files/logo', async (req) => {
    const p = await partner(req);
    if (!canManageTeam(p)) throw forbidden('اللوجو بيغيره المدير العام بتاع الشركة');
    const { name, mime, data } = readCompanyFile(req.body, 'logo');
    const fileId = await storeFile(db, { category: 'marketing_company_file', bytes: data, mime, name, createdBy: null });
    await db.tx(async (q) => {
      await q.query(...withFile(`INSERT INTO marketing_company_files (company_id, kind, file_name, mime, data, uploaded_by) VALUES ($1,'logo',$2,$3,$4,NULL)
                     ON CONFLICT (company_id, kind) DO UPDATE SET file_name = EXCLUDED.file_name, mime = EXCLUDED.mime, data = EXCLUDED.data,
                       uploaded_by = NULL, uploaded_at = now()`, [p.companyId, name, mime, null], 'data', fileId));
      await audit(q, null, 'partner.logo', 'marketing_company', p.companyId, undefined, { name, bytes: data.length, user: p.userId });
    });
    return ok({ ok: true });
  });

  // ------------------------------------------------------------------ «تعديل الحساب»: its name, mobile, e-mail (by a code)
  /** 105 — the company's name and its own sign-in are changed from its own sign-in only (a team member's are kept by its manager) */
  const ownLogin = async (req: Req) => {
    const p = await partner(req);
    if (!isCompanyLogin(p)) throw forbidden('بيانات دخول الشركة بتتعدل من حساب الشركة نفسه');
    return p;
  };
  r.patch('/partner/account', async (req) => {
    const p = await ownLogin(req);
    const b = obj(req.body);
    const name = b.name === undefined ? undefined : (str(b, 'name', { max: 120 }) ?? '').trim();
    if (name !== undefined && name.length < 2) throw invalid('اكتب اسم الشركة', { field: 'name' });
    const phone = b.phone === undefined ? undefined : ((str(b, 'phone', { optional: true, max: 30 }) ?? '').trim() || null);
    const norm = phone ? phoneNorm(phone) : null;
    if (phone && norm!.length < 10) throw invalid('رقم الموبايل مش صحيح', { field: 'phone' });
    const c = await db.tx(async (q) => {
      await pinTo(q, 'crm');
      const before = await one(q, `SELECT * FROM marketing_companies WHERE id = $1 FOR UPDATE`, [p.companyId]);
      if (phone === null && !before.login_email) throw invalid('لازم يفضل إيميل أو موبايل للدخول', { field: 'phone' });
      if (phone !== undefined) await loginFree(q, null, norm, before.id);
      const row = await one(q, `UPDATE marketing_companies SET name = COALESCE($2, name),
                                  login_phone = CASE WHEN $3 THEN $4 ELSE login_phone END, login_phone_norm = CASE WHEN $3 THEN $5 ELSE login_phone_norm END
                                 WHERE id = $1 RETURNING *`, [before.id, name ?? null, phone !== undefined, phone ?? null, norm]);
      await audit(q, null, 'partner.account_edit', 'marketing_company', before.id, { name: before.name, phone: before.login_phone },
        { name: row.name, phone: row.login_phone });
      return row;
    });
    return ok({ account: { name: c.name, phone: c.login_phone, email: c.login_email } });
  });

  /** a new e-mail: a 4-digit code goes to it; it is kept only once the code is entered (POST …/email/verify) */
  r.post('/partner/account/email', async (req) => {
    const p = await ownLogin(req);
    const email = (str(obj(req.body), 'email', { max: 160 }) ?? '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw invalid('الإيميل مش صحيح', { field: 'email' });
    await loginFree(db, email, null, p.companyId);
    if (!mailEnabled()) throw new AppError('unprocessable', 'الإيميل مش متظبط لسه — كلّم الإدارة', { reason: 'mail_off' });
    const recent = await one(db, `SELECT count(*)::int AS n FROM partner_email_otps WHERE company_id = $1 AND created_at > now() - interval '15 minutes'`, [p.companyId]);
    if (recent.n >= 3) throw new AppError('conflict', 'طلبت أكواد كتير — استنى ربع ساعة', { reason: 'otp_rate_limited' });
    const code = String(randomInt(0, 10_000)).padStart(4, '0');
    await db.query(`UPDATE partner_email_otps SET expires_at = now() WHERE company_id = $1 AND verified_at IS NULL AND expires_at > now()`, [p.companyId]);
    await db.query(`INSERT INTO partner_email_otps (company_id, new_email, code_hash, expires_at) VALUES ($1,$2,$3, now() + interval '10 minutes')`,
      [p.companyId, email, sha(`${p.companyId}:${email}:${code}`)]);
    const st = await one(db, `SELECT company_name_ar FROM company_settings`);
    const sent = await sendMail({ to: email, toName: p.name, ...emailChangeMail({ name: p.name, code, company: st?.company_name_ar ?? 'VALUNIVO' }) });
    if (!sent) throw new AppError('unprocessable', 'مقدرناش نبعت الكود دلوقتي — جرّب تاني', { reason: 'mail_failed' });
    return ok({ ok: true, sentTo: email.replace(/^(.).*?(@.*)$/, '$1***$2') });
  });

  r.post('/partner/account/email/verify', async (req) => {
    const p = await ownLogin(req);
    const code = String(obj(req.body).code ?? '');
    const bad = () => new AppError('validation_failed', 'الكود غلط أو خلص وقته', { reason: 'otp_invalid', field: 'code' });
    if (!/^\d{4}$/.test(code)) throw bad();
    const email = await db.tx(async (q) => {
      const o = await one(q, `SELECT * FROM partner_email_otps WHERE company_id = $1 AND verified_at IS NULL AND expires_at > now()
                                ORDER BY created_at DESC LIMIT 1 FOR UPDATE`, [p.companyId]);
      if (!o || o.attempts >= 5) return null;
      if (o.code_hash !== sha(`${p.companyId}:${o.new_email}:${code}`)) {
        await q.query(`UPDATE partner_email_otps SET attempts = attempts + 1 WHERE id = $1`, [o.id]);
        return null;
      }
      await loginFree(q, o.new_email, null, p.companyId);
      await q.query(`UPDATE partner_email_otps SET verified_at = now() WHERE id = $1`, [o.id]);
      const before = await one(q, `SELECT login_email FROM marketing_companies WHERE id = $1`, [p.companyId]);
      await q.query(`UPDATE marketing_companies SET login_email = $2 WHERE id = $1`, [p.companyId, o.new_email]);
      await audit(q, null, 'partner.email_changed', 'marketing_company', p.companyId, { email: before.login_email }, { email: o.new_email });
      return o.new_email as string;
    });
    if (!email) throw bad();
    return ok({ email });
  });

  // ------------------------------------------------------------------ its bell: what happened on its campaigns' leads
  r.get('/partner/notifications', async (req) => {
    const p = await partner(req);
    const now = clock();
    const seen = (await one(db, `SELECT notifications_seen_at FROM marketing_companies WHERE id = $1`, [p.companyId]))?.notifications_seen_at ?? null;
    const rows = await db.query(`
      SELECT * FROM (
        SELECT 'lead' AS kind, l.id AS lead_id, l.full_name AS lead_name, cp.name AS campaign, NULL::text AS stage_name, NULL::text AS comment,
               NULL::text AS by_name, l.created_at AS at
          FROM leads l LEFT JOIN lead_campaigns cp ON cp.id = l.campaign_id
         WHERE ${SEES(1)} AND l.created_at > $2::timestamptz - interval '30 days'
        UNION ALL
        SELECT 'action', l.id, l.full_name, cp.name, st.name_ar, a.comment, e.full_name, a.created_at
          FROM lead_actions a JOIN leads l ON l.id = a.lead_id LEFT JOIN lead_campaigns cp ON cp.id = l.campaign_id
          LEFT JOIN lead_stages st ON st.key = a.stage LEFT JOIN employees e ON e.id = a.by_id
         WHERE ${SEES(1)} AND a.parent_id IS NULL AND a.created_at > $2::timestamptz - interval '30 days'
      ) z ORDER BY at DESC LIMIT 60`, [p.companyId, now]);
    const items = rows.rows.map((x) => ({
      kind: x.kind, leadId: x.lead_id, at: iso(x.at), unread: !seen || new Date(x.at) > new Date(seen),
      title: x.kind === 'lead' ? `ليد جديد: ${x.lead_name}` : `${x.lead_name}: ${x.stage_name ?? 'متابعة'}`,
      body: x.kind === 'lead' ? (x.campaign ?? '') : [x.by_name, x.comment].filter(Boolean).join(' — '),
    }));
    return ok({ items, unread: items.filter((i) => i.unread).length });
  });

  r.post('/partner/notifications/seen', async (req) => {
    const p = await partner(req);
    await db.query(`UPDATE marketing_companies SET notifications_seen_at = $2 WHERE id = $1`, [p.companyId, clock()]);
    return ok({ ok: true });
  });

  r.get('/partner/meta', async (req) => {
    const p = await partner(req);
    return ok({
      company: { id: p.companyId, name: p.name },
      campaigns: (await campaignsOf(p)).map((c) => ({ id: c.id, name: c.name, active: c.active, project: c.project_name })),
      stages: (await stagesOf(db)).map(stageShape),
    });
  });

  r.get('/partner/dashboard', async (req) => {
    const p = await partner(req);
    const now = clock();
    const campaign = req.query.get('campaignId');
    const P: unknown[] = [p.companyId, now];
    let only = '';
    if (campaign && isUuid(campaign)) { P.push(campaign); only = ` AND l.campaign_id = $${P.length}`; }
    const base = `FROM leads l LEFT JOIN lead_campaigns cp ON cp.id = l.campaign_id WHERE ${SEES(1)}${only} AND $2::timestamptz IS NOT NULL`;
    // «النهارده / الأسبوع / الشهر» in Cairo time
    const DAY = `date_trunc('day', $2::timestamptz AT TIME ZONE 'Africa/Cairo')`;
    const counts = await one(db, `
      SELECT count(*) FILTER (WHERE l.created_at AT TIME ZONE 'Africa/Cairo' >= ${DAY})::int AS today,
             count(*) FILTER (WHERE l.created_at AT TIME ZONE 'Africa/Cairo' >= ${DAY} - interval '6 days')::int AS week,
             count(*) FILTER (WHERE l.created_at AT TIME ZONE 'Africa/Cairo' >= date_trunc('month', $2::timestamptz AT TIME ZONE 'Africa/Cairo'))::int AS month,
             count(*)::int AS total,
             count(*) FILTER (WHERE st.kind IN ('reserve', 'won') OR EXISTS (SELECT 1 FROM deals d WHERE d.lead_id = l.id AND d.stage = 'won'))::int AS closed
        FROM leads l LEFT JOIN lead_campaigns cp ON cp.id = l.campaign_id LEFT JOIN lead_stages st ON st.key = l.stage
       WHERE ${SEES(1)}${only}`, P);
    const days = await db.query(`
      SELECT to_char(d, 'YYYY-MM-DD') AS day,
             (SELECT count(*) ${base} AND (l.created_at AT TIME ZONE 'Africa/Cairo')::date = d)::int AS leads
        FROM generate_series((${DAY} - interval '6 days')::date, ${DAY}::date, interval '1 day') d ORDER BY d`, P);
    const pipe = await db.query(`SELECT l.stage, count(*)::int AS n ${base} GROUP BY l.stage`, P);
    const stages = (await stagesOf(db)).map(stageShape);
    const byStage = new Map(pipe.rows.map((x) => [x.stage, x.n]));
    const perCampaign = await db.query(`
      SELECT cp.id, cp.name, count(l.id)::int AS leads,
             count(l.id) FILTER (WHERE l.created_at AT TIME ZONE 'Africa/Cairo' >= date_trunc('month', $2::timestamptz AT TIME ZONE 'Africa/Cairo'))::int AS month,
             count(l.id) FILTER (WHERE st.kind IN ('reserve', 'won') OR EXISTS (SELECT 1 FROM deals d WHERE d.lead_id = l.id AND d.stage = 'won'))::int AS closed,
             count(l.id) FILTER (WHERE st.kind = 'lost')::int AS lost
        FROM lead_campaigns cp LEFT JOIN leads l ON l.campaign_id = cp.id LEFT JOIN lead_stages st ON st.key = l.stage
       WHERE cp.marketing_company_id = $1 GROUP BY cp.id, cp.name, cp.created_at ORDER BY leads DESC, cp.created_at DESC`, [p.companyId, now]);
    const latest = await db.query(`SELECT l.*, cp.name AS campaign_name, e.full_name AS assigned_name, st.name_ar AS stage_name, st.color AS stage_color, st.kind AS stage_kind
        FROM leads l LEFT JOIN lead_campaigns cp ON cp.id = l.campaign_id LEFT JOIN employees e ON e.id = l.assigned_to
        LEFT JOIN lead_stages st ON st.key = l.stage WHERE ${SEES(1)}${only} AND $2::timestamptz IS NOT NULL ORDER BY l.created_at DESC LIMIT 10`, P);
    return ok({
      counts,
      created7: days.rows,
      pipeline: stages.filter((s) => s.active || byStage.has(s.key)).map((s) => ({ key: s.key, name: s.name, color: s.color, kind: s.kind, count: byStage.get(s.key) ?? 0 })),
      campaigns: perCampaign.rows,
      latest: latest.rows.map(leadShape),
    });
  });

  const leadShape = (l: any) => ({
    id: l.id, refNo: Number(l.ref_no), fullName: l.full_name, phone: l.phone, email: l.email, notes: l.notes,
    campaign: l.campaign_id ? { id: l.campaign_id, name: l.campaign_name } : null,
    stage: { key: l.stage, name: l.stage_name ?? l.stage, color: l.stage_color, kind: l.stage_kind },
    salesman: l.assigned_name ?? null,
    closed: l.stage_kind === 'reserve' || l.stage_kind === 'won' || !!l.deal_won,
    addedByUs: !!l.partner_company_id, createdAt: iso(l.created_at), lastActionAt: iso(l.last_action_at),
  });

  r.get('/partner/leads', async (req) => {
    const p = await partner(req);
    const P: unknown[] = [p.companyId];
    const where = [SEES(1)];
    const qtext = (req.query.get('q') ?? '').trim().slice(0, 60);
    if (qtext) {
      P.push(`%${qtext.replace(/[%_\\]/g, (c) => '\\' + c)}%`, phoneNorm(qtext));
      where.push(`(l.full_name ILIKE $${P.length - 1} OR (length($${P.length}) >= 4 AND l.phone_norm LIKE '%' || $${P.length} || '%'))`);
    }
    const campaign = req.query.get('campaignId');
    if (campaign && isUuid(campaign)) { P.push(campaign); where.push(`l.campaign_id = $${P.length}`); }
    const stage = req.query.get('stage');
    if (stage && /^[a-z0-9_]{1,40}$/.test(stage)) { P.push(stage); where.push(`l.stage = $${P.length}`); }
    const page = Math.max(1, Math.min(500, Number(req.query.get('page') ?? 1) || 1));
    const size = 30;
    const W = where.map((w) => `(${w})`).join(' AND ');
    const total = await one(db, `SELECT count(*)::int AS n FROM leads l LEFT JOIN lead_campaigns cp ON cp.id = l.campaign_id WHERE ${W}`, P);
    const rows = await db.query(`
      SELECT l.*, cp.name AS campaign_name, e.full_name AS assigned_name, st.name_ar AS stage_name, st.color AS stage_color, st.kind AS stage_kind,
             EXISTS (SELECT 1 FROM deals d WHERE d.lead_id = l.id AND d.stage = 'won') AS deal_won
        FROM leads l LEFT JOIN lead_campaigns cp ON cp.id = l.campaign_id LEFT JOIN employees e ON e.id = l.assigned_to
        LEFT JOIN lead_stages st ON st.key = l.stage
       WHERE ${W} ORDER BY l.created_at DESC, l.id LIMIT ${size} OFFSET ${(page - 1) * size}`, P);
    return ok({ leads: rows.rows.map(leadShape), total: total.n, page, pages: Math.max(1, Math.ceil(total.n / size)) });
  });

  r.get('/partner/leads/:id', async (req) => {
    const p = await partner(req);
    if (!isUuid(req.params.id)) throw notFound();
    const l = await one(db, `
      SELECT l.*, cp.name AS campaign_name, e.full_name AS assigned_name, st.name_ar AS stage_name, st.color AS stage_color, st.kind AS stage_kind,
             EXISTS (SELECT 1 FROM deals d WHERE d.lead_id = l.id AND d.stage = 'won') AS deal_won
        FROM leads l LEFT JOIN lead_campaigns cp ON cp.id = l.campaign_id LEFT JOIN employees e ON e.id = l.assigned_to
        LEFT JOIN lead_stages st ON st.key = l.stage
       WHERE l.id = $2 AND ${SEES(1)}`, [p.companyId, req.params.id]);
    if (!l) throw notFound('Lead not found');   // 404 for others' leads: ids cannot be probed
    // the follow-ups and comments (who, when, the stage it moved to) — read-only
    const acts = await db.query(`
      SELECT a.id, a.parent_id, a.stage, a.comment, a.next_at, a.auto, a.created_at, e.full_name AS by_name, st.name_ar AS stage_name, st.color AS stage_color
        FROM lead_actions a LEFT JOIN employees e ON e.id = a.by_id LEFT JOIN lead_stages st ON st.key = a.stage
       WHERE a.lead_id = $1 ORDER BY a.created_at DESC LIMIT 200`, [l.id]);
    const deals = await db.query(`SELECT ref_no, title, stage, created_at, closed_at FROM deals WHERE lead_id = $1 ORDER BY created_at DESC`, [l.id]);
    const reserved = await one(db, `SELECT count(*)::int AS n FROM ex_units WHERE lead_id = $1 AND status NOT IN ('cancelled')`, [l.id]);
    return ok({
      lead: { ...leadShape(l), closed: leadShape(l).closed || reserved.n > 0 },
      actions: acts.rows.map((a) => ({ id: a.id, parentId: a.parent_id, comment: a.comment, by: a.by_name ?? 'النظام', at: iso(a.created_at),
        nextAt: iso(a.next_at), auto: a.auto, stage: a.stage ? { key: a.stage, name: a.stage_name ?? a.stage, color: a.stage_color } : null })),
      deals: deals.rows.map((d) => ({ refNo: Number(d.ref_no), title: d.title, stage: d.stage, createdAt: iso(d.created_at), closedAt: iso(d.closed_at) })),
      reserved: reserved.n > 0,
    });
  });

  // ------------------------------------------------------------------ its campaigns (098)
  /**
   * The company adds a campaign: it is linked to the signed-in company ONLY (the company comes from the session, never
   * from the request — a companyId / marketingCompanyId in the body is refused), on the Meta channel, with the office's
   * distribution left to the office (leads.config holders and the company's general manager / direct manager are told).
   */
  const CAMPAIGN_FIELDS = new Set(['name', 'channelId', 'projectId', 'startsOn', 'endsOn', 'active', 'metaAdAccountId', 'metaPageIds']);
  const campaignInput = async (b: Record<string, unknown>, companyId: string, old?: any) => {
    for (const k of Object.keys(b)) {
      if (!CAMPAIGN_FIELDS.has(k)) throw forbidden(k === 'companyId' || k === 'marketingCompanyId' ? 'مش مسموح تختار الشركة' : `مش مسموح تغيّر ${k}`);
    }
    const name = b.name !== undefined || !old ? str(b, 'name', { min: 2, max: 120 })!.trim() : old.name;
    const day = (k: 'startsOn' | 'endsOn', col: string) => {
      if (b[k] === undefined) return old ? (old[col] ? new Date(old[col]).toISOString().slice(0, 10) : null) : null;
      if (b[k] === null || b[k] === '') return null;
      return date(b, k)!;
    };
    const startsOn = day('startsOn', 'starts_on'), endsOn = day('endsOn', 'ends_on');
    if (startsOn && endsOn && endsOn < startsOn) throw invalid('تاريخ النهاية قبل البداية', { field: 'endsOn' });
    let projectId = old?.project_id ?? null;
    if (b.projectId !== undefined) {
      projectId = b.projectId === null || b.projectId === '' ? null : String(b.projectId);
      if (projectId && (!isUuid(projectId) || !(await one(db, `SELECT 1 FROM commission_projects WHERE id = $1 AND status = 'active'`, [projectId])))) {
        throw invalid('اختار مشروع من المشاريع', { field: 'projectId' });
      }
    }
    let channelId = old?.channel_id ?? null;
    if (b.channelId !== undefined) {
      channelId = b.channelId === null || b.channelId === '' ? null : String(b.channelId);
      if (channelId && (!isUuid(channelId) || !(await one(db, `SELECT 1 FROM lead_channels WHERE id = $1 AND active`, [channelId])))) {
        throw invalid('اختار القناة', { field: 'channelId' });
      }
    } else if (!old) {
      // a new campaign: Facebook (Meta lead ads) unless the company chose another channel
      channelId = (await one(db, `SELECT id FROM lead_channels WHERE active AND name = 'فيسبوك' LIMIT 1`))?.id ?? null;
    }
    const active = b.active === undefined ? (old?.active ?? true) : b.active === true;
    if (b.active !== undefined && typeof b.active !== 'boolean') throw invalid('active', { field: 'active' });
    // 124: the Meta ad account and the Value page(s) the campaign advertises from — only ones the company SELECTED in
    // «إعلانات Meta» (its own Meta connection); stored as Meta ids, used to check what Meta campaign may be associated
    let metaAdAccountId: string | null = old?.meta_ad_account_id ?? null;
    let metaPageIds: string[] = old?.meta_page_ids ?? [];
    if (b.metaAdAccountId !== undefined || b.metaPageIds !== undefined) {
      if (!(await agencyInstalled(db))) throw invalid('ربط Meta للشركات مش متفعّل', { field: 'metaAdAccountId' });
    }
    if (b.metaAdAccountId !== undefined) {
      metaAdAccountId = b.metaAdAccountId === null || b.metaAdAccountId === '' ? null : String(b.metaAdAccountId).replace(/^act_/, '');
      if (metaAdAccountId && (!META_ID.test(metaAdAccountId) || !(await one(db, `SELECT 1 FROM meta_assets WHERE company_id = $1 AND kind = 'ad_account'
          AND external_id = $2 AND selected AND access IN ('OWNED', 'AGENCY_ACCESS')`, [companyId, metaAdAccountId])))) {
        throw invalid('اختار حساب إعلانات من الحسابات اللي اخترتها في «إعلانات Meta»', { field: 'metaAdAccountId' });
      }
    }
    if (b.metaPageIds !== undefined) {
      if (!Array.isArray(b.metaPageIds) || b.metaPageIds.length > 20) throw invalid('الصفحات', { field: 'metaPageIds' });
      metaPageIds = [...new Set(b.metaPageIds.map((x) => String(x).trim()))];
      if (metaPageIds.some((x) => !META_ID.test(x))) throw invalid('الصفحات', { field: 'metaPageIds' });
      const okPages = metaPageIds.length ? (await db.query(`SELECT a.external_id FROM meta_assets a JOIN meta_brand_pages bp ON bp.page_id = a.external_id AND bp.active
          WHERE a.company_id = $1 AND a.kind = 'page' AND a.selected AND a.external_id = ANY($2::text[])`, [companyId, metaPageIds])).rows.length : 0;
      if (okPages !== metaPageIds.length) throw invalid('اختار صفحات من صفحات Value اللي اخترتها في «إعلانات Meta»', { field: 'metaPageIds' });
    }
    return { name, startsOn, endsOn, projectId, channelId, active, metaAdAccountId, metaPageIds };
  };
  const campaignView = (c: any) => ({ id: c.id, name: c.name, active: c.active, projectId: c.project_id, channelId: c.channel_id, startsOn: c.starts_on ? new Date(c.starts_on).toISOString().slice(0, 10) : null,
    endsOn: c.ends_on ? new Date(c.ends_on).toISOString().slice(0, 10) : null, metaCampaignIds: c.meta_campaign_ids ?? [], createdByCompany: !!c.created_by_company_id,
    metaAdAccountId: c.meta_ad_account_id ?? null, metaPageIds: c.meta_page_ids ?? [] });

  r.get('/partner/campaigns', async (req) => {
    const p = await partner(req);
    const rows = (await db.query(`SELECT * FROM lead_campaigns WHERE marketing_company_id = $1 ORDER BY active DESC, created_at DESC`, [p.companyId])).rows;
    return ok({ campaigns: rows.map(campaignView) });
  });

  /**
   * What the company's campaign form may choose from: the active projects and channels (existing records only — a
   * campaign is created on them, never a new one), and, when the agency Meta integration is installed, the ad accounts
   * and Value brand pages THIS company selected in «إعلانات Meta». Nothing of another company is listed.
   */
  r.get('/partner/campaigns/options', async (req) => {
    const p = await partner(req);
    const projects = (await db.query(`SELECT id, name FROM commission_projects WHERE status = 'active' ORDER BY name`)).rows;
    const channels = (await db.query(`SELECT id, name FROM lead_channels WHERE active ORDER BY name`)).rows;
    const meta = await agencyInstalled(db);
    const adAccounts = meta ? (await db.query(`SELECT external_id, name, currency FROM meta_assets WHERE company_id = $1 AND kind = 'ad_account' AND selected
        AND access IN ('OWNED', 'AGENCY_ACCESS') ORDER BY name`, [p.companyId])).rows : [];
    const pages = meta ? (await db.query(`SELECT a.external_id, COALESCE(bp.name, a.name) AS name, bp.brand FROM meta_assets a
        JOIN meta_brand_pages bp ON bp.page_id = a.external_id AND bp.active WHERE a.company_id = $1 AND a.kind = 'page' AND a.selected ORDER BY 2`, [p.companyId])).rows : [];
    return ok({
      projects: projects.map((x) => ({ id: x.id, name: x.name })), channels: channels.map((x) => ({ id: x.id, name: x.name })), metaInstalled: meta,
      adAccounts: adAccounts.map((x) => ({ id: x.external_id, name: x.name, currency: x.currency })), pages: pages.map((x) => ({ id: x.external_id, name: x.name, brand: x.brand })),
    });
  });

  r.post('/partner/campaigns', async (req) => {
    const p = await partner(req);
    const c = await campaignInput(obj(req.body), p.companyId);
    const x = await db.tx(async (q) => {
      if (await one(q, `SELECT 1 FROM lead_campaigns WHERE marketing_company_id = $1 AND lower(name) = lower($2) AND active`, [p.companyId, c.name])) {
        throw conflict('عندك حملة شغالة بنفس الاسم');
      }
      const row = await one(q, `INSERT INTO lead_campaigns (name, channel_id, project_id, starts_on, ends_on, active, marketing_company_id, created_by_company_id)
                                VALUES ($1,$2,$3,$4,$5,$6,$7,$7) RETURNING *`, [c.name, c.channelId, c.projectId, c.startsOn, c.endsOn, c.active, p.companyId]);
      if (c.metaAdAccountId || c.metaPageIds.length) {
        Object.assign(row, await one(q, `UPDATE lead_campaigns SET meta_ad_account_id = $2, meta_page_ids = $3 WHERE id = $1 RETURNING meta_ad_account_id, meta_page_ids`,
          [row.id, c.metaAdAccountId, c.metaPageIds]));
      }
      await audit(q, null, 'partner.campaign_create', 'lead_campaign', row.id, undefined, { company: p.companyId, name: row.name });
      const own = await one(q, `SELECT general_manager_id, manager_id FROM marketing_companies WHERE id = $1`, [p.companyId]);
      const office = (await q.query(`SELECT e.id FROM employees e WHERE e.status = 'active' AND (${effectiveSql('e', "'leads.config'")} OR e.id = ANY($1::uuid[]))`,
        [[own?.general_manager_id, own?.manager_id].filter(Boolean)])).rows.map((r) => r.id);
      for (const to of office) {
        await notify(q, { to, type: 'partner_campaign_new', title: `شركة ${p.name} أضافت حملة: ${row.name}`,
          body: 'اختار السيلز اللي بيستقبلوا ليدز الحملة دي من «الربط»', dedupeKey: `partner_campaign:${row.id}` });
      }
      return row;
    });
    return ok({ campaign: campaignView(x) }, 201);
  });

  /** the company manages the campaigns IT added (name, project, dates, on / off); the office's campaigns stay the office's */
  r.patch('/partner/campaigns/:id', async (req) => {
    const p = await partner(req);
    if (!isUuid(req.params.id)) throw notFound();
    const x = await db.tx(async (q) => {
      await pinTo(q, 'crm');
      const old = await one(q, `SELECT * FROM lead_campaigns WHERE id = $1 AND marketing_company_id = $2 FOR UPDATE`, [req.params.id, p.companyId]);
      if (!old) throw notFound();
      if (old.created_by_company_id !== p.companyId) throw forbidden('الحملة دي بتاعة الإدارة — تقدر تختار حملات Meta بتاعتها بس');
      const c = await campaignInput(obj(req.body), p.companyId, old);
      // the Meta campaigns already associated stay consistent with the ad account / pages the campaign names
      if ((c.metaAdAccountId !== (old.meta_ad_account_id ?? null) || c.metaPageIds.join() !== (old.meta_page_ids ?? []).join()) && (old.meta_campaign_ids ?? []).length) {
        const bad = await one(q, `SELECT c.meta_campaign_id FROM meta_ad_campaigns c JOIN meta_assets a ON a.id = c.ad_account_id
            WHERE c.company_id = $1 AND c.superseded_at IS NULL AND c.meta_campaign_id = ANY($2::text[])
              AND (($3::text IS NOT NULL AND a.external_id <> $3) OR (cardinality($4::text[]) > 0 AND cardinality(c.page_ids) > 0 AND NOT (c.page_ids && $4::text[]))) LIMIT 1`,
          [p.companyId, old.meta_campaign_ids, c.metaAdAccountId, c.metaPageIds]);
        if (bad) throw new AppError('conflict', 'فيه حملة Meta مربوطة بالحملة دي على حساب إعلانات أو صفحة غير اللي اخترتها — فكّ ربطها الأول', { reason: 'associated_mismatch', metaCampaignId: bad.meta_campaign_id });
      }
      const row = await one(q, `UPDATE lead_campaigns SET name = $2, project_id = $3, starts_on = $4, ends_on = $5, active = $6, channel_id = $7 WHERE id = $1 RETURNING *`,
        [old.id, c.name, c.projectId, c.startsOn, c.endsOn, c.active, c.channelId]);
      if (c.metaAdAccountId !== (old.meta_ad_account_id ?? null) || c.metaPageIds.join() !== (old.meta_page_ids ?? []).join()) {
        Object.assign(row, await one(q, `UPDATE lead_campaigns SET meta_ad_account_id = $2, meta_page_ids = $3 WHERE id = $1 RETURNING meta_ad_account_id, meta_page_ids`,
          [old.id, c.metaAdAccountId, c.metaPageIds]));
      }
      await audit(q, null, 'partner.campaign_update', 'lead_campaign', old.id,
        { name: old.name, active: old.active, projectId: old.project_id, metaAdAccountId: old.meta_ad_account_id ?? null, metaPageIds: old.meta_page_ids ?? [] },
        { name: row.name, active: row.active, projectId: row.project_id, metaAdAccountId: row.meta_ad_account_id ?? null, metaPageIds: row.meta_page_ids ?? [] });
      return row;
    });
    return ok({ campaign: campaignView(x) });
  });

  /** a lead the company adds to one of its campaigns: distributed as that campaign says (one / online / turn) */
  r.post('/partner/leads', async (req) => {
    const p = await partner(req);
    return partnerAddLead(db, p, obj(req.body), clock());
  });

  // ================================================================== 105 — the company's team accounts
  // A company has its own sign-in (its general manager, «owner») and may have more accounts, each with its own e-mail /
  // mobile + password and a role: «manager» (مدير عام — everything the company's own sign-in sees) or «media_buyer»
  // (campaigns, Meta, leads and their phones, adding a lead / a campaign — never the agreement: %, fee, contract,
  // payments and their codes, money notifications). Kept by the office (/marketing-companies/:id/users) and by the
  // company's own sign-in / managers (/partner/team).
  const ROLES = ['manager', 'media_buyer', 'moderator'] as const;   // moderator: 129
  const userShape = (u: any) => ({
    id: u.id, name: u.name, role: u.role, email: u.login_email, phone: u.login_phone, active: u.active,
    mustChangePassword: u.must_change_password, deviceLabel: u.device_id ? (u.device_label ?? 'جهاز') : null,
    devices: (u.device_id ? 1 : 0) + (Array.isArray(u.device_ids) ? u.device_ids.length : 0), pendingDevice: u.pending_device_id ? (u.pending_device_label ?? 'جهاز') : null,
    createdAt: iso(u.created_at), lastSeenAt: iso(u.last_seen_at),
  });
  const needTeam = async () => {
    if (!(await partnerTeamInstalled(db))) throw new AppError('unprocessable', 'حسابات فريق الشركة لسه متفعّلتش', { reason: 'team_not_installed' });
  };
  const listUsers = async (companyId: string) => (await db.query(`
      SELECT u.*, (SELECT max(s.last_seen_at) FROM partner_sessions s WHERE s.user_id = u.id) AS last_seen_at
        FROM marketing_company_users u WHERE u.company_id = $1 ORDER BY u.active DESC, u.role, u.name`, [companyId])).rows.map(userShape);

  /** the fields of a new / edited account (a new one needs a name, a role, a sign-in and a first password) */
  async function readUser(b: Record<string, unknown>, creating: boolean) {
    const out: { name?: string; role?: string; email?: string | null; phone?: string | null; norm?: string | null; hash?: string; active?: boolean; resetDevice?: boolean } = {};
    if (creating || b.name !== undefined) {
      const name = (str(b, 'name', { max: 80 }) ?? '').trim();
      if (name.length < 2) throw invalid('اكتب اسم صاحب الحساب', { field: 'name' });
      out.name = name;
    }
    if (creating || b.role !== undefined) {
      if (!ROLES.includes(b.role as any)) throw invalid('اختار نوع الحساب: مدير عام أو ميديا باير أو مودريتور', { field: 'role' });
      out.role = String(b.role);
    }
    if (creating || b.email !== undefined) {
      const email = (str(b, 'email', { optional: true, max: 160 }) ?? '').trim().toLowerCase() || null;
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw invalid('الإيميل مش صحيح', { field: 'email' });
      out.email = email;
    }
    if (creating || b.phone !== undefined) {
      const phone = (str(b, 'phone', { optional: true, max: 30 }) ?? '').trim() || null;
      const norm = phone ? phoneNorm(phone) : null;
      if (phone && norm!.length < 10) throw invalid('رقم الموبايل مش صحيح', { field: 'phone' });
      out.phone = phone; out.norm = norm;
    }
    if (creating && !out.email && !out.phone) throw invalid('اكتب إيميل أو موبايل للدخول', { field: 'email' });
    if (creating || (b.password !== undefined && b.password !== null && b.password !== '')) {
      const err = passwordPolicyError(b.password);
      if (err) throw invalid(err, { field: 'password' });
      out.hash = await hashPassword(String(b.password));
    }
    if (typeof b.active === 'boolean') out.active = b.active;
    if (b.resetDevice === true) out.resetDevice = true;
    return out;
  }

  async function createUser(companyId: string, b: Record<string, unknown>, by: { employee: string | null; user: string | null }) {
    await needTeam();
    const f = await readUser(b, true);
    return db.tx(async (q) => {
      await pinTo(q, 'crm');   // the company's lock is taken in crm (core only holds a read-only copy), where its users live
      const c = await one(q, `SELECT id FROM marketing_companies WHERE id = $1 FOR UPDATE`, [companyId]);
      if (!c) throw notFound();
      const n = await one(q, `SELECT count(*)::int AS n FROM marketing_company_users WHERE company_id = $1`, [companyId]);
      if (n.n >= 30) throw conflict('الشركة عندها 30 حساب — وقّف حساب قديم أو عدّله');
      await loginFree(q, f.email ?? null, f.norm ?? null, companyId, '00000000-0000-0000-0000-000000000000');
      const u = await one(q, `INSERT INTO marketing_company_users (company_id, name, role, login_email, login_phone, login_phone_norm, password_hash, created_by, created_by_user)
                              VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
        [companyId, f.name, f.role, f.email ?? null, f.phone ?? null, f.norm ?? null, f.hash, by.employee, by.user]);
      await audit(q, by.employee, 'marketing_company.user_created', 'marketing_company', companyId, undefined,
        { user: u.id, name: u.name, role: u.role, email: u.login_email, phone: u.login_phone, byUser: by.user });
      return userShape(u);
    });
  }

  async function updateUser(companyId: string, uid: string, b: Record<string, unknown>, by: { employee: string | null; user: string | null }) {
    await needTeam();
    if (!isUuid(uid)) throw notFound();
    const f = await readUser(b, false);
    return db.tx(async (q) => {
      const before = await one(q, `SELECT * FROM marketing_company_users WHERE id = $1 AND company_id = $2 FOR UPDATE`, [uid, companyId]);
      if (!before) throw notFound();
      // a manager never locks himself out (nor makes himself a media buyer) — another manager / the company's sign-in does
      if (by.user === uid && (f.active === false || (f.role && f.role !== before.role))) throw forbidden('مينفعش تقفل أو تغيّر نوع حسابك انت');
      const email = f.email !== undefined ? f.email : before.login_email;
      const phone = f.phone !== undefined ? f.phone : before.login_phone;
      if (!email && !phone) throw invalid('لازم يفضل إيميل أو موبايل للدخول', { field: 'email' });
      if (f.email !== undefined || f.phone !== undefined) {
        await loginFree(q, f.email !== undefined ? f.email : null, f.phone !== undefined ? (f.norm ?? null) : null, companyId, uid);
      }
      const row = await one(q, `
        UPDATE marketing_company_users SET name = COALESCE($2, name), role = COALESCE($3, role),
               login_email = $4, login_phone = $5, login_phone_norm = CASE WHEN $6 THEN $7 ELSE login_phone_norm END,
               password_hash = COALESCE($8, password_hash), must_change_password = (must_change_password OR $8 IS NOT NULL),
               failed_logins = CASE WHEN $8 IS NULL THEN failed_logins ELSE 0 END, locked_until = CASE WHEN $8 IS NULL THEN locked_until ELSE NULL END,
               active = COALESCE($9, active),
               device_id = CASE WHEN $10 THEN NULL ELSE device_id END, device_label = CASE WHEN $10 THEN NULL ELSE device_label END
         WHERE id = $1 RETURNING *`,
        [uid, f.name ?? null, f.role ?? null, email, phone, f.phone !== undefined, f.norm ?? null, f.hash ?? null, f.active ?? null, f.resetDevice === true]);
      if (f.resetDevice && Array.isArray(row.device_ids)) {
        await q.query(`UPDATE marketing_company_users SET device_ids = '{}', pending_device_id = NULL, pending_device_label = NULL, pending_device_at = NULL
                         WHERE id = $1`, [uid]);
      }
      // a new password, a new role, turned off or its phone freed: that account signs in again (everywhere)
      if (f.hash || f.active === false || f.resetDevice || (f.role && f.role !== before.role)) {
        await q.query(`UPDATE partner_sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`, [uid]);
      }
      if (f.hash) await clearAccount(q, `t:${uid}`);
      await audit(q, by.employee, 'marketing_company.user_updated', 'marketing_company', companyId,
        { user: uid, name: before.name, role: before.role, email: before.login_email, phone: before.login_phone, active: before.active },
        { name: row.name, role: row.role, email: row.login_email, phone: row.login_phone, active: row.active,
          passwordReset: !!f.hash, deviceReset: !!f.resetDevice, byUser: by.user });
      return userShape(row);
    });
  }

  // ------------------------------------------------------------------ the office's side
  r.get('/marketing-companies/:id/users', async (req) => {
    await admin(req);
    if (!isUuid(req.params.id)) throw notFound();
    if (!(await partnerTeamInstalled(db))) return ok({ users: [] });
    return ok({ users: await listUsers(req.params.id) });
  });
  r.post('/marketing-companies/:id/users', async (req) => {
    const a = await admin(req);
    if (!isUuid(req.params.id)) throw notFound();
    return ok({ user: await createUser(req.params.id, obj(req.body), { employee: a.id, user: null }) });
  });
  r.patch('/marketing-companies/:id/users/:uid', async (req) => {
    const a = await admin(req);
    if (!isUuid(req.params.id)) throw notFound();
    return ok({ user: await updateUser(req.params.id, req.params.uid, obj(req.body), { employee: a.id, user: null }) });
  });

  // ------------------------------------------------------------------ the company's side (its own sign-in / its managers)
  const teamManager = async (req: Req) => {
    const p = await partner(req);
    if (!canManageTeam(p)) throw forbidden('حسابات الفريق للمدير العام بتاع الشركة بس');
    return p;
  };
  r.get('/partner/team', async (req) => {
    const p = await teamManager(req);
    if (!(await partnerTeamInstalled(db))) return ok({ users: [] });
    return ok({ users: await listUsers(p.companyId), me: p.userId });
  });
  r.post('/partner/team', async (req) => {
    const p = await teamManager(req);
    return ok({ user: await createUser(p.companyId, obj(req.body), { employee: null, user: p.userId }) });
  });
  r.patch('/partner/team/:uid', async (req) => {
    const p = await teamManager(req);
    return ok({ user: await updateUser(p.companyId, req.params.uid, obj(req.body), { employee: null, user: p.userId }) });
  });
};

/** a lead the marketing company adds on one of its campaigns (its own page or the sales dashboard's «إنشاء عميل محتمل») */
export async function partnerAddLead(db: Db, p: { companyId: string; name: string }, b: Record<string, unknown>, now: Date) {
    const campaignId = String(b.campaignId ?? '');
    if (!isUuid(campaignId)) throw invalid('اختار الحملة', { field: 'campaignId' });
    const c = await one(db, `SELECT * FROM lead_campaigns WHERE id = $1 AND marketing_company_id = $2 AND active`, [campaignId, p.companyId]);
    if (!c) throw invalid('اختار حملة من حملاتك', { field: 'campaignId' });
    const x = readLead({ fullName: b.fullName, phone: b.phone, email: b.email, notes: b.notes, kind: 'fresh' });
    x.campaignId = c.id; x.projectId = c.project_id ?? null; x.channelId = c.channel_id ?? null;
    const lead = await db.tx(async (q) => {
      if (await one(q, `SELECT 1 FROM leads WHERE campaign_id = $1 AND phone_norm = $2 AND created_at > $3::timestamptz - interval '1 day'`, [c.id, phoneNorm(x.phone), now])) {
        throw conflict('الرقم ده اتضاف على الحملة دي النهارده');
      }
      // «الليد ده موجود» (never whose) — «إضافة» adds it as a repeat that is NOT distributed: the watchers are told
      const dup = await refuseExisting(q, null, [x.phone, ...x.extraPhones], b.confirmDuplicate === true);
      let l: any;
      if (dup) {
        l = (await insertLead(q, null, x, null, now, 'form', [], { confirmedRepeat: true })).lead;
        for (const to of await duplicateWatchers(q)) {
          await notify(q, { to, type: 'lead_duplicate_partner', title: `شركة التسويق ${p.name} ضافت ليد وكان موجود`,
            body: `${x.fullName} (${x.phone}) — حملة ${c.name}. مش متوزع؛ قرّر تعمل فيه إيه`, entity: 'lead', entityId: l.id, dedupeKey: `lead:${l.id}:partner_dup` });
        }
      } else {
        l = await deliverLead(q, x, (c.assign_mode ?? 'turn') as RouteMode, c.form_assignees ?? [], now, p.name, c.name);
      }
      await q.query(`UPDATE leads SET partner_company_id = $2 WHERE id = $1`, [l.id, p.companyId]);
      await audit(q, null, 'partner.lead_create', 'lead', l.id, undefined, { company: p.companyId, campaign: c.id });
      return l;
    });
    return ok({ lead: { id: lead.id, refNo: Number(lead.ref_no) } }, 201);
  }

/**
 * The company's notifications (the same page as everyone's): what happened on its campaigns' leads in the last 30 days
 * (a new lead, a salesman's follow-up) is kept as rows it reads / deletes like an employee's; once deleted, never back.
 */
export async function syncPartnerNotifications(q: Q, companyId: string, now: Date) {
  await q.query(`
    INSERT INTO partner_notifications (company_id, key, type, title, body, entity, entity_id, created_at, read_at)
    SELECT $1, z.key, z.type, z.title, z.body, 'lead', z.lead_id::text, z.at,
           CASE WHEN mc.notifications_seen_at IS NOT NULL AND z.at <= mc.notifications_seen_at THEN mc.notifications_seen_at END
      FROM (
        SELECT 'lead:' || l.id AS key, 'lead_partner_new' AS type, 'ليد جديد: ' || l.full_name AS title, COALESCE(cp.name, '') AS body,
               l.id AS lead_id, l.created_at AS at
          FROM leads l LEFT JOIN lead_campaigns cp ON cp.id = l.campaign_id
         WHERE ${SEES(1)} AND l.created_at > $2::timestamptz - interval '30 days'
        UNION ALL
        SELECT 'action:' || a.id, 'lead_partner_action', l.full_name || ': ' || COALESCE(st.name_ar, 'متابعة'),
               concat_ws(' — ', e.full_name, NULLIF(a.comment, '')), l.id, a.created_at
          FROM lead_actions a JOIN leads l ON l.id = a.lead_id LEFT JOIN lead_campaigns cp ON cp.id = l.campaign_id
          LEFT JOIN lead_stages st ON st.key = a.stage LEFT JOIN employees e ON e.id = a.by_id
         WHERE ${SEES(1)} AND a.parent_id IS NULL AND NOT a.auto AND a.created_at > $2::timestamptz - interval '30 days'
      ) z CROSS JOIN marketing_companies mc
     WHERE mc.id = $1
    ON CONFLICT (company_id, key) DO NOTHING`, [companyId, now]);
}

/** Meta campaign a lead came from: counted (and whether it was taken) so the settings can offer to link it */
export async function seeMetaCampaign(q: Q, id: string, name: string, skipped: boolean) {
  if (!META_ID.test(id)) return;
  await q.query(`INSERT INTO meta_seen_campaigns (campaign_id, name, leads, skipped, last_at) VALUES ($1,$2,1,$3,now())
                 ON CONFLICT (campaign_id) DO UPDATE SET name = CASE WHEN EXCLUDED.name <> '' THEN EXCLUDED.name ELSE meta_seen_campaigns.name END,
                   leads = meta_seen_campaigns.leads + 1, skipped = meta_seen_campaigns.skipped + EXCLUDED.skipped, last_at = now()`,
    [id, name.slice(0, 200), skipped ? 1 : 0]);
}
