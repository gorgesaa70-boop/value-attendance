import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { harness, cast, type Harness } from './helpers.ts';
import { MIGRATIONS_DIR } from '../src/migrate-core.ts';

/**
 * Proposed 122 (owner decision 2026-11-30): every delete inside the app becomes an archive. The row leaves the screens
 * as before, but a full copy is kept in archived_rows — for API deletes, cascaded children and the owner's TRUNCATE
 * reset — and the archive itself can never be changed, emptied or read by the runtime role.
 * (Its rollback is never executed here — repository rule; test/migration-rollback-static.test.ts checks it as text.)
 */
const PROPOSED = join(MIGRATIONS_DIR, '..', 'proposed');
const SQL_105 = readFileSync(join(PROPOSED, '122_archive_instead_of_delete.sql'), 'utf8');

let h: Harness; let c: Awaited<ReturnType<typeof cast>>;
before(async () => {
  h = await harness('2026-11-10T09:00:00Z');
  c = await cast(h);
  // the template may already carry 122 (TEST_EXTRA_MIGRATIONS run); applying it again must be harmless
  await h.db.query(SQL_105);
});
after(async () => { await h.close(); });

const archived = async (table: string) =>
  (await h.db.query(`SELECT row_key, row_data, via FROM archived_rows WHERE table_name = $1 ORDER BY id`, [table])).rows;

test('122 covers every table except the short-lived security tables, and is idempotent', async () => {
  assert.deepEqual((await h.db.query(`SELECT * FROM archive_uncovered_tables()`)).rows, []);
  await h.db.query(SQL_105);
  const n = (await h.db.query(`SELECT count(*)::int AS n FROM pg_trigger WHERE tgname = 'zz_archive_before_delete'`)).rows[0].n;
  const tables = (await h.db.query(`SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = 'public'
      AND tablename <> ALL (archive_excluded_tables())`)).rows[0].n;
  assert.equal(n, tables, 'one delete trigger per table, never twice');
  for (const t of ['sessions', 'password_otps', 'action_otps', 'login_throttle'])
    assert.equal((await h.db.query(`SELECT count(*)::int AS n FROM pg_trigger tr JOIN pg_class c ON c.oid = tr.tgrelid
        WHERE c.relname = $1 AND tr.tgname LIKE 'zz_archive%'`, [t])).rows[0].n, 0, `${t} is not archived`);
});

test('a delete from the app (holiday) is archived with the whole row', async () => {
  const r = await h.call(c.t.hr, 'POST', '/holidays', { day: '2026-12-25', name: 'إجازة للأرشيف' });
  assert.equal(r.status, 201);
  assert.equal((await h.call(c.t.hr, 'DELETE', `/holidays/${r.body.holiday.id}`)).status, 200);
  assert.equal((await h.db.query(`SELECT count(*)::int AS n FROM holidays WHERE id = $1`, [r.body.holiday.id])).rows[0].n, 0, 'gone from the screens');
  const a = await archived('holidays');
  assert.equal(a.length, 1);
  assert.deepEqual(a[0].row_key, { id: r.body.holiday.id });
  assert.equal(a[0].row_data.name, 'إجازة للأرشيف');
  assert.equal(a[0].via, 'delete');
});

test('cascaded children are archived with their parent; composite keys are kept', async () => {
  // a parent and a child with ON DELETE CASCADE and a composite key (like role_permissions → roles, ex_unit_files → ex_units)
  await h.db.query(`CREATE TABLE zz_parent (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text);
    CREATE TABLE zz_child (parent_id uuid REFERENCES zz_parent (id) ON DELETE CASCADE, k text, v int, PRIMARY KEY (parent_id, k));
    SELECT archive_attach_all();`);
  const p = (await h.db.query(`INSERT INTO zz_parent (name) VALUES ('أب') RETURNING id`)).rows[0].id;
  await h.db.query(`INSERT INTO zz_child VALUES ($1, 'a', 1), ($1, 'b', 2)`, [p]);
  await h.db.query(`DELETE FROM zz_parent WHERE id = $1`, [p]);
  assert.equal((await archived('zz_parent')).length, 1);
  const kids = await archived('zz_child');
  assert.equal(kids.length, 2, 'both cascaded children are archived');
  assert.deepEqual(kids.map((x: any) => x.row_key), [{ parent_id: p, k: 'a' }, { parent_id: p, k: 'b' }]);
  await h.db.query(`DROP TABLE zz_child; DROP TABLE zz_parent`);
});

