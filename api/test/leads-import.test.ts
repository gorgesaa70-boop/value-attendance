import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { harness, cast, type Harness } from './helpers.ts';
import { nameKey } from '../src/modules/leads-import.ts';

/**
 * استيراد الليدز (108 + leads-import.ts): the preview writes nothing; every row gets an outcome and a reason; a project
 * column with names (any spelling of the letters), «هيتحدد بعد المكالمة», or values the user maps; the default project
 * or «later»; duplicates in the file and in the system; a retry never imports twice; big files; and the existing leads
 * are never changed. Also «هيتحدد بعد المكالمة» from the add / edit forms, stored apart from «no project».
 */
let h: Harness; let c: Awaited<ReturnType<typeof cast>>; let pid = ''; let pid2 = ''; let channel = '';
before(async () => {
  h = await harness('2026-12-06T08:00:00Z'); c = await cast(h);
  // the leads distributor is «مسؤول إداري» (as in leads.test.ts)
  await h.db.query(`UPDATE employees SET position_key = 'admin_officer' WHERE id = $1`, [c.ids.acc]);
  const p1 = await h.call(c.t.owner, 'POST', '/exclusive/projects', { name: 'برج الأمل', ownerName: 'أ. سامي' });
  const p2 = await h.call(c.t.owner, 'POST', '/exclusive/projects', { name: 'Palm Hills', ownerName: 'أ. سامي' });
  assert.equal(p1.status, 201, JSON.stringify(p1.body));
  pid = p1.body.project.id; pid2 = p2.body.project.id;
  channel = (await h.call(c.t.acc, 'GET', '/leads/meta')).body.channels[0].id;
});
after(async () => { await h.close(); });

const leadCount = async () => (await h.db.query(`SELECT count(*)::int AS n FROM leads`)).rows[0].n as number;
const seq = async () => (await h.db.query(`SELECT max(ref_no)::int AS n FROM leads`)).rows[0].n as number | null;
const imp = (body: Record<string, unknown>, who = c.t.acc) => h.call(who, 'POST', '/leads/import', body);

test('the root cause, reproduced: a file without a project column and no project picked — every row rejected, with the reason', async () => {
  const rows = [{ fullName: 'عميل أ', phone: '01030000001' }, { fullName: 'عميل ب', phone: '01030000002' }];
  const r = await imp({ rows, importKey: randomUUID() });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.created, 0);
  assert.deepEqual(r.body.rows.map((x: any) => [x.status, x.reason]), [
    ['rejected', 'من غير مشروع — اختار مشروع للملف أو «هيتحدد بعد المكالمة»'],
    ['rejected', 'من غير مشروع — اختار مشروع للملف أو «هيتحدد بعد المكالمة»']]);
  // the fix: «هيتحدد بعد المكالمة» for the file
  const ok = await imp({ rows, projectLater: true, importKey: randomUUID() });
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  assert.equal(ok.body.created, 2);
  const stored = (await h.db.query(`SELECT project_id, project_pending FROM leads WHERE phone_norm IN ('01030000001','01030000002')`)).rows;
  assert.deepEqual(stored.map((x) => [x.project_id, x.project_pending]), [[null, true], [null, true]], 'no fake project, no invalid reference');
});

