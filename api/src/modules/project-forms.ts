import { ok, type Module } from '../ctx.ts';
import { one, type Q } from '../db.ts';
import { AppError, conflict, forbidden, invalid, notFound } from '../http/errors.ts';
import { isUuid, obj, oneOf, str } from '../http/validate.ts';
import { audit, authenticate, can, has, type Actor } from '../auth/context.ts';
import { local } from '../lib/time.ts';
import { assertRefs, logoRef, materialize, readHtmlImage, storeHtmlImage } from '../lib/html-images.ts';
import { canHrOperate, canOffice } from './cash.ts';
import { DEFAULTS } from '../lib/project-form-defaults.ts';
import { FIELD_GROUPS, FIELDS, rawValues } from '../lib/project-form-fields.ts';
import { cleanPage, cleanTemplateHtml, fieldsIn, PROJECT_CATALOG, resolveHtml } from '../lib/project-form-html.ts';
import { buildPrintHtml } from '../lib/project-form-print.ts';
import { pinTo, sideRead } from '../split/outbox.ts';

/**
 * استمارات مشاريع — db/migrations/107_project_documents.sql.
 *
 * Each project has two independent default templates (استمارة حجز / استمارة تعاقد), created for a new project and,
 * for the projects that existed before, on first use (or all at once from «تجهيز القوالب») — idempotently: the
 * partial unique index on (project_id, kind) WHERE is_default makes a second copy impossible.
 *
 * A template has an editable draft (autosaved, with a revision number: a save based on an older revision is refused
 * with 409, never silently overwritten) and immutable published versions, one of them current. A document is generated
 * from the current version for one unit (ex_units — a reservation and its contract are one row): it keeps the HTML, the
 * page settings and the values written in at that moment, so editing the template later never changes it, and it is
 * never regenerated unless asked (the old one is kept, marked superseded). Generating or finalizing a document changes
 * nothing about the unit, its approvals, payments or status.
 *
 * Who sees a unit is exactly the rule of the exclusive module: المالك / المدير العام and the accountant see every unit,
 * a salesperson his own units while he may still reserve. The client's phone / national ID / address follow
 * exclusive.view_client.
 */

type Kind = 'booking' | 'contract' | 'cancellation';
const KINDS = ['booking', 'contract', 'cancellation'] as const;
const KIND_AR: Record<Kind, string> = { booking: 'استمارة حجز', contract: 'استمارة تعاقد', cancellation: 'استمارة إلغاء حجز' };
/** «استمارة إلغاء حجز» (114): the client signs it when the money is given back — so once the cancellation is approved and
 *  the refund is paid (its amount and نقدي / بنك come from that payment; nothing is written in by hand) */
const cancellationReady = (u: any) => u.status === 'cancelled' && Number(u.refunded) > 0;
const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : v == null ? null : String(v));

// ------------------------------------------------------------------ permissions
const tplView = (a: Actor) => has(a, 'forms.templates.view') || has(a, 'forms.templates.edit');
const tplEdit = (a: Actor) => has(a, 'forms.templates.edit');
const tplVersions = (a: Actor) => has(a, 'forms.templates.versions');
const tplArchive = (a: Actor) => has(a, 'forms.templates.archive');
const docGenerate = (a: Actor, k: Kind) => has(a, k === 'contract' ? 'forms.documents.generate_contract' : 'forms.documents.generate_booking');
const docEdit = (a: Actor) => has(a, 'forms.documents.edit');
const docExport = (a: Actor) => has(a, 'forms.documents.export');
const docAny = (a: Actor) => docEdit(a) || docExport(a) || docGenerate(a, 'booking') || docGenerate(a, 'contract');
/** the client's contact / identity details — the same permission as the unit screens */
const canClient = (a: Actor) => can(a, 'exclusive.view_client', null);
/** the exclusive module's rule: every unit for المالك / المدير العام and the accountant; a salesperson his own */
const seesUnit = (a: Actor, u: { sales_id: string | null }) =>
  canOffice(a) || canHrOperate(a) || (u.sales_id === a.id && (has(a, 'exclusive.reserve') || canOffice(a)));
const CLIENT_FIELDS = new Set(FIELDS.filter((f) => f.restricted === 'client').map((f) => f.key));

// ------------------------------------------------------------------ installed? (the API runs before the migration too)
let installedAt = 0;
let installed = false;
async function requireInstalled(q: Q) {
  if (installed) return;
  if (Date.now() - installedAt < 30_000 && installedAt) throw notInstalled();
  const r = await one(q, `SELECT to_regclass('public.project_form_documents') IS NOT NULL AS ok`);
  installedAt = Date.now();
  installed = !!r?.ok;
  if (!installed) throw notInstalled();
}
const notInstalled = () => new AppError('service_unavailable', 'استمارات المشاريع لسه مش متفعلة على قاعدة البيانات', { reason: 'not_installed' });
/** for the tests: forget the cached state */
export const resetProjectFormsInstalled = () => { installed = false; installedAt = 0; };

// ------------------------------------------------------------------ provisioning
let kindsCache: { at: number; kinds: Kind[] } | null = null;
/** the kinds this database accepts: «إلغاء حجز» only once 114 widened the check (an older database keeps the two) */
async function kindsHere(q: Q): Promise<Kind[]> {
  if (kindsCache && Date.now() - kindsCache.at < 60_000) return kindsCache.kinds;
  const r = await one(q, `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'project_form_templates_kind'`);
  const kinds = KINDS.filter((k) => k !== 'cancellation' || String(r?.def ?? '').includes('cancellation'));
  kindsCache = { at: Date.now(), kinds };
  return kinds;
}
/** for the tests: forget the cached kinds */
export const resetProjectFormKinds = () => { kindsCache = null; };
/**
 * The project's two default templates, created once (each with its version 1, current). Safe to call any number of
 * times and from two requests at once: the second insert finds the default already there and does nothing.
 */
