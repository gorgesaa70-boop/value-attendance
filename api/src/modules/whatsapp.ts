import { createHash, timingSafeEqual } from 'node:crypto';
import { ok, type Module } from '../ctx.ts';
import { hasColumn, hasTable, one, type Db, type Q } from '../db.ts';
import { AppError, forbidden, invalid, notFound } from '../http/errors.ts';
import { isUuid, obj, oneOf, str } from '../http/validate.ts';
import type { Req } from '../http/router.ts';
import { audit, authenticate, has, type Actor } from '../auth/context.ts';
import { isProductionRuntime, metaAppSecrets, metaSignatureOk } from '../lib/meta-signature.ts';
import { graphBase, isPermissionError, metaFetch, safeMetaError } from '../lib/meta-oauth.ts';
import { seal, secretsKeyConfigured, unseal } from '../lib/secretbox.ts';
import { MAX_BYTES, chatFileAccepted, contentMatches, storeFile } from '../lib/files.ts';
import { pinTo, splitMark } from '../split/outbox.ts';
import { jobsInstalled, markDue } from '../split/jobs.ts';
import { anyLeads, assignable, canSee, canWork, findDuplicate, phoneNorm, ref, type NewLead } from './leads.ts';
import { deliverLead, ROUTE_MODES, type RouteMode } from './lead_routing.ts';
import { holdersOf, notify } from './notify.ts';

/**
 * WhatsApp Business Cloud API → leads (db/migrations/132_whatsapp_cloud.sql).
 *  - POST /public/whatsapp/webhook: Meta's signed deliveries are kept in whatsapp_events first (each message id once),
 *    answered 200, and worked right away within a short budget; what is left or failed is retried by the minute
 *    heartbeat with growing waits, and after MAX_TRIES it is a dead letter (shown on the settings, re-runnable).
 *  - several business numbers: the number that received the message (phone_number_id) says whose it is.
 *  - a client = one lead (the app's rule: one phone number, one lead), one conversation per business number.
 *  - Click-to-WhatsApp: the ad → its Meta campaign → the campaign of ours linked to it (lead_campaigns.meta_campaign_ids).
 *    No match: what Meta sent is kept and the campaign stays empty — none is ever created or guessed.
 *  - the lead's salesman answers from its «واتساب» tab while Meta's 24 hours from the client's last message are open.
 */
const MAX_TRIES = 8;
const CLAIM_MIN = 2;
const META_ID = /^[0-9]{3,30}$/;
const iso = (d: unknown) => (d ? new Date(d as string).toISOString() : null);
const after = (now: Date, min: number) => new Date(now.getTime() + min * 60_000);
const backoff = (tries: number) => Math.min(2 ** tries, 360);
const text = (v: unknown, max: number) => (typeof v === 'string' || typeof v === 'number' ? String(v).replace(/\u0000/g, '').trim().slice(0, max) : '');
const orNull = (v: unknown, max: number) => text(v, max) || null;
const metaId = (v: unknown) => (META_ID.test(String(v ?? '')) ? String(v) : null);

let installedIn = new WeakSet<object>();
export async function whatsappInstalled(q: Q): Promise<boolean> {
  if (installedIn.has(q)) return true;
  const yes = await hasTable(q, 'whatsapp_numbers');
  if (yes) installedIn.add(q);
  return yes;
}

/** the app secrets a delivery may be signed with: WhatsApp's own, or any of the Meta apps already configured */
const secretEnv = () => ({ ...process.env, META_APP_SECRETS: [process.env.WHATSAPP_APP_SECRET ?? '', ...metaAppSecrets()].filter(Boolean).join(',') });
const sameText = (a: string, b: string) => timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());
const tokenOf = (n: any) => unseal(n?.access_token) || process.env.WHATSAPP_ACCESS_TOKEN || null;
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

// ------------------------------------------------------------------ reading what Meta sent (pure)
const FILE_TYPES = ['image', 'audio', 'voice', 'video', 'document', 'sticker'];
const LABEL: Record<string, string> = { image: '📷 صورة', audio: '🎤 رسالة صوتية', voice: '🎤 رسالة صوتية', video: '🎬 فيديو', document: '📄 ملف',
  sticker: 'ملصق', location: '📍 موقع', contacts: '👤 جهة اتصال' };

export interface WaMessage { id: string; type: string; body: string; at: Date; waId: string; userId: string | null; name: string;
  media: { id: string; mime: string; name: string; sha256: string } | null; extra: Record<string, unknown> | null; referral: Record<string, unknown> | null }

/** one message of a delivery, whatever its type (an unknown type is kept as such, never dropped) */
export function readMessage(p: any, now: Date): WaMessage {
  const m = p?.message ?? {}, c = p?.contact ?? {};
  const type = text(m.type, 40) || 'unknown';
  const part = m[type] && typeof m[type] === 'object' ? m[type] : {};
  let body = '', extra: Record<string, unknown> | null = null;
  if (type === 'text') body = text(m.text?.body, 4000);
  else if (type === 'button') body = text(m.button?.text, 4000);
  else if (type === 'interactive') {
    body = text(m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title, 4000) || 'رد على رسالة تفاعلية';
    extra = { interactive: m.interactive };
  } else if (type === 'reaction') body = text(m.reaction?.emoji, 40);
  else if (type === 'location') {
    const lat = Number(part.latitude), lng = Number(part.longitude);
    extra = { location: { lat: Number.isFinite(lat) ? lat : null, lng: Number.isFinite(lng) ? lng : null, name: text(part.name, 300), address: text(part.address, 500) } };
    body = [LABEL.location, text(part.name, 300), text(part.address, 500)].filter(Boolean).join(' — ');
  } else if (type === 'contacts') {
    const list = (Array.isArray(m.contacts) ? m.contacts : []).slice(0, 20).map((x: any) => ({ name: text(x?.name?.formatted_name, 120),
      phones: (Array.isArray(x?.phones) ? x.phones : []).slice(0, 5).map((y: any) => text(y?.phone ?? y?.wa_id, 40)).filter(Boolean) }));
    extra = { contacts: list };
    body = [LABEL.contacts, ...list.map((x: any) => `${x.name} ${x.phones.join(' / ')}`.trim())].join(' — ').slice(0, 4000);
  } else if (FILE_TYPES.includes(type)) body = text(part.caption, 4000) || [LABEL[type], text(part.filename, 160)].filter(Boolean).join(' — ');
  if (!body) body = 'رسالة من نوع واتساب مش بيوصّله';
  const sec = Number(m.timestamp);
  // a missing / future time is the time it arrived
  const at = Number.isFinite(sec) && sec > 1_000_000_000 && sec * 1000 <= now.getTime() ? new Date(sec * 1000) : now;
  return {
    id: text(m.id, 200), type, body, at, extra,
    waId: String(m.from ?? c.wa_id ?? '').replace(/\D/g, '').slice(0, 20),
    userId: orNull(m.from_user_id ?? c.user_id, 200), name: text(c.profile?.name, 120),
    media: FILE_TYPES.includes(type) && part.id ? { id: text(part.id, 200), mime: text(part.mime_type, 120).split(';')[0].trim().toLowerCase(),
      name: text(part.filename, 160), sha256: text(part.sha256, 100) } : null,
    referral: m.referral && typeof m.referral === 'object' ? m.referral : null,
  };
}

