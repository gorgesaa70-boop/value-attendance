import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { harness, cast, asLead, type Harness } from './helpers.ts';
import { arabicWords } from '../src/lib/project-form-fields.ts';
import { forgetPermissionKeys } from '../src/auth/context.ts';

/**
 * استمارات مشاريع (migration 107): default templates per project (new and existing, never duplicated, isolated per
 * project), drafts with revision conflicts, versions, rename / duplicate / default / archive / restore, documents
 * generated from a unit (snapshot, never silently regenerated, old ones kept), field values from the real records,
 * field-level permissions, unit visibility, the audit trail — and that none of it touches the unit's own workflow.
 */
let h: Harness; let c: Awaited<ReturnType<typeof cast>>;
let pid = ''; let uid = ''; let bookingTpl = ''; let contractTpl = '';
before(async () => { h = await harness('2026-11-10T10:00:00Z'); c = await cast(h); });
after(async () => { await h.close(); });

const tplCount = async (projectId: string) =>
  Number((await h.db.query(`SELECT count(*) FROM project_form_templates WHERE project_id = $1`, [projectId])).rows[0].count);

test('a new project gets its three default templates (booking + contract + cancellation, 114), each with a current version 1 — once', async () => {
  const pr = await h.call(c.t.owner, 'POST', '/exclusive/projects', { name: 'برج الاستمارات', ownerName: 'أ. سامي', ownerPhone: '0100' });
  assert.equal(pr.status, 201, JSON.stringify(pr.body));
  pid = pr.body.project.id;
  assert.equal(await tplCount(pid), 3, 'created with the project');
  const t = await h.call(c.t.owner, 'GET', `/project-forms/projects/${pid}/templates`);
  assert.equal(t.status, 200, JSON.stringify(t.body));
  assert.deepEqual(t.body.templates.map((x: any) => [x.kind, x.name, x.isDefault, x.currentVersionNo, x.unpublishedChanges]),
    [['booking', 'استمارة حجز', true, 1, false], ['cancellation', 'استمارة إلغاء حجز', true, 1, false], ['contract', 'استمارة تعاقد', true, 1, false]]);
  bookingTpl = t.body.templates.find((x: any) => x.kind === 'booking').id; contractTpl = t.body.templates.find((x: any) => x.kind === 'contract').id;
  // concurrent first uses never make a second default
  await Promise.all(Array.from({ length: 6 }, () => h.call(c.t.owner, 'GET', `/project-forms/projects/${pid}/templates`)));
  assert.equal(await tplCount(pid), 3, 'no duplicates');
  const created = await h.db.query(`SELECT count(*)::int AS n FROM audit_log WHERE action = 'project_forms.template.created' AND after->>'projectId' = $1`, [pid]);
  assert.equal(created.rows[0].n, 3);
});

test('existing projects: safe initialization, idempotent, and nothing else touched', async () => {
  const old = (await h.db.query(`INSERT INTO commission_projects (name, total_pct, sales_pct, manager_pct, company_pct, kind, created_by)
    VALUES ('مشروع قديم', 5, 0.2, 0.1, 4.7, 'marketing', $1) RETURNING id, updated_at`, [c.ids.owner])).rows[0];
  const list = await h.call(c.t.owner, 'GET', '/project-forms/projects');
  assert.equal(list.status, 200);
  assert.equal(list.body.projects.find((p: any) => p.id === old.id).initialized, false);
  const init = await h.call(c.t.owner, 'POST', '/project-forms/initialize', {});
  assert.equal(init.status, 200, JSON.stringify(init.body));
  assert.ok(init.body.created >= 3);
  assert.equal(await tplCount(old.id), 3);
  const again = await h.call(c.t.owner, 'POST', '/project-forms/initialize', {});
  assert.deepEqual([again.body.projects, again.body.created], [0, 0], 'a second run creates nothing');
  assert.equal(await tplCount(old.id), 3);
  assert.equal(await tplCount(pid), 3);
});