test('the preview: outcomes and reasons for every row, unknown projects listed — and nothing written', async () => {
  const before = { n: await leadCount(), seq: await seq() };
  await h.db.query(`INSERT INTO leads (full_name, phone, phone_norm, created_by) VALUES ('قديم', '01099990000', '01099990000', $1)`, [c.ids.acc]);
  const rows = [
    { rowNo: 2, fullName: 'سليم', phone: '1012345678', project: 'برج الامل' },                 // Excel dropped the 0; أ / ا
    { rowNo: 3, fullName: 'Sara', phone: '+20 101 234 5679', project: 'palm  hills', email: 'sara@x.test' },
    { rowNo: 4, fullName: 'مكرر في الملف', phone: '01012345678' },
    { rowNo: 5, fullName: '', phone: '01012345670' },
    { rowNo: 6, fullName: 'رقم ناقص', phone: '123' },
    { rowNo: 7, fullName: 'رقمين', phone: '01012345671 / 01112345672' },
    { rowNo: 8, fullName: 'ميزانية', phone: '01012345673', budget: 'مليون' },
    { rowNo: 9, fullName: 'مشروع غريب', phone: '01012345674', project: 'كمبوند مش عندنا' },
    { rowNo: 10, fullName: 'بعدين', phone: '01012345675', project: 'يتحدد بعد المكالمة' },
    { rowNo: 11, fullName: 'Later EN', phone: '01012345676', project: 'TBD' },
    { rowNo: 12, fullName: 'موجود', phone: '01099990000' },
    { rowNo: 13, fullName: 'من غير مشروع', phone: '01012345677' },
  ];
  const r = await imp({ rows, projectId: pid, dryRun: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.dryRun, true);
  assert.deepEqual(r.body.rows.map((x: any) => [x.row, x.status]), [[2, 'new'], [3, 'new'], [4, 'skipped'], [5, 'rejected'], [6, 'rejected'],
    [7, 'rejected'], [8, 'rejected'], [9, 'rejected'], [10, 'new'], [11, 'new'], [12, 'duplicate'], [13, 'new']]);
  assert.match(r.body.rows[2].reason, /زي صف 2/);
  assert.equal(r.body.rows[3].reason, 'الاسم فاضي');
  assert.match(r.body.rows[4].reason, /ناقص/);
  assert.match(r.body.rows[5].reason, /أطول من رقم واحد/);
  assert.match(r.body.rows[6].reason, /مش رقم/);
  assert.match(r.body.rows[7].reason, /كمبوند مش عندنا/);
  assert.deepEqual(r.body.rows.map((x: any) => x.project ?? null), ['برج الأمل', 'Palm Hills', null, null, null, null, null, null, 'later', 'later', 'برج الأمل', 'برج الأمل']);
  assert.deepEqual(r.body.unknownProjects, [{ value: 'كمبوند مش عندنا', rows: 1 }]);
  assert.deepEqual([r.body.newLeads, r.body.duplicates, r.body.skipped, r.body.rejected], [5, 1, 1, 5]);
  assert.equal(await leadCount(), before.n + 1, 'the preview wrote nothing (only the lead this test added)');
  assert.equal(await seq(), (before.seq ?? 0) + 1, 'no lead number used up by the preview');

  // the user maps the unknown project, then imports; the results match the preview
  const real = await imp({ rows, projectId: pid, importKey: randomUUID(), projectMap: { 'كمبوند مش عندنا': pid2 }, fileName: 'leads.xlsx' });
  assert.equal(real.status, 201, JSON.stringify(real.body));
  assert.deepEqual(real.body.rows.map((x: any) => [x.row, x.status]), [[2, 'new'], [3, 'new'], [4, 'skipped'], [5, 'rejected'], [6, 'rejected'],
    [7, 'rejected'], [8, 'rejected'], [9, 'new'], [10, 'new'], [11, 'new'], [12, 'duplicate'], [13, 'new']]);
  assert.deepEqual([real.body.created, real.body.newLeads, real.body.duplicates, real.body.skipped, real.body.rejected], [7, 6, 1, 1, 4]);
  const got = (await h.db.query(`SELECT full_name, phone_norm, project_id, project_pending, email, duplicate_of IS NOT NULL AS dup FROM leads
    WHERE created_at = $1 ORDER BY ref_no`, [new Date('2026-12-06T08:00:00Z')])).rows.filter((x) => x.full_name !== 'قديم');
  const by = Object.fromEntries(got.map((x) => [x.full_name, x]));
  assert.equal(by['سليم'].phone_norm, '01012345678', 'the leading 0 Excel dropped is back');
  assert.equal(by['سليم'].project_id, pid);
  assert.equal(by['Sara'].project_id, pid2);
  assert.equal(by['Sara'].phone_norm, '01012345679');
  assert.equal(by['Sara'].email, 'sara@x.test');
  assert.equal(by['مشروع غريب'].project_id, pid2, 'the mapped project');
  assert.deepEqual([by['بعدين'].project_id, by['بعدين'].project_pending], [null, true]);
  assert.deepEqual([by['Later EN'].project_id, by['Later EN'].project_pending], [null, true]);
  assert.equal(by['موجود'].dup, true, 'an existing number goes in as «مكرر» (the existing rule)');
  const audit = (await h.db.query(`SELECT after FROM audit_log WHERE action = 'lead.import' ORDER BY at DESC, id DESC LIMIT 1`)).rows[0].after;
  assert.deepEqual([audit.fileName, audit.created, audit.rejected, audit.skipped], ['leads.xlsx', 7, 4, 1]);
});

test('a retry with the same key imports nothing again; another person cannot use the key', async () => {
  const key = randomUUID();
  const rows = [{ fullName: 'مرة واحدة', phone: '01040000001' }, { fullName: 'غلط', phone: '12' }];
  const first = await imp({ rows, projectId: pid, importKey: key });
  assert.equal(first.status, 201);
  const n = await leadCount();
  const again = await imp({ rows, projectId: pid, importKey: key });
  assert.equal(again.status, 200);
  assert.equal(again.body.replayed, true);
  assert.equal(again.body.created, 1);
  assert.equal(await leadCount(), n, 'no second copy');
  assert.equal(again.body.rows[1].reason, 'رقم الموبايل «…» ناقص أو مش رقم', 'the stored copy keeps no cell values');
  assert.equal(JSON.stringify((await h.db.query(`SELECT result FROM lead_imports WHERE import_key = $1`, [key])).rows[0].result).includes('0104000'), false);
  assert.equal((await imp({ rows, projectId: pid, importKey: key }, c.t.owner)).status, 409);
  // two requests at once with one key (a double tap): one import
  const key2 = randomUUID();
  const both = await Promise.all([1, 2].map(() => imp({ rows: [{ fullName: 'ضغطتين', phone: '01040000002' }], projectId: pid, importKey: key2 })));
  assert.deepEqual(both.map((x) => x.status).sort(), [200, 201]);
  assert.equal((await h.db.query(`SELECT count(*)::int AS n FROM leads WHERE phone_norm = '01040000002'`)).rows[0].n, 1);
  // a failed request (a bad default project) leaves no key behind: the retry runs
  const key3 = randomUUID();
  assert.equal((await imp({ rows: [{ fullName: 'بعد الخطأ', phone: '01040000003' }], projectId: randomUUID(), importKey: key3 })).status, 400);
  assert.equal((await imp({ rows: [{ fullName: 'بعد الخطأ', phone: '01040000003' }], projectId: pid, importKey: key3 })).status, 201);
});

test('existing leads are never changed by an import', async () => {
  const snap = async () => (await h.db.query(`SELECT * FROM leads ORDER BY id`)).rows;
  const before = await snap();
  const r = await imp({ rows: [{ fullName: 'جديد', phone: '01050000001' }, ...before.slice(0, 3).map((l) => ({ fullName: 'تكرار', phone: l.phone }))],
    projectId: pid, importKey: randomUUID() });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const after = await snap();
  for (const l of before) assert.deepEqual(after.find((x) => x.id === l.id), l, `lead ${l.ref_no} unchanged`);
});

test('a person who may import but not distribute cannot import an existing number (as when adding by hand)', async () => {
  await h.db.query(`INSERT INTO employee_permissions (employee_id, perm_key, allow) VALUES ($1, 'leads.import', true)`, [c.ids.e1]);
  const { forgetPermissionKeys } = await import('../src/auth/context.ts'); forgetPermissionKeys();
  const r = await imp({ rows: [{ fullName: 'عنده', phone: '01050000001' }, { fullName: 'جديد له', phone: '01050000002' }], projectId: pid, importKey: randomUUID() }, c.t.e1);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.deepEqual(r.body.rows.map((x: any) => x.status), ['rejected', 'new']);
  assert.equal(r.body.rows[0].reason, 'الرقم ده موجود قبل كده كليد — الإضافة للي بيوزّع الليدز', 'who has it is not told');
});

test('a large file: 1000 rows in one request (the app sends bigger files in chunks); 1001 refused', async () => {
  const rows = Array.from({ length: 1000 }, (_, i) => ({ fullName: `عميل ${i}`, phone: `0115${String(i).padStart(7, '0')}` }));
  const t0 = Date.now();
  const r = await imp({ rows, projectId: pid, channelId: channel, importKey: randomUUID() });
  const ms = Date.now() - t0;
  assert.equal(r.status, 201, JSON.stringify(r.body).slice(0, 300));
  assert.equal(r.body.created, 1000);
  assert.ok(ms < 60_000, `took ${ms} ms`);
  console.log(`# 1000-row import: ${ms} ms`);
  assert.equal((await imp({ rows: [...rows, rows[0]], projectId: pid, importKey: randomUUID() })).status, 400);
});

test('an app version from before (no key, no preview) imports as it did', async () => {
  const r = await imp({ rows: [{ fullName: 'قديم ١', phone: '01060000001', project: 'مشروع مش موجود' }], projectId: pid });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.created, 1);
  assert.equal((await h.db.query(`SELECT project_id FROM leads WHERE phone_norm = '01060000001'`)).rows[0].project_id, pid);
});

