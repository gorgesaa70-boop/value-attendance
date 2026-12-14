import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { harness, cast, legacyRows, asLead, type Harness } from './helpers.ts';
import { htmlConvert, htmlPlan } from '../src/lib/html-backfill.ts';
import { materialize } from '../src/lib/html-images.ts';
import { copy, verify, link } from '../src/lib/files-backfill.ts';

/**
 * R2-only enforced by the DATABASE (proposed 126 / 127) and the backfill of images embedded in template HTML.
 * Throw-away local databases only; the rollback scripts are never run here.
 */
const SQL = (f: string) => readFileSync(new URL(`../../db/proposed/${f}`, import.meta.url), 'utf8');
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const png = (fill: number) => Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), Buffer.alloc(120, fill)]);
const gif = Buffer.concat([Buffer.from('GIF89a', 'latin1'), Buffer.alloc(60, 9)]);
const url = (mime: string, b: Buffer) => `data:${mime};base64,${b.toString('base64')}`;
const PLACEHOLDER = 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==';

let h: Harness; let c: Awaited<ReturnType<typeof cast>>; let tpl = ''; let pid = '';
before(async () => {
  h = await harness('2026-12-12T08:00:00Z'); c = await cast(h);
  pid = (await h.call(c.t.owner, 'POST', '/exclusive/projects', { name: 'مشروع قديم', ownerName: 'أ. سامي', ownerPhone: '0100' })).body.project.id;
  tpl = (await h.call(c.t.owner, 'GET', `/project-forms/projects/${pid}/templates`)).body.templates[0].id;
});
after(async () => { await h.close(); });

test('126: every legacy bytes column refuses new or changed content; an unrelated edit of an old row still works', async () => {
  const pdf = Buffer.concat([Buffer.from('%PDF-1.4 '), Buffer.alloc(100, 1)]);
  await h.db.query(`UPDATE employees SET position_key = 'admin_officer' WHERE id = $1`, [c.ids.acc]);   // may add leads
  const channel = (await h.call(c.t.acc, 'GET', '/leads/meta')).body.channels[0].id;
  const lead = (await h.call(c.t.acc, 'POST', '/leads', { fullName: 'عميل قديم', phone: '01030000777', projectId: pid, channelId: channel, assignees: [c.ids.e2] })).body.lead;
  await assert.rejects(h.db.query(`INSERT INTO lead_attachments (lead_id, file_name, mime, size_bytes, data) VALUES ($1, 'a.pdf', 'application/pdf', $2, $3)`,
    [lead.id, pdf.length, pdf]), /R2-only: lead_attachments\.data holds no file content/);
  await assert.rejects(h.db.query(`UPDATE employees SET photo = $2 WHERE id = $1`, [c.ids.e1, png(1)]), /R2-only: employees\.photo/);
  await assert.rejects(h.db.query(`INSERT INTO company_assets (key, mime, data) VALUES ('logo', 'image/png', $1)
    ON CONFLICT (key) DO UPDATE SET data = EXCLUDED.data`, [png(2).toString('base64')]), /R2-only: company_assets\.data/);
  // a row that still holds its old bytes (before the backfill) keeps them, and other edits of it work
  const old = await legacyRows(h, async (q) => (await q.query(`INSERT INTO lead_attachments (lead_id, file_name, mime, size_bytes, data)
    VALUES ($1, 'old.pdf', 'application/pdf', $2, $3) RETURNING id`, [lead.id, pdf.length, pdf])).rows[0].id);
  await h.db.query(`UPDATE lead_attachments SET file_name = 'renamed.pdf' WHERE id = $1`, [old]);
  assert.equal((await h.db.query(`SELECT file_name, data IS NOT NULL AS has FROM lead_attachments WHERE id = $1`, [old])).rows[0].has, true);
  await assert.rejects(h.db.query(`UPDATE lead_attachments SET data = $2 WHERE id = $1`, [old, Buffer.concat([pdf, Buffer.from('x')])]), /R2-only/);
  // clearing it (the approved switch) is allowed
  await h.db.query(`DELETE FROM lead_attachments WHERE id = $1`, [old]).catch(() => undefined);
});

