import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { harness, cast, type Harness } from './helpers.ts';
import { createDb, type Db } from '../src/db.ts';
import { R2Client } from '../src/lib/r2.ts';
import { backupDatabase, decrypt, backupKey } from '../src/split/backup.ts';
import { tables, tableInfo, digest, stripSessionSettings } from '../src/split/tool.ts';

/**
 * The daily backup to R2: a full pg_dump, encrypted, written once (never over another object), read back and checked;
 * opened with tools/split/backup-open.mjs and restored into an empty database, every table equal to the original.
 * R2 is an in-memory stand-in behind the real client (signed requests, real status codes).
 */
const ADMIN = process.env.TEST_PG_URL ?? 'postgres://postgres:dev@127.0.0.1:5433/postgres';
const urlOf = (n: string) => { const u = new URL(ADMIN); u.pathname = '/' + n; return u.toString(); };
const objects = new Map<string, Uint8Array>();
const fakeFetch = (async (url: string, init: RequestInit) => {
  const key = new URL(url).pathname;
  const h = init.headers as Record<string, string>;
  assert.match(h.authorization, /^AWS4-HMAC-SHA256 /);
  if (init.method === 'DELETE') assert.fail('a backup never deletes');
  if (init.method === 'PUT') {
    if (h['if-none-match'] === '*' && objects.has(key)) return new Response('<Error><Code>PreconditionFailed</Code></Error>', { status: 412 });
    objects.set(key, new Uint8Array(init.body as Uint8Array));
    return new Response(null, { status: 200 });
  }
  const o = objects.get(key);
  if (!o) return new Response(null, { status: 404 });
  return new Response(o as unknown as BodyInit, { status: 200 });
}) as unknown as typeof fetch;
const r2 = new R2Client({ accountId: 'a'.repeat(32), accessKeyId: 'AKID', secretAccessKey: 'SECRET', bucket: 'valunivo-files', jurisdiction: 'eu' }, fakeFetch);
const KEY_B64 = randomBytes(32).toString('base64');

let h: Harness; const restored = 'bk_restore_' + randomBytes(4).toString('hex'); let rdb: Db;
before(async () => { h = await harness('2026-03-10T08:00:00Z', { migrationsExcept: [] }); await cast(h); });
after(async () => {
  await rdb?.end();
  const a = createDb(ADMIN, 1); await a.query(`DROP DATABASE IF EXISTS ${restored} WITH (FORCE)`); await a.end();
  await h.close();
});

test('no key, no backup: it never leaves unencrypted', () => {
  assert.throws(() => backupKey(''), /never leaves unencrypted/);
});

test('backup → R2 (encrypted, never overwritten) → open → restore: every table equal', async () => {
  const now = new Date('2026-11-30T01:17:00Z');
  const r = await backupDatabase({ label: 'finance', url: urlOf(h.dbName), r2, key: backupKey(KEY_B64), now });
  assert.equal(r.key, 'backups/finance/2026/11/20261130-011700-dump');
  assert.ok(objects.has('/valunivo-files/backups/finance/2026/11/20261130-011700-dump'));
  assert.ok(objects.has('/valunivo-files/backups/finance/2026/11/20261130-011700-manifest'));
  const sealed = Buffer.from(objects.get('/valunivo-files/backups/finance/2026/11/20261130-011700-dump')!);
  assert.ok(!sealed.includes(Buffer.from('employees')), 'nothing readable in the stored object');
  assert.throws(() => decrypt(sealed, randomBytes(32)), 'a wrong key opens nothing');
  // the same name again is refused by the store (If-None-Match): an existing backup is never replaced
  await assert.rejects(backupDatabase({ label: 'finance', url: urlOf(h.dbName), r2, key: backupKey(KEY_B64), now }), /storage put failed/);
  // open with the owner's tool, restore into an empty database
  const dir = mkdtempSync(join(tmpdir(), 'bk-'));
  try {
    writeFileSync(join(dir, 'x-dump'), sealed);
    execFileSync(process.execPath, [new URL('../../tools/split/backup-open.mjs', import.meta.url).pathname, join(dir, 'x-dump'), join(dir, 'x.dump')],
      { env: { ...process.env, BACKUP_ENCRYPTION_KEY: KEY_B64 }, stdio: 'pipe' });
    const a = createDb(ADMIN, 1); await a.query(`CREATE DATABASE ${restored}`); await a.end();
    // pg_restore → SQL → psql: the same restore, readable by an older server too (stripSessionSettings)
    const sql = execFileSync(process.env.PG_RESTORE ?? 'pg_restore', ['--no-owner', '-f', '-', join(dir, 'x.dump')], { maxBuffer: 256 * 1024 * 1024 }).toString('utf8');
    execFileSync(process.env.PSQL ?? 'psql', ['--no-psqlrc', '-v', 'ON_ERROR_STOP=1', '--single-transaction', '--quiet', '--dbname', urlOf(restored)],
      { input: stripSessionSettings(sql), stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024 });
  } finally { rmSync(dir, { recursive: true, force: true }); }
  rdb = createDb(urlOf(restored), 2);
  const names = await tables(h.db);
  assert.deepEqual(await tables(rdb), names);
  for (const t of names) {
    const a = await digest(h.db, await tableInfo(h.db, t));
    const b = await digest(rdb, await tableInfo(rdb, t));
    assert.deepEqual(b, a, t);
  }
  assert.ok(r.tables > 10);
});