test('permissions: who may view, edit, version and archive templates', async () => {
  assert.equal((await h.call(null, 'GET', '/project-forms/projects')).status, 401);
  assert.equal((await h.call(c.t.e1, 'GET', '/project-forms/projects')).status, 403, 'a salesperson does not manage templates');
  assert.equal((await h.call(c.t.hr, 'GET', '/project-forms/projects')).status, 403);
  assert.equal((await h.call(c.t.sm1, 'GET', `/project-forms/projects/${pid}/templates`)).status, 200, 'a sales manager may view');
  const tp = (await h.call(c.t.sm1, 'GET', `/project-forms/templates/${bookingTpl}`)).body;
  assert.equal((await h.call(c.t.sm1, 'PUT', `/project-forms/templates/${bookingTpl}/draft`, { html: '<p>x</p>', page: {}, rev: tp.template.draftRev })).status, 403);
  assert.equal((await h.call(c.t.sm1, 'POST', `/project-forms/templates/${bookingTpl}/publish`, { rev: tp.template.draftRev })).status, 403);
  assert.equal((await h.call(c.t.sm1, 'POST', `/project-forms/templates/${bookingTpl}/duplicate`, {})).status, 403);
  assert.equal((await h.call(c.t.sm1, 'POST', `/project-forms/initialize`, {})).status, 403);
  assert.equal((await h.call(c.t.e1, 'GET', '/project-forms/fields')).status, 200, 'the field list for who generates documents');
});

test('draft autosave: cleaned HTML, known fields only, page settings within range, revision conflicts refused', async () => {
  const t0 = (await h.call(c.t.owner, 'GET', `/project-forms/templates/${bookingTpl}`)).body.template;
  const html = t0.draftHtml + '<p dir="rtl">إضافة <b>عربي</b> and English <span class="va-field" data-field="sales_name" contenteditable="false">السيلز</span></p>'
    + '<script>alert(1)</script><img src="https://evil.example/x.png" onerror="alert(1)"><p onclick="x()" style="color:#c00;background:url(https://x)">نص</p>'
    + '<table><tbody><tr><td colspan="2" rowspan="1">دمج</td></tr></tbody></table><div class="jodit_page_break" style="page-break-before:always"></div>';
  const s = await h.call(c.t.owner, 'PUT', `/project-forms/templates/${bookingTpl}/draft`,
    { html, rev: t0.draftRev, page: { size: 'A5', orientation: 'landscape', margins: { top: 500, right: 10, bottom: -3, left: 'x' },
      header: '<p>رأس الصفحة <span class="va-field" data-field="project_name">م</span></p><script>x</script>', footer: '<p>تذييل</p>',
      pageNumbers: { enabled: true, position: 'left', format: 'n' }, evil: 'x' } });
  assert.equal(s.status, 200, JSON.stringify(s.body));
  const d = s.body.template;
  assert.equal(d.draftRev, t0.draftRev + 1);
  assert.equal(d.unpublishedChanges, true);
  assert.ok(!/script|onerror|onclick|evil\.example|url\(/.test(d.draftHtml), 'nothing that runs or reaches outside is kept');
  assert.ok(d.draftHtml.includes('colspan="2"') && d.draftHtml.includes('jodit_page_break') && d.draftHtml.includes('color:#c00'));
  assert.ok(d.draftHtml.includes('data-field="sales_name"'));
  assert.deepEqual([d.draftPage.size, d.draftPage.width, d.draftPage.height, d.draftPage.orientation], ['A5', 148, 210, 'landscape']);
  assert.deepEqual(d.draftPage.margins, { top: 80, right: 10, bottom: 0, left: 20 }, 'clamped / defaulted');
  assert.equal(d.draftPage.evil, undefined);
  assert.ok(!d.draftPage.header.includes('script') && d.draftPage.header.includes('data-field="project_name"'));
  // a save based on the old revision (another tab / device) is refused — nothing is overwritten
  const stale = await h.call(c.t.owner, 'PUT', `/project-forms/templates/${bookingTpl}/draft`, { html: '<p>قديم</p>', page: {}, rev: t0.draftRev });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error.details.reason, 'rev_conflict');
  assert.equal(stale.body.error.details.rev, d.draftRev);
  const unknown = await h.call(c.t.owner, 'PUT', `/project-forms/templates/${bookingTpl}/draft`,
    { html: '<p><span class="va-field" data-field="commission_amount">x</span> {{owner_secret}}</p>', page: {}, rev: d.draftRev });
  assert.equal(unknown.status, 400);
  assert.deepEqual(unknown.body.error.details.fields.sort(), ['commission_amount', 'owner_secret']);
  assert.equal((await h.call(c.t.owner, 'PUT', `/project-forms/templates/${bookingTpl}/draft`, { html: 'x'.repeat(3_000_001), page: {}, rev: d.draftRev })).status, 400);
  // the edits are audited once per person per 10 minutes (autosave runs every few seconds)
  const edits = await h.db.query(`SELECT count(*)::int AS n FROM audit_log WHERE action = 'project_forms.template.edited' AND entity_id = $1`, [bookingTpl]);
  assert.equal(edits.rows[0].n, 1);
});

