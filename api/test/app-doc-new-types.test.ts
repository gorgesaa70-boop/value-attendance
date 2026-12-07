import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { harness, cast, type Harness } from './helpers.ts';
import { APP_DOC_BY_KEY, NOT_IN_LIBRARY } from '../src/lib/app-doc-types.ts';

/**
 * عرض سعر وحدة / عقار (unit_quote) in قوالب مستندات التطبيق: the built-in quote's figures are computed on the phone
 * (UnitQuote) and handed over written; the template only places them. Only the chosen plan prints (va-if); an issued
 * quote keeps its version; whoever can print a quote can issue it (no new permission).
 */
let h: Harness; let c: Awaited<ReturnType<typeof cast>>;
before(async () => { h = await harness('2026-12-07T10:00:00Z'); c = await cast(h); });
after(async () => { await h.close(); });

const K = 'unit_quote';
const installments = {
  company_name: 'Value', quote_subtitle: 'مشروع النخيل', unit_name: 'شقة دور 3 A12', unit_label: 'بيان الوحدة', area: '120 متر',
  meter_price: '45,000 ألف', price_label: 'إجمالي سعر الوحدة', price: '5,400,000 مليون', plan_installments: '1',
  down_label: 'المقدم (10%)', down: '540,000 ألف', second_label: 'بعد 3 شهور (10%)', second: '540,000 ألف', remaining: '4,320,000 مليون',
  plan_title: 'خطة التقسيط (على 3 سنوات - عدد 12 قسط)', plan_years: '3 سنوات', plan_count: '12 قسط',
  installment_label: 'القسط كل 3 شهور (قسط ربع سنوي)', installment: '360,000 ألف', monthly: '120,000 ألف',
};
const rental = {
  company_name: 'Value', quote_subtitle: 'إيجار', unit_name: 'شقة المعادي', unit_label: 'بيان العقار', area: '90 متر', address: 'المعادي — شارع 9',
  price_label: 'إيجار شهري', price: '15,000 ألف', plan_rental: '1', monthly_rent: '15,000 ألف', rent_every_label: 'الدفع كل 3 شهور',
  rent_payment: '45,000 ألف', insurance_label: 'التأمين (شهرين)', insurance: '30,000 ألف', first_payment: '75,000 ألف', contract_years: 'سنة',
  yearly_rent: '180,000 ألف',
};

test('unit_quote is in the library (no longer listed as not integrated) and starts built-in', async () => {
  assert.ok(APP_DOC_BY_KEY.get(K));
  assert.ok(!NOT_IN_LIBRARY.some((x) => x.nameEn === 'Unit / listing price quote'));
  const r = await h.call(c.t.owner, 'GET', '/doc-templates');
  const t = r.body.types.find((x: any) => x.docType === K);
  assert.equal(t.status, 'builtin');
  const none = await h.call(c.t.e1, 'POST', `/doc-templates/${K}/issue`, { engine: 'native', sourceKey: 'unit_quote:x', values: installments });
  assert.equal(none.status, 409, 'nothing published: the app prints its built-in quote');
});