export async function ensureDefaults(q: Q, projectId: string, actorId: string | null): Promise<number> {
  let created = 0;
  // the project must exist (the template keeps its id as a historical reference, not a foreign key — 107)
  const p = await one(q, `SELECT name FROM commission_projects WHERE id = $1`, [projectId]);
  if (!p) return 0;
  for (const kind of await kindsHere(q)) {
    const d = DEFAULTS[kind];
    const t = await one(q, `
      INSERT INTO project_form_templates (project_id, project_name, kind, name, is_default, draft_html, draft_page, created_by, updated_by)
      VALUES ($1, $7, $2, $3, true, $4, $5, $6, $6)
      ON CONFLICT (project_id, kind) WHERE is_default DO NOTHING RETURNING id`,
      [projectId, kind, d.name, d.html, JSON.stringify(d.page), actorId, p.name]);
    if (!t) continue;
    const v = await one(q, `INSERT INTO project_form_template_versions (template_id, version_no, html, page, note, created_by)
                            VALUES ($1, 1, $2, $3, 'القالب الافتراضي', $4) RETURNING id`, [t.id, d.html, JSON.stringify(d.page), actorId]);
    await q.query(`UPDATE project_form_templates SET current_version_id = $2 WHERE id = $1`, [t.id, v.id]);
    await audit(q, actorId, 'project_forms.template.created', 'project_form_template', t.id, undefined, { projectId, kind, default: true, version: 1 });
    created++;
  }
  return created;
}

/** Called right after a project is created (exclusive.ts). Never fails the project's creation. */
export async function provisionNewProject(db: { tx: <T>(fn: (q: Q) => Promise<T>) => Promise<T> } & Q, projectId: string, actorId: string) {
  try {
    const r = await one(db, `SELECT to_regclass('public.project_form_templates') IS NOT NULL AS ok`);
    if (!r?.ok) return;
    await db.tx((q) => ensureDefaults(q, projectId, actorId));
  } catch (e) {
    console.error(JSON.stringify({ msg: 'project_forms.provision_failed', projectId, error: String((e as Error)?.message ?? e) }));
  }
}

// ------------------------------------------------------------------ loading / shaping
async function loadTemplate(q: Q, id: string, lock = false) {
  if (!isUuid(id)) throw notFound();
  const t = await one(q, `SELECT t.*, COALESCE(p.name, t.project_name) AS project_name, (p.id IS NULL) AS project_gone,
      v.version_no AS current_version_no, v.html AS current_html, v.page AS current_page, ub.full_name AS updated_by_name
    FROM project_form_templates t LEFT JOIN commission_projects p ON p.id = t.project_id
    LEFT JOIN project_form_template_versions v ON v.id = t.current_version_id
    LEFT JOIN employees ub ON ub.id = t.updated_by
    WHERE t.id = $1 ${lock ? 'FOR UPDATE OF t' : ''}`, [id]);
  if (!t) throw notFound();
  return t;
}

function shapeTemplate(t: any, full = false) {
  const changed = t.current_html == null || t.current_html !== t.draft_html || JSON.stringify(t.current_page) !== JSON.stringify(t.draft_page);
  return {
    id: t.id, projectId: t.project_id, projectName: t.project_name, kind: t.kind, kindAr: KIND_AR[t.kind as Kind], name: t.name,
    isDefault: t.is_default, status: t.status, currentVersionId: t.current_version_id, currentVersionNo: t.current_version_no ?? null,
    draftRev: t.draft_rev, unpublishedChanges: changed, updatedAt: iso(t.updated_at), updatedByName: t.updated_by_name ?? null,
    archivedAt: iso(t.archived_at),
    ...(full ? { draftHtml: t.draft_html, draftPage: t.draft_page } : {}),
  };
}

async function loadUnitRow(q: Q, unitId: string) {
  if (!isUuid(unitId)) throw notFound();
  const u = await one(q, `
    SELECT u.*, p.name AS project_name, p.owner_name, p.kind AS project_kind, p.developer_id, d.name AS developer_name, s.full_name AS sales_name,
           (SELECT x.payment_method FROM ex_payments x WHERE x.unit_id = u.id AND x.kind = 'reservation' ORDER BY x.created_at LIMIT 1) AS deposit_method,
           COALESCE((SELECT sum(x.amount_egp) FROM cash_expenses x WHERE x.ex_unit_id = u.id AND x.ex_kind = 'refund' AND x.status = 'posted'), 0) AS refunded,
           (SELECT CASE WHEN count(DISTINCT x.payment_method) = 1 THEN min(x.payment_method) ELSE 'mixed' END
              FROM cash_expenses x WHERE x.ex_unit_id = u.id AND x.ex_kind = 'refund' AND x.status = 'posted') AS refund_method,
           (SELECT max(x.occurred_at) FROM cash_expenses x WHERE x.ex_unit_id = u.id AND x.ex_kind = 'refund' AND x.status = 'posted') AS refund_at
    FROM ex_units u JOIN commission_projects p ON p.id = u.project_id
    LEFT JOIN developers d ON d.id = p.developer_id LEFT JOIN employees s ON s.id = u.sales_id
    WHERE u.id = $1`, [unitId]);
  if (!u) throw notFound();
  return u;
}

/**
 * The logos a document shows, as R2 references (html-images.ts): the developer's logo (realestate) and the company's
 * (core), each copied ONCE into form_image (finance) and reused by every document after — a document keeps the logo
 * it was made with even when the developer's logo changes later. Never an embedded image. Called OUTSIDE any
 * transaction (an upload must not happen inside one). A logo that cannot be read right now: no logo (never another
 * company's), as before.
 */
async function unitLogos(db: Q, developerId: string | null, by: string): Promise<{ developer: string | null; office: string | null }> {
  const developer = async () => {
    if (!developerId) return null;
    const x = (await sideRead(db, `SELECT data_file_id FROM developer_images WHERE developer_id = $1 AND kind = 'logo'`, [developerId])).rows[0];
    return x?.data_file_id ? logoRef(db, String(x.data_file_id), 'developer_image', by) : null;
  };
  const office = async () => {
    const x = await one(db, `SELECT data_file_id FROM company_assets WHERE key = 'logo'`);
    return x?.data_file_id ? logoRef(db, String(x.data_file_id), 'company_logo', by) : null;
  };
  // a logo whose file is gone prints without it (as before); R2 unavailable is a 503, never a document silently without it
  const soft = (e: unknown) => { if (e instanceof AppError && e.code === 'service_unavailable') throw e; return null; };
  return { developer: await developer().catch(soft), office: await office().catch(soft) };
}

