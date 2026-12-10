import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { harness, cast, asLead, type Harness } from './helpers.ts';

/**
 * 2026-12-10 (owner), استمارات الحجز:
 *  - a reservation still waiting for its deposit can be deleted (by its salesperson / the office) — never once money came in;
 *  - a reserved project unit stays «محجوزة» after the reservation's unit number is edited (it follows the picked unit);
 *  - renaming the lead in the sales board renames its reservation and its DRAFT forms; a final form stays as it was.
 */
let h: Harness; let c: Awaited<ReturnType<typeof cast>>; let pid = '';
before(async () => {
  h = await harness('2026-11-10T10:00:00Z'); c = await cast(h);
  const pr = await h.call(c.t.owner, 'POST', '/exclusive/projects', { name: 'برج الحذف', ownerName: 'أ. سامي', ownerPhone: '0100' });
  assert.equal(pr.status, 201, JSON.stringify(pr.body));
  pid = pr.body.project.id;
});
after(async () => { await h.close(); });

const reserve = async (token: string, emp: string, extra: Record<string, unknown>) => {
  const r = await h.call(token, 'POST', '/exclusive/units', await asLead(h, emp, { projectId: pid, unitPrice: 1_000_000, depositAmount: 20_000,
    paymentMethod: 'cash', ...extra }));
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.unit;
};

test('a reservation waiting for its deposit is deleted by its salesperson; the pending deposit goes; nothing after money came in', async () => {
  const u = await reserve(c.t.e1, c.ids.e1, { unitNo: 'D-1', clientName: 'عميل يتحذف' });
  const view = await h.call(c.t.e1, 'GET', `/exclusive/units/${u.id}`);
  assert.equal(view.status, 200, JSON.stringify(view.body));
  assert.equal(view.body.unit.can.delete, true);
  assert.equal((await h.call(c.t.e2, 'POST', `/exclusive/units/${u.id}/delete`, {})).status === 200, false, 'not another salesperson');
  const d = await h.call(c.t.e1, 'POST', `/exclusive/units/${u.id}/delete`, {});
  assert.equal(d.status, 200, JSON.stringify(d.body));
  const row = (await h.db.query(`SELECT status, cancel_reason FROM ex_units WHERE id = $1`, [u.id])).rows[0];
  assert.equal(row.status, 'cancelled');
  assert.ok(String(row.cancel_reason).includes('اتحذف'));
  const pays = (await h.db.query(`SELECT status FROM ex_payments WHERE unit_id = $1`, [u.id])).rows.map((x) => x.status);
  assert.ok(pays.length > 0 && pays.every((s) => s === 'cancelled'), JSON.stringify(pays));
  assert.equal((await h.call(c.t.hr, 'GET', '/exclusive/payments')).body.payments.some((x: any) => x.unitId === u.id), false, 'no longer waiting');
  const au = await h.db.query(`SELECT count(*)::int AS n FROM audit_log WHERE action = 'exclusive.unit.deleted' AND entity_id = $1`, [u.id]);
  assert.equal(au.rows[0].n, 1);
  assert.notEqual((await h.call(c.t.e1, 'POST', `/exclusive/units/${u.id}/delete`, {})).status, 200, 'once only');
  // the same unit / client can be reserved again
  await reserve(c.t.e1, c.ids.e1, { unitNo: 'D-1', clientName: 'عميل يتحذف' });

  // once the accountant confirmed the deposit it is not deleted (the normal cancel with its approval applies)
  const k = await reserve(c.t.e1, c.ids.e1, { unitNo: 'D-2', clientName: 'عميل دفع' });
  const pay = (await h.call(c.t.hr, 'GET', '/exclusive/payments')).body.payments.find((x: any) => x.unitId === k.id);
  assert.equal((await h.call(c.t.hr, 'POST', `/exclusive/payments/${pay.id}/receive`, { paymentMethod: 'cash' })).status, 200);
  assert.equal((await h.call(c.t.e1, 'GET', `/exclusive/units/${k.id}`)).body.unit.can.delete, false);
  const no = await h.call(c.t.e1, 'POST', `/exclusive/units/${k.id}/delete`, {});
  assert.notEqual(no.status, 200);
  assert.notEqual((await h.db.query(`SELECT status FROM ex_units WHERE id = $1`, [k.id])).rows[0].status, 'cancelled');
  // after the deposit: the signed form is uploaded (an exclusive project too, not only marketing)
  const pdf = Buffer.from('%PDF-1.4\n%test\n').toString('base64');
  const up = await h.call(c.t.e1, 'POST', `/exclusive/units/${k.id}/files`, { kind: 'reservation_form', fileName: 'استمارة موقعة.pdf', data: pdf });
  assert.equal(up.status, 201, JSON.stringify(up.body));
});

