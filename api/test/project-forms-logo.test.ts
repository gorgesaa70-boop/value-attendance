import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { harness, cast, asLead, type Harness } from './helpers.ts';

/**
 * The developer's logo in a generated booking form (2026-12-14, reported in production after the split): the document
 * carries the logo as an R2 reference (va-file:form_image/<id>) and that reference is readable through
 * /project-forms/images — on one database and under the 4-database split (TEST_SPLIT=1).
 */
let h: Harness; let c: Awaited<ReturnType<typeof cast>>;
before(async () => { h = await harness('2026-11-10T10:00:00Z'); c = await cast(h); });
after(async () => { await h.close(); });

test('a booking form shows the developer logo as an R2 reference that can be read back', async () => {
  const pr = await h.call(c.t.owner, 'POST', '/exclusive/projects', { name: 'مشروع اللوجو', ownerName: 'أ. لوجو', ownerPhone: '0100' });
  assert.equal(pr.status, 201, JSON.stringify(pr.body));
  const pid = pr.body.project.id;
  const dev = (await h.db.query(`SELECT developer_id FROM commission_projects WHERE id = $1`, [pid])).rows[0].developer_id;
  assert.ok(dev, 'the project has a developer');
  const logo = Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'), Buffer.alloc(300, 5)]);
  const up = await h.call(c.t.owner, 'PUT', `/exclusive/developers/${dev}/image/logo`, { mime: 'image/png', image: logo.toString('base64') });
  assert.equal(up.status, 200, JSON.stringify(up.body));
  const u = await h.call(c.t.e1, 'POST', '/exclusive/units', await asLead(h, c.ids.e1, { projectId: pid, unitNo: 'L-1', clientName: 'عميل اللوجو',
    clientPhone: '01011113333', unitPrice: 1_000_000, depositAmount: 10_000, paymentMethod: 'cash', depositPaidOn: '2026-11-10' }));
  assert.equal(u.status, 201, JSON.stringify(u.body));
  const g = await h.call(c.t.e1, 'POST', `/project-forms/units/${u.body.unit.id}/generate`, { kind: 'booking' });
  assert.equal(g.status, 201, JSON.stringify(g.body));
  const html: string = g.body.document.html + JSON.stringify(g.body.document.page ?? {});
  const m = html.match(/va-file:form_image\/([0-9a-f-]{36})/);
  assert.ok(m, `the logo is in the document as a reference: ${html.slice(0, 400)}`);
  const img = await h.call(c.t.e1, 'GET', `/project-forms/images/${m![1]}`);
  assert.equal(img.status, 200, JSON.stringify(img.body));
  assert.deepEqual(img.raw, logo, 'the very logo');
});
