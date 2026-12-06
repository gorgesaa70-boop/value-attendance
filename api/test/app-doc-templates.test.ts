import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { harness, cast, type Harness } from './helpers.ts';
import { APP_DOC_TYPES } from '../src/lib/app-doc-types.ts';

/**
 * قوالب مستندات التطبيق (migration 109): the library lists the real document types; the draft starts from the built-in
 * wording; autosave with revision conflicts; publish / restore / back to the built-in; preview with sample values only;
 * an issued document keeps its version after the template changes; permissions and the audit trail.
 */
let h: Harness; let c: Awaited<ReturnType<typeof cast>>;
before(async () => { h = await harness('2026-12-06T10:00:00Z'); c = await cast(h); });
after(async () => { await h.close(); });

const T = 'voucher_expense';
const real = { company_name: 'Value', ref_no: 'EX-1001', date: '2026-12-05', amount: 2500, beneficiary: 'مورد الأدوات', category: 'أدوات مكتبية', reason: 'ورق وأحبار', payment_method: 'نقداً', cashbox: 'خزنة المكتب', notes: '' };

test('the library lists every registry type (built-in until published) and the documents not in it, with reasons', async () => {
  assert.equal((await h.call(null, 'GET', '/doc-templates')).status, 401);
  assert.equal((await h.call(c.t.e1, 'GET', '/doc-templates')).status, 403, 'a salesperson does not see the library');
  assert.equal((await h.call(c.t.acc, 'GET', '/doc-templates')).status, 403, 'only owner / manager hold the keys by default');
  const r = await h.call(c.t.owner, 'GET', '/doc-templates');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.types.map((x: any) => x.docType), APP_DOC_TYPES.map((t) => t.key));
  assert.ok(r.body.types.every((x: any) => x.status === 'builtin'));
  assert.ok(r.body.notInLibrary.length > 0 && r.body.notInLibrary.every((x: any) => x.reasonAr));
  assert.deepEqual(r.body.can, { edit: true, publish: true });
  assert.equal((await h.call(c.t.owner, 'GET', '/doc-templates/nope')).status, 404, 'no invented types');
  assert.deepEqual((await h.call(c.t.e1, 'GET', '/doc-templates/active')).body.active, {}, 'nothing customized: every screen prints as before');
});

test('opening a type makes its draft once from the built-in layout; fields carry descriptions and sources', async () => {
  await Promise.all(Array.from({ length: 5 }, () => h.call(c.t.owner, 'GET', `/doc-templates/${T}`)));
  assert.equal(Number((await h.db.query(`SELECT count(*) FROM app_doc_templates WHERE doc_type = $1`, [T])).rows[0].count), 1);
  const r = await h.call(c.t.owner, 'GET', `/doc-templates/${T}`);
  assert.equal(r.status, 200);
  assert.ok(r.body.template.draftHtml.includes('data-field="amount"'));
  assert.equal(r.body.template.draftRev, 1);
  assert.ok(r.body.fields.every((f: any) => f.description && f.source));
  assert.equal(r.body.fields.find((f: any) => f.key === 'amount_words').computed, true, 'the words of an amount are computed, never typed');
  assert.deepEqual(r.body.versions, []);
});

test('autosave: cleaned HTML, unknown fields dropped, revision conflicts refused; editing needs doc_templates.edit', async () => {
  const t0 = (await h.call(c.t.owner, 'GET', `/doc-templates/${T}`)).body.template;
  const html = t0.draftHtml + '<p>سطر جديد <span class="va-field" data-field="beneficiary" contenteditable="false">x</span>'
    + '<span class="va-field" data-field="salary_secret">y</span></p><script>alert(1)</script><img src="https://evil.example/a.png">';
  assert.equal((await h.call(c.t.e1, 'PUT', `/doc-templates/${T}/draft`, { html, page: t0.draftPage, rev: t0.draftRev })).status, 403);
  const unk = await h.call(c.t.owner, 'PUT', `/doc-templates/${T}/draft`, { html, page: t0.draftPage, rev: t0.draftRev });
  assert.equal(unk.status, 400, 'a field this document does not have is refused (never a value from elsewhere)');
  assert.deepEqual(unk.body.error.details.fields, ['salary_secret']);
  const s = await h.call(c.t.owner, 'PUT', `/doc-templates/${T}/draft`, { html: html.replace(/<span class="va-field" data-field="salary_secret">y<\/span>/, ''), page: { ...t0.draftPage, size: 'A5' }, rev: t0.draftRev });
  assert.equal(s.status, 200, JSON.stringify(s.body));
  assert.ok(!/script|evil\.example|salary_secret/.test(s.body.template.draftHtml));
  assert.ok(s.body.template.draftHtml.includes('سطر جديد'));
  assert.equal(s.body.template.draftRev, 2);
  const stale = await h.call(c.t.owner, 'PUT', `/doc-templates/${T}/draft`, { html: '<p>قديم</p>', page: t0.draftPage, rev: t0.draftRev });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error.details.reason, 'rev_conflict');
  // autosave every few seconds → one audit row
  await h.call(c.t.owner, 'PUT', `/doc-templates/${T}/draft`, { html: s.body.template.draftHtml, page: s.body.template.draftPage, rev: 2 });
  const n = (await h.db.query(`SELECT count(*)::int AS n FROM audit_log WHERE action = 'doc_templates.edited'`)).rows[0].n;
  assert.equal(n, 1);
});

