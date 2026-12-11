import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { harness, cast, asLead, type Harness } from './helpers.ts';
import { arabicWords, rawValues } from '../src/lib/project-form-fields.ts';

/**
 * 114 (owner request 2026-12-10): «استمارة إلغاء حجز» — every project gets it as a third default template (the owner's
 * receipt «إيصال استلام مبلغ نقدي وإقرار بإلغاء حجز ومخالصة نهائية»); a unit's one is made once its cancellation is
 * requested or done, filled from the records (client, unit, deposit, the money given back, the company's logo).
 */
let h: Harness; let c: Awaited<ReturnType<typeof cast>>; let pid = '';
before(async () => {
  h = await harness('2026-12-10T10:00:00Z'); c = await cast(h);
  const pr = await h.call(c.t.owner, 'POST', '/exclusive/projects', { name: 'برج الإلغاء', ownerName: 'أ. سامي', ownerPhone: '0100' });
  assert.equal(pr.status, 201, JSON.stringify(pr.body));
  pid = pr.body.project.id;
});
after(async () => { await h.close(); });

test('a project has three default templates; existing projects get the third one, once', async () => {
  const t = await h.call(c.t.owner, 'GET', `/project-forms/projects/${pid}/templates`);
  assert.equal(t.status, 200, JSON.stringify(t.body));
  const kinds = t.body.templates.map((x: any) => [x.kind, x.name, x.isDefault, x.currentVersionNo]).sort();
  assert.deepEqual(kinds, [['booking', 'استمارة حجز', true, 1], ['cancellation', 'استمارة إلغاء حجز', true, 1], ['contract', 'استمارة تعاقد', true, 1]]);
  const full = (await h.call(c.t.owner, 'GET', `/project-forms/templates/${t.body.templates.find((x: any) => x.kind === 'cancellation').id}`)).body.template;
  for (const want of ['إيصال استلام مبلغ نقدي وإقرار بإلغاء حجز ومخالصة نهائية', 'أولاً: بيانات العميل', 'رابعاً: بنود الإلغاء والمخالصة النهائية',
    'data-field="refund_amount"', 'data-field="office_logo"', 'بصمة الإبهام', 'ختم الشركة الرسمي']) assert.ok(full.draftHtml.includes(want), want);
  // «تجهيز القوالب» again: nothing new, never a duplicate
  const list = (await h.call(c.t.owner, 'GET', '/project-forms/projects')).body.projects.find((p: any) => p.id === pid);
  assert.equal(list.initialized, true);
  const again = await h.call(c.t.owner, 'POST', '/project-forms/initialize', {});
  assert.equal(again.status, 200, JSON.stringify(again.body));
  const n = (await h.db.query(`SELECT count(*)::int AS n FROM project_form_templates WHERE project_id = $1 AND is_default`, [pid])).rows[0].n;
  assert.equal(n, 3, 'never duplicated');
});

