import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { harness, cast, type Harness } from './helpers.ts';
import { campaignInsights, type InsightFacts } from '../src/modules/campaign-report.ts';

/**
 * A campaign's page (2026-12-14): its leads (stage, salesperson), what it cost per lead / qualified lead, and the
 * report (over time, funnel, salespeople, lost reasons, rule-based recommendations). Runs on one database and on the
 * 4-database split (api-ci «Meta + Value Aqar under split»).
 */
let h: Harness; let c: Awaited<ReturnType<typeof cast>>;
let camp = '', other = '', co = '', coToken = '', pid = '', ch = '';
const PASS = 'Start#2026x';
const report = (id = camp, t = c.t.acc) => h.call(t, 'GET', `/leads/campaigns/${id}/report`);

before(async () => {
  h = await harness('2026-12-10T08:00:00Z'); c = await cast(h);
  await h.db.query(`UPDATE employees SET position_key = 'admin_officer' WHERE id = $1`, [c.ids.acc]);
  pid = (await h.call(c.t.owner, 'POST', '/exclusive/projects', { name: 'مشروع التقرير', ownerName: 'أ. سامي', ownerPhone: '0100' })).body.project.id;
  co = (await h.call(c.t.owner, 'POST', '/marketing-companies', { name: 'وكالة التقرير', kind: 'commission', defaultPct: 1 })).body.company.id;
  assert.equal((await h.call(c.t.owner, 'PATCH', `/leads/partners/${co}/login`, { phone: '01200000909', password: PASS })).status, 200);
  await h.db.query(`UPDATE marketing_companies SET must_change_password = false, device_lock = false WHERE id = $1`, [co]);
  const lg = await h.call(null, 'POST', '/auth/login', { identifier: '01200000909', password: PASS, deviceId: 'campreport-dev-0000' });
  assert.equal(lg.status, 200, JSON.stringify(lg.body));
  coToken = lg.body.token;
  ch = (await h.call(c.t.acc, 'GET', '/leads/meta')).body.channels[0].id;
  const cp = await h.call(c.t.acc, 'POST', '/leads/campaigns', { name: 'حملة التقرير', channelId: ch, projectId: pid, cost: 20000, companyId: co });
  assert.equal(cp.status, 201, JSON.stringify(cp.body));
  camp = cp.body.campaign.id;
  other = (await h.call(c.t.acc, 'POST', '/leads/campaigns', { name: 'حملة تانية', channelId: ch, projectId: pid })).body.campaign.id;

  // 6 leads: 4 with e1 (interested, meeting, cancelled «السعر», new), 2 with e2 (no answer, cancelled «السعر»)
  const reason = (await h.db.query(`INSERT INTO lead_cancel_reasons (name) VALUES ('السعر عالي') RETURNING id`)).rows[0].id;
  const plan: [string, string, string | null][] = [
    [c.ids.e1, 'interested', null], [c.ids.e1, 'meeting', null], [c.ids.e1, 'cancelled', reason], [c.ids.e1, 'new', null],
    [c.ids.e2, 'no_answer', null], [c.ids.e2, 'cancelled', reason]];
  for (const [i, [who, stage, rs]] of plan.entries()) {
    const r = await h.call(c.t.acc, 'POST', '/leads', { fullName: `عميل الحملة ${i}`, phone: `0101234500${i}`, projectId: pid, channelId: ch, campaignId: camp, assignees: [who] });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    if (stage !== 'new') await h.db.query(`UPDATE leads SET stage = $2, cancel_reason_id = $3 WHERE id = $1`, [r.body.lead.id, stage, rs]);
  }
  // a lead of another campaign never counts here
  await h.call(c.t.acc, 'POST', '/leads', { fullName: 'عميل تاني', phone: '01012345999', projectId: pid, channelId: ch, campaignId: other, assignees: [c.ids.e1] });
});
after(async () => { await h.close(); });

test('the campaign\'s leads, each with its stage and salesperson', async () => {
  const r = await report();
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.campaign.name, 'حملة التقرير');
  assert.equal(r.body.leads.length, 6);
  const e1 = r.body.leads.filter((l: any) => l.assignedTo?.id === c.ids.e1);
  assert.equal(e1.length, 4);
  assert.ok(r.body.leads.every((l: any) => typeof l.stageAr === 'string' && l.stageAr.length && l.assignedTo?.name));
  assert.deepEqual(r.body.leads.filter((l: any) => l.stage === 'cancelled').map((l: any) => l.lostReason), ['السعر عالي', 'السعر عالي']);
  assert.ok(!('phone' in r.body.leads[0]), 'no phone numbers on this page');
});

