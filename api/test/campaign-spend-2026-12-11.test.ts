import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { harness, cast, installFileStorage, type Harness } from './helpers.ts';
import { forgetCompanyOtp } from '../src/modules/company-payouts.ts';

/**
 * 120 (owner, 2026-12-11): a campaign's money from every side — its real expenses (cashbox) against its planned budget;
 * each project's share; the marketing company: the ad budget it was handed is money it holds until it reports what it
 * spent, and it never counts as its fee / commission.
 */
let h: Harness; let c: Awaited<ReturnType<typeof cast>>;
let pA = ''; let pB = ''; let mk = ''; let camp = ''; let bare = '';
const IMG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(400, 5)]).toString('base64');
const spend = async (id = camp, t = c.t.owner) => {
  const r = await h.call(t, 'GET', `/campaigns/${id}/spend`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
};
const expense = (body: Record<string, unknown>, t = c.t.owner) =>
  h.call(t, 'POST', '/cash/expenses', { cashbox: 'office', category: 'إعلانات', reason: 'حملة', beneficiary: 'ميديا', ...body });

before(async () => {
  h = await harness('2026-12-01T08:00:00Z', { preRelease: true }); c = await cast(h);
  await installFileStorage(h);   // R2-only: uploads need the file storage (091 + 125)
  await h.db.tx(async (q) => { await q.query(readFileSync(new URL('../../db/proposed/084_marketing_company_payment_otp.sql', import.meta.url), 'utf8')); });
  forgetCompanyOtp();
  await h.db.query(`UPDATE employees SET position_key = 'admin_officer' WHERE id = $1`, [c.ids.acc]);
  await h.call(c.t.owner, 'POST', '/cash/adjustments', { cashbox: 'office', kind: 'opening', amount: 500000, reason: 'رصيد افتتاحي' });
  pA = (await h.call(c.t.owner, 'POST', '/exclusive/projects', { name: 'مشروع ألف', ownerName: 'أ. سامي', ownerPhone: '0100' })).body.project.id;
  pB = (await h.call(c.t.owner, 'POST', '/exclusive/projects', { name: 'مشروع باء', ownerName: 'أ. سامي', ownerPhone: '0100' })).body.project.id;
  const m = await h.call(c.t.owner, 'POST', '/marketing-companies', { name: 'ميديا', kind: 'commission', defaultPct: 1 });
  assert.equal(m.status, 201, JSON.stringify(m.body));
  mk = m.body.company.id;
  const ch = (await h.call(c.t.acc, 'GET', '/leads/meta')).body.channels[0].id;
  const cp = await h.call(c.t.acc, 'POST', '/leads/campaigns', { name: 'حملة ديسمبر', channelId: ch, projectId: pA, cost: 100000, companyId: mk });
  assert.equal(cp.status, 201, JSON.stringify(cp.body));
  camp = cp.body.campaign.id;
  if (!(await h.db.query(`SELECT marketing_company_id FROM lead_campaigns WHERE id = $1`, [camp])).rows[0].marketing_company_id) {
    await h.db.query(`UPDATE lead_campaigns SET marketing_company_id = $2 WHERE id = $1`, [camp, mk]);
  }
  bare = (await h.call(c.t.acc, 'POST', '/leads/campaigns', { name: 'حملة من غير شركة', channelId: ch, projectId: pB })).body.campaign.id;
});
after(async () => { await h.close(); });

test('a campaign\'s expenses: the ad budget goes to its company (signed voucher), the rest by item; spent vs the budget', async () => {
  // the ad budget is handed to the campaign's company: its signed voucher is required
  const noVoucher = await expense({ amount: 40000, campaignId: camp, campaignItem: 'ad_budget' });
  assert.equal(noVoucher.status, 400, JSON.stringify(noVoucher.body));
  const ad = await expense({ amount: 40000, campaignId: camp, campaignItem: 'ad_budget', attachment: IMG });
  assert.equal(ad.status, 201, JSON.stringify(ad.body));
  const row = (await h.db.query(`SELECT campaign_id, campaign_item, marketing_company_id FROM cash_expenses WHERE id = $1`, [ad.body.expense.id])).rows[0];
  assert.deepEqual([row.campaign_id, row.campaign_item, row.marketing_company_id], [camp, 'ad_budget', mk]);
  // content paid to a photographer: on the campaign, not the company's
  assert.equal((await expense({ amount: 7500, campaignId: camp, campaignItem: 'content', beneficiary: 'مصور' })).status, 201);
  // an item is required with a campaign; a campaign without a company gets no ad budget
  assert.equal((await expense({ amount: 10, campaignId: camp })).status, 400);
  const noCo = await expense({ amount: 10, campaignId: bare, campaignItem: 'ad_budget', attachment: IMG });
  assert.equal(noCo.status, 400); assert.equal(noCo.body.error.details.reason, 'campaign_without_company');
  const s = await spend();
  assert.deepEqual([s.budget, s.spent, s.byItem.ad_budget, s.byItem.content, s.handedToCompany, s.withCompany, s.budgetLeft],
    [100000, 47500, 40000, 7500, 40000, 40000, 52500]);
  assert.deepEqual(s.expenses.map((x: any) => x.itemAr).sort(), ['تصوير ومحتوى', 'ميزانية إعلانات']);
  // the leads report reads the real cost now, the typed one is the budget
  const rep = (await h.call(c.t.owner, 'GET', '/leads/reports?from=2026-12-01&to=2026-12-31')).body.campaigns.find((x: any) => x.id === camp);
  assert.deepEqual([rep.cost, rep.budget], [47500, 100000]);
  // a salesperson sees none of it
  assert.equal((await h.call(c.t.e1, 'GET', `/campaigns/${camp}/spend`)).status, 403);
});

test('the ad budget is not the company\'s commission: its dues stay as they were', async () => {
  const list = (await h.call(c.t.owner, 'GET', '/marketing-companies')).body.companies.find((x: any) => x.id === mk);
  assert.equal(list.totals.paid, 0, 'ad budget not counted as commission paid');
  const st = (await h.call(c.t.owner, 'GET', `/marketing-companies/${mk}/statement`)).body;
  assert.deepEqual([st.fee.kind, st.fee.paid], ['commission', 0]);
});

test('the company reports what it spent: the rest is still with it; a wrong report is voided', async () => {
  assert.equal((await h.call(c.t.e1, 'POST', `/campaigns/${camp}/spend-reports`, { amount: 1 })).status, 403);
  const r1 = await h.call(c.t.owner, 'POST', `/campaigns/${camp}/spend-reports`, { amount: 32000, periodFrom: '2026-12-01', periodTo: '2026-12-15', note: 'من مدير الإعلانات' });
  assert.equal(r1.status, 201, JSON.stringify(r1.body));
  assert.deepEqual([r1.body.money.reportedByCompany, r1.body.money.withCompany], [32000, 8000]);
  const wrong = await h.call(c.t.owner, 'POST', `/campaigns/${camp}/spend-reports`, { amount: 9999 });
  assert.equal((await spend()).withCompany, -1999, 'more than it was given: the office owes it');
  assert.equal((await h.call(c.t.owner, 'POST', `/campaigns/${camp}/spend-reports/${wrong.body.report.id}/void`, { reason: 'اتسجل غلط' })).status, 200);
  assert.equal((await h.call(c.t.owner, 'POST', `/campaigns/${camp}/spend-reports/${wrong.body.report.id}/void`, { reason: 'تاني' })).status, 409);
  assert.equal((await spend()).withCompany, 8000);
  assert.equal((await h.call(c.t.owner, 'POST', `/campaigns/${bare}/spend-reports`, { amount: 5 })).body.error.details.reason, 'campaign_without_company');
  // the company's statement: the ad budget it holds, per campaign, and every movement
  const st = (await h.call(c.t.owner, 'GET', `/marketing-companies/${mk}/statement`)).body;
  assert.deepEqual([st.ads.handed, st.ads.reported, st.ads.withCompany], [40000, 32000, 8000]);
  assert.deepEqual(st.ads.campaigns.map((x: any) => [x.name, x.withCompany]), [['حملة ديسمبر', 8000]]);
  assert.deepEqual(st.moves.map((x: any) => x.whatAr).sort(), ['ميزانية إعلانات', 'تقرير صرف إعلانات', 'تقرير صرف إعلانات'].sort());
  assert.equal((await h.call(c.t.e1, 'GET', `/marketing-companies/${mk}/statement`)).status, 403);
});

test('a campaign split between two projects: each project sees its share', async () => {
  assert.equal((await h.call(c.t.owner, 'PUT', `/campaigns/${camp}/projects`, { shares: [{ projectId: pA, sharePct: 70 }, { projectId: pB, sharePct: 20 }] })).body.error.details.reason, 'not_100');
  assert.equal((await h.call(c.t.owner, 'PUT', `/campaigns/${camp}/projects`, { shares: [{ projectId: pA, sharePct: 70 }, { projectId: pB, sharePct: 30 }] })).status, 200);
  const s = await spend();
  assert.deepEqual(s.projects.map((x: any) => [x.name, x.sharePct, x.spent]), [['مشروع ألف', 70, 33250], ['مشروع باء', 30, 14250]]);
  const a = (await h.call(c.t.owner, 'GET', `/campaigns/by-project/${pA}`)).body;
  assert.deepEqual([a.totals.spent, a.totals.budget, a.campaigns.length], [33250, 70000, 1]);
  assert.deepEqual(a.byItem.find((x: any) => x.key === 'ad_budget').spent, 28000);
  const b = (await h.call(c.t.owner, 'GET', `/campaigns/by-project/${pB}`)).body;
  assert.deepEqual([b.totals.spent, b.campaigns.map((x: any) => x.name).sort()], [14250, ['حملة ديسمبر', 'حملة من غير شركة'].sort()]);
  assert.equal(b.byMonth[0].month, '2026-12');
  // back to one project
  assert.equal((await h.call(c.t.owner, 'PUT', `/campaigns/${camp}/projects`, { shares: [] })).status, 200);
  assert.equal((await h.call(c.t.owner, 'GET', `/campaigns/by-project/${pA}`)).body.totals.spent, 47500);
  assert.equal((await h.call(c.t.e1, 'GET', `/campaigns/by-project/${pA}`)).status, 403);
});

test('merging a project carries its campaign shares into the target', async () => {
  await h.call(c.t.owner, 'PUT', `/campaigns/${camp}/projects`, { shares: [{ projectId: pA, sharePct: 60 }, { projectId: pB, sharePct: 40 }] });
  const pC = (await h.call(c.t.owner, 'POST', '/exclusive/projects', { name: 'مشروع جيم', ownerName: 'أ. سامي', ownerPhone: '0100' })).body.project.id;
  const m = await h.call(c.t.owner, 'POST', `/exclusive/projects/${pB}/merge`, { intoId: pC });
  assert.equal(m.status, 200, JSON.stringify(m.body));
  const rows = (await h.db.query(`SELECT project_shares FROM lead_campaigns WHERE id = $1`, [camp])).rows[0].project_shares;
  assert.deepEqual(rows.map((r: any) => [r.projectId, Number(r.sharePct)]), [[pA, 60], [pC, 40]]);
});
