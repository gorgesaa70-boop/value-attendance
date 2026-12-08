import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { harness, cast, type Harness } from './helpers.ts';

/**
 * Value Aqar (owner request 2026-12-08):
 *  - the same number again → no second lead: a comment with the new details on the lead it has, its salesman told;
 *  - the managers are told about every Value Aqar lead (new or repeated);
 *  - Value Aqar's WhatsApp messages land in the lead's «واتساب» tab (a client who never wrote before → a new lead).
 */
let h: Harness; let c: Awaited<ReturnType<typeof cast>>; let key: string;
before(async () => {
  h = await harness('2026-12-08T08:00:00Z'); c = await cast(h);
  key = (await h.call(c.t.owner, 'POST', '/integrations/valueaqar/key', {})).body.key;
  assert.equal((await h.call(c.t.owner, 'PUT', '/integrations/routes', { target: 'default', mode: 'one', assignees: [c.ids.e1] })).status, 200);
});
after(async () => { await h.close(); });

const hook = (body: unknown) => h.call(null, 'POST', '/public/hooks/valueaqar', body, { 'x-value-key': key });
const lead = (record: Record<string, unknown>) => hook({ type: 'INSERT', table: 'leads', schema: 'public', record, old_record: null });
const wa = (record: Record<string, unknown>, type = 'INSERT') => hook({ type, table: 'wa_messages', schema: 'public', record });
const notes = async (type: string, entity: string) =>
  (await h.db.query(`SELECT recipient_id, title, body FROM notifications WHERE type = $1 AND entity_id = $2`, [type, entity])).rows;
const later = (ms: number) => { h.now.value = new Date(h.now.value.getTime() + ms); };

test('a new lead: delivered by the rule; the managers are told who has it (the salesman is told once, as before)', async () => {
  const r = await lead({ id: 'va-1', name: 'عميل جديد', phone: '01012345678', details: 'شراء — شقة — برج العرب', kind: 'request' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.duplicate, false);
  const l = (await h.db.query(`SELECT * FROM leads WHERE id = $1`, [r.body.lead])).rows[0];
  assert.equal(l.assigned_to, c.ids.e1);
  const told = await notes('valueaqar_lead', l.id);
  const to = new Set(told.map((x) => x.recipient_id));
  for (const m of [c.ids.owner, c.ids.sm1, c.ids.sm2]) assert.ok(to.has(m), 'owner + sales managers');
  assert.ok(!to.has(c.ids.e1) && !to.has(c.ids.e2), 'not the salesmen');
  assert.match(told[0].title, /عميل جديد/);
  assert.equal(told[0].body, 'مع موظف ١');
  assert.equal((await notes('lead_assigned', l.id)).length, 1);
});

test('the same number again: a comment on the same lead (stage untouched), its salesman + the managers told; a resend once', async () => {
  const first = (await h.db.query(`SELECT * FROM leads WHERE phone_norm = '01012345678'`)).rows;
  assert.equal(first.length, 1);
  await h.db.query(`UPDATE leads SET stage = 'interested' WHERE id = $1`, [first[0].id]);
  later(2 * 24 * 3600_000);
  const again = { id: 'va-2', name: 'عميل جديد', phone: '+20 10 1234 5678', details: 'صاحب عقار عايز يعرض: شقة 120م', kind: 'listing' };
  const r = await lead(again);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.duplicate, true);
  assert.equal(r.body.lead, first[0].id);
  assert.equal((await h.db.query(`SELECT count(*)::int AS n FROM leads WHERE phone_norm = '01012345678'`)).rows[0].n, 1, 'no second lead');
  const acts = (await h.db.query(`SELECT * FROM lead_actions WHERE lead_id = $1`, [first[0].id])).rows;
  assert.equal(acts.length, 1);
  assert.match(acts[0].comment, /^طلب جديد من فاليو عقار: صاحب عقار عايز يعرض: شقة 120م/);
  assert.equal(acts[0].auto, true);
  assert.equal(acts[0].by_id, null);
  const after = (await h.db.query(`SELECT * FROM leads WHERE id = $1`, [first[0].id])).rows[0];
  assert.equal(after.stage, 'interested', 'stage untouched');
  assert.equal(after.assigned_to, c.ids.e1);
  assert.match(after.last_comment, /صاحب عقار/);
  const sales = await notes('lead_repeat', first[0].id);
  assert.deepEqual(sales.map((x) => x.recipient_id), [c.ids.e1]);
  const mgr = (await notes('valueaqar_lead', first[0].id)).filter((x) => /متكرر/.test(x.title));
  assert.ok(mgr.some((x) => x.recipient_id === c.ids.owner), 'the managers hear about the repeat too');
  // the same form sent twice → one comment
  later(60_000);
  assert.equal((await lead({ ...again, id: 'va-3' })).body.repeat, 'same');
  assert.equal((await h.db.query(`SELECT count(*)::int AS n FROM lead_actions WHERE lead_id = $1`, [first[0].id])).rows[0].n, 1);
  // a lead's own changes on Value Aqar are not sent as new requests
  assert.equal((await hook({ type: 'UPDATE', table: 'leads', record: again })).body.skipped, 'update');
});

