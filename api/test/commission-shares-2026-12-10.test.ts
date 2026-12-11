import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { harness, cast, asLead, insertEmployee, type Harness } from './helpers.ts';

/**
 * 115 (owner decision 2026-12-10): the split is a share OF THE COMMISSION —
 *  حصري 5% (3% at the contract, 0.5% per installment — all the office's); تسويق 3%; of the contract's / the whole:
 *  السيلز 20% · مدير المبيعات 5% · شركة التسويق: 5% (lead from its campaign) + 1% (partner of the project, all its sales);
 *  only a marketing company working by commission; each lead channel adds / takes points (the office keeps the rest).
 */
let h: Harness; let c: Awaited<ReturnType<typeof cast>>;
let commissionCo = ''; let salariedCo = '';
before(async () => {
  h = await harness('2026-12-10T10:00:00Z'); c = await cast(h);
  commissionCo = (await h.db.query(`INSERT INTO marketing_companies (name, kind, created_by) VALUES ('ميديا بالعمولة', 'commission', $1) RETURNING id`, [c.ids.owner])).rows[0].id;
  salariedCo = (await h.db.query(`INSERT INTO marketing_companies (name, kind, monthly_fee, created_by) VALUES ('ميديا بمرتب', 'fixed', 10000, $1) RETURNING id`, [c.ids.owner])).rows[0].id;
});
after(async () => { await h.close(); });

const unitRow = async (id: string) => (await h.db.query(`SELECT sales_pct, manager_pct, mk_pct, partner_pct, partner_company_id FROM ex_units WHERE id = $1`, [id])).rows[0];
const pcts = (r: any) => [r.sales_pct, r.manager_pct, r.mk_pct, r.partner_pct].map(Number);

test('defaults: حصري 5% / 3% at the contract / 0.5% per installment; the split 20 / 5 / 5 / 1 % of the contract commission', async () => {
  const pr = await h.call(c.t.owner, 'POST', '/exclusive/projects', { name: 'برج النسب الجديدة', ownerName: 'أ. سامي', ownerPhone: '0100' });
  assert.equal(pr.status, 201, JSON.stringify(pr.body));
  const p = pr.body.project;
  assert.deepEqual([p.totalPct, p.contractPct, p.installmentPct], [5, 3, 0.5]);
  assert.deepEqual([p.salesShare, p.managerShare, p.mkCampaignShare, p.mkPartnerShare], [20, 5, 5, 1]);
  assert.deepEqual([p.salesPct, p.managerPct, p.marketingPct, p.companyPct], [0.6, 0.15, 0.15, 4.25], '% of the price: 3% × the share');
  const mk = await h.call(c.t.owner, 'POST', '/exclusive/projects', { name: 'كمبوند التسويق ٣', kind: 'marketing', developerName: 'مطور' });
  assert.equal(mk.status, 201, JSON.stringify(mk.body));
  assert.deepEqual([mk.body.project.totalPct, mk.body.project.salesPct, mk.body.project.managerPct, mk.body.project.companyPct], [3, 0.6, 0.15, 2.25],
    'تسويق 3%: the split is of the whole commission');
});

