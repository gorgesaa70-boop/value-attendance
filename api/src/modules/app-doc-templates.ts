/**
 * قوالب مستندات التطبيق (migration 109) — the editable layouts of the documents the app already prints, the registry
 * being api/src/lib/app-doc-types.ts.
 *
 *  GET  /doc-templates                       the library: every type (name, category, where it is printed, status),
 *                                            and the documents not in it yet with the reason
 *  GET  /doc-templates/active                which types print with a published template (everyone: the print screens
 *                                            ask it; types missing → the built-in layout, exactly as before)
 *  GET  /doc-templates/:type                 the template (its draft is made from the default layout the first time),
 *                                            its fields (with what each is and where it comes from) and versions
 *  GET  /doc-templates/:type/versions/:vid   one version
 *  PUT  /doc-templates/:type/draft           autosave (rev; 409 rev_conflict)                       doc_templates.edit
 *  POST /doc-templates/:type/revert          the draft ← an older version (rev)                       doc_templates.edit
 *  POST /doc-templates/:type/publish         the draft → a new version, current                       doc_templates.publish
 *  POST /doc-templates/:type/current         an older version current again (restore)                 doc_templates.publish
 *  POST /doc-templates/:type/builtin         back to the built-in layout (no version is current)      doc_templates.publish
 *  POST /doc-templates/:type/preview         the draft (or a version) with the type's sample values   doc_templates.view
 *  POST /doc-templates/:type/issue           print a real document: its values (from the screen that prints it)
 *                                            written into the current version; the same record with the same values
 *                                            prints the same document later, whatever the template became
 *
 * Every change is audited (doc_templates.*). Nothing here reads or changes a financial record: the values of a printed
 * document are the ones the printing screen already shows; the words of an amount are computed here.
 */
import { createHash } from 'node:crypto';
import { ok, type Module } from '../ctx.ts';
import { one, type Q } from '../db.ts';
import { AppError, forbidden, invalid, notFound } from '../http/errors.ts';
import { isUuid, obj, oneOf, str } from '../http/validate.ts';
import { audit, authenticate, can, has, type Actor } from '../auth/context.ts';
import { APP_DOC_BY_KEY, APP_DOC_TYPES, NOT_IN_LIBRARY, catalogOf, valuesOf, type AppDocType } from '../lib/app-doc-types.ts';
import { cleanPage, cleanTemplateHtml, resolveHtml } from '../lib/project-form-html.ts';
import { buildPrintHtml } from '../lib/project-form-print.ts';
import { assertRefs, materialize, readHtmlImage, storeHtmlImage } from '../lib/html-images.ts';

const view = (a: Actor) => has(a, 'doc_templates.view') || has(a, 'doc_templates.edit') || has(a, 'doc_templates.publish');
const edit = (a: Actor) => has(a, 'doc_templates.edit');
const publish = (a: Actor) => has(a, 'doc_templates.publish');
const iso = (d: unknown) => (d instanceof Date ? d.toISOString() : d == null ? null : String(d));

function typeOf(key: string): AppDocType {
  const t = APP_DOC_BY_KEY.get(key);
  if (!t) throw notFound();
  return t;
}

function revOf(b: Record<string, unknown>) {
  const r = Number(b.rev);
  if (!Number.isInteger(r) || r < 1) throw invalid('رقم المراجعة ناقص', { field: 'rev' });
  return r;
}

/** the type's row, made the first time from its default layout (idempotent; two requests at once make one) */
async function ensureRow(q: Q, t: AppDocType, actorId: string | null) {
  const made = await one(q, `INSERT INTO app_doc_templates (doc_type, draft_html, draft_page, created_by, updated_by)
      VALUES ($1, $2, $3, $4, $4) ON CONFLICT (doc_type) DO NOTHING RETURNING doc_type`, [t.key, t.html, JSON.stringify(t.page), actorId]);
  if (made) await audit(q, actorId, 'doc_templates.created', 'app_doc_template', null, undefined, { docType: t.key });
}