/** The unit's values as of now, the fields this person may not see, and the formatted day. */
async function unitValues(q: Q, a: Actor, u: any, now: Date, logos: { developer: string | null; office: string | null }) {
  const row = { ...u, reserved_on: local(new Date(u.created_at)).date,
    contracted_local: u.contracted_at ? local(new Date(u.contracted_at)).date : null,
    cancelled_local: u.cancelled_at ? local(new Date(u.cancelled_at)).date : null,
    refund_local: u.refund_at ? local(new Date(u.refund_at)).date : null };
  const values = rawValues(row, local(now).date, logos.developer, logos.office);
  const withheld = canClient(a) ? new Set<string>() : CLIENT_FIELDS;
  return { values, withheld };
}

function shapeDoc(d: any, full = false) {
  return {
    id: d.id, unitId: d.unit_id, projectId: d.project_id, projectName: d.project_name || null, unitLabel: d.unit_label || null, kind: d.kind, kindAr: KIND_AR[d.kind as Kind], templateId: d.template_id,
    templateName: d.template_name ?? null, templateVersionId: d.template_version_id, versionNo: d.version_no, status: d.status, rev: d.rev,
    restricted: d.restricted, createdAt: iso(d.created_at), createdByName: d.created_by_name ?? null, updatedAt: iso(d.updated_at),
    updatedByName: d.updated_by_name ?? null, finalizedAt: iso(d.finalized_at), supersededAt: iso(d.superseded_at),
    ...(full ? { html: d.html, page: d.page, fieldValues: d.field_values } : {}),
  };
}

async function loadDoc(q: Q, id: string, lock = false) {
  if (!isUuid(id)) throw notFound();
  const d = await one(q, `SELECT d.*, t.name AS template_name, cb.full_name AS created_by_name, ub.full_name AS updated_by_name
    FROM project_form_documents d JOIN project_form_templates t ON t.id = d.template_id
    LEFT JOIN employees cb ON cb.id = d.created_by LEFT JOIN employees ub ON ub.id = d.updated_by
    WHERE d.id = $1 ${lock ? 'FOR UPDATE OF d' : ''}`, [id]);
  if (!d) throw notFound();
  return d;
}

/** a document is seen by who sees its unit; one holding the client's details only with exclusive.view_client */
async function docAccess(q: Q, a: Actor, d: any) {
  const u = await one(q, `SELECT id, sales_id FROM ex_units WHERE id = $1`, [d.unit_id]);
  // the unit no longer exists (the owner's data reset empties the units; the document is kept): the office reads it
  if (!u ? !canOffice(a) : !seesUnit(a, u)) throw notFound();
  if (d.restricted && !canClient(a)) throw forbidden('المستند فيه بيانات العميل (التليفون / الرقم القومي / العنوان) — محتاج صلاحية عرضها');
}

function revOf(b: Record<string, unknown>) {
  const r = Number(b.rev);
  if (!Number.isInteger(r) || r < 1) throw invalid('رقم المراجعة ناقص', { field: 'rev' });
  return r;
}
const revConflict = (rev: number, at: unknown, by: unknown) =>
  new AppError('conflict', 'اتعدّل المستند ده من مكان تاني بعد ما فتحته — افتح أحدث نسخة الأول', { reason: 'rev_conflict', rev, updatedAt: iso(at), updatedByName: by ?? null });

/** «تعديل» is recorded once per person per 10 minutes for the same item (autosave runs every few seconds) */
async function auditEdit(q: Q, a: Actor, action: string, entity: string, id: string, after: Record<string, unknown>, now: Date) {
  const recent = await one(q, `SELECT 1 FROM audit_log WHERE actor_id = $1 AND action = $2 AND entity_id = $3 AND at > $4 LIMIT 1`,
    [a.id, action, id, new Date(now.getTime() - 10 * 60_000)]);
  if (!recent) await audit(q, a.id, action, entity, id, undefined, after);
}