test('the cancellation form: after the refund is paid (نقدي / بنك, from the payer\'s cashbox); filled from the records — nothing by hand', async () => {
  const reserve = async (no: string, name: string) => {
    const u = (await h.call(c.t.e1, 'POST', '/exclusive/units', await asLead(h, c.ids.e1, { projectId: pid, unitNo: no, clientName: name,
      clientPhone: '01012345678', clientNationalId: '29001011234567', clientAddress: 'الإسكندرية', unitType: 'تجاري', areaM2: 33.25,
      unitPrice: 4_987_500, depositAmount: 50_000, paymentMethod: 'cash' }))).body.unit;
    const pay = (await h.call(c.t.hr, 'GET', '/exclusive/payments')).body.payments.find((x: any) => x.unitId === u.id);
    assert.equal((await h.call(c.t.hr, 'POST', `/exclusive/payments/${pay.id}/receive`, { paymentMethod: 'cash' })).status, 200);
    return u;
  };
  const docs = async (id: string) => (await h.call(c.t.e1, 'GET', `/project-forms/units/${id}/documents`)).body;
  const u = await reserve('GF-20', 'عميل الإلغاء');
  assert.equal((await docs(u.id)).can.generateCancellation, false, 'reserved');
  assert.equal((await h.call(c.t.e1, 'POST', `/exclusive/units/${u.id}/cancel`, { reason: 'العميل طلب الإلغاء' })).status, 200);
  assert.equal((await docs(u.id)).can.generateCancellation, false, 'cancellation requested, not approved');
  assert.equal((await h.call(c.t.owner, 'POST', `/exclusive/units/${u.id}/cancel/decision`, { decision: 'approve' })).status, 200);
  assert.equal((await docs(u.id)).can.generateCancellation, false, 'approved, the money not given back yet');
  assert.equal((await h.call(c.t.e1, 'POST', `/project-forms/units/${u.id}/generate`, { kind: 'cancellation' })).status, 409);

  // the refund: who pays says نقدي / بنك; a salesperson cannot; the amount and the method are required
  const view = (await h.call(c.t.owner, 'GET', `/exclusive/units/${u.id}`)).body.unit;
  assert.equal(view.can.refund, true, 'the owner (office cashbox)');
  assert.equal((await h.call(c.t.hr, 'GET', `/exclusive/units/${u.id}`)).body.unit.can.refund, true, 'the accountant desk (its cashbox)');
  assert.equal((await h.call(c.t.e1, 'POST', `/exclusive/units/${u.id}/refund`, { amount: 49_000, paymentMethod: 'cash' })).status, 403);
  assert.equal((await h.call(c.t.owner, 'POST', `/exclusive/units/${u.id}/refund`, { amount: 49_000 })).status, 400, 'نقدي أو بنك is required');
  const rf = await h.call(c.t.owner, 'POST', `/exclusive/units/${u.id}/refund`, { amount: 49_000, paymentMethod: 'cash' });
  assert.equal(rf.status, 201, JSON.stringify(rf.body));
  const ex = (await h.db.query(`SELECT cashbox, payment_method, amount_egp FROM cash_expenses WHERE id = $1`, [rf.body.expense.id])).rows[0];
  assert.deepEqual([ex.cashbox, ex.payment_method, Number(ex.amount_egp)], ['office', 'cash', 49_000], 'out of the office cashbox, cash');

  // now the form: who makes booking forms, for a unit he sees
  assert.equal((await docs(u.id)).can.generateCancellation, true);
  assert.equal((await h.call(c.t.e2, 'POST', `/project-forms/units/${u.id}/generate`, { kind: 'cancellation' })).status, 404, 'not his unit');
  const g = await h.call(c.t.e1, 'POST', `/project-forms/units/${u.id}/generate`, { kind: 'cancellation' });
  assert.equal(g.status, 201, JSON.stringify(g.body));
  assert.deepEqual([g.body.document.kind, g.body.document.kindAr, g.body.document.status], ['cancellation', 'استمارة إلغاء حجز', 'draft']);
  const html: string = g.body.document.html;
  for (const want of ['عميل الإلغاء', '29001011234567', '01012345678', 'الإسكندرية', 'GF-20', 'تجاري', '33.25', '4,987,500', '50,000', '49,000',
    arabicWords(49_000), 'نقداً', '10\\12\\2026']) assert.ok(html.includes(want), `has ${want}`);
  assert.ok(!/\[\s*(&nbsp;)*\s*\]|شيك رقم|____/.test(html.split('التوقيع')[0]), 'no box or line to fill in by hand before the signatures');
  assert.deepEqual([g.body.document.fieldValues.refund_amount, g.body.document.fieldValues.refund_method], ['49,000', 'نقداً']);
  assert.ok(!html.includes('<img'), 'no company logo uploaded → no logo');
  // a cancelled unit still gets no new booking / contract form
  assert.equal((await h.call(c.t.e1, 'POST', `/project-forms/units/${u.id}/generate`, { kind: 'booking', regenerate: true })).status, 409);

  // the accountant desk pays another one by bank: its own cashbox; the form says بتحويل بنكي
  const u2 = await reserve('GF-21', 'عميل البنك');
  assert.equal((await h.call(c.t.e1, 'POST', `/exclusive/units/${u2.id}/cancel`, { reason: 'العميل طلب الإلغاء' })).status, 200);
  assert.equal((await h.call(c.t.owner, 'POST', `/exclusive/units/${u2.id}/cancel/decision`, { decision: 'approve' })).status, 200);
  const rf2 = await h.call(c.t.hr, 'POST', `/exclusive/units/${u2.id}/refund`, { amount: 50_000, paymentMethod: 'bank_transfer' });
  assert.equal(rf2.status, 201, JSON.stringify(rf2.body));
  const ex2 = (await h.db.query(`SELECT cashbox, payment_method FROM cash_expenses WHERE id = $1`, [rf2.body.expense.id])).rows[0];
  assert.deepEqual([ex2.cashbox, ex2.payment_method], ['hr', 'bank']);
  const g2 = await h.call(c.t.e1, 'POST', `/project-forms/units/${u2.id}/generate`, { kind: 'cancellation' });
  assert.equal(g2.status, 201, JSON.stringify(g2.body));
  assert.equal(g2.body.document.fieldValues.refund_method, 'بتحويل بنكي');
  assert.ok(g2.body.document.html.includes(arabicWords(50_000)));

  // «تاريخ إلغاء الحجز» (a field to insert where wanted)
  const v = rawValues({ cancelled_local: '2026-12-10', deposit_amount: 50_000, refunded: 0 }, '2026-12-11', null);
  assert.deepEqual([v.cancelled_on, v.refund_amount, v.refund_method], ['2026-12-10', 50_000, null]);
});
