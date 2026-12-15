import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { harness, cast, type Harness } from './helpers.ts';
import { vaFinishingOf, vaKindOf, vaListingDraft, vaPhotoUrls } from '../src/modules/integrations.ts';

/**
 * 112 (owner, 2026-12-09): a Value Aqar property → «إعادة بيع» / «إيجار» with its details, once per Value Aqar id; a
 * salesperson linked to his Value Aqar account gets the properties he posted there; a project comes with all its units.
 */
let h: Harness; let c: Awaited<ReturnType<typeof cast>>; let key: string;
before(async () => {
  h = await harness('2026-12-09T08:00:00Z', { preRelease: true }); c = await cast(h);
  await h.db.query(`UPDATE employees SET position_key = 'admin_officer' WHERE id = $1`, [c.ids.acc]);
  key = (await h.call(c.t.acc, 'POST', '/integrations/valueaqar/key', {})).body.key;
  const sql = (f: string) => readFileSync(new URL(`../../db/migrations/${f}`, import.meta.url), 'utf8');
  // before 112: the import answers «needs the database update», nothing else changes
  assert.equal((await h.call(c.t.acc, 'GET', '/integrations')).body.vaImport, false);
  for (const f of ['087_brokerage_deals.sql', '088_brokerage_listings.sql']) await h.db.tx(async (q) => { await q.query(sql(f)); });
  assert.equal((await h.call(c.t.acc, 'PUT', '/integrations/valueaqar/agents', { externalId: 'x', employeeId: null })).status, 409);
  await h.db.tx(async (q) => { await q.query(sql('112_valueaqar_listings_agents.sql')); });
  await h.db.tx(async (q) => { await q.query(sql('112_valueaqar_listings_agents.sql')); });   // safe to re-run
});
after(async () => { await h.close(); });
const hook = (body: unknown) => h.call(null, 'POST', '/public/hooks/valueaqar', body, { 'x-value-key': key });

test('reading Value Aqar\'s data: kind, finishing, draft, photo addresses', () => {
  // 2026-12-14: «skeleton» is red brick (no finishing); a plot of land has none
  assert.equal(vaFinishingOf({ finishing: 'skeleton' }), 'none');
  assert.equal(vaFinishingOf({ type: 'أرض' }), 'none');
  assert.equal(vaFinishingOf({ type: 'شقة' }), '', 'an apartment without a finishing still asks a person');
  assert.equal(vaKindOf({ listing_type: 'rent' }), 'rental');
  assert.equal(vaKindOf({ purpose: 'للإيجار' }), 'rental');
  assert.equal(vaKindOf({ offer_type: 'resale' }), 'resale');
  assert.equal(vaKindOf({ listing_type: 'rent' }, 'p1'), 'project_unit');
  assert.equal(vaKindOf({}), '');
  assert.equal(vaFinishingOf({ finishing: 'Super Lux' }), 'super_lux');
  assert.equal(vaFinishingOf({ finishing: 'نص تشطيب' }), 'semi');
  assert.equal(vaFinishingOf({ finishing: 'الترا سوبر لوكس' }), 'ultra_super_lux');
  assert.equal(vaFinishingOf({ finishing: 'fully finished' }), 'full');
  const d = vaListingDraft({ title: 'شقة 3 غرف', city: 'القاهرة الجديدة', district: 'التجمع الخامس', monthly_rent: '25,000', area: '150 م', bedrooms: 3, code: 'VA-77' }, 'x1', 'rental');
  assert.equal(d.price, 25000);
  assert.equal(d.area, 150);
  assert.equal(d.code, 'VA-77');
  assert.match(d.address, /التجمع الخامس/);
  assert.match(d.description, /الغرف: 3/);
  assert.deepEqual(vaPhotoUrls({ images: ['https://cdn.valueaqar.com/a.jpg', 'http://x.com/b.jpg', 'https://127.0.0.1/c.jpg', { url: 'https://cdn.valueaqar.com/d.png' }] }),
    ['https://cdn.valueaqar.com/a.jpg', 'https://cdn.valueaqar.com/d.png']);
});