test('a reservation: the shares, the channel\'s points, the campaign\'s marketing company and the project\'s partner', async () => {
  const pr = await h.call(c.t.owner, 'POST', '/exclusive/projects', { name: 'برج القنوات', ownerName: 'أ. سامي', ownerPhone: '0100' });
  const pid = pr.body.project.id;
  // the partner must work by commission; a salaried company is refused
  assert.equal((await h.call(c.t.owner, 'PATCH', `/exclusive/projects/${pid}`, { partnerCompanyId: salariedCo })).status, 400);
  assert.equal((await h.call(c.t.e1, 'PATCH', `/exclusive/projects/${pid}`, { partnerCompanyId: commissionCo })).status, 403);
  const ed = await h.call(c.t.owner, 'PATCH', `/exclusive/projects/${pid}`, { partnerCompanyId: commissionCo });
  assert.equal(ed.status, 200, JSON.stringify(ed.body));
  assert.equal(ed.body.project.partnerCompanyId, commissionCo);

  const reserve = async (no: string, lead: Record<string, unknown>) => {
    const body = await asLead(h, c.ids.e1, { projectId: pid, unitNo: no, clientName: `عميل ${no}`, unitPrice: 1_000_000, depositAmount: 10_000,
      ...(lead.campaign ? { marketingCompanyId: lead.campaign } : {}) });
    if (lead.channel) await h.db.query(`UPDATE leads SET channel_id = $2 WHERE id = $1`, [body.leadId, lead.channel]);
    const r = await h.call(c.t.e1, 'POST', '/exclusive/units', body);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body.unit;
  };
  // an office lead: 20% / 5% of 3% → 0.6% / 0.15%; no campaign → no 5%; the partner's 1% of 3% → 0.03%
  const u1 = await reserve('Q-1', {});
  assert.deepEqual(pcts(await unitRow(u1.id)), [0.6, 0.15, 0, 0.03]);
  assert.deepEqual(u1.myCommission, { amount: 6000, state: 'potential' }, '0.6% of 1,000,000');
  // a lead of the commission company's campaign: + its 5% (0.15%)
  const u2 = await reserve('Q-2', { campaign: commissionCo });
  assert.deepEqual(pcts(await unitRow(u2.id)), [0.6, 0.15, 0.15, 0.03]);
  // a lead of the salaried company's campaign: no marketing commission at all
  const u3 = await reserve('Q-3', { campaign: salariedCo });
  assert.equal(Number((await unitRow(u3.id)).mk_pct), 0);

  // «بيانات الشركة»: the salesperson −5 points, the manager +1 (set by who manages commissions; the rest is the office's)
  const ch = (await h.db.query(`SELECT id FROM lead_channels WHERE name = 'بيانات الشركة'`)).rows[0].id;
  assert.equal((await h.call(c.t.e1, 'PUT', `/leads/channels/${ch}/commission`, { salesAdj: -5, managerAdj: 1 })).status, 403);
  const sc = await h.call(c.t.owner, 'PUT', `/leads/channels/${ch}/commission`, { salesAdj: -5, managerAdj: 1 });
  assert.equal(sc.status, 200, JSON.stringify(sc.body));
  const cfg = (await h.call(c.t.owner, 'GET', '/leads/config')).body;
  assert.deepEqual([cfg.channels.find((x: any) => x.id === ch).salesAdj, cfg.channels.find((x: any) => x.id === ch).managerAdj], [-5, 1]);
  const u4 = await reserve('Q-4', { channel: ch });
  assert.deepEqual(pcts(await unitRow(u4.id)).slice(0, 2), [0.45, 0.18], '15% and 6% of 3%');
  // the earlier units keep what they were reserved with
  assert.deepEqual(pcts(await unitRow(u1.id)), [0.6, 0.15, 0, 0.03]);

  // contracted: the commission request and the marketing company's dues follow the split
  const pend = (await h.call(c.t.hr, 'GET', '/exclusive/payments')).body.payments.find((p: any) => p.unitId === u2.id);
  assert.equal((await h.call(c.t.hr, 'POST', `/exclusive/payments/${pend.id}/receive`, { paymentMethod: 'cash' })).status, 200);
  const k = await h.call(c.t.e1, 'POST', `/exclusive/units/${u2.id}/contract`, { paymentType: 'cash' });
  assert.equal(k.status, 200, JSON.stringify(k.body));
  const cr = (await h.db.query(`SELECT sales_amount, manager_amount FROM commission_requests WHERE ex_unit_id = $1`, [u2.id])).rows[0];
  assert.deepEqual([Number(cr.sales_amount), Number(cr.manager_amount)], [6000, 1500]);
  const v = (await h.call(c.t.owner, 'GET', `/exclusive/units/${u2.id}`)).body.unit;
  assert.equal(v.partnerPct, 0.03);
});

test('an older app sending % of the price: read as the same share of the commission', async () => {
  const pr = await h.call(c.t.owner, 'POST', '/exclusive/projects', { name: 'برج قديم', ownerName: 'أ. سامي', ownerPhone: '0100' });
  const ed = await h.call(c.t.owner, 'PATCH', `/exclusive/projects/${pr.body.project.id}`, { salesPct: 0.3, managerPct: 0.3 });
  assert.equal(ed.status, 200, JSON.stringify(ed.body));
  assert.deepEqual([ed.body.project.salesShare, ed.body.project.managerShare, ed.body.project.salesPct], [10, 10, 0.3]);
  // the shares can never be more than the commission
  assert.equal((await h.call(c.t.owner, 'PATCH', `/exclusive/projects/${pr.body.project.id}`, { salesShare: 80, managerShare: 30 })).status, 400);
});

