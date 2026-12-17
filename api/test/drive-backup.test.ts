import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { DriveBackupStore, driveConfigFromEnv, DRIVE_MAX_BYTES } from '../src/lib/drive-backup.ts';
import { fakeAppsScript } from './fake-apps-script.ts';

/**
 * The Drive side of the nightly backup (owner, 2026-12-17: the backups live in Google Drive): the client in
 * lib/drive-backup.ts against the REAL backup/drive-db-backup.gs, run with in-memory Google services.
 */
const SCRIPT = new URL('../../backup/drive-db-backup.gs', import.meta.url);
const URL_OK = 'https://script.google.com/macros/s/AKfycbx_TEST-123/exec';
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const fresh = () => {
  const g = fakeAppsScript(SCRIPT);
  g.run('setup');
  const token = g.props.get('BACKUP_DRIVE_TOKEN')!;
  return { g, token, store: new DriveBackupStore({ url: URL_OK, token }, g.fetch) };
};
const KEY = 'backups/daily/core/2026/12/20261217-dump';

test('setup: a private folder in My Drive, a long random token shown once in the log, the daily check scheduled', () => {
  const { g, token } = fresh();
  assert.ok(token.length >= 64 && /^[a-f0-9]+$/.test(token));
  assert.equal(g.root().name, 'VALUNIVO DB Backups');
  assert.ok(g.myDrive.folders.includes(g.root()));
  assert.ok(g.logs.some((l) => l.includes(token)));
  // running setup again keeps the same token and folder (GitHub's secret stays valid)
  const root = g.root(); g.run('setup');
  assert.equal(g.props.get('BACKUP_DRIVE_TOKEN'), token);
  assert.equal(g.root(), root);
});

test('write once, read back byte for byte, same SHA-256 on both sides', async () => {
  const { g, store } = fresh();
  const data = randomBytes(300_000);
  assert.equal(await store.head(KEY), null);
  await store.put(KEY, data, 'application/octet-stream', sha(data));
  const f = g.root().at(KEY)!;
  assert.ok(f, 'stored under backups/daily/core/2026/12/');
  assert.deepEqual(Buffer.from(f.bytes), data);
  assert.deepEqual(await store.head(KEY), { size: data.byteLength, sha256: sha(data) });
  const back = await store.get(KEY, sha(data));
  assert.deepEqual(Buffer.from(back!.data), data);
  // a second write to the same key is refused, the first copy stays
  const other = randomBytes(10);
  await assert.rejects(store.put(KEY, other, 'application/octet-stream', sha(other)), /exists/);
  assert.deepEqual(Buffer.from(g.root().at(KEY)!.bytes), data);
});

test('a wrong or missing token is refused before anything is read or written', async () => {
  const { g, token } = fresh();
  const wrong = new DriveBackupStore({ url: URL_OK, token: token.slice(0, -1) + (token.endsWith('a') ? 'b' : 'a') }, g.fetch);
  await assert.rejects(wrong.head(KEY), /unauthorized/);
  const d = randomBytes(5);
  await assert.rejects(wrong.put(KEY, d, 'x', sha(d)), /unauthorized/);
  assert.equal(g.root().at(KEY), null);
  const res = await g.fetch(URL_OK, { method: 'POST', body: JSON.stringify({ op: 'head', key: KEY }) });
  assert.equal((await res.json()).error, 'unauthorized');
});

test('only backup keys: no path tricks, nothing outside the backup folder', async () => {
  const { g, token, store } = fresh();
  for (const k of ['backups/daily/core/../../x-dump', 'other/thing-dump', 'backups/daily/core//2026-dump', 'backups/daily/Core/2026-dump']) {
    await assert.rejects(store.head(k), /unsafe backup key/, k);
    const res = await g.fetch(URL_OK, { method: 'POST', body: JSON.stringify({ token, op: 'head', key: k }) });
    assert.equal((await res.json()).error, 'bad key', k);
  }
});