test('TRUNCATE (the owner reset path) keeps a copy of every row first', async () => {
  for (const d of ['2027-01-01', '2027-01-02', '2027-01-03']) await h.db.query(`INSERT INTO holidays (day, name) VALUES ($1, 'ب')`, [d]);
  const n = (await h.db.query(`SELECT count(*)::int AS n FROM holidays`)).rows[0].n;
  await h.db.query(`TRUNCATE holidays`);
  const t = (await h.db.query(`SELECT count(*)::int AS n FROM archived_rows WHERE table_name = 'holidays' AND via = 'truncate'`)).rows[0].n;
  assert.equal(t, n, 'every truncated row is in the archive');
});

test('archive_restore puts a row back exactly once', async () => {
  const id = (await h.db.query(`SELECT id FROM archived_rows WHERE table_name = 'holidays' AND via = 'delete' ORDER BY id LIMIT 1`)).rows[0].id;
  await h.db.query(`SELECT archive_restore($1)`, [id]);
  assert.equal((await h.db.query(`SELECT count(*)::int AS n FROM holidays WHERE name = 'إجازة للأرشيف'`)).rows[0].n, 1);
  await assert.rejects(h.db.query(`SELECT archive_restore($1)`, [id]), /already restored/);
});

test('the archive is append-only: no update, delete or truncate', async () => {
  await assert.rejects(h.db.query(`UPDATE archived_rows SET via = 'delete'`), /append-only/);
  await assert.rejects(h.db.query(`DELETE FROM archived_rows`), /append-only/);
  await assert.rejects(h.db.query(`TRUNCATE archived_rows CASCADE`), /append-only/);
  await assert.rejects(h.db.query(`DELETE FROM archive_restores`), /append-only/);
});

test('the runtime role cannot read the archive but its deletes are still archived', async () => {
  await h.db.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'va_arch_rt') THEN
      CREATE ROLE va_arch_rt NOLOGIN; END IF; EXCEPTION WHEN unique_violation OR duplicate_object THEN NULL; END $$`);
  await h.db.query(`GRANT USAGE ON SCHEMA public TO va_arch_rt; GRANT SELECT, INSERT, DELETE ON holidays TO va_arch_rt`);
  await h.db.tx(async (q) => {
    await q.query(`SET LOCAL ROLE va_arch_rt`);
    await q.query(`SELECT set_config('app.actor', 'tester', true)`);
    await q.query(`INSERT INTO holidays (day, name) VALUES ('2027-05-01', 'دور التشغيل')`);
    await q.query(`DELETE FROM holidays WHERE name = 'دور التشغيل'`);
    await q.query(`SAVEPOINT s`);
    await assert.rejects(q.query(`SELECT 1 FROM archived_rows LIMIT 1`), /permission denied/);
    await q.query(`ROLLBACK TO SAVEPOINT s`);
    await q.query(`RESET ROLE`);
  });
  const a = (await h.db.query(`SELECT archived_by, app_actor FROM archived_rows WHERE row_data->>'name' = 'دور التشغيل'`)).rows;
  assert.equal(a.length, 1);
  assert.equal(a[0].app_actor, 'tester');
});

test('a table added later is covered by archive_attach_all()', async () => {
  await h.db.query(`CREATE TABLE zz_later (id serial PRIMARY KEY, v text)`);
  assert.deepEqual((await h.db.query(`SELECT * FROM archive_uncovered_tables()`)).rows.map((r: any) => Object.values(r)[0]), ['zz_later']);
  assert.deepEqual((await h.db.query(`SELECT * FROM archive_attach_all()`)).rows.map((r: any) => Object.values(r)[0]), ['zz_later']);
  await h.db.query(`INSERT INTO zz_later (v) VALUES ('x'); DELETE FROM zz_later`);
  assert.equal((await archived('zz_later')).length, 1);
  await h.db.query(`DROP TABLE zz_later`);
});
