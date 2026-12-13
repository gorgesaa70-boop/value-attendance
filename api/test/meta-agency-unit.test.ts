import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  accountNumber, agencyCan, deliveryStatus, budgetAmount, companyActor, companyNonceHash, lifecycleFromMeta, mergeSightings, metaErrorInfo, operatingDuration,
  parseCompanyActor, relationOf, runState, runStep, usableForAds, type Run,
} from '../src/lib/meta-agency.ts';

/** lib/meta-agency.ts: the pure rules of the agency Meta integration, read-only scope (124) — no network, no database */
const NOW = new Date('2026-12-12T10:00:00Z');
const d = (s: string) => new Date(s);

test('roles: read and import for every role; connecting, selecting assets and associating for managers and the company itself', () => {
  for (const r of ['owner', 'manager', 'media_buyer'] as const) {
    for (const a of ['connection.view', 'assets.view', 'campaign.view', 'campaign.import', 'insights.view', 'jobs.view'] as const) assert.equal(agencyCan(r, a), true, `${r} ${a}`);
  }
  for (const a of ['connection.manage', 'assets.assign', 'campaign.link'] as const) {
    assert.equal(agencyCan('owner', a), true, a); assert.equal(agencyCan('manager', a), true, a); assert.equal(agencyCan('media_buyer', a), false, a);
  }
  assert.equal(agencyCan('hacker' as any, 'campaign.view'), false);
  assert.equal(agencyCan('owner', 'campaign.publish' as any), false, 'publishing is not an action any more');
});

test('OAuth actor: a company state names the company and the person; anything else is refused', () => {
  const co = '11111111-1111-4111-8111-111111111111'; const u = '22222222-2222-4222-8222-222222222222';
  assert.deepEqual(parseCompanyActor(companyActor(co, null)), { companyId: co, userId: null });
  assert.deepEqual(parseCompanyActor(companyActor(co, u)), { companyId: co, userId: u });
  for (const bad of [co, `co:${co}`, `co:${co}:x`, `co:not-a-uuid-at-all-0000000000000000:owner`, `co:${co}:owner:extra`]) assert.equal(parseCompanyActor(bad), null, bad);
  assert.notEqual(companyNonceHash(companyActor(co, null), 'n'), companyNonceHash(companyActor(co, u), 'n'), 'the nonce is bound to the person');
});

test('discovery: strongest access wins, the owning portfolio is kept as a fact, disabled ad accounts are unavailable, page tasks decide advertising', () => {
  const m = mergeSightings([
    { kind: 'ad_account', id: '100', name: 'A', access: 'AGENCY_ACCESS', accountStatus: 1 },
    { kind: 'ad_account', id: '100', name: '', access: 'OWNED', currency: 'EGP', ownerBusinessId: '7001' },
    { kind: 'ad_account', id: '200', name: 'Closed', access: 'OWNED', accountStatus: 101 },
    { kind: 'ad_account', id: '300', name: 'Pending', access: 'PENDING' },
    { kind: 'page', id: '400', name: 'P', access: 'AGENCY_ACCESS', tasks: ['ANALYZE'] },
    { kind: 'page', id: 'bad', name: 'x', access: 'OWNED' },
  ]);
  const by = Object.fromEntries(m.map((s) => [s.id, s]));
  assert.equal(by['100'].access, 'OWNED'); assert.equal(by['100'].name, 'A'); assert.equal(by['100'].currency, 'EGP'); assert.equal(by['100'].ownerBusinessId, '7001');
  assert.equal(by['200'].access, 'UNAVAILABLE');
  assert.equal(by['300'].access, 'PENDING');
  assert.equal(by.bad, undefined, 'a non-numeric id is never kept');
  assert.equal(usableForAds(by['400']), false, 'a page whose tasks do not include ADVERTISE');
  assert.equal(usableForAds({ kind: 'page', access: 'AGENCY_ACCESS', tasks: ['ADVERTISE'] }), true);
  for (const a of ['PENDING', 'REVOKED', 'UNAVAILABLE'] as const) assert.equal(usableForAds({ kind: 'ad_account', access: a }), false, a);
  assert.equal(accountNumber('act_3001'), '3001'); assert.equal(accountNumber('act_x'), null);
});