test('a copy changed on the way is refused: the script checks the upload, the client checks the download', async () => {
  const { g, token, store } = fresh();
  const data = randomBytes(1000);
  // upload whose bytes do not match its SHA-256 (sent around the client, which would refuse it itself)
  const res = await g.fetch(URL_OK, { method: 'POST', body: JSON.stringify({ token, op: 'put', key: KEY, sha256: sha(randomBytes(4)), data: data.toString('base64') }) });
  assert.equal((await res.json()).error, 'sha256 mismatch');
  assert.equal(g.root().at(KEY), null);
  await store.put(KEY, data, 'x', sha(data));
  g.root().at(KEY)!.bytes[0] ^= 1;   // a byte changed in Drive
  await assert.rejects(store.get(KEY, sha(data)), /integrity/);
  await assert.rejects(store.put('backups/daily/core/2026/12/20261218-dump', data, 'x', sha(randomBytes(3))), /sha256 mismatch before upload/);
});

test('too big for the script: refused before sending', async () => {
  const { store } = fresh();
  const big = new Uint8Array(DRIVE_MAX_BYTES + 1);
  await assert.rejects(store.put(KEY, big, 'x', sha(big)), /too big/);
});

test('daily check: an e-mail names every database whose backup did not arrive today; none when all four did', async () => {
  const { g, store } = fresh();
  g.setNow('2026-12-17T10:00:00Z');
  const d = randomBytes(64);
  for (const db of ['core', 'crm']) await store.put(`backups/daily/${db}/2026/12/20261217-dump`, d, 'x', sha(d));
  g.run('daily');
  assert.equal(g.mails.length, 1);
  assert.match(g.mails[0].subject, /finance, realestate/);
  assert.equal(g.mails[0].to, 'owner@example.com');
  for (const db of ['finance', 'realestate']) await store.put(`backups/daily/${db}/2026/12/20261217-dump`, d, 'x', sha(d));
  g.run('daily');
  assert.equal(g.mails.length, 1, 'no e-mail when every database arrived');
});

test('retention: daily copies older than 35 days and monthly copies older than 400 days go to the trash, the rest stay', async () => {
  const { g, store } = fresh();
  const d = randomBytes(16);
  const keys = {
    oldDaily: 'backups/daily/core/2026/11/20261101-dump', oldDailyManifest: 'backups/daily/core/2026/11/20261101-manifest',
    newDaily: 'backups/daily/core/2026/11/20261120-dump',
    oldMonthly: 'backups/monthly/core/2025-10-dump', newMonthly: 'backups/monthly/core/2025-12-dump',
  };
  for (const k of Object.values(keys)) await store.put(k, d, 'x', sha(d));
  g.setNow('2026-12-17T10:00:00Z');
  g.run('daily');
  assert.equal(g.root().at(keys.oldDaily), null);
  assert.equal(g.root().at(keys.oldDailyManifest), null);
  assert.equal(g.root().at(keys.oldMonthly), null);
  assert.ok(g.root().at(keys.newDaily));
  assert.ok(g.root().at(keys.newMonthly));
});

test('configuration: only the Apps Script web app address, and a long token', () => {
  assert.equal(driveConfigFromEnv({}), null);
  const t = 'x'.repeat(40);
  assert.ok(driveConfigFromEnv({ DRIVE_BACKUP_URL: URL_OK, DRIVE_BACKUP_TOKEN: t }));
  assert.throws(() => driveConfigFromEnv({ DRIVE_BACKUP_URL: 'https://evil.example.com/macros/s/a/exec', DRIVE_BACKUP_TOKEN: t }), /Apps Script/);
  assert.throws(() => driveConfigFromEnv({ DRIVE_BACKUP_URL: 'http://script.google.com/macros/s/a/exec', DRIVE_BACKUP_TOKEN: t }), /Apps Script/);
  assert.throws(() => driveConfigFromEnv({ DRIVE_BACKUP_URL: URL_OK, DRIVE_BACKUP_TOKEN: 'short' }), /32/);
});

test('an answer that is not the script\'s (an error page) fails clearly and prints none of it', async () => {
  const html = (async () => new Response('<html>Sign in — someone@gmail.com</html>', { status: 200 })) as unknown as typeof fetch;
  const store = new DriveBackupStore({ url: URL_OK, token: 'y'.repeat(40) }, html);
  await assert.rejects(store.head(KEY), (e: Error) => /not the backup script's answer/.test(e.message) && !e.message.includes('@'));
});
