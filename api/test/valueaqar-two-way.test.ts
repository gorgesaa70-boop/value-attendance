import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { harness, cast, asLead, type Harness } from './helpers.ts';

/**
 * 116 (owner, 2026-12-11): Value Aqar both ways. What the office does here to Value Aqar's items is written to the change
 * feed Value Aqar reads (GET /public/hooks/valueaqar/changes); what Value Aqar says (reserved / sold there) is shown here
 * («محجوزة / مباعة على فاليو عقار») and can't be reserved meanwhile; nothing Value Aqar sent is written back to it.
 */
let h: Harness; let c: Awaited<ReturnType<typeof cast>>; let key: string;
const P = '11111111-1111-4111-8111-111111111111', U1 = '22222222-2222-4222-8222-222222222221', U2 = '22222222-2222-4222-8222-222222222222';
const U3 = '22222222-2222-4222-8222-222222222223', L1 = '33333333-3333-4333-8333-333333333331';
before(async () => {
  h = await harness('2026-12-11T08:00:00Z'); c = await cast(h);
  await h.db.query(`UPDATE employees SET position_key = 'admin_officer' WHERE id = $1`, [c.ids.acc]);
  key = (await h.call(c.t.acc, 'POST', '/integrations/valueaqar/key', {})).body.key;
  const sql = (f: string) => readFileSync(new URL(`../../db/migrations/${f}`, import.meta.url), 'utf8');
  for (const f of ['087_brokerage_deals.sql', '088_brokerage_listings.sql', '112_valueaqar_listings_agents.sql', '116_valueaqar_two_way.sql']) {
    await h.db.tx(async (q) => { await q.query(sql(f)); });
  }
  await h.db.tx(async (q) => { await q.query(sql('116_valueaqar_two_way.sql')); });   // safe to re-run
});
after(async () => { await h.close(); });
const hook = (body: unknown) => h.call(null, 'POST', '/public/hooks/valueaqar', body, { 'x-value-key': key });
const changes = async (after = 0, limit?: number) => {
  const r = await h.call(null, 'GET', `/public/hooks/valueaqar/changes?after=${after}${limit ? `&limit=${limit}` : ''}`, undefined, { 'x-value-key': key });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body as { changes: any[]; more: boolean };
};
const lastId = async () => Number((await h.db.query(`SELECT coalesce(max(id), 0) AS n FROM partner_changes`)).rows[0].n);
let pid = ''; let inv1 = ''; let inv2 = '';

test('the change feed needs the key and starts empty', async () => {
  assert.equal((await h.call(null, 'GET', '/public/hooks/valueaqar/changes?after=0', undefined, { 'x-value-key': 'va_wrong' })).status, 401);
  assert.equal((await h.call(null, 'GET', '/public/hooks/valueaqar/changes?after=0')).status, 401);
  assert.deepEqual(await changes(), { changes: [], more: false });
});

test('a unit reserved on Value Aqar comes in on, marked «محجوزة على فاليو عقار», and can\'t be reserved here', async () => {
  assert.equal((await hook({ type: 'INSERT', table: 'mall_projects', record: { id: P, name: 'مول النخبة', developer: 'مطور النخبة', location: 'برج العرب' } })).status, 200);
  assert.equal((await hook({ type: 'INSERT', table: 'properties', record: { id: U1, project_id: P, code: 'VA-1', title: 'محل 1', area_m2: 40, price: 3000000, status: 'available' } })).status, 200);
  assert.equal((await hook({ type: 'INSERT', table: 'properties', record: { id: U2, project_id: P, code: 'VA-2', title: 'محل 2', area_m2: 50, price: 3500000, status: 'reserved' } })).status, 200);
  const pp = (await h.call(c.t.acc, 'GET', '/integrations')).body.projects.find((x: any) => x.externalId === P);
  const ad = await h.call(c.t.acc, 'POST', `/integrations/projects/${pp.id}/adopt`, { as: 'exclusive' });
  assert.equal(ad.status, 200, JSON.stringify(ad.body));
  pid = ad.body.projectId;
  const inv = (await h.call(c.t.owner, 'GET', `/exclusive/projects/${pid}/inventory`)).body.units;
  const a = inv.find((x: any) => x.unitNo === 'VA-1'), b = inv.find((x: any) => x.unitNo === 'VA-2');
  inv1 = a.id; inv2 = b.id;
  assert.deepEqual([a.state, a.active], ['free', true]);
  assert.deepEqual([b.state, b.stateAr, b.active, b.externalState], ['reserved', 'محجوزة على فاليو عقار', true, 'reserved']);
  assert.deepEqual((await changes()).changes, [], 'what Value Aqar sent (and the adoption) is never written back');
  const r = await h.call(c.t.e1, 'POST', '/exclusive/units', await asLead(h, c.ids.e1, { projectId: pid, inventoryId: inv2, clientName: 'عميل',
    clientPhone: '01055501299', unitPrice: 3500000, depositAmount: 50000 }));
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.equal(r.body.error.details?.reason ?? r.body.error.reason, 'unit_taken_on_valueaqar');
  // free again on Value Aqar → free here, still nothing written back
  assert.equal((await hook({ type: 'UPDATE', table: 'properties', record: { id: U2, project_id: P, code: 'VA-2', title: 'محل 2', area_m2: 50, price: 3500000, status: 'available' } })).status, 200);
  const b2 = (await h.call(c.t.owner, 'GET', `/exclusive/projects/${pid}/inventory`)).body.units.find((x: any) => x.id === inv2);
  assert.deepEqual([b2.state, b2.externalState], ['free', null]);
  assert.equal(await lastId(), 0);
});

