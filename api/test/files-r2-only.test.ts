import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { harness, cast, type Harness } from './helpers.ts';
import { setFileStorageForTests } from '../src/lib/files.ts';
import { clean, cleanTemplateHtml } from '../src/lib/project-form-html.ts';
import { INLINE_COLUMNS } from '../src/lib/files-backfill.ts';
import { HTML_TARGETS } from '../src/lib/html-backfill.ts';

/**
 * ACCEPTANCE of the R2-only policy (owner, 2026-12-12): every file, image, attachment and document lives in Cloudflare
 * R2 only; PostgreSQL holds metadata and references; there is no fallback to PostgreSQL — R2 unavailable is a 503.
 *
 * Every test here runs and must pass (no todo). Storage: the in-memory R2 behind the REAL signed client (fake-r2.ts):
 * it proves what the API sends to R2 and what it stores in PostgreSQL, NOT that the real bucket behaves the same — the
 * real bucket is exercised by the smoke workflow only (r2-smoke.yml).
 */

let h: Harness; let c: Awaited<ReturnType<typeof cast>>; let pid = ''; let tpl = '';
before(async () => {
  h = await harness('2026-03-10T08:00:00Z'); c = await cast(h);
  assert.ok(h.r2, 'the in-memory R2 of the harness');
  await h.db.query(`UPDATE employees SET position_key = 'admin_officer' WHERE id = $1`, [c.ids.acc]);   // manages partner sign-ins
  assert.equal((await h.call(c.t.owner, 'POST', '/cash/adjustments', { cashbox: 'office', kind: 'opening', amount: 100_000, reason: 'رصيد افتتاحي' })).status, 201);
  pid = (await h.call(c.t.owner, 'POST', '/exclusive/projects', { name: 'مشروع الملفات', ownerName: 'أ. سامي', ownerPhone: '0100' })).body.project.id;
  tpl = (await h.call(c.t.owner, 'GET', `/project-forms/projects/${pid}/templates`)).body.templates.find((x: any) => x.kind === 'contract').id;
});
after(async () => { await h.close(); });

// ---------------------------------------------------------------- synthetic files (never real data)
const tail = () => Buffer.from(`synthetic-${randomUUID()}`);
const jpg = () => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), tail(), Buffer.alloc(200, 5), Buffer.from([0xff, 0xd9])]);
const png = () => Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), tail(), Buffer.alloc(200, 3)]);
const gif = () => Buffer.concat([Buffer.from('GIF89a', 'latin1'), tail(), Buffer.alloc(200, 2)]);
const pdf = () => Buffer.concat([Buffer.from('%PDF-1.4 '), tail(), Buffer.alloc(300, 7)]);
const heic = () => Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypheic', 'latin1'), tail(), Buffer.alloc(200, 1)]);
const b64 = (b: Buffer) => b.toString('base64');
const sha = (b: Buffer | Uint8Array) => createHash('sha256').update(b).digest('hex');

