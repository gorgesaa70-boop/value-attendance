import { execFileSync } from 'node:child_process';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import type { R2Client } from '../lib/r2.ts';

/**
 * The daily full backup of each database to Cloudflare R2 (plan «خطة تقسيم فاليو نيفو», «ضمانات عدم المسح»: نسخة
 * احتياطية يومية من كل قاعدة من الأربعة على R2 في backups/، ومحدش بيمسحها).
 *
 *   pg_dump (custom format, compressed; no owners, no grants) → AES-256-GCM with BACKUP_ENCRYPTION_KEY → one R2 object
 *   backups/<label>/<yyyy>/<mm>/<yyyymmdd-hhmmss>-dump, written only if the key is free (never overwritten), then
 *   read back and checked byte for byte. Next to it a small manifest (sizes, SHA-256, table count — no data).
 * Nothing here deletes or replaces an object. Opening a backup: tools/split/backup-open.mjs, then pg_restore.
 *
 * Encrypted file layout: "VALUNIVO-DB-BACKUP-1\n" | iv (12) | auth tag (16) | ciphertext.
 */
export const MAGIC = Buffer.from('VALUNIVO-DB-BACKUP-1\n', 'utf8');
export const LABELS = ['single', 'core', 'crm', 'finance', 'realestate'] as const;
export type Label = typeof LABELS[number];

export function backupKey(raw = process.env.BACKUP_ENCRYPTION_KEY ?? ''): Buffer {
  const k = Buffer.from(raw, 'base64');
  if (k.length !== 32) throw new Error('BACKUP_ENCRYPTION_KEY (32 bytes, base64) is required: a backup never leaves unencrypted');
  return k;
}

export function encrypt(plain: Buffer, key: Buffer): Buffer {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([MAGIC, iv, c.getAuthTag(), ct]);
}

export function decrypt(sealed: Buffer, key: Buffer): Buffer {
  if (!sealed.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('not a VALUNIVO database backup');
  const b = sealed.subarray(MAGIC.length);
  const d = createDecipheriv('aes-256-gcm', key, b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]);
}

const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const stamp = (d: Date) => d.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);   // 20261130-031700

export interface BackupResult { label: Label; key: string; bytes: number; sha256: string; tables: number }

/** dumps one database (connection string), encrypts, uploads, reads back and checks. Never prints the URL. */
export async function backupDatabase(p: { label: Label; url: string; r2: R2Client; key: Buffer; now?: Date; pgDump?: string }): Promise<BackupResult> {
  const now = p.now ?? new Date();
  let dump: Buffer;
  try {
    dump = execFileSync(p.pgDump ?? process.env.PG_DUMP ?? 'pg_dump', ['--format=custom', '--compress=6', '--no-owner', '--no-privileges', '--dbname', p.url],
      { maxBuffer: 4 * 1024 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e: any) {
    // pg_dump's message without the connection string
    const msg = String(e?.stderr ?? e?.message ?? '').split('\n').find((l) => /error/i.test(l)) ?? 'pg_dump failed';
    throw new Error(`backup ${p.label}: ${msg.replace(/postgres(ql)?:\/\/\S+/g, '<url>')}`);
  }
  const tables = (execFileSync(process.env.PG_RESTORE ?? 'pg_restore', ['--list'], { input: dump, maxBuffer: 64 * 1024 * 1024 }).toString('utf8')
    .split('\n').filter((l) => / TABLE DATA public /.test(l))).length;
  const sealed = encrypt(dump, p.key);
  const sum = sha256(sealed);
  const base = `backups/${p.label}/${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, '0')}/${stamp(now)}`;
  await p.r2.put(`${base}-dump`, sealed, 'application/octet-stream', sum);
  // read back: the stored object must be exactly what was sent
  const back = await p.r2.get(`${base}-dump`, sum);
  if (!back || back.data.byteLength !== sealed.byteLength) throw new Error(`backup ${p.label}: the stored copy does not match`);
  const manifest = Buffer.from(JSON.stringify({
    label: p.label, object: `${base}-dump`, createdAt: now.toISOString(), bytes: sealed.byteLength, sha256: sum,
    dumpBytes: dump.byteLength, tablesWithData: tables, format: 'pg_dump custom, AES-256-GCM (tools/split/backup-open.mjs)',
  }, null, 2));
  await p.r2.put(`${base}-manifest`, manifest, 'application/json', sha256(manifest));
  return { label: p.label, key: `${base}-dump`, bytes: sealed.byteLength, sha256: sum, tables };
}
