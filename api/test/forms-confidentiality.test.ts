import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { harness, cast, type Harness } from './helpers.ts';
import { APP_DOC_BY_KEY } from '../src/lib/app-doc-types.ts';

/**
 * استمارات ← سرية المعلومات (إقرار وتعهد بالمحافظة على سرية المعلومات): the employee's data is filled from the employee
 * record; every save is a new numbered record; it is in قوالب مستندات التطبيق with the original's wording.
 */
let h: Harness; let c: Awaited<ReturnType<typeof cast>>;
before(async () => { h = await harness('2026-03-10T08:00:00Z'); c = await cast(h); });
after(async () => { await h.close(); });

const data = (x: Record<string, unknown> = {}) => ({
  employeeName: 'موظف ١', nationalId: '', jobTitle: 'مستشار عقاري', department: '', startDate: '2026-03-10', employeeCode: 'E1',
  signEmployeeName: '', signDate: '2026-03-10', officialName: 'مديرة الموارد البشرية', officialTitle: 'HR', ...x,
});

test('prefill comes from the employee record (with the joining date); only HR / documents managers use the form', async () => {
  const p = await h.call(c.t.hr, 'GET', `/forms/confidentiality/prefill/${c.ids.e1}`);
  assert.equal(p.status, 200, JSON.stringify(p.body));
  assert.equal(p.body.prefill.employeeName, 'موظف ١');
  assert.equal(p.body.prefill.employeeCode, 'E1');
  assert.equal(p.body.prefill.jobTitle, 'مستشار عقاري');
  assert.match(p.body.prefill.startDate, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(p.body.template, 'confidentiality');
  assert.equal((await h.call(c.t.e1, 'GET', `/forms/confidentiality/prefill/${c.ids.e1}`)).status, 403);
  assert.equal((await h.call(c.t.e1, 'POST', '/forms/confidentiality', { employeeId: c.ids.e1, data: data() })).status, 403);
});

test('validation: the name and a valid date are required; a national ID is 14 digits (Arabic digits accepted)', async () => {
  assert.equal((await h.call(c.t.hr, 'POST', '/forms/confidentiality', { employeeId: c.ids.e1, data: data({ employeeName: '' }) })).status, 400);
  assert.equal((await h.call(c.t.hr, 'POST', '/forms/confidentiality', { employeeId: c.ids.e1, data: data({ signDate: '10/3/2026' }) })).status, 400);
  assert.equal((await h.call(c.t.hr, 'POST', '/forms/confidentiality', { employeeId: c.ids.e1, data: data({ nationalId: '123' }) })).status, 400);
  const r = await h.call(c.t.hr, 'POST', '/forms/confidentiality', { employeeId: c.ids.e1, data: data({ nationalId: '٢٩٠٠١٠١١٢٣٤٥٦٧' }) });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.form.data.nationalId, '29001011234567');
});

test('each save is a new numbered record; the list shows it; the employee sees only his own; HR can delete it', async () => {
  const r = await h.call(c.t.hr, 'POST', '/forms/confidentiality', { employeeId: c.ids.e2, data: data({ employeeName: 'موظف ٢', startDate: '' }) });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.form.template, 'confidentiality');
  assert.equal(r.body.form.templateVersion, 1);
  assert.equal(r.body.form.data.signEmployeeName, 'موظف ٢', 'the signature name defaults to the employee');
  assert.equal(r.body.form.data.startDate, '');
  const n = r.body.form.number;
  assert.ok(n >= 1);
  const all = await h.call(c.t.hr, 'GET', '/forms/confidentiality');
  assert.ok(all.body.forms.some((x: any) => x.id === r.body.form.id && x.employeeName === 'موظف ٢'));
  const mine = await h.call(c.t.e1, 'GET', '/forms/confidentiality');
  assert.equal(mine.status, 200);
  assert.ok(mine.body.forms.every((x: any) => x.employeeId === c.ids.e1));
  // not mixed with the custody receipts
  assert.ok(!(await h.call(c.t.hr, 'GET', '/forms/custody-receipts')).body.receipts.some((x: any) => x.id === r.body.form.id));
  assert.equal((await h.call(c.t.owner, 'DELETE', `/forms/${r.body.form.id}`)).status, 200);
});

test('in قوالب مستندات التطبيق: the original\'s wording, its fields on the dotted lines', async () => {
  const t = APP_DOC_BY_KEY.get('confidentiality');
  assert.ok(t);
  for (const k of ['employee_name', 'national_id', 'job_title', 'department', 'start_date', 'employee_code', 'sign_employee_name', 'sign_date', 'official_name', 'official_title']) {
    assert.ok(t.html.includes(`data-field="${k}"`), k);
  }
  for (const s of ['البند الأول: الالتزام المطلق بالسرية', 'البند الحادي عشر: الإقرار النهائي', 'قانون حماية البيانات الشخصية رقم 151 لسنة 2020']) assert.ok(t.html.includes(s), s);
  const g = await h.call(c.t.owner, 'GET', '/doc-templates/confidentiality');
  assert.equal(g.status, 200, JSON.stringify(g.body));
});
