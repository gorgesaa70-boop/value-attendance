import { valueAqarAnswered, valueAqarBell, valueAqarStillNothing } from '../lib/bell.ts';
import { createHash, randomBytes } from 'node:crypto';
import { ok, type Module } from '../ctx.ts';
import { hasColumn, hasTable, one, type Q } from '../db.ts';
import { AppError, forbidden, invalid, notFound } from '../http/errors.ts';
import { isUuid, obj, oneOf, str } from '../http/validate.ts';
import { actorById, audit, authenticate, has } from '../auth/context.ts';
import type { Req } from '../http/router.ts';
import { holdersOf, notify } from './notify.ts';
import { assignable, duplicateWatchers, findDuplicate, phoneNorm, readLead, type NewLead } from './leads.ts';
import { deliverLead, onlineAmong, ROUTE_MODES, valueAqarRoute, type RouteMode } from './lead_routing.ts';
import { canSetup, resolveDeveloper } from './exclusive.ts';
import { addListingPhoto, FIN_KEYS, listingFields, listingsInstalled, MAX_PHOTOS } from './brokerage.ts';
import { sendActionCode, takeActionCode } from '../auth/action_otp.ts';
import { seal, unseal } from '../lib/secretbox.ts';
import { deletionStatusPage, processDeletionRequest, processPendingDeletions, recordDeletionRequest } from './meta_deletion.ts';
import { LEAD_FIELDS, SYNC_OUTCOME, graph, pageToken, runScheduledMetaSync, syncMeta, takeMetaLead } from './meta_sync.ts';
import { hasBackupToken } from '../lib/backup-token.ts';
import { agencyInstalled, companyOAuthCallback, companyPageTokens, forgetCompanyMetaUser } from './meta_agency.ts';
import { parseCompanyActor } from '../lib/meta-agency.ts';
import { metaAppSecrets, metaSignatureOk } from '../lib/meta-signature.ts';
import { atDomain, pinTo } from '../split/outbox.ts';
import {
  META_SCOPES, META_SCOPES_INSIGHTS, META_SCOPES_REQUIRED, STATE_ACTION, grantedScopes, insightsGranted, callbackPage, codeExchangeUrl, dialogUrl, graphBase, longLivedUrl, metaFetch, missingScopes,
  metaConnectionState, metaUserHash, newState, nonceHash, oauthConfig, parseSignedRequest, safeMetaError, tokenFrom, tokenIsOurs, verifyState,
} from '../lib/meta-oauth.ts';

// the signature check lives in lib/meta-signature.ts (no database: unit-tested on its own); still exported from here
export { metaSignatureOk };

/**
 * الربط التلقائي (see db/migrations/062_integrations.sql):
 *  - POST /public/hooks/valueaqar  ← Value Aqar's Supabase database webhooks (header x-value-key):
 *      a new inquiry → a lead on the «فاليو عقار» channel (a direct channel, no campaign), given by the rule of its
 *      property / project / the default one (lead_routing.ts); a project / unit → «المشاريع الواردة» (+ the adopted ones' units)
 *  - GET/POST /public/hooks/meta    ← Meta lead ads (the page's lead forms) → a lead on the matching campaign (its salesmen / mode)
 *  - /integrations…                 ← the settings (leads.config): keys, the rules, the campaigns' distribution, the incoming projects
 */
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const iso = (d: unknown) => (d ? new Date(d as string).toISOString() : null);

/** the first non-empty text among the given keys (any case, nested one level under «data» / «fields») */
function pick(rec: Record<string, any>, keys: string[]): string {
  const flat: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec ?? {})) {
    flat[k.toLowerCase()] = v;
    if (v && typeof v === 'object' && !Array.isArray(v)) for (const [k2, v2] of Object.entries(v)) flat[`${k2}`.toLowerCase()] ??= v2;
  }
  for (const k of keys) {
    const v = flat[k.toLowerCase()];
    if (v !== undefined && v !== null && `${v}`.trim() !== '' && typeof v !== 'object') return `${v}`.trim();
  }
  return '';
}
const numOf = (s: string) => {
  const x = Number(s.replace(/[^\d.]/g, ''));
  return s && Number.isFinite(x) && x > 0 ? x : null;
};

const NAME = ['full_name', 'fullname', 'name', 'client_name', 'customer_name', 'user_name', 'contact_name'];
const PHONE = ['phone', 'phone_number', 'mobile', 'mobile_number', 'whatsapp', 'whatsapp_number', 'tel', 'contact_phone'];
const EMAIL = ['email', 'mail', 'contact_email'];
const MSG = ['message', 'notes', 'note', 'details', 'body', 'comment', 'inquiry', 'description'];
const PROJECT_NAME = ['project_name', 'project_title', 'compound_name', 'project'];