test('WhatsApp: the client\'s messages and our replies land in the lead\'s «واتساب» tab, once each; the salesman rings once per 10 minutes', async () => {
  const l = (await h.db.query(`SELECT * FROM leads WHERE phone_norm = '01012345678'`)).rows[0];
  const m1 = await wa({ id: 'w1', phone: '201012345678', name: 'عميل جديد', direction: 'in', sender: 'customer', body: 'السلام عليكم، الشقة لسه متاحة؟', wa_message_id: 'wamid.1' });
  assert.equal(m1.status, 200, JSON.stringify(m1.body));
  assert.equal(m1.body.lead, l.id);
  assert.equal(m1.body.created, false);
  await wa({ id: 'w1', phone: '201012345678', direction: 'in', sender: 'customer', body: 'السلام عليكم، الشقة لسه متاحة؟', wa_message_id: 'wamid.1' });
  await wa({ id: 'w2', phone: '201012345678', direction: 'out', sender: 'bot', body: 'أهلاً بيك! أيوه متاحة', wa_message_id: 'wamid.2' });
  await wa({ id: 'w3', phone: '201012345678', direction: 'in', sender: 'customer', body: 'تمام، ممكن معاد معاينة؟', wa_message_id: 'wamid.3' });
  await wa({ id: 'w4', phone: '201012345678', direction: 'out', sender: 'owner', body: 'رسالة صاحب الإعلان', wa_message_id: 'wamid.4' });
  await wa({ id: 'w1', phone: '201012345678', direction: 'in', body: 'x', wa_message_id: 'wamid.1', status: 'read' }, 'UPDATE');
  const tab = await h.call(c.t.e1, 'GET', `/leads/${l.id}/whatsapp`);
  assert.equal(tab.status, 200);
  assert.deepEqual(tab.body.messages.map((x: any) => [x.direction, x.body, x.by]), [
    ['in', 'السلام عليكم، الشقة لسه متاحة؟', null],
    ['out', 'أهلاً بيك! أيوه متاحة', 'بوت فاليو عقار'],
    ['in', 'تمام، ممكن معاد معاينة؟', null],
  ], 'each message once; the listing owner\'s chat stays on Value Aqar');
  assert.ok(tab.body.messages.every((x: any) => x.source === 'valueaqar'));
  assert.equal((await notes('lead_whatsapp_in', l.id)).length, 1, 'two messages in a row → one ring');
  later(11 * 60_000);
  await wa({ phone: '201012345678', direction: 'in', sender: 'customer', body: 'مستني ردك', wa_message_id: 'wamid.5' });
  assert.equal((await notes('lead_whatsapp_in', l.id)).length, 2);
  // the salesman still logs his own messages the usual way, next to them
  assert.equal((await h.call(c.t.e1, 'POST', `/leads/${l.id}/whatsapp`, { direction: 'in', body: 'رد لزقته بإيدي' })).status, 201);
});

test('WhatsApp from a client with no lead: a new lead by the rule, the message inside it, the managers told; our message to a stranger is not a lead', async () => {
  const r = await wa({ phone: '201099887766', name: 'أحمد', direction: 'in', sender: 'customer', body: 'عايز محل في المول', wa_message_id: 'wamid.20' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.created, true);
  const l = (await h.db.query(`SELECT l.*, ch.name AS ch FROM leads l LEFT JOIN lead_channels ch ON ch.id = l.channel_id WHERE l.id = $1`, [r.body.lead])).rows[0];
  assert.equal(l.full_name, 'أحمد');
  assert.equal(l.ch, 'فاليو عقار');
  assert.equal(l.assigned_to, c.ids.e1);
  assert.match(l.notes, /عايز محل في المول/);
  assert.equal((await h.db.query(`SELECT count(*)::int AS n FROM lead_whatsapp WHERE lead_id = $1`, [l.id])).rows[0].n, 1);
  assert.ok((await notes('valueaqar_lead', l.id)).some((x) => x.recipient_id === c.ids.owner));
  // the same client's lead row arrives from Value Aqar a moment later: a comment, and the managers are not told twice
  const told = (await notes('valueaqar_lead', l.id)).length;
  const r2 = await lead({ id: 'va-9', name: 'أحمد', phone: '01099887766', details: 'استفسار من واتساب', kind: 'inquiry' });
  assert.equal(r2.body.lead, l.id);
  assert.equal((await notes('valueaqar_lead', l.id)).length, told);
  const s = await wa({ phone: '201055500000', direction: 'out', sender: 'staff', body: 'أهلاً', wa_message_id: 'wamid.21' });
  assert.equal(s.body.skipped, 'no lead');
  assert.equal((await h.db.query(`SELECT count(*)::int AS n FROM leads WHERE phone_norm = '01055500000'`)).rows[0].n, 0);
});

test('a lead and its first WhatsApp message at the same moment: one lead', async () => {
  const [a, b] = await Promise.all([
    lead({ id: 'va-20', name: 'سارة', phone: '01133344455', details: 'استفسار', kind: 'inquiry' }),
    wa({ phone: '201133344455', name: 'سارة', direction: 'in', sender: 'customer', body: 'مرحبا', wa_message_id: 'wamid.30' }),
  ]);
  assert.equal(a.status, 200, JSON.stringify(a.body));
  assert.equal(b.status, 200, JSON.stringify(b.body));
  assert.equal((await h.db.query(`SELECT count(*)::int AS n FROM leads WHERE phone_norm = '01133344455'`)).rows[0].n, 1);
  assert.equal(a.body.lead, b.body.lead);
});
