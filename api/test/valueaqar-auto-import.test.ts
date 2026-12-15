import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { harness, cast, type Harness } from './helpers.ts';

/**
 * Owner 2026-12-14: Value Aqar's resale / rental properties posted by an account linked to an active salesperson come in
 * by themselves (when they arrive, and when the account is linked); any other waits for a person. Current schema, so it
 * runs on one database and under the 4-database split (TEST_SPLIT=1).
 */
let h: Harness; let c: Awaited<ReturnType<typeof cast>>; let key: string;
before(async () => {
  h = await harness('2026-12-14T10:00:00Z'); c = await cast(h);
  await h.db.query(`UPDATE employees SET position_key = 'admin_officer' WHERE id = $1`, [c.ids.acc]);
  key = (await h.call(c.t.acc, 'POST', '/integrations/valueaqar/key', {})).body.key;
});
after(async () => { await h.close(); });
const hook = (body: unknown) => h.call(null, 'POST', '/public/hooks/valueaqar', body, { 'x-value-key': key });

test('linking an account brings in its waiting properties', async () => {
  assert.equal((await hook({ type: 'INSERT', table: 'properties', record: { id: 'w1', city: 'القاهرة', listing_type: 'resale', title: 'شقة للبيع',
    price: '2000000', area: '120', finishing: 'full', agent_id: 'agent-4' } })).status, 200);
  assert.equal((await h.call(c.t.acc, 'GET', '/integrations')).body.listings.find((x: any) => x.externalId === 'w1').imported, null, 'not linked yet: waits');
  const link = await h.call(c.t.acc, 'PUT', '/integrations/valueaqar/agents', { externalId: 'agent-4', employeeId: c.ids.e1 });
  assert.equal(link.status, 200, JSON.stringify(link.body));
  assert.equal(link.body.imported, 1);
  const l = (await h.db.query(`SELECT listed_by, kind FROM brokerage_listings WHERE external_ref = 'valueaqar:w1'`)).rows[0];
  assert.deepEqual(l, { listed_by: c.ids.e1, kind: 'resale' });
});

test('owner 2026-12-14: a property arriving from a linked account comes in by itself; unlinked or of unknown kind it waits', async () => {
  assert.equal((await h.call(c.t.acc, 'PUT', '/integrations/valueaqar/agents', { externalId: 'agent-5', employeeId: c.ids.e2 })).status, 200);
  const one = (id: string) => h.db.query(`SELECT listed_by, kind FROM brokerage_listings WHERE external_ref = $1`, [`valueaqar:${id}`]).then((r) => r.rows[0]);
  const r5 = await hook({ type: 'INSERT', table: 'properties', record: { id: 'r5', city: 'القاهرة', listing_type: 'rent', title: 'شقة', monthly_rent: '15000', area: '90',
    finishing: 'full', agent_id: 'agent-5' } });
  assert.equal(r5.status, 200);
  assert.equal(r5.body.autoImported, 1);
  assert.deepEqual(await one('r5'), { listed_by: c.ids.e2, kind: 'rental' }, 'listed under the linked salesperson');
  assert.equal((await hook({ type: 'INSERT', table: 'properties', record: { id: 'r6', city: 'القاهرة', listing_type: 'rent', title: 'شقة', monthly_rent: '9000', area: '80',
    finishing: 'full', agent_id: 'agent-6' } })).status, 200);
  assert.equal(await one('r6'), undefined, 'no linked account: waits in «العقارات الواردة»');
  assert.equal((await hook({ type: 'INSERT', table: 'properties', record: { id: 'r7', city: 'القاهرة', title: 'عقار', price: '1000000', area: '80', finishing: 'full', agent_id: 'agent-5' } })).status, 200);
  assert.equal(await one('r7'), undefined, 'Value Aqar does not say sale or rent: a person decides');
  // an update of an imported one changes the same listing, never a second
  assert.equal((await hook({ type: 'UPDATE', table: 'properties', record: { id: 'r5', city: 'القاهرة', listing_type: 'rent', title: 'شقة', monthly_rent: '16000', area: '90',
    finishing: 'full', agent_id: 'agent-5' } })).status, 200);
  assert.equal((await h.db.query(`SELECT count(*)::int n FROM brokerage_listings WHERE external_ref = 'valueaqar:r5'`)).rows[0].n, 1);
  // a salesperson who left: nothing comes in under him
  await h.db.query(`UPDATE employees SET status = 'inactive' WHERE id = $1`, [c.ids.e2]);
  try {
    assert.equal((await hook({ type: 'INSERT', table: 'properties', record: { id: 'r8', city: 'القاهرة', listing_type: 'rent', title: 'شقة', monthly_rent: '9000', area: '80',
      finishing: 'full', agent_id: 'agent-5' } })).status, 200);
    assert.equal(await one('r8'), undefined);
  } finally { await h.db.query(`UPDATE employees SET status = 'active' WHERE id = $1`, [c.ids.e2]); }
});