test('preview uses the sample values and says so; it never stores anything', async () => {
  const p = await h.call(c.t.owner, 'POST', `/doc-templates/${T}/preview`, { engine: 'native' });
  assert.equal(p.status, 200, JSON.stringify(p.body));
  assert.ok(p.body.html.includes('بيانات تجريبية'));
  assert.ok(p.body.html.includes(APP_DOC_TYPES[0].sample.beneficiary as string));
  assert.equal(Number((await h.db.query(`SELECT count(*) FROM app_doc_issues`)).rows[0].count), 0);
});

test('issue before publishing: 409 builtin (the app keeps its built-in layout)', async () => {
  const r = await h.call(c.t.acc, 'POST', `/doc-templates/${T}/issue`, { engine: 'native', sourceKey: 'expense:1', values: real });
  assert.equal(r.status, 409);
  assert.equal(r.body.error.details.reason, 'builtin');
});

let v1 = '';
test('publish needs doc_templates.publish; a version is immutable; the type becomes active', async () => {
  const t = (await h.call(c.t.owner, 'GET', `/doc-templates/${T}`)).body.template;
  assert.equal((await h.call(c.t.e1, 'POST', `/doc-templates/${T}/publish`, { rev: t.draftRev })).status, 403);
  const p = await h.call(c.t.owner, 'POST', `/doc-templates/${T}/publish`, { rev: t.draftRev, note: 'أول نسخة' });
  assert.equal(p.status, 200, JSON.stringify(p.body));
  assert.equal(p.body.template.status, 'template');
  assert.equal(p.body.template.currentVersionNo, 1);
  assert.equal(p.body.template.unpublishedChanges, false);
  v1 = p.body.template.currentVersionId;
  await assert.rejects(h.db.query(`UPDATE app_doc_template_versions SET html = 'x' WHERE id = $1`, [v1]));
  await assert.rejects(h.db.query(`DELETE FROM app_doc_template_versions WHERE id = $1`, [v1]));
  assert.deepEqual((await h.call(c.t.e1, 'GET', '/doc-templates/active')).body.active, { [T]: { versionNo: 1 } });
});