test('a Value Aqar rental → «إيجار» under the linked salesperson; again → the same listing; removed there → withdrawn', async () => {
  // a rental and a resale posted on Value Aqar by account «agent-7»
  assert.equal((await hook({ type: 'INSERT', table: 'properties', record: { id: 'r1', code: 'VA-R1', listing_type: 'rent', title: 'شقة للإيجار',
    district: 'التجمع', city: 'القاهرة', monthly_rent: '20000', area: '130', finishing: 'super lux', bedrooms: 3, agent_id: 'agent-7', agent_name: 'أحمد على فاليو' } })).status, 200);
  assert.equal((await hook({ type: 'INSERT', table: 'properties', record: { id: 's1', listing_type: 'resale', title: 'فيلا للبيع', city: 'الشيخ زايد',
    price: '9,500,000', area: '400', agent_id: 'agent-7' } })).status, 200);
  // a unit of a project is not offered here (the project is adopted with all its units)
  assert.equal((await hook({ type: 'INSERT', table: 'units', record: { id: 'pu1', project_id: 'p1', unit_number: 'A-1', area: '100', price: '1000000' } })).status, 200);

  assert.equal((await h.call(c.t.e1, 'GET', '/integrations')).status, 403);
  const g = (await h.call(c.t.acc, 'GET', '/integrations')).body;
  assert.equal(g.vaImport, true);
  assert.deepEqual(g.listings.map((x: any) => x.externalId).sort(), ['r1', 's1']);
  const r1 = g.listings.find((x: any) => x.externalId === 'r1');
  assert.equal(r1.kind, 'rental');
  assert.equal(r1.code, 'VA-R1');
  assert.equal(r1.draft.finishing, 'super_lux');
  assert.equal(r1.agent.id, 'agent-7');
  assert.equal(r1.agent.employee, null);
  assert.deepEqual(g.agents.map((x: any) => [x.externalId, x.properties]), [['agent-7', 2]]);

  // link «agent-7» to موظف ١ (a salesperson may not)
  assert.equal((await h.call(c.t.e1, 'PUT', '/integrations/valueaqar/agents', { externalId: 'agent-7', employeeId: c.ids.e1 })).status, 403);
  const link = await h.call(c.t.acc, 'PUT', '/integrations/valueaqar/agents', { externalId: 'agent-7', employeeId: c.ids.e1 });
  assert.equal(link.status, 200);
  // owner 2026-12-14: his waiting properties come in by themselves — the rental; the resale has no finishing (stays for a person)
  assert.equal(link.body.imported, 1, JSON.stringify(link.body));
  assert.equal((await h.call(c.t.acc, 'GET', '/integrations')).body.agents[0].employee.id, c.ids.e1);

  // a project unit cannot be imported on its own; the kind is required
  assert.equal((await h.call(c.t.acc, 'POST', '/integrations/listings/pu1/import', { kind: 'rental' })).status, 400, 'a unit of a project comes with its project');
  assert.equal((await h.call(c.t.acc, 'POST', '/integrations/listings/r1/import', {})).status, 400);
  assert.equal((await h.call(c.t.e1, 'POST', '/integrations/listings/r1/import', { kind: 'rental' })).status, 403);

  const l = (await h.db.query(`SELECT * FROM brokerage_listings WHERE external_ref = 'valueaqar:r1'`)).rows[0];
  const imp = { body: { listing: { id: l.id } } };
  assert.equal(l.listed_by, c.ids.e1, 'under the salesperson linked to the Value Aqar account');
  assert.equal((await h.db.query(`SELECT count(*)::int n FROM audit_log WHERE action = 'integration.listing_auto_import' AND entity_id = $1`, [l.id])).rows[0].n, 1);
  assert.equal(l.kind, 'rental');
  assert.equal(Number(l.price_egp), 20000);
  assert.equal(Number(l.area_m2), 130);
  assert.equal(l.finishing, 'super_lux');
  assert.equal(l.external_ref, 'valueaqar:r1');
  assert.match(l.description, /الكود على فاليو عقار: VA-R1/);

  // again (with a corrected price): the same listing, never a second one
  const again = await h.call(c.t.acc, 'POST', '/integrations/listings/r1/import', { kind: 'rental', price: 21000 });
  assert.equal(again.status, 200);
  assert.equal(again.body.duplicate, true);
  assert.equal(again.body.listing.id, imp.body.listing.id);
  assert.equal((await h.db.query(`SELECT count(*)::int n FROM brokerage_listings WHERE external_ref = 'valueaqar:r1'`)).rows[0].n, 1);
  assert.equal(Number((await h.db.query(`SELECT price_egp FROM brokerage_listings WHERE id = $1`, [imp.body.listing.id])).rows[0].price_egp), 21000);
  const g2 = (await h.call(c.t.acc, 'GET', '/integrations')).body.listings.find((x: any) => x.externalId === 'r1');
  assert.equal(g2.imported.id, imp.body.listing.id);

  // the resale without a finishing: the person must say it
  const s0 = await h.call(c.t.acc, 'POST', '/integrations/listings/s1/import', { kind: 'resale' });
  assert.equal(s0.status, 400);
  const s1 = await h.call(c.t.acc, 'POST', '/integrations/listings/s1/import', { kind: 'resale', finishing: 'full', listedBy: c.ids.e2 });
  assert.equal(s1.status, 201, JSON.stringify(s1.body));
  assert.equal(s1.body.listedBy, c.ids.e2, 'the one chosen here');

  // removed on Value Aqar → withdrawn here (still offered only)
  assert.equal((await hook({ type: 'DELETE', table: 'properties', old_record: { id: 'r1' } })).status, 200);
  assert.equal((await h.db.query(`SELECT status FROM brokerage_listings WHERE id = $1`, [imp.body.listing.id])).rows[0].status, 'withdrawn');

  // one account per person: linking موظف ١ to another account replaces the first
  assert.equal((await h.call(c.t.acc, 'PUT', '/integrations/valueaqar/agents', { externalId: 'agent-9', employeeId: c.ids.e1 })).status, 200);
  const links = (await h.db.query(`SELECT external_id FROM partner_agent_links WHERE employee_id = $1`, [c.ids.e1])).rows;
  assert.deepEqual(links.map((x) => x.external_id), ['agent-9']);
  assert.equal((await h.call(c.t.acc, 'PUT', '/integrations/valueaqar/agents', { externalId: 'agent-9', employeeId: null })).status, 200);
  assert.equal((await h.db.query(`SELECT count(*)::int n FROM partner_agent_links WHERE employee_id IS NOT NULL`)).rows[0].n, 0, 'unlinked');
  assert.ok((await h.call(c.t.acc, 'GET', '/integrations')).body.agents.every((x: any) => x.employee === null));
});

