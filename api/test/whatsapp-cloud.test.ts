import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { cast, harness, type Harness } from './helpers.ts';
import { fillWelcome, firstName, platformOf, readMessage, runWhatsApp } from '../src/modules/whatsapp.ts';

/** WhatsApp Cloud API → leads (132). Meta is replaced by a fake fetch; nothing here reaches the network. */
let h: Harness; let c: Awaited<ReturnType<typeof cast>>;
const SECRET = 'wa-app-secret', VERIFY = 'wa-verify-token';
const A = '111111111111', B = '222222222222', WABA = '333333333333', META_CAMPAIGN = '9000000000001', AD = '7000000000001';
const realFetch = globalThis.fetch;
const files = new Map<string, { mime: string; bytes: Buffer; down?: boolean }>();
const sent: any[] = [];
let campaign = '', project = '', numberA = '', refuse = 0;

const reply = (x: unknown, status = 200) => new Response(JSON.stringify(x), { status, headers: { 'content-type': 'application/json' } });
before(async () => {
  Object.assign(process.env, { WHATSAPP_APP_SECRET: SECRET, WHATSAPP_VERIFY_TOKEN: VERIFY, SECRETS_KEY: Buffer.alloc(32, 7).toString('base64') });
  h = await harness('2026-12-16T09:00:00Z'); c = await cast(h);
  globalThis.fetch = (async (url: any, init?: any) => {
    const u = new URL(String(url));
    if (u.hostname === 'lookaside.fbsbx.com') {
      assert.equal(init.headers.authorization, 'Bearer token-a');
      const f = files.get(u.pathname.slice(1))!;
      return f.down ? new Response('', { status: 500 }) : new Response(new Uint8Array(f.bytes));
    }
    if (u.hostname !== 'graph.facebook.com') return realFetch(url, init);
    const id = u.pathname.split('/')[2];
    if (u.pathname.endsWith('/messages') && refuse) return reply({ error: { message: 'Re-engagement message', code: refuse } }, 400);
    if (u.pathname.endsWith('/messages')) { sent.push(JSON.parse(init.body)); return reply({ messages: [{ id: `wamid.out${sent.length}` }] }); }
    if (u.pathname.endsWith('/phone_numbers')) return reply({ data: [{ id: A, display_phone_number: '+20 10 0000 0001', verified_name: 'Value Group' }] });
    if (u.pathname.endsWith('/subscribed_apps')) return reply({ success: true });
    if (files.has(id)) return reply({ url: `https://lookaside.fbsbx.com/${id}`, mime_type: files.get(id)!.mime, file_size: files.get(id)!.bytes.length });
    if (id === AD) return reply({ id, campaign_id: META_CAMPAIGN, adset_id: '8000000000001' });
    return reply({ error: { message: 'Unsupported get request', code: 100 } }, 400);
  }) as typeof fetch;
  project = (await h.db.query(`INSERT INTO commission_projects (name, sales_pct, manager_pct, company_pct, total_pct, created_by) VALUES ('مشروع الحملة', 1, 1, 1, 3, $1) RETURNING id`, [c.ids.owner])).rows[0].id;
  campaign = (await h.db.query(`INSERT INTO lead_campaigns (name, meta_campaign_ids, project_id) VALUES ('حملة واتساب', ARRAY[$1], $2) RETURNING id`, [META_CAMPAIGN, project])).rows[0].id;
  const r = await h.call(c.t.owner, 'POST', '/integrations/whatsapp/numbers',
    { companyName: 'فاليو جروب', phoneNumberId: A, wabaId: WABA, accessToken: 'token-a', mode: 'one', assignees: [c.ids.e1] });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  numberA = r.body.number.id;
});
after(async () => {
  globalThis.fetch = realFetch;
  for (const k of ['WHATSAPP_APP_SECRET', 'WHATSAPP_VERIFY_TOKEN', 'SECRETS_KEY']) delete process.env[k];
  await h.close();
});

