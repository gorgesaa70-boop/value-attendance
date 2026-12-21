import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { harness, cast, type Harness } from './helpers.ts';
import { APP_DOC_BY_KEY, NOT_IN_LIBRARY } from '../src/lib/app-doc-types.ts';

/**
 * The documents that were «مش في المكتبة» because their length varies — the lead's price quote (installment schedule),
 * the year's report and an employee's monthly report — are in the library now with 'table' fields: rows of text the
 * printing screen hands over, written as a table with every cell escaped. Booking / contract forms stay outside (their
 * templates are per project in «استمارات مشاريع») and the library says where to edit them.
 */
let h: Harness; let c: Awaited<ReturnType<typeof cast>>;
before(async () => { h = await harness('2026-12-21T10:00:00Z'); c = await cast(h); });
after(async () => { await h.close(); });

async function publish(k: string) {
  const g = await h.call(c.t.owner, 'GET', `/doc-templates/${k}`);
  assert.equal(g.status, 200, JSON.stringify(g.body));
  const p = await h.call(c.t.owner, 'POST', `/doc-templates/${k}/publish`, { rev: g.body.template.draftRev });
  assert.equal(p.status, 200, JSON.stringify(p.body));
  return g.body;
}

test('the three are in the library; only booking / contract stays outside, pointing at استمارات مشاريع', async () => {
  for (const k of ['lead_quote', 'year_closing_report', 'employee_monthly_report']) assert.ok(APP_DOC_BY_KEY.get(k), k);
  assert.deepEqual(NOT_IN_LIBRARY.map((x) => x.open), ['project_forms']);
  const r = await h.call(c.t.owner, 'GET', '/doc-templates');
  assert.equal(r.status, 200);
  for (const k of ['lead_quote', 'year_closing_report', 'employee_monthly_report']) assert.ok(r.body.types.some((x: any) => x.docType === k), k);
  const g = await h.call(c.t.owner, 'GET', '/doc-templates/lead_quote');
  const sched = g.body.fields.find((x: any) => x.key === 'schedule');
  assert.equal(sched.format, 'table');
  assert.deepEqual(sched.columns, ['القسط', 'التاريخ', 'المبلغ']);
});

test('preview writes the sample schedule as a table', async () => {
  const p = await h.call(c.t.owner, 'POST', '/doc-templates/lead_quote/preview', { engine: 'paged' });
  assert.equal(p.status, 200, JSON.stringify(p.body));
  assert.ok(p.body.html.includes('class="va-table"') && p.body.html.includes('1,154,250') && p.body.html.includes('عند الحجز'));
  assert.ok(!p.body.html.includes('[[va-table:'), 'no marker left');
});

test('issued quote: the schedule rows as handed over, cells escaped, the discount row left out when there is none', async () => {
  await publish('lead_quote');
  const values = {
    company_name: 'Value', date: '21/12/2026', client_name: '<b onmouseover=x>خالد</b>', project_name: 'النخيل', unit_desc: 'A12',
    sales_name: 'محمود', price: '1,000,000', down_line: '10% = 100,000 جنيه', installments_line: '2 قسط سنوي — القسط 450,000 جنيه على 2 سنين',
    schedule: [['المقدم', 'عند الحجز', '100,000'], ['1', '12/2027', '450,000'], ['2', '12/2028', '<script>alert(1)</script>']],
  };
  const a = await h.call(c.t.e1, 'POST', '/doc-templates/lead_quote/issue', { engine: 'native', sourceKey: 'lead_quote:l1:u1', values });
  assert.equal(a.status, 200, JSON.stringify(a.body));
  const html: string = a.body.html;
  assert.ok(html.includes('<th') && html.includes('12/2028') && html.includes('450,000'));
  assert.ok(!html.includes('<script>alert') && html.includes('&lt;script&gt;'), 'a cell is text, never HTML');
  assert.ok(!html.includes('onmouseover=x>'), 'a text field is escaped as before');
  assert.ok(!html.includes('الخصم</td>'), 'no discount → no discount row');
  // the same values print the same issue again
  const b = await h.call(c.t.e1, 'POST', '/doc-templates/lead_quote/issue', { engine: 'native', sourceKey: 'lead_quote:l1:u1', values });
  assert.equal(b.body.issueId, a.body.issueId);
  // a cash quote: no schedule → its block is left out
  const cash = await h.call(c.t.e1, 'POST', '/doc-templates/lead_quote/issue', { engine: 'native', sourceKey: 'lead_quote:l1:u2',
    values: { ...values, installments_line: '', schedule: [] } });
  assert.equal(cash.status, 200);
  assert.ok(!cash.body.html.includes('va-table') && !cash.body.html.includes('……'));
});

test('reports: the year report and the monthly report print their tables; empty sections are left out', async () => {
  await publish('year_closing_report');
  const y = await h.call(c.t.owner, 'POST', '/doc-templates/year_closing_report/issue', { engine: 'paged', sourceKey: 'year:2026',
    values: { year: '2026', status: 'مقفولة', rows: Array.from({ length: 800 }, (_, i) => ['الإيرادات', `بند ${i}`, String(i)]) } });
  assert.equal(y.status, 200, JSON.stringify(y.body));
  assert.ok(y.body.html.includes('بند 499') && !y.body.html.includes('بند 500'), 'at most 500 rows');

  await publish('employee_monthly_report');
  const m = await h.call(c.t.owner, 'POST', '/doc-templates/employee_monthly_report/issue', { engine: 'paged', sourceKey: 'report:e1:2026-11',
    values: { app_name: 'VALUNIVO', employee_name: 'أحمد', month: 'نوفمبر 2026', employee_code: '1', job_title: 'سيلز', team: 'أ',
      attendance: [['أيام العمل', '24']], requests: [], kpi: [['الإنجاز', '80%']], evaluation: [], summary: [['الأداء العام', '85%']] } });
  assert.equal(m.status, 200, JSON.stringify(m.body));
  assert.ok(m.body.html.includes('أيام العمل') && m.body.html.includes('الأداء العام'));
  assert.ok(!m.body.html.includes('>الطلبات<') && !m.body.html.includes('>التقييم<'), 'an empty section is left out');
  assert.ok(!m.body.html.includes('الفترة لسه'), 'no incomplete note when the month is complete');
});
