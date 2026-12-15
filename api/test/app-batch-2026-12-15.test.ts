import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { harness, cast, type Harness } from './helpers.ts';

/** Owner requests 2026-12-15 (130): a campaign on more than one channel; «مردّش» needs no comment */
let h: Harness; let c: Awaited<ReturnType<typeof cast>>;

before(async () => { h = await harness('2026-12-15T08:00:00Z'); c = await cast(h); });
after(async () => { await h.close(); });

test('a campaign on two channels: both listed, the first is its channel; a single channelId still works', async () => {
  const chs = (await h.call(c.t.owner, 'GET', '/leads/meta')).body.channels.map((x: any) => x.id);
  assert.ok(chs.length >= 2, 'two channels seeded');
  const cp = await h.call(c.t.owner, 'POST', '/leads/campaigns', { name: 'حملة قناتين', channelIds: [chs[1], chs[0], chs[1]] });
  assert.equal(cp.status, 201, JSON.stringify(cp.body));
  const meta = (await h.call(c.t.owner, 'GET', '/leads/meta')).body.campaigns.find((x: any) => x.id === cp.body.campaign.id);
  assert.deepEqual([meta.channelId, meta.channelIds], [chs[1], [chs[1], chs[0]]]);
  const st = (await h.call(c.t.owner, 'GET', '/leads/config')).body.campaigns.find((x: any) => x.id === cp.body.campaign.id);
  assert.equal(st.channelName.split('، ').length, 2, st.channelName);
  // back to one channel with the older field
  assert.equal((await h.call(c.t.owner, 'PATCH', `/leads/campaigns/${cp.body.campaign.id}`, { channelId: chs[0] })).status, 200);
  const m2 = (await h.call(c.t.owner, 'GET', '/leads/meta')).body.campaigns.find((x: any) => x.id === cp.body.campaign.id);
  assert.deepEqual(m2.channelIds, [chs[0]]);
  assert.equal((await h.call(c.t.owner, 'POST', '/leads/campaigns', { name: 'غلط', channelIds: ['not-a-channel'] })).status, 400);
});

test('«مردّش» needs no comment; «ردّ» still does', async () => {
  const l = await h.call(c.t.owner, 'POST', '/leads', { fullName: 'عميل مردش', phone: '01077778888', projectLater: true, assignees: [c.ids.e1] });
  assert.ok([200, 201].includes(l.status), JSON.stringify(l.body));
  const id = l.body.lead?.id ?? l.body.id;
  const na = await h.call(c.t.e1, 'POST', `/leads/${id}/actions`, { stage: 'no_answer', answered: false, nextAt: '2026-12-15T12:00:00Z' });
  assert.equal(na.status, 201, JSON.stringify(na.body));
  const back = await h.call(c.t.e1, 'GET', `/leads/${id}`);
  assert.equal(back.body.lead.lastComment, 'مردّش');
  const ans = await h.call(c.t.e1, 'POST', `/leads/${id}/actions`, { stage: 'following', answered: true, nextAt: '2026-12-15T12:00:00Z' });
  assert.equal(ans.status, 400, 'a call answered has its comment');
});