/** Facebook or Instagram, only when the ad's link says it (fb.me is used by both: «meta») */
export function platformOf(url: unknown): 'facebook' | 'instagram' | 'meta' {
  let host = '';
  try { host = new URL(String(url ?? '')).hostname.toLowerCase(); } catch { return 'meta'; }
  if (/(^|\.)(instagram\.com|instagr\.am)$/.test(host)) return 'instagram';
  if (/(^|\.)(facebook\.com|fb\.com)$/.test(host)) return 'facebook';
  return 'meta';
}

// ------------------------------------------------------------------ the ad → our campaign
interface Ad { platform: 'facebook' | 'instagram' | 'meta'; adId: string | null; adsetId: string | null; metaCampaignId: string | null; campaign: any }

async function readAd(db: Db, number: any, r: Record<string, unknown>, lastTry: boolean): Promise<Ad> {
  const x: Ad = { platform: platformOf(r.source_url), adId: metaId(r.ad_id) ?? (String(r.source_type ?? '') === 'ad' ? metaId(r.source_id) : null),
    adsetId: metaId(r.adset_id), metaCampaignId: metaId(r.campaign_id), campaign: null };
  // 133: the ad written on one of our campaigns by the office (its ad account is not shared with us): that campaign, without asking Meta
  if (x.adId && await hasColumn(db, 'lead_campaigns', 'meta_ad_ids'))
    x.campaign = await one(db, `SELECT * FROM lead_campaigns WHERE $1 = ANY(meta_ad_ids) AND active LIMIT 1`, [x.adId]);
  if (x.adId && !x.metaCampaignId) {
    // an ad the marketing companies' sync already knows, else Meta itself
    const known = await one(db, `SELECT s.meta_adset_id, c.meta_campaign_id FROM meta_ads d JOIN meta_ad_sets s ON s.id = d.ad_set_id
        JOIN meta_ad_campaigns c ON c.id = s.campaign_id WHERE d.meta_ad_id = $1`, [x.adId]);
    x.adsetId ??= metaId(known?.meta_adset_id); x.metaCampaignId = metaId(known?.meta_campaign_id);
    if (!x.metaCampaignId && !x.campaign) {
      const office = unseal((await one(db, `SELECT access_token FROM integrations WHERE source = 'meta'`))?.access_token);
      let failed: unknown = null;
      for (const token of [...new Set([office, tokenOf(number)])].filter((t): t is string => !!t)) {
        try {
          const g = await metaFetch(`${graphBase()}/${x.adId}?fields=campaign_id,adset_id`, { headers: bearer(token) });
          x.adsetId ??= metaId(g.adset_id); x.metaCampaignId = metaId(g.campaign_id);
          if (x.metaCampaignId) { failed = null; break; }
        } catch (e) { if (!isPermissionError(e) && (e as any)?.httpStatus !== 400) failed = e; }
      }
      // Meta was unreachable: the message waits a minute (its lead's attribution is written once); then it goes on without it
      if (failed && !lastTry) throw failed;
    }
  }
  if (x.metaCampaignId && !x.campaign) x.campaign = await one(db, `SELECT * FROM lead_campaigns WHERE $1 = ANY(meta_campaign_ids) AND active`, [x.metaCampaignId]);
  return x;
}

/** where he wrote is the channel: «واتساب» (or the one chosen for the number); Facebook / Instagram is acquisition_source */
async function channelFor(q: Q, number: any, ad: Ad | null): Promise<string | null> {
  return number.channel_id ?? (await one(q, `SELECT id FROM lead_channels WHERE name = 'واتساب' AND active`))?.id ?? ad?.campaign?.channel_id ?? null;
}

// ------------------------------------------------------------------ one message → the lead, its conversation, its file
/** first: his first message ever to this business number (a new lead or one we already had) */
interface Taken { first: boolean; conversation: string | null; lead: string | null }

