import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { harness } from './helpers.ts';
import { TABLE_DOMAIN, IN_EVERY_DATABASE, DOMAINS } from '../src/db-domains.ts';
import { resolveDomainUrls, createDbs, singleDbs, URL_VARIABLE, splitEnabled, splitSetting } from '../src/db-split.ts';
import { sqlUses, crossDomain } from '../src/lib/sql-domains.ts';
import type { Db } from '../src/db.ts';

/** Phase 0 of the 4-database plan: every table has exactly one home, and the connection layer never half-splits. */
const HERE = dirname(fileURLToPath(import.meta.url));

test('every table of every migration belongs to exactly one domain (or to every database)', async () => {
  const h = await harness('2026-11-30T08:00:00Z', { migrationsExcept: [] });   // all of db/migrations, as a deploy applies them
  try {
    const tables = (await h.db.query(`SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY 1`)).rows.map((r: any) => r.tablename);
    const homeless = tables.filter((t: string) => !TABLE_DOMAIN.has(t) && !(IN_EVERY_DATABASE as readonly string[]).includes(t));
    assert.deepEqual(homeless, [], 'add each new table to src/db-domains.ts');
    const count = (d: string) => tables.filter((t: string) => TABLE_DOMAIN.get(t) === d).length;
    assert.deepEqual(Object.fromEntries(DOMAINS.map((d) => [d, count(d)])), { core: 52, crm: 52, finance: 42, realestate: 12 });   // 132 (WhatsApp Cloud): +5 crm; 122–124 (multi-agency Meta, main): +15 crm; R2-only 125: +1 core (app_doc_images), +1 core (job_runs, 131), +1 finance (project_form_images); core +6: the internal wallet (102); 107–121: +3 app_doc core, +4 finance (project forms, spend reports), +1 crm, +2 realestate; file_objects/file_purge_log every db
    // production also applied 099 / 100 from db/proposed (2026-11-30): their tables have a home too
    for (const t of ['kpi_templates', 'kpi_template_items', 'kpi_periods', 'kpi_period_events', 'kpi_m100_owned_definitions']) assert.equal(TABLE_DOMAIN.get(t), 'core', t);
  } finally { await h.close(); }
});

test('the real-estate money tables live in finance (one database per money operation)', () => {
  for (const t of ['unit_sales', 'sale_installments', 'ex_installments', 'ex_payments', 'ex_commission_transfers', 'brokerage_shares', 'cash_receipts', 'cash_expenses'])
    assert.equal(TABLE_DOMAIN.get(t), 'finance', t);
  // the two sale records go with their money (phase 1): an exclusive unit's sale and a brokerage deal
  for (const t of ['ex_units', 'brokerage_deals']) assert.equal(TABLE_DOMAIN.get(t), 'finance', t);
  for (const t of ['developers', 'commission_projects', 'ex_inventory', 'brokerage_listings']) assert.equal(TABLE_DOMAIN.get(t), 'realestate', t);
});

test('single-database build: every domain uses DATABASE_URL whatever the domain variables say', () => {
  const r = resolveDomainUrls({ DATABASE_URL: 'postgres://a/main', DATABASE_URL_CRM: 'postgres://b/crm', DATABASE_URL_FINANCE: 'postgres://a/main' });
  assert.deepEqual(r.urls, { core: 'postgres://a/main', crm: 'postgres://a/main', finance: 'postgres://a/main', realestate: 'postgres://a/main' });
  assert.deepEqual(r.ignored, ['DATABASE_URL_CRM']);
  assert.throws(() => resolveDomainUrls({}), /DATABASE_URL is not set/);
});

test('split build: all four variables, never a half split or none', () => {
  const all = Object.fromEntries(DOMAINS.map((d) => [URL_VARIABLE[d], `postgres://h/${d}`]));
  assert.deepEqual(resolveDomainUrls(all, true).urls, { core: 'postgres://h/core', crm: 'postgres://h/crm', finance: 'postgres://h/finance', realestate: 'postgres://h/realestate' });
  assert.throws(() => resolveDomainUrls({ DATABASE_URL: 'postgres://h/x' }, true), /all of/);   // split on, no domain URLs ⇒ refuse
  assert.throws(() => resolveDomainUrls({ DATABASE_URL: 'postgres://h/x', DATABASE_URL_CRM: 'postgres://h/crm' }, true), /all of/);
});

test('one pool per distinct database; singleDbs shares the one db', () => {
  let made = 0;
  const fake = (): Db => ({ query: async () => ({ rows: [], rowCount: 0 }), tx: async (fn) => fn(fake()), end: async () => {} }) as Db;
  const dbs = createDbs({ core: 'u1', crm: 'u1', finance: 'u2', realestate: 'u1' }, () => { made++; return fake(); });
  assert.equal(made, 2);
  assert.ok(dbs.sameDatabase('core', 'crm'));
  assert.ok(!dbs.sameDatabase('core', 'finance'));
  assert.equal(dbs.of('realestate'), dbs.core);
  const one = fake(); const s = singleDbs(one);
  for (const d of DOMAINS) assert.equal(s.of(d), one);
});

test('cross-database SQL never grows (phase 1 lowers this baseline module by module)', () => {
  const base = JSON.parse(readFileSync(join(HERE, 'fixtures', 'cross-domain-baseline.json'), 'utf8'));
  const now = crossDomain(sqlUses(join(HERE, '..', 'src')));
  const grown: string[] = [];
  for (const [f, n] of Object.entries(now.crossPerFile)) if (n > (base.crossPerFile[f] ?? 0)) grown.push(`${f}: ${base.crossPerFile[f] ?? 0} → ${n}`);
  assert.deepEqual(grown, [], 'a new statement joins tables of two databases: query each database separately and merge in code');
  assert.ok(now.business <= base.business, `business cross-database statements ${base.business} → ${now.business}`);
});

test('SPLIT_ENABLED: only the exact value "true" turns the split on; everything else is the legacy single database', () => {
  for (const v of [undefined, '', 'false', '0', '1', 'TRUE', 'True', ' true', 'true ', 'yes', 'on'])
    assert.equal(splitEnabled({ SPLIT_ENABLED: v }), false, JSON.stringify(v));
  assert.equal(splitEnabled({}), false);
  assert.equal(splitEnabled({ SPLIT_ENABLED: 'true' }), true);
  assert.equal(splitSetting({}), 'off'); assert.equal(splitSetting({ SPLIT_ENABLED: 'false' }), 'off');
  assert.equal(splitSetting({ SPLIT_ENABLED: 'true' }), 'on'); assert.equal(splitSetting({ SPLIT_ENABLED: 'TRUE' }), 'invalid');
  // off ⇒ the four domain variables are ignored, every domain on DATABASE_URL
  const four = { DATABASE_URL: 'postgres://h/x', DATABASE_URL_CORE: 'postgres://h/core', DATABASE_URL_CRM: 'postgres://h/crm', DATABASE_URL_FINANCE: 'postgres://h/finance', DATABASE_URL_REALESTATE: 'postgres://h/realestate' };
  assert.equal(new Set(Object.values(resolveDomainUrls(four, splitEnabled({ SPLIT_ENABLED: 'yes' })).urls)).size, 1);
});
