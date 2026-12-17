import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { harness, cast, type Harness } from './helpers.ts';

/** Owner requests 2026-12-17 (134): a lead is about a project OR a listed property (إعادة بيع / إيجار) */
let h: Harness; let c: Awaited<ReturnType<typeof cast>>;

before(async () => { h = await harness('2026-12-17T08:00:00Z'); c = await cast(h); });
after(async () => { await h.close(); });

const listing = (o: Record<string, unknown> = {}) => ({ kind: 'resale', title: 'شقة', address: 'التجمع الخامس', area: 120,
  price: 2_500_000, finishing: 'super_lux', description: 'دور تالت', ownerName: 'صاحب الشقة', ownerPhone: '01000000000', ...o });

test('134: a lead on a resale / rental property instead of a project; a project drops it and back', async () => {
  const resale = await h.call(c.t.e1, 'POST', '/brokerage/listings', listing({ clientRef: randomUUID() }));
  assert.equal(resale.status, 201, JSON.stringify(resale.body));
  const rental = await h.call(c.t.e1, 'POST', '/brokerage/listings', listing({ kind: 'rental', title: 'محل', clientRef: randomUUID() }));
  assert.equal(rental.status, 201, JSON.stringify(rental.body));
  const meta = (await h.call(c.t.owner, 'GET', '/leads/meta')).body;
  const shown = meta.listings.filter((x: any) => [resale.body.listing.id, rental.body.listing.id].includes(x.id));
  assert.deepEqual(shown.map((x: any) => x.kind).sort(), ['rental', 'resale']);
  assert.match(shown.find((x: any) => x.kind === 'resale').name, /شقة — التجمع الخامس/);

  // no project, a property: added
  const l = await h.call(c.t.owner, 'POST', '/leads', { fullName: 'عميل إعادة بيع', phone: '01077770134', listingId: resale.body.listing.id, assignees: [c.ids.e1] });
  assert.equal(l.status, 201, JSON.stringify(l.body));
  const id = l.body.lead.id;
  let got = (await h.call(c.t.owner, 'GET', `/leads/${id}`)).body.lead;
  assert.deepEqual([got.project, got.projectPending, got.listing?.kind, got.listing?.name], [null, false, 'resale', 'شقة']);

  // to the rental: the property changes
  assert.equal((await h.call(c.t.owner, 'PATCH', `/leads/${id}`, { listingId: rental.body.listing.id })).status, 200);
  got = (await h.call(c.t.owner, 'GET', `/leads/${id}`)).body.lead;
  assert.deepEqual([got.listing?.kind, got.listing?.name], ['rental', 'محل']);

  // a project: the property goes
  const pid = (await h.call(c.t.owner, 'POST', '/exclusive/projects', { name: 'مشروع 134', ownerName: 'مالك', ownerPhone: '0100' })).body.project.id;
  assert.equal((await h.call(c.t.owner, 'PATCH', `/leads/${id}`, { projectId: pid })).status, 200);
  got = (await h.call(c.t.owner, 'GET', `/leads/${id}`)).body.lead;
  assert.deepEqual([got.project?.id, got.listing], [pid, null]);

  // back to a property: the project goes
  assert.equal((await h.call(c.t.owner, 'PATCH', `/leads/${id}`, { listingId: resale.body.listing.id })).status, 200);
  got = (await h.call(c.t.owner, 'GET', `/leads/${id}`)).body.lead;
  assert.deepEqual([got.project, got.listing?.id], [null, resale.body.listing.id]);

  // «هيتحدد بعد المكالمة»: no property either
  assert.equal((await h.call(c.t.owner, 'PATCH', `/leads/${id}`, { projectLater: true })).status, 200);
  got = (await h.call(c.t.owner, 'GET', `/leads/${id}`)).body.lead;
  assert.deepEqual([got.project, got.projectPending, got.listing], [null, true, null]);

  // a property that is not there: refused; no project and no property: refused
  assert.equal((await h.call(c.t.owner, 'POST', '/leads', { fullName: 'غلط', phone: '01077770135', listingId: randomUUID() })).status, 400);
  assert.equal((await h.call(c.t.owner, 'POST', '/leads', { fullName: 'غلط', phone: '01077770136' })).status, 400);
});