async function takeMessage(db: Db, number: any, m: WaMessage, ad: Ad | null, now: Date): Promise<Taken> {
  const phone = m.waId ? `+${m.waId}` : '';
  const key = m.waId || m.userId || '';
  if (!m.id || !key) throw new Error('a message without an id or a sender');
  return db.tx(async (q) => {
    await pinTo(q, 'crm');
    // the same client one at a time — the same lock as Value Aqar's hook (the same message may arrive both ways)
    await q.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`valueaqar:${phoneNorm(phone) || key}`]);
    const stored = await one(q, `SELECT id, lead_id, conversation_id FROM lead_whatsapp WHERE external_id = $1`, [m.id]);
    if (stored?.conversation_id) return { first: false, conversation: stored.conversation_id, lead: stored.lead_id };
    let conv = await one(q, `SELECT * FROM whatsapp_conversations WHERE number_id = $1 AND (wa_key = $2 OR ($3::text IS NOT NULL AND wa_user_id = $3))
        ORDER BY (wa_key = $2) DESC LIMIT 1`, [number.id, key, m.userId]);
    let lead = conv ? await one(q, `SELECT * FROM leads WHERE id = $1`, [conv.lead_id])
      : stored ? await one(q, `SELECT * FROM leads WHERE id = $1`, [stored.lead_id])
        : phone ? await findDuplicate(q, [phone]) : null;
    // a reaction alone from someone who never wrote is not a client
    if (!lead && m.type === 'reaction') return { first: false, conversation: null, lead: null };
    let created = false;
    if (!lead) {
      const c = ad?.campaign ?? null;
      const projectId = c?.project_id ?? number.project_id ?? null;
      const x: NewLead = { fullName: m.name.length >= 2 ? m.name : 'عميل واتساب', phone: phone || 'بدون رقم', extraPhones: [], email: '', budget: null, kind: 'fresh',
        channelId: await channelFor(q, number, ad), campaignId: c?.id ?? null, projectId, projectPending: !projectId,
        notes: `أول رسالة واتساب (${number.company_name}): ${m.body}`.slice(0, 1900) };
      const own = (c?.form_assignees ?? []).length > 0;
      const l = await deliverLead(q, x, (own ? c.assign_mode ?? 'turn' : number.assign_mode) as RouteMode, own ? c.form_assignees : number.assignees ?? [], now,
        'واتساب', c?.name ?? number.company_name);
      await q.query(`UPDATE leads SET lead_source = 'whatsapp', acquisition_source = $2 WHERE id = $1`, [l.id, ad ? ad.platform : 'whatsapp_organic']);
      if (ad) {
        await q.query(`UPDATE leads SET meta_campaign_id = $2, meta_adset_id = $3, meta_ad_id = $4, attributed_company_id = $5, attributed_at = $6,
            attribution_source = 'whatsapp_referral' WHERE id = $1 AND attribution_source IS NULL`,
          [l.id, ad.metaCampaignId, ad.adsetId, ad.adId, c?.marketing_company_id ?? null, now]);
      }
      lead = await one(q, `SELECT * FROM leads WHERE id = $1`, [l.id]);
      created = true;
    } else if (phone && !lead.phone_norm) {
      // he wrote before without a number (a WhatsApp username); now Meta sent it
      await q.query(`UPDATE leads SET phone = $2, phone_norm = $3, updated_at = $4 WHERE id = $1`, [lead.id, phone, phoneNorm(phone), now]);
    }
    const first = !conv && !stored && m.type !== 'reaction';
    if (!conv) {
      conv = await one(q, `INSERT INTO whatsapp_conversations (number_id, lead_id, wa_key, wa_user_id, profile_name, first_at, last_at) VALUES ($1,$2,$3,$4,$5,$6,$6) RETURNING *`,
        [number.id, lead.id, key, m.userId, m.name, m.at]);
    }
    const msg = stored
      ? await one(q, `UPDATE lead_whatsapp SET conversation_id = $2, msg_type = $3, extra = $4 WHERE id = $1 RETURNING id`, [stored.id, conv.id, m.type, m.extra && JSON.stringify(m.extra)])
      : await one(q, `INSERT INTO lead_whatsapp (lead_id, direction, body, by_id, created_at, external_id, sender, conversation_id, msg_type, extra)
          VALUES ($1,'in',$2,NULL,$3,$4,'customer',$5,$6,$7) RETURNING id`, [lead.id, m.body, m.at, m.id, conv.id, m.type, m.extra && JSON.stringify(m.extra)]);
    // Meta does not promise the order: an older message arriving late never becomes «the last one»
    await q.query(`UPDATE whatsapp_conversations SET last_body = CASE WHEN $2 >= last_at THEN $3 ELSE last_body END, last_type = CASE WHEN $2 >= last_at THEN $4 ELSE last_type END,
        last_in_at = GREATEST(last_in_at, $2), first_at = LEAST(first_at, $2), last_at = GREATEST(last_at, $2::timestamptz),
        wa_user_id = COALESCE($5, wa_user_id), profile_name = CASE WHEN $6 <> '' THEN $6 ELSE profile_name END WHERE id = $1`,
      [conv.id, m.at, m.body.slice(0, 300), m.type, m.userId, m.name]);
    if (m.media) {
      await q.query(`INSERT INTO whatsapp_media (message_id, number_id, media_id, mime, file_name, sha256, next_at) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (message_id) DO NOTHING`,
        [msg.id, number.id, m.media.id, m.media.mime, m.media.name, m.media.sha256, now]);
    }
    if (m.referral && ad) {
      const r = m.referral;
      await q.query(`INSERT INTO lead_touches (lead_id, external_id, number_id, is_first, platform, source_type, source_id, source_url, headline, body, media_type, ctwa_clid,
            meta_ad_id, meta_adset_id, meta_campaign_id, campaign_id, at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) ON CONFLICT (external_id) DO NOTHING`,
        [lead.id, m.id, number.id, created, ad.platform, orNull(r.source_type, 40), orNull(r.source_id, 100), orNull(r.source_url, 1000), orNull(r.headline, 500),
          orNull(r.body, 2000), orNull(r.media_type, 40), orNull(r.ctwa_clid, 500), ad.adId, ad.adsetId, ad.metaCampaignId, ad.campaign?.id ?? null, m.at]);
    }
    if (!created && !stored) {
      // one ring per lead every 10 minutes, however many messages come in a row; nobody has it yet: who distributes the leads
      const to = lead.assigned_to ? [lead.assigned_to as string] : await holdersOf(q, 'leads.waiting_alert');
      for (const id of to) {
        await notify(q, { to: id, type: 'lead_whatsapp_in', title: `رسالة واتساب من ${lead.full_name}`, body: m.body.slice(0, 120),
          entity: 'lead', entityId: lead.id, dedupeKey: `lead:${lead.id}:wa:${Math.floor(now.getTime() / 600_000)}` });
      }
    }
    await q.query(`UPDATE whatsapp_numbers SET last_in_at = GREATEST(last_in_at, $2) WHERE id = $1`, [number.id, m.at]);
    return { first, conversation: conv.id as string, lead: lead.id as string };
  });
}

/** «اميرة محمد» → «اميرة»; «عبد الرحمن علي» → «عبد الرحمن» */
export function firstName(full: unknown): string {
  const w = String(full ?? '').trim().split(/\s+/);
  return /^(عبد|أبو|ابو|أم|ام)$/.test(w[0]) ? w.slice(0, 2).join(' ') : w[0];
}

/** the welcome's blanks — the same names as the leads' message templates. Nobody has the lead yet: «مستشار المبيعات» */
export function fillWelcome(body: string, x: { sales?: string | null; company?: string | null; client?: string | null; project?: string | null }): string {
  return body.replaceAll('{السيلز}', firstName(x.sales) || 'مستشار المبيعات').replaceAll('{الشركة}', x.company ?? '')
    .replaceAll('{الاسم}', x.client ?? '').replaceAll('{المشروع}', x.project ?? '').replace(/[^\S\n]{2,}/g, ' ').trim().slice(0, 4000);
}