async function load(q: Q, key: string, lock = false) {
  const r = await one(q, `SELECT t.*, v.version_no AS current_version_no, (v.html = t.draft_html AND v.page = t.draft_page) AS draft_is_current, ub.full_name AS updated_by_name
    FROM app_doc_templates t LEFT JOIN app_doc_template_versions v ON v.id = t.current_version_id
    LEFT JOIN employees ub ON ub.id = t.updated_by WHERE t.doc_type = $1 ${lock ? 'FOR UPDATE OF t' : ''}`, [key]);
  if (!r) throw notFound();
  return r;
}

function shape(t: AppDocType, r: any | null, full = false) {
  return {
    docType: t.key, nameAr: t.nameAr, nameEn: t.nameEn, categoryAr: t.categoryAr, categoryEn: t.categoryEn, printedFrom: t.printedFrom,
    // builtin: the app prints its built-in layout; template: the current version below
    status: r?.current_version_id ? 'template' : 'builtin',
    currentVersionId: r?.current_version_id ?? null, currentVersionNo: r?.current_version_no ?? null,
    draftRev: r?.draft_rev ?? null, unpublishedChanges: !!r && r.draft_is_current !== true, updatedAt: iso(r?.updated_at), updatedByName: r?.updated_by_name ?? null,
    ...(full && r ? { draftHtml: r.draft_html, draftPage: r.draft_page } : {}),
  };
}

const fieldsOf = (t: AppDocType) => ({
  groups: t.groups,
  fields: t.fields.map((x) => ({ key: x.key, group: x.group, labelAr: x.labelAr, format: x.format, source: x.source, description: x.description,
    ...(x.columns ? { columns: x.columns } : {}), computed: !!t.derived[x.key], allowed: true })),
});

const revConflict = (rev: number, at: unknown, by: unknown) =>
  new AppError('conflict', 'اتعدّل القالب ده من مكان تاني بعد ما فتحته — افتح أحدث نسخة الأول', { reason: 'rev_conflict', rev, updatedAt: iso(at), updatedByName: by ?? null });

/** «تعديل» once per person per 10 minutes for the same template (autosave runs every few seconds) */
async function auditEdit(q: Q, a: Actor, key: string, after: Record<string, unknown>, now: Date) {
  const recent = await one(q, `SELECT 1 FROM audit_log WHERE actor_id = $1 AND action = 'doc_templates.edited' AND after->>'docType' = $2 AND at > $3 LIMIT 1`,
    [a.id, key, new Date(now.getTime() - 10 * 60_000)]);
  if (!recent) await audit(q, a.id, 'doc_templates.edited', 'app_doc_template', null, undefined, { docType: key, ...after });
}

/** a stable hash of what a printed document is: its type, its record and its values */
function hashOf(t: AppDocType, source: string, values: Record<string, unknown>) {
  const sorted = Object.keys(values).sort().map((k) => [k, values[k]]);
  return createHash('sha256').update(JSON.stringify([t.key, source, sorted])).digest('hex');
}

/**
 * What an issue keeps of its values: everything but an image's bytes — an image (the company's logo the printing screen
 * sent) is recorded by its SHA-256 only (R2-only policy: no image in a JSON column). The values_hash still covers it.
 */
function storedValues(t: AppDocType, values: Record<string, string | number | null>): Record<string, string | number | null> {
  const out: Record<string, string | number | null> = { ...values };
  for (const fd of t.fields) {
    if (fd.format === 'image' && typeof out[fd.key] === 'string') out[fd.key] = `image:sha256:${createHash('sha256').update(String(out[fd.key])).digest('hex')}`;
  }
  return out;
}