test('relation: a Value page is Value\'s whatever Meta says; «owned» only through an office-verified portfolio; access is never ownership', () => {
  const verified = new Set(['7001']); const brand = new Set(['5001']);
  assert.equal(relationOf({ kind: 'page', externalId: '5001', ownerBusinessId: '7001' }, verified, brand), 'brand');
  assert.equal(relationOf({ kind: 'ad_account', externalId: '3001', ownerBusinessId: '7001' }, verified, brand), 'owned');
  assert.equal(relationOf({ kind: 'ad_account', externalId: '3001', ownerBusinessId: '7009' }, verified, brand), 'access', 'an unverified portfolio');
  assert.equal(relationOf({ kind: 'ad_account', externalId: '3001', ownerBusinessId: null, businessId: '7001' }, verified, brand), 'access',
    'a portfolio that only lists it as a client account');
  assert.equal(relationOf({ kind: 'page', externalId: '5099', ownerBusinessId: '7001' }, verified, brand), 'owned');
});

test('state: ACTIVE runs unless its schedule says otherwise; paused / archived / deleted stop; anything else is no conclusion', () => {
  assert.equal(runState('ACTIVE', d('2026-12-10T00:00:00Z'), null, NOW), 'running');
  assert.equal(runState('ACTIVE', d('2026-12-20T00:00:00Z'), null, NOW), 'stopped', 'scheduled, not started');
  assert.equal(runState('ACTIVE', d('2026-12-01T00:00:00Z'), d('2026-12-11T00:00:00Z'), NOW), 'stopped', 'ended by schedule');
  for (const e of ['PAUSED', 'CAMPAIGN_PAUSED', 'ARCHIVED', 'DELETED']) assert.equal(runState(e, null, null, NOW), 'stopped', e);
  for (const e of ['IN_PROCESS', 'WITH_ISSUES', null, 'SOMETHING_NEW']) assert.equal(runState(e, null, null, NOW), 'unknown', String(e));
});

test('periods: the first opens at Meta\'s start when given; a stop by schedule uses Meta\'s stop_time; a pause is an observation; closed periods are never changed', () => {
  const start = d('2026-12-10T08:00:00Z');
  assert.deepEqual(runStep({ open: null, anyRun: false, effective: 'ACTIVE', start, stop: null, now: NOW }), { kind: 'open', startedAt: start, startBasis: 'meta_start_time' });
  assert.deepEqual(runStep({ open: null, anyRun: true, effective: 'ACTIVE', start, stop: null, now: NOW }), { kind: 'open', startedAt: NOW, startBasis: 'observed' },
    'a resumption opens at the observation, never at the first start again');
  const open: Run = { startedAt: start, startBasis: 'meta_start_time', lastSeenRunningAt: d('2026-12-11T00:00:00Z'), stoppedAt: null, stopBasis: null };
  assert.deepEqual(runStep({ open, anyRun: true, effective: 'ACTIVE', start, stop: null, now: NOW }), { kind: 'seen', at: NOW });
  assert.deepEqual(runStep({ open, anyRun: true, effective: 'PAUSED', start, stop: null, now: NOW }), { kind: 'close', stoppedAt: NOW, stopBasis: 'observed' });
  const stop = d('2026-12-12T00:00:00Z');
  assert.deepEqual(runStep({ open, anyRun: true, effective: 'ACTIVE', start, stop, now: NOW }), { kind: 'close', stoppedAt: stop, stopBasis: 'meta_stop_time' });
  assert.deepEqual(runStep({ open, anyRun: true, effective: 'PAUSED', start, stop, now: NOW }), { kind: 'close', stoppedAt: NOW, stopBasis: 'observed' },
    'paused: the stop_time is not what stopped it');
  assert.deepEqual(runStep({ open, anyRun: true, effective: 'WITH_ISSUES', start, stop: null, now: NOW }), { kind: 'seen', at: open.lastSeenRunningAt }, 'no conclusion');
  assert.deepEqual(runStep({ open: null, anyRun: false, effective: 'ACTIVE', start, stop, now: NOW }), { kind: 'closed_period', startedAt: start, stoppedAt: stop });
  assert.deepEqual(runStep({ open: null, anyRun: false, effective: 'PAUSED', start, stop: null, now: NOW }), { kind: 'none' }, 'first seen paused: Meta does not say when it ran');
  assert.deepEqual(runStep({ open: null, anyRun: true, effective: 'PAUSED', start, stop: null, now: NOW }), { kind: 'none' });
});