// ------------------------------------------------------------------ routes
export const projectFormsModule: Module = (r, { db, clock }) => {
  r.get('/project-forms/fields', async (req) => {
    const a = await authenticate(db, req);
    if (!tplView(a) && !docAny(a)) throw forbidden();
    const client = canClient(a);
    return ok({ groups: FIELD_GROUPS, fields: FIELDS.map((f) => ({ ...f, allowed: !f.restricted || client })) });
  });

  r.get('/project-forms/projects', async (req) => {
    const a = await authenticate(db, req);
    if (!tplView(a)) throw forbidden();
    await requireInstalled(db);
    const rows = await db.query(`
      SELECT p.id, p.name, p.kind, p.status, d.name AS developer_name,
             (SELECT count(*)::int FROM project_form_templates t WHERE t.project_id = p.id AND t.status = 'active') AS active_templates,
             (SELECT count(*)::int FROM project_form_templates t WHERE t.project_id = p.id AND t.status = 'archived') AS archived_templates,
             (SELECT count(*)::int FROM project_form_templates t WHERE t.project_id = p.id AND t.is_default) AS defaults
      FROM commission_projects p LEFT JOIN developers d ON d.id = p.developer_id
      WHERE p.status NOT IN ('archived', 'merged')   -- 117/118: an archived / merged project is in no list
      ORDER BY (p.status = 'active') DESC, p.name`);
    const nKinds = (await kindsHere(db)).length;
    return ok({
      projects: rows.rows.map((p) => ({ id: p.id, name: p.name, kind: p.kind, status: p.status, developerName: p.developer_name,
        activeTemplates: p.active_templates, archivedTemplates: p.archived_templates, initialized: p.defaults >= nKinds })),
      can: { edit: tplEdit(a), versions: tplVersions(a), archive: tplArchive(a) },
    });
  });

  /** «تجهيز القوالب»: the two default templates for every project that has not got them yet (nothing else is touched) */
  r.post('/project-forms/initialize', async (req) => {
    const a = await authenticate(db, req);
    if (!tplEdit(a)) throw forbidden();
    await requireInstalled(db);
    const ids = (await db.query(`SELECT p.id FROM commission_projects p
      WHERE p.status NOT IN ('archived', 'merged') AND (SELECT count(*) FROM project_form_templates t WHERE t.project_id = p.id AND t.is_default) < $1 ORDER BY p.created_at`,
      [(await kindsHere(db)).length])).rows.map((x) => x.id);
    let created = 0;
    for (const id of ids) created += await db.tx((q) => ensureDefaults(q, id, a.id));
    return ok({ projects: ids.length, created });
  });

  r.get('/project-forms/projects/:id/templates', async (req) => {
    const a = await authenticate(db, req);
    if (!tplView(a)) throw forbidden();
    await requireInstalled(db);
    if (!isUuid(req.params.id)) throw notFound();
    const p = await one(db, `SELECT id, name, kind FROM commission_projects WHERE id = $1`, [req.params.id]);
    if (!p) throw notFound();
    await db.tx((q) => ensureDefaults(q, p.id, a.id)); // an existing project's defaults, on first use
    const rows = await db.query(`SELECT t.*, p.name AS project_name, v.version_no AS current_version_no, v.html AS current_html, v.page AS current_page,
        ub.full_name AS updated_by_name
      FROM project_form_templates t JOIN commission_projects p ON p.id = t.project_id
      LEFT JOIN project_form_template_versions v ON v.id = t.current_version_id LEFT JOIN employees ub ON ub.id = t.updated_by
      WHERE t.project_id = $1 ORDER BY t.kind, t.is_default DESC, t.status, t.created_at`, [p.id]);
    return ok({ project: { id: p.id, name: p.name, kind: p.kind }, templates: rows.rows.map((t) => shapeTemplate(t)),
      can: { edit: tplEdit(a), versions: tplVersions(a), archive: tplArchive(a) } });
  });

  r.get('/project-forms/templates/:id', async (req) => {
    const a = await authenticate(db, req);
    if (!tplView(a)) throw forbidden();
    await requireInstalled(db);
    const t = await loadTemplate(db, req.params.id);
    const versions = await db.query(`SELECT v.id, v.version_no, v.note, v.created_at, e.full_name AS created_by_name
      FROM project_form_template_versions v LEFT JOIN employees e ON e.id = v.created_by WHERE v.template_id = $1 ORDER BY v.version_no DESC`, [t.id]);
    return ok({
      template: shapeTemplate(t, true),
      versions: versions.rows.map((v) => ({ id: v.id, versionNo: v.version_no, note: v.note, createdAt: iso(v.created_at), createdByName: v.created_by_name,
        current: v.id === t.current_version_id })),
      can: { edit: tplEdit(a) && t.status === 'active', versions: tplVersions(a) && t.status === 'active', archive: tplArchive(a) },
    });
  });

  r.get('/project-forms/templates/:id/versions/:vid', async (req) => {
    const a = await authenticate(db, req);
    if (!tplView(a)) throw forbidden();
    await requireInstalled(db);
    if (!isUuid(req.params.id) || !isUuid(req.params.vid)) throw notFound();
    const v = await one(db, `SELECT * FROM project_form_template_versions WHERE id = $1 AND template_id = $2`, [req.params.vid, req.params.id]);
    if (!v) throw notFound();
    return ok({ version: { id: v.id, versionNo: v.version_no, note: v.note, html: v.html, page: v.page, createdAt: iso(v.created_at) } });
  });

  /** autosave / «حفظ» of the draft — refused (409) when someone saved a newer revision meanwhile */
  r.put('/project-forms/templates/:id/draft', async (req) => {
    const a = await authenticate(db, req);
    if (!tplEdit(a)) throw forbidden();
    await requireInstalled(db);
    const b = obj(req.body);
    const rev = revOf(b);
    const html = cleanTemplateHtml(b.html);
    const page = cleanPage(b.page);
    await assertRefs(db, 'form_image', html, page.header, page.footer);
    const t = await db.tx(async (q) => {
      const t = await loadTemplate(q, req.params.id, true);
      if (t.status !== 'active') throw conflict('القالب ده مؤرشف — استرجعه الأول');
      if (t.draft_rev !== rev) throw revConflict(t.draft_rev, t.updated_at, t.updated_by_name);
      await q.query(`UPDATE project_form_templates SET draft_html = $2, draft_page = $3, draft_rev = draft_rev + 1, updated_by = $4, updated_at = $5
                     WHERE id = $1`, [t.id, html, JSON.stringify(page), a.id, clock()]);
      await auditEdit(q, a, 'project_forms.template.edited', 'project_form_template', t.id, { rev: rev + 1 }, clock());
      return loadTemplate(q, t.id);
    });
    return ok({ template: shapeTemplate(t, true) });
  });

  /** «اعتماد إصدار»: the draft becomes a new immutable version, and the current one */
  r.post('/project-forms/templates/:id/publish', async (req) => {
    const a = await authenticate(db, req);
    if (!tplVersions(a)) throw forbidden();
    await requireInstalled(db);
    const b = obj(req.body);
    const rev = revOf(b);
    const note = (str(b, 'note', { optional: true, max: 300 }) ?? '').trim();
    const out = await db.tx(async (q) => {
      const t = await loadTemplate(q, req.params.id, true);
      if (t.status !== 'active') throw conflict('القالب ده مؤرشف — استرجعه الأول');
      if (t.draft_rev !== rev) throw revConflict(t.draft_rev, t.updated_at, t.updated_by_name);
      // the stored draft is published as it is (it was cleaned when saved); re-checked in case the catalog changed
      cleanTemplateHtml(t.draft_html);
      const no = (await one(q, `SELECT COALESCE(max(version_no), 0) + 1 AS n FROM project_form_template_versions WHERE template_id = $1`, [t.id])).n;
      const v = await one(q, `INSERT INTO project_form_template_versions (template_id, version_no, html, page, note, created_by, created_at)
                              VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id, version_no`, [t.id, no, t.draft_html, JSON.stringify(t.draft_page), note, a.id, clock()]);
      await q.query(`UPDATE project_form_templates SET current_version_id = $2, updated_by = $3, updated_at = $4 WHERE id = $1`, [t.id, v.id, a.id, clock()]);
      await audit(q, a.id, 'project_forms.template.version_published', 'project_form_template', t.id,
        { versionId: t.current_version_id, versionNo: t.current_version_no }, { versionId: v.id, versionNo: v.version_no, note });
      return loadTemplate(q, t.id);
    });
    return ok({ template: shapeTemplate(out, true) }, 201);
  });

  /** «اجعله الإصدار الحالي»: an earlier (or later) version becomes the one documents are generated from */
  r.post('/project-forms/templates/:id/current', async (req) => {
    const a = await authenticate(db, req);
    if (!tplVersions(a)) throw forbidden();
    await requireInstalled(db);
    const b = obj(req.body);
    const vid = str(b, 'versionId', { min: 36, max: 36 })!;
    const out = await db.tx(async (q) => {
      const t = await loadTemplate(q, req.params.id, true);
      if (t.status !== 'active') throw conflict('القالب ده مؤرشف — استرجعه الأول');
      const v = await one(q, `SELECT id, version_no FROM project_form_template_versions WHERE id = $1 AND template_id = $2`, [vid, t.id]);
      if (!v) throw invalid('الإصدار ده مش من القالب ده', { field: 'versionId' });
      await q.query(`UPDATE project_form_templates SET current_version_id = $2, updated_by = $3, updated_at = $4 WHERE id = $1`, [t.id, v.id, a.id, clock()]);
      await audit(q, a.id, 'project_forms.template.version_changed', 'project_form_template', t.id,
        { versionId: t.current_version_id, versionNo: t.current_version_no }, { versionId: v.id, versionNo: v.version_no });
      return loadTemplate(q, t.id);
    });
    return ok({ template: shapeTemplate(out, true) });
  });

  /** «افتح الإصدار في المسودة»: a version's content back into the draft (nothing is published until «اعتماد») */
  r.post('/project-forms/templates/:id/revert', async (req) => {
    const a = await authenticate(db, req);
    if (!tplEdit(a)) throw forbidden();
    await requireInstalled(db);
    const b = obj(req.body);
    const rev = revOf(b);
    const vid = str(b, 'versionId', { min: 36, max: 36 })!;
    const out = await db.tx(async (q) => {
      const t = await loadTemplate(q, req.params.id, true);
      if (t.status !== 'active') throw conflict('القالب ده مؤرشف — استرجعه الأول');
      if (t.draft_rev !== rev) throw revConflict(t.draft_rev, t.updated_at, t.updated_by_name);
      const v = await one(q, `SELECT * FROM project_form_template_versions WHERE id = $1 AND template_id = $2`, [vid, t.id]);
      if (!v) throw invalid('الإصدار ده مش من القالب ده', { field: 'versionId' });
      await q.query(`UPDATE project_form_templates SET draft_html = $2, draft_page = $3, draft_rev = draft_rev + 1, updated_by = $4, updated_at = $5 WHERE id = $1`,
        [t.id, v.html, JSON.stringify(v.page), a.id, clock()]);
      await audit(q, a.id, 'project_forms.template.edited', 'project_form_template', t.id, undefined, { fromVersion: v.version_no, rev: rev + 1 });
      return loadTemplate(q, t.id);
    });
    return ok({ template: shapeTemplate(out, true) });
  });

  r.patch('/project-forms/templates/:id', async (req) => {
    const a = await authenticate(db, req);
    if (!tplEdit(a)) throw forbidden();
    await requireInstalled(db);
    const name = str(obj(req.body), 'name', { min: 1, max: 120 })!.trim();
    if (!name) throw invalid('اكتب اسم القالب', { field: 'name' });
    const out = await db.tx(async (q) => {
      const t = await loadTemplate(q, req.params.id, true);
      await q.query(`UPDATE project_form_templates SET name = $2, updated_by = $3, updated_at = $4 WHERE id = $1`, [t.id, name, a.id, clock()]);
      await audit(q, a.id, 'project_forms.template.renamed', 'project_form_template', t.id, { name: t.name }, { name });
      return loadTemplate(q, t.id);
    });
    return ok({ template: shapeTemplate(out) });
  });

  /** «نسخ»: a new template of the same project and kind, its draft and version 1 from the source's current version */
  r.post('/project-forms/templates/:id/duplicate', async (req) => {
    const a = await authenticate(db, req);
    if (!tplEdit(a)) throw forbidden();
    await requireInstalled(db);
    const b = obj(req.body);
    const out = await db.tx(async (q) => {
      const s = await loadTemplate(q, req.params.id);
      const name = ((str(b, 'name', { optional: true, max: 120 }) ?? '').trim() || `${s.name} (نسخة)`).slice(0, 120);
      const html = s.current_html ?? s.draft_html;
      const page = s.current_html != null ? s.current_page : s.draft_page;
      const t = await one(q, `INSERT INTO project_form_templates (project_id, project_name, kind, name, is_default, draft_html, draft_page, created_by, updated_by, created_at, updated_at)
                              VALUES ($1,$8,$2,$3,false,$4,$5,$6,$6,$7,$7) RETURNING id`, [s.project_id, s.kind, name, html, JSON.stringify(page), a.id, clock(), s.project_name ?? '']);
      const v = await one(q, `INSERT INTO project_form_template_versions (template_id, version_no, html, page, note, created_by, created_at)
                              VALUES ($1, 1, $2, $3, $4, $5, $6) RETURNING id`, [t.id, html, JSON.stringify(page), `نسخة من «${s.name}»`, a.id, clock()]);
      await q.query(`UPDATE project_form_templates SET current_version_id = $2 WHERE id = $1`, [t.id, v.id]);
      await audit(q, a.id, 'project_forms.template.created', 'project_form_template', t.id, undefined, { duplicateOf: s.id, name });
      return loadTemplate(q, t.id);
    });
    return ok({ template: shapeTemplate(out) }, 201);
  });

  /** «القالب الافتراضي»: the one generated documents of this kind use unless another is picked */
  r.post('/project-forms/templates/:id/default', async (req) => {
    const a = await authenticate(db, req);
    if (!tplEdit(a)) throw forbidden();
    await requireInstalled(db);
    const out = await db.tx(async (q) => {
      const t = await loadTemplate(q, req.params.id, true);
      if (t.status !== 'active' || !t.current_version_id) throw conflict('القالب لازم يكون نشط وله إصدار معتمد');
      if (!t.is_default) {
        await q.query(`UPDATE project_form_templates SET is_default = false, updated_by = $3, updated_at = $4
                       WHERE project_id = $1 AND kind = $2 AND is_default`, [t.project_id, t.kind, a.id, clock()]);
        await q.query(`UPDATE project_form_templates SET is_default = true, updated_by = $2, updated_at = $3 WHERE id = $1`, [t.id, a.id, clock()]);
        await audit(q, a.id, 'project_forms.template.default', 'project_form_template', t.id, undefined, { projectId: t.project_id, kind: t.kind });
      }
      return loadTemplate(q, t.id);
    });
    return ok({ template: shapeTemplate(out) });
  });

  for (const act of ['archive', 'restore'] as const) {
    r.post(`/project-forms/templates/:id/${act}`, async (req) => {
      const a = await authenticate(db, req);
      if (!tplArchive(a)) throw forbidden();
      await requireInstalled(db);
      const out = await db.tx(async (q) => {
        const t = await loadTemplate(q, req.params.id, true);
        if (act === 'archive') {
          if (t.status === 'archived') throw conflict('القالب مؤرشف بالفعل');
          if (t.is_default) throw conflict('ده القالب الافتراضي — اختار قالب افتراضي تاني الأول');
          await q.query(`UPDATE project_form_templates SET status = 'archived', archived_by = $2, archived_at = $3, updated_by = $2, updated_at = $3 WHERE id = $1`,
            [t.id, a.id, clock()]);
        } else {
          if (t.status === 'active') throw conflict('القالب نشط بالفعل');
          await q.query(`UPDATE project_form_templates SET status = 'active', archived_by = NULL, archived_at = NULL, updated_by = $2, updated_at = $3 WHERE id = $1`,
            [t.id, a.id, clock()]);
        }
        await audit(q, a.id, act === 'archive' ? 'project_forms.template.archived' : 'project_forms.template.restored', 'project_form_template', t.id,
          { status: t.status }, { status: act === 'archive' ? 'archived' : 'active' });
        return loadTemplate(q, t.id);
      });
      return ok({ template: shapeTemplate(out) });
    });
  }

  /** «معاينة ببيانات وحدة»: the template (its draft when sent, else the current version) filled from a unit — nothing saved */
  r.post('/project-forms/templates/:id/preview', async (req) => {
    const a = await authenticate(db, req);
    if (!tplView(a)) throw forbidden();
    await requireInstalled(db);
    const b = obj(req.body);
    const t = await loadTemplate(db, req.params.id);
    const u = await loadUnitRow(db, str(b, 'unitId', { min: 36, max: 36 })!);
    if (u.project_id !== t.project_id || !seesUnit(a, u)) throw notFound();
    const html = b.html !== undefined ? cleanTemplateHtml(b.html) : t.current_html ?? t.draft_html;
    const page = b.page !== undefined ? cleanPage(b.page) : t.current_page ?? t.draft_page;
    if (b.html !== undefined) await assertRefs(db, 'form_image', html, page.header ?? '', page.footer ?? '');
    const { values, withheld } = await unitValues(db, a, u, clock(), await unitLogos(db, u.developer_id, a.id));
    const res = resolveHtml(html, values, withheld);
    return ok({ html: res.html, page: { ...page, header: resolveHtml(page.header ?? '', values, withheld).html, footer: resolveHtml(page.footer ?? '', values, withheld).html } });
  });

  /**
   * «معاينة / طباعة»: the printable page of HTML + page settings the person already has (a template draft, a version or a
   * document they opened). engine 'paged' = the web app (Paged.js); 'native' = Android (no script). Nothing is saved.
   */
  /**
   * An image for a template / document (the editor uploads it first, then inserts its reference): R2 only, stored once
   * per distinct picture (the same picture again returns the same reference).
   */
  r.post('/project-forms/images', async (req) => {
    const a = await authenticate(db, req);
    if (!tplEdit(a) && !docEdit(a)) throw forbidden();
    await requireInstalled(db);
    const raw = String(obj(req.body).data ?? '').replace(/^data:[^,]*,/, '');
    if (!raw || raw.length > 2_800_000 || !/^[A-Za-z0-9+/=\s]+$/.test(raw)) throw invalid('الصورة مش سليمة أو كبيرة', { field: 'data' });
    const img = await storeHtmlImage(db, 'form_image', Buffer.from(raw, 'base64'), a.id);
    if (!img.reused) await audit(db, a.id, 'project_forms.image.uploaded', 'file', img.id, undefined, { kind: 'form_image' });
    return ok({ id: img.id, ref: img.ref, reused: img.reused }, img.reused ? 200 : 201);
  });

  /** an image of the templates / documents — only an image of that table, for someone who works with the forms */
  r.get('/project-forms/images/:id', async (req) => {
    const a = await authenticate(db, req);
    if (!tplView(a) && !docAny(a)) throw forbidden();
    const img = await readHtmlImage(db, 'form_image', req.params.id);
    return { binary: img.bytes, contentType: img.mime };
  });

  r.post('/project-forms/render', async (req) => {
    const a = await authenticate(db, req);
    if (!tplView(a) && !docAny(a)) throw forbidden();
    const b = obj(req.body);
    const engine = oneOf(b, 'engine', ['paged', 'native'] as const)!;
    const title = (str(b, 'title', { optional: true, max: 200 }) ?? '').trim() || 'مستند';
    const html = cleanTemplateHtml(b.html);
    // the printed page carries the images themselves (read from R2 now); nothing of it is stored
    return ok({ html: await materialize(db, 'form_image', buildPrintHtml(html, b.page, engine, title)) });
  });

  // ------------------------------------------------------------------ documents kept after their unit was removed
  // (the owner's data reset empties the units and projects; the documents stay — 107). The office reads them here.
  r.get('/project-forms/kept-documents', async (req) => {
    const a = await authenticate(db, req);
    if (!docAny(a) || !canOffice(a)) throw forbidden();
    await requireInstalled(db);
    const docs = await db.query(`SELECT d.id, d.unit_id, d.project_id, d.project_name, d.unit_label, d.kind, d.template_id, d.template_version_id,
        d.version_no, d.status, d.rev, d.restricted, d.created_at, d.updated_at, d.finalized_at, d.superseded_at, t.name AS template_name,
        cb.full_name AS created_by_name, ub.full_name AS updated_by_name
      FROM project_form_documents d JOIN project_form_templates t ON t.id = d.template_id
      LEFT JOIN employees cb ON cb.id = d.created_by LEFT JOIN employees ub ON ub.id = d.updated_by
      WHERE NOT EXISTS (SELECT 1 FROM ex_units u WHERE u.id = d.unit_id) ORDER BY d.created_at DESC LIMIT 500`);
    return ok({ documents: docs.rows.map((d) => shapeDoc(d)) });
  });

  // ------------------------------------------------------------------ generated documents
  r.get('/project-forms/units/:id/documents', async (req) => {
    const a = await authenticate(db, req);
    if (!docAny(a)) throw forbidden();
    await requireInstalled(db);
    const u = await loadUnitRow(db, req.params.id);
    if (!seesUnit(a, u)) throw notFound();
    await db.tx((q) => ensureDefaults(q, u.project_id, a.id));
    const docs = await db.query(`SELECT d.id, d.unit_id, d.project_id, d.kind, d.template_id, d.template_version_id, d.version_no, d.status, d.rev, d.restricted,
        d.created_at, d.updated_at, d.finalized_at, d.superseded_at, t.name AS template_name, cb.full_name AS created_by_name, ub.full_name AS updated_by_name
      FROM project_form_documents d JOIN project_form_templates t ON t.id = d.template_id
      LEFT JOIN employees cb ON cb.id = d.created_by LEFT JOIN employees ub ON ub.id = d.updated_by
      WHERE d.unit_id = $1 ORDER BY d.kind, d.created_at DESC`, [u.id]);
    const tpls = await db.query(`SELECT t.id, t.kind, t.name, t.is_default, v.version_no FROM project_form_templates t
      JOIN project_form_template_versions v ON v.id = t.current_version_id
      WHERE t.project_id = $1 AND t.status = 'active' ORDER BY t.kind, t.is_default DESC, t.name`, [u.project_id]);
    const status = u.status as string;
    return ok({
      unit: { id: u.id, unitNo: u.unit_no, projectId: u.project_id, projectName: u.project_name, clientName: u.client_name, status },
      documents: docs.rows.map((d) => shapeDoc(d)),
      templates: tpls.rows.map((t) => ({ id: t.id, kind: t.kind, name: t.name, isDefault: t.is_default, versionNo: t.version_no })),
      can: {
        generateBooking: docGenerate(a, 'booking') && status !== 'cancelled',
        generateContract: docGenerate(a, 'contract') && CONTRACT_OK.includes(status),
        generateCancellation: docGenerate(a, 'cancellation') && cancellationReady(u) && (await kindsHere(db)).includes('cancellation'),
        edit: docEdit(a), export: docExport(a), viewClient: canClient(a),
      },
    });
  });

  /**
   * «إنشاء»: a document from the template's current version, filled from the unit as it is now. When the unit already
   * has a live document of this kind it is returned (409 + its id) — a new one replaces it only with regenerate: true,
   * and the old one is kept (superseded).
   */
  r.post('/project-forms/units/:id/generate', async (req) => {
    const a = await authenticate(db, req);
    await requireInstalled(db);
    const b = obj(req.body);
    const kind = oneOf(b, 'kind', KINDS)! as Kind;
    if (!docGenerate(a, kind)) throw forbidden();
    const regenerate = b.regenerate === true;
    const templateId = typeof b.templateId === 'string' && isUuid(b.templateId) ? b.templateId : null;
    // the logos are stored (R2) before the transaction: an upload never happens inside one
    const u0 = await loadUnitRow(db, req.params.id);
    if (!seesUnit(a, u0)) throw notFound();
    const logos = await unitLogos(db, u0.developer_id, a.id);
    const out = await db.tx(async (q) => {
      // the form is generated for a SALE (finance) under its row lock: the transaction runs in finance (4-database split)
      await pinTo(q, 'finance');
      const u = await loadUnitRow(q, req.params.id);
      if (!seesUnit(a, u)) throw notFound();
      if (u.status === 'cancelled' && kind !== 'cancellation') throw conflict('الوحدة دي حجزها اتلغى');
      if (kind === 'cancellation' && !cancellationReady(u)) throw conflict('استمارة إلغاء الحجز بعد موافقة الإلغاء ورد العربون للعميل');
      if (kind === 'cancellation' && !(await kindsHere(q)).includes('cancellation')) throw notInstalled();
      if (kind === 'contract' && !CONTRACT_OK.includes(u.status)) throw conflict('استمارة التعاقد بعد ما العربون يتأكد (الوحدة محجوزة)');
      await q.query(`SELECT id FROM ex_units WHERE id = $1 FOR UPDATE`, [u.id]); // one generation at a time per unit
      await ensureDefaults(q, u.project_id, a.id);
      const live = await one(q, `SELECT id, status FROM project_form_documents WHERE unit_id = $1 AND kind = $2 AND status <> 'superseded'`, [u.id, kind]);
      if (live && !regenerate) throw new AppError('conflict', 'في استمارة متعملة للوحدة دي — افتحها، أو اعمل واحدة جديدة مكانها', { reason: 'exists', documentId: live.id, status: live.status });
      const t = await one(q, `SELECT t.*, v.html AS v_html, v.page AS v_page, v.version_no AS v_no FROM project_form_templates t
        JOIN project_form_template_versions v ON v.id = t.current_version_id
        WHERE t.project_id = $1 AND t.kind = $2 AND t.status = 'active' AND ${templateId ? 't.id = $3' : 't.is_default'}`,
        templateId ? [u.project_id, kind, templateId] : [u.project_id, kind]);
      if (!t) throw invalid('القالب ده مش متاح للمشروع ده', { field: 'templateId' });
      const { values, withheld } = await unitValues(q, a, u, clock(), logos);
      const body = resolveHtml(t.v_html, values, withheld);
      const header = resolveHtml(t.v_page?.header ?? '', values, withheld);
      const footer = resolveHtml(t.v_page?.footer ?? '', values, withheld);
      const written = { ...header.written, ...footer.written, ...body.written };
      if (written.developer_logo === 'image') written.developer_logo = 'لوجو المطور';
      const restricted = Object.keys(written).some((k) => CLIENT_FIELDS.has(k) && written[k] !== '');
      if (live) {
        await q.query(`UPDATE project_form_documents SET status = 'superseded', superseded_at = $2 WHERE id = $1`, [live.id, clock()]);
        await audit(q, a.id, 'project_forms.document.superseded', 'project_form_document', live.id, { status: live.status }, { status: 'superseded' });
      }
      const d = await one(q, `INSERT INTO project_form_documents (unit_id, project_id, project_name, unit_label, kind, template_id, template_version_id, version_no, html, page,
          field_values, restricted, created_by, updated_by, created_at, updated_at)
        VALUES ($1,$2,$13,$14,$3,$4,$5,$6,$7,$8,$9,$10,$11,$11,$12,$12) RETURNING id`,
        [u.id, u.project_id, kind, t.id, t.current_version_id, t.v_no, body.html,
          JSON.stringify({ ...(t.v_page ?? {}), header: header.html, footer: footer.html }), JSON.stringify(written), restricted, a.id, clock(),
          u.project_name ?? '', String(u.unit_no ?? '')]);
      await audit(q, a.id, 'project_forms.document.generated', 'project_form_document', d.id, undefined,
        { unitId: u.id, kind, templateId: t.id, versionNo: t.v_no, replaced: live?.id ?? null, withheld: [...withheld].filter((k) => k in written) });
      return loadDoc(q, d.id);
    });
    return ok({ document: shapeDoc(out, true) }, 201);
  });

  r.get('/project-forms/documents/:id', async (req) => {
    const a = await authenticate(db, req);
    if (!docEdit(a) && !docExport(a)) throw forbidden();
    await requireInstalled(db);
    const d = await loadDoc(db, req.params.id);
    await docAccess(db, a, d);
    return ok({ document: shapeDoc(d, true), can: { edit: docEdit(a) && d.status === 'draft', export: docExport(a) } });
  });

  /** «تعديل المستند»: only a draft; the values written in stay as generated (the snapshot), the text around them may change */
  r.put('/project-forms/documents/:id', async (req) => {
    const a = await authenticate(db, req);
    if (!docEdit(a)) throw forbidden();
    await requireInstalled(db);
    const b = obj(req.body);
    const rev = revOf(b);
    const html = cleanTemplateHtml(b.html);
    const page = cleanPage(b.page);
    await assertRefs(db, 'form_image', html, page.header, page.footer);
    const out = await db.tx(async (q) => {
      const d = await loadDoc(q, req.params.id, true);
      await docAccess(q, a, d);
      if (d.status !== 'draft') throw conflict(d.status === 'final' ? 'المستند اتحفظ نسخة نهائية — مش بيتعدل' : 'المستند ده اتعمل بداله واحد أحدث');
      if (d.rev !== rev) throw revConflict(d.rev, d.updated_at, d.updated_by_name);
      // a person without the client's permission cannot add the client's fields by hand either
      if (!canClient(a) && fieldsIn(html).some((k) => CLIENT_FIELDS.has(k) && !fieldsIn(d.html).includes(k))) throw forbidden('حقول بيانات العميل محتاجة صلاحية عرضها');
      await q.query(`UPDATE project_form_documents SET html = $2, page = $3, rev = rev + 1, updated_by = $4, updated_at = $5 WHERE id = $1`,
        [d.id, html, JSON.stringify(page), a.id, clock()]);
      await auditEdit(q, a, 'project_forms.document.edited', 'project_form_document', d.id, { rev: rev + 1 }, clock());
      return loadDoc(q, d.id);
    });
    return ok({ document: shapeDoc(out, true) });
  });

  /** «حفظ نهائي»: the document is locked as it is. It signs, approves or contracts NOTHING — the unit is not touched. */
  r.post('/project-forms/documents/:id/finalize', async (req) => {
    const a = await authenticate(db, req);
    if (!docEdit(a)) throw forbidden();
    await requireInstalled(db);
    const rev = revOf(obj(req.body));
    const out = await db.tx(async (q) => {
      const d = await loadDoc(q, req.params.id, true);
      await docAccess(q, a, d);
      if (d.status !== 'draft') throw conflict('المستند مش مسودة');
      if (d.rev !== rev) throw revConflict(d.rev, d.updated_at, d.updated_by_name);
      await q.query(`UPDATE project_form_documents SET status = 'final', finalized_by = $2, finalized_at = $3, updated_by = $2, updated_at = $3 WHERE id = $1`,
        [d.id, a.id, clock()]);
      await audit(q, a.id, 'project_forms.document.finalized', 'project_form_document', d.id, { status: 'draft' }, { status: 'final', rev });
      return loadDoc(q, d.id);
    });
    return ok({ document: shapeDoc(out, true) });
  });

  /** the app reports a print / PDF export (the file itself is made on the device) */
  r.post('/project-forms/documents/:id/exported', async (req) => {
    const a = await authenticate(db, req);
    if (!docExport(a)) throw forbidden();
    await requireInstalled(db);
    const format = oneOf(obj(req.body), 'format', ['pdf', 'print'] as const)!;
    const d = await loadDoc(db, req.params.id);
    await docAccess(db, a, d);
    await audit(db, a.id, 'project_forms.document.exported', 'project_form_document', d.id, undefined, { format, status: d.status, rev: d.rev });
    return ok({ recorded: true });
  });
};