test('an edit and a reservation / contract / cancellation here → the feed, once each, in order', async () => {
  const e = await h.call(c.t.owner, 'PATCH', `/exclusive/inventory/${inv1}`, { unitPrice: 3200000 });
  assert.equal(e.status, 200, JSON.stringify(e.body));
  const sales = c.ids.e1;
  const deal = (await h.db.query(`INSERT INTO ex_units (project_id, unit_no, client_name, unit_price, deposit_amount, sales_id, total_pct, contract_pct, sales_pct, manager_pct, inventory_id)
      VALUES ($1, 'VA-1', 'عميل الحجز', 3200000, 50000, $2, 5, 3, 0.2, 0.1, $3) RETURNING id`, [pid, sales, inv1])).rows[0].id;
  await h.db.query(`UPDATE ex_units SET status = 'reserved' WHERE id = $1`, [deal]);          // still «reserved»: not repeated
  await h.db.query(`UPDATE ex_units SET status = 'contracted', payment_type = 'cash', down_payment = 3200000, contracted_by = $2 WHERE id = $1`, [deal, c.ids.owner]);
  await h.db.query(`UPDATE ex_units SET status = 'cancelled' WHERE id = $1`, [deal]);
  const f = (await changes()).changes;
  assert.deepEqual(f.map((x) => [x.ref, x.kind, x.state]), [
    [`valueaqar:${U1}`, 'unit', null], [`valueaqar:${U1}`, 'unit', 'reserved'], [`valueaqar:${U1}`, 'unit', 'sold'], [`valueaqar:${U1}`, 'unit', 'available']]);
  assert.deepEqual(f[0].data, { price: 3200000 });
  assert.ok(f.every((x, i) => i === 0 || x.id > f[i - 1].id) && f.every((x) => typeof x.at === 'string'));
  // paging
  const p1 = await changes(0, 2);
  assert.equal(p1.changes.length, 2); assert.equal(p1.more, true);
  const p2 = await changes(p1.changes[1].id, 2);
  assert.equal(p2.changes.length, 2); assert.equal(p2.more, false);
  // switched off here → inactive there
  await h.call(c.t.owner, 'PATCH', `/exclusive/inventory/${inv2}`, { active: false });
  assert.deepEqual((await changes(f.at(-1).id)).changes.map((x) => [x.ref, x.state]), [[`valueaqar:${U2}`, 'inactive']]);
});

test('a unit added here to an adopted project → «new_unit»; when Value Aqar sends it back it is linked, not added twice', async () => {
  const from = await lastId();
  const iv = await h.call(c.t.owner, 'POST', `/exclusive/projects/${pid}/inventory`, { unitNo: 'Z-9', unitType: 'محل', floor: 'أرضي', areaM2: 30, unitPrice: 2000000 });
  assert.equal(iv.status, 201, JSON.stringify(iv.body));
  const n = (await changes(from)).changes;
  assert.equal(n.length, 1);
  assert.deepEqual([n[0].ref, n[0].kind, n[0].data.valunivo_id, n[0].data.unit_no, Number(n[0].data.price)], [`valueaqar:${P}`, 'new_unit', iv.body.unit.id, 'Z-9', 2000000]);
  // Value Aqar adds it (as «VA-3») and sends it with this id
  assert.equal((await hook({ type: 'INSERT', table: 'properties', record: { id: U3, project_id: P, code: 'VA-3', title: 'محل Z-9', area_m2: 30, price: 2000000, status: 'available', valunivo_id: iv.body.unit.id } })).status, 200);
  const rows = (await h.db.query(`SELECT id, external_ref FROM ex_inventory WHERE project_id = $1 ORDER BY unit_no`, [pid])).rows;
  assert.equal(rows.length, 3, 'linked, not a fourth unit');
  assert.equal(rows.find((x) => x.id === iv.body.unit.id).external_ref, `valueaqar:${U3}`);
  assert.equal(await lastId(), n[0].id, 'nothing written back');
});