test('duration: the sum of the periods (a running one up to now); stopped time excluded; approximate when a boundary was observed', () => {
  assert.equal(operatingDuration([], NOW), null);
  const runs: Run[] = [
    { startedAt: d('2026-12-01T00:00:00Z'), startBasis: 'meta_start_time', lastSeenRunningAt: d('2026-12-03T00:00:00Z'), stoppedAt: d('2026-12-03T00:00:00Z'), stopBasis: 'meta_stop_time' },
    { startedAt: d('2026-12-11T10:00:00Z'), startBasis: 'observed', lastSeenRunningAt: NOW, stoppedAt: null, stopBasis: null },
  ];
  assert.deepEqual(operatingDuration(runs, NOW), { ms: 3 * 86_400_000, days: 3, approximate: true, running: true });
  assert.deepEqual(operatingDuration([runs[0]], NOW), { ms: 2 * 86_400_000, days: 2, approximate: false, running: false });
  // review 2026-12-12: first read on 12-02, after Meta's start on 12-01 — pauses before 12-02 were never seen: not exact
  assert.equal(operatingDuration([runs[0]], NOW, d('2026-12-02T00:00:00Z'))!.approximate, true);
  // first read within the hour after the start: observed from its start, still exact
  assert.equal(operatingDuration([runs[0]], NOW, d('2026-12-01T00:30:00Z'))!.approximate, false);
});

test('budgets: Meta\'s minor unit; currencies without minor units are not divided', () => {
  assert.equal(budgetAmount(50000, 'EGP'), 500);
  assert.equal(budgetAmount(12345, 'usd'), 123.45);
  assert.equal(budgetAmount(5000, 'JPY'), 5000);
  assert.equal(budgetAmount(null, 'EGP'), null);
  assert.equal(lifecycleFromMeta('ACTIVE', 'CAMPAIGN_PAUSED'), 'ACTIVE');
  assert.equal(lifecycleFromMeta('PAUSED', 'PAUSED'), 'PAUSED');
  assert.equal(lifecycleFromMeta('ACTIVE', 'DELETED'), 'ARCHIVED');
});

test('Meta errors: diagnostics without tokens', () => {
  const e: any = Object.assign(new Error('Invalid parameter access_token=EAAsecretsecretsecret'), { metaCode: 100, metaSubcode: 1885183, metaUserTitle: 'Budget too low',
    metaUserMessage: 'Raise it', httpStatus: 400 });
  const info = metaErrorInfo(e, (x: any) => String(x?.message ?? x).replace(/access_token=[^&\s]+/g, 'access_token=[redacted]'), NOW);
  assert.equal(info.code, 100); assert.equal(info.subcode, 1885183); assert.equal(info.userTitle, 'Budget too low');
  assert.ok(!JSON.stringify(info).includes('EAAsecret'));
});

test('delivery: an ACTIVE campaign whose ad sets are all paused / archived / deleted is ADSETS_PAUSED; anything else keeps its own status', () => {
  assert.equal(deliveryStatus('ACTIVE', ['PAUSED', 'ARCHIVED', 'DELETED']), 'ADSETS_PAUSED');
  assert.equal(deliveryStatus('ACTIVE', ['PAUSED', 'ACTIVE']), 'ACTIVE');
  assert.equal(deliveryStatus('ACTIVE', ['PAUSED', 'IN_PROCESS']), 'ACTIVE', 'an unknown ad-set state draws no conclusion');
  assert.equal(deliveryStatus('ACTIVE', []), 'ACTIVE', 'no ad sets read: the campaign decides');
  assert.equal(deliveryStatus('ACTIVE', null), 'ACTIVE');
  assert.equal(deliveryStatus('PAUSED', ['ACTIVE']), 'PAUSED');
  assert.equal(runState('ADSETS_PAUSED', null, null, NOW), 'stopped');
});