test('126: template / document HTML and page values refuse an embedded image (a reference is fine)', async () => {
  await assert.rejects(h.db.query(`UPDATE project_form_templates SET draft_html = $2 WHERE id = $1`, [tpl, `<p><img src="${url('image/png', png(3))}"></p>`]),
    /R2-only: project_form_templates\.draft_html/);
  await assert.rejects(h.db.query(`UPDATE project_form_templates SET draft_page = $2::jsonb WHERE id = $1`, [tpl, JSON.stringify({ header: `<img src="${url('image/png', png(3))}">` })]),
    /R2-only: project_form_templates\.draft_page/);
  await h.db.query(`UPDATE project_form_templates SET draft_html = $2 WHERE id = $1`, [tpl, `<p><img src="va-file:form_image/00000000-0000-4000-8000-000000000000"></p>`]);
});

test('HTML backfill: plan, dry run (nothing changes), apply (images in R2 once each, verified; field placeholder → va-field:image); printing shows the same pictures', async () => {
  const logo = png(4);
  const html = `<p>العقد</p><img src="${url('image/png', logo)}" alt="logo"><img data-field="developerLogo" src="${PLACEHOLDER}"><img src="${url('image/gif', gif)}">`;
  const header = `<div><img src="${url('image/png', logo)}"></div>`;   // the same picture again: stored once
  await legacyRows(h, (q) => q.query(`UPDATE project_form_templates SET draft_html = $2, draft_page = $3::jsonb WHERE id = $1`,
    [tpl, html, JSON.stringify({ header, footer: '' })]));
  const p = Object.fromEntries((await htmlPlan(h.db)).map((x) => [x.table, x]));
  assert.equal(p.project_form_templates.rows, 1);
  assert.equal(p.project_form_templates.images, 4, 'logo, placeholder, gif, logo again');

  const objectsBefore = h.r2!.objects.size;
  const dry = await htmlConvert(h.db);
  assert.equal(dry.tally.would_convert, 1, JSON.stringify(dry));
  assert.equal((await h.db.query(`SELECT draft_html FROM project_form_templates WHERE id = $1`, [tpl])).rows[0].draft_html, html, 'dry run: the row is untouched');

  const res = await htmlConvert(h.db, { apply: true });
  assert.equal(res.tally.converted, 1, JSON.stringify(res));
  assert.equal(res.problems.length, 0);
  const row = (await h.db.query(`SELECT draft_html, draft_page FROM project_form_templates WHERE id = $1`, [tpl])).rows[0];
  assert.doesNotMatch(row.draft_html, /data:image\//);
  assert.doesNotMatch(JSON.stringify(row.draft_page), /data:image\//);
  assert.match(row.draft_html, /data-field="developerLogo" src="va-field:image"/);
  const refs = [...row.draft_html.matchAll(/va-file:form_image\/([0-9a-f-]{36})/g)].map((m: RegExpMatchArray) => m[1]);
  assert.equal(refs.length, 2);
  assert.match(row.draft_page.header, new RegExp(`va-file:form_image/${refs[0]}`), 'the header points at the same stored logo');
  // each picture once in R2 and in the image table, with the embedded bytes' SHA-256
  assert.equal(h.r2!.objects.size, objectsBefore + 2);
  const imgs = (await h.db.query(`SELECT i.file_id, i.sha256, f.status, f.ref_count FROM project_form_images i JOIN file_objects f ON f.id = i.file_id WHERE i.file_id = ANY($1::uuid[])`, [refs])).rows;
  assert.deepEqual(imgs.map((x) => x.sha256).sort(), [sha(logo), sha(gif)].sort());
  assert.ok(imgs.every((x) => x.status === 'verified' && x.ref_count === 1));
  // what prints is exactly the picture that was embedded (the placeholder back as the 1×1 GIF)
  const printed = await materialize(h.db, 'form_image', row.draft_html);
  assert.equal(printed, html);
  // a second run finds nothing
  assert.equal((await htmlConvert(h.db, { apply: true })).tally.converted, 0);
  assert.equal((await htmlPlan(h.db)).reduce((n, x) => n + x.rows, 0), 0);
});

test('HTML backfill on history that is never edited (found on the production copy): a published version and a FINAL document are converted; their guards still refuse everything else', async () => {
  const u = await h.call(c.t.e1, 'POST', '/exclusive/units', await asLead(h, c.ids.e1, { projectId: pid, unitNo: 'H-1', clientName: 'عميل السجل',
    clientPhone: '01011112233', unitPrice: 1_000_000, depositAmount: 20_000, paymentMethod: 'cash', depositPaidOn: '2026-12-12' }));
  assert.equal(u.status, 201, JSON.stringify(u.body));
  const g = await h.call(c.t.e1, 'POST', `/project-forms/units/${u.body.unit.id}/generate`, { kind: 'booking' });
  assert.equal(g.status, 201, JSON.stringify(g.body));
  const docId = g.body.document.id as string;
  const logo = png(7);
  const html = `<p>سجل</p><img src="${url('image/png', logo)}"><img data-field="developerLogo" src="${PLACEHOLDER}">`;
  // as production has them: a published version and a final document with the pictures inside (written before R2-only)
  const verId = await legacyRows(h, async (q) => {
    const v = (await q.query(`INSERT INTO project_form_template_versions
        SELECT (jsonb_populate_record(NULL::project_form_template_versions, to_jsonb(v) || jsonb_build_object('id', gen_random_uuid(), 'version_no', v.version_no + 100, 'html', $2::text))).*
          FROM project_form_template_versions v WHERE v.id = (SELECT template_version_id FROM project_form_documents WHERE id = $1) RETURNING id`, [docId, html])).rows[0].id;
    await q.query(`UPDATE project_form_documents SET html = $2, status = 'final' WHERE id = $1`, [docId, html]);
    return v as string;
  });
  const before = {
    ver: (await h.db.query(`SELECT to_jsonb(v) - 'html' AS rest FROM project_form_template_versions v WHERE id = $1`, [verId])).rows[0].rest,
    doc: (await h.db.query(`SELECT to_jsonb(d) - 'html' AS rest FROM project_form_documents d WHERE id = $1`, [docId])).rows[0].rest,
  };
  // the guards, unchanged for everyone else
  await assert.rejects(h.db.query(`UPDATE project_form_template_versions SET html = '<p>x</p>' WHERE id = $1`, [verId]), /append-only/);
  await assert.rejects(h.db.query(`UPDATE project_form_documents SET html = '<p>x</p>' WHERE id = $1`, [docId]), /final document is not edited/);
  await assert.rejects(h.db.query(`DELETE FROM project_form_template_versions WHERE id = $1`, [verId]), /append-only/);
  // even with the backfill's flag: only image sources may change, only to a reference that exists, nothing else
  const flagged = (sql: string, args: unknown[]) => h.db.tx(async (q) => { await q.query(`SELECT set_config('va.html_backfill', 'on', true)`); await q.query(sql, args); });
  await assert.rejects(flagged(`UPDATE project_form_template_versions SET html = replace(html, '<p>سجل</p>', '<p>عدّل</p>') WHERE id = $1`, [verId]), /append-only|R2-only/, 'a text change (the picture still inside: 126 refuses it first)');
  await assert.rejects(flagged(`UPDATE project_form_template_versions SET html = regexp_replace(replace(html, '${PLACEHOLDER}', 'va-field:image'), 'data:image/png;base64,[A-Za-z0-9+/=]+', 'va-file:form_image/00000000-0000-4000-8000-000000000000') WHERE id = $1`, [verId]), /append-only/, 'nothing embedded left, but a reference to no stored image');
  await assert.rejects(flagged(`UPDATE project_form_template_versions SET version_no = version_no + 1 WHERE id = $1`, [verId]), /append-only/, 'another column');
  await assert.rejects(flagged(`UPDATE project_form_documents SET status = 'draft', html = replace(html, '${PLACEHOLDER}', 'va-field:image') WHERE id = $1`, [docId]), /final document is not edited/, 'the status with it');

  const res = await htmlConvert(h.db, { apply: true, only: ['project_form_template_versions', 'project_form_documents'] });
  assert.equal(res.tally.converted, 2, JSON.stringify(res));
  assert.equal(res.problems.length, 0);
  for (const [t, id] of [['project_form_template_versions', verId], ['project_form_documents', docId]] as const) {
    const row = (await h.db.query(`SELECT html, to_jsonb(x) - 'html' AS rest FROM ${t} x WHERE id = $1`, [id])).rows[0];
    assert.doesNotMatch(row.html, /data:image\//, t);
    assert.equal(await materialize(h.db, 'form_image', row.html), html, `${t}: prints exactly what was embedded`);
    assert.deepEqual(row.rest, t === 'project_form_documents' ? before.doc : before.ver, `${t}: nothing else changed (still final)`);
  }
  // the flag ended with the backfill's statement: the guards refuse again
  await assert.rejects(h.db.query(`UPDATE project_form_documents SET html = '<p>x</p>' WHERE id = $1`, [docId]), /final document is not edited/);
});

test('HTML backfill: an embedded picture that is not an accepted image stays, reported (never forced, never dropped)', async () => {
  const svg = `<img src="data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString('base64')}">`;
  await legacyRows(h, (q) => q.query(`UPDATE project_form_templates SET draft_html = $2 WHERE id = $1`, [tpl, svg]));
  const res = await htmlConvert(h.db, { apply: true });
  assert.equal(res.tally.unsupported_image, 1, JSON.stringify(res));
  assert.equal((await h.db.query(`SELECT draft_html FROM project_form_templates WHERE id = $1`, [tpl])).rows[0].draft_html, svg);
  // and 126 refuses to install while it is there
  await assert.rejects(h.db.tx((q) => q.query(SQL('126_r2_only_enforce.sql'))), /still embeds images in 1 row/);
  await legacyRows(h, (q) => q.query(`UPDATE project_form_templates SET draft_html = '<p>x</p>' WHERE id = $1`, [tpl]));
  await h.db.tx((q) => q.query(SQL('126_r2_only_enforce.sql')));   // re-runnable once clean
});

test('126 moves the generated JSON forms to form_data (verified); the API serves the same JSON', async () => {
  const form = { employeeName: 'موظف', imei: '356789012345678', accessories: ['charger'] };
  const bytes = Buffer.from(JSON.stringify(form), 'utf8');
  const id = await legacyRows(h, async (q) => (await q.query(`INSERT INTO employee_documents (employee_id, kind, title, file_name, mime, size_bytes, content, uploaded_by)
    VALUES ($1, 'other', 'إقرار استلام عهدة', 'custody-receipt-0001.json', 'application/json', $2, $3, $4) RETURNING id`, [c.ids.e1, bytes.length, bytes, c.ids.hr])).rows[0].id);
  await h.db.tx((q) => q.query(SQL('126_r2_only_enforce.sql')));
  const row = (await h.db.query(`SELECT content, content_file_id, form_data FROM employee_documents WHERE id = $1`, [id])).rows[0];
  assert.equal(row.content, null);
  assert.equal(row.content_file_id, null);
  assert.deepEqual(row.form_data, form);
  const dl = await h.call(c.t.hr, 'GET', `/documents/${id}`);
  assert.equal(dl.status, 200);
  assert.deepEqual(JSON.parse(dl.raw.toString('utf8')), form);
});

test('127 refuses while a single row still holds file content; after the real backfill (copy → verify → link) every legacy column is NULL-only (validated)', async () => {
  const pdf = Buffer.concat([Buffer.from('%PDF-1.4 '), Buffer.alloc(80, 2)]);
  const debt = await h.call(c.t.e1, 'POST', '/wallet/transactions', { kind: 'loan_request', counterpartyId: c.ids.e2, amount: 10, description: 'قديم' });
  assert.equal(debt.status, 201, JSON.stringify(debt.body));
  const att = await legacyRows(h, async (q) => (await q.query(`INSERT INTO wallet_attachments (transaction_id, uploaded_by, file_name, mime, size_bytes, content)
    VALUES ($1, $2, 'r.pdf', 'application/pdf', $3, $4) RETURNING id`, [debt.body.transaction.id, c.ids.e1, pdf.length, pdf])).rows[0].id);
  const doc = Buffer.concat([Buffer.from('%PDF-1.4 '), Buffer.alloc(90, 3)]);
  const docId = await legacyRows(h, async (q) => (await q.query(`INSERT INTO employee_documents (employee_id, kind, title, file_name, mime, size_bytes, content, uploaded_by)
    VALUES ($1, 'other', 'شهادة', 'cert.pdf', 'application/pdf', $2, $3, $4) RETURNING id`, [c.ids.e1, doc.length, doc, c.ids.hr])).rows[0].id);
  await assert.rejects(h.db.tx((q) => q.query(SQL('127_r2_only_lock.sql'))),
    /127 refused: file content is still in PostgreSQL: employee_documents\.content=1 wallet_attachments\.content=1/);
  assert.equal((await h.db.query(`SELECT count(*)::int AS n FROM pg_constraint WHERE conname LIKE '%\\_r2\\_only'`)).rows[0].n, 0, 'nothing applied');

  await h.db.query(SQL('124_file_backfill.sql'));
  assert.equal((await copy(h.db)).copied, 2);
  assert.equal((await verify(h.db)).tally.match, 2);
  const linked = await link(h.db, { apply: true });
  assert.equal(linked.tally.linked, 2, JSON.stringify(linked));   // the document guard (091) allows exactly this move
  assert.deepEqual((await h.call(c.t.hr, 'GET', `/documents/${docId}`)).raw, doc);
  const w = (await h.db.query(`SELECT content, content_file_id FROM wallet_attachments WHERE id = $1`, [att])).rows[0];
  assert.equal(w.content, null);
  assert.deepEqual((await h.call(c.t.e1, 'GET', `/wallet/attachments/${att}`)).raw, pdf, 'served from R2, the same bytes');

  await h.db.tx((q) => q.query(SQL('127_r2_only_lock.sql')));
  await h.db.tx((q) => q.query(SQL('127_r2_only_lock.sql')));   // re-runnable
  const cons = (await h.db.query(`SELECT conname, convalidated FROM pg_constraint WHERE conname LIKE '%\\_r2\\_only' OR conname LIKE '%\\_no\\_embedded'`)).rows;
  assert.equal(cons.length, 17 + 12);
  assert.ok(cons.every((x) => x.convalidated));
  // even with the 126 triggers lifted, the column itself refuses content
  await assert.rejects(legacyRows(h, (q) => q.query(`UPDATE employees SET photo = $2 WHERE id = $1`, [c.ids.e1, png(5)])), /employees_photo_r2_only/);
  await assert.rejects(legacyRows(h, (q) => q.query(`UPDATE project_form_templates SET draft_html = $2 WHERE id = $1`, [tpl, `<img src="${url('image/png', png(6))}">`])),
    /project_form_templates_draft_html_no_embedded/);
  // and the API keeps working on top of it: an upload goes to R2
  const r = await h.call(c.t.e1, 'POST', `/wallet/transactions/${debt.body.transaction.id}/attachments`, { attachment: { data: png(7).toString('base64'), name: 'p.png' } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
});