/** the object R2 holds for a file record (by its key) */
const objectOf = (key: string) => [...h.r2!.objects.entries()].find(([k]) => k.endsWith('/' + key))?.[1];
/** a linked, verified record whose R2 object is exactly these bytes (size + SHA-256 + content) */
async function inR2(fileId: string, bytes: Buffer, category: string, mime?: string) {
  const f = (await h.db.query(`SELECT * FROM file_objects WHERE id = $1`, [fileId])).rows[0];
  assert.ok(f, 'a file record');
  assert.deepEqual([f.category, f.status, f.ref_count, Number(f.size_bytes), f.sha256], [category, 'verified', 1, bytes.length, sha(bytes)]);
  if (mime) assert.equal(f.mime, mime);
  const o = objectOf(f.object_key);
  assert.ok(o, 'the object is in R2');
  assert.deepEqual(Buffer.from(o.data), bytes);
  assert.equal(o.sha, sha(bytes), 'stored with its SHA-256');
  return f;
}
/** every legacy content column is empty, and no HTML embeds an image: nothing of a file in PostgreSQL */
async function noContentInPostgres() {
  for (const x of INLINE_COLUMNS) {
    const n = (await h.db.query(`SELECT count(*)::int AS n FROM "${x.table}" WHERE "${x.bytes}" IS NOT NULL`)).rows[0].n;
    assert.equal(n, 0, `${x.table}.${x.bytes} holds content`);
  }
  for (const t of HTML_TARGETS) for (const col of [...t.html, ...t.json]) {
    const n = (await h.db.query(`SELECT count(*)::int AS n FROM "${t.table}" WHERE "${col}"::text LIKE '%data:image/%'`)).rows[0].n;
    assert.equal(n, 0, `${t.table}.${col} embeds an image`);
  }
  assert.equal(Number((await h.db.query(`SELECT count(*) FROM pg_largeobject_metadata`)).rows[0].count), 0, 'no large objects');
}
const expense = (attachment: Buffer) => h.call(c.t.owner, 'POST', '/cash/expenses', { cashbox: 'office', amount: 50, category: 'ضيافة', reason: 'بوفيه',
  beneficiary: 'محل', clientRef: randomUUID(), attachment: b64(attachment) });

// ================================================================== 1–4: the accepted types, each through R2
for (const [name, make, mime] of [['JPEG', jpg, 'image/jpeg'], ['PNG', png, 'image/png'], ['GIF', gif, 'image/gif']] as const) {
  test(`${name}: a receipt photo goes to R2 (size + SHA-256 verified), nothing in Postgres, the download is the same bytes`, async () => {
    const p = make();
    const r = await expense(p);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const x = (await h.db.query(`SELECT attachment, attachment_file_id FROM cash_expenses WHERE id = $1`, [r.body.expense.id])).rows[0];
    assert.equal(x.attachment, null, 'no bytes in Postgres');
    await inR2(x.attachment_file_id, p, 'expense_attachment', mime);
    assert.deepEqual(Buffer.from((await h.call(c.t.owner, 'GET', `/cash/attachment/expense/${r.body.expense.id}`)).body.attachment, 'base64'), p);
  });
}

test('PDF: an HR document and a wallet receipt go to R2; downloads are the same bytes', async () => {
  const d = pdf();
  const up = await h.call(c.t.hr, 'POST', `/employees/${c.ids.e1}/documents`, { kind: 'other', mime: 'application/pdf', fileName: 'شهادة.pdf', data: b64(d) });
  assert.equal(up.status, 201, JSON.stringify(up.body));
  const row = (await h.db.query(`SELECT content, content_file_id, form_data FROM employee_documents WHERE id = $1`, [up.body.id])).rows[0];
  assert.deepEqual([row.content, row.form_data], [null, null]);
  await inR2(row.content_file_id, d, 'employee_document', 'application/pdf');
  assert.deepEqual((await h.call(c.t.hr, 'GET', `/documents/${up.body.id}`)).raw, d);
});

// ================================================================== 5 / 11: refused types
test('HEIC is refused explicitly (415 heic_not_supported) on every photo route; nothing reaches R2 or Postgres', async () => {
  const objects = h.r2!.objects.size; const files = (await h.db.query(`SELECT count(*)::int AS n FROM file_objects`)).rows[0].n;
  const r1 = await expense(heic());
  assert.equal(r1.status, 415, JSON.stringify(r1.body));
  assert.equal(r1.body.error.details.reason, 'heic_not_supported');
  const r2 = await h.call(c.t.e1, 'POST', '/wallet/transactions', { kind: 'loan_request', counterpartyId: c.ids.e2, amount: 5, description: 'x', attachment: { data: b64(heic()), name: 'IMG.HEIC' } });
  assert.equal(r2.status, 415, JSON.stringify(r2.body));
  assert.equal(r2.body.error.details.reason, 'heic_not_supported');
  const r3 = await h.call(c.t.owner, 'POST', '/project-forms/images', { data: b64(heic()) });
  assert.equal(r3.status, 415, JSON.stringify(r3.body));
  assert.equal(h.r2!.objects.size, objects, 'nothing uploaded');
  assert.equal((await h.db.query(`SELECT count(*)::int AS n FROM file_objects`)).rows[0].n, files, 'no file record');
});