// ------------------------------------------------------------------ Value Aqar properties → «إعادة بيع» / «إيجار» (112)
/** 112 installed: brokerage_listings.external_ref and partner_agent_links */
export async function vaImportInstalled(q: Q) {
  return await hasTable(q, 'partner_agent_links') && await hasColumn(q, 'brokerage_listings', 'external_ref');
}
/** 116 installed: partner_changes + ex_inventory.external_state (Value Aqar both ways) */
export async function vaTwoWayInstalled(q: Q) {
  return await hasTable(q, 'partner_changes') && await hasColumn(q, 'ex_inventory', 'external_state');
}
/** 116: the listing part installed (brokerage_listings.external_state) */
async function vaListingStateInstalled(q: Q) {
  return hasColumn(q, 'brokerage_listings', 'external_state');
}
/** reserved / sold ON VALUE AQAR (null: free there) — from the status it sends */
export function vaStateOf(d: Record<string, any>): 'reserved' | 'sold' | null {
  const s = pick(d, ['status', 'availability']).toLowerCase();
  return s === 'reserved' ? 'reserved' : s === 'sold' || s === 'rented' ? 'sold' : null;
}
/** a change that came from Value Aqar is not sent back to it (116's triggers read this, for this transaction) */
async function fromValueAqar(q: Q) { await q.query(`SELECT set_config('va.remote', '1', true)`); }
async function needVaImport(q: Q) {
  if (!(await listingsInstalled(q)) || !(await vaImportInstalled(q))) {
    throw new AppError('conflict', 'استيراد عقارات فاليو عقار محتاج تحديث قاعدة البيانات (112)', { reason: 'valueaqar_import_not_installed' });
  }
}
const KIND_KEYS = ['listing_type', 'offer_type', 'purpose', 'deal_type', 'transaction_type', 'for', 'listing_purpose', 'ad_type', 'category'];
/** what a Value Aqar property is: a unit of one of its projects, a rental, a resale — '' when its data does not say */
export function vaKindOf(d: Record<string, any>, projectExt = ''): 'project_unit' | 'rental' | 'resale' | '' {
  if (projectExt) return 'project_unit';
  const k = pick(d, KIND_KEYS).toLowerCase();
  if (/rent|lease|إيجار|ايجار|للايجار|للإيجار/.test(k)) return 'rental';
  if (/resale|sale|sell|buy|بيع/.test(k)) return 'resale';
  return '';
}
/** the property's code on Value Aqar (its own code when it has one, else its id) */
export function vaCodeOf(d: Record<string, any>, extId: string) {
  return (pick(d, ['code', 'property_code', 'listing_code', 'ref_code', 'reference', 'ref', 'serial']) || extId).slice(0, 60);
}
/** who posted it on Value Aqar (his account there) */
export function vaAgentOf(d: Record<string, any>) {
  return {
    id: pick(d, ['agent_id', 'broker_id', 'user_id', 'posted_by', 'created_by', 'account_id', 'profile_id']).slice(0, 120),
    name: pick(d, ['agent_name', 'broker_name', 'posted_by_name', 'user_name', 'account_name']).slice(0, 120),
  };
}
const FIN_WORDS: [RegExp, typeof FIN_KEYS[number]][] = [
  [/ultra|الترا|ألترا/i, 'ultra_super_lux'], [/super|سوبر/i, 'super_lux'], [/semi|half|نص|نصف/i, 'semi'],
  [/^(none|core|shell|no|without|skeleton|red.?brick)|بدون|طوب|محارة/i, 'none'], [/full|fully|finished|كامل|متشطب|تشطيب/i, 'full'],
];
export function vaFinishingOf(d: Record<string, any>): string {
  const f = pick(d, ['finishing', 'finishing_type', 'finish', 'finishing_status']);
  for (const [re, k] of FIN_WORDS) if (re.test(f)) return k;
  // a plot of land has no finishing (2026-12-14: 18 «أرض» from Value Aqar waited only for this)
  if (!f && /^(أرض|ارض|land|plot)/i.test(pick(d, ['property_type', 'unit_type', 'type', 'category_name']))) return 'none';
  return '';
}
/** a listing's fields from what Value Aqar sent (the person reviews them before the import) */
export function vaListingDraft(d: Record<string, any>, extId: string, kind: string) {
  const code = vaCodeOf(d, extId);
  const type = pick(d, ['property_type', 'unit_type', 'type', 'category_name']);
  const title = (pick(d, ['title', 'name', 'property_title', 'listing_title']) || [type || 'عقار', code].join(' ')).slice(0, 160);
  const addr = [...new Set(['address', 'street', 'district', 'neighborhood', 'area_name', 'compound', 'compound_name', 'city', 'governorate', 'location', 'region']
    .map((k) => pick(d, [k])).filter(Boolean))].join('، ').slice(0, 300);
  const price = numOf(pick(d, kind === 'rental' ? ['monthly_rent', 'rent', 'rent_price', 'price', 'asking_price', 'total_price'] : ['price', 'asking_price', 'total_price', 'unit_price']));
  const area = numOf(pick(d, ['area_m2', 'area', 'size', 'bua', 'built_up_area', 'gross_area']));
  const facts = [
    ['الكود على فاليو عقار', code], ['النوع', type], ['الدور', pick(d, ['floor', 'floor_no', 'level'])],
    ['الغرف', pick(d, ['bedrooms', 'rooms', 'beds'])], ['الحمامات', pick(d, ['bathrooms', 'baths'])],
    ['مفروش', pick(d, ['furnished', 'is_furnished'])], ['طريقة الدفع', pick(d, ['payment_method', 'payment', 'payment_type'])],
  ].filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`);
  const description = [pick(d, ['description', 'details', 'about', 'body']), facts.join('\n')].filter(Boolean).join('\n\n').slice(0, 3000);
  return {
    title, address: addr, area, price, finishing: vaFinishingOf(d), description,
    ownerName: pick(d, ['owner_name', 'landlord_name', 'seller_name']).slice(0, 120),
    ownerPhone: pick(d, ['owner_phone', 'landlord_phone', 'seller_phone']).slice(0, 30),
    code,
  };
}
/** the photo addresses Value Aqar sent (https only, at most MAX_PHOTOS) */
export function vaPhotoUrls(d: Record<string, any>): string[] {
  const out: string[] = [];
  const take = (v: unknown) => {
    if (typeof v === 'string') { for (const u of v.split(/[\s,]+/)) if (/^https:\/\/[^\s/]+\.[^\s/]+\//i.test(u)) out.push(u); }
    else if (Array.isArray(v)) v.forEach(take);
    else if (v && typeof v === 'object') take((v as any).url ?? (v as any).src ?? (v as any).path);
  };
  for (const k of ['cover_image', 'image', 'image_url', 'main_image', 'images', 'photos', 'gallery', 'media', 'image_urls']) take(d?.[k]);
  return [...new Set(out)].filter((u) => {
    try { const h = new URL(u).hostname; return !/^(localhost|[\d.]+|\[.*\])$/i.test(h) && !h.endsWith('.local') && !h.endsWith('.internal'); } catch { return false; }
  }).slice(0, MAX_PHOTOS);
}
/**
 * A Value Aqar unit's number (owner 2026-12-11: «رقم الوحدة» — never the listing code VA-80): its unit_no when it has one;
 * else its title when the title IS a unit number (F1, G-1-1 — a mall's units: short, not a description «عيادة 42 م² —
 * الدور الأول»); only when Value Aqar sends no number at all, its code (VA-80), so the unit still has one.
 */
export function vaUnitNo(d: Record<string, any>, externalId: string): string {
  const s = (k: string) => (typeof d?.[k] === 'string' || typeof d?.[k] === 'number' ? String(d[k]).trim() : '');
  const own = s('unit_no') || s('unit_number') || s('unit_code');
  if (own) return own.slice(0, 60);
  const t = s('title');
  if (t && t.length <= 30 && !/م²|m²|—/.test(t) && /^[\p{L}\p{N}]/u.test(t)) return t;
  return (s('code') || s('number') || s('listing_no') || externalId).slice(0, 60);
}

/** one photo from Value Aqar (best effort: 8 s, at most ~1 MB, JPEG / PNG / WebP) */
async function fetchPhoto(url: string): Promise<{ mime: 'image/jpeg' | 'image/png' | 'image/webp'; data: string } | null> {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(8000), redirect: 'error' });
    if (!r.ok) return null;
    const mime = (r.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    if (mime !== 'image/jpeg' && mime !== 'image/png' && mime !== 'image/webp') return null;
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length < 16 || buf.length > 1_000_000) return null;
    return { mime, data: buf.toString('base64') };
  } catch { return null; }
}

/** a Meta campaign's place in the list: running, then paused / pending, then archived / deleted */
export function campaignRank(status: string): number {
  const x = String(status ?? '').toUpperCase();
  if (x === 'ACTIVE') return 0;
  if (x === 'ARCHIVED' || x === 'DELETED') return 2;
  return 1;
}

export const integrationsModule: Module = (r, { db, clock }) => {
  const admin = async (req: Req, partnerToo = false) => {
    const a = await authenticate(db, req);
    if (a.partner && partnerToo) return a;   // a marketing company: looks at the Meta part, for its own campaigns
    if (!has(a, 'leads.config')) throw forbidden('الربط لمن عنده إعدادات الليدز');
    return a;
  };
  /** only salesmen the person setting it may distribute to */
  const checkPeople = async (a: any, ids: string[]) => {
    const allowed = new Set((await assignable(db, a)).map((e: any) => e.id));
    if (ids.some((id) => !allowed.has(id))) throw invalid('اختار سيلز من اللي ينفع توزّع عليهم', { field: 'assignees' });
  };
  const row = (source: string) => one(db, `SELECT * FROM integrations WHERE source = $1`, [source]);
  const ensure = async (source: string) => {
    await db.query(`INSERT INTO integrations (source) VALUES ($1) ON CONFLICT DO NOTHING`, [source]);
    return (await row(source))!;
  };
  const noteError = (source: string, e: string) =>
    db.query(`UPDATE integrations SET last_error = $2 WHERE source = $1`, [source, e.slice(0, 300)]).catch(() => undefined);

  /** Meta campaigns already feeding a campaign of ours that is not this company's (hidden from it) */
  const partnerHidden = async (company: string) => new Set<string>((await db.query(
    `SELECT DISTINCT unnest(meta_campaign_ids) AS id FROM lead_campaigns WHERE marketing_company_id IS DISTINCT FROM $1`, [company])).rows.map((x) => String(x.id)));
  const campaignOf = async (id: string | null) => (id ? one(db, `SELECT * FROM lead_campaigns WHERE id = $1 AND active`, [id]) : null);

  // ------------------------------------------------------------------ the settings
  r.get('/integrations', async (req) => {
    const a = await admin(req, true);
    if (a.partner) {
      // the company's view (read-only but for choosing its campaigns' Meta campaigns): no keys, tokens, salesmen or Value Aqar
      const meta = await ensure('meta');
      const mine = await db.query(`SELECT id, name, active, meta_campaign_ids, COALESCE(to_jsonb(lead_campaigns) -> 'meta_ad_ids', '[]') AS meta_ad_ids, created_by_company_id FROM lead_campaigns
                                    WHERE marketing_company_id = $1 AND (active OR created_by_company_id = $1) ORDER BY active DESC, created_at DESC`, [a.partner]);
      const hidden = await partnerHidden(a.partner);
      const seen = { rows: (await db.query(`SELECT * FROM meta_seen_campaigns ORDER BY last_at DESC LIMIT 200`)).rows.filter((x) => !hidden.has(String(x.campaign_id))) };
      return ok({
        partner: true,
        meta: { source: 'meta', active: meta.active, hasToken: !!meta.access_token, lastAt: iso(meta.last_at), lastError: null },
        valueaqar: null,
        // its own stopped campaigns stay listed (so it can start them again); the office's stopped ones do not, as before
        campaigns: mine.rows.map((c) => ({ id: c.id, name: c.name, active: c.active, metaCampaignIds: c.meta_campaign_ids ?? [], metaAdIds: c.meta_ad_ids ?? [], companyId: a.partner, assignees: [], mode: null, createdByCompany: !!c.created_by_company_id })),
        metaSeen: seen.rows.map((x) => ({ id: x.campaign_id, name: x.name, leads: x.leads, skipped: x.skipped, lastAt: iso(x.last_at) })),
        companies: [{ id: a.partner, name: a.fullName, active: true }],
        routes: [], properties: [], people: [], projects: [],
      });
    }
    const [va, meta] = [await ensure('valueaqar'), await ensure('meta')];
    const campaigns = await db.query(`SELECT id, name, meta_form_id, assign_mode, form_assignees, project_id, meta_campaign_ids, marketing_company_id,
                                               COALESCE(to_jsonb(lead_campaigns) -> 'meta_ad_ids', '[]') AS meta_ad_ids
                                        FROM lead_campaigns WHERE active ORDER BY created_at DESC`);
    const seen = await db.query(`SELECT * FROM meta_seen_campaigns ORDER BY last_at DESC LIMIT 200`);
    const companies = await db.query(`SELECT id, name, status = 'active' AS active FROM marketing_companies ORDER BY status, name`);
    const routes = await db.query(`SELECT * FROM lead_routes WHERE source = 'valueaqar' ORDER BY target = 'default' DESC, label`);
    // Value Aqar's properties that are not inside one of its projects (a rule can be set per property)
    const properties = await db.query(`
      SELECT external_id, data FROM partner_units WHERE source = 'valueaqar' AND NOT deleted ORDER BY updated_at DESC LIMIT 500`);
    const people = await assignable(db, a);
    const online = new Set(await onlineAmong(db, people.map((e: any) => e.id), clock()));
    const projects = await db.query(`
      SELECT pp.*, p.name AS project_name, p.kind AS project_kind,
             (SELECT count(*) FROM partner_units u WHERE u.source = pp.source AND u.external_project_id = pp.external_id AND NOT u.deleted)::int AS units
        FROM partner_projects pp LEFT JOIN commission_projects p ON p.id = pp.project_id
       WHERE pp.status <> 'deleted' ORDER BY pp.status = 'new' DESC, pp.updated_at DESC LIMIT 300`);
    const va112 = await vaImportInstalled(db) && await listingsInstalled(db);
    const vaL = await vaListings(va112);
    const shapeI = (x: any) => ({ source: x.source, active: x.active, campaignId: x.campaign_id, keyHint: x.key_hint, hasKey: !!x.key_hash,
      hasToken: !!x.access_token, verifyToken: x.source === 'meta' ? x.verify_token : undefined, lastAt: iso(x.last_at), lastError: x.last_error });
    return ok({
      valueaqar: shapeI(va), meta: shapeI(meta),
      metaPages: (await db.query(`SELECT page_id, name, subscribed, last_error, added_at FROM meta_pages ORDER BY added_at`)).rows
        .map((p) => ({ id: p.page_id, name: p.name, subscribed: p.subscribed, lastError: p.last_error, addedAt: iso(p.added_at) })),
      campaigns: campaigns.rows.map((c) => ({ id: c.id, name: c.name, metaFormId: c.meta_form_id, mode: c.assign_mode,
        assignees: c.form_assignees ?? [], hasProject: !!c.project_id, metaCampaignIds: c.meta_campaign_ids ?? [], metaAdIds: c.meta_ad_ids ?? [], companyId: c.marketing_company_id })),
      metaSeen: seen.rows.map((x) => ({ id: x.campaign_id, name: x.name, leads: x.leads, skipped: x.skipped, lastAt: iso(x.last_at) })),
      companies: companies.rows.map((x) => ({ id: x.id, name: x.name, active: x.active })),
      routes: routes.rows.map((x) => ({ id: x.id, target: x.target, externalId: x.external_id, label: x.label, mode: x.mode,
        assignees: x.assignees ?? [], updatedAt: iso(x.updated_at) })),
      properties: properties.rows.map((u) => ({ externalId: u.external_id,
        name: pick(u.data ?? {}, ['title', 'name', 'property_title', 'listing_title', 'unit_no', 'unit_number']) || `عقار ${u.external_id}`,
        project: `${(u.data ?? {}).project_id ?? ''}`, location: pick(u.data ?? {}, ['location', 'city', 'area', 'address', 'region']) })),
      people: people.map((e: any) => ({ id: e.id, name: e.full_name ?? e.name, online: online.has(e.id) })),
      projects: projects.rows.map((x) => ({ id: x.id, externalId: x.external_id, name: x.name, developer: x.developer, location: x.location,
        status: x.status, units: x.units, project: x.project_id ? { id: x.project_id, name: x.project_name, kind: x.project_kind } : null,
        receivedAt: iso(x.received_at), updatedAt: iso(x.updated_at) })),
      // 112: Value Aqar's resale / rental properties (to import) and its accounts linked to our salespeople
      vaImport: va112, listings: vaL.listings, agents: vaL.agents,
    });
  });

  /** the resale / rental properties of Value Aqar (not units of its projects) with their import state, and its accounts */
  async function vaListings(installed: boolean) {
    if (!installed) return { listings: [], agents: [] };
    const rows = (await db.query(`
      SELECT u.external_id, u.data, u.updated_at, l.id AS listing_id, l.kind AS listing_kind, l.status AS listing_status
        FROM partner_units u LEFT JOIN brokerage_listings l ON l.external_ref = 'valueaqar:' || u.external_id
       WHERE u.source = 'valueaqar' AND NOT u.deleted AND u.external_project_id = ''
       ORDER BY (l.id IS NULL) DESC, u.updated_at DESC LIMIT 500`)).rows;
    const links = (await db.query(`SELECT k.external_id, k.employee_id, e.full_name FROM partner_agent_links k JOIN employees e ON e.id = k.employee_id
                                     WHERE k.source = 'valueaqar' AND k.employee_id IS NOT NULL ORDER BY e.full_name`)).rows;
    const linked = new Map(links.map((k) => [String(k.external_id), { id: k.employee_id, name: k.full_name }]));
    const agents = new Map<string, { name: string; properties: number }>();
    const listings = rows.map((u) => {
      const d = u.data ?? {};
      const kind = vaKindOf(d);
      const draft = vaListingDraft(d, u.external_id, kind);
      const ag = vaAgentOf(d);
      if (ag.id) { const x = agents.get(ag.id) ?? { name: ag.name, properties: 0 }; x.properties++; x.name ||= ag.name; agents.set(ag.id, x); }
      return { externalId: u.external_id, code: draft.code, kind, draft: { ...draft, code: undefined }, photos: vaPhotoUrls(d).length,
        agent: ag.id ? { id: ag.id, name: ag.name, employee: linked.get(ag.id) ?? null } : null,
        imported: u.listing_id ? { id: u.listing_id, kind: u.listing_kind, status: u.listing_status } : null, updatedAt: iso(u.updated_at) };
    });
    for (const k of links) if (!agents.has(String(k.external_id))) agents.set(String(k.external_id), { name: '', properties: 0 });
    return { listings, agents: [...agents].map(([id, x]) => ({ externalId: id, name: x.name, properties: x.properties, employee: linked.get(id) ?? null })) };
  }

  /**
   * «استيراد»: one Value Aqar property into «إعادة بيع» or «إيجار», with the fields the person reviewed (what Value Aqar
   * sent, corrected / completed) and its photos. Keyed by its Value Aqar id: importing it again changes the same listing
   * (while it is still offered), never a second one. It is listed under the salesperson linked to the Value Aqar account
   * that posted it (or the one chosen here, else the person importing).
   */
  r.post('/integrations/listings/:ext/import', async (req) => {
    const a = await admin(req);
    if (!canSetup(a)) throw forbidden('الاستيراد للإدارة بس');
    await needVaImport(db);
    const ext = String(req.params.ext ?? '').slice(0, 80);
    const u = await one(db, `SELECT * FROM partner_units WHERE source = 'valueaqar' AND external_id = $1 AND NOT deleted`, [ext]);
    if (!u) throw notFound('العقار مش موجود في الوارد من فاليو عقار');
    if (u.external_project_id) throw invalid('ده وحدة في مشروع — اعتمد المشروع وهيدخل بكل وحداته', { field: 'kind' });
    const b = obj(req.body);
    const kind = oneOf(b, 'kind', ['resale', 'rental'] as const)!;
    const d = u.data ?? {};
    // who it is listed under: chosen here, else the salesperson linked to the Value Aqar account that posted it, else me
    let by: string = a.id;
    const chosen = typeof b.listedBy === 'string' && b.listedBy ? b.listedBy : null;
    if (chosen) {
      if (!isUuid(chosen) || !(await one(db, `SELECT 1 FROM employees WHERE id = $1 AND status = 'active'`, [chosen]))) throw invalid('اختار موظف شغال', { field: 'listedBy' });
      by = chosen;
    } else {
      const ag = vaAgentOf(d);
      const k = ag.id ? await one(db, `SELECT k.employee_id FROM partner_agent_links k JOIN employees e ON e.id = k.employee_id
                                         WHERE k.source = 'valueaqar' AND k.external_id = $1 AND e.status = 'active'`, [ag.id]) : null;
      if (k) by = k.employee_id;
    }
    return (({ status, ...body }) => ok(body, status))(await importListing(ext, kind, d, b, a.id, by));
  });

  /**
   * One Value Aqar property into «إعادة بيع» / «إيجار» under `by` (shared by «استيراد» and the automatic import).
   * `actor` null: the automatic import (the audit says so). Photos only on the first import, until `deadline`.
   */
  async function importListing(ext: string, kind: 'resale' | 'rental', d: Record<string, any>, given: Record<string, any>,
    actor: string | null, by: string, deadline = Infinity) {
    const dr = vaListingDraft(d, ext, kind);
    const f = listingFields({
      title: dr.title, address: dr.address, area: dr.area ?? undefined, price: dr.price ?? undefined, finishing: dr.finishing || undefined,
      description: dr.description, ownerName: dr.ownerName, ownerPhone: dr.ownerPhone,
      ...Object.fromEntries(['title', 'address', 'area', 'price', 'finishing', 'description', 'ownerName', 'ownerPhone'].filter((k) => given[k] != null && given[k] !== '').map((k) => [k, given[k]])),
    });
    const ref = `valueaqar:${ext}`;
    const now = clock();
    const out = await db.tx(async (q) => {
      await pinTo(q, 'realestate');   // the listing's database: the advisory lock is taken there
      await q.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`listing:${ref}`]);
      const old = await one(q, `SELECT id, status FROM brokerage_listings WHERE external_ref = $1 FOR UPDATE`, [ref]);
      if (old) {
        if (old.status !== 'available') return { id: old.id, duplicate: true, updated: false };
        await q.query(`UPDATE brokerage_listings SET kind = $2, title = $3, address = $4, area_m2 = $5, price_egp = $6, finishing = $7, description = $8,
                         owner_name = $9, owner_phone = $10, listed_by = $11, updated_at = $12 WHERE id = $1`,
          [old.id, kind, f.title, f.address, f.area_m2, f.price_egp, f.finishing, f.description ?? '', f.owner_name ?? '', f.owner_phone ?? '', by, now]);
        await audit(q, actor, 'integration.listing_reimport', 'brokerage_listing', old.id, undefined, { ref, kind, listedBy: by });
        return { id: old.id, duplicate: true, updated: true };
      }
      const l = await one(q, `
        INSERT INTO brokerage_listings (kind, title, address, area_m2, price_egp, finishing, description, owner_name, owner_phone, listed_by, external_ref, created_at, updated_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$12) RETURNING id`,
        [kind, f.title, f.address, f.area_m2, f.price_egp, f.finishing, f.description ?? '', f.owner_name ?? '', f.owner_phone ?? '', by, ref, now]);
      await audit(q, actor, actor ? 'integration.listing_import' : 'integration.listing_auto_import', 'brokerage_listing', l.id, undefined, { ref, kind, listedBy: by });
      return { id: l.id, duplicate: false, updated: false };
    });
    // its photos (first import only; best effort — a photo that cannot be read is skipped)
    let photos = 0;
    if (!out.duplicate) {
      for (const url of vaPhotoUrls(d)) {
        if (Date.now() > deadline) break;
        const p = await fetchPhoto(url);
        if (p && await addListingPhoto(db, out.id, p.mime, p.data, by, clock()).catch(() => false)) photos++;
      }
    }
    return { listing: { id: out.id, kind }, duplicate: out.duplicate, updated: out.updated, photos, listedBy: by, status: out.duplicate ? 200 : 201 };
  }

  /**
   * Owner 2026-12-14: a resale / rental property posted on Value Aqar by an account linked to an ACTIVE salesperson comes
   * in by itself, listed under him; any other (no linked account, or Value Aqar does not say resale / rental) waits for a
   * person in «العقارات الواردة». Runs when a property arrives and when an account is linked; stops at `deadline` (the
   * rest comes in on the next one). Returns how many came in.
   */
  async function autoImport(deadline: number, onlyExt?: string): Promise<number> {
    if (!(await vaImportInstalled(db)) || !(await listingsInstalled(db))) return 0;
    const links = new Map((await db.query(`SELECT k.external_id, k.employee_id FROM partner_agent_links k JOIN employees e ON e.id = k.employee_id
        WHERE k.source = 'valueaqar' AND k.employee_id IS NOT NULL AND e.status = 'active'`)).rows.map((k) => [String(k.external_id), String(k.employee_id)]));
    if (!links.size) return 0;
    const rows = (await db.query(`SELECT u.external_id, u.data FROM partner_units u
        WHERE u.source = 'valueaqar' AND NOT u.deleted AND u.external_project_id = '' ${onlyExt ? 'AND u.external_id = $1' : ''}
          AND NOT EXISTS (SELECT 1 FROM brokerage_listings l WHERE l.external_ref = 'valueaqar:' || u.external_id)
        ORDER BY u.updated_at LIMIT 200`, onlyExt ? [onlyExt] : [])).rows;
    let n = 0;
    for (const u of rows) {
      if (Date.now() > deadline) break;
      const d = u.data ?? {};
      const kind = vaKindOf(d);
      const by = links.get(vaAgentOf(d).id);
      if ((kind !== 'resale' && kind !== 'rental') || !by) continue;
      try { if ((await importListing(String(u.external_id), kind, d, {}, null, by, deadline)).status === 201) n++; }
      catch (e: any) { console.error(`[valueaqar] auto import ${u.external_id}: ${e?.code ?? e?.message ?? e}`); }   // stays for a person
    }
    return n;
  }

  /** a salesperson ↔ his Value Aqar account (employeeId null: unlink). One account per person, one person per account. */
  r.put('/integrations/valueaqar/agents', async (req) => {
    const a = await admin(req);
    if (!canSetup(a)) throw forbidden('ربط الحسابات للإدارة بس');
    await needVaImport(db);
    const b = obj(req.body);
    const ext = str(b, 'externalId', { min: 1, max: 120 })!.trim();
    const emp = b.employeeId == null || b.employeeId === '' ? null : String(b.employeeId);
    if (emp && (!isUuid(emp) || !(await one(db, `SELECT 1 FROM employees WHERE id = $1 AND status = 'active'`, [emp])))) throw invalid('اختار موظف شغال', { field: 'employeeId' });
    await db.tx(async (q) => {
      // unlinking clears the person (no DELETE for the runtime role); the person's earlier account (if any) is let go
      if (emp) await q.query(`UPDATE partner_agent_links SET employee_id = NULL, linked_by = $2, linked_at = $3 WHERE source = 'valueaqar' AND employee_id = $1 AND external_id <> $4`,
        [emp, a.id, clock(), ext]);
      await q.query(`INSERT INTO partner_agent_links (source, external_id, employee_id, linked_by, linked_at) VALUES ('valueaqar',$1,$2,$3,$4)
                     ON CONFLICT (source, external_id) DO UPDATE SET employee_id = EXCLUDED.employee_id, linked_by = EXCLUDED.linked_by, linked_at = EXCLUDED.linked_at`,
        [ext, emp, a.id, clock()]);
      await audit(q, a.id, 'integration.agent_link', 'employee', emp, undefined, { source: 'valueaqar', externalId: ext, unlink: !emp });
    });
    // his properties waiting in «العقارات الواردة» come in now (what does not fit in the time comes with the next arrival)
    const imported = emp ? await autoImport(Date.now() + 15_000).catch(() => 0) : 0;
    return ok({ ok: true, imported });
  });

  /** the Meta campaigns the saved token reaches (its ad accounts) — to pick which ones come in */
  r.get('/integrations/meta/campaigns', async (req) => {
    const a = await admin(req, true);
    const it = await row('meta');
    const token = unseal(it?.access_token);
    if (!token) return ok({ campaigns: [], error: 'حط توكن Meta الأول' });
    // a marketing company sees only Meta campaigns no other company's campaign is linked to (VA-11)
    const taken = a.partner ? await partnerHidden(a.partner) : new Set<string>();
    try {
      const g = await graph('me/adaccounts?fields=name,campaigns.limit(200){id,name,effective_status,objective}&limit=50', token);
      const out: any[] = [];
      for (const acc of Array.isArray(g.data) ? g.data : []) {
        for (const c of Array.isArray(acc?.campaigns?.data) ? acc.campaigns.data : []) {
          if (/^[0-9]{3,30}$/.test(String(c.id)) && !taken.has(String(c.id))) out.push({ id: String(c.id), name: String(c.name ?? ''), status: String(c.effective_status ?? ''), account: String(acc.name ?? '') });
        }
      }
      // the running ones first (2026-12-02), then the paused, then the archived / deleted; by name inside each
      out.sort((x, y) => campaignRank(x.status) - campaignRank(y.status) || x.name.localeCompare(y.name));
      return ok({ campaigns: out });
    } catch (e: any) {
      // a page token cannot list ad campaigns: the ones leads already came from are still offered (metaSeen)
      return ok({ campaigns: [], error: safeMetaError(e).slice(0, 300) });
    }
  });

  /**
   * Each linked Meta campaign, checked live (2026-12-02): can the connected account read it (its name, its state and its
   * ads), and how many leads it brought here. A refusal is shown with Meta's own reason instead of a sync that silently
   * finds nothing. A marketing company sees its own campaigns only. Never a token.
   */
  r.get('/integrations/meta/campaigns/health', async (req) => {
    const a = await admin(req, true);
    const token = unseal((await row('meta'))?.access_token);
    const camps = (await db.query(`SELECT meta_campaign_ids FROM lead_campaigns WHERE active AND cardinality(meta_campaign_ids) > 0
        ${a.partner ? 'AND marketing_company_id = $1' : ''}`, a.partner ? [a.partner] : [])).rows;
    const ids = [...new Set(camps.flatMap((c) => (c.meta_campaign_ids ?? []).map(String)))].slice(0, 20);
    if (!ids.length) return ok({ campaigns: [] });
    const counts = new Map((await db.query(`SELECT meta_campaign_id AS id, count(*)::int AS n, max(created_at) AS last
        FROM leads WHERE meta_campaign_id = ANY($1::text[]) GROUP BY 1`, [ids])).rows.map((x) => [String(x.id), x]));
    const out = await Promise.all(ids.map(async (id) => {
      const n = counts.get(id);
      const base = { id, leads: n?.n ?? 0, lastLeadAt: iso(n?.last ?? null) };
      if (!token) return { ...base, ok: null, error: 'مفيش حساب فيسبوك متربط' };
      try {
        const c = await graph(`${id}?fields=name,effective_status`, token);
        await graph(`${id}/ads?fields=id&limit=1`, token);   // its ads (the leads are read through them)
        return { ...base, ok: true, name: String(c?.name ?? ''), status: String(c?.effective_status ?? '') };
      } catch (e: any) {
        return { ...base, ok: false, error: safeMetaError(e).slice(0, 300) };
      }
    }));
    return ok({ campaigns: out });
  });

  /**
   * a Facebook page (or all the pages of a user token): kept with its own page token and subscribed to «leadgen», so its
   * lead forms' leads reach the webhook. The token is never shown back.
   */
  const connectPages = async (t: string, actorId: string) => {
    let found: { id: string; name: string; token: string }[] = [];
    const add = (list: any) => {
      for (const p of Array.isArray(list?.data) ? list.data : []) {
        if (/^[0-9]{3,30}$/.test(String(p.id)) && p.access_token && !found.some((f) => f.id === String(p.id))) {
          found.push({ id: String(p.id), name: String(p.name ?? ''), token: String(p.access_token) });
        }
      }
    };
    // a user token: the pages it manages itself, then the ones it reaches through a business portfolio
    try { add(await graph('me/accounts?fields=id,name,access_token&limit=100', t)); } catch { /* a page token has no «accounts» */ }
    if (!found.length) {
      try {
        const biz = await graph('me/businesses?fields=id&limit=50', t);
        for (const b of Array.isArray(biz.data) ? biz.data : []) {
          if (!/^[0-9]{3,30}$/.test(String(b.id))) continue;
          for (const edge of ['owned_pages', 'client_pages']) {
            try { add(await graph(`${b.id}/${edge}?fields=id,name,access_token&limit=100`, t)); } catch { /* not allowed on this portfolio */ }
          }
        }
      } catch { /* no business_management */ }
    }
    if (!found.length) {
      // a page token itself (a page has a category; a person does not — a user token is never kept as a «page»)
      let me: any;
      try { me = await graph('me?fields=id,name,category', t); } catch (e: any) {
        throw invalid(`Meta رفض التوكن: ${String(e?.message ?? e).slice(0, 200)}`, { field: 'accessToken' });
      }
      if (/^[0-9]{3,30}$/.test(String(me.id)) && me.category) found = [{ id: String(me.id), name: String(me.name ?? ''), token: t }];
      else throw invalid('التوكن ده بتاع حسابك ومش بيوصل لأي صفحة — اعمله بصلاحية business_management (أو pages_show_list) واختار الصفحة', { field: 'accessToken' });
    }
    if (!found.length) throw invalid('التوكن ده مش بيوصل لأي صفحة', { field: 'accessToken' });
    const out: any[] = [];
    for (const p of found) {
      let subscribed = false, err: string | null = null;
      try {
        await graph(`${p.id}/subscribed_apps?subscribed_fields=leadgen`, p.token, { method: 'POST' });
        subscribed = true;
      } catch (e: any) { err = String(e?.message ?? e).slice(0, 300); }
      await db.query(`INSERT INTO meta_pages (page_id, name, access_token, subscribed, last_error, added_by) VALUES ($1,$2,$3,$4,$5,$6)
                      ON CONFLICT (page_id) DO UPDATE SET name = EXCLUDED.name, access_token = EXCLUDED.access_token,
                        subscribed = EXCLUDED.subscribed, last_error = EXCLUDED.last_error`, [p.id, p.name, seal(p.token), subscribed, err, actorId]);
      out.push({ id: p.id, name: p.name, subscribed, lastError: err });
    }
    await audit(db, actorId, 'integration.meta_pages', 'integration', null, undefined, { pages: out.map((p) => p.id) });
    // what the linked campaigns already have comes in now
    const pulled = await syncMeta(db, clock(), { deadlineMs: 8000 }).catch(() => ({ added: 0, errors: [] as string[] }));
    return { pages: out, added: pulled.added };
  };
  /** manual token (kept for backward compatibility — the official way is «Connect with Facebook», OAuth below) */
  r.post('/integrations/meta/pages', async (req) => {
    const a = await admin(req);
    const t = (str(obj(req.body), 'accessToken', { max: 2000 }) ?? '').trim();
    if (t.length < 20) throw invalid('الصق التوكن', { field: 'accessToken' });
    return ok(await connectPages(t, a.id));
  });

  // ------------------------------------------------------------------ official Meta OAuth (lib/meta-oauth.ts)
  /** only a person (not a marketing company) with the leads configuration permission manages the office's Meta connection */
  const metaManager = async (req: Req) => {
    const a = await authenticate(db, req);
    if (a.partner || !has(a, 'leads.config')) throw forbidden('ربط Meta لمن عنده إعدادات الليدز');
    return a;
  };

  /**
   * «اربط بحساب فيسبوك»: the official login dialog URL (the app opens it in the browser). The state's nonce is recorded,
   * hashed and bound to the person, in action_otps (082) — the callback consumes it once. At most 5 starts per person per
   * 10 minutes (counted in the database, so it holds across API instances).
   */
  r.post('/integrations/meta/oauth/start', async (req) => {
    const a = await metaManager(req);
    const c = oauthConfig();
    if (!c.ok) return ok({ configured: false, missing: c.missing });
    const now = clock();
    const recent = await one(atDomain(db, 'crm'), `SELECT count(*)::int n FROM action_otps WHERE employee_id = $1 AND action = $2 AND created_at > $3::timestamptz - interval '10 minutes'`,
      [a.id, STATE_ACTION, now]);
    if (recent.n >= 5) throw new AppError('rate_limited', 'استنى شوية وجرب تاني');
    const st = newState(a.id, now);
    await atDomain(db, 'crm').query(`INSERT INTO action_otps (employee_id, action, code_hash, created_at, expires_at) VALUES ($1, $2, $3, $4, $5)`,
      [a.id, STATE_ACTION, nonceHash(a.id, st.nonce), now, st.expiresAt]);
    return ok({ configured: true, url: dialogUrl(c.cfg, st.state), scopes: [...META_SCOPES] });
  });

  /**
   * Meta redirects the browser here. Order: signature + lifetime → consume the nonce (one atomic UPDATE: of two concurrent
   * callbacks with the same state only one gets the row) → the person must still be allowed → the code is exchanged on the
   * server → the token must be a valid user token of OUR app → the required permissions must be granted. Only then is the
   * token kept (sealed) and the pages connected; a reconnection with missing permissions leaves the working connection as
   * it was. The answer is a small page: never a token, a secret, or Meta's raw error.
   */
  r.get('/public/meta/oauth/callback', async (req) => {
    const page = (status: number, good: boolean, title: string, detail: string) =>
      ({ status, binary: Buffer.from(callbackPage(good, title, detail), 'utf8'), contentType: 'text/html; charset=utf-8' });
    const c = oauthConfig();
    // not set up on this server: 404 (the feature is absent here), never a 5xx — no read route answers 5xx (malformed-input.test)
    if (!c.ok) return page(404, false, 'ربط Meta مش متجهز', 'الإعدادات على السيرفر ناقصة — كلم المسؤول.');
    const now = clock();
    const st = verifyState(req.query.get('state'), now);
    const invalidLink = () => page(400, false, 'الرابط ده مش صالح', 'ابدأ الربط تاني من التطبيق (الرابط بيتستخدم مرة واحدة وبينتهي بعد 10 دقايق).');
    // a marketing company's own connection (122): its state names the company and the person — handled on its own path,
    // never touching the office's connection
    const co = st.ok ? parseCompanyActor(st.actorId) : null;
    if (st.ok && co) return companyOAuthCallback(db, now, co, st.actorId, st.nonce, req.query, page);
    if (!st.ok || !isUuid(st.actorId)) return invalidLink();
    const used = await one(atDomain(db, 'crm'), `UPDATE action_otps SET used_at = $4
        WHERE employee_id = $1::uuid AND action = $2 AND code_hash = $3 AND used_at IS NULL AND expires_at > $4 RETURNING id`,
      [st.actorId, STATE_ACTION, nonceHash(st.actorId, st.nonce), now]);
    if (!used) return invalidLink();
    const actor = await actorById(db, st.actorId);
    if (!actor || actor.partner || !has(actor, 'leads.config')) return page(403, false, 'مش مسموح', 'الحساب اللي بدأ الربط مبقاش عنده صلاحية إعدادات الليدز.');
    if (req.query.get('error')) {
      await audit(db, actor.id, 'integration.meta_oauth_declined', 'integration', null, undefined, { reason: String(req.query.get('error_reason') ?? '').replace(/[^a-z_]/gi, '').slice(0, 60) });
      return page(400, false, 'الربط اتلغى', 'ما تمش إعطاء الصلاحيات على فيسبوك. تقدر تبدأ تاني من التطبيق.');
    }
    const code = String(req.query.get('code') ?? '');
    if (!/^[A-Za-z0-9_\-#.]{10,2000}$/.test(code)) return page(400, false, 'الرابط ده مش صالح', 'ابدأ الربط تاني من التطبيق.');
    let token: string; let missing: string[]; let granted: string[]; let userHash: string | null = null;
    try {
      const short = tokenFrom(await metaFetch(codeExchangeUrl(c.cfg, code)));
      token = tokenFrom(await metaFetch(longLivedUrl(c.cfg, short.token))).token;
      const debug = await metaFetch(`${graphBase()}/debug_token?input_token=${encodeURIComponent(token)}&access_token=${encodeURIComponent(`${c.cfg.appId}|${c.cfg.appSecret}`)}`);
      if (!tokenIsOurs(debug, c.cfg.appId)) throw new Error('the token is not a valid user token of this app');
      if (/^[0-9]{3,30}$/.test(String(debug?.data?.user_id ?? ''))) userHash = metaUserHash(String(debug.data.user_id));
      const perms = await metaFetch(`${graphBase()}/me/permissions?access_token=${encodeURIComponent(token)}`);
      missing = missingScopes(perms);
      granted = grantedScopes(perms);
    } catch (e) {
      await ensure('meta');
      await noteError('meta', `OAuth: ${safeMetaError(e)}`);
      await audit(db, actor.id, 'integration.meta_oauth_failed', 'integration', null, undefined, { stage: 'exchange' });
      return page(502, false, 'فيسبوك رفض الربط', 'جرب تاني بعد شوية. التفاصيل عند المسؤول في إعدادات الربط.');
    }
    const missingRequired = missing.filter((s) => (META_SCOPES_REQUIRED as readonly string[]).includes(s));
    if (missingRequired.length) {
      // not kept: an incomplete grant must not replace (or switch on) a connection that works
      await audit(db, actor.id, 'integration.meta_oauth_incomplete', 'integration', null, undefined, { missingScopes: missingRequired });
      return page(400, false, 'الصلاحيات ناقصة — الربط ما اتحفظش', `اسمح بالصلاحيات دي وابدأ الربط تاني: ${missingRequired.join('، ')}. الربط القديم (لو موجود) فضل زي ما هو.`);
    }
    await ensure('meta');
    await db.query(`UPDATE integrations SET access_token = $2, active = true, last_error = '', updated_by = $3, updated_at = $4, meta_user_hash = $5,
        meta_scopes = $6 WHERE source = $1`, ['meta', seal(token), actor.id, now, userHash, granted]);
    const insightsOk = insightsGranted(granted);
    await audit(db, actor.id, 'integration.meta_oauth_connected', 'integration', null, undefined, { missingOptional: missing, insights: insightsOk });
    let pages = 0;
    try { pages = (await connectPages(token, actor.id)).pages.length; } catch (e) { await noteError('meta', `OAuth pages: ${safeMetaError(e)}`); }
    const bizMissing = missing.filter((s) => !(META_SCOPES_INSIGHTS as readonly string[]).includes(s));
    return page(200, true, 'تم ربط Meta', `اتربط ${pages} صفحة. الليدز هتدخل لوحدها.`
      + (bizMissing.length ? ` (صلاحية اختيارية ناقصة: ${bizMissing.join('، ')} — الصفحات اللي تبع Business portfolio مش هتظهر.)` : '')
      + (insightsOk ? '' : ` (صلاحية ads_read ما اتسمحتش — أرقام الإعلانات (الصرف والتكلفة) مش متاحة؛ الليدز شغالة عادي. اعمل «إعادة الربط» واسمح بيها.)`));
  });

  /**
   * Phase A — Meta's Deauthorize callback (App Dashboard → Facebook Login → Settings → Deauthorize callback URL): a person
   * removed the app from their Facebook account. If that person is the one who connected the office (matched by the hashed
   * Meta user id kept at connection), the office token and the page tokens obtained through them stop being used: the
   * token is cleared, the pages are removed (their tokens are void), the connection shows «reconnect». Leads, campaigns
   * and attribution are untouched. Anything else (bad signature, another person) changes nothing.
   */
  const forgetMetaUser = async (userId: string, why: string) => {
    // the companies this person connected (122) stop using that token, whatever the office's state
    const companies = await db.tx((q) => forgetCompanyMetaUser(q, metaUserHash(userId), 'Meta: the app was removed from the account that connected the company — reconnect', clock()));
    const it = await one(db, `SELECT meta_user_hash FROM integrations WHERE source = 'meta'`);
    if (!it?.meta_user_hash || it.meta_user_hash !== metaUserHash(userId)) return companies > 0;
    await db.tx(async (q) => {
      await q.query(`UPDATE integrations SET access_token = NULL, meta_user_hash = NULL, meta_scopes = NULL, last_error = $2, updated_at = $3 WHERE source = $1`,
        ['meta', why, clock()]);
      await q.query(`DELETE FROM meta_pages WHERE page_id IS NOT NULL`);
      await audit(q, null, 'integration.meta_deauthorized', 'integration', null, undefined, { reason: why.slice(0, 80) });
    });
    return true;
  };
  const signedFrom = (req: Req) => {
    const c = oauthConfig();
    if (!c.ok) return { configured: false as const };
    return { configured: true as const, sr: parseSignedRequest((req.body as any)?.signed_request, c.cfg.appSecret), base: new URL(c.cfg.redirectUri).origin };
  };
  r.post('/public/meta/deauthorize', async (req) => {
    const x = signedFrom(req);
    if (!x.configured) throw notFound();
    if (!x.sr) throw new AppError('unauthenticated', 'Bad signed_request');
    const forgot = await forgetMetaUser(x.sr.user_id, 'فيسبوك: التطبيق اتشال من الحساب اللي ربط المكتب — اعمل «إعادة الربط»');
    return ok({ ok: true, matched: forgot });
  });
  /**
   * Meta's Data Deletion Request callback (see modules/meta_deletion.ts for what is and is not held): the request is
   * recorded first (never lost), then processed; a failure leaves it «pending» for the scheduler to retry. The answer is
   * what Meta expects — a status URL and a confirmation code — and the status page says exactly what was done.
   */
  r.post('/public/meta/data-deletion', async (req) => {
    const x = signedFrom(req);
    if (!x.configured) throw notFound();
    if (!x.sr) throw new AppError('unauthenticated', 'Bad signed_request');
    const codeId = randomBytes(12).toString('hex');
    await recordDeletionRequest(db, x.sr.user_id, codeId, clock());
    try { await processDeletionRequest(db, codeId, clock()); }
    catch (e) { await noteError('meta', `Data deletion ${codeId}: ${safeMetaError(e)} — pending, retried by the scheduler`).catch(() => undefined); }
    return ok({ url: `${x.base}/public/meta/data-deletion/${codeId}`, confirmation_code: codeId });
  });
  r.get('/public/meta/data-deletion/:code', async (req) => {
    const p = await deletionStatusPage(db, req.params.code);
    return { status: p.status, binary: Buffer.from(p.html, 'utf8'), contentType: 'text/html; charset=utf-8' };
  });

  /** the connection's state: configured? connected? token expiry, granted / missing permissions, last sync, last error */
  r.get('/integrations/meta/oauth/status', async (req) => {
    await metaManager(req);
    const c = oauthConfig();
    const it = await ensure('meta');
    const token = unseal(it.access_token);
    const pages = (await db.query(`SELECT count(*)::int n, count(*) FILTER (WHERE subscribed)::int subscribed,
        count(*) FILTER (WHERE last_error IS NOT NULL)::int failing FROM meta_pages`)).rows[0];
    const out: any = {
      configured: c.ok, missing: c.ok ? [] : c.missing, connected: !!token, active: !!it.active,
      lastWebhookAt: iso(it.last_at), lastSyncAt: iso(it.meta_sync_at), lastError: it.last_error ? safeMetaError(it.last_error) : null,
      pages, expiresAt: null, tokenValid: null, missingScopes: null, missingRequired: null, missingOptional: null,
      // Insights: from the permissions stored with the token; refreshed below from debug_token. null = not known
      insights: { available: !token ? false : it.meta_scopes ? insightsGranted(it.meta_scopes) : null,
        reason: !token ? 'not_connected' : it.meta_scopes ? (insightsGranted(it.meta_scopes) ? null : 'permission_missing') : 'unknown' },
    };
    if (token && c.ok) {
      try {
        // debug_token with the app token (app id|secret, server side) — expiry and validity without exposing the token
        const d = (await graph(`debug_token?input_token=${encodeURIComponent(token)}`, `${c.cfg.appId}|${c.cfg.appSecret}`)).data ?? {};
        out.tokenValid = d.is_valid === true;
        out.expiresAt = d.expires_at ? new Date(Number(d.expires_at) * 1000).toISOString() : null;   // 0 = never expires
        out.missingScopes = META_SCOPES.filter((s) => !(Array.isArray(d.scopes) ? d.scopes : []).includes(s));
        out.missingRequired = out.missingScopes.filter((s: string) => (META_SCOPES_REQUIRED as readonly string[]).includes(s));
        out.missingOptional = out.missingScopes.filter((s: string) => !(META_SCOPES_REQUIRED as readonly string[]).includes(s));
        if (out.tokenValid && Array.isArray(d.scopes)) {
          const live = [...new Set(d.scopes.map(String).filter((p: string) => /^[a-z_]{2,60}$/.test(p)))].sort() as string[];
          await db.query(`UPDATE integrations SET meta_scopes = $2 WHERE source = $1`, ['meta', live]);
          out.insights = { available: insightsGranted(live), reason: insightsGranted(live) ? null : 'permission_missing' };
        }
      } catch (e) { out.statusError = safeMetaError(e); }
    }
    // one explicit state (not configured / not connected / pending / connected / denied / expired or revoked / sync failed /
    // sync succeeded) — derived from what is above plus the recorded OAuth and sync outcomes; never a token
    const now = clock();
    // the OAuth state lives in crm (action_otps is per database), with the Meta connection
    const pendingAuth = !!(await one(atDomain(db, 'crm'), `SELECT 1 FROM action_otps WHERE action = $1 AND used_at IS NULL AND expires_at > $2 LIMIT 1`, [STATE_ACTION, now]));
    const lastOAuth = await one(db, `SELECT action FROM audit_log WHERE action = ANY($1::text[]) ORDER BY id DESC LIMIT 1`,
      [['integration.meta_oauth_connected', 'integration.meta_oauth_declined', 'integration.meta_oauth_incomplete', 'integration.meta_oauth_failed', 'integration.meta_deauthorized']]);
    const lastSync = await one(db, `SELECT after FROM audit_log WHERE action = $1 ORDER BY id DESC LIMIT 1`, [SYNC_OUTCOME]);
    const syncAt = lastSync?.after?.at ? new Date(lastSync.after.at) : null;
    out.lastSyncResult = syncAt && !Number.isNaN(syncAt.getTime())
      ? { ok: lastSync.after.ok === true, at: syncAt.toISOString(), added: Number(lastSync.after.added) || 0, complete: lastSync.after.complete === true } : null;
    out.authorizationPending = pendingAuth;
    out.state = metaConnectionState({
      configured: c.ok, hasToken: !!token, tokenValid: out.tokenValid, expiresAt: out.expiresAt, now, missingRequired: out.missingRequired,
      pendingAuthorization: pendingAuth,
      lastOAuth: lastOAuth ? (String(lastOAuth.action).replace(/^integration\.meta_(oauth_)?/, '') as any) : null,
      connectedAt: token && it.updated_at ? new Date(it.updated_at) : null,
      lastSync: out.lastSyncResult ? { ok: out.lastSyncResult.ok, at: new Date(out.lastSyncResult.at) } : null,
    });
    return ok(out);
  });

  r.post('/integrations/meta/pages/:id/remove', async (req) => {
    const a = await admin(req);
    const r2 = await db.query(`DELETE FROM meta_pages WHERE page_id = $1`, [req.params.id]);
    if (!r2.rowCount) throw notFound();
    await audit(db, a.id, 'integration.meta_page_remove', 'integration', null, undefined, { page: req.params.id });
    return ok({ ok: true });
  });

  /** «اسحب الليدز دلوقتي»: the linked Meta campaigns' leads, from Meta */
  r.post('/integrations/meta/sync', async (req) => {
    await admin(req);
    const r2 = await syncMeta(db, clock(), { deadlineMs: 20_000 });
    await db.query(`UPDATE integrations SET meta_sync_at = $1 WHERE source = 'meta'`, [clock()]);
    return ok({ added: r2.added, errors: [...new Set(r2.errors)].slice(0, 5) });
  });

  /**
   * the scheduler's knock (.github/workflows/meta-sync.yml) with the host's X-Backup-Token, or a person with leads.config:
   * pulls the linked campaigns' leads from Meta without anyone opening the app. Never returns a token or a lead.
   */
  r.post('/integrations/meta/sync/run', async (req) => {
    if (!hasBackupToken(req.headers)) await metaManager(req);
    // Meta data deletion requests left pending by a failure are retried first (independent of the sync's claim)
    const deletions = await processPendingDeletions(db, clock());
    const out = await runScheduledMetaSync(db, clock());
    const errors = (out.errors ?? []).map((e) => safeMetaError(e));
    if (deletions.failed) errors.push(`${deletions.failed} Meta data deletion request(s) still pending`);
    return ok({ ...out, errors, deletions });
  });

  /** «Verify token جديد»: the 4-digit code goes to the person's own e-mail first */
  r.post('/integrations/meta/verify-token/code', async (req) => {
    const a = await admin(req);
    return ok({ sentTo: await sendActionCode(atDomain(db, 'crm'), a, 'meta_verify_token', 'Verify token جديد لـ Meta') });
  });

  /** a new key for Value Aqar — shown this once; the old one stops */
  r.post('/integrations/valueaqar/key', async (req) => {
    const a = await admin(req);
    await ensure('valueaqar');
    const key = `va_${randomBytes(24).toString('base64url')}`;
    await db.query(`UPDATE integrations SET key_hash = $1, key_hint = $2, updated_by = $3, updated_at = $4 WHERE source = 'valueaqar'`,
      [sha(key), `…${key.slice(-4)}`, a.id, clock()]);
    await audit(db, a.id, 'integration.key', 'integration', null, undefined, { source: 'valueaqar' });
    return ok({ key });
  });

  r.patch('/integrations/:source', async (req) => {
    const a = await admin(req);
    const source = oneOf({ s: req.params.source }, 's', ['valueaqar', 'meta'] as const)!;
    await ensure(source);
    const b = obj(req.body);
    const set: Record<string, unknown> = {};
    if (b.campaignId !== undefined && source === 'meta') {
      if (b.campaignId !== null && (typeof b.campaignId !== 'string' || !isUuid(b.campaignId) || !await campaignOf(b.campaignId))) {
        throw invalid('اختار الحملة', { field: 'campaignId' });
      }
      set.campaign_id = b.campaignId;
    }
    if (b.active !== undefined) set.active = b.active === true;
    if (source === 'meta' && b.accessToken !== undefined) {
      const t = (str(b, 'accessToken', { optional: true, max: 2000 }) ?? '').trim();
      set.access_token = seal(t || null);   // encrypted at rest when SECRETS_KEY is set
      set.meta_scopes = null;               // a token pasted by hand: its permissions are read before Insights runs
    }
    if (source === 'meta' && b.newVerifyToken === true) {
      // replacing one already in use: only with the code e-mailed to whoever does it (the first one needs none)
      const cur = await row('meta');
      if (cur?.verify_token) await takeActionCode(atDomain(db, 'crm'), a, 'meta_verify_token', b.code);
      set.verify_token = randomBytes(12).toString('base64url');
    }
    const keys = Object.keys(set);
    if (keys.length) {
      await db.query(`UPDATE integrations SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')}, updated_by = $${keys.length + 2}, updated_at = $${keys.length + 3}
                       WHERE source = $1`, [source, ...keys.map((k) => set[k]), a.id, clock()]);
      await audit(db, a.id, 'integration.edit', 'integration', null, undefined, { source, fields: keys });
    }
    return ok({ ok: true });
  });

  const readRule = (b: Record<string, unknown>) => {
    const mode = oneOf(b, 'mode', ROUTE_MODES)!;
    const raw = Array.isArray(b.assignees) ? b.assignees : [];
    const ids = [...new Set(raw.filter((x): x is string => typeof x === 'string' && isUuid(x)))];
    if (!ids.length) throw invalid('اختار السيلز اللي هيستقبلوا الليدز', { field: 'assignees' });
    if (mode === 'one' && ids.length !== 1) throw invalid('في «سيلز واحد» اختار واحد بس', { field: 'assignees' });
    return { mode, ids };
  };

  /** a rule of Value Aqar: the default one, a project's or a property's (who gets its leads and how) */
  r.put('/integrations/routes', async (req) => {
    const a = await admin(req);
    const b = obj(req.body);
    const target = oneOf(b, 'target', ['default', 'project', 'property'] as const)!;
    const ext = target === 'default' ? '' : (str(b, 'externalId', { max: 80 }) ?? '').trim();
    if (target !== 'default' && !ext) throw invalid('اختار المشروع / العقار', { field: 'externalId' });
    const { mode, ids } = readRule(b);
    await checkPeople(a, ids);
    let label = (str(b, 'label', { optional: true, max: 200 }) ?? '').trim();
    let projectId: string | null = null;
    if (target === 'project') {
      const pp = await one(db, `SELECT name, project_id FROM partner_projects WHERE source = 'valueaqar' AND external_id = $1`, [ext]);
      if (!pp) throw notFound('المشروع ده مش واصل من فاليو عقار');
      label ||= pp.name; projectId = pp.project_id;
    } else if (target === 'property') {
      const u = await one(db, `SELECT data FROM partner_units WHERE source = 'valueaqar' AND external_id = $1`, [ext]);
      if (!u) throw notFound('العقار ده مش واصل من فاليو عقار');
      label ||= pick(u.data ?? {}, ['title', 'name', 'property_title', 'listing_title', 'unit_no']) || `عقار ${ext}`;
    } else label ||= 'كل الاستفسارات';
    const x = await one(db, `
      INSERT INTO lead_routes (source, target, external_id, label, mode, assignees, project_id, updated_by, updated_at)
      VALUES ('valueaqar',$1,$2,$3,$4,$5,$6,$7,$8)
      ON CONFLICT (source, target, external_id) DO UPDATE SET label = EXCLUDED.label, mode = EXCLUDED.mode, assignees = EXCLUDED.assignees,
        project_id = COALESCE(EXCLUDED.project_id, lead_routes.project_id), updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at
      RETURNING id`, [target, ext, label.slice(0, 200), mode, ids, projectId, a.id, clock()]);
    await audit(db, a.id, 'integration.route', 'lead_route', x.id, undefined, { target, ext, mode, assignees: ids.length });
    return ok({ id: x.id });
  });

  r.post('/integrations/routes/:id/remove', async (req) => {
    const a = await admin(req);
    if (!isUuid(req.params.id)) throw notFound();
    const x = await one(db, `DELETE FROM lead_routes WHERE id = $1 RETURNING target, external_id`, [req.params.id]);
    if (!x) throw notFound();
    await audit(db, a.id, 'integration.route_removed', 'lead_route', req.params.id, { target: x.target, ext: x.external_id }, undefined);
    return ok({ ok: true });
  });

  /** a campaign's distribution (its Meta form / public form leads): which salesmen and how */
  r.patch('/integrations/campaigns/:id', async (req) => {
    const a = await admin(req);
    if (!isUuid(req.params.id) || !await campaignOf(req.params.id)) throw notFound();
    const { mode, ids } = readRule(obj(req.body));
    await checkPeople(a, ids);
    await db.query(`UPDATE lead_campaigns SET assign_mode = $2, form_assignees = $3 WHERE id = $1`, [req.params.id, mode, ids]);
    await audit(db, a.id, 'integration.campaign_route', 'lead_campaign', req.params.id, undefined, { mode, assignees: ids.length });
    return ok({ ok: true });
  });

  /** a campaign ↔ a Meta lead form */
  r.patch('/integrations/meta/forms', async (req) => {
    const a = await admin(req);
    const b = obj(req.body);
    if (typeof b.campaignId !== 'string' || !isUuid(b.campaignId)) throw invalid('اختار الحملة', { field: 'campaignId' });
    const form = (str(b, 'formId', { optional: true, max: 40 }) ?? '').replace(/\D/g, '');
    await db.query(`UPDATE lead_campaigns SET meta_form_id = NULL WHERE meta_form_id = $1 AND id <> $2`, [form || null, b.campaignId]);
    await db.query(`UPDATE lead_campaigns SET meta_form_id = $2 WHERE id = $1`, [b.campaignId, form || null]);
    await audit(db, a.id, 'integration.meta_form', 'lead_campaign', b.campaignId, undefined, { form });
    return ok({ ok: true });
  });

  // ------------------------------------------------------------------ «المشاريع الواردة»: adopt / ignore
  /**
   * A unit number not used by ANOTHER unit of the project (ex_inventory_unit is unique per project). Value Aqar may send
   * the same number on two floors (2026-12-14, PALM SQUARE: «ROOM 32» on the 2nd and the 3rd — 32 such pairs made the
   * adoption fail with «Duplicate record»): the second one gets its floor, then its Value Aqar code, then its id.
   */
  async function freeUnitNo(q: Q, projectId: string, base: string, d: any, externalId: string, selfId: string | null): Promise<string> {
    const taken = async (no: string) => !!(await one(q, `SELECT 1 FROM ex_inventory WHERE project_id = $1 AND lower(trim(unit_no)) = lower(trim($2))
        AND id IS DISTINCT FROM $3::uuid`, [projectId, no, selfId]));
    const extra = [pick(d, ['floor', 'floor_no', 'level']), pick(d, ['code', 'listing_no']), String(externalId).slice(0, 8)].filter(Boolean);
    for (const no of [base, ...extra.map((x) => `${base} - ${x}`.slice(0, 60))]) if (!(await taken(no))) return no;
    return `${base} - ${externalId}`.slice(0, 60);
  }

  /** units of an adopted project → its inventory (new ones added, changed ones updated, deleted ones switched off) */
  async function syncUnits(q: Q, pp: any) {
    if (!pp.project_id) return 0;
    const units = (await q.query(`SELECT * FROM partner_units WHERE source = $1 AND external_project_id = $2`, [pp.source, pp.external_id])).rows;
    const twoWay = await vaTwoWayInstalled(q);
    if (twoWay) await fromValueAqar(q);
    let n = 0;
    for (const u of units) {
      const d = u.data ?? {};
      const unitNo = vaUnitNo(d, `${u.external_id}`);
      const area = numOf(pick(d, ['area_m2', 'area', 'size', 'bua', 'gross_area', 'built_up_area']));
      const net = numOf(pick(d, ['net_area_m2', 'net_area']));
      const price = numOf(pick(d, ['unit_price', 'price', 'total_price']));
      const meter = numOf(pick(d, ['meter_price', 'price_per_meter', 'price_per_m2']));
      const ref = `${pp.source}:${u.external_id}`;
      const vals = [unitNo, pick(d, ['unit_type', 'type', 'property_type', 'category']).slice(0, 60), pick(d, ['floor', 'floor_no', 'level']).slice(0, 60),
        net, area, meter, price, pick(d, ['activity', 'usage']).slice(0, 200),
        // 116: reserved / sold on Value Aqar stays on, marked «محجوزة / مباعة على فاليو عقار» (before 116: switched off)
        !u.deleted && !(twoWay ? /^(hidden|inactive|unavailable)$/i : /^(sold|reserved|hidden|inactive)$/i).test(pick(d, ['status', 'availability']))];
      let old = await one(q, `SELECT id FROM ex_inventory WHERE external_ref = $1`, [ref]);
      // a unit added here and sent to Value Aqar comes back with this id: link it, never a second one
      if (!old && twoWay && typeof d.valunivo_id === 'string' && isUuid(d.valunivo_id)) {
        old = await one(q, `UPDATE ex_inventory SET external_ref = $2 WHERE id = $1 AND project_id = $3 AND external_ref IS NULL RETURNING id`, [d.valunivo_id, ref, pp.project_id]);
      }
      if (old && twoWay) await q.query(`UPDATE ex_inventory SET external_state = $2 WHERE id = $1`, [old.id, vaStateOf(d)]);
      if (old) {
        vals[0] = await freeUnitNo(q, pp.project_id, unitNo, d, u.external_id, old.id);
        await q.query(`UPDATE ex_inventory SET unit_no = $2, unit_type = $3, floor = $4, net_area_m2 = $5, area_m2 = $6, meter_price = $7, unit_price = $8,
                         activity = $9, active = $10 WHERE id = $1`, [old.id, ...vals]);
      } else if (!u.deleted) {
        // the same unit number typed by hand already → link it instead of a second one
        const same = await one(q, `SELECT id FROM ex_inventory WHERE project_id = $1 AND lower(trim(unit_no)) = lower(trim($2)) AND external_ref IS NULL`, [pp.project_id, unitNo]);
        if (same) await q.query(`UPDATE ex_inventory SET external_ref = $2 WHERE id = $1`, [same.id, ref]);
        else {
          vals[0] = await freeUnitNo(q, pp.project_id, unitNo, d, u.external_id, null);
          const x = await one(q, `INSERT INTO ex_inventory (project_id, unit_no, unit_type, floor, net_area_m2, area_m2, meter_price, unit_price, activity, active, notes, external_ref)
              VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'من فاليو عقار',$11) RETURNING id`, [pp.project_id, ...vals, ref]);
          if (twoWay) await q.query(`UPDATE ex_inventory SET external_state = $2 WHERE id = $1`, [x.id, vaStateOf(d)]);
        }
      }
      n++;
    }
    return n;
  }

  r.post('/integrations/projects/:id/adopt', async (req) => {
    const a = await admin(req);
    if (!canSetup(a)) throw forbidden('اعتماد المشاريع للمدير العام والمحاسب');
    if (!isUuid(req.params.id)) throw notFound();
    const b = obj(req.body);
    const as = oneOf(b, 'as', ['marketing', 'exclusive'] as const)!;
    const out = await db.tx(async (q) => {
      const pp = await one(q, `SELECT * FROM partner_projects WHERE id = $1 FOR UPDATE`, [req.params.id]);
      if (!pp || pp.status === 'deleted') throw notFound();
      let pid: string | null = typeof b.projectId === 'string' && isUuid(b.projectId) ? b.projectId : null;
      if (pid) {
        if (!await one(q, `SELECT 1 FROM commission_projects WHERE id = $1`, [pid])) throw notFound('المشروع مش موجود');
      } else {
        const name = (pp.name || `مشروع ${pp.external_id}`).slice(0, 120);
        const same = await one(q, `SELECT id FROM commission_projects WHERE lower(trim(name)) = lower(trim($1))`, [name]);
        if (same) pid = same.id;
        else {
          const dev = await resolveDeveloper(q, a, { developerName: pp.developer || 'فاليو عقار' });
          // the office's usual percentages — editable later from the project
          const p = as === 'marketing'
            ? await one(q, `INSERT INTO commission_projects (name, total_pct, sales_pct, manager_pct, company_pct, created_by, kind, marketing_pct, developer_id)
                VALUES ($1,3,0.2,0.1,2.7,$2,'marketing',0,$3) RETURNING id`, [name, a.id, dev?.id ?? null])
            : await one(q, `INSERT INTO commission_projects (name, total_pct, sales_pct, manager_pct, company_pct, created_by, kind,
                owner_name, owner_phone, contract_pct, installment_pct, marketing_pct, developer_id)
                VALUES ($1,5,0.2,0.1,4.7,$2,'exclusive',$3,$4,3,0.5,0,$5) RETURNING id`,
              [name, a.id, (dev?.owner_name || dev?.name || 'فاليو عقار').slice(0, 120), (dev?.phone || '-').slice(0, 30), dev?.id ?? null]);
          pid = p.id;
        }
      }
      await q.query(`UPDATE partner_projects SET status = 'adopted', project_id = $2, adopted_by = $3, updated_at = $4 WHERE id = $1`, [pp.id, pid, a.id, clock()]);
      if (await vaTwoWayInstalled(q)) await fromValueAqar(q);
      const units = await syncUnits(q, { ...pp, project_id: pid });
      await audit(q, a.id, 'integration.adopt', 'partner_project', pp.id, undefined, { as, projectId: pid, units });
      return { projectId: pid, units };
    });
    return ok(out);
  });

  r.post('/integrations/projects/:id/ignore', async (req) => {
    const a = await admin(req);
    if (!isUuid(req.params.id)) throw notFound();
    const b = obj(req.body);
    const back = b.undo === true;
    await db.query(`UPDATE partner_projects SET status = $2, updated_at = $3 WHERE id = $1 AND status IN ('new','ignored')`, [req.params.id, back ? 'new' : 'ignored', clock()]);
    await audit(db, a.id, 'integration.ignore', 'partner_project', req.params.id, undefined, { undo: back });
    return ok({ ok: true });
  });

  // ------------------------------------------------------------------ Value Aqar's webhooks (Supabase «Database Webhooks»)
  /** one number at a time (a new lead and its first WhatsApp message may arrive together): no two leads for one client */
  // split: the lead's database (an advisory lock names no table — without the pin it would be core's)
  const lockPhone = async (q: Q, phone: string) => { await pinTo(q, 'crm'); return q.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`valueaqar:${phoneNorm(phone)}`]); };

  /**
   * Every lead of Value Aqar (new or repeated) is told to the managers (owner / general manager / sales manager /
   * administrative officer) with who has it. One already alerted by «ليد مستني» (nobody online) is not told twice.
   */
  async function tellManagers(q: Q, l: any, title: string, now: Date, key: string, isNew = true) {
    const who = l.assigned_to ? (await one(q, `SELECT full_name FROM employees WHERE id = $1`, [l.assigned_to]))?.full_name : null;
    const waited = isNew && !l.assigned_to ? new Set(await holdersOf(q, 'leads.waiting_alert')) : new Set<string>();
    for (const to of await duplicateWatchers(q)) {
      if (waited.has(to) || to === l.assigned_to) continue;
      await notify(q, { to, type: 'valueaqar_lead', title, body: who ? `مع ${who}` : 'لسه متوزعش', entity: 'lead', entityId: l.id, dedupeKey: key });
    }
  }

  /**
   * The same number again from Value Aqar: no second lead. Its new details become a comment on the lead it already has
   * (stage, follow-up date and the salesman's figures unchanged: an automatic note by nobody), its salesman is told, and
   * the managers are told. The same details twice within 10 minutes (a form sent twice) are written once.
   */
  async function repeatComment(q: Q, dup: any, x: NewLead, now: Date) {
    const comment = `طلب جديد من فاليو عقار${x.fullName && x.fullName !== dup.full_name ? ` (${x.fullName})` : ''}: ${x.notes || 'من غير تفاصيل'}`.slice(0, 2000);
    const same = await one(q, `SELECT id FROM lead_actions WHERE lead_id = $1 AND auto AND by_id IS NULL AND comment = $2 AND created_at > $3::timestamptz - interval '10 minutes'`,
      [dup.id, comment, now]);
    if (same) return { lead: dup.id, duplicate: true, repeat: 'same' };
    const a = await one(q, `INSERT INTO lead_actions (lead_id, stage, comment, auto, by_id, created_at) VALUES ($1,$2,$3,true,NULL,$4) RETURNING id`,
      [dup.id, dup.stage, comment, now]);
    await q.query(`UPDATE leads SET last_comment = $2, updated_at = $3 WHERE id = $1`, [dup.id, comment.slice(0, 300), now]);
    if (dup.assigned_to && dup.assigned_status === 'active') {
      await notify(q, { to: dup.assigned_to, type: 'lead_repeat', title: `العميل ${dup.full_name} رجع بطلب جديد من فاليو عقار`, body: (x.notes || '').slice(0, 120),
        entity: 'lead', entityId: dup.id, dedupeKey: `lead:action:${a.id}` });
    }
    // the lead and its first WhatsApp message arrive together: the managers were just told about this client
    if (new Date(dup.created_at).getTime() < now.getTime() - 10 * 60_000) {
      await tellManagers(q, { ...dup, assigned_to: dup.assigned_status === 'active' ? dup.assigned_to : null },
        `ليد متكرر من فاليو عقار: ${dup.full_name}`, now, `va:repeat:${a.id}`, false);
    }
    return { lead: dup.id, duplicate: true, comment: a.id };
  }

  /**
   * 116: what the office did here to Value Aqar's items (reservations, contracts, cancellations, deals and withdrawals of
   * imported listings, edits, units added to adopted projects), after Value Aqar's last one. Value Aqar asks every minute.
   */
  r.get('/public/hooks/valueaqar/changes', async (req) => {
    const key = String(req.headers['x-value-key'] ?? '').trim() || String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '').trim();
    const after = Math.max(0, Math.floor(Number(req.query.get('after') ?? 0)) || 0);
    const bell = await valueAqarBell();   // read before the database, so a change made meanwhile rings after it
    if (key && valueAqarStillNothing(sha(key), after, bell, clock())) return ok({ changes: [], more: false });
    const it = await row('valueaqar');
    if (!it?.key_hash || !key || sha(key) !== it.key_hash) throw new AppError('unauthenticated', 'Wrong key');
    if (!it.active || !(await vaTwoWayInstalled(db))) return ok({ changes: [], more: false });
    const limit = Math.min(500, Math.max(1, Math.floor(Number(req.query.get('limit') ?? 200)) || 200));
    const rows = (await db.query(`SELECT id, ref, kind, state, data, at FROM partner_changes WHERE source = 'valueaqar' AND id > $1 ORDER BY id LIMIT $2`,
      [after, limit + 1])).rows;
    valueAqarAnswered(it.key_hash, after, bell, !rows.length, clock());
    return ok({ changes: rows.slice(0, limit).map((x) => ({ id: Number(x.id), ref: x.ref, kind: x.kind, state: x.state, data: x.data ?? {}, at: iso(x.at) })),
      more: rows.length > limit });
  });

  r.post('/public/hooks/valueaqar', async (req) => {
    const key = String(req.headers['x-value-key'] ?? '').trim() || String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '').trim();
    const it = await row('valueaqar');
    if (!it?.key_hash || !key || sha(key) !== it.key_hash) throw new AppError('unauthenticated', 'Wrong key');
    if (!it.active) return ok({ ok: true, skipped: 'off' });
    const b = obj(req.body);
    const type = String(b.type ?? 'INSERT').toUpperCase();
    const table = String(b.table ?? b.kind ?? '').toLowerCase();
    const rec: Record<string, any> = (b.record && typeof b.record === 'object' ? b.record : b.old_record && typeof b.old_record === 'object' ? b.old_record : b) as any;
    const now = clock();
    const extId = String(rec.id ?? rec.uuid ?? rec.external_id ?? '').slice(0, 80);
    try {
      let result: Record<string, unknown> = {};
      if (/^wa_messages$|whatsapp/.test(table)) {
        // a WhatsApp message of Value Aqar's business number → the client's lead, «واتساب» tab (a new client: a new lead)
        if (type !== 'INSERT') return ok({ ok: true, skipped: type.toLowerCase() });
        const body = String(rec.body ?? rec.text ?? '').trim().slice(0, 4000);
        const direction = String(rec.direction ?? 'in') === 'out' ? 'out' : 'in';
        const sender = ['customer', 'bot', 'staff'].includes(String(rec.sender)) ? String(rec.sender) : direction === 'in' ? 'customer' : 'staff';
        const phone = pick(rec, PHONE);
        if (!body) return ok({ ok: true, skipped: 'empty' });
        if (String(rec.sender) === 'owner') return ok({ ok: true, skipped: 'owner' });   // a listing owner's chat stays on Value Aqar
        if (phoneNorm(phone).length < 7) throw invalid('رقم الموبايل ناقص', { field: 'phone' });
        const msgId = String(rec.wa_message_id ?? rec.external_id ?? '').trim().slice(0, 200) || null;
        const fullName = pick(rec, NAME) || 'عميل واتساب فاليو عقار';
        const x = readLead({ fullName, phone, notes: `أول رسالة واتساب على فاليو عقار: ${body}`.slice(0, 1900), kind: 'fresh' });
        const ch = await one(db, `SELECT id FROM lead_channels WHERE name = 'فاليو عقار' AND active`);
        if (ch) x.channelId = ch.id;
        const rule = await valueAqarRoute(db, '', '');
        result = await db.tx(async (q) => {
          await lockPhone(q, x.phone);
          if (msgId && await one(q, `SELECT 1 FROM lead_whatsapp WHERE external_id = $1`, [msgId])) return { duplicate: true };
          let lead = await findDuplicate(q, [x.phone]);
          let created = false;
          if (!lead) {
            // our bot / team writing to someone who never wrote: not a lead
            if (direction === 'out') return { skipped: 'no lead' };
            lead = await deliverLead(q, x, (rule?.mode ?? 'online') as RouteMode, rule?.assignees ?? [], now, 'واتساب فاليو عقار', rule?.label || '');
            lead = await one(q, `SELECT * FROM leads WHERE id = $1`, [lead.id]);
            created = true;
            await tellManagers(q, lead, `ليد جديد من واتساب فاليو عقار: ${lead.full_name}`, now, `va:new:${lead.id}`);
          }
          await q.query(`INSERT INTO lead_whatsapp (lead_id, direction, body, by_id, created_at, external_id, sender) VALUES ($1,$2,$3,NULL,$4,$5,$6)`,
            [lead.id, direction, body, now, msgId, sender]);
          if (direction === 'in' && !created && lead.assigned_to) {
            // one ring per lead every 10 minutes, however many messages the client sends in a row
            await notify(q, { to: lead.assigned_to, type: 'lead_whatsapp_in', title: `رسالة واتساب من ${lead.full_name}`, body: body.slice(0, 120),
              entity: 'lead', entityId: lead.id, dedupeKey: `lead:${lead.id}:wa:${Math.floor(now.getTime() / 600_000)}` });
          }
          return { lead: lead.id, whatsapp: true, created };
        });
      } else if (/inquir|lead|request|contact|message/.test(table) || (!table && pick(rec, PHONE))) {
        if (type !== 'INSERT') return ok({ ok: true, skipped: type.toLowerCase() });   // a lead is sent once, when it is made
        const fullName = pick(rec, NAME) || 'عميل فاليو عقار';
        const phone = pick(rec, PHONE);
        if (phoneNorm(phone).length < 7) throw invalid('رقم الموبايل ناقص', { field: 'phone' });
        const pname = pick(rec, PROJECT_NAME);
        const notes = [pick(rec, MSG), pname ? `المشروع على فاليو عقار: ${pname}` : '', pick(rec, ['unit', 'unit_no', 'property_title', 'listing_title'])]
          .filter(Boolean).join(' — ').slice(0, 1900);
        const x = readLead({ fullName, phone, email: pick(rec, EMAIL), notes, kind: 'fresh' });
        // a direct channel: «فاليو عقار» (no campaign); the project: the adopted one it came from, else the rule's
        const fromProject = pick(rec, ['project_id', 'compound_id', 'listing_project_id']).slice(0, 80);
        const fromProperty = pick(rec, ['property_id', 'unit_id', 'listing_id', 'ad_id']).slice(0, 80);
        const adopted = fromProject ? await one(db, `SELECT project_id FROM partner_projects WHERE source = 'valueaqar' AND external_id = $1 AND status = 'adopted'`, [fromProject]) : null;
        if (adopted?.project_id) x.projectId = adopted.project_id;
        const ch = await one(db, `SELECT id FROM lead_channels WHERE name = 'فاليو عقار' AND active`);
        if (ch && !x.channelId) x.channelId = ch.id;
        const rule = await valueAqarRoute(db, fromProperty, fromProject);
        if (!x.projectId && rule?.project_id && await one(db, `SELECT 1 FROM commission_projects WHERE id = $1`, [rule.project_id])) x.projectId = rule.project_id;
        result = await db.tx(async (q) => {
          await lockPhone(q, x.phone);
          const dup = await findDuplicate(q, [x.phone]);
          if (dup) return repeatComment(q, dup, x, now);
          const lead = await deliverLead(q, x, (rule?.mode ?? 'online') as RouteMode, rule?.assignees ?? [], now, 'فاليو عقار', pname || rule?.label || '');
          const l = await one(q, `SELECT l.*, e.full_name AS assigned_name FROM leads l LEFT JOIN employees e ON e.id = l.assigned_to WHERE l.id = $1`, [lead.id]);
          await tellManagers(q, l, `ليد جديد من فاليو عقار: ${l.full_name}`, now, `va:new:${l.id}`);
          return { lead: l.id, duplicate: false };
        });
      } else if (/unit|propert|listing|inventory/.test(table)) {
        if (!extId) throw invalid('الوحدة من غير id', { field: 'id' });
        const projectExt = String(rec.project_id ?? rec.compound_id ?? rec.projectId ?? '').slice(0, 80);
        await db.tx(async (q) => {
          const twoWay = await vaTwoWayInstalled(q);
          if (twoWay) await fromValueAqar(q);
          const before = twoWay ? await one(q, `SELECT data FROM partner_units WHERE source = 'valueaqar' AND external_id = $1`, [extId]) : null;
          await q.query(`INSERT INTO partner_units (source, external_id, external_project_id, data, deleted, received_at, updated_at)
              VALUES ('valueaqar',$1,$2,$3,$4,$5,$5)
              ON CONFLICT (source, external_id) DO UPDATE SET
                external_project_id = CASE WHEN EXCLUDED.deleted AND EXCLUDED.external_project_id = '' THEN partner_units.external_project_id ELSE EXCLUDED.external_project_id END,
                data = CASE WHEN EXCLUDED.deleted THEN partner_units.data ELSE EXCLUDED.data END,
                deleted = EXCLUDED.deleted, updated_at = EXCLUDED.updated_at`, [extId, projectExt, JSON.stringify(rec), type === 'DELETE', now]);
          // an imported resale / rental listing (112) follows its property while it is still offered: removed there → withdrawn here
          if (type === 'DELETE' && await vaImportInstalled(q)) {
            const l = await one(q, `UPDATE brokerage_listings SET status = 'withdrawn', updated_at = $2 WHERE external_ref = $1 AND status = 'available' RETURNING id`,
              [`valueaqar:${extId}`, now]);
            if (l) await audit(q, null, 'integration.listing_withdrawn', 'brokerage_listing', l.id, undefined, { ref: `valueaqar:${extId}` });
          }
          // 116: an imported resale / rental listing follows what changed on Value Aqar (its own edits here stay) and its state there
          if (type !== 'DELETE' && twoWay && await vaImportInstalled(q) && await vaListingStateInstalled(q)) {
            const l = await one(q, `SELECT id, kind FROM brokerage_listings WHERE external_ref = $1 AND status IN ('available', 'pending') FOR UPDATE`, [`valueaqar:${extId}`]);
            if (l) {
              const nw = vaListingDraft(rec, extId, l.kind), od = before ? vaListingDraft(before.data ?? {}, extId, l.kind) : null;
              const set: string[] = []; const vals: unknown[] = [l.id];
              const put = (col: string, v: unknown) => { vals.push(v); set.push(`${col} = $${vals.length}`); };
              if (nw.title && nw.title !== od?.title) put('title', nw.title);
              if (nw.price != null && nw.price !== od?.price) put('price_egp', nw.price);
              if (nw.area != null && nw.area !== od?.area) put('area_m2', nw.area);
              if (nw.description && nw.description !== od?.description) put('description', nw.description);
              put('external_state', vaStateOf(rec));
              put('updated_at', now);
              await q.query(`UPDATE brokerage_listings SET ${set.join(', ')} WHERE id = $1`, vals);
            }
          }
          const u = await one(q, `SELECT external_project_id FROM partner_units WHERE source = 'valueaqar' AND external_id = $1`, [extId]);
          const pp = await one(q, `SELECT * FROM partner_projects WHERE source = 'valueaqar' AND external_id = $1 AND status = 'adopted'`, [u?.external_project_id ?? projectExt]);
          if (pp) await syncUnits(q, pp);
        });
        result = { unit: extId, autoImported: await autoImport(Date.now() + 12_000).catch(() => 0) };
      } else if (/project|compound|development/.test(table)) {
        if (!extId) throw invalid('المشروع من غير id', { field: 'id' });
        await db.tx(async (q) => {
          const twoWay = await vaTwoWayInstalled(q);
          if (twoWay) await fromValueAqar(q);
          await q.query(`INSERT INTO partner_projects (source, external_id, name, developer, location, data, status, received_at, updated_at)
              VALUES ('valueaqar',$1,$2,$3,$4,$5,$6,$7,$7)
              ON CONFLICT (source, external_id) DO UPDATE SET name = EXCLUDED.name, developer = EXCLUDED.developer, location = EXCLUDED.location,
                data = EXCLUDED.data, updated_at = EXCLUDED.updated_at,
                status = CASE WHEN $6 = 'deleted' THEN 'deleted' WHEN partner_projects.status = 'deleted' THEN 'new' ELSE partner_projects.status END`,
            [extId, pick(rec, ['name', 'title', 'project_name', 'name_ar']).slice(0, 160), pick(rec, ['developer', 'developer_name', 'company', 'developer_title']).slice(0, 160),
             pick(rec, ['location', 'city', 'area', 'address', 'region']).slice(0, 160), JSON.stringify(rec), type === 'DELETE' ? 'deleted' : 'new', now]);
          const nm = pick(rec, ['name', 'title', 'project_name', 'name_ar']).trim().slice(0, 120);
          if (twoWay && type !== 'DELETE' && nm.length >= 2) {
            await q.query(`UPDATE commission_projects c SET name = $2 FROM partner_projects pp
                WHERE pp.source = 'valueaqar' AND pp.external_id = $1 AND pp.status = 'adopted' AND c.id = pp.project_id AND c.name <> $2
                  AND NOT EXISTS (SELECT 1 FROM commission_projects o WHERE o.id <> c.id AND lower(trim(o.name)) = lower(trim($2)))`, [extId, nm]);
          }
        });
        result = { project: extId };
      } else {
        return ok({ ok: true, skipped: `table ${table || '?'}` });
      }
      await db.query(`UPDATE integrations SET last_at = $1, last_error = '' WHERE source = 'valueaqar'`, [now]);
      return ok({ ok: true, ...result });
    } catch (e: any) {
      await noteError('valueaqar', e?.message ?? String(e));
      throw e;
    }
  });

  // ------------------------------------------------------------------ Meta lead ads
  /** Meta checks the webhook once: it sends the verify token and wants the challenge back */
  r.get('/public/hooks/meta', async (req) => {
    const it = await row('meta');
    const mode = req.query.get('hub.mode'), token = req.query.get('hub.verify_token'), ch = req.query.get('hub.challenge') ?? '';
    if (mode !== 'subscribe' || !it?.verify_token || token !== it.verify_token) throw forbidden('Wrong verify token');
    return { binary: Buffer.from(ch.replace(/[^\w-]/g, '')), contentType: 'text/plain' };
  });

  r.post('/public/hooks/meta', async (req) => {
    // VA-09: Meta signs every delivery with the app secret (X-Hub-Signature-256 = sha256=HMAC(raw body)). Once the apps'
    // secrets are configured (META_APP_SECRETS, comma-separated, one per Meta app) an unsigned / wrongly signed call is refused.
    if (!metaSignatureOk(req.raw, req.headers['x-hub-signature-256'])) {
      // production with no META_APP_SECRETS: refused (fail closed) — and said on the integrations page, so a missing key
      // is seen at once instead of leads silently not arriving
      if (!metaAppSecrets().length) await noteError('meta', 'META_APP_SECRETS مش متسجل على السيرفر — leads Meta بتترفض لحد ما يتسجل');
      throw new AppError('unauthenticated', 'Bad signature');
    }
    const it = await row('meta');
    const officeOn = !!it?.active && (!!it.access_token || !!(await one(db, `SELECT 1 FROM meta_pages LIMIT 1`)));
    // 122: a marketing company's own pages deliver here too (one app, one webhook) — read with that company's page token
    const companiesOn = await agencyInstalled(db) && !!(await one(db, `SELECT 1 FROM meta_assets a JOIN meta_connections c ON c.id = a.connection_id
        WHERE a.kind = 'page' AND a.leadgen_subscribed AND c.status = 'active' LIMIT 1`));
    if (!officeOn && !companiesOn) return ok({ ok: true, skipped: 'off' });
    const b = obj(req.body);
    const now = clock();
    let added = 0;
    for (const entry of Array.isArray(b.entry) ? b.entry : []) {
      const pageId = /^[0-9]{3,30}$/.test(String(entry?.id ?? '')) ? String(entry.id) : null;
      // the page the lead came on: the office's page token (several pages, 081) / the office's, else the token of a company
      // that holds the page (its client granted it access) — tried in turn until one reads the lead
      const tokens: string[] = [];
      if (officeOn) { const t = await pageToken(db, pageId); if (t) tokens.push(t); }
      if (pageId && companiesOn) tokens.push(...await companyPageTokens(db, pageId));
      for (const change of Array.isArray(entry?.changes) ? entry.changes : []) {
        if (change?.field !== 'leadgen') continue;
        const leadgen = String(change.value?.leadgen_id ?? '').replace(/\D/g, '');
        if (!leadgen) continue;
        try {
          if (!tokens.length) throw new Error('no token for this page');
          // the lead itself is read back from Meta (a forged id just fails here); only the chosen Meta campaigns come in
          let g: any = null; let last: unknown = null;
          for (const token of tokens) { try { g = await graph(`${leadgen}?fields=${LEAD_FIELDS}`, token); break; } catch (e) { last = e; } }
          if (!g) throw last ?? new Error('the lead could not be read');
          if (await takeMetaLead(db, g, now, { source: 'meta_webhook', pageId }) === 'added') added++;
        } catch (e: any) {
          await noteError('meta', safeMetaError(e));
        }
      }
    }
    await db.query(`UPDATE integrations SET last_at = $1 WHERE source = 'meta'`, [now]);
    return ok({ ok: true, added });
  });
};