test('spend: the budget until there are expenses, then the cashbox; cost per lead / qualified lead; Meta\'s own figure', async () => {
  let s = (await report()).body.spend;
  assert.deepEqual([s.source, s.cost, s.leads, s.qualified, s.costPerLead, s.costPerQualified, s.costPerReservation], ['budget', 20000, 6, 2, 3333.33, 10000, null]);
  await h.call(c.t.owner, 'POST', '/cash/adjustments', { cashbox: 'office', kind: 'opening', amount: 100000, reason: 'رصيد افتتاحي' });
  const x = await h.call(c.t.owner, 'POST', '/cash/expenses', { cashbox: 'office', category: 'إعلانات', reason: 'تصوير', beneficiary: 'مصور',
    amount: 6000, campaignId: camp, campaignItem: 'content' });
  assert.equal(x.status, 201, JSON.stringify(x.body));
  await h.db.query(`UPDATE lead_campaigns SET meta_campaign_ids = ARRAY['120200000777'] WHERE id = $1`, [camp]);
  await h.db.query(`INSERT INTO meta_insights_daily (meta_campaign_id, day, account_currency, spend, leads, fetched_at)
      VALUES ('120200000777', '2026-12-09', 'EGP', 3000, 7, now()), ('120200000777', '2026-12-08', 'EGP', 1500, NULL, now())`);
  s = (await report()).body.spend;
  assert.deepEqual([s.source, s.cost, s.spent, s.costPerLead, s.costPerQualified, s.budgetUsedPct], ['expenses', 6000, 6000, 1000, 3000, 30]);
  assert.deepEqual(s.meta, [{ currency: 'EGP', spend: 4500, leads: 7, costPerLead: 750 }]);
});

test('the report: over time, funnel, salespeople, lost reasons, recommendations (rules)', async () => {
  const rep = (await report()).body.report;
  assert.equal(rep.engine, 'rules');
  assert.deepEqual([rep.totals.leads, rep.totals.qualified, rep.totals.cancelled, rep.totals.qualifiedPct], [6, 2, 2, 33]);
  assert.equal(rep.timeline.points.reduce((t: number, p: any) => t + p.leads, 0), 6);
  assert.equal(rep.funnel.find((f: any) => f.key === 'cancelled').leads, 2);
  const by = Object.fromEntries(rep.sales.map((s: any) => [s.id, s]));
  assert.deepEqual([by[c.ids.e1].leads, by[c.ids.e1].qualified, by[c.ids.e1].meetings, by[c.ids.e2].leads, by[c.ids.e2].qualified], [4, 2, 1, 2, 0]);
  assert.deepEqual(rep.lostReasons, [{ name: 'السعر عالي', leads: 2, pct: 100 }]);
  assert.ok(rep.insights.length >= 1 && rep.insights.every((i: any) => ['good', 'warn', 'bad'].includes(i.level) && i.text));
});

test('who sees it: whoever sets up campaigns; the marketing company its own (no money); a salesperson nobody\'s', async () => {
  assert.equal((await report(camp, c.t.e1)).status, 403);
  const mine = await report(camp, coToken);
  assert.equal(mine.status, 200, JSON.stringify(mine.body));
  assert.equal(mine.body.spend, null, 'the company sees no money here');
  assert.equal(mine.body.leads.length, 6);
  assert.equal((await report(other, coToken)).status, 404, 'not its campaign');
  assert.equal((await report('00000000-0000-0000-0000-000000000000')).status, 404);
});

test('the recommendation rules', () => {
  const base: InsightFacts = { leads: 40, unassigned: 0, openLeads: 20, overdue: 0, neverActed: 0, noAnswer: 0, qualified: 12, reservations: 2, deals: 0,
    cancelled: 0, firstResponseMin: 10, last7: 10, prev7: 10, active: true, topLost: null, sales: [], cpl: 100, avgCpl: 100, budgetUsedPct: 50 };
  assert.deepEqual(campaignInsights({ ...base, leads: 0 }).map((i) => i.level), ['bad']);
  assert.deepEqual(campaignInsights(base).map((i) => i.level), ['good'], 'nothing wrong: one good line');
  const t = (f: Partial<InsightFacts>) => campaignInsights({ ...base, ...f }).map((i) => i.text).join('\n');
  assert.match(t({ unassigned: 3 }), /3 ليد من غير سيلز/);
  assert.match(t({ cpl: 200 }), /أعلى 100% من متوسط حملاتك/);
  assert.match(t({ firstResponseMin: 180 }), /متوسط أول رد 180 دقيقة/);
  assert.match(t({ qualified: 2 }), /الاستهداف أو الإعلان/);
  assert.match(t({ reservations: 0 }), /مفيش ولا حجز/);
  assert.match(t({ cancelled: 10, topLost: { name: 'السعر', n: 6 } }), /«السعر» \(60%/);
  assert.match(t({ last7: 2, prev7: 10 }), /الليدز قلّت/);
  assert.match(t({ budgetUsedPct: 130 }), /عدّى الميزانية/);
  const s = t({ sales: [{ name: 'أحمد', leads: 10, qualified: 6 }, { name: 'منى', leads: 10, qualified: 1 }] });
  assert.match(s, /أحمد أحسن تحويل/); assert.match(s, /منى تحويله 10%/);
  // the bad ones first
  const lv = campaignInsights({ ...base, unassigned: 1, firstResponseMin: 90, qualified: 20 }).map((i) => i.level);
  assert.deepEqual(lv, [...lv].sort((a, b) => ['bad', 'warn', 'good'].indexOf(a) - ['bad', 'warn', 'good'].indexOf(b)));
});
