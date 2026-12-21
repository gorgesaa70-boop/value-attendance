import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { harness, cast, asLead, type Harness } from './helpers.ts';

/**
 * 2026-12-11 (owner), العملاء:
 *  - a client who reserved several units is ONE client (one card), not one per unit;
 *  - the clients page shows the name the sales board has now (even a reservation made before the rename);
 *  - cancelling one of two reservations keeps the lead «حجز»; only the last one sends it back to «متابعة».
 */
let h: Harness; let c: Awaited<ReturnType<typeof cast>>; let pid = '';
before(async () => {
  h = await harness('2026-11-10T10:00:00Z'); c = await cast(h);
  const pr = await h.call(c.t.owner, 'POST', '/exclusive/projects', { name: 'برج العملاء', ownerName: 'أ. سامي', ownerPhone: '0100' });
  assert.equal(pr.status, 201, JSON.stringify(pr.body));
  pid = pr.body.project.id;
});
after(async () => { await h.close(); });

const base = { unitPrice: 1_000_000, depositAmount: 20_000, paymentMethod: 'cash' };
const reserve = async (body: Record<string, unknown>) => {
  const r = await h.call(c.t.e1, 'POST', '/exclusive/units', { projectId: pid, ...base, ...body });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.unit;
};
const stage = async (leadId: string) => (await h.db.query(`SELECT stage FROM leads WHERE id = $1`, [leadId])).rows[0].stage;

test('three units of one lead are one client, named as the sales board names him now', async () => {
  const first = await reserve(await asLead(h, c.ids.e1, { unitNo: 'C-1', clientName: 'احمد بن سينا', clientPhone: '01055556666' }));
  const leadId = (await h.db.query(`SELECT lead_id FROM ex_units WHERE id = $1`, [first.id])).rows[0].lead_id;
  assert.ok(leadId);
  await reserve({ leadId, unitNo: 'C-2', clientName: 'احمد بن سينا', clientPhone: '01055556666' });
  await reserve({ leadId, unitNo: 'C-3', clientName: 'احمد بن سينا', clientPhone: '01055556666' });
  // the lead renamed before the rename followed the units (old data): the units still carry the old name
  await h.db.query(`UPDATE leads SET full_name = 'احمد عبدالمحسن حمدي' WHERE id = $1`, [leadId]);
  for (const t of [c.t.owner, c.t.e1]) {
    const r = await h.call(t, 'GET', '/exclusive/clients');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const mine = r.body.clients.filter((x: any) => x.units.some((u: any) => ['C-1', 'C-2', 'C-3'].includes(u.unitNo)));
    assert.equal(mine.length, 1, 'one client, not one per unit');
    assert.equal(mine[0].name, 'احمد عبدالمحسن حمدي', 'the sales board name');
    assert.equal(mine[0].leadId, leadId);
    assert.deepEqual(mine[0].units.map((u: any) => u.unitNo).sort(), ['C-1', 'C-2', 'C-3']);
  }
  // and a rename from the sales board now renames the units themselves
  const p = await h.call(c.t.owner, 'PATCH', `/leads/${leadId}`, { fullName: 'احمد عبدالمحسن' });
  assert.equal(p.status, 200, JSON.stringify(p.body));
  const names = (await h.db.query(`SELECT DISTINCT client_name FROM ex_units WHERE lead_id = $1`, [leadId])).rows.map((x) => x.client_name);
  assert.deepEqual(names, ['احمد عبدالمحسن']);
});

test('cancelling one of two reservations keeps the lead «حجز»; the last one sends it to «متابعة»', async () => {
  const a = await reserve(await asLead(h, c.ids.e1, { unitNo: 'K-1', clientName: 'عميل وحدتين', clientPhone: '01077778888' }));
  const leadId = (await h.db.query(`SELECT lead_id FROM ex_units WHERE id = $1`, [a.id])).rows[0].lead_id;
  const b = await reserve({ leadId, unitNo: 'K-2', clientName: 'عميل وحدتين', clientPhone: '01077778888' });
  assert.equal(await stage(leadId), 'reservation');

  assert.equal((await h.call(c.t.e1, 'POST', `/exclusive/units/${a.id}/delete`, {})).status, 200);
  assert.equal(await stage(leadId), 'reservation', 'K-2 is still reserved');
  const act = (await h.db.query(`SELECT comment, stage, next_at FROM lead_actions WHERE lead_id = $1 AND comment LIKE 'اتلغى حجز وحدة K-1%'`, [leadId])).rows[0];
  assert.equal(act.stage, 'reservation');
  assert.ok(String(act.comment).includes('K-2'), act.comment);
  assert.equal(act.next_at, null);

  assert.equal((await h.call(c.t.e1, 'POST', `/exclusive/units/${b.id}/delete`, {})).status, 200);
  assert.equal(await stage(leadId), 'following', 'no unit left');
});

test('121 catches up old rows: open units take the lead name, a lead holding a unit goes back to «حجز»; a cancelled unit stays', async () => {
  const { readFileSync } = await import('node:fs');
  const sql = readFileSync(new URL('../../db/migrations/121_clients_follow_lead.sql', import.meta.url), 'utf8');
  const a = await reserve(await asLead(h, c.ids.e1, { unitNo: 'M-1', clientName: 'اسم الليد', clientPhone: '01099990000' }));
  const leadId = (await h.db.query(`SELECT lead_id FROM ex_units WHERE id = $1`, [a.id])).rows[0].lead_id;
  const b = await reserve({ leadId, unitNo: 'M-2', clientName: 'اسم الليد', clientPhone: '01099990000' });
  // what production holds: M-1 cancelled under another name, M-2 open under an old name, the lead sent back to متابعة
  await h.db.query(`UPDATE ex_units SET status = 'cancelled', client_name = 'محمد غالب' WHERE id = $1`, [a.id]);
  await h.db.query(`UPDATE ex_units SET client_name = 'اسم قديم' WHERE id = $1`, [b.id]);
  await h.db.query(`UPDATE leads SET stage = 'following' WHERE id = $1`, [leadId]);
  await h.db.query(sql);
  const rows = (await h.db.query(`SELECT unit_no, client_name FROM ex_units WHERE lead_id = $1 ORDER BY unit_no`, [leadId])).rows;
  assert.deepEqual(rows.map((x) => x.client_name), ['محمد غالب', 'اسم الليد']);
  assert.equal(await stage(leadId), 'reservation');
  const au = await h.db.query(`SELECT count(*)::int AS n FROM audit_log WHERE after->>'by' = '121_clients_follow_lead' AND entity_id IN ($1, $2)`, [b.id, leadId]);
  assert.equal(au.rows[0].n, 2);
  await h.db.query(sql);   // again: nothing more
  assert.equal((await h.db.query(`SELECT count(*)::int AS n FROM audit_log WHERE after->>'by' = '121_clients_follow_lead' AND entity_id IN ($1, $2)`, [b.id, leadId])).rows[0].n, 2);
});