test('versions: publish, choose the current one, open an old one in the draft', async () => {
  let t = (await h.call(c.t.owner, 'GET', `/project-forms/templates/${bookingTpl}`)).body;
  const p = await h.call(c.t.owner, 'POST', `/project-forms/templates/${bookingTpl}/publish`, { rev: t.template.draftRev, note: 'إضافة السيلز' });
  assert.equal(p.status, 201, JSON.stringify(p.body));
  assert.equal(p.body.template.currentVersionNo, 2);
  assert.equal(p.body.template.unpublishedChanges, false);
  t = (await h.call(c.t.owner, 'GET', `/project-forms/templates/${bookingTpl}`)).body;
  assert.deepEqual(t.versions.map((v: any) => [v.versionNo, v.current]), [[2, true], [1, false]]);
  const v1 = t.versions[1].id;
  const cur = await h.call(c.t.owner, 'POST', `/project-forms/templates/${bookingTpl}/current`, { versionId: v1 });
  assert.equal(cur.body.template.currentVersionNo, 1);
  assert.equal((await h.call(c.t.owner, 'POST', `/project-forms/templates/${bookingTpl}/current`, { versionId: contractTpl.replace(/.$/, '0') })).status, 400);
  const rv = await h.call(c.t.owner, 'POST', `/project-forms/templates/${bookingTpl}/revert`, { versionId: v1, rev: t.template.draftRev });
  assert.equal(rv.status, 200);
  assert.ok(!rv.body.template.draftHtml.includes('sales_name'), 'the draft holds version 1 again');
  // back to v2 as the current one for the rest of the suite
  await h.call(c.t.owner, 'POST', `/project-forms/templates/${bookingTpl}/current`, { versionId: t.versions[0].id });
  // versions are immutable in the database itself
  await assert.rejects(h.db.query(`UPDATE project_form_template_versions SET html = 'x' WHERE template_id = $1`, [bookingTpl]));
  await assert.rejects(h.db.query(`DELETE FROM project_form_template_versions WHERE template_id = $1`, [bookingTpl]));
  const acts = (await h.db.query(`SELECT action FROM audit_log WHERE entity_id = $1 ORDER BY at, action`, [bookingTpl])).rows.map((x) => x.action);
  assert.ok(acts.includes('project_forms.template.version_published') && acts.includes('project_forms.template.version_changed'));
});