test('«هيتحدد بعد المكالمة» from the add and edit forms: stored apart from «no project», cleared by any real project', async () => {
  const add = await h.call(c.t.acc, 'POST', '/leads', { fullName: 'بعد المكالمة', phone: '01070000001', projectLater: true });
  assert.equal(add.status, 201, JSON.stringify(add.body));
  assert.equal(add.body.lead.project, null);
  assert.equal(add.body.lead.projectPending, true);
  // a lead with no project for another reason (here: an older row) is not «pending»
  const plain = (await h.db.query(`INSERT INTO leads (full_name, phone, phone_norm, created_by) VALUES ('من فورم', '01070000002', '01070000002', $1) RETURNING id`, [c.ids.acc])).rows[0].id;
  const pl = await h.call(c.t.acc, 'GET', `/leads/${plain}`);
  assert.equal(pl.status, 200, JSON.stringify(pl.body));
  assert.equal(pl.body.lead.projectPending, false);
  // the edit sets the project → pending gone; set «later» again → pending, no project
  const id = add.body.lead.id;
  const e1 = await h.call(c.t.acc, 'PATCH', `/leads/${id}`, { projectId: pid });
  assert.equal(e1.status, 200, JSON.stringify(e1.body));
  assert.deepEqual([e1.body.lead.project.id, e1.body.lead.projectPending], [pid, false]);
  const e2 = await h.call(c.t.acc, 'PATCH', `/leads/${id}`, { projectLater: true });
  assert.deepEqual([e2.body.lead.project, e2.body.lead.projectPending], [null, true]);
  // «تعديل جماعي» (another screen) sets a project: the database clears the mark
  assert.equal((await h.call(c.t.acc, 'POST', '/leads/bulk', { ids: [id], projectId: pid2 })).status, 200);
  assert.deepEqual((await h.db.query(`SELECT project_id, project_pending FROM leads WHERE id = $1`, [id])).rows[0], { project_id: pid2, project_pending: false });
  // a project and «pending» together are refused by the database
  await assert.rejects(h.db.query(`UPDATE leads SET project_pending = true, project_id = $2 WHERE id = $1 AND false`, [id, pid]).then(async () => {
    await h.db.query(`ALTER TABLE leads DISABLE TRIGGER leads_project_pending_clear`);
    try { await h.db.query(`UPDATE leads SET project_pending = true WHERE id = $1`, [id]); } finally { await h.db.query(`ALTER TABLE leads ENABLE TRIGGER leads_project_pending_clear`); }
  }), /leads_project_pending_no_project/);
  // the list filter by project keeps working; the report counts are unchanged in shape
  assert.equal((await h.call(c.t.acc, 'GET', `/leads?projectId=${pid2}`)).status, 200);
});

test('project names match whatever the letters or spaces', () => {
  assert.equal(nameKey('  برج  الأمل '), nameKey('برج الامل'));
  assert.equal(nameKey('مدينة نصر'), nameKey('مدينه نصر'));
  assert.equal(nameKey('Palm Hills'), nameKey('palm  hills'));
  assert.equal(nameKey('مستشفى'), nameKey('مستشفي'));
});