/** one text to the client of a conversation; Meta's id of it. wa_key is his number, or his user id when Meta sends no number */
async function sendText(number: any, token: string, conv: { wa_key: string; wa_user_id?: string | null }, body: string): Promise<string | null> {
  const to = /^[0-9]+$/.test(conv.wa_key) ? { to: conv.wa_key } : { recipient: conv.wa_user_id ?? conv.wa_key };
  const g = await metaFetch(`${graphBase()}/${number.phone_number_id}/messages`, { method: 'POST', headers: { ...bearer(token), 'content-type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', ...to, type: 'text', text: { body } }) });
  return orNull(g?.messages?.[0]?.id, 200);
}

/** the welcome message: once per conversation, at the client's first message to the number, in the name of the lead's salesman; a failure is only noted */
async function welcome(db: Db, number: any, t: Taken, m: WaMessage, now: Date): Promise<void> {
  const token = tokenOf(number);
  const template = String(number.welcome_text ?? '').trim();
  if (!t.first || !t.conversation || !number.welcome_on || !template || !token || now.getTime() - m.at.getTime() > 23 * 3600_000) return;
  if (!await one(db, `UPDATE whatsapp_conversations SET welcomed_at = $2 WHERE id = $1 AND welcomed_at IS NULL RETURNING id`, [t.conversation, now])) return;
  try {
    const x = await one(db, `SELECT e.full_name AS sales, p.name AS project FROM leads l LEFT JOIN employees e ON e.id = l.assigned_to
        LEFT JOIN commission_projects p ON p.id = l.project_id WHERE l.id = $1`, [t.lead]);
    const body = fillWelcome(template, { sales: x?.sales, project: x?.project, company: number.company_name, client: m.name });
    const id = await sendText(number, token, { wa_key: m.waId || m.userId || '', wa_user_id: m.userId }, body);
    await db.query(`INSERT INTO lead_whatsapp (lead_id, direction, body, by_id, created_at, external_id, sender, conversation_id, msg_type, wa_status)
        VALUES ($1,'out',$2,NULL,$3,$4,'bot',$5,'text','sent') ON CONFLICT DO NOTHING`, [t.lead, body, now, id, t.conversation]);
  } catch (e) {
    await db.query(`UPDATE whatsapp_conversations SET last_error = $2 WHERE id = $1`, [t.conversation, safeMetaError(e).slice(0, 300)]).catch(() => undefined);
  }
}

// ------------------------------------------------------------------ the queue
async function workEvent(db: Db, e: any, now: Date): Promise<'done' | 'ignored' | 'no_number'> {
  if (e.kind === 'status') {
    const s = e.payload?.status ?? {};
    if (!['sent', 'delivered', 'read', 'failed'].includes(s.status)) return 'ignored';
    // only a message this app sent; they may arrive out of order (never back from «read»)
    const r = await db.query(`UPDATE lead_whatsapp SET wa_status = $2 WHERE external_id = $1 AND direction = 'out'
        AND array_position(ARRAY['sent','delivered','read','failed'], $2::text) > COALESCE(array_position(ARRAY['sent','delivered','read','failed'], wa_status), 0)`, [text(s.id, 200), s.status]);
    return r.rowCount ? 'done' : 'ignored';
  }
  const number = await one(db, `SELECT * FROM whatsapp_numbers WHERE phone_number_id = $1`, [e.phone_number_id]);
  if (!number) return 'no_number';
  if (!number.active) return 'ignored';
  const m = readMessage(e.payload, now);
  if (m.type === 'system') return 'ignored';   // WhatsApp's own notices (the client changed his number …)
  const ad = m.referral ? await readAd(db, number, m.referral, e.attempts >= 3) : null;
  const t = await takeMessage(db, number, m, ad, now);
  await welcome(db, number, t, m, now);
  return 'done';
}

/** a permanent refusal (too big, a type that is not kept): trying again gives the same answer */
class MediaRefused extends Error {}
const META_FILE_HOST = /(^|\.)(facebook\.com|fbsbx\.com|fbcdn\.net|whatsapp\.net)$/;