test('published: only the chosen plan prints, figures exactly as handed over, a salesperson can print it', async () => {
  const g = await h.call(c.t.owner, 'GET', `/doc-templates/${K}`);
  assert.equal(g.status, 200);
  for (const k of ['plan_installments', 'plan_cash', 'plan_rental', 'down', 'monthly_rent', 'cash_total']) assert.ok(g.body.template.draftHtml.includes(`data-if="${k}"`) || g.body.template.draftHtml.includes(`data-field="${k}"`), k);
  const p = await h.call(c.t.owner, 'POST', `/doc-templates/${K}/publish`, { rev: g.body.template.draftRev });
  assert.equal(p.status, 200, JSON.stringify(p.body));

  const a = await h.call(c.t.e1, 'POST', `/doc-templates/${K}/issue`, { engine: 'native', sourceKey: 'unit_quote:unit:A12', values: installments });
  assert.equal(a.status, 200, JSON.stringify(a.body));
  const html: string = a.body.html;
  for (const v of ['5,400,000 مليون', '540,000 ألف', '4,320,000 مليون', '360,000 ألف', '120,000 ألف', 'خطة التقسيط (على 3 سنوات - عدد 12 قسط)']) assert.ok(html.includes(v), v);
  assert.ok(!html.includes('شروط التأجير'), 'no rental part in an installments quote');
  assert.ok(!html.includes('كاش — السعر بالكامل'), 'no cash part in an installments quote');

  const b = await h.call(c.t.e1, 'POST', `/doc-templates/${K}/issue`, { engine: 'native', sourceKey: 'unit_quote:rental:x', values: rental });
  assert.equal(b.status, 200);
  assert.ok(b.body.html.includes('شروط التأجير') && b.body.html.includes('75,000 ألف') && b.body.html.includes('المعادي — شارع 9'));
  assert.ok(!b.body.html.includes('تفاصيل الدفعات والمقدم') && !b.body.html.includes('سعر المتر'), 'no installments part, no meter price in a rental');
  // no second payment / no insurance: their rows are left out (as the built-in quote does), never «……»
  const c2 = await h.call(c.t.e1, 'POST', `/doc-templates/${K}/issue`, { engine: 'native', sourceKey: 'unit_quote:y', values: { ...installments, second_label: '', second: '' } });
  assert.ok(!c2.body.html.includes('بعد 3 شهور') && !c2.body.html.includes('……'), 'no empty second-payment row');
  const r2 = await h.call(c.t.e1, 'POST', `/doc-templates/${K}/issue`, { engine: 'native', sourceKey: 'unit_quote:z', values: { ...rental, insurance_label: '', insurance: '' } });
  assert.ok(!r2.body.html.includes('التأمين') && !r2.body.html.includes('……'), 'no empty insurance row');

  // a value outside the type's fields is refused (the template cannot take a figure from anywhere else)
  const unk = await h.call(c.t.e1, 'POST', `/doc-templates/${K}/issue`, { engine: 'native', sourceKey: 'unit_quote:x', values: { ...installments, discount: '1' } });
  assert.equal(unk.status, 400);

  // editing and republishing the template never changes the quote already issued
  const d = await h.call(c.t.owner, 'GET', `/doc-templates/${K}`);
  const s = await h.call(c.t.owner, 'PUT', `/doc-templates/${K}/draft`, { rev: d.body.template.draftRev, html: d.body.template.draftHtml.replace('عرض سعر</b>', 'عرض سعر خاص</b>'), page: d.body.template.draftPage });
  assert.equal(s.status, 200, JSON.stringify(s.body));
  assert.equal((await h.call(c.t.owner, 'POST', `/doc-templates/${K}/publish`, { rev: s.body.template.draftRev })).status, 200);
  const again = await h.call(c.t.e1, 'POST', `/doc-templates/${K}/issue`, { engine: 'native', sourceKey: 'unit_quote:unit:A12', values: installments });
  assert.deepEqual([again.body.issueId, again.body.versionNo, again.body.reused], [a.body.issueId, 1, true]);
  assert.ok(!again.body.html.includes('عرض سعر خاص'));
  const fresh = await h.call(c.t.e1, 'POST', `/doc-templates/${K}/issue`, { engine: 'native', sourceKey: 'unit_quote:unit:A13', values: { ...installments, unit_name: 'A13' } });
  assert.equal(fresh.body.versionNo, 2);
  assert.ok(fresh.body.html.includes('عرض سعر خاص'));
});

test('custody receipts and the client introduction: the approved wording, the saved data, ticks; built-in until published', async () => {
  for (const k of ['custody_mobile', 'custody_laptop', 'client_intro']) {
    assert.ok(APP_DOC_BY_KEY.get(k), k);
    assert.equal((await h.call(c.t.e1, 'POST', `/doc-templates/${k}/issue`, { engine: 'native', sourceKey: `${k}:1`, values: {} })).status, 409, `${k}: built-in until published`);
  }
  assert.ok(!NOT_IN_LIBRARY.some((x) => /Custody|Client introduction/.test(x.nameEn)));
  const g = await h.call(c.t.owner, 'GET', '/doc-templates/custody_mobile');
  assert.ok(g.body.template.draftHtml.includes('يعتبر هذا العقد بمثابة إقرار باستلام عهدة شخصية'));
  assert.equal((await h.call(c.t.owner, 'POST', '/doc-templates/custody_mobile/publish', { rev: g.body.template.draftRev })).status, 200);
  const v = { employee_name: 'موظف تجربة', employee_code: '77', receipt_date: '2026-12-03', brand: 'Samsung', imei: '3567', cond_new: '☐', cond_used_good: '☑',
    cond_other: '☐', acc_charger: '☑', acc_cable: '☐', acc_case: '☐', acc_headset: '☐', acc_other: '☐', sign_date: '2026-12-03' };
  const r = await h.call(c.t.e1, 'POST', '/doc-templates/custody_mobile/issue', { engine: 'native', sourceKey: 'custody:r1', values: v });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const text = r.body.html.replace(/<[^>]+>/g, '');
  for (const x of ['موظف تجربة', '03/12/2026', '☑ مستعمل بحالة جيدة', '☐ جديد', '☑ الشاحن', 'استمارة تسليم واستلام عهدة هاتف محمول']) assert.ok(text.includes(x), x);
  // the laptop form has no IMEI / line / case / headset
  const l = await h.call(c.t.owner, 'GET', '/doc-templates/custody_laptop');
  assert.ok(!l.body.template.draftHtml.includes('IMEI') && l.body.template.draftHtml.includes('سريل الجهاز / SN'));
  assert.ok(!l.body.fields.some((x: any) => x.key === 'imei' || x.key === 'acc_headset'));
});
