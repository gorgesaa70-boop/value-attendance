import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { harness, cast, type Harness, asLead } from './helpers.ts';

/**
 * 2026-12-08 (owner): a project added as «حصري» can be changed to «تسويق» (and back) from «تعديل المشروع» — only while
 * nothing was reserved, sold or paid on it.
 */
let h: Harness; let c: Awaited<ReturnType<typeof cast>>;
before(async () => { h = await harness('2026-11-10T10:00:00Z'); c = await cast(h); });
after(async () => { await h.close(); });

const kindOf = async (id: string) => (await h.db.query(`SELECT kind, contract_pct, installment_pct FROM commission_projects WHERE id = $1`, [id])).rows[0];

test('an unused «حصري» project becomes «تسويق» and back; audited; others may not', async () => {
  const pr = await h.call(c.t.owner, 'POST', '/exclusive/projects', { name: 'مشروع الاختبار', ownerName: 'أ. سامي', ownerPhone: '0100' });
  assert.equal(pr.status, 201, JSON.stringify(pr.body));
  const pid = pr.body.project.id;
  assert.equal((await h.call(c.t.e1, 'POST', `/exclusive/projects/${pid}/kind`, { kind: 'marketing' })).status, 403);
  assert.equal((await h.call(c.t.owner, 'POST', `/exclusive/projects/${pid}/kind`, { kind: 'rental' })).status, 400);
  const m = await h.call(c.t.owner, 'POST', `/exclusive/projects/${pid}/kind`, { kind: 'marketing' });
  assert.equal(m.status, 200, JSON.stringify(m.body));
  assert.equal(m.body.project.kind, 'marketing');
  assert.equal((await kindOf(pid)).kind, 'marketing');
  assert.ok((await h.call(c.t.owner, 'GET', '/commissions/projects')).body.projects.some((p: any) => p.id === pid), 'now in the marketing list');
  const back = await h.call(c.t.owner, 'POST', `/exclusive/projects/${pid}/kind`, { kind: 'exclusive' });
  assert.equal(back.status, 200, JSON.stringify(back.body));
  const k = await kindOf(pid);
  assert.equal(k.kind, 'exclusive');
  assert.equal(Number(k.contract_pct), 3, 'its stages are kept');
  const log = (await h.db.query(`SELECT before, after FROM audit_log WHERE action = 'exclusive.project.kind' AND entity_id = $1 ORDER BY id`, [pid])).rows;
  assert.deepEqual(log.map((x) => [x.before.kind, x.after.kind]), [['exclusive', 'marketing'], ['marketing', 'exclusive']]);
});

test('a «حصري» project with a reservation never changes kind', async () => {
  const pid = (await h.call(c.t.owner, 'POST', '/exclusive/projects', { name: 'مشروع محجوز', ownerName: 'أ. هاني' })).body.project.id;
  const u = await h.call(c.t.e1, 'POST', '/exclusive/units', await asLead(h, c.ids.e1, { projectId: pid, unitNo: 'B-1', clientName: 'عميل', unitPrice: 2_000_000,
    depositAmount: 50_000, paymentMethod: 'bank_transfer', expectedContractDate: '2026-12-15' }));
  assert.equal(u.status, 201, JSON.stringify(u.body));
  const r = await h.call(c.t.owner, 'POST', `/exclusive/projects/${pid}/kind`, { kind: 'marketing' });
  assert.equal(r.status, 409);
  assert.equal(r.body.error.details.reason, 'project_in_use');
  assert.equal((await kindOf(pid)).kind, 'exclusive');
});