/**
 * 2026-12-10 (owner): the client's name / phone changed on the lead → its units' DRAFT forms show the new one (the value
 * written into each `data-field` span). A final document and an earlier one stay as they were (they may be signed); the
 * snapshot of what was written at generation (field_values) is never changed. Returns how many drafts changed.
 */
export async function refreshClientInDrafts(q: Q, unitIds: string[], values: { client_name?: string; client_phone?: string },
    actorId: string | null, now: Date): Promise<number> {
  if (!unitIds.length || !Object.keys(values).length) return 0;
  if (!(await one(q, `SELECT to_regclass('project_form_documents') IS NOT NULL AS ok`)).ok) return 0;   // 107 not installed
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const docs = (await q.query(`SELECT id, html FROM project_form_documents WHERE unit_id = ANY($1::uuid[]) AND status = 'draft' FOR UPDATE`, [unitIds])).rows;
  let changed = 0;
  for (const d of docs) {
    let html = String(d.html);
    for (const [k, v] of Object.entries(values)) {
      const def = PROJECT_CATALOG.byKey.get(k);
      if (!def || v == null) continue;
      const text = esc(String(PROJECT_CATALOG.format(def, v)));
      html = html.replace(new RegExp(`(<span[^>]*\\bdata-field="${k}"[^>]*>)[^<]*(</span>)`, 'g'), (_m, open, close) => `${open}${text}${close}`);
    }
    if (html === d.html) continue;
    await q.query(`UPDATE project_form_documents SET html = $2, rev = rev + 1, updated_by = COALESCE($3, updated_by), updated_at = $4 WHERE id = $1`,
      [d.id, html, actorId, now]);
    await audit(q, actorId, 'project_forms.document.client_refreshed', 'project_form_document', d.id, undefined, { fields: Object.keys(values) });
    changed++;
  }
  return changed;
}

/** a contract form once the deposit is confirmed (the unit is reserved) — its status is never changed here */
const CONTRACT_OK = ['reserved', 'contract_pending', 'contracted', 'cancel_pending'];