async function workMedia(db: Db, x: any, now: Date): Promise<void> {
  const number = await one(db, `SELECT * FROM whatsapp_numbers WHERE id = $1`, [x.number_id]);
  const token = tokenOf(number);
  if (!token) throw new Error('no access token for this number');
  const g = await metaFetch(`${graphBase()}/${encodeURIComponent(x.media_id)}?phone_number_id=${number.phone_number_id}`, { headers: bearer(token) });
  const mime = (text(g.mime_type, 120) || x.mime).split(';')[0].trim().toLowerCase();
  if (Number(g.file_size) > MAX_BYTES) throw new MediaRefused('الملف أكبر من 20 ميجا');
  if (!chatFileAccepted(mime)) throw new MediaRefused(`نوع الملف مش مدعوم (${mime.slice(0, 80)})`);
  // the token goes only to Meta's own file hosts
  const u = new URL(String(g.url ?? ''));
  if (u.protocol !== 'https:' || !META_FILE_HOST.test(u.hostname)) throw new MediaRefused('رابط الملف مش من Meta');
  const res = await fetch(u, { headers: bearer(token), signal: AbortSignal.timeout(15_000) });
  if (!res.ok || !res.body) throw new Error(`the file could not be downloaded (${res.status})`);
  const parts: Buffer[] = []; let size = 0;
  for await (const c of res.body as unknown as AsyncIterable<Uint8Array>) {
    size += c.length;
    if (size > MAX_BYTES) throw new MediaRefused('الملف أكبر من 20 ميجا');
    parts.push(Buffer.from(c));
  }
  const bytes = Buffer.concat(parts);
  const sum = createHash('sha256').update(bytes).digest();
  if (x.sha256 && x.sha256 !== sum.toString('base64') && x.sha256.toLowerCase() !== sum.toString('hex')) throw new Error('the file did not match its checksum');
  if (!bytes.length || !contentMatches(bytes, mime)) throw new MediaRefused('محتوى الملف مش مطابق لنوعه');
  const ext = ({ 'image/jpeg': 'jpg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'video/3gpp': '3gp', 'text/plain': 'txt' } as Record<string, string>)[mime] ?? mime.split('/')[1].slice(0, 5);
  const name = (x.file_name || `whatsapp-${String(x.id).slice(0, 8)}.${ext}`).slice(0, 160);
  const fileId = await storeFile(db, { category: 'lead_attachment', bytes, mime, name, createdBy: null, chat: true });
  await db.tx(async (q) => {
    // the lead it belongs to now (it may have been merged into another one meanwhile)
    const w = await one(q, `SELECT w.lead_id, w.created_at FROM whatsapp_media m JOIN lead_whatsapp w ON w.id = m.message_id WHERE m.id = $1 AND m.state = 'pending' FOR UPDATE OF m`, [x.id]);
    if (!w) return;
    const a = await one(q, `INSERT INTO lead_attachments (lead_id, file_name, mime, size_bytes, data, data_file_id, by_id, created_at) VALUES ($1,$2,$3,$4,NULL,$5,NULL,$6) RETURNING id`,
      [w.lead_id, name, mime, bytes.length, fileId, w.created_at]);
    await q.query(`UPDATE whatsapp_media SET state = 'stored', attachment_id = $2, mime = $3, file_name = $4, size_bytes = $5, sha256 = $6, stored_at = $7, last_error = '' WHERE id = $1`,
      [x.id, a.id, mime, name, bytes.length, sum.toString('hex'), now]);
  });
}

/** works what is due until the budget is spent; one failing message never stops the others */
export async function runWhatsApp(db: Db, now: Date, budgetMs = 8000): Promise<{ events: number; media: number }> {
  const out = { events: 0, media: 0 };
  if (!await whatsappInstalled(db)) return out;
  const end = Date.now() + budgetMs;
  while (Date.now() < end) {
    // claimed for 2 minutes: a run that dies leaves it due again
    const e = await one(db, `UPDATE whatsapp_events SET attempts = attempts + 1, next_at = $2 WHERE id = (
        SELECT id FROM whatsapp_events WHERE state = 'pending' AND next_at <= $1 ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING *`, [now, after(now, CLAIM_MIN)]);
    if (!e) break;
    try {
      const state = await workEvent(db, e, now);
      await db.query(`UPDATE whatsapp_events SET state = $2, done_at = $3, last_error = '' WHERE id = $1`, [e.id, state, now]);
      if (state === 'done') out.events++;
    } catch (x) {
      const dead = e.attempts >= MAX_TRIES;
      await db.query(`UPDATE whatsapp_events SET state = $2, next_at = $3, last_error = $4 WHERE id = $1`,
        [e.id, dead ? 'dead' : 'pending', after(now, backoff(e.attempts)), safeMetaError(x).slice(0, 300)]);
      await db.query(`UPDATE whatsapp_numbers SET last_error = $2 WHERE phone_number_id = $1`, [e.phone_number_id, safeMetaError(x).slice(0, 300)]);
    }
  }
  while (Date.now() < end) {
    const x = await one(db, `UPDATE whatsapp_media SET attempts = attempts + 1, next_at = $2 WHERE id = (
        SELECT id FROM whatsapp_media WHERE state = 'pending' AND next_at <= $1 ORDER BY next_at LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING *`, [now, after(now, CLAIM_MIN)]);
    if (!x) break;
    try { await workMedia(db, x, now); out.media++; } catch (e) {
      const dead = e instanceof MediaRefused || x.attempts >= MAX_TRIES;
      await db.query(`UPDATE whatsapp_media SET state = $2, next_at = $3, last_error = $4 WHERE id = $1 AND state = 'pending'`,
        [x.id, dead ? 'failed' : 'pending', after(now, backoff(x.attempts)), (e instanceof MediaRefused ? e.message : safeMetaError(e)).slice(0, 300)]);
    }
  }
  return out;
}

/** when the queue next has something to do (null: nothing waits) */
export async function nextWhatsAppDue(db: Q): Promise<Date | null> {
  if (!await whatsappInstalled(db)) return null;
  const r = await one(db, `SELECT LEAST((SELECT min(next_at) FROM whatsapp_events WHERE state = 'pending'), (SELECT min(next_at) FROM whatsapp_media WHERE state = 'pending')) AS at`);
  return r?.at ? new Date(r.at) : null;
}

/** what a lead's page shows besides its messages: its conversations (one per business number) and every ad it came from */
export async function leadWhatsApp(q: Q, leadId: string) {
  if (!await whatsappInstalled(q)) return { conversations: [], touches: [] };
  const [c, t] = await Promise.all([
    q.query(`SELECT c.*, n.company_name, n.display_phone FROM whatsapp_conversations c JOIN whatsapp_numbers n ON n.id = c.number_id WHERE c.lead_id = $1 ORDER BY c.last_at DESC`, [leadId]),
    q.query(`SELECT t.*, p.name AS campaign_name FROM lead_touches t LEFT JOIN lead_campaigns p ON p.id = t.campaign_id WHERE t.lead_id = $1 ORDER BY t.at`, [leadId]),
  ]);
  return {
    conversations: c.rows.map((x) => ({ id: x.id, company: x.company_name, number: x.display_phone, firstAt: iso(x.first_at), lastAt: iso(x.last_at), lastBody: x.last_body, lastType: x.last_type })),
    touches: t.rows.map((x) => ({ id: x.id, first: x.is_first, platform: x.platform, headline: x.headline, body: x.body, url: x.source_url, adId: x.meta_ad_id,
      metaCampaignId: x.meta_campaign_id, campaign: x.campaign_id ? { id: x.campaign_id, name: x.campaign_name } : null, at: iso(x.at) })),
  };
}

// ------------------------------------------------------------------ the salesman's answer
/** Meta takes a free-form answer for 24 hours from the client's last message */
const WINDOW_MS = 24 * 3600_000;
const openUntil = (lastIn: unknown) => (lastIn ? new Date(new Date(lastIn as string).getTime() + WINDOW_MS) : null);

/** the lead's conversations with whether an answer can be written now, the latest first */
export async function replyWindows(q: Q, leadId: string, now: Date) {
  if (!await whatsappInstalled(q)) return [];
  const rows = (await q.query(`SELECT c.id, c.last_in_at, n.company_name, n.display_phone, n.active, n.access_token FROM whatsapp_conversations c JOIN whatsapp_numbers n ON n.id = c.number_id
      WHERE c.lead_id = $1 ORDER BY c.last_in_at DESC NULLS LAST`, [leadId])).rows;
  return rows.map((x) => {
    const until = openUntil(x.last_in_at);
    const why = !x.active ? 'number_off' : !tokenOf(x) ? 'no_token' : !until || until <= now ? 'window_closed' : null;
    return { conversationId: x.id, company: x.company_name, number: x.display_phone, openUntil: iso(until), open: !why, reason: why };
  });
}

const CLOSED = 'عدّى 24 ساعة على آخر رسالة من العميل، فواتساب قفل الرد';
async function answer(db: Db, a: Actor, leadId: string, b: Record<string, unknown>, now: Date) {
  const lead = isUuid(leadId) ? await one(db, `SELECT * FROM leads WHERE id = $1`, [leadId]) : null;
  if (!lead || !await canSee(db, a, lead.id)) throw notFound();
  if (a.partner || !await canWork(db, a, lead)) throw forbidden('الرد لسيلز العميل ومديره');
  const body = str(b, 'body', { min: 1, max: 4000 })!.trim();
  if (!body) throw invalid('اكتب الرسالة', { field: 'body' });
  // the app's own id of the message: the same press sent twice is one message
  const key = String(b.id ?? ''), conversation = String(b.conversationId ?? '');
  if (!isUuid(key) || !isUuid(conversation)) throw invalid('بيانات الرسالة ناقصة');
  const conv = await whatsappInstalled(db) ? await one(db, `SELECT * FROM whatsapp_conversations WHERE id = $1 AND lead_id = $2`, [conversation, lead.id]) : null;
  if (!conv) throw notFound();
  const number = await one(db, `SELECT * FROM whatsapp_numbers WHERE id = $1`, [conv.number_id]);
  const token = tokenOf(number);
  if (!number.active || !token) throw new AppError('conflict', 'رقم الشركة ده موقوف أو لسه ما اتربطش', { reason: 'number_off' });
  const until = openUntil(conv.last_in_at);
  if (!until || until <= now) throw new AppError('conflict', CLOSED, { reason: 'window_closed' });
  // kept first, so nothing goes out that the lead does not show
  const row = await one(db, `INSERT INTO lead_whatsapp (id, lead_id, direction, body, by_id, created_at, conversation_id, msg_type) VALUES ($1,$2,'out',$3,$4,$5,$6,'text')
      ON CONFLICT (id) DO NOTHING RETURNING id`, [key, lead.id, body, a.id, now, conv.id])
    // pressed again after it failed: the same message goes out once more
    ?? await one(db, `UPDATE lead_whatsapp SET wa_status = NULL, extra = NULL, created_at = $5 WHERE id = $1 AND lead_id = $2 AND by_id = $3 AND body = $4 AND conversation_id = $6
      AND wa_status = 'failed' RETURNING id`, [key, lead.id, a.id, body, now, conv.id]);
  if (!row) return { ok: true, repeated: true };
  let id: string | null;
  try { id = await sendText(number, token, conv, body); } catch (e) {
    const why = safeMetaError(e).slice(0, 300);
    await db.query(`UPDATE lead_whatsapp SET wa_status = 'failed', extra = $2 WHERE id = $1`, [row.id, JSON.stringify({ error: why })]);
    // 131047: Meta's own clock says the 24 hours are over
    if ((e as any)?.metaCode === 131047) throw new AppError('conflict', CLOSED, { reason: 'window_closed' });
    throw new AppError('conflict', `الرسالة ما اتبعتتش — Meta: ${why}`, { reason: 'meta_refused' });
  }
  await db.tx(async (q) => {
    await pinTo(q, 'crm');
    await q.query(`UPDATE lead_whatsapp SET external_id = $2, wa_status = 'sent' WHERE id = $1`, [row.id, id]);
    await q.query(`INSERT INTO lead_logs (lead_id, kind, by_id, created_at) VALUES ($1,'whatsapp',$2,$3)`, [lead.id, a.id, now]);
  });
  return { ok: true };
}

// ------------------------------------------------------------------ the routes
export const whatsappModule: Module = (r, { db, clock }) => {
  const verify = async (req: Req) => {
    const want = process.env.WHATSAPP_VERIFY_TOKEN ?? '';
    const got = req.query.get('hub.verify_token') ?? '';
    if (req.query.get('hub.mode') !== 'subscribe' || !want || !sameText(got, want)) throw forbidden('Wrong verify token');
    return { binary: Buffer.from((req.query.get('hub.challenge') ?? '').replace(/[^\w-]/g, '')), contentType: 'text/plain' };
  };

  const receive = async (req: Req) => {
    // without an app secret nothing can be checked: refused everywhere, not only in production
    if (!metaAppSecrets(secretEnv()).length || !metaSignatureOk(req.raw, req.headers['x-hub-signature-256'], secretEnv())) throw new AppError('unauthenticated', 'Bad signature');
    // not installed yet: an error, so Meta keeps the delivery and sends it again (up to 7 days)
    if (!await whatsappInstalled(db)) throw new AppError('service_unavailable', 'WhatsApp is not installed');
    const b = obj(req.body);
    if (b.object !== 'whatsapp_business_account') return ok({ ok: true, skipped: 'object' });
    const now = clock();
    const rows: { key: string; kind: string; number: string; payload: unknown }[] = [];
    for (const entry of Array.isArray(b.entry) ? b.entry : []) for (const ch of Array.isArray(entry?.changes) ? entry.changes : []) {
      const v = ch?.value, number = metaId(v?.metadata?.phone_number_id);
      if (ch?.field !== 'messages' || !number) continue;
      const contacts: any[] = Array.isArray(v.contacts) ? v.contacts : [];
      for (const m of Array.isArray(v.messages) ? v.messages : []) {
        const id = text(m?.id, 200);
        if (!id) continue;
        const contact = contacts.find((c) => (m.from && c?.wa_id === m.from) || (m.from_user_id && c?.user_id === m.from_user_id)) ?? (contacts.length === 1 ? contacts[0] : null);
        rows.push({ key: `m:${id}`, kind: 'message', number, payload: { message: m, contact } });
      }
      for (const s of Array.isArray(v.statuses) ? v.statuses : []) {
        const id = text(s?.id, 200);
        if (id) rows.push({ key: `s:${id}:${text(s.status, 20)}`, kind: 'status', number, payload: { status: { id, status: s.status, errors: s.errors } } });
      }
    }
    let added = 0;
    if (rows.length) {
      // all or nothing: a failure here answers 500 and Meta sends the delivery again
      added = (await db.query(`INSERT INTO whatsapp_events (dedupe_key, kind, phone_number_id, payload, next_at)
          SELECT x.key, x.kind, x.number, x.payload, $2 FROM jsonb_to_recordset($1::jsonb) AS x(key text, kind text, number text, payload jsonb)
          ON CONFLICT (dedupe_key) DO NOTHING`, [JSON.stringify(rows).replace(/\\u0000/g, ''), now])).rowCount ?? 0;
    }
    if (added) {
      // kept: from here nothing may turn the answer into an error
      try {
        await runWhatsApp(db, now, 6000);
        if (splitMark(db) && await jobsInstalled(db) && await nextWhatsAppDue(db)) await markDue(db, 'whatsapp');
      } catch { /* the minute heartbeat takes what is left */ }
    }
    return ok({ ok: true });
  };
  for (const path of ['/public/whatsapp/webhook', '/api/public/whatsapp/webhook']) { r.get(path, verify); r.post(path, receive); }

  r.post('/leads/:id/whatsapp/send', async (req) => {
    const a = await authenticate(db, req);
    if (!anyLeads(a)) throw forbidden();
    return ok(await answer(db, a, req.params.id, obj(req.body), clock()), 201);
  });

  // ------------------------------------------------------------------ the settings (the office's people with «إعدادات الليدز»)
  const admin = async (req: Req) => {
    const a = await authenticate(db, req);
    if (a.partner || !has(a, 'leads.config')) throw forbidden('ربط واتساب لمن عنده إعدادات الليدز');
    if (!await whatsappInstalled(db)) throw new AppError('conflict', 'ربط واتساب محتاج تحديث قاعدة البيانات (132)', { reason: 'whatsapp_not_installed' });
    return a;
  };
  // the token itself is never returned
  const shape = (n: any) => ({ id: n.id, companyName: n.company_name, displayPhone: n.display_phone, phoneNumberId: n.phone_number_id, wabaId: n.waba_id, active: n.active,
    hasToken: !!tokenOf(n), projectId: n.project_id, channelId: n.channel_id, mode: n.assign_mode, assignees: n.assignees ?? [], welcomeOn: n.welcome_on, welcomeText: n.welcome_text,
    ...(n.month_out == null ? {} : { sentThisMonth: n.month_out }), lastInAt: iso(n.last_in_at), lastError: n.last_error || null });

  r.get('/integrations/whatsapp', async (req) => {
    await admin(req);
    const [numbers, q, media] = await Promise.all([
      // month_out: what went out of each number this month (Meta's free answers are 1,000 a month for each number)
      db.query(`SELECT n.*, (SELECT count(*)::int FROM whatsapp_conversations c JOIN lead_whatsapp w ON w.conversation_id = c.id WHERE c.number_id = n.id AND w.direction = 'out'
          AND w.wa_status IS DISTINCT FROM 'failed' AND w.created_at >= date_trunc('month', $1::timestamptz AT TIME ZONE 'Africa/Cairo') AT TIME ZONE 'Africa/Cairo') AS month_out
          FROM whatsapp_numbers n ORDER BY n.created_at`, [clock()]),
      db.query(`SELECT state, count(*)::int AS n FROM whatsapp_events WHERE state IN ('pending', 'dead', 'no_number') GROUP BY 1`),
      one(db, `SELECT count(*) FILTER (WHERE state = 'pending')::int AS pending, count(*) FILTER (WHERE state = 'failed')::int AS failed FROM whatsapp_media`),
    ]);
    const of = (s: string) => q.rows.find((x) => x.state === s)?.n ?? 0;
    return ok({ webhookPath: '/public/whatsapp/webhook', ready: { secret: metaAppSecrets(secretEnv()).length > 0, verifyToken: !!process.env.WHATSAPP_VERIFY_TOKEN },
      numbers: numbers.rows.map(shape), queue: { pending: of('pending'), dead: of('dead'), unknownNumber: of('no_number'), mediaPending: media.pending, mediaFailed: media.failed } });
  });

  r.post('/integrations/whatsapp/numbers', async (req) => {
    const a = await admin(req);
    const b = obj(req.body);
    const id = typeof b.id === 'string' && isUuid(b.id) ? b.id : null;
    const old = id ? await one(db, `SELECT * FROM whatsapp_numbers WHERE id = $1`, [id]) : null;
    if (id && !old) throw notFound();
    const idOf = (k: string, was: string | undefined) => {
      const v = b[k] === undefined ? was ?? '' : text(b[k], 40);
      if (!META_ID.test(v)) throw invalid('المعرّف أرقام بس زي ما Meta كاتباه', { field: k });
      return v;
    };
    const phoneNumberId = idOf('phoneNumberId', old?.phone_number_id), wabaId = idOf('wabaId', old?.waba_id);
    // its conversations belong to that number: another number is another row
    if (old && phoneNumberId !== old.phone_number_id) throw invalid('رقم تاني بيتضاف لوحده، مش بيتغيّر هنا', { field: 'phoneNumberId' });
    const company = b.companyName === undefined && old ? old.company_name : str(b, 'companyName', { min: 2, max: 120 })!.trim();
    const mode = b.mode === undefined ? old?.assign_mode ?? 'turn' : oneOf(b, 'mode', ROUTE_MODES);
    const assignees: string[] = b.assignees === undefined ? old?.assignees ?? []
      : [...new Set((Array.isArray(b.assignees) ? b.assignees : []).filter((x): x is string => typeof x === 'string' && isUuid(x)))];
    if (b.assignees !== undefined) {
      const allowed = new Set((await assignable(db, a)).map((e) => e.id));
      if (assignees.some((x) => !allowed.has(x))) throw invalid('اختار سيلز من اللي ينفع توزّع عليهم', { field: 'assignees' });
    }
    const welcomeText = b.welcomeText === undefined ? old?.welcome_text ?? '' : (str(b, 'welcomeText', { optional: true, max: 1000 }) ?? '').trim();
    const welcomeOn = b.welcomeOn === undefined ? old?.welcome_on ?? false : b.welcomeOn === true;
    if (welcomeOn && !welcomeText) throw invalid('اكتب رسالة الترحيب', { field: 'welcomeText' });
    const projectId = b.projectId === undefined ? old?.project_id ?? null : await ref(db, 'commission_projects', b.projectId, 'projectId', 'اختار المشروع');
    const channelId = b.channelId === undefined ? old?.channel_id ?? null : await ref(db, 'lead_channels', b.channelId, 'channelId', 'اختار القناة');
    const token = text(b.accessToken, 2000);
    if (token && !secretsKeyConfigured() && isProductionRuntime()) throw new AppError('conflict', 'SECRETS_KEY مش متسجل على السيرفر — التوكن مش هيتحفظ مكشوف', { reason: 'secrets_key_missing' });
    const now = clock();
    const vals = [phoneNumberId, wabaId, company, b.displayPhone === undefined ? old?.display_phone ?? '' : text(b.displayPhone, 40), token ? seal(token) : old?.access_token ?? null,
      b.active === undefined ? old?.active ?? true : b.active === true, projectId, channelId, mode, assignees, welcomeOn, welcomeText, now];
    const n = await db.tx(async (q) => {
      if (!old && await one(q, `SELECT 1 FROM whatsapp_numbers WHERE phone_number_id = $1`, [phoneNumberId])) throw new AppError('conflict', 'الرقم ده مربوط قبل كده', { field: 'phoneNumberId' });
      const x = old
        ? await one(q, `UPDATE whatsapp_numbers SET phone_number_id=$1, waba_id=$2, company_name=$3, display_phone=$4, access_token=$5, active=$6, project_id=$7, channel_id=$8, assign_mode=$9,
            assignees=$10, welcome_on=$11, welcome_text=$12, updated_at=$13 WHERE id = $14 RETURNING *`, [...vals, old.id])
        : await one(q, `INSERT INTO whatsapp_numbers (phone_number_id, waba_id, company_name, display_phone, access_token, active, project_id, channel_id, assign_mode, assignees, welcome_on,
            welcome_text, created_at, updated_at, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$13,$14) RETURNING *`, [...vals, a.id]);
      // messages that arrived before the number was added here were kept: they come in now
      await q.query(`UPDATE whatsapp_events SET state = 'pending', attempts = 0, next_at = $2 WHERE phone_number_id = $1 AND state = 'no_number'`, [phoneNumberId, now]);
      await audit(q, a.id, old ? 'integration.whatsapp_number_edit' : 'integration.whatsapp_number_add', 'whatsapp_number', x.id, undefined, { phoneNumberId, wabaId, tokenChanged: !!token } as any);
      return x;
    });
    if (splitMark(db) && await jobsInstalled(db)) await markDue(db, 'whatsapp');
    return ok({ number: shape(n) }, old ? 200 : 201);
  });

  /** asks Meta about the number (the token works, the ids match) and subscribes the app to its WhatsApp account's messages */
  r.post('/integrations/whatsapp/numbers/:id/connect', async (req) => {
    const a = await admin(req);
    const n = isUuid(req.params.id) ? await one(db, `SELECT * FROM whatsapp_numbers WHERE id = $1`, [req.params.id]) : null;
    if (!n) throw notFound();
    const token = tokenOf(n);
    if (!token) throw invalid('حط الـ Access Token الأول', { field: 'accessToken' });
    try {
      const list = await metaFetch(`${graphBase()}/${n.waba_id}/phone_numbers?fields=id,display_phone_number,verified_name&limit=100`, { headers: bearer(token) });
      const mine = (Array.isArray(list.data) ? list.data : []).find((x: any) => String(x.id) === n.phone_number_id);
      if (!mine) throw new Error('الرقم مش موجود في حساب واتساب ده');
      await metaFetch(`${graphBase()}/${n.waba_id}/subscribed_apps`, { method: 'POST', headers: bearer(token) });
      const x = await one(db, `UPDATE whatsapp_numbers SET display_phone = $2, last_error = '', updated_at = $3 WHERE id = $1 RETURNING *`, [n.id, text(mine.display_phone_number, 40), clock()]);
      await audit(db, a.id, 'integration.whatsapp_connect', 'whatsapp_number', n.id, undefined, { wabaId: n.waba_id } as any);
      return ok({ number: shape(x), verifiedName: text(mine.verified_name, 120) });
    } catch (e) {
      const why = safeMetaError(e).slice(0, 300);
      await db.query(`UPDATE whatsapp_numbers SET last_error = $2 WHERE id = $1`, [n.id, why]);
      throw new AppError('conflict', `Meta: ${why}`, { reason: 'meta_refused' });
    }
  });

  /** removes a number that is no longer used (a test number, one moved away). Only a stopped one: the live number is never one click away.
   *  The leads and every message stay on their leads; only the number's conversations go (the messages lose which company they came to),
   *  its touches keep the ad without the number, and the file records go (a stored file stays in the lead's attachments, on R2). */
  r.delete('/integrations/whatsapp/numbers/:id', async (req) => {
    const a = await admin(req);
    const n = isUuid(req.params.id) ? await one(db, `SELECT * FROM whatsapp_numbers WHERE id = $1`, [req.params.id]) : null;
    if (!n) throw notFound();
    if (n.active) throw new AppError('conflict', 'وقّف الرقم الأول، وبعدين امسحه', { reason: 'number_active' });
    const gone = await db.tx(async (q) => {
      const conv = await q.query(`SELECT id FROM whatsapp_conversations WHERE number_id = $1`, [n.id]);
      const ids = conv.rows.map((x) => x.id as string);
      const messages = ids.length ? (await q.query(`UPDATE lead_whatsapp SET conversation_id = NULL WHERE conversation_id = ANY($1::uuid[])`, [ids])).rowCount ?? 0 : 0;
      await q.query(`DELETE FROM whatsapp_media WHERE number_id = $1`, [n.id]);
      await q.query(`UPDATE lead_touches SET number_id = NULL WHERE number_id = $1`, [n.id]);
      await q.query(`DELETE FROM whatsapp_conversations WHERE number_id = $1`, [n.id]);
      await q.query(`DELETE FROM whatsapp_numbers WHERE id = $1`, [n.id]);
      await audit(q, a.id, 'integration.whatsapp_number_delete', 'whatsapp_number', n.id, undefined,
        { phoneNumberId: n.phone_number_id, wabaId: n.waba_id, company: n.company_name, conversations: ids.length, messages } as any);
      return { conversations: ids.length, messages };
    });
    return ok({ deleted: true, ...gone });
  });

  /** the dead letters and the failed files go back to the queue */
  r.post('/integrations/whatsapp/retry', async (req) => {
    const a = await admin(req);
    const now = clock();
    const e = await db.query(`UPDATE whatsapp_events SET state = 'pending', attempts = 0, next_at = $1 WHERE state = 'dead'`, [now]);
    const m = await db.query(`UPDATE whatsapp_media SET state = 'pending', attempts = 0, next_at = $1 WHERE state = 'failed'`, [now]);
    await audit(db, a.id, 'integration.whatsapp_retry', 'whatsapp_number', null as any, undefined, { events: e.rowCount, media: m.rowCount } as any);
    await runWhatsApp(db, now, 8000);
    if (splitMark(db) && await jobsInstalled(db)) await markDue(db, 'whatsapp');
    return ok({ events: e.rowCount ?? 0, media: m.rowCount ?? 0 });
  });
};