let n = 0;
const nextId = () => randomUUID();
const msg = (from: string, over: Record<string, unknown> = {}) => ({ id: `wamid.in${++n}`, from, timestamp: String(Math.floor(h.now.value.getTime() / 1000)), type: 'text', text: { body: 'السلام عليكم' }, ...over });
const delivery = (number: string, messages: any[], name = 'عميل جديد', more: object = {}) => ({ object: 'whatsapp_business_account', entry: [{ id: WABA, changes: [{ field: 'messages',
  value: { messaging_product: 'whatsapp', metadata: { phone_number_id: number }, contacts: messages.map((m) => ({ wa_id: m.from, profile: { name } })), messages, ...more } }] }] });
const post = (body: unknown, secret = SECRET) => h.call(null, 'POST', '/public/whatsapp/webhook', body,
  { 'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(JSON.stringify(body)).digest('hex')}` });
const rows = async (sql: string, v: unknown[] = []) => (await h.db.query(sql, v)).rows as any[];
const leadOf = async (norm: string) => rows(`SELECT * FROM leads WHERE phone_norm = $1`, [norm]);
const ref = (url: string, id = AD) => ({ referral: { source_type: 'ad', source_id: id, source_url: url, headline: 'شقق بالتقسيط', body: 'ابعت رسالة', media_type: 'image', ctwa_clid: 'clid1' } });

test('GET verification: the right token gets the challenge back, a wrong one is refused', async () => {
  const q = (t: string) => h.call(null, 'GET', `/public/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=${t}&hub.challenge=12345`);
  const good = await q(VERIFY);
  assert.equal(good.status, 200); assert.equal(good.raw.toString(), '12345');
  assert.equal((await q('nope')).status, 403);
  assert.equal((await h.call(null, 'GET', `/api/public/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=${VERIFY}&hub.challenge=7`)).raw.toString(), '7');
});

test('a wrong signature is refused and nothing is kept', async () => {
  assert.equal((await post(delivery(A, [msg('201000000009')]), 'other')).status, 401);
  assert.equal((await rows(`SELECT 1 FROM whatsapp_events`)).length, 0);
});

test('a new number: one lead by the number\'s rule, organic, no campaign; the next messages join it; another number is another lead', async () => {
  const first = msg('201000000001');
  assert.equal((await post(delivery(A, [first]))).status, 200);
  const [l, ...rest] = await leadOf('01000000001');
  assert.ok(l); assert.equal(rest.length, 0);
  assert.equal(l.phone, '+201000000001'); assert.equal(l.full_name, 'عميل جديد'); assert.equal(l.assigned_to, c.ids.e1);
  assert.deepEqual([l.lead_source, l.acquisition_source, l.campaign_id, l.attribution_source, l.stage], ['whatsapp', 'whatsapp_organic', null, null, 'new']);
  await post(delivery(A, [msg('201000000001', { text: { body: 'تفاصيل؟' } })]));
  await post(delivery(A, [first]));   // Meta sends it again
  assert.equal((await leadOf('01000000001')).length, 1);
  assert.equal((await rows(`SELECT 1 FROM whatsapp_conversations WHERE lead_id = $1`, [l.id])).length, 1);
  assert.equal((await rows(`SELECT 1 FROM lead_whatsapp WHERE lead_id = $1`, [l.id])).length, 2);
  await post(delivery(A, [msg('201000000002')]));
  assert.equal((await leadOf('01000000002')).length, 1);
  const list = await h.call(c.t.owner, 'GET', '/leads?source=whatsapp_organic');
  assert.equal(list.body.total, 2);
  assert.equal(list.body.leads.find((x: any) => x.id === l.id).lastMessage.body, 'تفاصيل؟');
  assert.equal((await h.call(c.t.owner, 'GET', '/leads?source=instagram')).body.total, 0);
});

test('the same new client twice at the same moment: one lead, both messages', async () => {
  await Promise.all([1, 2, 3, 4].map(() => post(delivery(A, [msg('201000000003')]))));
  await runWhatsApp(h.db, h.now.value);
  const l = await leadOf('01000000003');
  assert.equal(l.length, 1);
  assert.equal((await rows(`SELECT 1 FROM lead_whatsapp WHERE lead_id = $1`, [l[0].id])).length, 4);
});

test('Click-to-WhatsApp: the ad\'s campaign is matched; the first ad stays, a later one is only a touch', async () => {
  await post(delivery(A, [msg('201000000004', ref('https://www.facebook.com/ads/1'))]));
  const [l] = await leadOf('01000000004');
  assert.deepEqual([l.campaign_id, l.acquisition_source, l.meta_campaign_id, l.meta_ad_id, l.attribution_source], [campaign, 'facebook', META_CAMPAIGN, AD, 'whatsapp_referral']);
  // the project comes from the campaign; the channel is WhatsApp even though the ad is on Facebook
  assert.deepEqual([l.project_id, l.project_pending], [project, false]);
  assert.equal((await rows(`SELECT name FROM lead_channels WHERE id = $1`, [l.channel_id]))[0].name, 'واتساب');
  await post(delivery(A, [msg('201000000004', ref('https://www.instagram.com/p/x', '7000000000099'))]));
  const [again] = await leadOf('01000000004');
  assert.deepEqual([again.campaign_id, again.acquisition_source, again.meta_ad_id], [campaign, 'facebook', AD]);
  const t = (await h.call(c.t.owner, 'GET', `/leads/${l.id}`)).body.whatsapp.touches;
  assert.deepEqual(t.map((x: any) => [x.first, x.platform, x.campaign?.id ?? null]), [[true, 'facebook', campaign], [false, 'instagram', null]]);
});

test('an Instagram ad of a campaign nobody linked: kept as Meta sent it, no campaign is made', async () => {
  const before = (await rows(`SELECT 1 FROM lead_campaigns`)).length;
  await post(delivery(A, [msg('201000000005', ref('https://instagram.com/p/y', '7000000000098'))]));
  const [l] = await leadOf('01000000005');
  assert.deepEqual([l.campaign_id, l.acquisition_source, l.meta_ad_id, l.meta_campaign_id], [null, 'instagram', '7000000000098', null]);
  assert.equal((await rows(`SELECT 1 FROM lead_campaigns`)).length, before);
  // a person picks it
  assert.equal((await h.call(c.t.owner, 'PATCH', `/leads/${l.id}`, { campaignId: campaign })).status, 200);
  assert.equal((await leadOf('01000000005'))[0].campaign_id, campaign);
});

test('an ad Meta will not tell us about: its id written on a campaign brings its messages there; one ad, one campaign', async () => {
  const AD2 = '7000000000077';
  const other = (await h.db.query(`INSERT INTO lead_campaigns (name, project_id) VALUES ('حملة أصول', $1) RETURNING id`, [project])).rows[0].id;
  assert.equal((await h.call(c.t.e1, 'PATCH', `/leads/campaigns/${other}`, { metaAdIds: [AD2] })).status, 403);
  assert.equal((await h.call(c.t.owner, 'PATCH', `/leads/campaigns/${other}`, { metaAdIds: ['12ab'] })).status, 400);
  const r = await h.call(c.t.owner, 'PATCH', `/leads/campaigns/${other}`, { metaAdIds: [AD2, ` ${AD2}`] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const listed = (await h.call(c.t.owner, 'GET', '/leads/config')).body.campaigns.find((x: any) => x.id === other);
  assert.deepEqual(listed.metaAdIds, [AD2]);
  // the same ad on another campaign is refused, not moved
  const taken = await h.call(c.t.owner, 'PATCH', `/leads/campaigns/${campaign}`, { metaAdIds: [AD2] });
  assert.equal(taken.status, 409); assert.equal(taken.body.error.details.reason, 'ad_in_other_campaign');
  await post(delivery(A, [msg('201000000071', ref('https://fb.me/x', AD2))]));
  const [l] = await leadOf('01000000071');
  assert.deepEqual([l.campaign_id, l.meta_ad_id, l.meta_campaign_id], [other, AD2, null]);
  // an ad written nowhere still comes in without a campaign
  await post(delivery(A, [msg('201000000072', ref('https://fb.me/y', '7000000000076'))]));
  assert.equal((await leadOf('01000000072'))[0].campaign_id, null);
});

test('files go to R2 only; a failed download keeps the message and is tried again; a refused type is said', async () => {
  const add = (id: string, mime: string, head: string) => { files.set(id, { mime, bytes: Buffer.concat([Buffer.from(head, 'latin1'), Buffer.alloc(64, 1)]) }); };
  add('m-img', 'image/jpeg', '\xff\xd8\xff\xe0'); add('m-voice', 'audio/ogg; codecs=opus', 'OggS'); add('m-vid', 'video/mp4', '\0\0\0\x18ftypmp42');
  add('m-pdf', 'application/pdf', '%PDF-1.7'); add('m-zip', 'application/zip', 'PK\x03\x04');
  files.get('m-vid')!.down = true;
  const part = (type: string, id: string, over = {}) => msg('201000000006', { type, text: undefined,
    [type]: { id, mime_type: files.get(id)!.mime, sha256: createHash('sha256').update(files.get(id)!.bytes).digest('base64'), ...over } });
  await post(delivery(A, [part('image', 'm-img', { caption: 'الموقع' }), part('audio', 'm-voice'), part('video', 'm-vid'), part('document', 'm-pdf', { filename: 'عرض.pdf' }), part('document', 'm-zip')]));
  const [l] = await leadOf('01000000006');
  const seen = async () => (await h.call(c.t.owner, 'GET', `/leads/${l.id}/whatsapp`)).body.messages.map((x: any) => [x.type, x.file.state]);
  assert.deepEqual(await seen(), [['image', 'stored'], ['audio', 'stored'], ['video', 'pending'], ['document', 'stored'], ['document', 'failed']]);
  files.get('m-vid')!.down = false;
  h.now.value = new Date(h.now.value.getTime() + 10 * 60_000);
  await runWhatsApp(h.db, h.now.value);
  assert.deepEqual((await seen())[2], ['video', 'stored']);
  const at = await rows(`SELECT a.id, a.data, f.object_key FROM lead_attachments a JOIN file_objects f ON f.id = a.data_file_id WHERE a.lead_id = $1`, [l.id]);
  assert.equal(at.length, 4); assert.ok(at.every((x) => x.data === null && x.object_key));
  assert.equal((await rows(`SELECT 1 FROM information_schema.columns WHERE data_type = 'bytea' AND (table_name LIKE 'whatsapp%' OR table_name = 'lead_touches')`)).length, 0);
  // a signed link for who sees the lead only
  assert.match((await h.call(c.t.owner, 'GET', `/leads/attachments/${at[0].id}/link`)).body.url, /X-Amz-Expires=120/);
  assert.notEqual((await h.call(c.t.e2, 'GET', `/leads/attachments/${at[0].id}/link`)).status, 200);
});

test('a second business number: its messages wait until it is added, then its own conversation', async () => {
  await post(delivery(B, [msg('201000000001', { text: { body: 'رقم الشركة التانية' } }), msg('201000000007')]));
  assert.equal((await leadOf('01000000007')).length, 0);
  assert.equal((await h.call(c.t.owner, 'GET', '/integrations/whatsapp')).body.queue.unknownNumber, 2);
  assert.equal((await h.call(c.t.owner, 'POST', '/integrations/whatsapp/numbers', { companyName: 'الشركة التانية', phoneNumberId: B, wabaId: WABA, mode: 'one', assignees: [c.ids.e2] })).status, 201);
  await runWhatsApp(h.db, h.now.value);
  assert.equal((await leadOf('01000000007'))[0].assigned_to, c.ids.e2);
  const [l] = await leadOf('01000000001');
  const conv = (await h.call(c.t.owner, 'GET', `/leads/${l.id}`)).body.whatsapp.conversations;
  assert.deepEqual(conv.map((x: any) => x.company).sort(), ['الشركة التانية', 'فاليو جروب'].sort());
});

test('a number nobody uses is deleted: only a stopped one, by the settings\' holder; its leads and messages stay', async () => {
  const [num] = await rows(`SELECT id FROM whatsapp_numbers WHERE phone_number_id = $1`, [B]);
  const [l] = await leadOf('01000000007');
  const before = (await rows(`SELECT count(*)::int AS n FROM lead_whatsapp WHERE lead_id = $1`, [l.id]))[0].n;
  assert.ok(before > 0);
  assert.equal((await h.call(c.t.e1, 'DELETE', `/integrations/whatsapp/numbers/${num.id}`)).status, 403);
  const live = await h.call(c.t.owner, 'DELETE', `/integrations/whatsapp/numbers/${num.id}`);
  assert.equal(live.status, 409); assert.equal(live.body.error.details.reason, 'number_active');
  assert.equal((await h.call(c.t.owner, 'POST', '/integrations/whatsapp/numbers', { id: num.id, active: false })).status, 200);
  const r = await h.call(c.t.owner, 'DELETE', `/integrations/whatsapp/numbers/${num.id}`);
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.conversations, 2);
  assert.equal((await rows(`SELECT 1 FROM whatsapp_numbers WHERE id = $1`, [num.id])).length, 0);
  assert.equal((await rows(`SELECT 1 FROM whatsapp_conversations WHERE number_id = $1`, [num.id])).length, 0);
  assert.equal((await leadOf('01000000007')).length, 1);
  assert.equal((await rows(`SELECT count(*)::int AS n FROM lead_whatsapp WHERE lead_id = $1`, [l.id]))[0].n, before);
  // the other company's conversation of the same client is untouched
  const [both] = await leadOf('01000000001');
  assert.deepEqual((await h.call(c.t.owner, 'GET', `/leads/${both.id}`)).body.whatsapp.conversations.map((x: any) => x.company), ['فاليو جروب']);
  assert.ok(!(await h.call(c.t.owner, 'GET', '/integrations/whatsapp')).body.numbers.some((x: any) => x.id === num.id));
  assert.equal((await h.call(c.t.owner, 'DELETE', `/integrations/whatsapp/numbers/${num.id}`)).status, 404);
});

test('status updates never make a lead; the welcome goes out once', async () => {
  assert.equal((await h.call(c.t.owner, 'POST', '/integrations/whatsapp/numbers', { id: numberA, welcomeOn: true, welcomeText: 'أهلًا بحضرتك' })).status, 200);
  const m = msg('201000000008');
  await post(delivery(A, [m])); await post(delivery(A, [m])); await post(delivery(A, [msg('201000000008')]));
  assert.equal(sent.length, 1); assert.equal(sent[0].to, '201000000008');
  const leads = (await rows(`SELECT 1 FROM leads`)).length;
  const status = (s: string) => post(delivery(A, [], '', { statuses: [{ id: 'wamid.out1', status: s, recipient_id: '201000000008' }] }));
  await status('read'); await status('delivered');
  assert.equal((await rows(`SELECT wa_status FROM lead_whatsapp WHERE external_id = 'wamid.out1'`))[0].wa_status, 'read');
  assert.equal((await rows(`SELECT 1 FROM leads`)).length, leads);
});

test('the welcome is in the name of the lead\'s salesman, also for a client we already had', async () => {
  const text = 'أهلاً بحضرتك 👋\nمعاك {السيلز} من فريق {الشركة}';
  assert.equal((await h.call(c.t.owner, 'POST', '/integrations/whatsapp/numbers', { id: numberA, welcomeOn: true, welcomeText: text })).status, 200);
  // two names that differ (the cast's salesmen share their first word)
  await h.db.query(`UPDATE employees SET full_name = 'اميرة محمد' WHERE id = $1`, [c.ids.e1]);
  await h.db.query(`UPDATE employees SET full_name = 'عبد الرحمن علي' WHERE id = $1`, [c.ids.e2]);
  await post(delivery(A, [msg('201000000021')]));
  assert.equal(sent.at(-1).text.body, `أهلاً بحضرتك 👋\nمعاك اميرة من فريق فاليو جروب`);
  // in the app since before, with another salesman: his own name
  const made = await h.call(c.t.owner, 'POST', '/leads', { fullName: 'عميل قديم', phone: '01000000022', projectId: project, assignees: [c.ids.e2] });
  assert.ok(made.status < 300, JSON.stringify(made.body));
  const [old] = await leadOf('01000000022');
  assert.equal(old.assigned_to, c.ids.e2);
  const before = sent.length;
  await post(delivery(A, [msg('201000000022')])); await post(delivery(A, [msg('201000000022')]));
  assert.equal(sent.length, before + 1);
  assert.ok(sent.at(-1).text.body.includes('معاك عبد الرحمن من'));
});

test('the salesman answers from the lead for 24 hours from the client\'s last message, then it is locked; a new message opens it', async () => {
  await post(delivery(A, [msg('201000000023')]));
  const [l] = await leadOf('01000000023');
  const tab = async (t: string) => (await h.call(t, 'GET', `/leads/${l.id}/whatsapp`)).body;
  const [w] = (await tab(c.t.e1)).replies;
  assert.equal(w.open, true);
  assert.equal(new Date(w.openUntil).getTime(), Math.floor(h.now.value.getTime() / 1000) * 1000 + 24 * 3600_000);
  const send = (t: string, body: string, id = nextId()) => h.call(t, 'POST', `/leads/${l.id}/whatsapp/send`, { id, conversationId: w.conversationId, body });
  const before = sent.length, id = nextId();
  assert.equal((await send(c.t.e1, 'الأسعار من ٢ مليون', id)).status, 201);
  assert.equal((await send(c.t.e1, 'الأسعار من ٢ مليون', id)).body.repeated, true);   // the same press twice
  assert.equal(sent.length, before + 1);
  assert.deepEqual([sent.at(-1).to, sent.at(-1).text.body], ['201000000023', 'الأسعار من ٢ مليون']);
  const last = (await tab(c.t.e1)).messages.at(-1);
  assert.deepEqual([last.direction, last.body, last.status], ['out', 'الأسعار من ٢ مليون', 'sent']);
  // another salesman neither sees nor answers it
  assert.equal((await send(c.t.e2, 'x')).status, 404);
  assert.equal((await send(c.t.e1, '  ')).status, 400);
  // Meta refuses: the message stays, marked failed
  refuse = 131047;
  const again = nextId();
  const no = await send(c.t.e1, 'رسالة اترفضت', again); refuse = 0;
  assert.equal(no.status, 409);
  assert.equal((await tab(c.t.e1)).messages.at(-1).status, 'failed');
  // pressed again: the same message, not a second one
  assert.equal((await send(c.t.e1, 'رسالة اترفضت', again)).status, 201);
  assert.deepEqual((await tab(c.t.e1)).messages.slice(-2).map((x: any) => [x.body, x.status]), [['الأسعار من ٢ مليون', 'sent'], ['رسالة اترفضت', 'sent']]);
  const sentMonth = (await h.call(c.t.owner, 'GET', '/integrations/whatsapp')).body.numbers.find((x: any) => x.id === numberA).sentThisMonth;
  assert.equal(sentMonth, (await rows(`SELECT 1 FROM lead_whatsapp WHERE direction = 'out' AND wa_status <> 'failed'`)).length);
  const at = h.now.value;
  try {
    h.now.value = new Date(at.getTime() + 24 * 3600_000 - 2000);
    assert.equal((await send(c.t.e1, 'لسه مفتوحة')).status, 201);
    h.now.value = new Date(at.getTime() + 24 * 3600_000 + 1000);
    const [shut] = (await tab(c.t.e1)).replies;
    assert.deepEqual([shut.open, shut.reason], [false, 'window_closed']);
    const n0 = sent.length;
    assert.equal((await send(c.t.e1, 'متأخر')).status, 409);
    assert.equal(sent.length, n0);
    await post(delivery(A, [msg('201000000023')]));
    assert.equal((await tab(c.t.e1)).replies[0].open, true);
  } finally { h.now.value = at; }
});

test('the welcome\'s blanks (pure)', () => {
  assert.deepEqual(['اميرة محمد', 'عبد الرحمن علي', ' سارة ', '', null].map(firstName), ['اميرة', 'عبد الرحمن', 'سارة', '', '']);
  assert.equal(fillWelcome('معاك {السيلز} من {الشركة}', { company: 'Value Group' }), 'معاك مستشار المبيعات من Value Group');
  assert.equal(fillWelcome('أهلاً {الاسم} 👋\n{المشروع}', { client: 'علي', project: 'العاصمة' }), 'أهلاً علي 👋\nالعاصمة');
});

test('a client with a username and no number: a lead without a number, filled when Meta sends it', async () => {
  const user = 'EG.1234567890';
  await post(delivery(A, [msg(undefined as any, { from_user_id: user })], 'بدون رقم ظاهر'));
  const [l] = await rows(`SELECT l.* FROM leads l JOIN whatsapp_conversations w ON w.lead_id = l.id WHERE w.wa_user_id = $1`, [user]);
  assert.equal(l.phone_norm, '');
  await post(delivery(A, [msg('201000000010', { from_user_id: user })]));
  assert.equal((await leadOf('01000000010'))[0].id, l.id);
});

test('the settings: permission, the token never returned, connecting checks the number with Meta', async () => {
  assert.equal((await h.call(c.t.e1, 'GET', '/integrations/whatsapp')).status, 403);
  const g = await h.call(c.t.owner, 'GET', '/integrations/whatsapp');
  assert.equal(g.status, 200); assert.ok(!JSON.stringify(g.body).includes('token-a'));
  assert.ok((await rows(`SELECT access_token FROM whatsapp_numbers WHERE id = $1`, [numberA]))[0].access_token.startsWith('enc:v1:'));
  const r = await h.call(c.t.owner, 'POST', `/integrations/whatsapp/numbers/${numberA}/connect`, {});
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.number.displayPhone, '+20 10 0000 0001');
});

test('reading a message (pure): every type has a text, an unknown one too', () => {
  const now = new Date('2026-12-16T09:00:00Z');
  const read = (message: any) => readMessage({ message: { id: 'x', from: '2010', ...message }, contact: null }, now);
  assert.match(read({ type: 'location', location: { latitude: 30, longitude: 31, name: 'المكتب' } }).body, /المكتب/);
  assert.match(read({ type: 'contacts', contacts: [{ name: { formatted_name: 'أحمد' }, phones: [{ phone: '010' }] }] }).body, /أحمد 010/);
  assert.equal(read({ type: 'interactive', interactive: { button_reply: { id: '1', title: 'مهتم' } } }).body, 'مهتم');
  assert.ok(read({ type: 'sticker', sticker: { id: '5' } }).media); assert.ok(read({ type: 'something_new' }).body);
  assert.equal(read({ timestamp: '99999999999' }).at.getTime(), now.getTime());
  assert.deepEqual(['https://fb.me/x', 'https://www.instagram.com/p', 'https://m.facebook.com/1', 'https://facebook.com.evil.test', ''].map(platformOf), ['meta', 'instagram', 'facebook', 'meta', 'meta']);
});