test('the adopted project renamed here → the feed; renamed on Value Aqar → here, not written back', async () => {
  const from = await lastId();
  await h.db.query(`UPDATE commission_projects SET name = 'مول النخبة الجديد' WHERE id = $1`, [pid]);
  assert.deepEqual((await changes(from)).changes.map((x) => [x.ref, x.kind, x.data.name]), [[`valueaqar:${P}`, 'project', 'مول النخبة الجديد']]);
  const now = await lastId();
  assert.equal((await hook({ type: 'UPDATE', table: 'mall_projects', record: { id: P, name: 'مول النخبة بلازا', developer: 'مطور النخبة' } })).status, 200);
  assert.equal((await h.db.query(`SELECT name FROM commission_projects WHERE id = $1`, [pid])).rows[0].name, 'مول النخبة بلازا');
  assert.equal(await lastId(), now);
});

test('an imported listing follows Value Aqar (edits, reserved there) and its withdrawal here goes to the feed', async () => {
  assert.equal((await hook({ type: 'INSERT', table: 'properties', record: { id: L1, code: 'VA-50', purpose: 'بيع', title: 'شقة للبيع', price: 1500000, area_m2: 110, city: 'برج العرب', status: 'available' } })).status, 200);
  const im = await h.call(c.t.acc, 'POST', `/integrations/listings/${L1}/import`, { kind: 'resale', title: 'شقة 110 متر — مراجعة', finishing: 'full' });
  assert.ok([200, 201].includes(im.status), JSON.stringify(im.body));
  const lid = im.body.listing.id;
  const from = await lastId();
  // Value Aqar: a new price, reserved there; the title it didn't change keeps the office's edit
  assert.equal((await hook({ type: 'UPDATE', table: 'properties', record: { id: L1, code: 'VA-50', purpose: 'بيع', title: 'شقة للبيع', price: 1400000, area_m2: 110, city: 'برج العرب', status: 'reserved' } })).status, 200);
  let l = (await h.db.query(`SELECT title, price_egp, external_state, status FROM brokerage_listings WHERE id = $1`, [lid])).rows[0];
  assert.deepEqual([l.title, Number(l.price_egp), l.external_state, l.status], ['شقة 110 متر — مراجعة', 1400000, 'reserved', 'available']);
  const shown = (await h.call(c.t.owner, 'GET', '/brokerage/listings')).body.listings.find((x: any) => x.id === lid);
  assert.deepEqual([shown.externalStateAr, shown.can.sell], ['محجوز على فاليو عقار', false]);
  assert.equal(await lastId(), from, 'nothing written back');
  // free there again; then the office withdraws it → the feed
  await hook({ type: 'UPDATE', table: 'properties', record: { id: L1, code: 'VA-50', purpose: 'بيع', title: 'شقة للبيع', price: 1400000, area_m2: 110, status: 'available' } });
  l = (await h.db.query(`SELECT external_state FROM brokerage_listings WHERE id = $1`, [lid])).rows[0];
  assert.equal(l.external_state, null);
  const w = await h.call(c.t.owner, 'POST', `/brokerage/listings/${lid}/withdraw`, {});
  assert.equal(w.status, 200, JSON.stringify(w.body));
  assert.deepEqual((await changes(from)).changes.map((x) => [x.ref, x.kind, x.state]), [[`valueaqar:${L1}`, 'listing', 'withdrawn']]);
});

test('the link switched off → the feed answers nothing', async () => {
  await h.db.query(`UPDATE integrations SET active = false WHERE source = 'valueaqar'`);
  assert.deepEqual(await changes(), { changes: [], more: false });
  await h.db.query(`UPDATE integrations SET active = true WHERE source = 'valueaqar'`);
});
