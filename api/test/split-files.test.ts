import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { harness, type Harness } from './helpers.ts';
import { FILE_TABLE, FILE_DOMAIN } from '../src/split/file-domains.ts';
import { DOMAINS, TABLE_DOMAIN } from '../src/db-domains.ts';
import { placement } from '../src/split/layout.ts';
import { INLINE_COLUMNS, HTML_IMAGE_CATEGORIES } from '../src/lib/files-backfill.ts';
import { migrate } from '../src/migrate-core.ts';

/**
 * The domain-local file registry (split/file-domains.ts) against the migrated database itself (091):
 * every file category has exactly one home, every link into file_objects is a known one, a file links to at most one row,
 * and the database that holds a category's records is the only one that writes the linking rows.
 */
let h: Harness;
before(async () => { h = await harness('2026-12-11T08:00:00Z'); await migrate(h.db); });   // every migration (091 included)
after(async () => { await h.close(); });

test('FILE_TABLE is exactly file_is_referenced() of 091 (category → table.column)', async () => {
  const def = (await h.db.query(`SELECT pg_get_functiondef('file_is_referenced(uuid, text)'::regprocedure) AS d`)).rows[0].d as string;
  const inDb = Object.fromEntries([...def.matchAll(/WHEN '([a-z_]+)' THEN tbl := '([a-z_]+)'; col := '([a-z_]+)'/g)].map((m) => [m[1], { table: m[2], column: m[3] }]));
  assert.ok(Object.keys(inDb).length >= 16);
  assert.deepEqual(inDb, { ...FILE_TABLE });
});

test('every link into file_objects is a mapped (category, table, column); no table links two categories', async () => {
  const links = (await h.db.query(`
    SELECT c.relname AS t, (regexp_match(pg_get_triggerdef(g.oid), 'file_ref_sync\\(''([a-z_]+)'', ''([a-z_]+)''')) AS m
      FROM pg_trigger g JOIN pg_class c ON c.oid = g.tgrelid
     WHERE NOT g.tgisinternal AND g.tgfoid = 'file_ref_sync'::regproc`)).rows.map((r) => ({ table: r.t, category: r.m[0], column: r.m[1] }));
  const want = Object.entries(FILE_TABLE).map(([category, x]) => ({ table: x.table, category, column: x.column }));
  const key = (x: { table: string; category: string; column: string }) => `${x.category}:${x.table}.${x.column}`;
  assert.deepEqual(links.map(key).sort(), want.map(key).sort());
  const perTable = new Map<string, Set<string>>();
  for (const l of links) perTable.set(l.table, (perTable.get(l.table) ?? new Set()).add(l.category));
  for (const [t, cats] of perTable) assert.equal(cats.size, 1, `${t} links ${[...cats]}`);
  // and every uuid column named *_file_id is one of them (a new one cannot be added without a home)
  const cols = (await h.db.query(`SELECT table_name AS t, column_name AS c FROM information_schema.columns
      WHERE table_schema = 'public' AND data_type = 'uuid' AND (column_name LIKE '%\\_file\\_id'
        OR (column_name = 'file_id' AND table_name NOT IN ('file_objects', 'file_purge_log', 'file_backfill')))`)).rows.map((r) => `${r.t}.${r.c}`);
  // meta_ad_creatives.image_file_id (main's 122): never linked (no 091 trigger, review F-3) and no longer written since 124
  // (Meta read-only scope); crm holds both it and marketing_company_file, so it cannot point across databases
  const UNLINKED = ['meta_ad_creatives.image_file_id'];
  assert.deepEqual(cols.filter((c) => !UNLINKED.includes(c)).sort(), want.map((x) => `${x.table}.${x.column}`).sort());
});

test('a file links to at most one row (ref_count 0..1) and only a verified file of its own category (091 guards)', async () => {
  const checks = (await h.db.query(`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conrelid = 'file_objects'::regclass AND contype = 'c'`)).rows.map((r) => r.d as string);
  assert.ok(checks.includes('CHECK (((ref_count >= 0) AND (ref_count <= 1)))'), checks.join('\n'));
  const fn = (await h.db.query(`SELECT pg_get_functiondef('file_ref_sync()'::regprocedure) AS d`)).rows[0].d as string;
  assert.match(fn, /status = 'verified' AND category = cat AND ref_count = 0/);
});

test('each category has ONE database: the owner of its table; the other databases hold that table only as a copy or not at all', () => {
  for (const [cat, { table }] of Object.entries(FILE_TABLE)) {
    const home = FILE_DOMAIN[cat];
    assert.equal(home, TABLE_DOMAIN.get(table), cat);
    for (const d of DOMAINS) {
      const p = placement(table, d);
      if (d === home) assert.equal(p, 'own', `${cat} in ${d}`);
      else assert.ok(p === 'replica' || p === 'absent', `${cat}: ${table} is ${p} in ${d}`);
    }
  }
  // the old-file backfill knows the same homes (the 2 HTML image categories have no bytes column: html-backfill.ts)
  assert.deepEqual(INLINE_COLUMNS.map((c) => `${c.category}:${c.table}`).sort(),
    Object.entries(FILE_TABLE).filter(([c]) => !HTML_IMAGE_CATEGORIES.includes(c as any)).map(([c, x]) => `${c}:${x.table}`).sort());
});