export const appDocTemplatesModule: Module = (r, { db, clock }) => {
  /** an image for a document template (the editor uploads it, then inserts its reference): R2 only, once per picture */
  r.post('/doc-templates/images', async (req) => {
    const a = await authenticate(db, req);
    if (!edit(a)) throw forbidden('مش مسموح لك تعدّل قوالب المستندات');
    const raw = String(obj(req.body).data ?? '').replace(/^data:[^,]*,/, '');
    if (!raw || raw.length > 2_800_000 || !/^[A-Za-z0-9+/=\s]+$/.test(raw)) throw invalid('الصورة مش سليمة أو كبيرة', { field: 'data' });
    const img = await storeHtmlImage(db, 'doc_image', Buffer.from(raw, 'base64'), a.id);
    if (!img.reused) await audit(db, a.id, 'doc_templates.image.uploaded', 'file', img.id, undefined, { kind: 'doc_image' });
    return ok({ id: img.id, ref: img.ref, reused: img.reused }, img.reused ? 200 : 201);
  });

  /** an image of the document templates (only an image of that table) — for whoever sees the templates */
  r.get('/doc-templates/images/:id', async (req) => {
    const a = await authenticate(db, req);
    if (!view(a)) throw forbidden();
    const img = await readHtmlImage(db, 'doc_image', req.params.id);
    return { binary: img.bytes, contentType: img.mime };
  });

  r.get('/doc-templates', async (req) => {
    const a = await authenticate(db, req);
    if (!view(a)) throw forbidden();
    const rows = new Map((await db.query(`SELECT t.*, v.version_no AS current_version_no, (v.html = t.draft_html AND v.page = t.draft_page) AS draft_is_current, ub.full_name AS updated_by_name
      FROM app_doc_templates t LEFT JOIN app_doc_template_versions v ON v.id = t.current_version_id LEFT JOIN employees ub ON ub.id = t.updated_by`)).rows
      .map((x) => [x.doc_type, x]));
    return ok({
      types: APP_DOC_TYPES.map((t) => shape(t, rows.get(t.key) ?? null)),
      notInLibrary: NOT_IN_LIBRARY,
      can: { edit: edit(a), publish: publish(a) },
    });
  });

  r.get('/doc-templates/active', async (req) => {
    await authenticate(db, req);
    try {
      const rows = (await db.query(`SELECT t.doc_type, v.version_no FROM app_doc_templates t JOIN app_doc_template_versions v ON v.id = t.current_version_id`)).rows;
      return ok({ active: Object.fromEntries(rows.filter((x) => APP_DOC_BY_KEY.has(x.doc_type)).map((x) => [x.doc_type, { versionNo: x.version_no }])) });
    } catch (e: any) {
      // before 109 is applied: nothing is customized — the app prints every document as before
      if (e?.code === '42P01') return ok({ active: {} });
      throw e;
    }
  });

  r.get('/doc-templates/:type', async (req) => {
    const a = await authenticate(db, req);
    if (!view(a)) throw forbidden();
    const t = typeOf(req.params.type);
    await db.tx((q) => ensureRow(q, t, a.id));
    const row = await load(db, t.key);
    const versions = await db.query(`SELECT v.id, v.version_no, v.note, v.created_at, e.full_name AS created_by_name FROM app_doc_template_versions v
      LEFT JOIN employees e ON e.id = v.created_by WHERE v.doc_type = $1 ORDER BY v.version_no DESC`, [t.key]);
    return ok({
      template: shape(t, row, true), ...fieldsOf(t),
      versions: versions.rows.map((v) => ({ id: v.id, versionNo: v.version_no, note: v.note, createdAt: iso(v.created_at), createdByName: v.created_by_name ?? null,
        current: v.id === row.current_version_id })),
      can: { edit: edit(a), publish: publish(a) },
    });
  });

  r.get('/doc-templates/:type/versions/:vid', async (req) => {
    const a = await authenticate(db, req);
    if (!view(a)) throw forbidden();
    const t = typeOf(req.params.type);
    if (!isUuid(req.params.vid)) throw notFound();
    const v = await one(db, `SELECT * FROM app_doc_template_versions WHERE id = $1 AND doc_type = $2`, [req.params.vid, t.key]);
    if (!v) throw notFound();
    return ok({ version: { id: v.id, versionNo: v.version_no, html: v.html, page: v.page, note: v.note, createdAt: iso(v.created_at) } });
  });

  r.put('/doc-templates/:type/draft', async (req) => {
    const a = await authenticate(db, req);
    if (!edit(a)) throw forbidden('مش مسموح لك تعدّل قوالب المستندات');
    const t = typeOf(req.params.type);
    const b = obj(req.body);
    const cat = catalogOf(t);
    const html = cleanTemplateHtml(b.html, 'html', cat);
    const page = cleanPage(b.page, cat);
    await assertRefs(db, 'doc_image', html, page.header, page.footer);
    const rev = revOf(b);
    const now = clock();
    const out = await db.tx(async (q) => {
      await ensureRow(q, t, a.id);
      const row = await load(q, t.key, true);
      if (row.draft_rev !== rev) throw revConflict(row.draft_rev, row.updated_at, row.updated_by_name);
      await q.query(`UPDATE app_doc_templates SET draft_html = $2, draft_page = $3, draft_rev = draft_rev + 1, updated_by = $4, updated_at = $5 WHERE doc_type = $1`,
        [t.key, html, JSON.stringify(page), a.id, now]);
      await auditEdit(q, a, t.key, { rev: rev + 1 }, now);
      return load(q, t.key);
    });
    return ok({ template: shape(t, out, true) });
  });

  r.post('/doc-templates/:type/revert', async (req) => {
    const a = await authenticate(db, req);
    if (!edit(a)) throw forbidden('مش مسموح لك تعدّل قوالب المستندات');
    const t = typeOf(req.params.type);
    const b = obj(req.body);
    const rev = revOf(b);
    const vid = str(b, 'versionId', { min: 36, max: 36 })!;
    const out = await db.tx(async (q) => {
      const row = await load(q, t.key, true);
      if (row.draft_rev !== rev) throw revConflict(row.draft_rev, row.updated_at, row.updated_by_name);
      const v = await one(q, `SELECT * FROM app_doc_template_versions WHERE id = $1 AND doc_type = $2`, [vid, t.key]);
      if (!v) throw notFound();
      await q.query(`UPDATE app_doc_templates SET draft_html = $2, draft_page = $3, draft_rev = draft_rev + 1, updated_by = $4, updated_at = $5 WHERE doc_type = $1`,
        [t.key, v.html, JSON.stringify(v.page), a.id, clock()]);
      await audit(q, a.id, 'doc_templates.reverted', 'app_doc_template', v.id, undefined, { docType: t.key, fromVersion: v.version_no });
      return load(q, t.key);
    });
    return ok({ template: shape(t, out, true) });
  });

  r.post('/doc-templates/:type/publish', async (req) => {
    const a = await authenticate(db, req);
    if (!publish(a)) throw forbidden('نشر القالب محتاج صلاحية «نشر واسترجاع قوالب المستندات»');
    const t = typeOf(req.params.type);
    const b = obj(req.body);
    const rev = revOf(b);
    const note = (str(b, 'note', { optional: true, max: 300 }) ?? '').trim();
    const out = await db.tx(async (q) => {
      const row = await load(q, t.key, true);
      if (row.draft_rev !== rev) throw revConflict(row.draft_rev, row.updated_at, row.updated_by_name);
      // the draft is checked again (the registry may have changed since it was saved)
      const cat = catalogOf(t);
      const html = cleanTemplateHtml(row.draft_html, 'html', cat);
      const page = cleanPage(row.draft_page, cat);
      const n = (await one(q, `SELECT COALESCE(max(version_no), 0) + 1 AS n FROM app_doc_template_versions WHERE doc_type = $1`, [t.key])).n;
      const v = await one(q, `INSERT INTO app_doc_template_versions (doc_type, version_no, html, page, note, created_by, created_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`, [t.key, n, html, JSON.stringify(page), note, a.id, clock()]);
      await q.query(`UPDATE app_doc_templates SET current_version_id = $2, updated_by = $3, updated_at = $4 WHERE doc_type = $1`, [t.key, v.id, a.id, clock()]);
      await audit(q, a.id, 'doc_templates.version_published', 'app_doc_template', v.id, { currentVersionNo: row.current_version_no ?? null }, { docType: t.key, versionNo: n, note });
      return load(q, t.key);
    });
    return ok({ template: shape(t, out, true) });
  });

  r.post('/doc-templates/:type/current', async (req) => {
    const a = await authenticate(db, req);
    if (!publish(a)) throw forbidden('الرجوع لنسخة قديمة محتاج صلاحية «نشر واسترجاع قوالب المستندات»');
    const t = typeOf(req.params.type);
    const vid = str(obj(req.body), 'versionId', { min: 36, max: 36 })!;
    const out = await db.tx(async (q) => {
      const row = await load(q, t.key, true);
      const v = await one(q, `SELECT id, version_no FROM app_doc_template_versions WHERE id = $1 AND doc_type = $2`, [vid, t.key]);
      if (!v) throw notFound();
      await q.query(`UPDATE app_doc_templates SET current_version_id = $2, updated_by = $3, updated_at = $4 WHERE doc_type = $1`, [t.key, v.id, a.id, clock()]);
      await audit(q, a.id, 'doc_templates.version_changed', 'app_doc_template', v.id, { currentVersionNo: row.current_version_no ?? null },
        { docType: t.key, currentVersionNo: v.version_no });
      return load(q, t.key);
    });
    return ok({ template: shape(t, out, true) });
  });

  r.post('/doc-templates/:type/builtin', async (req) => {
    const a = await authenticate(db, req);
    if (!publish(a)) throw forbidden('محتاج صلاحية «نشر واسترجاع قوالب المستندات»');
    const t = typeOf(req.params.type);
    const out = await db.tx(async (q) => {
      await ensureRow(q, t, a.id);
      const row = await load(q, t.key, true);
      await q.query(`UPDATE app_doc_templates SET current_version_id = NULL, updated_by = $2, updated_at = $3 WHERE doc_type = $1`, [t.key, a.id, clock()]);
      await audit(q, a.id, 'doc_templates.builtin_restored', 'app_doc_template', null, { currentVersionNo: row.current_version_no ?? null }, { docType: t.key });
      return load(q, t.key);
    });
    return ok({ template: shape(t, out, true) });
  });

  /** the draft (or a version) filled with the type's SAMPLE values — clearly a preview, never a real document */
  r.post('/doc-templates/:type/preview', async (req) => {
    const a = await authenticate(db, req);
    if (!view(a)) throw forbidden();
    const t = typeOf(req.params.type);
    const b = obj(req.body);
    const engine = oneOf(b, 'engine', ['paged', 'native'] as const)!;
    const cat = catalogOf(t);
    let html: string, page: unknown;
    if (typeof b.html === 'string') {
      html = cleanTemplateHtml(b.html, 'html', cat); page = cleanPage(b.page, cat);
      await assertRefs(db, 'doc_image', html, (page as any).header ?? '', (page as any).footer ?? '');
    }
    else {
      await db.tx((q) => ensureRow(q, t, a.id));
      const row = await load(db, t.key);
      html = row.draft_html; page = row.draft_page;
    }
    const values = valuesOf(t, t.sample);
    const body = resolveHtml(html, values, new Set(), cat);
    const pg = cleanPage(page, cat);
    const header = resolveHtml(pg.header, values, new Set(), cat), footer = resolveHtml(pg.footer, values, new Set(), cat);
    const banner = `<p class="va-sample-banner" style="text-align:center;color:#b45309;border:1px dashed #b45309;padding:4px;margin:0 0 8px 0;font-size:11px">معاينة ببيانات تجريبية — مش مستند حقيقي</p>`;
    // printed: the images themselves (read from R2 now) in the response only
    return ok({ html: await materialize(db, 'doc_image', buildPrintHtml(banner + body.html, { ...pg, header: header.html, footer: footer.html }, engine, `معاينة — ${t.nameAr}`)) });
  });

  /** a real document: the values the printing screen already shows, written into the CURRENT version */
  r.post('/doc-templates/:type/issue', async (req) => {
    const a = await authenticate(db, req);
    const t = typeOf(req.params.type);
    if (t.printPerm && !can(a, t.printPerm, null)) throw forbidden('مش مسموح لك تطبع المستند ده');
    const b = obj(req.body);
    const engine = oneOf(b, 'engine', ['paged', 'native'] as const)!;
    const source = (str(b, 'sourceKey', { min: 1, max: 200 }) ?? '').trim();
    const raw = b.values && typeof b.values === 'object' && !Array.isArray(b.values) ? b.values as Record<string, unknown> : null;
    if (!raw) throw invalid('بيانات المستند ناقصة', { field: 'values' });
    const unknown = Object.keys(raw).filter((k) => !t.fields.some((x) => x.key === k));
    if (unknown.length) throw invalid('في بيانات المستند حقول مش معروفة', { field: 'values', reason: 'unknown_fields', fields: unknown });
    // a number that is not a number is refused (never printed as a blank or a guess)
    const badNum = t.fields.filter((x) => ['money', 'number', 'percent'].includes(x.format) && raw[x.key] != null && raw[x.key] !== ''
      && !Number.isFinite(typeof raw[x.key] === 'number' ? raw[x.key] as number : Number(String(raw[x.key]).replace(/,/g, '')))).map((x) => x.key);
    if (badNum.length) throw invalid('في بيانات المستند أرقام مش صحيحة', { field: 'values', reason: 'bad_number', fields: badNum });
    const values = valuesOf(t, raw);
    const hash = hashOf(t, source, values);
    const now = clock();
    const out = await db.tx(async (q) => {
      const row = await one(q, `SELECT current_version_id FROM app_doc_templates WHERE doc_type = $1`, [t.key]);
      const prev = await one(q, `SELECT i.id, i.template_version_id, v.version_no FROM app_doc_issues i JOIN app_doc_template_versions v ON v.id = i.template_version_id
        WHERE i.doc_type = $1 AND i.values_hash = $2 FOR UPDATE OF i`, [t.key, hash]);
      if (prev) {
        await q.query(`UPDATE app_doc_issues SET print_count = print_count + 1, last_printed_at = $2 WHERE id = $1`, [prev.id, now]);
        return { issueId: prev.id, versionId: prev.template_version_id, versionNo: prev.version_no, reused: true };
      }
      if (!row?.current_version_id) throw new AppError('conflict', 'المستند ده بيتطبع بالتصميم الأساسي', { reason: 'builtin' });
      const v = await one(q, `SELECT id, version_no FROM app_doc_template_versions WHERE id = $1`, [row.current_version_id]);
      const ins = await one(q, `INSERT INTO app_doc_issues (doc_type, source_key, values_hash, template_version_id, field_values, issued_by, issued_at, last_printed_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$7) ON CONFLICT (doc_type, values_hash) DO NOTHING RETURNING id`,
        [t.key, source, hash, v.id, JSON.stringify(storedValues(t, values)), a.id, now]);
      if (!ins) {
        // the same document issued a moment ago by another request
        const same = await one(q, `SELECT i.id, i.template_version_id, v.version_no FROM app_doc_issues i JOIN app_doc_template_versions v ON v.id = i.template_version_id
          WHERE i.doc_type = $1 AND i.values_hash = $2`, [t.key, hash]);
        return { issueId: same.id, versionId: same.template_version_id, versionNo: same.version_no, reused: true };
      }
      await audit(q, a.id, 'doc_templates.issued', 'app_doc_issue', ins.id, undefined, { docType: t.key, source, versionNo: v.version_no });
      return { issueId: ins.id, versionId: v.id, versionNo: v.version_no, reused: false };
    });
    const v = await one(db, `SELECT html, page FROM app_doc_template_versions WHERE id = $1`, [out.versionId]);
    const cat = catalogOf(t);
    const pg = cleanPage(v.page, cat);
    const body = resolveHtml(v.html, values, new Set(), cat);
    const header = resolveHtml(pg.header, values, new Set(), cat), footer = resolveHtml(pg.footer, values, new Set(), cat);
    const title = (str(b, 'title', { optional: true, max: 200 }) ?? '').trim() || t.nameAr;
    return ok({
      issueId: out.issueId, versionNo: out.versionNo, reused: out.reused, page: pg,
      html: await materialize(db, 'doc_image', buildPrintHtml(body.html, { ...pg, header: header.html, footer: footer.html }, engine, title)),
    });
  });
};
