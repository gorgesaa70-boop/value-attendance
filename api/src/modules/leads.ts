import { ok, type Module } from '../ctx.ts';
import { hasColumn, hasTable, one, type Q } from '../db.ts';
import { leadWhatsApp } from './whatsapp.ts';
import { AppError } from '../http/errors.ts';
import { conflict, forbidden, invalid, notFound } from '../http/errors.ts';
import { bool, isUuid, num, obj, oneOf, str } from '../http/validate.ts';
import { adminOfficerSql, audit, authenticate, has, teamMemberIds, type Actor } from '../auth/context.ts';
import type { Req } from '../http/router.ts';
import { notify } from './notify.ts';
import { defineCommand } from '../split/commands.ts';
import { foreign, pinTo, splitMark } from '../split/outbox.ts';
import { jobsInstalled, markDue } from '../split/jobs.ts';
import { refreshClientInDrafts } from './project-forms.ts';
import { guardAdIdsWrite, guardCompanyChange, guardMappingWrite, withMappingGuard } from './meta_agency.ts';

/**
 * نظام الليدز — see db/migrations/055_leads.sql.
 *  - موزّع الليدز (leads.distribute): adds / imports leads and picks the salesmen (several → they take turns)
 *  - مدير السيلز (leads.team): sees his team's leads and moves them between his people
 *  - السيلز (leads.own): his leads only — «إضافة أكشن», the reservation from the lead
 *  - leads.read_all: every lead + the reports; leads.config: channels / campaigns / cancel reasons
 */
export const STAGES = ['new', 'no_answer', 'following', 'interested', 'meeting', 'after_meeting', 'reschedule', 'cancelled', 'reservation', 'done_deal'] as const;
export type Stage = typeof STAGES[number];
export const STAGE_AR: Record<Stage, string> = {
  new: 'جديد', no_answer: 'لا رد على المكالمة الأولى', following: 'متابعة', interested: 'مهتم', meeting: 'اجتماع',
  after_meeting: 'متابعة بعد الاجتماع', reschedule: 'إعادة جدولة الاجتماع', cancelled: 'إلغاء', reservation: 'حجز', done_deal: 'صفقة مكتملة',
};
/** the stages the salesman picks in «إضافة أكشن» (حجز / تم البيع come from the reservation and the contract) */
const ACTION_STAGES = ['no_answer', 'following', 'interested', 'meeting', 'after_meeting', 'reschedule', 'cancelled'] as const;
const CLOSED: Stage[] = ['cancelled', 'done_deal'];
const NO_DATE: Stage[] = ['cancelled', 'reservation', 'done_deal'];
export const OPEN_SQL = `l.stage NOT IN ('cancelled','done_deal','reservation')`;
/** a lead is late once its follow-up time + the stage's «مدة التأخير» passed */
export const LATE = (t: string) => `(l.next_at + make_interval(mins => COALESCE((SELECT st.delay_minutes FROM lead_stages st WHERE st.key = l.stage), 0)) < ${t})`;
/** the stages as the leads settings keep them (built-in + added) */
export async function stagesOf(q: Q, onlyActive = false): Promise<any[]> {
  return (await q.query(`SELECT * FROM lead_stages ${onlyActive ? 'WHERE active' : ''} ORDER BY sort, created_at`)).rows;
}
export const stageShape = (x: any) => ({ key: x.key, name: x.name_ar, kind: x.kind, needsDate: x.needs_date, color: x.color,
  alertMinutes: x.alert_minutes, delayMinutes: x.delay_minutes, sort: x.sort, active: x.active, builtin: x.builtin,
  action: x.active && (x.kind === 'action' || x.kind === 'lost') });
const SM_OF = `NULLIF(COALESCE(e.sales_manager_id, t.manager_id), e.id)`;

const r2 = (v: number) => Math.round(v * 100) / 100;
const n = (v: unknown) => Number(v ?? 0);
const iso = (v: unknown) => (v == null ? null : v instanceof Date ? v.toISOString() : String(v));

/** SQL: employee [e] has [perm] — his role's, with his own exceptions (employee_permissions) */
export const empHas = (e: string, perm: string) => `((EXISTS (SELECT 1 FROM role_permissions rpx WHERE rpx.role_key = COALESCE(${e}.position_key, ${e}.role_key) AND rpx.perm_key = '${perm}')
   AND NOT EXISTS (SELECT 1 FROM employee_permissions epx WHERE epx.employee_id = ${e}.id AND epx.perm_key = '${perm}' AND NOT epx.allow))
   OR EXISTS (SELECT 1 FROM employee_permissions epx WHERE epx.employee_id = ${e}.id AND epx.perm_key = '${perm}' AND epx.allow))`;

export const canAll = (a: Actor) => has(a, 'leads.read_all') || has(a, 'leads.distribute');
export const canDistribute = (a: Actor) => has(a, 'leads.distribute');
export const canTeam = (a: Actor) => has(a, 'leads.team');
const canOwn = (a: Actor) => has(a, 'leads.own');
export const canConfig = (a: Actor) => has(a, 'leads.config');
export const anyLeads = (a: Actor) => !!a.partner || canAll(a) || canTeam(a) || canOwn(a);

/** digits only; an Egyptian mobile in any form (+20 / 0020 / 20 / 1xxxxxxxxx) becomes 01xxxxxxxxx */
export function phoneNorm(v: unknown): string {
  let d = String(v ?? '').replace(/[٠-٩]/g, (c) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(c))).replace(/\D/g, '');
  if (d.startsWith('0020')) d = d.slice(4);
  else if (d.startsWith('20') && d.length === 12) d = d.slice(2);
  if (/^1\d{9}$/.test(d)) d = '0' + d;
  return d;
}

/** the people whose leads the actor sees: everyone (null) or a list of employee ids */
export async function seenPeople(q: Q, a: Actor): Promise<string[] | null> {
  if (a.partner) return [];   // a marketing company: no salesman's leads (scopeSql gives it its campaigns' ones)
  if (canAll(a)) return null;
  const ids = [a.id];
  if (canTeam(a)) ids.push(...await teamMemberIds(q, a.id));
  return ids;
}

/** SQL condition (alias l) for the leads the actor sees; pushes its parameters */
export async function scopeSql(q: Q, a: Actor, params: unknown[]): Promise<string> {
  if (a.partner) {
    // a marketing company (read-only): the leads of the campaigns linked to it, and the ones it added itself
    params.push(a.partner); const c = params.length;
    return `(l.partner_company_id = $${c} OR EXISTS (SELECT 1 FROM lead_campaigns cpx WHERE cpx.id = l.campaign_id AND cpx.marketing_company_id = $${c}))`;
  }
  const people = await seenPeople(q, a);
  if (!people) return 'TRUE';
  params.push(people); const p = params.length;
  params.push(a.id); const me = params.length;
  return `(l.assigned_to = ANY($${p}::uuid[]) OR (l.assigned_to IS NULL AND l.created_by = $${me})
           OR EXISTS (SELECT 1 FROM lead_referrals rf WHERE rf.lead_id = l.id AND rf.employee_id = $${me}))`;
}

export async function canSee(q: Q, a: Actor, leadId: string): Promise<boolean> {
  const params: unknown[] = [leadId];
  const s = await scopeSql(q, a, params);
  return !!(await one(q, `SELECT 1 FROM leads l WHERE l.id = $1 AND ${s}`, params));
}

/** who may work a lead (أكشن / حجز): its salesman, a salesman it was shared with, his team manager, the distributor */
export async function canWork(q: Q, a: Actor, l: any): Promise<boolean> {
  if (l.assigned_to === a.id || canDistribute(a)) return true;
  if (await one(q, `SELECT 1 FROM lead_referrals WHERE lead_id = $1 AND employee_id = $2`, [l.id, a.id])) return true;
  if (canTeam(a) && l.assigned_to && (await teamMemberIds(q, a.id)).includes(l.assigned_to)) return true;
  return false;
}

/** the salesmen the actor may give leads to */
export async function assignable(q: Q, a: Actor): Promise<any[]> {
  const rows = (await q.query(`
    SELECT DISTINCT e.id, e.full_name, e.code, e.role_key, e.team_id
      FROM employees e
     WHERE ${empHas('e', 'leads.own')} AND e.status = 'active' AND COALESCE(e.legacy_fields->>'status', '') <> 'تم التصفيه' ORDER BY e.full_name`)).rows;
  if (canDistribute(a)) return rows;
  if (canTeam(a)) {
    const team = new Set([a.id, ...await teamMemberIds(q, a.id)]);
    return rows.filter((e) => team.has(e.id));
  }
  return rows.filter((e) => e.id === a.id);
}

/** the order the given salesmen take their next leads in: the one who got a lead longest ago first */
export async function rotation(q: Q, ids: string[]): Promise<string[]> {
  const r = await q.query(`
    SELECT x.id FROM unnest($1::uuid[]) WITH ORDINALITY AS x(id, ord)
     ORDER BY (SELECT max(l.assigned_at) FROM leads l WHERE l.assigned_to = x.id) ASC NULLS FIRST, x.ord`, [ids]);
  return r.rows.map((x) => x.id);
}

export async function pickAssignees(q: Q, a: Actor, b: Record<string, unknown>, field = 'assignees'): Promise<string[]> {
  const raw = b[field];
  const ids = Array.isArray(raw) ? [...new Set(raw.filter((x): x is string => typeof x === 'string' && isUuid(x)))] : [];
  if (!ids.length) return [];
  const allowed = new Set((await assignable(q, a)).map((e) => e.id));
  for (const id of ids) if (!allowed.has(id)) throw invalid('اختار سيلز من اللي ينفع توزّع عليهم', { field });
  return ids;
}

export async function log(q: Q, leadId: string, kind: string, by: string | null, data: Record<string, unknown> = {}) {
  await q.query(`INSERT INTO lead_logs (lead_id, kind, by_id, data) VALUES ($1,$2,$3,$4)`, [leadId, kind, by, JSON.stringify(data)]);
}

export const LIST_SELECT = `
  SELECT l.*, s.full_name AS assigned_name, cr.full_name AS created_name, lb.full_name AS last_by_name,
         p.name AS project_name, ch.name AS channel_name, cp.name AS campaign_name, rs.name AS cancel_reason_name,
         d.full_name AS duplicate_of_name, dso.full_name AS duplicate_of_owner, stg.name_ar AS stage_name, stg.delay_minutes AS stage_delay
    FROM leads l
    LEFT JOIN lead_stages stg ON stg.key = l.stage
    LEFT JOIN employees s ON s.id = l.assigned_to
    LEFT JOIN employees cr ON cr.id = l.created_by
    LEFT JOIN employees lb ON lb.id = l.last_action_by
    LEFT JOIN commission_projects p ON p.id = l.project_id
    LEFT JOIN lead_channels ch ON ch.id = l.channel_id
    LEFT JOIN lead_campaigns cp ON cp.id = l.campaign_id
    LEFT JOIN lead_cancel_reasons rs ON rs.id = l.cancel_reason_id
    LEFT JOIN leads d ON d.id = l.duplicate_of
    LEFT JOIN employees dso ON dso.id = d.assigned_to`;

/** [seesDup]: the viewer may know who has the original of a repeated lead (المالك / المدير العام / مدير المبيعات / المسؤول الإداري) */
export function shape(l: any, now: Date, pendingMin: number, seesDup = false) {
  const next = l.next_at ? new Date(l.next_at) : null;
  const open = !['cancelled', 'done_deal', 'reservation'].includes(l.stage);
  const assignedAt = l.assigned_at ? new Date(l.assigned_at) : null;
  const acted = l.last_action_at && assignedAt && new Date(l.last_action_at) >= assignedAt;
  return {
    id: l.id, refNo: Number(l.ref_no), fullName: l.full_name, phone: l.phone, extraPhones: l.extra_phones ?? [], email: l.email,
    budget: l.budget == null ? null : n(l.budget), kind: l.kind, rating: l.rating ?? null, stage: l.stage, stageAr: l.stage_name ?? STAGE_AR[l.stage as Stage] ?? l.stage, stars: l.stars ?? null,
    stageChangedAt: iso(l.stage_changed_at), stageDays: Math.max(0, Math.floor((now.getTime() - new Date(l.stage_changed_at).getTime()) / 86_400_000)),
    nextAt: iso(l.next_at), overdue: !!(open && next && next.getTime() + (Number(l.stage_delay) || 0) * 60_000 < now.getTime()),
    pending: !!(open && l.assigned_to && assignedAt && !acted && now.getTime() - assignedAt.getTime() >= pendingMin * 60_000),
    lastActionAt: iso(l.last_action_at), lastActionByName: l.last_by_name ?? null, lastComment: l.last_comment, noAnswerCount: l.no_answer_count,
    assignedTo: l.assigned_to ? { id: l.assigned_to, name: l.assigned_name } : null, assignedAt: iso(l.assigned_at),
    project: l.project_id ? { id: l.project_id, name: l.project_name } : null,
    // «هيتحدد بعد المكالمة» (108) — told apart from a lead that simply has no project (a form, a marketing company …)
    projectPending: l.project_pending === true,
    // 134: a listed property (إعادة بيع / إيجار) instead of a project
    listing: l.listing_id ? { id: l.listing_id, kind: l.listing_kind, name: l.listing_title ?? '' } : null,
    channel: l.channel_id ? { id: l.channel_id, name: l.channel_name } : null,
    campaign: l.campaign_id ? { id: l.campaign_id, name: l.campaign_name } : null,
    cancelReason: l.cancel_reason_id ? { id: l.cancel_reason_id, name: l.cancel_reason_name } : null,
    duplicateOf: l.duplicate_of ? { id: l.duplicate_of, name: l.duplicate_of_name, ...(seesDup ? { owner: l.duplicate_of_owner ?? null } : {}) } : null,
    notes: l.notes, createdAt: iso(l.created_at), createdByName: l.created_name ?? null,
    // 132: where he wrote / where we got him from (null: not known)
    leadSource: l.lead_source ?? null, acquisitionSource: l.acquisition_source ?? null,
    attributionByMeta: l.attribution_source === 'whatsapp_referral' && !!l.campaign_id,
  };
}

export async function pendingMinutes(q: Q): Promise<number> {
  const s = await one(q, `SELECT lead_pending_minutes FROM company_settings LIMIT 1`);
  return n(s?.lead_pending_minutes) || 25;
}

/** a campaign's channels: channel_ids (130) or else its single channel_id */
function channelsOf(c: { channel_id?: string | null; channel_ids?: string[] | null }): string[] {
  const ids = Array.isArray(c.channel_ids) ? c.channel_ids : [];
  // a list that lost its first channel (changed on the single-channel form of a marketing company) is out of date
  return ids.length && ids[0] === c.channel_id ? ids : c.channel_id ? [c.channel_id] : [];
}
/** a reference (channel / campaign / project / reason) that must exist and be active */
export async function ref(q: Q, table: string, id: unknown, field: string, msg: string): Promise<string | null> {
  if (id === undefined || id === null || id === '') return null;
  if (typeof id !== 'string' || !isUuid(id)) throw invalid(msg, { field });
  const active = table === 'commission_projects' ? `status = 'active'` : 'active';
  if (!await one(q, `SELECT 1 FROM ${table} WHERE id = $1 AND ${active}`, [id])) throw invalid(msg, { field });
  return id;
}

/**
 * 134: a listed property (إعادة بيع / إيجار) instead of a project. The listings live in realestate — read there; an
 * available one (or the one the lead already has). null: none asked. Before 134 a property cannot be stored → 409.
 */
export async function pickListing(q: Q, id: unknown, current: string | null = null): Promise<{ id: string; kind: string; title: string } | null> {
  if (id === undefined || id === null || id === '') return null;
  if (typeof id !== 'string' || !isUuid(id)) throw invalid('اختار العقار', { field: 'listingId' });
  if (!await hasColumn(q, 'leads', 'listing_id')) throw new AppError('conflict', 'ربط الليد بعقار محتاج تحديث 134 للقاعدة', { reason: 'migration_134_missing' });
  const { listingsInstalled } = await import('./brokerage.ts');
  if (!await listingsInstalled(q)) throw invalid('عرض العقارات لسه مش متفعّل', { field: 'listingId' });
  const l = await one(foreign(q, 'realestate'), `SELECT id, kind, title, status FROM brokerage_listings WHERE id = $1`, [id]);
  if (!l || (l.status !== 'available' && l.id !== current) || !['resale', 'rental'].includes(l.kind)) {
    throw invalid('العقار ده مش متاح', { field: 'listingId' });
  }
  return { id: l.id, kind: l.kind, title: String(l.title ?? '').slice(0, 200) };
}

/** 134: the available listed properties for the lead form's «إعادة بيع» / «إيجار» buttons ([] before 088 / 134) */
async function availableListings(q: Q): Promise<{ id: string; kind: string; name: string }[]> {
  if (!await hasColumn(q, 'leads', 'listing_id')) return [];
  const { listingsInstalled } = await import('./brokerage.ts');
  if (!await listingsInstalled(q)) return [];
  const r = await foreign(q, 'realestate').query(
    `SELECT id, kind, title, address FROM brokerage_listings WHERE status = 'available' AND kind IN ('resale','rental') ORDER BY created_at DESC LIMIT 500`);
  return r.rows.map((l: any) => ({ id: l.id, kind: l.kind, name: [l.title, l.address].filter((x) => String(x ?? '').trim()).join(' — ') }));
}