test('a file whose bytes are not an accepted type (or lie about it) is refused before storage', async () => {
  const objects = h.r2!.objects.size;
  const text = Buffer.from('plain text pretending to be a photo');
  assert.equal((await expense(text)).status, 400);
  assert.equal((await h.call(c.t.e1, 'POST', '/wallet/transactions', { kind: 'loan_request', counterpartyId: c.ids.e2, amount: 5, description: 'x', attachment: { data: b64(text) } })).status, 400);
  assert.equal((await h.call(c.t.owner, 'POST', '/project-forms/images', { data: b64(text) })).status, 415);
  assert.equal((await h.call(c.t.owner, 'POST', '/project-forms/images', { data: b64(pdf()) })).status, 415, 'a PDF is not a template image');
  assert.equal((await h.call(c.t.hr, 'POST', `/employees/${c.ids.e1}/documents`, { kind: 'other', mime: 'application/pdf', fileName: 'x.pdf', data: b64(jpg()) })).status, 400, 'declared PDF, really a JPEG');
  assert.equal(h.r2!.objects.size, objects);
});

// ================================================================== 6: the wallet
test('wallet: the receipt goes to R2 (content NULL, content_file_id), both sides download it, nobody else', async () => {
  const p = pdf();
  const r = await h.call(c.t.e1, 'POST', '/wallet/transactions', { kind: 'loan_request', counterpartyId: c.ids.e2, amount: 100, description: 'غدا', attachment: { data: b64(p), name: 'receipt.pdf' } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const att = (await h.db.query(`SELECT * FROM wallet_attachments WHERE transaction_id = $1`, [r.body.transaction.id])).rows[0];
  assert.equal(att.content, null);
  await inR2(att.content_file_id, p, 'wallet_attachment', 'application/pdf');
  for (const t of [c.t.e1, c.t.e2]) assert.deepEqual((await h.call(t, 'GET', `/wallet/attachments/${att.id}`)).raw, p);
  // a receipt added later and a repayment's receipt: the same path
  const later = jpg();
  const a2 = await h.call(c.t.e2, 'POST', `/wallet/transactions/${r.body.transaction.id}/attachments`, { attachment: { data: b64(later), name: 'more.jpg' } });
  assert.equal(a2.status, 201, JSON.stringify(a2.body));
  const row2 = (await h.db.query(`SELECT content, content_file_id FROM wallet_attachments WHERE id = $1`, [a2.body.id])).rows[0];
  assert.equal(row2.content, null);
  await inR2(row2.content_file_id, later, 'wallet_attachment', 'image/jpeg');
});

// ================================================================== 7: employee documents
test('generated forms (custody receipt) are structured data in form_data — no file, no bytea; read back unchanged', async () => {
  const data = { employeeName: 'موظف ١', employeeCode: 'E1', jobTitle: 'مستشار', department: '', directManager: 'مدير', receiptDate: '2026-03-10',
    phoneBrand: 'Samsung', imei: '356789012345678', lineNumber: '01001234567', condition: 'new', conditionOther: '', accessories: ['charger'],
    accessoriesOther: '', signEmployeeName: '', signDate: '2026-03-10', custodianName: 'IT', hrName: 'HR' };
  const files = (await h.db.query(`SELECT count(*)::int AS n FROM file_objects`)).rows[0].n;
  const r = await h.call(c.t.hr, 'POST', '/forms/custody-receipts', { employeeId: c.ids.e1, data });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const row = (await h.db.query(`SELECT content, content_file_id, form_data, mime FROM employee_documents WHERE id = $1`, [r.body.receipt.id])).rows[0];
  assert.deepEqual([row.content, row.content_file_id, row.mime], [null, null, 'application/json']);
  assert.equal(row.form_data.data.imei, '356789012345678');
  assert.equal((await h.db.query(`SELECT count(*)::int AS n FROM file_objects`)).rows[0].n, files, 'structured data is not a file');
  const back = await h.call(c.t.hr, 'GET', `/forms/custody-receipts/${r.body.receipt.id}`);
  assert.equal(back.status, 200);
  assert.equal(back.body.receipt.data.imei, '356789012345678');
});

// ================================================================== 8 / 9: template images
test('template images: uploaded to R2 once per picture, referenced in the HTML, shown and printed as the same picture', async () => {
  const logo = png();
  const up = await h.call(c.t.owner, 'POST', '/project-forms/images', { data: b64(logo) });
  assert.equal(up.status, 201, JSON.stringify(up.body));
  assert.match(up.body.ref, /^va-file:form_image\/[0-9a-f-]{36}$/);
  await inR2(up.body.id, logo, 'form_image', 'image/png');
  const again = await h.call(c.t.owner, 'POST', '/project-forms/images', { data: `data:image/png;base64,${b64(logo)}` });
  assert.equal(again.status, 200, 'the same picture again: the same reference, nothing uploaded');
  assert.equal(again.body.id, up.body.id);
  assert.deepEqual((await h.call(c.t.owner, 'GET', `/project-forms/images/${up.body.id}`)).raw, logo);

  const t0 = (await h.call(c.t.owner, 'GET', `/project-forms/templates/${tpl}`)).body.template;
  const html = `<p>عقد</p><img src="${up.body.ref}" alt="logo">`;
  const put = await h.call(c.t.owner, 'PUT', `/project-forms/templates/${tpl}/draft`, { html, page: { ...t0.draftPage, header: `<img src="${up.body.ref}">` }, rev: t0.draftRev });
  assert.equal(put.status, 200, JSON.stringify(put.body));
  const stored = (await h.db.query(`SELECT draft_html, draft_page FROM project_form_templates WHERE id = $1`, [tpl])).rows[0];
  assert.ok(stored.draft_html.includes(up.body.ref), 'the reference is stored, not the picture');
  const printed = await h.call(c.t.owner, 'POST', '/project-forms/render', { engine: 'paged', html, page: t0.draftPage, title: 'عقد' });
  assert.equal(printed.status, 200, JSON.stringify(printed.body));
  assert.ok(printed.body.html.includes(`data:image/png;base64,${b64(logo)}`), 'the print carries the picture itself (never stored)');
  // the app-document templates: their own table and kind
  const docImg = await h.call(c.t.owner, 'POST', '/doc-templates/images', { data: b64(gif()) });
  assert.equal(docImg.status, 201, JSON.stringify(docImg.body));
  assert.match(docImg.body.ref, /^va-file:doc_image\//);
});

test('the sanitizer refuses an embedded image (data: URL); a reference of another kind or an unknown one is refused', async () => {
  const embedded = `<p><img src="data:image/png;base64,${b64(png())}"></p>`;
  assert.throws(() => cleanTemplateHtml(embedded), /الصور بتترفع الأول/);
  assert.doesNotMatch(clean(embedded), /data:/, 'clean() alone never keeps one either');
  const t0 = (await h.call(c.t.owner, 'GET', `/project-forms/templates/${tpl}`)).body.template;
  const r = await h.call(c.t.owner, 'PUT', `/project-forms/templates/${tpl}/draft`, { html: embedded, page: t0.draftPage, rev: t0.draftRev });
  assert.equal(r.status, 400);
  assert.equal(r.body.error.details.reason, 'embedded_file');
  const docImg = (await h.call(c.t.owner, 'POST', '/doc-templates/images', { data: b64(jpg()) })).body;
  const foreign = await h.call(c.t.owner, 'PUT', `/project-forms/templates/${tpl}/draft`, { html: `<img src="${docImg.ref}">`, page: t0.draftPage, rev: t0.draftRev });
  assert.equal(foreign.body.error?.details?.reason, 'foreign_image');
  const unknown = await h.call(c.t.owner, 'PUT', `/project-forms/templates/${tpl}/draft`, { html: `<img src="va-file:form_image/${randomUUID()}">`, page: t0.draftPage, rev: t0.draftRev });
  assert.equal(unknown.body.error?.details?.reason, 'unknown_image');
  // the old editor's 1×1 placeholder on a field image is accepted and stored as va-field:image
  const ph = 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==';
  assert.match(cleanTemplateHtml(`<img class="va-field" data-field="developer_logo" src="${ph}">`), /src="va-field:image"/);
});

// ================================================================== 10 / 17: R2 unavailable — no fallback anywhere
test('R2 not configured: every upload route that used to fall back to Postgres answers 503 and writes nothing', async () => {
  const snap = async () => (await h.db.query(`SELECT
    (SELECT count(*) FROM file_objects)::int AS files, (SELECT count(*) FROM cash_expenses)::int AS expenses,
    (SELECT count(*) FROM wallet_attachments)::int AS wallet, (SELECT count(*) FROM employee_documents)::int AS docs,
    (SELECT count(*) FROM project_form_images)::int AS images,
    (SELECT row(data_file_id)::text FROM company_assets WHERE key = 'logo') AS logo,
    (SELECT row(photo_file_id)::text FROM employees WHERE id = $1) AS photo`, [c.ids.e2])).rows[0];
  const before = await snap();
  setFileStorageForTests(null);
  try {
    const calls: [string, Promise<{ status: number; body: any }>][] = [
      ['cash expense', expense(jpg())],
      ['company logo', h.call(c.t.owner, 'PUT', '/company/logo', { mime: 'image/png', image: b64(png()) })],
      ['project image', h.call(c.t.owner, 'PUT', `/exclusive/projects/${pid}/image`, { mime: 'image/png', image: b64(png()) })],
      ['employee photo', h.call(c.t.e2, 'PUT', `/employees/${c.ids.e2}/photo`, { mime: 'image/jpeg', data: b64(jpg()) })],
      ['HR document', h.call(c.t.hr, 'POST', `/employees/${c.ids.e1}/documents`, { kind: 'other', mime: 'application/pdf', fileName: 'x.pdf', data: b64(pdf()) })],
      ['wallet receipt', h.call(c.t.e1, 'POST', '/wallet/transactions', { kind: 'loan_request', counterpartyId: c.ids.e2, amount: 5, description: 'x', attachment: { data: b64(jpg()) } })],
      ['template image', h.call(c.t.owner, 'POST', '/project-forms/images', { data: b64(png()) })],
      ['document image', h.call(c.t.owner, 'POST', '/doc-templates/images', { data: b64(png()) })],
    ];
    for (const [name, p] of calls) {
      const r = await p;
      assert.equal(r.status, 503, `${name}: ${JSON.stringify(r.body)}`);
      assert.equal(r.body.error.details.reason, 'storage_not_configured', name);
    }
  } finally { setFileStorageForTests(h.r2!.client); }
  assert.deepEqual(await snap(), before, 'nothing written, nothing cleared');
  await noContentInPostgres();
});

test('R2 failing (down): 503, the business row is not written, the record left is an orphan (never linkable); a file in R2 answers 503, not lost', async () => {
  const ok = jpg();
  const saved = await expense(ok);
  assert.equal(saved.status, 201);
  const expenses = (await h.db.query(`SELECT count(*)::int AS n FROM cash_expenses`)).rows[0].n;
  h.r2!.down(true);
  try {
    const r = await expense(jpg());
    assert.equal(r.status, 503, JSON.stringify(r.body));
    assert.equal((await h.db.query(`SELECT count(*)::int AS n FROM cash_expenses`)).rows[0].n, expenses, 'no expense without its photo');
    assert.ok((await h.db.query(`SELECT count(*)::int AS n FROM file_objects WHERE status = 'orphan'`)).rows[0].n >= 1);
    const dl = await h.call(c.t.owner, 'GET', `/cash/attachment/expense/${saved.body.expense.id}`);
    assert.equal(dl.status, 503);
  } finally { h.r2!.down(false); }
  assert.deepEqual(Buffer.from((await h.call(c.t.owner, 'GET', `/cash/attachment/expense/${saved.body.expense.id}`)).body.attachment, 'base64'), ok, 'back once R2 is');
});

// ================================================================== 12 / 13: authorization and isolation
test('unauthorized access is refused; holding a file id / object key grants nothing', async () => {
  const img = (await h.call(c.t.owner, 'POST', '/project-forms/images', { data: b64(png()) })).body;
  assert.equal((await h.call(null, 'GET', `/project-forms/images/${img.id}`)).status, 401);
  assert.equal((await h.call(c.t.hr, 'GET', `/project-forms/images/${img.id}`)).status, 403, 'HR does not work with the project forms');
  const docImg = (await h.call(c.t.owner, 'POST', '/doc-templates/images', { data: b64(png()) })).body;
  assert.equal((await h.call(c.t.owner, 'GET', `/project-forms/images/${docImg.id}`)).status, 404, 'another kind is not reachable through this route');
  // a cash expense's file id is not a template image
  const ex = await expense(jpg());
  const fid = (await h.db.query(`SELECT attachment_file_id FROM cash_expenses WHERE id = $1`, [ex.body.expense.id])).rows[0].attachment_file_id;
  assert.equal((await h.call(c.t.owner, 'GET', `/project-forms/images/${fid}`)).status, 404);
  assert.equal((await h.call(c.t.e1, 'GET', `/cash/attachment/expense/${ex.body.expense.id}`)).status, 403);
});

test('isolation: another employee never reads a wallet receipt; one marketing company never reads another\'s files', async () => {
  const r = await h.call(c.t.e1, 'POST', '/wallet/transactions', { kind: 'loan_request', counterpartyId: c.ids.e2, amount: 7, description: 'x', attachment: { data: b64(jpg()), name: 'r.jpg' } });
  const att = (await h.db.query(`SELECT id FROM wallet_attachments WHERE transaction_id = $1`, [r.body.transaction.id])).rows[0].id;
  for (const t of [c.t.e3, c.t.sm1, c.t.owner, c.t.hr]) assert.equal((await h.call(t, 'GET', `/wallet/attachments/${att}`)).status, 404);

  const companies: { id: string; token: string; contract: Buffer }[] = [];
  for (const [i, email] of ['a@co.test', 'b@co.test'].entries()) {
    const mk = await h.call(c.t.owner, 'POST', '/marketing-companies', { name: `شركة ${i}`, kind: 'fixed', monthlyFee: 5000 });
    assert.equal(mk.status, 201, JSON.stringify(mk.body));
    const contract = pdf();
    assert.equal((await h.call(c.t.owner, 'PUT', `/marketing-companies/${mk.body.company.id}/files/contract`, { fileName: 'c.pdf', mime: 'application/pdf', data: b64(contract) })).status, 200);
    assert.equal((await h.call(c.t.acc, 'PATCH', `/leads/partners/${mk.body.company.id}/login`, { email, phone: `0123450009${i}`, password: 'Start#2026x' })).status, 200);
    let tok = (await h.call(null, 'POST', '/auth/login', { identifier: email, password: 'Start#2026x', deviceId: `device-co-${i}-000000000000000` })).body.token;
    assert.equal((await h.call(tok, 'POST', '/auth/change-password', { currentPassword: 'Start#2026x', newPassword: 'Mine#2026yy' })).status, 200);
    tok = (await h.call(null, 'POST', '/auth/login', { identifier: email, password: 'Mine#2026yy', deviceId: `device-co-${i}-000000000000000` })).body.token;
    companies.push({ id: mk.body.company.id, token: tok, contract });
  }
  const [a, b] = companies;
  assert.deepEqual(Buffer.from((await h.call(a.token, 'GET', '/partner/files/contract')).body.data, 'base64'), a.contract, 'its own');
  assert.deepEqual(Buffer.from((await h.call(b.token, 'GET', '/partner/files/contract')).body.data, 'base64'), b.contract);
  const cross = await h.call(a.token, 'GET', `/marketing-companies/${b.id}/files/contract`);
  assert.ok([401, 403, 404].includes(cross.status), `company A reading B: ${cross.status}`);
});

// ================================================================== 14: replacement and deletion
test('replacement keeps the old file record (released, protected) and its object; deletion releases, never purges', async () => {
  const l1 = png(), l2 = png();
  assert.equal((await h.call(c.t.owner, 'PUT', '/company/logo', { mime: 'image/png', image: b64(l1) })).status, 200);
  const f1 = (await h.db.query(`SELECT data, data_file_id FROM company_assets WHERE key = 'logo'`)).rows[0];
  assert.equal(f1.data, null);
  await inR2(f1.data_file_id, l1, 'company_logo');
  assert.equal((await h.call(c.t.owner, 'PUT', '/company/logo', { mime: 'image/png', image: b64(l2) })).status, 200);
  const f2 = (await h.db.query(`SELECT data, data_file_id FROM company_assets WHERE key = 'logo'`)).rows[0];
  await inR2(f2.data_file_id, l2, 'company_logo');
  const old = (await h.db.query(`SELECT ref_count, object_key FROM file_objects WHERE id = $1`, [f1.data_file_id])).rows[0];
  assert.equal(old.ref_count, 0, 'released');
  assert.ok(objectOf(old.object_key), 'its object is kept');
  // a marketing company's document removed: the row goes, the file record and object stay (protected)
  const mk = (await h.call(c.t.owner, 'POST', '/marketing-companies', { name: 'شركة حذف', kind: 'fixed', monthlyFee: 1000 })).body.company.id;
  assert.equal((await h.call(c.t.owner, 'PUT', `/marketing-companies/${mk}/files/contract`, { fileName: 'c.pdf', mime: 'application/pdf', data: b64(pdf()) })).status, 200);
  const fid = (await h.db.query(`SELECT data_file_id FROM marketing_company_files WHERE company_id = $1`, [mk])).rows[0].data_file_id;
  assert.equal((await h.call(c.t.owner, 'DELETE', `/marketing-companies/${mk}/files/contract`)).status, 200);
  const gone = (await h.db.query(`SELECT ref_count, retention_class, object_key FROM file_objects WHERE id = $1`, [fid])).rows[0];
  assert.deepEqual([gone.ref_count, gone.retention_class], [0, 'protected']);
  assert.ok(objectOf(gone.object_key));
});

// ================================================================== 15 / 16: integrity, duplicates, retries
test('integrity: an object changed in R2 is never served (503), the record keeps the original SHA-256 and size', async () => {
  const p = jpg();
  const r = await expense(p);
  const fid = (await h.db.query(`SELECT attachment_file_id FROM cash_expenses WHERE id = $1`, [r.body.expense.id])).rows[0].attachment_file_id;
  const f = await inR2(fid, p, 'expense_attachment');
  const o = objectOf(f.object_key)!;
  const original = o.data;
  o.data = new Uint8Array(Buffer.concat([Buffer.from(original), Buffer.from('tampered')]));
  try {
    const dl = await h.call(c.t.owner, 'GET', `/cash/attachment/expense/${r.body.expense.id}`);
    assert.equal(dl.status, 503, 'a changed object is an error, never other bytes');
  } finally { o.data = original; }
  assert.deepEqual(Buffer.from((await h.call(c.t.owner, 'GET', `/cash/attachment/expense/${r.body.expense.id}`)).body.attachment, 'base64'), p);
});

test('duplicates and retries: a retried expense stores nothing new; the same template picture is stored once; an object is never overwritten', async () => {
  const p = jpg(); const ref = randomUUID();
  const body = { cashbox: 'office', amount: 51, category: 'ضيافة', reason: 'بوفيه', beneficiary: 'محل', clientRef: ref, attachment: b64(p) };
  assert.equal((await h.call(c.t.owner, 'POST', '/cash/expenses', body)).status, 201);
  const objects = h.r2!.objects.size;
  const retry = await h.call(c.t.owner, 'POST', '/cash/expenses', body);
  assert.ok([200, 201].includes(retry.status), JSON.stringify(retry.body));
  assert.equal(h.r2!.objects.size, objects, 'the retry uploaded nothing');
  assert.equal((await h.db.query(`SELECT count(*)::int AS n FROM cash_expenses WHERE client_ref = $1`, [ref])).rows[0].n, 1);
  const pic = png();
  const [x, y] = await Promise.all([h.call(c.t.owner, 'POST', '/project-forms/images', { data: b64(pic) }), h.call(c.t.owner, 'POST', '/project-forms/images', { data: b64(pic) })]);
  assert.ok([200, 201].includes(x.status) && [200, 201].includes(y.status), JSON.stringify([x.body, y.body]));
  assert.equal(x.body.id, y.body.id, 'two editors uploading the same picture at once: one image');
  assert.equal((await h.db.query(`SELECT count(*)::int AS n FROM project_form_images WHERE sha256 = $1`, [sha(pic)])).rows[0].n, 1);
  // every PUT asked R2 not to overwrite (If-None-Match: *): an existing key is never replaced
  const puts = h.r2!.log.filter((l) => l.method === 'PUT');
  assert.ok(puts.length > 0);
  assert.equal(new Set(puts.map((l) => l.key)).size, puts.length, 'no key was written twice');
});

// ================================================================== the database itself (126)
test('POLICY: every column that could hold file content refuses it (126), and none holds any', async () => {
  const guarded = new Set((await h.db.query(`SELECT c.relname AS t, g.tgname FROM pg_trigger g JOIN pg_class c ON c.oid = g.tgrelid
    WHERE NOT g.tgisinternal AND g.tgfoid = 'r2_only_refuse'::regproc`)).rows.map((r) => r.tgname));
  for (const x of INLINE_COLUMNS) {
    assert.ok(guarded.has(`${x.table}_r2_only_ins`) && guarded.has(`${x.table}_r2_only_upd`), `${x.table}.${x.bytes} is guarded`);
  }
  // every bytea column of the schema is one of them (sessions' token hashes are not file content)
  const bytea = (await h.db.query(`SELECT c.relname || '.' || a.attname AS c FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
     WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped
       AND a.atttypid IN ('bytea'::regtype, 'oid'::regtype) ORDER BY 1`)).rows.map((r) => r.c);
  const known = new Set([...INLINE_COLUMNS.map((x) => `${x.table}.${x.bytes}`), 'partner_sessions.token_hash', 'sessions.token_hash']);
  assert.deepEqual(bytea.filter((x) => !known.has(x)), [], 'a new bytea column must be classified here');
  for (const t of HTML_TARGETS) for (const col of [...t.html, ...t.json]) assert.ok(guarded.has(`${t.table}_${col}_r2_only`), `${t.table}.${col} is guarded`);
  await noContentInPostgres();
});