test('a reserved project unit stays reserved after the reservation\'s unit number is edited', async () => {
  const iv = await h.call(c.t.owner, 'POST', `/exclusive/projects/${pid}/inventory`, { unitNo: 'R-1', unitType: 'سكني', areaM2: 100, meterPrice: 10_000 });
  assert.equal(iv.status, 201, JSON.stringify(iv.body));
  const u = await reserve(c.t.e1, c.ids.e1, { inventoryId: iv.body.unit.id, clientName: 'عميل الوحدة' });
  const state = async () => (await h.call(c.t.e1, 'GET', `/exclusive/projects/${pid}/inventory`)).body.units.find((x: any) => x.id === iv.body.unit.id);
  assert.equal((await state()).state, 'reserved');
  const ed = await h.call(c.t.e1, 'PATCH', `/exclusive/units/${u.id}`, { unitNo: 'R-1 (برج 2)' });
  assert.equal(ed.status, 200, JSON.stringify(ed.body));
  const s = await state();
  assert.deepEqual([s.state, s.clientName], ['reserved', 'عميل الوحدة'], 'still linked to its client');
  // and another reservation of that unit by its new text is still refused
  const dup = await h.call(c.t.e2, 'POST', '/exclusive/units', await asLead(h, c.ids.e2, { projectId: pid, inventoryId: iv.body.unit.id, clientName: 'حد تاني',
    unitPrice: 1_000_000, depositAmount: 20_000, paymentMethod: 'cash' }));
  assert.notEqual(dup.status, 201, 'the unit is taken');
});

test('renaming the lead renames its reservation and its draft form; a final form is not changed', async () => {
  const u = await reserve(c.t.e1, c.ids.e1, { unitNo: 'L-1', clientName: 'اسم قديم', clientPhone: '01033334444' });
  const leadId = (await h.db.query(`SELECT lead_id FROM ex_units WHERE id = $1`, [u.id])).rows[0].lead_id;
  const g = await h.call(c.t.e1, 'POST', `/project-forms/units/${u.id}/generate`, { kind: 'booking' });
  assert.equal(g.status, 201, JSON.stringify(g.body));
  assert.ok(g.body.document.html.includes('اسم قديم'));
  // a second unit of the same lead with a final form
  const u2 = (await h.call(c.t.e1, 'POST', '/exclusive/units', { projectId: pid, leadId, unitNo: 'L-2', clientName: 'اسم قديم', clientPhone: '01033334444',
    unitPrice: 1_000_000, depositAmount: 20_000, paymentMethod: 'cash' }));
  assert.equal(u2.status, 201, JSON.stringify(u2.body));
  let finalId: string | null = null;
  if (u2.status === 201) {
    const g2 = await h.call(c.t.e1, 'POST', `/project-forms/units/${u2.body.unit.id}/generate`, { kind: 'booking' });
    assert.equal(g2.status, 201, JSON.stringify(g2.body));
    assert.equal((await h.call(c.t.e1, 'POST', `/project-forms/documents/${g2.body.document.id}/finalize`, { rev: 1 })).status, 200);
    finalId = g2.body.document.id;
  }

  const p = await h.call(c.t.owner, 'PATCH', `/leads/${leadId}`, { fullName: 'اسم جديد <ب>' });
  assert.equal(p.status, 200, JSON.stringify(p.body));
  assert.equal((await h.db.query(`SELECT client_name FROM ex_units WHERE id = $1`, [u.id])).rows[0].client_name, 'اسم جديد <ب>');
  const d = (await h.call(c.t.e1, 'GET', `/project-forms/documents/${g.body.document.id}`)).body.document;
  assert.ok(d.html.includes('اسم جديد &lt;ب&gt;') && !d.html.includes('اسم قديم'), d.html.slice(0, 400));
  assert.equal(d.rev, 2);
  assert.equal(d.fieldValues.client_name, 'اسم قديم', 'the generation snapshot is kept');
  if (finalId) {
    const f = (await h.call(c.t.e1, 'GET', `/project-forms/documents/${finalId}`)).body.document;
    assert.ok(f.html.includes('اسم قديم') && !f.html.includes('اسم جديد'), 'a final form stays as it was');
  }
  // the editor (save) still works on the refreshed draft with its new revision
  const s = await h.call(c.t.e1, 'PUT', `/project-forms/documents/${d.id}`, { html: d.html, page: d.page, rev: 2 });
  assert.equal(s.status, 200, JSON.stringify(s.body));
});