test('rename, duplicate, default, archive, restore — isolated per project', async () => {
  const rn = await h.call(c.t.owner, 'PATCH', `/project-forms/templates/${contractTpl}`, { name: 'استمارة تعاقد — نموذج المكتب' });
  assert.equal(rn.body.template.name, 'استمارة تعاقد — نموذج المكتب');
  const dup = await h.call(c.t.owner, 'POST', `/project-forms/templates/${contractTpl}/duplicate`, {});
  assert.equal(dup.status, 201);
  assert.deepEqual([dup.body.template.isDefault, dup.body.template.currentVersionNo, dup.body.template.projectId], [false, 1, pid]);
  assert.equal((await h.call(c.t.owner, 'POST', `/project-forms/templates/${contractTpl}/archive`, {})).status, 409, 'the default is not archived');
  const ar = await h.call(c.t.owner, 'POST', `/project-forms/templates/${dup.body.template.id}/archive`, {});
  assert.equal(ar.body.template.status, 'archived');
  assert.equal((await h.call(c.t.owner, 'PUT', `/project-forms/templates/${dup.body.template.id}/draft`, { html: '<p>x</p>', page: {}, rev: 1 })).status, 409);
  assert.equal((await h.call(c.t.owner, 'POST', `/project-forms/templates/${dup.body.template.id}/restore`, {})).body.template.status, 'active');
  const df = await h.call(c.t.owner, 'POST', `/project-forms/templates/${dup.body.template.id}/default`, {});
  assert.equal(df.body.template.isDefault, true);
  const list = (await h.call(c.t.owner, 'GET', `/project-forms/projects/${pid}/templates`)).body.templates;
  assert.equal(list.filter((x: any) => x.kind === 'contract' && x.isDefault).length, 1, 'one default per kind');
  // back to the original default
  await h.call(c.t.owner, 'POST', `/project-forms/templates/${contractTpl}/default`, {});
  // another project's templates are its own
  const other = (await h.call(c.t.owner, 'GET', '/project-forms/projects')).body.projects.find((p: any) => p.name === 'مشروع قديم');
  const ot = (await h.call(c.t.owner, 'GET', `/project-forms/projects/${other.id}/templates`)).body.templates;
  assert.ok(ot.every((x: any) => x.projectId === other.id && x.name !== 'استمارة تعاقد — نموذج المكتب'));
  const acts = (await h.db.query(`SELECT DISTINCT action FROM audit_log WHERE action LIKE 'project_forms.template.%'`)).rows.map((x) => x.action).sort();
  for (const a of ['archived', 'created', 'default', 'edited', 'renamed', 'restored', 'version_changed', 'version_published']) {
    assert.ok(acts.includes(`project_forms.template.${a}`), a);
  }
});

const unitSnapshot = async (id: string) => {
  const u = (await h.db.query(`SELECT status, unit_price, deposit_amount, payment_type, down_payment, contracted_at, contracted_by FROM ex_units WHERE id = $1`, [id])).rows[0];
  const m = (await h.db.query(`SELECT (SELECT count(*) FROM ex_payments WHERE unit_id = $1) AS p, (SELECT count(*) FROM cash_receipts WHERE ex_unit_id = $1) AS r,
    (SELECT count(*) FROM commission_requests WHERE ex_unit_id = $1) AS c, (SELECT count(*) FROM ex_installments WHERE unit_id = $1) AS i`, [id])).rows[0];
  return JSON.stringify({ ...u, ...m });
};

