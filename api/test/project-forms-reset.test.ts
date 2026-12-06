import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { harness, cast, asLead, type Harness } from './helpers.ts';

/**
 * The owner's «مسح البيانات» (data-reset.ts) with project forms in use (107): the projects and units are emptied as
 * before, and the templates, their versions and the generated documents all stay — nothing is deleted, the reset is
 * not refused. A document whose unit is gone keeps its historical references (unit / project ids and names) and is
 * read by the office only.
 */
let h: Harness; let c: Awaited<ReturnType<typeof cast>>;
before(async () => { h = await harness('2026-11-10T10:00:00Z'); c = await cast(h); });
after(async () => { await h.close(); });

const n = async (t: string) => (await h.db.query(`SELECT count(*)::int AS n FROM ${t}`)).rows[0].n as number;

test('data reset keeps every project form template, version and generated document', { skip: process.env.TEST_APP_ROLE === '1' && 'the runtime role is refused TRUNCATE by design (least-privilege.test.ts)' }, async () => {
  const pr = await h.call(c.t.owner, 'POST', '/exclusive/projects', { name: 'برج الحفظ', ownerName: 'أ. سامي' });
  assert.equal(pr.status, 201, JSON.stringify(pr.body));
  const u = await h.call(c.t.e1, 'POST', '/exclusive/units', await asLead(h, c.ids.e1, { projectId: pr.body.project.id, unitNo: 'K-1',
    clientName: 'عميل محفوظ', clientPhone: '01011112299', unitPrice: 1_000_000, depositAmount: 20_000, paymentMethod: 'cash', depositPaidOn: '2026-11-10' }));
  assert.equal(u.status, 201, JSON.stringify(u.body));
  const g = await h.call(c.t.e1, 'POST', `/project-forms/units/${u.body.unit.id}/generate`, { kind: 'booking' });
  assert.equal(g.status, 201, JSON.stringify(g.body));
  const docId = g.body.document.id;
  const before = { t: await n('project_form_templates'), v: await n('project_form_template_versions'), d: await n('project_form_documents') };
  const docBefore = (await h.db.query(`SELECT html, field_values, status FROM project_form_documents WHERE id = $1`, [docId])).rows[0];

  const dry = await h.call(c.t.owner, 'POST', '/admin/data-reset', { employees: [], attendance: [] });
  assert.equal(dry.status, 200, JSON.stringify(dry.body));
  assert.deepEqual(dry.body.dependencyBlockers, [], 'the project forms are not dependents of the wiped tables');
  const res = await h.call(c.t.owner, 'POST', '/admin/data-reset', { employees: [], attendance: [], dryRun: false, confirm: 'امسح البيانات' });
  assert.equal(res.status, 200, JSON.stringify(res.body));

  assert.equal(await n('ex_units'), 0, 'the units went, as before');
  assert.equal(await n('commission_projects'), 0);
  assert.deepEqual({ t: await n('project_form_templates'), v: await n('project_form_template_versions'), d: await n('project_form_documents') }, before,
    'nothing of the project forms was deleted');
  const docAfter = (await h.db.query(`SELECT html, field_values, status, unit_id, project_name, unit_label FROM project_form_documents WHERE id = $1`, [docId])).rows[0];
  assert.deepEqual({ html: docAfter.html, field_values: docAfter.field_values, status: docAfter.status }, docBefore, 'the document is unchanged');
  assert.equal(docAfter.unit_id, u.body.unit.id, 'its historical references stay');
  assert.deepEqual([docAfter.project_name, docAfter.unit_label], ['برج الحفظ', 'K-1']);

  // the office reads the kept document; its salesperson (whose unit is gone) does not
  const kept = await h.call(c.t.owner, 'GET', '/project-forms/kept-documents');
  assert.equal(kept.status, 200, JSON.stringify(kept.body));
  assert.deepEqual(kept.body.documents.map((d: any) => [d.id, d.projectName, d.unitLabel]), [[docId, 'برج الحفظ', 'K-1']]);
  assert.equal((await h.call(c.t.owner, 'GET', `/project-forms/documents/${docId}`)).status, 200);
  assert.equal((await h.call(c.t.e1, 'GET', `/project-forms/documents/${docId}`)).status, 404);
  assert.equal((await h.call(c.t.e1, 'GET', '/project-forms/kept-documents')).status, 403);
  // a document is still never deleted
  await assert.rejects(h.db.query(`DELETE FROM project_form_documents WHERE id = $1`, [docId]), /never deleted/);
});