test('115 on a database from before it: every project and unit keeps its % exactly; the shares are worked out from them', async () => {
  const { readFileSync } = await import('node:fs');
  const h2 = await harness('2026-12-10T10:00:00Z', { migrationsExcept: ['115_commission_shares.sql'] });
  try {
    const o = await insertEmployee(h2.db, { code: 'OWN9', name: 'مالك', role: 'owner' });
    const gm = await insertEmployee(h2.db, { code: 'GM9', name: 'مدير', role: 'manager' });
    const ex = (await h2.db.query(`INSERT INTO commission_projects (name, total_pct, sales_pct, manager_pct, company_pct, created_by, kind, owner_name, contract_pct, installment_pct)
      VALUES ('حصري قديم', 5, 0.2, 0.1, 4.7, $1, 'exclusive', 'أ. سامي', 3, 0.5) RETURNING id`, [o])).rows[0].id;
    const mk = (await h2.db.query(`INSERT INTO commission_projects (name, total_pct, sales_pct, manager_pct, company_pct, created_by)
      VALUES ('تسويق 1.5', 1.5, 0.3, 0.15, 1.05, $1) RETURNING id`, [o])).rows[0].id;
    const co = (await h2.db.query(`INSERT INTO marketing_companies (name, kind, created_by) VALUES ('ميديا', 'commission', $1) RETURNING id`, [o])).rows[0].id;
    const unit = async (status: string, contracted: boolean, mkId: string | null) => (await h2.db.query(`INSERT INTO ex_units (project_id, unit_no, client_name, unit_price, deposit_amount,
        sales_id, total_pct, contract_pct, sales_pct, manager_pct, status, contracted_at, mk_company_id, mk_pct, payment_type, down_payment, contracted_by)
      VALUES ($1, $2, 'عميل', 1000000, 10000, $3, 5, 3, 0.2, 0.1, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
      [ex, `U-${status}`, o, status, contracted ? '2026-12-01T10:00:00Z' : null, mkId, mkId ? 0.5 : 0,
        contracted ? 'cash' : null, contracted ? 1000000 : null, contracted ? gm : null])).rows[0].id;
    const open = await unit('reserved', false, co), done = await unit('contracted', true, null), gone = await unit('cancelled', false, null);
    await h2.db.query(readFileSync(new URL('../../db/migrations/115_commission_shares.sql', import.meta.url), 'utf8'));
    const p = async (id: string) => (await h2.db.query(`SELECT sales_pct, manager_pct, marketing_pct, company_pct, total_pct, sales_share, manager_share, mk_campaign_share
      FROM commission_projects WHERE id = $1`, [id])).rows[0];
    assert.deepEqual(Object.values(await p(ex)).map(Number), [0.2, 0.1, 0, 4.7, 5, 6.6667, 3.3333, 0], 'the % unchanged; 0.2% of a 3% contract = 6.67% of it');
    assert.deepEqual(Object.values(await p(mk)).map(Number), [0.3, 0.15, 0, 1.05, 1.5, 20, 10, 0], 'of its 1.5%');
    const u = async (id: string) => (await h2.db.query(`SELECT sales_pct, manager_pct, mk_pct, partner_pct FROM ex_units WHERE id = $1`, [id])).rows[0];
    assert.deepEqual(Object.values(await u(open)).map(Number), [0.2, 0.1, 0.5, 0], 'an open reservation is not touched');
    assert.deepEqual(Object.values(await u(done)).map(Number), [0.2, 0.1, 0, 0]);
    assert.deepEqual(Object.values(await u(gone)).map(Number), [0.2, 0.1, 0, 0]);
    // safe to re-run
    await h2.db.query(readFileSync(new URL('../../db/migrations/115_commission_shares.sql', import.meta.url), 'utf8'));
    assert.deepEqual(Object.values(await p(ex)).map(Number), [0.2, 0.1, 0, 4.7, 5, 6.6667, 3.3333, 0]);
  } finally { await h2.close(); }
});

test('an existing project (0.2% / 0.1% of the price) edited for its name only: its % stay exactly as they were', async () => {
  const pr = await h.call(c.t.owner, 'POST', '/exclusive/projects', { name: 'برج بنسب قديمة', ownerName: 'أ. سامي', ownerPhone: '0100', salesPct: 0.2, managerPct: 0.1 });
  assert.equal(pr.status, 201, JSON.stringify(pr.body));
  assert.deepEqual([pr.body.project.salesShare, pr.body.project.managerShare], [6.6667, 3.3333], 'written as a share of the 3%');
  const ed = await h.call(c.t.owner, 'PATCH', `/exclusive/projects/${pr.body.project.id}`, { name: 'برج بنسب قديمة ٢' });
  assert.equal(ed.status, 200, JSON.stringify(ed.body));
  assert.deepEqual([ed.body.project.salesPct, ed.body.project.managerPct, ed.body.project.companyPct], [0.2, 0.1, 4.7]);
});