test('generate a booking form: real values, formats, blanks, snapshot, no silent regeneration', async () => {
  const u = await h.call(c.t.e1, 'POST', '/exclusive/units', await asLead(h, c.ids.e1, { projectId: pid, unitNo: 'B-7', clientName: 'عميل الاستمارة',
    clientPhone: '01011112222', unitPrice: 3_000_000, depositAmount: 50_000, paymentMethod: 'bank_transfer', unitType: 'تجاري', floor: 'أرضي',
    areaM2: 42.5, clientNationalId: '29001011234567', clientAddress: 'المعادي', plannedDownPayment: 250_000, downPaymentDue: '2026-12-01',
    plannedInstallments: 8, plannedEveryMonths: 3, depositPaidOn: '2026-11-10' }));
  assert.equal(u.status, 201, JSON.stringify(u.body));
  uid = u.body.unit.id;
  const before = await unitSnapshot(uid);
  const list = await h.call(c.t.e1, 'GET', `/project-forms/units/${uid}/documents`);
  assert.equal(list.status, 200, JSON.stringify(list.body));
  assert.deepEqual([list.body.can.generateBooking, list.body.can.generateContract], [true, false]);
  assert.equal((await h.call(c.t.e1, 'POST', `/project-forms/units/${uid}/generate`, { kind: 'contract' })).status, 403, 'a salesperson makes booking forms');
  assert.equal((await h.call(c.t.e2, 'POST', `/project-forms/units/${uid}/generate`, { kind: 'booking' })).status, 404, 'not his unit');
  assert.equal((await h.call(c.t.sm2, 'POST', `/project-forms/units/${uid}/generate`, { kind: 'booking' })).status, 404, 'not a unit he sees');
  const g = await h.call(c.t.e1, 'POST', `/project-forms/units/${uid}/generate`, { kind: 'booking' });
  assert.equal(g.status, 201, JSON.stringify(g.body));
  const doc = g.body.document;
  assert.deepEqual([doc.kind, doc.status, doc.versionNo, doc.rev], ['booking', 'draft', 2, 1]);
  const html: string = doc.html;
  for (const want of ['عميل الاستمارة', 'B-7', '50,000', arabicWords(50_000), '3,000,000', arabicWords(3_000_000), 'بتحويل بنكي', '10\\11\\2026',
    '42.5', 'تجاري', 'أرضي', '250,000', '200,000', '2,750,000', '01\\12\\2026', 'كل 3 شهور', '29001011234567', 'المعادي', '01011112222', 'برج الاستمارات',
    'موظف ١']) {
    assert.ok(html.includes(want), `has ${want}`);
  }
  assert.ok(arabicWords(50_000) === 'خمسون ألفاً');
  const dev = (await h.db.query(`SELECT d.name FROM developers d JOIN commission_projects p ON p.developer_id = d.id WHERE p.id = $1`, [pid])).rows[0].name;
  assert.ok(html.includes(`السادة / <span class="va-field va-resolved" data-field="company_name">${dev}</span>`), 'the project\'s developer');
  // missing optional values: the approved form's blank, never the raw code or the field's label
  assert.ok(/data-field="activity">(&nbsp;|\u00a0){20}</.test(html), 'no activity: the approved form\'s own blank space');
  assert.ok(!/\{\{|data-blank|«|اسم العميل<\/span>/.test(html));
  assert.ok(!html.includes('وديعة الصيانة البالغة'), 'the maintenance sentence is left out with no maintenance deposit (as the approved form)');
  assert.ok(!html.includes('<img'), 'no developer logo uploaded → no logo');
  assert.equal(doc.fieldValues.client_name, 'عميل الاستمارة');
  assert.equal(doc.fieldValues.activity, '', 'recorded as not available');
  assert.equal(doc.restricted, true, 'holds the client\'s details');
  // never silently regenerated
  const again = await h.call(c.t.e1, 'POST', `/project-forms/units/${uid}/generate`, { kind: 'booking' });
  assert.equal(again.status, 409);
  assert.deepEqual([again.body.error.details.reason, again.body.error.details.documentId], ['exists', doc.id]);
  // editing the template later does not change the document
  const t = (await h.call(c.t.owner, 'GET', `/project-forms/templates/${bookingTpl}`)).body.template;
  await h.call(c.t.owner, 'PUT', `/project-forms/templates/${bookingTpl}/draft`, { html: '<p>قالب جديد تماماً</p>', page: {}, rev: t.draftRev });
  const t2 = (await h.call(c.t.owner, 'GET', `/project-forms/templates/${bookingTpl}`)).body.template;
  await h.call(c.t.owner, 'POST', `/project-forms/templates/${bookingTpl}/publish`, { rev: t2.draftRev });
  const same = await h.call(c.t.e1, 'GET', `/project-forms/documents/${doc.id}`);
  assert.equal(same.body.document.html, html, 'the generated document is its own snapshot');
  // explicit regenerate: a new document from the new current version; the old one is kept as it was
  const re = await h.call(c.t.e1, 'POST', `/project-forms/units/${uid}/generate`, { kind: 'booking', regenerate: true });
  assert.equal(re.status, 201);
  assert.ok(re.body.document.html.includes('قالب جديد تماماً'));
  const old = await h.call(c.t.e1, 'GET', `/project-forms/documents/${doc.id}`);
  assert.deepEqual([old.body.document.status, old.body.document.html], ['superseded', html]);
  const docs = (await h.call(c.t.e1, 'GET', `/project-forms/units/${uid}/documents`)).body.documents;
  assert.deepEqual(docs.map((d: any) => d.status).sort(), ['draft', 'superseded']);
  assert.equal(await unitSnapshot(uid), before, 'the unit, its payments and commission records are untouched');
});

test('generated document: edit with revisions, final save locks it, never deleted; the unit is not contracted by it', async () => {
  const live = (await h.call(c.t.e1, 'GET', `/project-forms/units/${uid}/documents`)).body.documents.find((d: any) => d.status === 'draft');
  const d = (await h.call(c.t.e1, 'GET', `/project-forms/documents/${live.id}`)).body;
  assert.deepEqual(d.can, { edit: true, export: true });
  const s = await h.call(c.t.e1, 'PUT', `/project-forms/documents/${live.id}`, { html: d.document.html + '<p>ملاحظة يدوية</p>', page: d.document.page, rev: 1 });
  assert.equal(s.status, 200, JSON.stringify(s.body));
  assert.equal(s.body.document.rev, 2);
  assert.equal((await h.call(c.t.e1, 'PUT', `/project-forms/documents/${live.id}`, { html: '<p>x</p>', page: {}, rev: 1 })).status, 409, 'stale revision');
  assert.equal((await h.call(c.t.e2, 'PUT', `/project-forms/documents/${live.id}`, { html: '<p>x</p>', page: {}, rev: 2 })).status, 404);
  assert.equal((await h.call(c.t.e1, 'POST', `/project-forms/documents/${live.id}/exported`, { format: 'pdf' })).status, 200);
  const fin = await h.call(c.t.e1, 'POST', `/project-forms/documents/${live.id}/finalize`, { rev: 2 });
  assert.equal(fin.status, 200, JSON.stringify(fin.body));
  assert.equal(fin.body.document.status, 'final');
  assert.equal((await h.call(c.t.e1, 'PUT', `/project-forms/documents/${live.id}`, { html: '<p>x</p>', page: {}, rev: 2 })).status, 409, 'a final document is not edited');
  await assert.rejects(h.db.query(`UPDATE project_form_documents SET html = 'x' WHERE id = $1`, [live.id]), /final document/);
  await assert.rejects(h.db.query(`DELETE FROM project_form_documents WHERE id = $1`, [live.id]), /never deleted/);
  assert.equal((await h.db.query(`SELECT status FROM ex_units WHERE id = $1`, [uid])).rows[0].status, 'reserving', 'the reservation itself is unchanged');
  const acts = (await h.db.query(`SELECT DISTINCT action FROM audit_log WHERE action LIKE 'project_forms.document.%'`)).rows.map((x) => x.action).sort();
  assert.deepEqual(acts, ['project_forms.document.edited', 'project_forms.document.exported', 'project_forms.document.finalized',
    'project_forms.document.generated', 'project_forms.document.superseded']);
});

test('contract form: after the deposit is confirmed, by who may make it; the contract status rules are untouched', async () => {
  assert.equal((await h.call(c.t.owner, 'POST', `/project-forms/units/${uid}/generate`, { kind: 'contract' })).status, 409, 'not while the deposit waits');
  const pend = (await h.call(c.t.hr, 'GET', '/exclusive/payments')).body.payments.find((p: any) => p.unitId === uid);
  assert.equal((await h.call(c.t.hr, 'POST', `/exclusive/payments/${pend.id}/receive`, {})).status, 200);
  const before = await unitSnapshot(uid);
  // another project's template cannot be used for this unit
  const other = (await h.call(c.t.owner, 'GET', '/project-forms/projects')).body.projects.find((p: any) => p.name === 'مشروع قديم');
  const ot = (await h.call(c.t.owner, 'GET', `/project-forms/projects/${other.id}/templates`)).body.templates.find((x: any) => x.kind === 'contract');
  assert.equal((await h.call(c.t.owner, 'POST', `/project-forms/units/${uid}/generate`, { kind: 'contract', templateId: ot.id })).status, 400);
  const g = await h.call(c.t.owner, 'POST', `/project-forms/units/${uid}/generate`, { kind: 'contract' });
  assert.equal(g.status, 201, JSON.stringify(g.body));
  const html: string = g.body.document.html;
  assert.ok(html.includes('عميل الاستمارة') && html.includes('B-7') && html.includes('3,000,000'));
  assert.ok(html.includes('va-placeholder') && html.includes('لم يُكتب أي بند تلقائياً'), 'no contract clause is invented');
  assert.ok(html.includes('va-signature'));
  // not contracted yet: the contract's own fields are the blank «……», never a code
  assert.ok(html.includes('data-field="payment_type">……<') && html.includes('data-field="first_due_date">……\\……\\……<'));
  assert.equal(g.body.document.page.pageNumbers.enabled, true);
  const fin = await h.call(c.t.owner, 'POST', `/project-forms/documents/${g.body.document.id}/finalize`, { rev: 1 });
  assert.equal(fin.body.document.status, 'final');
  assert.equal(await unitSnapshot(uid), before, 'generating / finalizing a contract form does not contract the unit');
  assert.equal((await h.db.query(`SELECT status FROM ex_units WHERE id = $1`, [uid])).rows[0].status, 'reserved');
});

test('preview of a template with a unit\'s data: nothing saved, same unit visibility', async () => {
  const n = Number((await h.db.query(`SELECT count(*) FROM project_form_documents`)).rows[0].count);
  const p = await h.call(c.t.owner, 'POST', `/project-forms/templates/${contractTpl}/preview`,
    { unitId: uid, html: '<p>{{client_name}} — <span class="va-field" data-field="unit_price_words">x</span></p>', page: { header: '<p>{{project_name}}</p>' } });
  assert.equal(p.status, 200, JSON.stringify(p.body));
  assert.equal(p.body.html, `<p>عميل الاستمارة — <span class="va-field va-resolved" data-field="unit_price_words">${arabicWords(3_000_000)}</span></p>`);
  assert.equal(p.body.page.header, '<p>برج الاستمارات</p>');
  assert.equal(Number((await h.db.query(`SELECT count(*) FROM project_form_documents`)).rows[0].count), n);
});

test('render: the printable page (paged for the web app, native for Android), cleaned again, no script in native', async () => {
  assert.equal((await h.call(c.t.hr, 'POST', '/project-forms/render', { html: '<p>x</p>', page: {}, engine: 'paged' })).status, 403);
  const p = await h.call(c.t.e1, 'POST', '/project-forms/render', { html: '<p>نص</p><script>x()</script>', engine: 'paged', title: 'استمارة <b>',
    page: { size: 'A4', header: '<p>رأس</p>', pageNumbers: { enabled: true, position: 'right' } } });
  assert.equal(p.status, 200, JSON.stringify(p.body));
  assert.ok(p.body.html.startsWith('<!DOCTYPE html><html lang="ar"><head>'), 'the paginator\'s root stays ltr; the content is rtl');
  assert.ok(p.body.html.includes('.va-body, .va-run-header, .va-run-footer, table.va-frame { direction: rtl;'));
  assert.ok(p.body.html.includes('@page { size: 210mm 297mm;') && p.body.html.includes('@bottom-right { content: counter(page) " / " counter(pages)'));
  assert.ok(p.body.html.includes('<div class="va-run-header"><p>رأس</p></div>') && p.body.html.includes('%%VA_BASE%%/vendor/paged.polyfill.min.js'));
  assert.ok(!p.body.html.includes('x()') && p.body.html.includes('<title>استمارة &lt;b&gt;</title>'));
  const n = await h.call(c.t.e1, 'POST', '/project-forms/render', { html: '<p>نص</p>', engine: 'native', page: { orientation: 'landscape', footer: '<p>ذيل</p>' } });
  assert.ok(n.body.html.startsWith('<!DOCTYPE html><html lang="ar" dir="rtl">'));
  assert.ok(!/<script/i.test(n.body.html) && n.body.html.includes('size: 297mm 210mm') && n.body.html.includes('<tfoot><tr><td><p>ذيل</p></td></tr></tfoot>'));
});

// last: the client-details permission as migration 066 adds it (as exclusive-permissions.test.ts does)
test('field-level permission: without exclusive.view_client the client\'s details are withheld and their documents closed', async () => {
  await h.db.query(`INSERT INTO permissions (key, description) VALUES ('exclusive.view_client', 'x') ON CONFLICT DO NOTHING`);
  await h.db.query(`INSERT INTO role_permissions (role_key, perm_key) SELECT r.key, 'exclusive.view_client' FROM roles r ON CONFLICT DO NOTHING`);
  await h.db.query(`INSERT INTO employee_permissions (employee_id, perm_key, allow) VALUES ($1, 'exclusive.view_client', false)`, [c.ids.e1]);
  forgetPermissionKeys();
  const f = (await h.call(c.t.e1, 'GET', '/project-forms/fields')).body.fields;
  assert.deepEqual(f.filter((x: any) => !x.allowed).map((x: any) => x.key).sort(), ['client_address', 'client_national_id', 'client_phone']);
  const docs = (await h.call(c.t.e1, 'GET', `/project-forms/units/${uid}/documents`)).body.documents;
  const held = docs.find((d: any) => d.kind === 'booking' && d.restricted);
  assert.equal((await h.call(c.t.e1, 'GET', `/project-forms/documents/${held.id}`)).status, 403, 'a document holding the client\'s details');
  const plain = docs.find((d: any) => d.kind === 'booking' && !d.restricted);
  assert.equal((await h.call(c.t.e1, 'GET', `/project-forms/documents/${plain.id}`)).status, 200, 'one without them stays open to him');
  // a new one made by him: the client's phone / ID / address are written as blanks, the document is not restricted
  const t = (await h.call(c.t.owner, 'GET', `/project-forms/templates/${bookingTpl}`)).body;
  await h.call(c.t.owner, 'POST', `/project-forms/templates/${bookingTpl}/current`, { versionId: t.versions.find((v: any) => v.versionNo === 1).id });
  const g = await h.call(c.t.e1, 'POST', `/project-forms/units/${uid}/generate`, { kind: 'booking', regenerate: true });
  assert.equal(g.status, 201, JSON.stringify(g.body));
  assert.equal(g.body.document.restricted, false);
  assert.ok(!g.body.document.html.includes('01011112222') && !g.body.document.html.includes('29001011234567') && !g.body.document.html.includes('المعادي'));
  assert.ok(g.body.document.html.includes('عميل الاستمارة'), 'the name stays (as on the unit screens)');
  // and he cannot type them into it by hand
  const add = await h.call(c.t.e1, 'PUT', `/project-forms/documents/${g.body.document.id}`,
    { html: g.body.document.html.replace(/data-field="client_phone"/g, 'data-field="x"') + '<p>{{client_phone}}</p>', page: {}, rev: 1 });
  assert.equal(add.status, 400, 'unknown field x');
  const add2 = await h.call(c.t.e1, 'PUT', `/project-forms/documents/${g.body.document.id}`,
    { html: '<p><span class="va-field" data-field="unit_no">B-7</span></p><p>{{client_national_id}}</p>', page: {}, rev: 1 });
  assert.equal(add2.status, 200, 'a field the document already held may stay');
  const gen = (await h.db.query(`SELECT after FROM audit_log WHERE action = 'project_forms.document.generated' AND entity_id = $1`, [g.body.document.id])).rows[0].after;
  assert.deepEqual(gen.withheld.sort(), ['client_address', 'client_national_id', 'client_phone']);
});