let issue1 = '';
test('issue: values written in (amount, words, date format), bad numbers and unknown fields refused, print permission enforced', async () => {
  const bad = await h.call(c.t.acc, 'POST', `/doc-templates/${T}/issue`, { engine: 'native', sourceKey: 'expense:1', values: { ...real, amount: 'ألفين' } });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error.details.reason, 'bad_number');
  const unk = await h.call(c.t.acc, 'POST', `/doc-templates/${T}/issue`, { engine: 'native', sourceKey: 'expense:1', values: { ...real, salary: 9 } });
  assert.equal(unk.status, 400);
  const r = await h.call(c.t.acc, 'POST', `/doc-templates/${T}/issue`, { engine: 'native', sourceKey: 'expense:1', values: { ...real, amount_words: 'مليون' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok(r.body.html.includes('2,500'));
  assert.ok(r.body.html.includes('05/12/2026'));
  assert.ok(r.body.html.includes('ألفان وخمسمائة') || r.body.html.includes('الفان وخمسمائة') || /خمسمائة/.test(r.body.html), 'words computed from the amount');
  assert.ok(!r.body.html.includes('مليون'), 'the words sent by the client are ignored');
  assert.ok(r.body.html.includes('سطر جديد'));
  assert.equal(r.body.versionNo, 1);
  assert.equal(r.body.reused, false);
  issue1 = r.body.issueId;
  // payslip needs employee.salary_read (as its print button does)
  const ps = await h.call(c.t.e1, 'POST', `/doc-templates/payslip/issue`, { engine: 'native', sourceKey: 'payslip:x', values: { employee_name: 'x' } });
  assert.equal(ps.status, 403);
});

test('a changed template never changes an issued document; restore and back to built-in', async () => {
  const t = (await h.call(c.t.owner, 'GET', `/doc-templates/${T}`)).body.template;
  const s = await h.call(c.t.owner, 'PUT', `/doc-templates/${T}/draft`, { html: '<p>تصميم تاني <span class="va-field" data-field="amount">م</span></p>', page: t.draftPage, rev: t.draftRev });
  assert.equal(s.status, 200);
  const p2 = await h.call(c.t.owner, 'POST', `/doc-templates/${T}/publish`, { rev: s.body.template.draftRev });
  assert.equal(p2.body.template.currentVersionNo, 2);
  // the same record with the same values: the same document (version 1)
  const again = await h.call(c.t.acc, 'POST', `/doc-templates/${T}/issue`, { engine: 'native', sourceKey: 'expense:1', values: real });
  assert.equal(again.status, 200);
  assert.deepEqual([again.body.issueId, again.body.versionNo, again.body.reused], [issue1, 1, true]);
  assert.ok(again.body.html.includes('سطر جديد') && !again.body.html.includes('تصميم تاني'));
  assert.equal((await h.db.query(`SELECT print_count FROM app_doc_issues WHERE id = $1`, [issue1])).rows[0].print_count, 2);
  // a new record: the current version
  const fresh = await h.call(c.t.acc, 'POST', `/doc-templates/${T}/issue`, { engine: 'native', sourceKey: 'expense:2', values: { ...real, ref_no: 'EX-1002' } });
  assert.equal(fresh.body.versionNo, 2);
  assert.ok(fresh.body.html.includes('تصميم تاني'));
  await assert.rejects(h.db.query(`DELETE FROM app_doc_issues WHERE id = $1`, [issue1]), /never deleted/);
  await assert.rejects(h.db.query(`UPDATE app_doc_issues SET field_values = '{}' WHERE id = $1`, [issue1]));
  // restore version 1
  const rs = await h.call(c.t.owner, 'POST', `/doc-templates/${T}/current`, { versionId: v1 });
  assert.equal(rs.status, 200);
  assert.equal(rs.body.template.currentVersionNo, 1);
  // revert the draft to version 1 (edit)
  const cur = (await h.call(c.t.owner, 'GET', `/doc-templates/${T}`)).body;
  assert.equal(cur.versions.length, 2);
  const rv = await h.call(c.t.owner, 'POST', `/doc-templates/${T}/revert`, { versionId: v1, rev: cur.template.draftRev });
  assert.equal(rv.status, 200);
  assert.ok(rv.body.template.draftHtml.includes('سطر جديد'));
  // back to the built-in layout
  assert.equal((await h.call(c.t.e1, 'POST', `/doc-templates/${T}/builtin`, {})).status, 403);
  const bi = await h.call(c.t.owner, 'POST', `/doc-templates/${T}/builtin`, {});
  assert.equal(bi.body.template.status, 'builtin');
  assert.deepEqual((await h.call(c.t.e1, 'GET', '/doc-templates/active')).body.active, {});
  // versions are all kept
  assert.equal(Number((await h.db.query(`SELECT count(*) FROM app_doc_template_versions WHERE doc_type = $1`, [T])).rows[0].count), 2);
  const actions = (await h.db.query(`SELECT action FROM audit_log WHERE action LIKE 'doc_templates.%' ORDER BY at, action`)).rows.map((x) => x.action);
  for (const a of ['doc_templates.created', 'doc_templates.edited', 'doc_templates.version_published', 'doc_templates.issued', 'doc_templates.version_changed', 'doc_templates.reverted', 'doc_templates.builtin_restored'])
    assert.ok(actions.includes(a), a);
});

test('every registry default layout passes the sanitizer and previews', async () => {
  for (const t of APP_DOC_TYPES.filter((x) => x.key !== T)) { // T was edited above
    const r = await h.call(c.t.owner, 'GET', `/doc-templates/${t.key}`);
    assert.equal(r.status, 200, t.key);
    for (const f of t.fields.filter((x) => t.html.includes(`data-field="${x.key}"`))) assert.ok(r.body.template.draftHtml.includes(`data-field="${f.key}"`), `${t.key}.${f.key} kept`);
    const p = await h.call(c.t.owner, 'POST', `/doc-templates/${t.key}/preview`, { engine: 'paged' });
    assert.equal(p.status, 200, t.key);
  }
});