export interface NewLead { fullName: string; phone: string; extraPhones: string[]; email: string; budget: number | null; kind: 'fresh' | 'cold';
  channelId: string | null; campaignId: string | null; projectId: string | null; notes: string;
  /** «هيتحدد بعد المكالمة»: no project yet, on purpose (108) */
  projectPending?: boolean }

export function readLead(b: Record<string, unknown>): NewLead {
  const fullName = str(b, 'fullName', { min: 2, max: 120 })!;
  const phone = str(b, 'phone', { min: 5, max: 30 })!;
  if (phoneNorm(phone).length < 7) throw invalid('رقم الموبايل مش صحيح', { field: 'phone' });
  const extras = Array.isArray(b.extraPhones) ? b.extraPhones.filter((x): x is string => typeof x === 'string' && phoneNorm(x).length >= 7).slice(0, 5) : [];
  return {
    fullName, phone, extraPhones: extras.map((x) => x.trim()),
    email: (str(b, 'email', { optional: true, max: 160 }) ?? '').trim(),
    budget: num(b, 'budget', { optional: true, min: 0, max: 100_000_000_000 }) ?? null,
    kind: oneOf(b, 'kind', ['fresh', 'cold'] as const, true) ?? 'fresh',
    channelId: (b.channelId as string) || null, campaignId: (b.campaignId as string) || null, projectId: (b.projectId as string) || null,
    notes: (str(b, 'notes', { optional: true, max: 2000 }) ?? '').trim(),
  };
}

/** an existing lead with the same number (main or extra) */
export async function findDuplicate(q: Q, phones: string[]) {
  const norms = [...new Set(phones.map(phoneNorm).filter((p) => p.length >= 7))];
  return one(q, `SELECT l.*, e.full_name AS assigned_name, e.status AS assigned_status FROM leads l LEFT JOIN employees e ON e.id = l.assigned_to
                  WHERE l.duplicate_of IS NULL AND (l.phone_norm = ANY($1::text[]) OR EXISTS (
                    SELECT 1 FROM unnest(l.extra_phones) x WHERE regexp_replace(x, '\\D', '', 'g') = ANY($1::text[])))
                  ORDER BY l.created_at LIMIT 1`, [norms]);
}

/** the unit sales (finance) of a lead that joins another one follow it — in the split, right after the lead's commit */
/** 2026-12-10 (owner): a lead's new name / phone goes to its live units and their draft forms (finance) */
const clientFromLead = defineCommand<{ leadId: string; fullName: string; phone: string; fields: string[]; byId: string; at: string }>(
  'exclusive.client_from_lead', 'finance', async (q, { leadId, fullName, phone, fields, byId, at }) => {
  const now = new Date(at);
  const units = (await q.query(`UPDATE ex_units SET client_name = $2, client_phone = $3 WHERE lead_id = $1 AND status <> 'cancelled'
      AND (client_name IS DISTINCT FROM $2 OR client_phone IS DISTINCT FROM $3) RETURNING id`, [leadId, fullName, phone])).rows.map((x) => x.id as string);
  for (const id of units) await audit(q, byId, 'exclusive.unit.client_from_lead', 'ex_unit', id, undefined, { leadId, fields });
  const all = (await q.query(`SELECT id FROM ex_units WHERE lead_id = $1 AND status <> 'cancelled'`, [leadId])).rows.map((x) => x.id as string);
  await refreshClientInDrafts(q, all, { ...(fields.includes('fullName') ? { client_name: fullName } : {}),
    ...(fields.includes('phone') ? { client_phone: phone } : {}) }, byId, now);
});
const moveUnitsLead = defineCommand<{ fromId: string; intoId: string }>('sales.move_lead', 'finance', async (q, { fromId, intoId }) => {
  await q.query(`UPDATE ex_units SET lead_id = $2 WHERE lead_id = $1`, [fromId, intoId]);
});

/** 132: the WhatsApp conversations and ads of a lead that goes follow the one that stays */
async function moveWhatsApp(q: Q, fromId: string, intoId: string) {
  if (!await hasTable(q, 'whatsapp_conversations')) return;
  await q.query(`UPDATE whatsapp_conversations SET lead_id = $2 WHERE lead_id = $1`, [fromId, intoId]);
  await q.query(`UPDATE lead_touches SET lead_id = $2, is_first = false WHERE lead_id = $1`, [fromId, intoId]);
}

/** a repeated lead joins another one: its comments, steps, files, visits, shares, requests and chats move over; then it goes */
async function mergeLead(q: Q, fromId: string, intoId: string) {
  await moveWhatsApp(q, fromId, intoId);
  await q.query(`DELETE FROM lead_referrals f WHERE f.lead_id = $1 AND EXISTS (SELECT 1 FROM lead_referrals t WHERE t.lead_id = $2 AND t.employee_id = f.employee_id)`, [fromId, intoId]);
  await q.query(`DELETE FROM lead_requests WHERE lead_id = $1 AND EXISTS (SELECT 1 FROM lead_requests WHERE lead_id = $2)`, [fromId, intoId]);
  for (const t of ['lead_actions', 'lead_attachments', 'lead_checkins', 'lead_logs', 'lead_referrals', 'lead_requests', 'lead_whatsapp', 'tasks', 'deals'])
    await q.query(`UPDATE ${t} SET lead_id = $2 WHERE lead_id = $1`, [fromId, intoId]);
  await moveUnitsLead(q, { fromId, intoId });                     // the unit sales are finance (a command)
  await q.query(`UPDATE leads SET duplicate_of = $2 WHERE duplicate_of = $1`, [fromId, intoId]);
  await q.query(`UPDATE leads SET updated_at = now() WHERE id = $1`, [intoId]);
  await q.query(`DELETE FROM leads WHERE id = $1`, [fromId]);
}

/** who may know which salesman has a repeated lead: المالك / المدير العام / مدير المبيعات / المسؤول الإداري */
const WATCHERS_SQL = `e.status = 'active' AND (e.role_key IN ('owner', 'manager', 'sales_manager') OR ${adminOfficerSql('e')})`;
export async function seesDuplicates(q: Q, id: string | null) {
  return !!id && !!(await one(q, `SELECT 1 FROM employees e WHERE e.id = $1 AND ${WATCHERS_SQL}`, [id]));
}
export async function duplicateWatchers(q: Q) {
  return (await q.query(`SELECT e.id FROM employees e WHERE ${WATCHERS_SQL}`)).rows.map((x) => x.id as string);
}

/**
 * A lead added by hand whose number is already a lead: «الليد ده موجود» (409, reason «duplicate») — unless the adder
 * confirmed («إضافة»): then it is added as a repeat (it shows in «مكرر») and the original is returned. Only the watchers
 * learn which salesman has it; [viewer] null (a marketing company) never does.
 */
export async function refuseExisting(q: Q, viewer: string | null, phones: string[], confirmed = false) {
  const dup = await findDuplicate(q, phones);
  if (!dup || confirmed) return dup ?? null;
  const sees = await seesDuplicates(q, viewer);
  throw new AppError('conflict', sees
    ? `الليد ده موجود بالفعل (#${dup.ref_no} ${dup.full_name}) — ${dup.assigned_name ? `مع ${dup.assigned_name}` : 'مش متوزع'}`
    : 'الليد ده موجود بالفعل', { reason: 'duplicate' });
}

/**
 * Insert one lead. Its salesman: the one asked for, else the original lead's salesman for a repeated number,
 * else nobody (it waits in «مش متوزع»).
 */
export async function insertLead(q: Q, a: Actor | null, x: NewLead, assignTo: string | null, now: Date, source: 'create' | 'import' | 'form',
    pool: string[] = [], opts: { confirmedRepeat?: boolean } = {}) {
  const dup = await findDuplicate(q, [x.phone, ...x.extraPhones]);
  const by = a?.id ?? null;
  // a repeat added on purpose («إضافة» after «الليد ده موجود»): it goes where it was sent — not to the original's
  // salesman, who is not told (only the watchers are)
  const repeat = !!dup && !!opts.confirmedRepeat;
  if (a && dup && !repeat && !canDistribute(a) && !canTeam(a)) {
    throw conflict(dup.assigned_to === a.id ? 'العميل ده موجود عندك بالفعل' : `الرقم ده موجود قبل كده${dup.assigned_name ? ` عند ${dup.assigned_name}` : ''}`);
  }
  let to = assignTo;
  if (!repeat && dup && dup.assigned_to && dup.assigned_status === 'active') to = dup.assigned_to;
  const l = await one(q, `INSERT INTO leads (full_name, phone, phone_norm, extra_phones, email, budget, kind, channel_id, campaign_id, project_id,
        notes, created_by, created_at, updated_at, stage_changed_at, assigned_to, assigned_at, assigned_by, duplicate_of, assign_pool, project_pending)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$13,$13,$14,CASE WHEN $14::uuid IS NULL THEN NULL ELSE $13::timestamptz END,
              CASE WHEN $14::uuid IS NULL THEN NULL ELSE $12::uuid END,$15,$16,$17) RETURNING *`,
    [x.fullName, x.phone, phoneNorm(x.phone), x.extraPhones, x.email, x.budget, x.kind, x.channelId, x.campaignId, x.projectId, x.notes, by, now, to,
      dup?.id ?? null, pool.length > 1 ? pool : [], !x.projectId && x.projectPending === true]);
  await log(q, l.id, source, by, {});
  if (dup) await log(q, l.id, 'duplicate', by, { of: dup.id, ofRef: Number(dup.ref_no) });
  if (to) await log(q, l.id, 'assign', by, { to, mode: dup && to === dup.assigned_to ? 'duplicate' : pool.length > 1 ? 'turn' : 'manual', turn: pool.length > 1 });
  if (!repeat && dup && dup.assigned_to && dup.assigned_to !== by) {
    await notify(q, { to: dup.assigned_to, type: 'lead_duplicate', title: `العميل ${dup.full_name} رجع تاني`, body: `دخل كليد جديد برقم ${x.phone}`,
      entity: 'lead', entityId: l.id, dedupeKey: `lead:${l.id}:dup` });
  }
  return { lead: l, duplicate: !!dup, to };
}

export const leadsModule: Module = (r, { db, clock }) => {
  const auth = async (req: Req) => {
    const a = await authenticate(db, req);
    if (!anyLeads(a)) throw forbidden();
    return a;
  };

  // ------------------------------------------------------------------ meta
  r.get('/leads/meta', async (req) => {
    const a = await auth(req);
    const [channels, campaigns, reasons, projects, people] = await Promise.all([
      db.query(`SELECT id, name FROM lead_channels WHERE active ORDER BY sort, name`),
      db.query(`SELECT c.id, c.name, c.channel_id, to_jsonb(c) -> 'channel_ids' AS channel_ids, c.project_id, mk.name AS company_name FROM lead_campaigns c
                  LEFT JOIN marketing_companies mk ON mk.id = c.marketing_company_id
                 WHERE c.active AND ($1::uuid IS NULL OR c.marketing_company_id = $1) ORDER BY c.created_at DESC`, [a.partner ?? null]),
      db.query(`SELECT id, name FROM lead_cancel_reasons WHERE active ORDER BY sort, name`),
      db.query(`SELECT id, name, kind FROM commission_projects WHERE status = 'active' ORDER BY name`),
      assignable(db, a),
    ]);
    return ok({
      stages: (await stagesOf(db)).map(stageShape),
      channels: channels.rows, cancelReasons: reasons.rows, projects: projects.rows,
      // 134: the lead form's «إعادة بيع» / «إيجار» (not for a marketing company)
      listings: a.partner ? [] : await availableListings(db).catch(() => []),
      campaigns: campaigns.rows.map((c) => ({ id: c.id, name: c.name, channelId: c.channel_id, channelIds: channelsOf(c), projectId: c.project_id, company: c.company_name ?? null })),
      assignees: (canDistribute(a) || canTeam(a)) ? people.map((e) => ({ id: e.id, name: e.full_name, code: e.code })) : [],
      // a marketing company: it adds leads (on its campaigns) and opens the settings to look — nothing else
      can: a.partner ? { all: false, distribute: false, team: false, own: false, config: true, reports: false, import: false, assign: false,
        create: true, edit: false, export: false, tasks: true, roles: false, stages: false, deals: false, dealCreate: false, partner: true } : {
        all: canAll(a), distribute: canDistribute(a), team: canTeam(a), own: canOwn(a), config: canConfig(a),
        reports: has(a, 'leads.reports'), import: has(a, 'leads.import'), assign: canDistribute(a) || canTeam(a),
        create: has(a, 'leads.create'), edit: has(a, 'leads.edit'), export: has(a, 'leads.export'), tasks: has(a, 'leads.tasks'),
        roles: has(a, 'roles.manage'), stages: has(a, 'leads.stages'), deals: has(a, 'deals.view'), dealCreate: has(a, 'deals.create') },
      pendingMinutes: await pendingMinutes(db), me: a.id,
    });
  });

  // ------------------------------------------------------------------ the list
  r.get('/leads', async (req) => {
    const a = await auth(req);
    const qs = req.query;
    const now = clock();
    const pm = await pendingMinutes(db);
    const sd = await seesDuplicates(db, a.id);
    const params: unknown[] = [];
    const base: string[] = [await scopeSql(db, a, params)];
    const add = (sql: (i: number) => string, v: unknown) => { params.push(v); base.push(sql(params.length)); };
    const uuidQ = (k: string) => { const v = qs.get(k); return v && isUuid(v) ? v : null; };
    if (uuidQ('projectId')) add((i) => `l.project_id = $${i}`, uuidQ('projectId'));
    if (uuidQ('channelId')) add((i) => `l.channel_id = $${i}`, uuidQ('channelId'));
    if (uuidQ('campaignId')) add((i) => `l.campaign_id = $${i}`, uuidQ('campaignId'));
    if (uuidQ('cancelReasonId')) add((i) => `l.cancel_reason_id = $${i}`, uuidQ('cancelReasonId'));
    if (uuidQ('assignedTo')) add((i) => `l.assigned_to = $${i}`, uuidQ('assignedTo'));
    // 132: «عملاء واتساب» / «فيسبوك» / «إنستجرام» / «واتساب مباشر»
    const source = qs.get('source');
    if (source && ['whatsapp', 'facebook', 'instagram', 'whatsapp_organic'].includes(source) && await hasColumn(db, 'leads', 'acquisition_source')) {
      if (source === 'whatsapp') base.push(`l.lead_source = 'whatsapp'`);
      else if (source === 'whatsapp_organic') base.push(`l.acquisition_source = 'whatsapp_organic'`);
      // a lead form's lead has no acquisition_source: its channel says it
      else add((i) => `(l.acquisition_source = '${source}' OR (l.acquisition_source IS NULL AND l.channel_id = (SELECT id FROM lead_channels WHERE name = $${i})))`, source === 'facebook' ? 'فيسبوك' : 'إنستجرام');
    }
    const from = qs.get('from'), to = qs.get('to');
    if (from && /^\d{4}-\d{2}-\d{2}$/.test(from)) add((i) => `l.created_at >= ($${i}::date::timestamp AT TIME ZONE 'Africa/Cairo')`, from);
    if (to && /^\d{4}-\d{2}-\d{2}$/.test(to)) add((i) => `l.created_at < (($${i}::date + 1)::timestamp AT TIME ZONE 'Africa/Cairo')`, to);
    const rating = qs.get('rating');
    if (rating && ['hot', 'warm', 'cold'].includes(rating)) add((i) => `l.rating = $${i}`, rating);
    if (qs.get('noAnswer') === '1') base.push(`l.no_answer_count > 0`);
    if (qs.get('noAction') === '1') base.push(`l.last_action_at IS NULL`);
    // the numbers strip of «لوحة السيلز» opens its own leads (2026-12-14): today = Cairo's day of the request
    const day = (x: string, i: number) => `(${x} AT TIME ZONE 'Africa/Cairo')::date = ($${i}::timestamptz AT TIME ZONE 'Africa/Cairo')::date`;
    const ACTIVITY: Record<string, (i: number) => string> = {
      calls: (i) => `EXISTS (SELECT 1 FROM lead_logs g WHERE g.lead_id = l.id AND g.kind = 'call' AND ${day('g.created_at', i)})`,
      whatsapp: (i) => `EXISTS (SELECT 1 FROM lead_logs g WHERE g.lead_id = l.id AND g.kind = 'whatsapp' AND ${day('g.created_at', i)})`,
      created: (i) => day('l.created_at', i),
      answered: (i) => `EXISTS (SELECT 1 FROM lead_actions x WHERE x.lead_id = l.id AND x.answered AND NOT x.auto AND ${day('x.created_at', i)})`,
      noAnswer: (i) => `EXISTS (SELECT 1 FROM lead_actions x WHERE x.lead_id = l.id AND x.answered = false AND NOT x.auto AND ${day('x.created_at', i)})`,
      responded: (i) => `l.assigned_at >= $${i}::timestamptz - interval '7 days'
        AND EXISTS (SELECT 1 FROM lead_actions x WHERE x.lead_id = l.id AND NOT x.auto AND x.created_at >= l.assigned_at)`,
    };
    const activity = qs.get('activity') ?? '';
    if (ACTIVITY[activity]) add(ACTIVITY[activity], now);
    const search = (qs.get('q') ?? '').trim();
    if (search) {
      const digits = phoneNorm(search);
      params.push(`%${search.toLowerCase()}%`); const i = params.length;
      const conds = [`lower(l.full_name) LIKE $${i}`, `lower(l.last_comment) LIKE $${i}`, `lower(l.email) LIKE $${i}`];
      if (/^\d{4,7}$/.test(search)) conds.push(`l.ref_no = ${Number(search)}`);
      if (digits.length >= 4) { params.push(`%${digits.replace(/^0/, '')}%`); conds.push(`l.phone_norm LIKE $${params.length}`); }
      base.push(`(${conds.join(' OR ')})`);
    }
    params.push(now); const nowI = params.length;
    params.push(pm); const pmI = params.length;
    // every query below binds all of these (Postgres wants each parameter used)
    base.push(`$${nowI}::timestamptz IS NOT NULL AND $${pmI}::int IS NOT NULL`);
    const baseLen = params.length;
    const TABS: Record<string, string> = {
      all: 'TRUE',
      mine: `l.assigned_to = '${a.id}'`,
      fresh: `l.stage = 'new' AND l.kind = 'fresh'`,
      cold: `l.kind = 'cold' AND ${OPEN_SQL}`,
      duplicated: `l.duplicate_of IS NOT NULL`,
      delay: `${OPEN_SQL} AND ${LATE(`$${nowI}`)}`,
      pending: `${OPEN_SQL} AND l.assigned_to IS NOT NULL AND (l.last_action_at IS NULL OR l.last_action_at < l.assigned_at)
                AND l.assigned_at <= $${nowI}::timestamptz - make_interval(mins => $${pmI})`,
      unassigned: `l.assigned_to IS NULL`,
      shared: `EXISTS (SELECT 1 FROM lead_referrals rf WHERE rf.lead_id = l.id)`,
      today: `${OPEN_SQL} AND (l.next_at AT TIME ZONE 'Africa/Cairo')::date = ($${nowI}::timestamptz AT TIME ZONE 'Africa/Cairo')::date`,
    };
    const tab = qs.get('tab') && Object.hasOwn(TABS, qs.get('tab')!) ? qs.get('tab')! : 'all';
    const stage = qs.get('stage');
    const where = [...base];
    where.push(TABS[tab]);
    if (stage && (STAGES as readonly string[]).includes(stage)) { params.push(stage); where.push(`l.stage = $${params.length}`); }
    const size = Math.min(Math.max(Math.trunc(Number(qs.get('size'))) || 25, 5), 200);
    const page = Math.min(Math.max(Math.trunc(Number(qs.get('page'))) || 1, 1), 10000);
    const sortKey = qs.get('sort') ?? (canAll(a) || canTeam(a) ? 'created' : 'next');
    const ORDER: Record<string, string> = {
      created: 'l.created_at DESC',
      next: `(CASE WHEN ${OPEN_SQL} THEN 0 ELSE 1 END), l.next_at ASC NULLS LAST, l.created_at DESC`,
      action: 'l.last_action_at DESC NULLS LAST',
      name: 'l.full_name',
    };
    // R6: l.id breaks ties so OFFSET paging (and the Excel export that pages through it) never repeats or skips a lead
    const order = `${ORDER[sortKey] ?? ORDER.created}, l.id`;
    const W = where.join(' AND ');
    const [rows, total, tabs, stages] = await Promise.all([
      db.query(`${LIST_SELECT} WHERE ${W} ORDER BY ${order} LIMIT ${size} OFFSET ${(page - 1) * size}`, params),
      one(db, `SELECT count(*)::int AS n FROM leads l WHERE ${W}`, params),
      one(db, `SELECT ${Object.entries(TABS).map(([k, v]) => `count(*) FILTER (WHERE ${v})::int AS "${k}"`).join(', ')} FROM leads l WHERE ${base.join(' AND ')}`, params.slice(0, baseLen)),
      db.query(`SELECT l.stage, count(*)::int AS n FROM leads l WHERE ${base.join(' AND ')} AND ${TABS[tab]} GROUP BY 1`, params.slice(0, baseLen)),
    ]);
    // the last WhatsApp message of each lead of this page (132)
    const ids = rows.rows.map((l) => l.id as string);
    const wa = new Map<string, any>(ids.length && await hasTable(db, 'whatsapp_conversations')
      ? (await db.query(`SELECT DISTINCT ON (lead_id) lead_id, last_body, last_type, last_at FROM whatsapp_conversations WHERE lead_id = ANY($1::uuid[]) ORDER BY lead_id, last_at DESC`, [ids]))
        .rows.map((x) => [x.lead_id as string, { body: x.last_body, type: x.last_type, at: iso(x.last_at) }]) : []);
    return ok({
      leads: rows.rows.map((l) => ({ ...shape(l, now, pm, sd), lastMessage: wa.get(l.id) ?? null })), total: total.n, page, size, tab,
      tabs, stages: Object.fromEntries(stages.rows.map((x) => [x.stage, x.n])),
    });
  });

  // ------------------------------------------------------------------ add one lead
  r.post('/leads', async (req) => {
    const a = await auth(req);
    if (a.partner) {
      // a marketing company from the sales dashboard: added on one of its campaigns, the way its own page adds it
      const { partnerAddLead } = await import('./partners.ts');
      return partnerAddLead(db, { companyId: a.partner, name: a.fullName }, obj(req.body), clock());
    }
    if (!has(a, 'leads.create')) throw forbidden('مش مسموح لك تضيف ليدز');
    const b = obj(req.body);
    const x = readLead(b);
    const now = clock();
    const out = await db.tx(async (q) => {
      x.channelId = await ref(q, 'lead_channels', x.channelId, 'channelId', 'اختار القناة');
      x.campaignId = await ref(q, 'lead_campaigns', x.campaignId, 'campaignId', 'اختار الحملة');
      x.projectId = await ref(q, 'commission_projects', x.projectId, 'projectId', 'اختار المشروع');
      // 134: a listed property (إعادة بيع / إيجار) instead of a project
      const listing = await pickListing(q, b.listingId);
      if (listing) x.projectId = null;
      // «هيتحدد بعد المكالمة»: the project is set later, from the lead
      if (!x.projectId && !listing && b.projectLater !== true) throw invalid('اختار المشروع', { field: 'projectId' });
      x.projectPending = !x.projectId && !listing && b.projectLater === true;
      // a number already in the leads is never added again by hand: «الليد ده موجود» — and with whom only for
      // المالك / المدير العام / المسؤول الإداري (the salesmen and the rest are not told who has it)
      const dup = await refuseExisting(q, a.id, [x.phone, ...x.extraPhones], b.confirmDuplicate === true);
      // a salesman's own lead is his; the distributor / manager pick the salesmen (several → their turn)
      let to: string | null = null;
      let pool: string[] = [];
      if (canDistribute(a) || canTeam(a)) {
        pool = await pickAssignees(q, a, b);
        if (pool.length) to = (await rotation(q, pool))[0];
        else if (!canDistribute(a)) to = a.id;
      } else to = a.id;
      const res = await insertLead(q, a, x, to, now, 'create', pool, { confirmedRepeat: !!dup });
      if (listing) {
        await q.query(`UPDATE leads SET listing_id = $2, listing_kind = $3, listing_title = $4 WHERE id = $1`, [res.lead.id, listing.id, listing.kind, listing.title]);
      }
      if (dup) {
        // the watchers learn it is now with two salesmen; the adder is not told with whom
        const names = await q.query(`SELECT id, full_name FROM employees WHERE id = ANY($1::uuid[])`, [[dup.assigned_to, res.to].filter(Boolean)]);
        const nm = (id: string | null) => names.rows.find((e) => e.id === id)?.full_name ?? 'مش متوزع';
        for (const to of await duplicateWatchers(q)) {
          if (to === a.id) continue;
          await notify(q, { to, type: 'lead_duplicate_added', title: `ليد مكرر اتضاف: ${x.fullName}`,
            body: `ضافه ${a.fullName} وهو موجود قبل كده — الأصلي مع ${nm(dup.assigned_to)} والجديد مع ${nm(res.to)}`,
            entity: 'lead', entityId: res.lead.id, dedupeKey: `lead:${res.lead.id}:dup_added` });
        }
      }
      if (res.to && res.to !== a.id) {
        await notify(q, { to: res.to, type: 'lead_assigned', title: `ليد جديد: ${x.fullName}`, body: res.duplicate ? 'عميل قديم رجع تاني' : 'ابدأ كلّمه',
          entity: 'lead', entityId: res.lead.id, dedupeKey: `lead:${res.lead.id}:assign:${now.getTime()}` });
      }
      await audit(q, a.id, 'lead.create', 'lead', res.lead.id, undefined, { to: res.to, duplicate: res.duplicate });
      return res;
    });
    const [l] = (await db.query(`${LIST_SELECT} WHERE l.id = $1`, [out.lead.id])).rows;
    return ok({ lead: shape(l, now, await pendingMinutes(db)), duplicate: out.duplicate }, 201);
  });

  // ------------------------------------------------------------------ import (Excel rows, sent as JSON by the app)
  r.post('/leads/import', async (req) => {
    const a = await auth(req);
    const { importLeads } = await import('./leads-import.ts');
    const r = await importLeads(db, a, req.body, clock());
    return ok(r.body, r.status);
  });

  // ------------------------------------------------------------------ «إضافة أكشن»
  r.post('/leads/:id/actions', async (req) => {
    const a = await auth(req);
    if (!isUuid(req.params.id)) throw notFound();
    const b = obj(req.body);
    const st = await one(db, `SELECT * FROM lead_stages WHERE key = $1 AND active AND kind IN ('action','lost')`, [typeof b.stage === 'string' ? b.stage : '']);
    if (!st) throw invalid('اختار المرحلة', { field: 'stage' });
    const stage: string = st.key;
    const answered = bool(b, 'answered') ?? stage !== 'no_answer';
    // «مردّش» (owner 2026-12-15): the comment is optional — an empty one reads «مردّش»
    const comment = answered ? str(b, 'comment', { min: 1, max: 2000 })! : str(b, 'comment', { optional: true, max: 2000 })?.trim() || 'مردّش';
    const callSeconds = num(b, 'callSeconds', { optional: true, min: 0, max: 36000, int: true }) ?? null;
    const now = clock();
    let nextAt: Date | null = null;
    if (st.needs_date && st.kind === 'action') {
      const raw = str(b, 'nextAt', { optional: true, max: 40 });
      if (!raw) throw invalid('حدد معاد المتابعة الجاية', { field: 'nextAt' });
      nextAt = new Date(raw);
      if (Number.isNaN(nextAt.getTime())) throw invalid('معاد المتابعة مش صحيح', { field: 'nextAt' });
      if (nextAt.getTime() < now.getTime() - 5 * 60_000) throw invalid('معاد المتابعة لازم يكون بعد دلوقتي', { field: 'nextAt' });
    }
    const meetingKind = (str(b, 'meetingKind', { optional: true, max: 60 }) ?? '').trim();
    const meetingPlace = (str(b, 'meetingPlace', { optional: true, max: 120 }) ?? '').trim();
    const out = await db.tx(async (q) => {
      const l = await one(q, `SELECT * FROM leads WHERE id = $1 FOR UPDATE`, [req.params.id]);
      if (!l || !await canSee(q, a, l.id)) throw notFound();
      if (!await canWork(q, a, l)) throw forbidden('الأكشن لسيلز العميل أو مديره');
      if (l.stage === 'done_deal') throw conflict('العميل ده اتباعله خلاص');
      const reasonId = st.kind === 'lost' ? await ref(q, 'lead_cancel_reasons', b.cancelReasonId, 'cancelReasonId', 'اختار سبب الإلغاء') : null;
      if (st.kind === 'lost' && !reasonId) throw invalid('اختار سبب الإلغاء', { field: 'cancelReasonId' });
      const x = await one(q, `INSERT INTO lead_actions (lead_id, stage, answered, call_seconds, comment, next_at, meeting_kind, meeting_place, cancel_reason_id, by_id, created_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
        [l.id, stage, answered, callSeconds, comment, nextAt, meetingKind, meetingPlace, reasonId, a.id, now]);
      await q.query(`UPDATE leads SET stage = $2, stage_changed_at = CASE WHEN stage = $2 THEN stage_changed_at ELSE $3 END, next_at = $4, reminded_at = NULL,
          last_action_at = $3, last_action_by = $5, last_comment = $6, no_answer_count = no_answer_count + CASE WHEN $7 THEN 0 ELSE 1 END,
          cancel_reason_id = $8, updated_at = $3 WHERE id = $1`,
        [l.id, stage, now, nextAt, a.id, comment.slice(0, 300), answered, reasonId]);
      if (l.assigned_to && l.assigned_to !== a.id) {
        await notify(q, { to: l.assigned_to, type: 'lead_comment', title: `${a.fullName} علّق على عميلك ${l.full_name}`, body: comment.slice(0, 120),
          entity: 'lead', entityId: l.id, dedupeKey: `lead:action:${x.id}` });
      }
      return x;
    });
    return ok({ action: { id: out.id } }, 201);
  });

  /** a reply on a comment (the manager's note to the salesman, or his answer) */
  r.post('/leads/actions/:id/reply', async (req) => {
    const a = await auth(req);
    if (!isUuid(req.params.id)) throw notFound();
    const comment = str(obj(req.body), 'comment', { min: 1, max: 2000 })!;
    const now = clock();
    await db.tx(async (q) => {
      const p = await one(q, `SELECT x.*, l.assigned_to, l.full_name FROM lead_actions x JOIN leads l ON l.id = x.lead_id WHERE x.id = $1`, [req.params.id]);
      if (!p || p.parent_id || !await canSee(q, a, p.lead_id)) throw notFound();
      const x = await one(q, `INSERT INTO lead_actions (lead_id, parent_id, comment, by_id, created_at) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
        [p.lead_id, p.id, comment, a.id, now]);
      for (const to of new Set([p.by_id, p.assigned_to].filter((v) => v && v !== a.id))) {
        await notify(q, { to, type: 'lead_reply', title: `${a.fullName} ردّ على تعليق — ${p.full_name}`, body: comment.slice(0, 120),
          entity: 'lead', entityId: p.lead_id, dedupeKey: `lead:reply:${x.id}:${to}` });
      }
    });
    return ok({ ok: true }, 201);
  });

  // ------------------------------------------------------------------ التوزيع / إعادة التوزيع
  r.post('/leads/assign', async (req) => {
    const a = await auth(req);
    if (!canDistribute(a) && !canTeam(a)) throw forbidden();
    const b = obj(req.body);
    const ids = Array.isArray(b.ids) ? [...new Set(b.ids.filter((x): x is string => typeof x === 'string' && isUuid(x)))] : [];
    if (!ids.length) throw invalid('اختار الليدز', { field: 'ids' });
    if (ids.length > 1000) throw invalid('أقصى 1000 ليد في المرة', { field: 'ids' });
    const mode = oneOf(b, 'mode', ['fresh', 'cold', 'same'] as const, true) ?? 'same';
    const keepStage = bool(b, 'keepStage') ?? mode === 'same';
    const now = clock();
    const done = await db.tx(async (q) => {
      const to = await pickAssignees(q, a, b, 'to');
      if (!to.length) throw invalid('اختار السيلز', { field: 'to' });
      const order = await rotation(q, to);
      const params: unknown[] = [ids];
      const s = await scopeSql(q, a, params);
      const leads = (await q.query(`SELECT l.* FROM leads l WHERE l.id = ANY($1::uuid[]) AND ${s} ORDER BY l.created_at FOR UPDATE OF l`, params)).rows;
      if (leads.length !== ids.length) throw notFound('في ليدز مش عندك');
      const per = new Map<string, number>();
      const lastOf = new Map<string, any>();
      let k = 0;
      for (const l of leads) {
        const who = order[k++ % order.length];
        await q.query(`UPDATE leads SET assigned_to = $2, assigned_at = $3, assigned_by = $4, pending_alerted_at = NULL, reminded_at = NULL,
            assign_pool = $7::uuid[], wait_pool = '{}', wait_since = NULL,
            kind = CASE WHEN $5 = 'same' THEN kind ELSE $5 END,
            stage = CASE WHEN $6 OR stage IN ('reservation','done_deal') THEN stage ELSE 'new' END,
            next_at = CASE WHEN $6 OR stage IN ('reservation','done_deal') THEN next_at ELSE NULL END,
            stage_changed_at = CASE WHEN $6 OR stage IN ('reservation','done_deal') THEN stage_changed_at ELSE $3 END,
            cancel_reason_id = CASE WHEN $6 THEN cancel_reason_id ELSE NULL END, updated_at = $3 WHERE id = $1`,
          [l.id, who, now, a.id, mode, keepStage, to.length > 1 ? to : []]);
        await log(q, l.id, 'assign', a.id, { from: l.assigned_to, to: who, mode, keepStage, turn: order.length > 1 });
        if (who !== a.id) { per.set(who, (per.get(who) ?? 0) + 1); lastOf.set(who, l); }
      }
      for (const [who, count] of per) {
        await notify(q, { to: who, type: 'lead_assigned', title: count === 1 ? `اتوزع عليك ليد: ${lastOf.get(who).full_name}` : `اتوزع عليك ${count} ليد`,
          body: mode === 'cold' ? 'كولد كول' : 'ابدأ كلّمهم', entity: 'lead', entityId: count === 1 ? lastOf.get(who).id : undefined,
          dedupeKey: `lead:assign:${who}:${now.getTime()}` });
      }
      await audit(q, a.id, 'lead.assign', 'lead', null, undefined, { count: leads.length, to, mode });
      return leads.length;
    });
    return ok({ assigned: done });
  });

  /** مشاركة الليد مع سيلز تاني (it stays its salesman's) */
  r.post('/leads/:id/referral', async (req) => {
    const a = await auth(req);
    if (!isUuid(req.params.id)) throw notFound();
    const b = obj(req.body);
    const now = clock();
    await db.tx(async (q) => {
      const l = await one(q, `SELECT * FROM leads WHERE id = $1 FOR UPDATE`, [req.params.id]);
      if (!l || !await canSee(q, a, l.id)) throw notFound();
      if (!await canWork(q, a, l)) throw forbidden();
      const raw = Array.isArray(b.to) ? b.to.filter((x): x is string => typeof x === 'string' && isUuid(x)) : [];
      if (!raw.length) throw invalid('اختار السيلز', { field: 'to' });
      const people = new Set((await q.query(`SELECT DISTINCT e.id FROM employees e
                                               WHERE ${empHas('e', 'leads.own')} AND e.status = 'active' AND COALESCE(e.legacy_fields->>'status', '') <> 'تم التصفيه'`)).rows.map((e) => e.id));
      for (const id of raw) {
        if (!people.has(id) || id === l.assigned_to) continue;
        const ins = await q.query(`INSERT INTO lead_referrals (lead_id, employee_id, by_id, created_at) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [l.id, id, a.id, now]);
        if (!ins.rowCount) continue;
        await log(q, l.id, 'referral', a.id, { to: id });
        await notify(q, { to: id, type: 'lead_referral', title: `${a.fullName} شاركك في عميل: ${l.full_name}`, entity: 'lead', entityId: l.id,
          dedupeKey: `lead:${l.id}:ref:${id}` });
      }
    });
    return ok({ ok: true });
  });

  // ------------------------------------------------------------------ «إنجاز» a repeated lead (مكرر)
  // The management decides where a repeated lead (the same customer added again by another salesman) lives:
  //   keep_old           — it stays with the original's salesman: the repeat (and its comments) joins the original
  //   move_with_history  — it moves to the salesman who added it again, with the original's whole history
  //   move_fresh         — it disappears from the original's salesman and stays with the new one as a fresh lead
  //                        (the original's history is kept in the audit log only)
  // Who: whoever may know who has the original (المالك / المدير العام / مدير المبيعات / المسؤول الإداري).
  r.post('/leads/:id/duplicate-resolve', async (req) => {
    const a = await auth(req);
    if (!isUuid(req.params.id)) throw notFound();
    if (!await seesDuplicates(db, a.id)) throw forbidden();
    const b = obj(req.body);
    const decision = oneOf(b, 'decision', ['keep_old', 'move_with_history', 'move_fresh'] as const);
    const now = clock();
    const res = await db.tx(async (q) => {
      const rep = await one(q, `SELECT * FROM leads WHERE id = $1 FOR UPDATE`, [req.params.id]);
      if (!rep) throw notFound();
      if (!rep.duplicate_of) throw invalid('الليد ده مش مكرر (أو اتقرر خلاص)', { reason: 'not_duplicate' });
      const orig = await one(q, `SELECT * FROM leads WHERE id = $1 FOR UPDATE`, [rep.duplicate_of]);
      if (!orig) throw notFound();
      const oldOwner = orig.assigned_to as string | null, newOwner = rep.assigned_to as string | null;
      if (decision === 'keep_old') {
        await mergeLead(q, rep.id, orig.id);
        await log(q, orig.id, 'duplicate', a.id, { resolved: decision, repeatRef: Number(rep.ref_no), from: newOwner, to: oldOwner });
        return { decision, leadId: orig.id as string, notify: newOwner, other: oldOwner, owner: oldOwner, name: orig.full_name as string };
      }
      if (decision === 'move_with_history') {
        await mergeLead(q, rep.id, orig.id);
        await q.query(`UPDATE leads SET assigned_to = $2, assigned_at = $3, assigned_by = $4, updated_at = $3 WHERE id = $1`, [orig.id, newOwner, now, a.id]);
        await log(q, orig.id, 'duplicate', a.id, { resolved: decision, repeatRef: Number(rep.ref_no), from: oldOwner, to: newOwner });
        if (newOwner) await log(q, orig.id, 'assign', a.id, { from: oldOwner, to: newOwner, mode: 'duplicate' });
        return { decision, leadId: orig.id as string, notify: oldOwner, other: newOwner, owner: newOwner, name: orig.full_name as string };
      }
      // move_fresh: the repeat stands alone with its salesman; the original (and its history) goes, kept in the audit log
      const snap = {
        lead: orig,
        actions: (await q.query(`SELECT * FROM lead_actions WHERE lead_id = $1 ORDER BY created_at`, [orig.id])).rows,
        logs: (await q.query(`SELECT * FROM lead_logs WHERE lead_id = $1 ORDER BY created_at`, [orig.id])).rows,
      };
      await audit(q, a.id, 'lead.duplicate_original_removed', 'lead', orig.id, snap as any, { keptLead: rep.id, keptRef: Number(rep.ref_no) } as any);
      await q.query(`UPDATE leads SET duplicate_of = NULL, updated_at = $2 WHERE id = $1`, [rep.id, now]);
      // the same customer's other records follow the lead that stays: other repeats, reservations, deals
      await q.query(`UPDATE leads SET duplicate_of = $2 WHERE duplicate_of = $1`, [orig.id, rep.id]);
      await moveUnitsLead(q, { fromId: orig.id, intoId: rep.id });   // the unit sales are finance (a command)
      await q.query(`UPDATE deals SET lead_id = $2 WHERE lead_id = $1`, [orig.id, rep.id]);
      await q.query(`UPDATE tasks SET lead_id = NULL WHERE lead_id = $1`, [orig.id]);
      // (each written out: the least-privilege role's DELETE grants are checked against these statements)
      await q.query(`DELETE FROM lead_actions WHERE lead_id = $1`, [orig.id]);
      // D4 (owner, 2026-11-25): the duplicate's attachments move to the lead that stays — never deleted
      await q.query(`UPDATE lead_attachments SET lead_id = $2 WHERE lead_id = $1`, [orig.id, rep.id]);
      await q.query(`DELETE FROM lead_checkins WHERE lead_id = $1`, [orig.id]);
      await q.query(`DELETE FROM lead_logs WHERE lead_id = $1`, [orig.id]);
      await q.query(`DELETE FROM lead_referrals WHERE lead_id = $1`, [orig.id]);
      await q.query(`DELETE FROM lead_requests WHERE lead_id = $1`, [orig.id]);
      await moveWhatsApp(q, orig.id, rep.id);
      await q.query(`DELETE FROM lead_whatsapp WHERE lead_id = $1`, [orig.id]);
      await q.query(`DELETE FROM leads WHERE id = $1`, [orig.id]);
      await log(q, rep.id, 'duplicate', a.id, { resolved: decision, originalRef: Number(orig.ref_no), from: oldOwner, to: newOwner });
      return { decision, leadId: rep.id as string, notify: oldOwner, other: newOwner, owner: newOwner, name: rep.full_name as string };
    });
    await audit(db, a.id, 'lead.duplicate_resolved', 'lead', res.leadId, undefined, { decision: res.decision } as any);
    const titles: Record<'keep_old' | 'move_with_history' | 'move_fresh', string> = {
      keep_old: `العميل ${res.name} فضل مع السيلز الأصلي`,
      move_with_history: `العميل ${res.name} اتنقل للسيلز اللي ضافه تاني (بالسجل بتاعه)`,
      move_fresh: `العميل ${res.name} اتنقل للسيلز اللي ضافه تاني`,
    };
    for (const to of new Set([res.notify, res.other].filter((x): x is string => !!x && x !== a.id))) {
      await notify(db, { to, type: 'lead_duplicate_resolved', title: titles[res.decision as keyof typeof titles], entity: 'lead', entityId: res.leadId,
        dedupeKey: `lead:${res.leadId}:dupres:${now.getTime()}:${to}` }).catch(() => undefined);
    }
    return ok({ ok: true, decision: res.decision, leadId: res.leadId });
  });

  // ------------------------------------------------------------------ the dashboard
  r.get('/leads/dashboard', async (req) => {
    const a = await auth(req);
    const now = clock();
    const pm = await pendingMinutes(db);
    const params: unknown[] = [];
    // the linked Meta campaigns' leads, pulled from Meta every 10 minutes at most (no cron: the first look after pays it)
    await (await import('./meta_sync.ts')).maybeSyncMeta(db, now).catch(() => undefined);
    let scope = await scopeSql(db, a, params);
    const view = a.partner ? 'all' : req.query.get('view') ?? (canAll(a) || canTeam(a) ? 'all' : 'me');
    const who = req.query.get('employeeId');
    if (view === 'me') { params.push(a.id); scope += ` AND l.assigned_to = $${params.length}`; }
    else if (who && isUuid(who)) { params.push(who); scope += ` AND l.assigned_to = $${params.length}`; }
    params.push(now); const t = params.length;
    params.push(pm); const p = params.length;
    scope += ` AND $${t}::timestamptz IS NOT NULL AND $${p}::int IS NOT NULL`;
    const c = await one(db, `
      SELECT count(*)::int AS total,
             count(*) FILTER (WHERE l.stage = 'new')::int AS fresh,
             count(*) FILTER (WHERE l.kind = 'cold' AND ${OPEN_SQL})::int AS cold,
             count(*) FILTER (WHERE l.duplicate_of IS NOT NULL)::int AS duplicated,
             count(*) FILTER (WHERE l.assigned_to IS NULL)::int AS unassigned,
             count(*) FILTER (WHERE l.rating = 'hot' AND ${OPEN_SQL})::int AS hot,
             count(*) FILTER (WHERE l.rating = 'warm' AND ${OPEN_SQL})::int AS warm,
             count(*) FILTER (WHERE ${OPEN_SQL} AND ${LATE(`$${t}`)})::int AS delay,
             count(*) FILTER (WHERE ${OPEN_SQL} AND (l.next_at AT TIME ZONE 'Africa/Cairo')::date = ($${t}::timestamptz AT TIME ZONE 'Africa/Cairo')::date)::int AS today,
             count(*) FILTER (WHERE ${OPEN_SQL} AND l.assigned_to IS NOT NULL AND (l.last_action_at IS NULL OR l.last_action_at < l.assigned_at)
                                AND l.assigned_at <= $${t}::timestamptz - make_interval(mins => $${p}))::int AS pending
        FROM leads l WHERE ${scope}`, params);
    const stages = await db.query(`SELECT l.stage, count(*)::int AS n FROM leads l WHERE ${scope} GROUP BY 1`, params);
    const delay = await db.query(`SELECT l.stage, count(*)::int AS n FROM leads l WHERE ${scope} AND ${OPEN_SQL} AND ${LATE(`$${t}`)} GROUP BY 1`, params);
    const due = await db.query(`${LIST_SELECT} WHERE ${scope} AND ${OPEN_SQL} AND l.next_at < $${t}::timestamptz + interval '1 day'
                                  ORDER BY l.next_at LIMIT 15`, params);
    // «الأحسن»: actions per salesman (all of them, like Engaz — everyone sees the ranking)
    const period = oneOf(Object.fromEntries(req.query), 'period', ['today', 'week', 'month', 'all'] as const, true) ?? 'month';
    const since = period === 'today' ? `date_trunc('day', $1::timestamptz AT TIME ZONE 'Africa/Cairo') AT TIME ZONE 'Africa/Cairo'`
      : period === 'week' ? `$1::timestamptz - interval '7 days'` : period === 'month' ? `date_trunc('month', $1::timestamptz AT TIME ZONE 'Africa/Cairo') AT TIME ZONE 'Africa/Cairo'` : `($1::timestamptz - interval '200 years')`;   // «الكل» (uses $1 too: an unused parameter is an error)
    // every salesman (the ones who hold leads) — not the general manager / owner / admin officer, and not «تم التصفيه» —
    // the best first: the done deals (his leads closed «صفقة مكتملة» in the period), then the actions
    // «الأفضل» and «المهام اليومية» are the managers': a salesman sees neither; a sales manager sees his team only
    const manager = canAll(a) || canTeam(a) || !!a.partner;
    // «الأفضل»: everyone sees the ranking; its numbers (actions / meetings / deals) are for the managers — all of them for
    // the owner / GM, his team's for a sales manager, none for a salesman
    const numbersOf: Set<string> | null = canAll(a) || a.partner ? null : new Set(canTeam(a) ? await teamMemberIds(db, a.id) : []);
    const best = await db.query(`
      SELECT e.id, e.full_name,
             (SELECT count(*) FROM lead_actions x WHERE x.by_id = e.id AND x.parent_id IS NULL AND NOT x.auto AND x.created_at >= ${since})::int AS actions,
             (SELECT count(*) FROM lead_actions x WHERE x.by_id = e.id AND x.parent_id IS NULL AND NOT x.auto AND x.created_at >= ${since}
                 AND x.stage IN ('meeting','after_meeting'))::int AS meetings,
             (SELECT count(*) FROM leads l WHERE l.assigned_to = e.id AND l.stage = 'done_deal' AND l.stage_changed_at >= ${since})::int AS deals
        FROM employees e
       WHERE ${empHas('e', 'leads.own')} AND e.status = 'active' AND COALESCE(e.legacy_fields->>'status', '') <> 'تم التصفيه'
         AND e.role_key NOT IN ('owner', 'manager') AND NOT ${adminOfficerSql('e')}
       ORDER BY deals DESC, actions DESC, e.full_name`, [now]);
    const tasks = await one(db, `SELECT count(*) FILTER (WHERE status IN ('open','doing'))::int AS open,
                                        count(*) FILTER (WHERE status IN ('open','doing') AND due_at < $2)::int AS late FROM tasks WHERE assigned_to = $1`, [a.id, now]);
    // ---------------------------------------------------------------- the extra cards (like the Elite / Engaz boards)
    const dayCairo = (x: string) => `(${x} AT TIME ZONE 'Africa/Cairo')::date`;
    const today = `${dayCairo(`$${t}::timestamptz`)}`;
    // Delay List: the overdue leads, oldest follow-up first
    const delayList = await db.query(`${LIST_SELECT} WHERE ${scope} AND ${OPEN_SQL} AND ${LATE(`$${t}`)} ORDER BY l.next_at LIMIT 20`, params);
    // أحدث العملاء المحتملين
    const latest = await db.query(`${LIST_SELECT} WHERE ${scope} ORDER BY l.created_at DESC LIMIT 10`, params);
    // Last Comments: the latest comments written on the leads in view
    const comments = await db.query(`
      SELECT x.id, x.comment, x.stage, x.created_at, x.answered, l.id AS lead_id, l.full_name AS lead_name, e.full_name AS by_name
        FROM lead_actions x JOIN leads l ON l.id = x.lead_id LEFT JOIN employees e ON e.id = x.by_id
       WHERE ${scope} AND NOT x.auto ORDER BY x.created_at DESC LIMIT 10`, params);
    // النشاط: actions + assignments + new leads, newest first
    const activity = !manager ? { rows: [] as any[] } : await db.query(`
      SELECT * FROM (
        SELECT 'action' AS kind, x.created_at AS at, x.stage AS what, l.id AS lead_id, l.full_name AS lead_name, e.full_name AS by_name
          FROM lead_actions x JOIN leads l ON l.id = x.lead_id LEFT JOIN employees e ON e.id = x.by_id
         WHERE ${scope} AND x.parent_id IS NULL
        UNION ALL
        SELECT g.kind, g.created_at, COALESCE(te.full_name, ''), l.id, l.full_name, e.full_name
          FROM lead_logs g JOIN leads l ON l.id = g.lead_id LEFT JOIN employees e ON e.id = g.by_id
          LEFT JOIN employees te ON g.kind = 'assign' AND te.id::text = g.data->>'to'
         WHERE ${scope} AND g.kind IN ('create','assign','import','form','call','whatsapp','checkin')
      ) z ORDER BY at DESC LIMIT 50`, params);   // the card shows 10, the rest under «المزيد»
    // Phone Call / WhatsApp Contacts / Created today / Avg Response Time (this week) / Lead creation · last 7 days
    const k = await one(db, `
      SELECT
        (SELECT count(*) FROM lead_logs g JOIN leads l ON l.id = g.lead_id WHERE ${scope} AND g.kind = 'call' AND ${dayCairo('g.created_at')} = ${today})::int AS calls_today,
        (SELECT count(*) FROM lead_logs g JOIN leads l ON l.id = g.lead_id WHERE ${scope} AND g.kind = 'call' AND g.created_at >= $${t}::timestamptz - interval '7 days')::int AS calls_week,
        (SELECT count(*) FROM lead_logs g JOIN leads l ON l.id = g.lead_id WHERE ${scope} AND g.kind = 'whatsapp' AND ${dayCairo('g.created_at')} = ${today})::int AS wa_today,
        (SELECT count(*) FROM lead_logs g JOIN leads l ON l.id = g.lead_id WHERE ${scope} AND g.kind = 'whatsapp' AND g.created_at >= $${t}::timestamptz - interval '7 days')::int AS wa_week,
        (SELECT count(*) FROM lead_actions x JOIN leads l ON l.id = x.lead_id WHERE ${scope} AND x.answered AND NOT x.auto AND ${dayCairo('x.created_at')} = ${today})::int AS answered_today,
        (SELECT count(*) FROM lead_actions x JOIN leads l ON l.id = x.lead_id WHERE ${scope} AND x.answered = false AND NOT x.auto AND ${dayCairo('x.created_at')} = ${today})::int AS no_answer_today,
        (SELECT count(*) FROM leads l WHERE ${scope} AND ${dayCairo('l.created_at')} = ${today})::int AS created_today,
        (SELECT round(avg(extract(epoch FROM (fx.at - l.assigned_at)) / 60)) FROM leads l
           CROSS JOIN LATERAL (SELECT min(x.created_at) AS at FROM lead_actions x WHERE x.lead_id = l.id AND NOT x.auto AND x.created_at >= l.assigned_at) fx
          WHERE ${scope} AND l.assigned_at >= $${t}::timestamptz - interval '7 days' AND fx.at IS NOT NULL)::int AS avg_response_min`, params);
    const created7 = await db.query(`
      SELECT d::date AS day, (SELECT count(*) FROM leads l WHERE ${scope} AND ${dayCairo('l.created_at')} = d::date)::int AS n
        FROM generate_series(${today} - 6, ${today}, interval '1 day') d ORDER BY d`, params);
    const response7 = await db.query(`
      SELECT d::date AS day, (SELECT round(avg(extract(epoch FROM (fx.at - l.assigned_at)) / 60)) FROM leads l
           CROSS JOIN LATERAL (SELECT min(x.created_at) AS at FROM lead_actions x WHERE x.lead_id = l.id AND NOT x.auto AND x.created_at >= l.assigned_at) fx
          WHERE ${scope} AND ${dayCairo('l.assigned_at')} = d::date AND fx.at IS NOT NULL)::int AS min
        FROM generate_series(${today} - 6, ${today}, interval '1 day') d ORDER BY d`, params);
    // المستخدمون المتصلون: people who work leads, active in the last 10 minutes — the GM, the administrative officer and
    // the sales manager only (owner's decision 2026-11-23); a salesman (or a marketing partner) gets none of it
    const seesOnline = !a.partner && (canAll(a) || canTeam(a));
    // P-2 (owner decision 2026-11-26): a sales manager (team scope only) sees his own team's members — and himself —
    // never another team; the GM / administrative officer (company scope) as before. Decided here, from the server's
    // team records, whatever the request asks.
    const onlineScope: string[] | null = !seesOnline || canAll(a) ? null : [a.id, ...await teamMemberIds(db, a.id)];
    const online = !seesOnline ? { rows: [] as any[] } : await db.query(`
      SELECT e.id, e.full_name, max(s.last_seen_at) AS seen
        FROM sessions s JOIN employees e ON e.id = s.employee_id
        JOIN role_permissions rp ON rp.role_key = COALESCE(e.position_key, e.role_key) AND rp.perm_key IN ('leads.own','leads.distribute')
       WHERE s.revoked_at IS NULL AND s.last_seen_at > now() - interval '10 minutes' AND $1::timestamptz IS NOT NULL AND e.status = 'active'
         AND ($2::uuid[] IS NULL OR e.id = ANY($2::uuid[]))
       GROUP BY e.id ORDER BY e.full_name LIMIT 30`, [now, onlineScope]);
    // To Do List (like Elite): per stage, the follow-ups due today and how many of them got an action today
    const todoStages = await db.query(`
      SELECT l.stage, count(*)::int AS due,
             count(*) FILTER (WHERE EXISTS (SELECT 1 FROM lead_actions x WHERE x.lead_id = l.id AND NOT x.auto AND x.parent_id IS NULL
                                              AND ${dayCairo('x.created_at')} = ${today}))::int AS done
        FROM leads l
       WHERE ${scope} AND ${OPEN_SQL} AND l.next_at IS NOT NULL AND ${dayCairo('l.next_at')} <= ${today}
             AND (l.last_action_at IS NULL OR ${dayCairo('l.last_action_at')} >= ${today} - 30)
       GROUP BY l.stage`, params);
    const leadsPeople = await one(db, `SELECT count(DISTINCT e.id)::int AS n FROM employees e
        JOIN role_permissions rp ON rp.role_key = COALESCE(e.position_key, e.role_key) AND rp.perm_key IN ('leads.own','leads.distribute')
       WHERE e.status = 'active' AND COALESCE(e.legacy_fields->>'status', '') <> 'تم التصفيه'
         AND ($1::uuid[] IS NULL OR e.id = ANY($1::uuid[]))`, [onlineScope]);
    // To Do List: my open tasks, nearest first
    const todo = await db.query(`
      SELECT k.id, k.title, k.status, k.due_at, l.id AS lead_id, l.full_name AS lead_name FROM tasks k LEFT JOIN leads l ON l.id = k.lead_id
       WHERE k.assigned_to = $1 AND k.status IN ('open','doing') ORDER BY k.due_at NULLS LAST, k.created_at LIMIT 10`, [a.id]);
    const iso = (d: any) => (d ? new Date(d).toISOString() : null);
    const ymd = (d: any) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10));
    return ok({
      delayList: delayList.rows.map((l) => shape(l, now, pm)),
      latest: latest.rows.map((l) => shape(l, now, pm)),
      lastComments: comments.rows.map((x) => ({ id: x.id, comment: x.comment, stage: x.stage, answered: x.answered, at: iso(x.created_at),
        lead: { id: x.lead_id, name: x.lead_name }, by: x.by_name })),
      activity: activity.rows.map((x) => ({ kind: x.kind, what: x.what, at: iso(x.at), lead: { id: x.lead_id, name: x.lead_name }, by: x.by_name })),
      kpis: { callsToday: k.calls_today, callsWeek: k.calls_week, whatsappToday: k.wa_today, whatsappWeek: k.wa_week,
        answeredToday: k.answered_today, noAnswerToday: k.no_answer_today, createdToday: k.created_today, avgResponseMin: k.avg_response_min },
      created7: created7.rows.map((x) => ({ day: ymd(x.day), n: x.n })),
      response7: response7.rows.map((x) => ({ day: ymd(x.day), min: x.min })),
      online: online.rows.map((x) => ({ id: x.id, name: x.full_name, seen: iso(x.seen), me: x.id === a.id })),
      onlineOf: seesOnline ? leadsPeople.n : 0, seesOnline,
      todoStages: Object.fromEntries(todoStages.rows.map((x) => [x.stage, { due: x.due, done: x.done }])),
      todo: todo.rows.map((x) => ({ id: x.id, title: x.title, status: x.status, dueAt: iso(x.due_at), late: !!(x.due_at && new Date(x.due_at) < now),
        lead: x.lead_id ? { id: x.lead_id, name: x.lead_name } : null })),
      view, counts: c, stages: Object.fromEntries(stages.rows.map((x) => [x.stage, x.n])),
      delayByStage: Object.fromEntries(delay.rows.map((x) => [x.stage, x.n])),
      due: due.rows.map((l) => shape(l, now, pm)),
      best: best.rows.map((x, i) => {
        const shown = numbersOf === null || numbersOf.has(x.id);
        return { rank: i + 1, id: x.id, name: x.full_name, actions: shown ? x.actions : null, meetings: shown ? x.meetings : null,
          deals: shown ? x.deals : null, me: x.id === a.id };
      }),
      period, tasks,
    });
  });

  // ------------------------------------------------------------------ reports
  r.get('/leads/reports', async (req) => {
    const a = await auth(req);
    if (!has(a, 'leads.reports')) throw forbidden();
    const now = clock();
    const from = req.query.get('from') && /^\d{4}-\d{2}-\d{2}$/.test(req.query.get('from')!) ? req.query.get('from')! : `${now.toISOString().slice(0, 7)}-01`;
    const to = req.query.get('to') && /^\d{4}-\d{2}-\d{2}$/.test(req.query.get('to')!) ? req.query.get('to')! : now.toISOString().slice(0, 10);
    const people = await seenPeople(db, a);
    const F = `($1::date::timestamp AT TIME ZONE 'Africa/Cairo')`, T = `(($2::date + 1)::timestamp AT TIME ZONE 'Africa/Cairo')`;
    const P = [from, to, people, now];
    const K4 = `AND $4::timestamptz IS NOT NULL`;
    const inPeople = (col: string) => `($3::uuid[] IS NULL OR ${col} = ANY($3::uuid[]))`;
    const sales = await db.query(`
      SELECT e.id, e.full_name,
        (SELECT count(*) FROM lead_logs g WHERE g.kind = 'assign' AND (g.data->>'to')::uuid = e.id AND g.created_at >= ${F} AND g.created_at < ${T})::int AS assigned,
        (SELECT count(*) FROM lead_actions x WHERE x.by_id = e.id AND x.parent_id IS NULL AND NOT x.auto AND x.created_at >= ${F} AND x.created_at < ${T})::int AS actions,
        (SELECT count(*) FROM lead_actions x WHERE x.by_id = e.id AND x.answered AND NOT x.auto AND x.created_at >= ${F} AND x.created_at < ${T})::int AS answered,
        (SELECT count(*) FROM lead_actions x WHERE x.by_id = e.id AND x.stage = 'no_answer' AND x.created_at >= ${F} AND x.created_at < ${T})::int AS no_answer,
        (SELECT count(*) FROM lead_actions x WHERE x.by_id = e.id AND x.stage = 'meeting' AND x.created_at >= ${F} AND x.created_at < ${T})::int AS meetings,
        (SELECT count(*) FROM lead_actions x WHERE x.by_id = e.id AND x.stage = 'cancelled' AND x.created_at >= ${F} AND x.created_at < ${T})::int AS cancelled,
        (SELECT count(*) FROM ex_units u WHERE u.sales_id = e.id AND u.lead_id IS NOT NULL AND u.created_at >= ${F} AND u.created_at < ${T})::int AS reservations,
        (SELECT count(*) FROM ex_units u WHERE u.sales_id = e.id AND u.lead_id IS NOT NULL AND u.contracted_at >= ${F} AND u.contracted_at < ${T})::int AS deals,
        (SELECT COALESCE(sum(u.unit_price), 0) FROM ex_units u WHERE u.sales_id = e.id AND u.lead_id IS NOT NULL AND u.contracted_at >= ${F} AND u.contracted_at < ${T}) AS deals_value,
        (SELECT count(*) FROM leads l WHERE l.assigned_to = e.id AND ${OPEN_SQL} AND ${LATE('$4')})::int AS overdue,
        (SELECT count(*) FROM leads l WHERE l.assigned_to = e.id AND ${OPEN_SQL})::int AS open_leads,
        (SELECT round(avg(extract(epoch FROM (fx.at - l.assigned_at)) / 60)) FROM leads l
           CROSS JOIN LATERAL (SELECT min(x.created_at) AS at FROM lead_actions x WHERE x.lead_id = l.id AND x.by_id = e.id AND x.created_at >= l.assigned_at) fx
          WHERE l.assigned_to = e.id AND l.assigned_at >= ${F} AND l.assigned_at < ${T} AND fx.at IS NOT NULL) AS first_response_min
        FROM employees e JOIN role_permissions rp ON rp.role_key = COALESCE(e.position_key, e.role_key)
       WHERE rp.perm_key = 'leads.own' AND e.status = 'active' AND ${inPeople('e.id')}
       ORDER BY e.full_name`, P);
    const scope = `${inPeople('l.assigned_to')}`;
    const stageKeys = (await stagesOf(db)).map((x) => x.key as string);   // keys are [a-z0-9_] only (checked by the table)
    const channels = await db.query(`
      SELECT COALESCE(ch.name, 'بدون قناة') AS name, ch.id, count(*)::int AS leads,
             ${stageKeys.map((s) => `count(*) FILTER (WHERE l.stage = '${s}')::int AS "${s}"`).join(', ')},
             (SELECT count(*) FROM ex_units u JOIN leads l2 ON l2.id = u.lead_id WHERE l2.channel_id IS NOT DISTINCT FROM ch.id AND u.status NOT IN ('cancelled')
                AND l2.created_at >= ${F} AND l2.created_at < ${T})::int AS reservations
        FROM leads l LEFT JOIN lead_channels ch ON ch.id = l.channel_id
       WHERE l.created_at >= ${F} AND l.created_at < ${T} AND ${scope}
       ${K4} GROUP BY ch.id, ch.name ORDER BY leads DESC`, P);
    const campaigns = await db.query(`
      SELECT c.id, c.name, c.cost AS budget, c.starts_on, c.ends_on, ch.name AS channel_name, p.name AS project_name,
             c.cost AS typed_cost,
             (SELECT count(*) FROM leads l WHERE l.campaign_id = c.id AND ${scope})::int AS leads,
             (SELECT count(*) FROM ex_units u JOIN leads l ON l.id = u.lead_id WHERE l.campaign_id = c.id AND u.status <> 'cancelled')::int AS reservations,
             (SELECT count(*) FROM ex_units u JOIN leads l ON l.id = u.lead_id WHERE l.campaign_id = c.id AND u.status IN ('contracted','completed'))::int AS deals,
             (SELECT COALESCE(sum(u.unit_price), 0) FROM ex_units u JOIN leads l ON l.id = u.lead_id WHERE l.campaign_id = c.id AND u.status IN ('contracted','completed')) AS sales_value,
             (SELECT COALESCE(sum(u.unit_price * u.total_pct / 100), 0) FROM ex_units u JOIN leads l ON l.id = u.lead_id WHERE l.campaign_id = c.id AND u.status IN ('contracted','completed')) AS commission
        FROM lead_campaigns c LEFT JOIN lead_channels ch ON ch.id = c.channel_id LEFT JOIN commission_projects p ON p.id = c.project_id
       WHERE (c.starts_on IS NULL OR c.starts_on <= $2::date) AND (c.ends_on IS NULL OR c.ends_on >= $1::date) ${K4}
         AND ($3::uuid[] IS NULL OR TRUE)
       ORDER BY c.created_at DESC`, P);
    // 120: the real cost = its posted cashbox expenses; a campaign with none yet keeps the cost typed on it (from before).
    // The expenses are finance rows: read on their own (4-database split) and merged here.
    const spentBy = new Map<string, unknown>((await db.query(`SELECT x.campaign_id, sum(x.amount_egp) AS spent FROM cash_expenses x
        WHERE x.status = 'posted' AND x.campaign_id = ANY($1::uuid[]) GROUP BY x.campaign_id`, [campaigns.rows.map((c) => c.id)])).rows
      .map((r) => [String(r.campaign_id), r.spent]));
    for (const c of campaigns.rows) {
      c.cost_from_expenses = spentBy.has(String(c.id));
      c.cost = c.cost_from_expenses ? spentBy.get(String(c.id)) : c.typed_cost;
    }
    const reasons = await db.query(`
      SELECT rs.name, count(*)::int AS n FROM leads l JOIN lead_cancel_reasons rs ON rs.id = l.cancel_reason_id
       WHERE l.stage = 'cancelled' AND l.stage_changed_at >= ${F} AND l.stage_changed_at < ${T} AND ${scope} ${K4}
       GROUP BY rs.name ORDER BY n DESC`, P);
    const funnel = await db.query(`SELECT l.stage, count(*)::int AS n FROM leads l WHERE l.created_at >= ${F} AND l.created_at < ${T} AND ${scope} ${K4} GROUP BY 1`, P);
    const delays = await db.query(`
      SELECT e.full_name, l.id, l.full_name AS lead_name, l.stage, l.next_at,
             round(extract(epoch FROM ($4::timestamptz - l.next_at)) / 3600) AS hours
        FROM leads l JOIN employees e ON e.id = l.assigned_to
       WHERE ${OPEN_SQL} AND ${LATE('$4')} AND ${scope} AND $1::date IS NOT NULL AND $2::date IS NOT NULL
       ORDER BY l.next_at LIMIT 300`, P);
    const names = new Map((await stagesOf(db)).map((x) => [x.key as string, x.name_ar as string]));
    return ok({
      from, to,
      sales: sales.rows.map((x) => ({ id: x.id, name: x.full_name, assigned: x.assigned, actions: x.actions, answered: x.answered, noAnswer: x.no_answer,
        meetings: x.meetings, cancelled: x.cancelled, reservations: x.reservations, deals: x.deals, dealsValue: n(x.deals_value),
        overdue: x.overdue, openLeads: x.open_leads, firstResponseMin: x.first_response_min == null ? null : n(x.first_response_min) })),
      channels: channels.rows.map((x) => ({ id: x.id, name: x.name, leads: x.leads, reservations: x.reservations,
        stages: Object.fromEntries(stageKeys.map((s) => [s, x[s]])) })),
      campaigns: campaigns.rows.map((x) => {
        const cost = n(x.cost), leads = x.leads, deals = x.deals, commission = r2(n(x.commission));
        return { id: x.id, name: x.name, channelName: x.channel_name, projectName: x.project_name, startsOn: iso(x.starts_on)?.slice(0, 10) ?? null,
          endsOn: iso(x.ends_on)?.slice(0, 10) ?? null, cost, budget: n(x.budget), costFromExpenses: !!x.cost_from_expenses, leads, reservations: x.reservations, deals, salesValue: n(x.sales_value), commission,
          cpl: leads ? r2(cost / leads) : null, cpa: deals ? r2(cost / deals) : null, roi: cost ? r2((commission - cost) / cost * 100) : null };
      }),
      cancelReasons: reasons.rows, funnel: Object.fromEntries(funnel.rows.map((x) => [x.stage, x.n])),
      delays: delays.rows.map((x) => ({ salesName: x.full_name, leadId: x.id, leadName: x.lead_name, stage: x.stage, stageAr: names.get(x.stage) ?? STAGE_AR[x.stage as Stage] ?? x.stage,
        nextAt: iso(x.next_at), hours: n(x.hours) })),
    });
  });

  // ------------------------------------------------------------------ settings: channels / campaigns / cancel reasons
  r.get('/leads/config', async (req) => {
    const a = await auth(req);
    if (!canConfig(a) && !a.partner) throw forbidden();
    const pc = a.partner ?? null;   // a marketing company looks (read-only) at its own campaigns only
    const [channels, campaigns, reasons, templates, st] = await Promise.all([
      db.query(`SELECT id, name, sort, active, COALESCE((to_jsonb(c) ->> 'sales_adj')::numeric, 0) AS sales_adj,
                       COALESCE((to_jsonb(c) ->> 'manager_adj')::numeric, 0) AS manager_adj FROM lead_channels c ORDER BY sort, name`),
      db.query(`SELECT c.*, COALESCE((SELECT string_agg(x.name, '، ' ORDER BY j.n) FROM jsonb_array_elements_text(COALESCE(to_jsonb(c) -> 'channel_ids', '[]'))
                        WITH ORDINALITY j(id, n) JOIN lead_channels x ON x.id::text = j.id), ch.name) AS channel_name, p.name AS project_name, mk.name AS company_name,
                       (SELECT count(*) FROM leads l WHERE l.campaign_id = c.id)::int AS leads
                  FROM lead_campaigns c LEFT JOIN lead_channels ch ON ch.id = c.channel_id LEFT JOIN commission_projects p ON p.id = c.project_id
                  LEFT JOIN marketing_companies mk ON mk.id = c.marketing_company_id
                 WHERE $1::uuid IS NULL OR c.marketing_company_id = $1
                 ORDER BY c.active DESC, c.created_at DESC`, [pc]),
      db.query(`SELECT id, name, sort, active FROM lead_cancel_reasons ORDER BY sort, name`),
      db.query(`SELECT id, name, body, sort, active FROM lead_templates WHERE $1::uuid IS NULL ORDER BY sort, name`, [pc]),
      one(db, `SELECT lead_auto_reassign_minutes FROM company_settings LIMIT 1`),
    ]);
    return ok({
      // 115: each channel's points on the salesperson's / the sales manager's share of the commission (who manages commissions)
      channels: channels.rows.map((c) => ({ id: c.id, name: c.name, sort: c.sort, active: c.active,
        ...(has(a, 'commission.project_manage') ? { salesAdj: Number(c.sales_adj), managerAdj: Number(c.manager_adj) } : {}) })),
      canChannelCommission: has(a, 'commission.project_manage'),
      cancelReasons: reasons.rows, pendingMinutes: await pendingMinutes(db), templates: templates.rows,
      autoReassignMinutes: st?.lead_auto_reassign_minutes ?? null,
      campaigns: campaigns.rows.map((c) => ({ id: c.id, name: c.name, channelId: c.channel_id, channelIds: channelsOf(c), channelName: c.channel_name, projectId: c.project_id,
        projectName: c.project_name, startsOn: iso(c.starts_on)?.slice(0, 10) ?? null, endsOn: iso(c.ends_on)?.slice(0, 10) ?? null,
        cost: pc ? 0 : n(c.cost), active: c.active, leads: c.leads, formToken: pc ? null : c.form_token ?? null, formAssignees: pc ? [] : c.form_assignees ?? [],
        formTitle: c.form_title ?? '', companyId: c.marketing_company_id ?? null, companyName: c.company_name ?? null,
        metaCampaignIds: c.meta_campaign_ids ?? [], metaAdIds: pc ? [] : c.meta_ad_ids ?? [] })),
      readOnly: !!pc,
      companies: (await db.query(`SELECT id, name, status FROM marketing_companies WHERE $1::uuid IS NULL OR id = $1 ORDER BY status, name`, [pc])).rows
        .map((m) => ({ id: m.id, name: m.name, active: m.status === 'active' })),
    });
  });

  const simpleList = (path: string, table: string, label: string) => {
    r.post(path, async (req) => {
      const a = await auth(req);
      if (!canConfig(a)) throw forbidden();
      const b = obj(req.body);
      const name = str(b, 'name', { min: 2, max: 80 })!;
      const sort = num(b, 'sort', { optional: true, min: 0, max: 10000, int: true }) ?? 100;
      if (await one(db, `SELECT 1 FROM ${table} WHERE lower(trim(name)) = lower(trim($1))`, [name])) throw conflict(`${label} ده موجود قبل كده`);
      const x = await one(db, `INSERT INTO ${table} (name, sort) VALUES ($1,$2) RETURNING *`, [name, sort]);
      await audit(db, a.id, `lead.config.${table}.create`, table, x.id, undefined, x);
      return ok({ item: x }, 201);
    });
    r.patch(`${path}/:id`, async (req) => {
      const a = await auth(req);
      if (!canConfig(a)) throw forbidden();
      if (!isUuid(req.params.id)) throw notFound();
      const b = obj(req.body);
      const old = await one(db, `SELECT * FROM ${table} WHERE id = $1`, [req.params.id]);
      if (!old) throw notFound();
      const name = b.name !== undefined ? str(b, 'name', { min: 2, max: 80 })! : old.name;
      if (name.toLowerCase() !== String(old.name).toLowerCase() && await one(db, `SELECT 1 FROM ${table} WHERE lower(trim(name)) = lower(trim($1)) AND id <> $2`, [name, old.id])) {
        throw conflict(`${label} ده موجود قبل كده`);
      }
      const x = await one(db, `UPDATE ${table} SET name = $2, sort = $3, active = $4 WHERE id = $1 RETURNING *`,
        [old.id, name, num(b, 'sort', { optional: true, min: 0, max: 10000, int: true }) ?? old.sort, bool(b, 'active') ?? old.active]);
      await audit(db, a.id, `lead.config.${table}.update`, table, old.id, old, x);
      return ok({ item: x });
    });
  };
  simpleList('/leads/channels', 'lead_channels', 'القناة');

  /**
   * 115 (owner 2026-12-10): a channel's points on the shares of the commission — e.g. «بيانات الشركة»: السيلز −5 (15% instead of
   * 20%), the difference stays with the office. Who manages the projects' commissions sets it; it applies to new
   * reservations (a reserved unit keeps the split it was reserved with).
   */
  r.put('/leads/channels/:id/commission', async (req) => {
    const a = await auth(req);
    if (!has(a, 'commission.project_manage')) throw forbidden('تعديل عمولة القناة لمدير العمولات بس');
    if (!isUuid(req.params.id)) throw notFound();
    const b = obj(req.body);
    const salesAdj = num(b, 'salesAdj', { min: -100, max: 100 })!, managerAdj = num(b, 'managerAdj', { min: -100, max: 100 })!;
    const x = await db.tx(async (q) => {
      const old = await one(q, `SELECT * FROM lead_channels WHERE id = $1 FOR UPDATE`, [req.params.id]);
      if (!old) throw notFound();
      const row = await one(q, `UPDATE lead_channels SET sales_adj = $2, manager_adj = $3 WHERE id = $1 RETURNING *`, [old.id, salesAdj, managerAdj]);
      await audit(q, a.id, 'lead.channel.commission', 'lead_channels', old.id,
        { salesAdj: Number(old.sales_adj), managerAdj: Number(old.manager_adj) }, { salesAdj, managerAdj });
      return row;
    });
    return ok({ channel: { id: x.id, name: x.name, salesAdj: Number(x.sales_adj), managerAdj: Number(x.manager_adj) } });
  });
  simpleList('/leads/cancel-reasons', 'lead_cancel_reasons', 'السبب');

  const readCampaign = async (q: Q, b: Record<string, unknown>, old?: any) => {
    const name = b.name !== undefined || !old ? str(b, 'name', { min: 2, max: 120 })! : old.name;
    const day = (k: string) => {
      const v = b[k];
      if (v === undefined) return old ? (iso(old[k === 'startsOn' ? 'starts_on' : 'ends_on'])?.slice(0, 10) ?? null) : null;
      if (v === null || v === '') return null;
      if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw invalid('التاريخ مش صحيح', { field: k });
      return v;
    };
    const startsOn = day('startsOn'), endsOn = day('endsOn');
    if (startsOn && endsOn && endsOn < startsOn) throw invalid('تاريخ النهاية قبل البداية', { field: 'endsOn' });
    return {
      name, startsOn, endsOn,
      cost: b.cost !== undefined ? num(b, 'cost', { optional: true, min: 0, max: 1_000_000_000 }) ?? 0 : n(old?.cost),
      ...(await readChannels(q, b, old)),
      projectId: b.projectId !== undefined ? await ref(q, 'commission_projects', b.projectId, 'projectId', 'اختار المشروع') : old?.project_id ?? null,
      active: bool(b, 'active') ?? old?.active ?? true,
    };
  };
  /** a campaign's channels (130): channelIds (one or more) or the older channelId; the first is channel_id */
  const readChannels = async (q: Q, b: Record<string, unknown>, old?: any) => {
    if (b.channelIds === undefined) {
      if (b.channelId === undefined) return { channelId: old?.channel_id ?? null, channelIds: old ? channelsOf(old) : [] };
      const one_ = await ref(q, 'lead_channels', b.channelId, 'channelId', 'اختار القناة');
      return { channelId: one_, channelIds: one_ ? [one_] : [] };
    }
    if (!Array.isArray(b.channelIds) || b.channelIds.length > 20) throw invalid('اختار القنوات', { field: 'channelIds' });
    const ids: string[] = [];
    for (const v of b.channelIds) {
      const id = await ref(q, 'lead_channels', v, 'channelIds', 'اختار القنوات');
      if (id && !ids.includes(id)) ids.push(id);
    }
    return { channelId: ids[0] ?? null, channelIds: ids };
  };
  /** the campaign's channel list (written only where 130 is applied) */
  const saveChannels = async (q: Q, id: string, ids: string[]) => {
    if (await hasColumn(q, 'lead_campaigns', 'channel_ids')) await q.query(`UPDATE lead_campaigns SET channel_ids = $2 WHERE id = $1`, [id, ids]);
  };
  /** شركة التسويق that runs the campaign (075): companyId in the body; absent = unchanged */
  const campaignCompany = async (b: Record<string, unknown>, old: string | null) => {
    if (b.companyId === undefined) return old;
    if (b.companyId === null || b.companyId === '') return null;
    const id = String(b.companyId);
    if (!isUuid(id) || !(await one(db, `SELECT 1 FROM marketing_companies WHERE id = $1`, [id]))) throw invalid('شركة التسويق مش موجودة', { field: 'companyId' });
    return id;
  };
  /** the Meta campaigns whose leads come to it (075): metaCampaignIds in the body; absent = unchanged. One Meta campaign feeds
   *  one of our campaigns only — moved from another campaign of the SAME owner (the office, or the same company); one mapped
   *  by another owner, or held by a marketing company on its own ad account, is refused (124, review R2-2: guardMappingWrite) */
  const campaignMetaIds = (b: Record<string, unknown>) => {
    if (b.metaCampaignIds === undefined) return undefined;
    if (!Array.isArray(b.metaCampaignIds) || b.metaCampaignIds.length > 50) throw invalid('حملات Meta مش صحيحة', { field: 'metaCampaignIds' });
    const ids = [...new Set(b.metaCampaignIds.map((x) => String(x).trim()))];
    if (ids.some((x) => !/^[0-9]{3,30}$/.test(x))) throw invalid('رقم حملة Meta لازم يكون أرقام بس', { field: 'metaCampaignIds' });
    return ids;
  };
  const campaignMeta = async (q: Q, ids: string[] | undefined, id: string, owner: string | null, prev: string[]) => {
    if (ids === undefined) return;
    await guardMappingWrite(q, { id, company: owner, asPartner: false }, ids, prev);
    await q.query(`UPDATE lead_campaigns SET meta_campaign_ids = ARRAY(SELECT x FROM unnest(meta_campaign_ids) x WHERE NOT x = ANY($2::text[]))
                    WHERE id <> $1 AND meta_campaign_ids && $2::text[] AND marketing_company_id IS NOT DISTINCT FROM $3`, [id, ids, owner]);
    // a Meta campaign newly linked: what it already has is pulled from Meta (its last 90 days), then it follows by itself
    await q.query(`UPDATE lead_campaigns SET meta_campaign_ids = $2,
                     meta_synced_at = CASE WHEN $2::text[] <@ meta_campaign_ids THEN meta_synced_at END WHERE id = $1`, [id, ids]);
  };
  /** 133: the Meta ads whose Click-to-WhatsApp messages come to it (when Meta cannot be asked which campaign an ad belongs to).
   *  metaAdIds in the body; absent = unchanged. One ad feeds one campaign: an ad another campaign holds is refused, never moved. */
  const campaignAdIds = (b: Record<string, unknown>) => {
    if (b.metaAdIds === undefined) return undefined;
    if (!Array.isArray(b.metaAdIds) || b.metaAdIds.length > 200) throw invalid('أرقام الإعلانات مش صحيحة', { field: 'metaAdIds' });
    const ids = [...new Set(b.metaAdIds.map((x) => String(x).trim()).filter((x) => x))];
    if (ids.some((x) => !/^[0-9]{3,30}$/.test(x))) throw invalid('رقم الإعلان لازم يكون أرقام بس', { field: 'metaAdIds' });
    return ids;
  };
  const campaignAds = async (q: Q, ids: string[] | undefined, id: string, company: string | null, prev: readonly string[]) => {
    if (ids === undefined) return;
    if (!await hasColumn(q, 'lead_campaigns', 'meta_ad_ids')) {
      if (ids.length) throw new AppError('conflict', 'ربط الإعلانات محتاج تحديث قاعدة البيانات (133) الأول', { reason: 'migration_133_missing' });
      return;
    }
    const other = ids.length ? await one(q, `SELECT name, ARRAY(SELECT x FROM unnest(meta_ad_ids) x WHERE x = ANY($2::text[])) AS ads
        FROM lead_campaigns WHERE id <> $1 AND meta_ad_ids && $2::text[] LIMIT 1`, [id, ids]) : null;
    if (other) throw new AppError('conflict', `الإعلان ${other.ads[0]} مربوط بحملة «${other.name}»`, { field: 'metaAdIds', reason: 'ad_in_other_campaign' });
    await guardAdIdsWrite(q, { company, asPartner: false }, ids, prev);   // FZ-03: never an ad a company holds, for another owner
    await q.query(`UPDATE lead_campaigns SET meta_ad_ids = $2 WHERE id = $1`, [id, ids]);
  };
  const pullMeta = async (ids: string[] | undefined, id: string) => {
    if (!ids?.length) return;
    const { syncMeta } = await import('./meta_sync.ts');
    await syncMeta(db, clock(), { campaignId: id, deadlineMs: 8000 }).catch(() => undefined);
  };
  r.post('/leads/campaigns', async (req) => {
    const a = await auth(req);
    if (!canConfig(a)) throw forbidden();
    const c = await readCampaign(db, obj(req.body));
    const company = await campaignCompany(obj(req.body), null);
    const ids = campaignMetaIds(obj(req.body));
    const ads = campaignAdIds(obj(req.body));
    const x = await withMappingGuard(db, clock(), () => db.tx(async (q) => {
      await pinTo(q, 'crm');   // lead_campaigns is copied to every database: the lock is the owner's (crm) row
      const x = await one(q, `INSERT INTO lead_campaigns (name, channel_id, project_id, starts_on, ends_on, cost, active, created_by, marketing_company_id)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`, [c.name, c.channelId, c.projectId, c.startsOn, c.endsOn, c.cost, c.active, a.id, company]);
      await campaignMeta(q, ids, x.id, company, []);
      await campaignAds(q, ads, x.id, company, []);
      await saveChannels(q, x.id, c.channelIds);
      await audit(q, a.id, 'lead.campaign.create', 'lead_campaign', x.id, undefined, x);
      return x;
    }));
    await pullMeta(ids, x.id);
    return ok({ campaign: { id: x.id } }, 201);
  });
  r.patch('/leads/campaigns/:id', async (req) => {
    const a = await auth(req);
    if (!canConfig(a)) throw forbidden();
    if (!isUuid(req.params.id)) throw notFound();
    const pre = await one(db, `SELECT * FROM lead_campaigns WHERE id = $1`, [req.params.id]);
    if (!pre) throw notFound();
    const c = await readCampaign(db, obj(req.body), pre);
    const company = await campaignCompany(obj(req.body), pre.marketing_company_id);
    const ids = campaignMetaIds(obj(req.body));
    const ads = campaignAdIds(obj(req.body));
    const x = await withMappingGuard(db, clock(), () => db.tx(async (q) => {
      await pinTo(q, 'crm');   // lead_campaigns is copied to every database: the lock is the owner's (crm) row
      const old = await one(q, `SELECT * FROM lead_campaigns WHERE id = $1 FOR UPDATE`, [req.params.id]);
      if (!old) throw notFound();
      // a campaign that receives a Meta campaign a marketing company holds does not move to another owner here
      if (company !== old.marketing_company_id) await guardCompanyChange(q, old.id, ids ?? old.meta_campaign_ids ?? [], company);
      const x = await one(q, `UPDATE lead_campaigns SET name = $2, channel_id = $3, project_id = $4, starts_on = $5, ends_on = $6, cost = $7, active = $8,
          marketing_company_id = $9 WHERE id = $1 RETURNING *`, [old.id, c.name, c.channelId, c.projectId, c.startsOn, c.endsOn, c.cost, c.active, company]);
      await campaignMeta(q, ids, old.id, company, old.meta_campaign_ids ?? []);
      await campaignAds(q, ads, old.id, company, old.meta_ad_ids ?? []);
      await saveChannels(q, old.id, c.channelIds);
      await audit(q, a.id, 'lead.campaign.update', 'lead_campaign', old.id, old, x);
      return x;
    }));
    await pullMeta(ids, x.id);
    return ok({ campaign: { id: x.id } });
  });
  r.patch('/leads/settings', async (req) => {
    const a = await auth(req);
    if (!canConfig(a)) throw forbidden();
    const b = obj(req.body);
    const m = b.pendingMinutes === undefined ? await pendingMinutes(db) : num(b, 'pendingMinutes', { min: 5, max: 1440, int: true })!;
    const cur = await one(db, `SELECT lead_auto_reassign_minutes FROM company_settings LIMIT 1`);
    // السحب الأوتوماتيك: null = off
    const auto = b.autoReassignMinutes === undefined ? cur?.lead_auto_reassign_minutes ?? null
      : b.autoReassignMinutes === null || b.autoReassignMinutes === 0 ? null : num(b, 'autoReassignMinutes', { min: 10, max: 10080, int: true })!;
    if (auto != null && auto <= m) throw invalid('السحب لازم يكون بعد معاد التنبيه', { field: 'autoReassignMinutes' });
    await db.query(`UPDATE company_settings SET lead_pending_minutes = $1, lead_auto_reassign_minutes = $2`, [m, auto]);
    if (splitMark(db) && await jobsInstalled(db)) await markDue(db, 'crm');   // the leads' deadlines moved
    await audit(db, a.id, 'lead.settings', 'company', null, undefined, { pendingMinutes: m, autoReassignMinutes: auto });
    return ok({ pendingMinutes: m, autoReassignMinutes: auto });
  });

  // (after the fixed paths /leads/dashboard, /leads/reports, /leads/config, /leads/settings: the router takes the first match)
  // ------------------------------------------------------------------ one lead
  r.get('/leads/:id', async (req) => {
    const a = await auth(req);
    if (!isUuid(req.params.id)) throw notFound();
    if (!await canSee(db, a, req.params.id)) throw notFound();
    const now = clock();
    const [l] = (await db.query(`${LIST_SELECT} WHERE l.id = $1`, [req.params.id])).rows;
    if (!l) throw notFound();
    // «مين فتح الليد»: once per person every 30 minutes
    if (!a.partner && !await one(db, `SELECT 1 FROM lead_logs WHERE lead_id = $1 AND kind = 'view' AND by_id = $2 AND created_at > $3::timestamptz - interval '30 minutes'`, [l.id, a.id, now])) {
      await log(db, l.id, 'view', a.id);
    }
    const manager = canAll(a) || canTeam(a) || !!a.partner;   // the company sees every step of its leads
    const [actions, logs, refs, units] = await Promise.all([
      db.query(`SELECT x.*, e.full_name AS by_name, rs.name AS reason_name, u.unit_no, u.status AS unit_status
                  FROM lead_actions x LEFT JOIN employees e ON e.id = x.by_id LEFT JOIN lead_cancel_reasons rs ON rs.id = x.cancel_reason_id
                  LEFT JOIN ex_units u ON u.id = x.ex_unit_id
                 WHERE x.lead_id = $1 ORDER BY x.created_at DESC`, [l.id]),
      manager ? db.query(`SELECT g.*, e.full_name AS by_name FROM lead_logs g LEFT JOIN employees e ON e.id = g.by_id
                           WHERE g.lead_id = $1 ORDER BY g.created_at DESC LIMIT 200`, [l.id]) : Promise.resolve({ rows: [] as any[] }),
      db.query(`SELECT rf.employee_id, e.full_name, rf.created_at FROM lead_referrals rf JOIN employees e ON e.id = rf.employee_id WHERE rf.lead_id = $1`, [l.id]),
      db.query(`SELECT u.id, u.unit_no, u.status, u.unit_price, u.deposit_amount, u.created_at, p.name AS project_name
                  FROM ex_units u JOIN commission_projects p ON p.id = u.project_id WHERE u.lead_id = $1 ORDER BY u.created_at DESC`, [l.id]),
    ]);
    const stNames = new Map((await stagesOf(db)).map((x) => [x.key as string, x.name_ar as string]));
    const names = new Map<string, string>();
    // only employee ids: some logs keep other values in from/to (e.g. «stars» keeps numbers) — casting those to uuid failed the whole request («Invalid value»)
    const ids = [...new Set(logs.rows.flatMap((g) => [g.data?.to, g.data?.from]).filter((v): v is string => typeof v === 'string' && isUuid(v)))];
    if (ids.length) for (const e of (await db.query(`SELECT id, full_name FROM employees WHERE id = ANY($1::uuid[])`, [ids])).rows) names.set(e.id, e.full_name);
    const top = actions.rows.filter((x) => !x.parent_id);
    const replies = actions.rows.filter((x) => x.parent_id);
    const act = (x: any) => ({
      id: x.id, stage: x.stage, stageAr: x.stage ? (stNames.get(x.stage) ?? STAGE_AR[x.stage as Stage] ?? x.stage) : null, answered: x.answered, callSeconds: x.call_seconds,
      comment: x.comment, nextAt: iso(x.next_at), meetingKind: x.meeting_kind, meetingPlace: x.meeting_place,
      cancelReason: x.reason_name ?? null, unitNo: x.unit_no ?? null, auto: x.auto, byName: x.by_name ?? 'النظام', byId: x.by_id, at: iso(x.created_at),
    });
    const STATUS_AR: Record<string, string> = { reserving: 'مستني استلام العربون', reserved: 'محجوز', contract_pending: 'مستني موافقة التعاقد',
      contracted: 'متعاقد', completed: 'مكتمل', cancel_pending: 'مستني موافقة الإلغاء', cancelled: 'ملغي' };
    const work = await canWork(db, a, l);
    return ok({
      lead: shape(l, now, await pendingMinutes(db), await seesDuplicates(db, a.id)),
      whatsapp: await leadWhatsApp(db, l.id),
      actions: top.map((x) => ({ ...act(x), replies: replies.filter((y) => y.parent_id === x.id).reverse().map(act) })),
      logs: logs.rows.map((g) => ({ kind: g.kind, byName: g.by_name ?? 'النظام', at: iso(g.created_at),
        data: { ...g.data, toName: g.data?.to ? names.get(g.data.to) : undefined, fromName: g.data?.from ? names.get(g.data.from) : undefined } })),
      referrals: refs.rows.map((x) => ({ id: x.employee_id, name: x.full_name, at: iso(x.created_at) })),
      units: units.rows.map((u) => ({ id: u.id, unitNo: u.unit_no, projectName: u.project_name, status: u.status, statusAr: STATUS_AR[u.status] ?? u.status,
        price: n(u.unit_price), deposit: n(u.deposit_amount), at: iso(u.created_at) })),
      can: { act: work, reserve: work && l.assigned_to != null && !CLOSED.includes(l.stage), edit: (work || canDistribute(a)) && has(a, 'leads.edit'),
        editPhone: canDistribute(a), editSource: canDistribute(a), assign: canDistribute(a) || (canTeam(a) && work),
        refer: work, log: manager, reply: !a.partner, resolveDuplicate: !!l.duplicate_of && await seesDuplicates(db, a.id) },
    });
  });

  r.patch('/leads/:id', async (req) => {
    const a = await auth(req);
    if (!isUuid(req.params.id)) throw notFound();
    const b = obj(req.body);
    const now = clock();
    await db.tx(async (q) => {
      const l = await one(q, `SELECT * FROM leads WHERE id = $1 FOR UPDATE`, [req.params.id]);
      if (!l || !await canSee(q, a, l.id)) throw notFound();
      if (!await canWork(q, a, l) && !canDistribute(a)) throw forbidden();
      // the client's data needs «تعديل بيانات العميل»; the rating alone is part of working the lead
      if (Object.keys(b).some((k) => k !== 'rating') && !has(a, 'leads.edit')) throw forbidden('مش مسموح لك تعدّل بيانات العميل');
      const set: string[] = [], vals: unknown[] = [l.id], changed: string[] = [];
      const put = (col: string, v: unknown, key: string) => { vals.push(v); set.push(`${col} = $${vals.length}`); changed.push(key); };
      if (b.fullName !== undefined) put('full_name', str(b, 'fullName', { min: 2, max: 120 }), 'fullName');
      if (b.email !== undefined) put('email', (str(b, 'email', { optional: true, max: 160 }) ?? '').trim(), 'email');
      if (b.budget !== undefined) put('budget', num(b, 'budget', { optional: true, min: 0, max: 100_000_000_000 }) ?? null, 'budget');
      if (b.kind !== undefined) put('kind', oneOf(b, 'kind', ['fresh', 'cold'] as const), 'kind');
      if (b.rating !== undefined) put('rating', b.rating === null || b.rating === '' ? null : oneOf(b, 'rating', ['hot', 'warm', 'cold'] as const), 'rating');
      if (b.notes !== undefined) put('notes', (str(b, 'notes', { optional: true, max: 2000 }) ?? '').trim(), 'notes');
      // 134: a listed property (إعادة بيع / إيجار) takes the project's place; a project / «هيتحدد بعد المكالمة» drops it
      const listing = b.listingId ? await pickListing(q, b.listingId, l.listing_id ?? null) : null;
      const dropListing = () => {
        if (l.listing_id) { put('listing_id', null, 'listingId'); set.push('listing_kind = NULL', 'listing_title = NULL'); }
      };
      if (listing) {
        put('listing_id', listing.id, 'listingId');
        vals.push(listing.kind); set.push(`listing_kind = $${vals.length}`);
        vals.push(listing.title); set.push(`listing_title = $${vals.length}`);
        put('project_id', null, 'projectId'); set.push('project_pending = false');
      } else if (b.projectLater === true) {
        // «هيتحدد بعد المكالمة» (108): no project yet, on purpose
        put('project_id', null, 'projectId'); vals.push(true); set.push(`project_pending = $${vals.length}`);
        dropListing();
      } else if (b.projectId !== undefined) {
        const p = await ref(q, 'commission_projects', b.projectId, 'projectId', 'اختار المشروع');
        put('project_id', p, 'projectId');
        vals.push(false); set.push(`project_pending = $${vals.length}`);
        if (p) dropListing();
      }
      if (b.extraPhones !== undefined) {
        const extras = Array.isArray(b.extraPhones) ? b.extraPhones.filter((x): x is string => typeof x === 'string' && phoneNorm(x).length >= 7).slice(0, 5) : [];
        put('extra_phones', extras.map((x) => x.trim()), 'extraPhones');
      }
      if (b.phone !== undefined || b.channelId !== undefined || b.campaignId !== undefined) {
        if (!canDistribute(a)) throw forbidden('رقم العميل ومصدره بيعدّلهم موزّع الليدز بس');
        if (b.phone !== undefined) {
          const phone = str(b, 'phone', { min: 5, max: 30 })!;
          if (phoneNorm(phone).length < 7) throw invalid('رقم الموبايل مش صحيح', { field: 'phone' });
          put('phone', phone, 'phone'); vals.push(phoneNorm(phone)); set.push(`phone_norm = $${vals.length}`);
        }
        if (b.channelId !== undefined) put('channel_id', await ref(q, 'lead_channels', b.channelId, 'channelId', 'اختار القناة'), 'channelId');
        if (b.campaignId !== undefined) put('campaign_id', await ref(q, 'lead_campaigns', b.campaignId, 'campaignId', 'اختار الحملة'), 'campaignId');
      }
      if (!set.length) return;
      vals.push(now);
      await q.query(`UPDATE leads SET ${set.join(', ')}, updated_at = $${vals.length} WHERE id = $1`, vals);
      await log(q, l.id, 'edit', a.id, { fields: changed });
      // 2026-12-10 (owner): the lead's reservations follow its name / phone (a unit of a lead takes its client from the lead),
      // and so do their forms that are still drafts
      if (changed.includes('fullName') || changed.includes('phone')) {
        const nl = await one(q, `SELECT full_name, phone FROM leads WHERE id = $1`, [l.id]);
        // the units and their forms are finance rows: a command (4-database split: applied in finance right after this
        // commit, exactly once; one database: here, in this transaction, as before)
        await clientFromLead(q, { leadId: l.id, fullName: nl.full_name, phone: nl.phone, fields: changed, byId: a.id, at: now.toISOString() });
      }
    });
    const [l] = (await db.query(`${LIST_SELECT} WHERE l.id = $1`, [req.params.id])).rows;
    return ok({ lead: shape(l, now, await pendingMinutes(db)) });
  });

  // ------------------------------------------------------------------ المهام
  const TASK_SELECT = `SELECT k.*, e.full_name AS assigned_name, c.full_name AS created_name, l.full_name AS lead_name
                         FROM tasks k JOIN employees e ON e.id = k.assigned_to JOIN employees c ON c.id = k.created_by LEFT JOIN leads l ON l.id = k.lead_id`;
  const shapeTask = (k: any, a: Actor, now: Date) => ({
    id: k.id, refNo: Number(k.ref_no), title: k.title, description: k.description, status: k.status,
    assignedTo: { id: k.assigned_to, name: k.assigned_name }, createdBy: { id: k.created_by, name: k.created_name },
    lead: k.lead_id ? { id: k.lead_id, name: k.lead_name } : null, dueAt: iso(k.due_at), doneAt: iso(k.done_at), createdAt: iso(k.created_at),
    late: !!(k.due_at && ['open', 'doing'].includes(k.status) && new Date(k.due_at) < now),
    // start / done: the one it is for; edit / cancel / «تذكير»: whoever gave it (or the managers above)
    can: {
      edit: k.created_by === a.id || canAll(a),
      status: k.assigned_to === a.id,
      remind: k.assigned_to !== a.id && ['open', 'doing'].includes(k.status) && (k.created_by === a.id || canAll(a) || canGiveTasks(a)),
    },
  });
  const canGiveTasks = (a: Actor) => canAll(a) || canTeam(a) || has(a, 'employee.read_all') || has(a, 'leads.tasks');
  async function taskPeople(q: Q, a: Actor): Promise<any[]> {
    if (canAll(a) || has(a, 'employee.read_all')) return (await q.query(`SELECT id, full_name FROM employees WHERE status = 'active' AND COALESCE(legacy_fields->>'status', '') <> 'تم التصفيه' ORDER BY full_name`)).rows;
    const ids = [a.id, ...(canTeam(a) ? await teamMemberIds(q, a.id) : [])];
    return (await q.query(`SELECT id, full_name FROM employees WHERE status = 'active' AND COALESCE(legacy_fields->>'status', '') <> 'تم التصفيه' AND id = ANY($1::uuid[]) ORDER BY full_name`, [ids])).rows;
  }

  r.get('/tasks', async (req) => {
    const a = await authenticate(db, req);
    const now = clock();
    const view = req.query.get('view') ?? 'mine';
    const status = req.query.get('status') ?? 'open';
    const params: unknown[] = [a.id];
    const where: string[] = [];
    if (a.partner) where.push(`$1::uuid IS NOT NULL AND k.lead_id IS NOT NULL AND ${await scopeSql(db, a, params)}`);   // a marketing company: its leads' tasks
    else if (view === 'created') where.push(`k.created_by = $1`);
    else if (view === 'team' && canGiveTasks(a)) {
      // everyone's tasks: $1 is still sent, so it's used (an unused parameter fails in Postgres: «could not determine data type»)
      if (canAll(a) || has(a, 'employee.read_all')) where.push(`$1::uuid IS NOT NULL`);
      else { params.push([a.id, ...await teamMemberIds(db, a.id)]); where.push(`(k.assigned_to = ANY($${params.length}::uuid[]) OR k.created_by = $1)`); }
    } else where.push(`k.assigned_to = $1`);
    if (status === 'open') where.push(`k.status IN ('open','doing')`);
    else if (status === 'done') where.push(`k.status IN ('done','cancelled')`);
    const leadId = req.query.get('leadId');
    if (leadId && isUuid(leadId)) { params.push(leadId); where.push(`k.lead_id = $${params.length}`); }
    const rows = await db.query(`${TASK_SELECT} WHERE ${where.join(' AND ')}
                                  ORDER BY (k.status IN ('open','doing')) DESC, k.due_at ASC NULLS LAST, k.created_at DESC LIMIT 300`, params);
    return ok({
      tasks: rows.rows.map((k) => shapeTask(k, a, now)),
      people: a.partner ? [] : (await taskPeople(db, a)).map((e) => ({ id: e.id, name: e.full_name })),
      canAssignOthers: !a.partner && canGiveTasks(a),
    });
  });

  r.post('/tasks', async (req) => {
    const a = await authenticate(db, req);
    const b = obj(req.body);
    const now = clock();
    const title = str(b, 'title', { min: 2, max: 160 })!;
    const description = (str(b, 'description', { optional: true, max: 3000 }) ?? '').trim();
    const assignedTo = typeof b.assignedTo === 'string' && isUuid(b.assignedTo) ? b.assignedTo : a.id;
    const dueRaw = str(b, 'dueAt', { optional: true, max: 40 });
    const due = dueRaw ? new Date(dueRaw) : null;
    if (due && Number.isNaN(due.getTime())) throw invalid('المعاد مش صحيح', { field: 'dueAt' });
    const x = await db.tx(async (q) => {
      if (assignedTo !== a.id && !(await taskPeople(q, a)).some((e) => e.id === assignedTo)) throw invalid('مينفعش تدّي مهمة للموظف ده', { field: 'assignedTo' });
      const leadId = typeof b.leadId === 'string' && isUuid(b.leadId) ? b.leadId : null;
      if (leadId && !await canSee(q, a, leadId).catch(() => false)) throw invalid('الليد مش عندك', { field: 'leadId' });
      const k = await one(q, `INSERT INTO tasks (title, description, assigned_to, created_by, lead_id, due_at, created_at, updated_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$7) RETURNING *`, [title, description, assignedTo, a.id, leadId, due, now]);
      if (assignedTo !== a.id) {
        await notify(q, { to: assignedTo, type: 'task_assigned', title: `مهمة جديدة: ${title}`, body: `من ${a.fullName}`,
          entity: 'task', entityId: k.id, dedupeKey: `task:${k.id}:new` });
      }
      return k;
    });
    return ok({ task: { id: x.id } }, 201);
  });

  r.patch('/tasks/:id', async (req) => {
    const a = await authenticate(db, req);
    if (!isUuid(req.params.id)) throw notFound();
    const b = obj(req.body);
    const now = clock();
    await db.tx(async (q) => {
      const k = await one(q, `SELECT * FROM tasks WHERE id = $1 FOR UPDATE`, [req.params.id]);
      if (!k) throw notFound();
      const editor = k.created_by === a.id || canAll(a);
      const worker = k.assigned_to === a.id;
      if (!editor && !worker) throw notFound();
      const status = oneOf(b, 'status', ['open', 'doing', 'done', 'cancelled'] as const, true);
      if (status === 'cancelled' && !editor) throw forbidden('الإلغاء للي عمل المهمة');
      // «بدأت فيها» / «خلصت»: the one the task is for — the one who gave it reminds him instead
      if (status && status !== 'cancelled' && !worker) throw forbidden('المهمة بيعلّم عليها اللي متوجهة له');
      const set: string[] = [], vals: unknown[] = [k.id];
      const put = (col: string, v: unknown) => { vals.push(v); set.push(`${col} = $${vals.length}`); };
      if (status) { put('status', status); put('done_at', status === 'done' ? now : null); }
      if (editor) {
        if (b.title !== undefined) put('title', str(b, 'title', { min: 2, max: 160 }));
        if (b.description !== undefined) put('description', (str(b, 'description', { optional: true, max: 3000 }) ?? '').trim());
        if (b.dueAt !== undefined) {
          const d = b.dueAt ? new Date(String(b.dueAt)) : null;
          if (d && Number.isNaN(d.getTime())) throw invalid('المعاد مش صحيح', { field: 'dueAt' });
          put('due_at', d); put('reminded_at', null);
        }
        if (b.assignedTo !== undefined && b.assignedTo !== k.assigned_to) {
          const to = typeof b.assignedTo === 'string' && isUuid(b.assignedTo) ? b.assignedTo : '';
          if (!(await taskPeople(q, a)).some((e) => e.id === to)) throw invalid('مينفعش تدّي مهمة للموظف ده', { field: 'assignedTo' });
          put('assigned_to', to);
          await notify(q, { to, type: 'task_assigned', title: `مهمة جديدة: ${k.title}`, body: `من ${a.fullName}`, entity: 'task', entityId: k.id,
            dedupeKey: `task:${k.id}:to:${to}:${now.getTime()}` });
        }
      }
      if (!set.length) return;
      put('updated_at', now);
      await q.query(`UPDATE tasks SET ${set.join(', ')} WHERE id = $1`, vals);
      if (status === 'done' && k.created_by !== a.id) {
        await notify(q, { to: k.created_by, type: 'task_done', title: `خلصت المهمة: ${k.title}`, body: a.fullName, entity: 'task', entityId: k.id,
          dedupeKey: `task:${k.id}:done:${now.getTime()}` });
      }
    });
    const [k] = (await db.query(`${TASK_SELECT} WHERE k.id = $1`, [req.params.id])).rows;
    return ok({ task: shapeTask(k, a, now) });
  });

  /** «تذكير»: the one who gave the task (or a manager over it) reminds its employee — a notification, once per 10 minutes */
  r.post('/tasks/:id/remind', async (req) => {
    const a = await authenticate(db, req);
    if (!isUuid(req.params.id)) throw notFound();
    const now = clock();
    const k = await one(db, `SELECT * FROM tasks WHERE id = $1`, [req.params.id]);
    if (!k) throw notFound();
    const over = k.created_by === a.id || canAll(a) || has(a, 'employee.read_all')
      || (canGiveTasks(a) && (await teamMemberIds(db, a.id)).includes(k.assigned_to));
    if (!over || k.assigned_to === a.id) throw notFound();
    if (!['open', 'doing'].includes(k.status)) throw invalid('المهمة مش مفتوحة', { field: 'status' });
    const due = k.due_at ? ` — معادها ${new Date(k.due_at).toLocaleString('ar-EG', { timeZone: 'Africa/Cairo', dateStyle: 'short', timeStyle: 'short' })}` : '';
    const sent = await db.tx((q) => notify(q, { to: k.assigned_to, type: 'task_reminder', title: `تذكير بمهمة: ${k.title}`,
      body: `${a.fullName} بيفكّرك بالمهمة${due}`, entity: 'task', entityId: k.id,
      dedupeKey: `task:${k.id}:remind:${Math.floor(now.getTime() / 600_000)}` }));
    if (!sent) throw invalid('اتبعت تذكير من شوية — استنى ١٠ دقايق', { field: 'remind' });
    await audit(db, a.id, 'task.remind', 'task', k.id);
    return ok({ ok: true });
  });
};

/**
 * Every minute (with the attendance reminders):
 *  - a follow-up whose time came rings its salesman («عندك متابعة مع …»)
 *  - a lead nobody acted on within lead_pending_minutes rings the salesman's manager (and whoever gave it)
 *  - a task whose time came rings its person
 */
export async function leadsSweep(q: Q, now: Date) {
  const due = await q.query(`
    SELECT l.id, l.full_name, l.stage, l.assigned_to, l.next_at, st.name_ar AS stage_name, COALESCE(st.alert_minutes, 0) AS alert FROM leads l
      LEFT JOIN lead_stages st ON st.key = l.stage
     WHERE ${OPEN_SQL} AND l.assigned_to IS NOT NULL AND l.next_at IS NOT NULL
       AND l.next_at - make_interval(mins => COALESCE(st.alert_minutes, 0)) <= $1
       AND (l.reminded_at IS NULL OR l.reminded_at < l.next_at - make_interval(mins => COALESCE(st.alert_minutes, 0)))
     ORDER BY l.next_at LIMIT 300 FOR UPDATE OF l SKIP LOCKED`, [now]);
  for (const l of due.rows) {
    await q.query(`UPDATE leads SET reminded_at = $2 WHERE id = $1`, [l.id, now]);
    await notify(q, { to: l.assigned_to, type: 'lead_due', title: `عندك ${l.stage_name ?? STAGE_AR[l.stage as Stage] ?? 'متابعة'} مع ${l.full_name}${new Date(l.next_at) > now ? ` الساعة ${new Date(l.next_at).toLocaleTimeString('ar-EG', { hour: 'numeric', minute: '2-digit', timeZone: 'Africa/Cairo' })}` : ''} ⏰`,
      body: 'افتح العميل وسجّل الأكشن', entity: 'lead', entityId: l.id, dedupeKey: `lead:${l.id}:due:${new Date(l.next_at).getTime()}` });
  }
  const pending = await q.query(`
    SELECT l.id, l.full_name, l.assigned_to, l.assigned_by, e.full_name AS sales_name, ${SM_OF} AS manager_id
      FROM leads l JOIN employees e ON e.id = l.assigned_to LEFT JOIN teams t ON t.id = e.team_id
     WHERE ${OPEN_SQL} AND l.pending_alerted_at IS NULL AND (l.last_action_at IS NULL OR l.last_action_at < l.assigned_at)
       AND l.assigned_at <= $1::timestamptz - make_interval(mins => (SELECT lead_pending_minutes FROM company_settings LIMIT 1))
     LIMIT 300 FOR UPDATE OF l SKIP LOCKED`, [now]);
  for (const l of pending.rows) {
    await q.query(`UPDATE leads SET pending_alerted_at = $2 WHERE id = $1`, [l.id, now]);
    for (const to of new Set([l.manager_id, l.assigned_by].filter((v) => v && v !== l.assigned_to))) {
      await notify(q, { to, type: 'lead_pending', title: `${l.sales_name} لسه ماكلّمش ${l.full_name}`, body: 'الليد اتوزع ومحدش عمل عليه أكشن',
        entity: 'lead', entityId: l.id, dedupeKey: `lead:${l.id}:pending:${to}` });
    }
  }
  const tasks = await q.query(`SELECT id, title, assigned_to, due_at FROM tasks WHERE status IN ('open','doing') AND due_at IS NOT NULL AND due_at <= $1
                                  AND reminded_at IS NULL LIMIT 300 FOR UPDATE SKIP LOCKED`, [now]);
  for (const k of tasks.rows) {
    await q.query(`UPDATE tasks SET reminded_at = $2 WHERE id = $1`, [k.id, now]);
    await notify(q, { to: k.assigned_to, type: 'task_due', title: `معاد المهمة: ${k.title} ⏰`, entity: 'task', entityId: k.id, dedupeKey: `task:${k.id}:due` });
  }
}

/**
 * When leadsSweep / leadsAutoReassign next have something to do, from what is in crm now (null: nothing is waiting). A
 * change in crm marks the pass due again by itself; a lead waiting for a salesman, the salesman who opens the app does
 * (split/jobs.ts).
 */
export async function nextLeadsDue(q: Q): Promise<Date | null> {
  const r = await one(q, `
    SELECT LEAST(
      (SELECT min(l.next_at - make_interval(mins => COALESCE(st.alert_minutes, 0))) FROM leads l LEFT JOIN lead_stages st ON st.key = l.stage
        WHERE ${OPEN_SQL} AND l.assigned_to IS NOT NULL AND l.next_at IS NOT NULL
          AND (l.reminded_at IS NULL OR l.reminded_at < l.next_at - make_interval(mins => COALESCE(st.alert_minutes, 0)))),
      (SELECT min(l.assigned_at + make_interval(mins => cs.lead_pending_minutes)) FROM leads l CROSS JOIN company_settings cs
        WHERE ${OPEN_SQL} AND l.assigned_to IS NOT NULL AND l.pending_alerted_at IS NULL AND (l.last_action_at IS NULL OR l.last_action_at < l.assigned_at)),
      (SELECT min(l.assigned_at + make_interval(mins => cs.lead_auto_reassign_minutes)) FROM leads l CROSS JOIN company_settings cs
        WHERE ${OPEN_SQL} AND cs.lead_auto_reassign_minutes IS NOT NULL AND cardinality(l.assign_pool) > 1
          AND (l.last_action_at IS NULL OR l.last_action_at < l.assigned_at)),
      (SELECT min(due_at) FROM tasks WHERE status IN ('open','doing') AND due_at IS NOT NULL AND reminded_at IS NULL)
    ) AS at`);
  return r?.at ? new Date(r.at) : null;
}

/**
 * The reservation side tells the lead: «حجز» made from it (the deposit still to be received), the deposit received,
 * the contract approved (تم البيع), the reservation cancelled (back to متابعة).
 */
/**
 * The unit's sale moved (reserved / deposit / contract / cancel) → its lead shows it (crm). The sale is a finance record:
 * in the 4-database split this is a command applied in crm right after the finance commit (split/commands.ts); in one
 * database it runs inside the same transaction, as before.
 */
export async function leadFromUnit(q: Q, unitId: string, event: 'reserved' | 'deposit' | 'contract' | 'cancel', byId: string | null, now: Date) {
  await leadUnitEvent(q, { unitId, event, byId, at: now.toISOString() });
}
const leadUnitEvent = defineCommand<{ unitId: string; event: 'reserved' | 'deposit' | 'contract' | 'cancel'; byId: string | null; at: string }>(
  'leads.unit_event', 'crm', async (q, { unitId, event, byId, at }) => {
  const now = new Date(at);
  const u = await one(q, `SELECT u.*, p.name AS project_name FROM ex_units u JOIN commission_projects p ON p.id = u.project_id WHERE u.id = $1`, [unitId]);
  if (!u?.lead_id) return;
  const l = await one(q, `SELECT * FROM leads WHERE id = $1 FOR UPDATE`, [u.lead_id]);
  if (!l) return;
  const text = {
    reserved: `حجز وحدة ${u.unit_no} — ${u.project_name}${u.status === 'reserving' ? ' — مستني تأكيد استلام العربون' : ''}`,
    deposit: `اتأكد استلام عربون حجز وحدة ${u.unit_no} ✅`,
    contract: `تم التعاقد على وحدة ${u.unit_no} — ${u.project_name} 🎉`,
    cancel: `اتلغى حجز وحدة ${u.unit_no}`,
  }[event];
  let stage: Stage = event === 'contract' ? 'done_deal' : event === 'cancel' ? 'following' : 'reservation';
  let text2 = text;
  if (event === 'cancel') {
    // 2026-12-11 (owner): a client who still holds another unit stays «حجز» (or «تم البيع») — only the last cancelled unit sends him back to متابعة
    const rest = (await q.query(`SELECT unit_no, status FROM ex_units WHERE lead_id = $1 AND id <> $2 AND status <> 'cancelled' ORDER BY created_at`,
      [l.id, u.id])).rows;
    if (rest.length) {
      stage = rest.some((x) => x.status === 'contracted') ? 'done_deal' : 'reservation';
      text2 = `${text} — لسه حاجز ${rest.map((x) => `وحدة ${x.unit_no}`).join('، ')}`;
    }
  }
  const next = event === 'cancel' && stage === 'following' ? new Date(now.getTime() + 24 * 3600_000) : null;
  await q.query(`INSERT INTO lead_actions (lead_id, stage, answered, comment, next_at, ex_unit_id, auto, by_id, created_at) VALUES ($1,$2,true,$3,$4,$5,true,$6,$7)`,
    [l.id, stage, text2, next, u.id, byId, now]);
  await q.query(`UPDATE leads SET stage = $2, stage_changed_at = CASE WHEN stage = $2 THEN stage_changed_at ELSE $3 END, next_at = $4, reminded_at = NULL,
      last_action_at = $3, last_action_by = COALESCE($5, last_action_by), last_comment = $6, updated_at = $3 WHERE id = $1`,
    [l.id, stage, now, next, byId, text2]);
});

/** the reservation form asks for a lead: may this person reserve for it? (its salesman / his manager / the distributor) */
export async function leadForReservation(q0: Q, a: Actor, leadId: string) {
  // a check on the lead (crm) from inside a sale's transaction (finance): read from crm (split/outbox.ts sideRead)
  const q = foreign(q0);
  const l = await one(q, `SELECT * FROM leads WHERE id = $1 FOR UPDATE`, [leadId]);
  if (!l || !await canSee(q, a, l.id)) throw invalid('الليد مش عندك', { field: 'leadId' });
  if (!await canWork(q, a, l)) throw forbidden('الحجز لسيلز العميل');
  if (l.stage === 'done_deal') throw conflict('العميل ده اتباعله خلاص');
  return l;
}
