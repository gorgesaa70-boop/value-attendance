/**
 * The owner's Google Drive as the store of the nightly database backups (owner, 2026-12-17: «النسخه الاحتياطيه هتكون على
 * google drive»).
 *
 * No Google Cloud project, no OAuth client, no service account: a small Apps Script web app in the owner's own Google
 * account (backup/drive-db-backup.gs, deployed «Execute as: me») receives each file and writes it into a private Drive
 * folder of that account. This side only ever sends files that are ALREADY encrypted (split/backup.ts, AES-256-GCM) — the
 * script, Google and anyone reading the Drive folder see ciphertext and counts, never a row.
 *
 * Protocol (one JSON POST per call; Apps Script cannot read request headers, so the shared secret travels in the body):
 *   { token, op: 'head', key }                    → { ok, exists, size?, sha256? }
 *   { token, op: 'put', key, sha256, data(b64) }  → { ok, size, sha256 }   — refused if the key exists (written once)
 *   { token, op: 'get', key }                     → { ok, exists, data?(b64), sha256? }
 * Errors: { ok: false, error }. The web app answers through a redirect to script.googleusercontent.com (fetch follows it).
 *
 * Configuration (GitHub secrets only — never in the app, logs or the repository):
 *   DRIVE_BACKUP_URL    the web app's /exec URL
 *   DRIVE_BACKUP_TOKEN  the same random secret as the script's BACKUP_DRIVE_TOKEN property (≥ 32 characters)
 */
import { createHash } from 'node:crypto';

/** What split/backup.ts needs from a store: write once, look up, read back with a SHA-256 check. */
export interface BackupStore {
  head(key: string): Promise<{ size: number; sha256: string | null } | null>;
  put(key: string, data: Uint8Array, contentType: string, sha256: string, timeoutMs?: number): Promise<unknown>;
  get(key: string, expectSha256?: string, timeoutMs?: number): Promise<{ data: Uint8Array } | null>;
}

export interface DriveBackupConfig { url: string; token: string }

/** Apps Script accepts a request body up to about 50 MB; base64 adds a third — a dump bigger than this goes elsewhere. */
export const DRIVE_MAX_BYTES = 35 * 1024 * 1024;

const KEY = /^backups\/(daily|monthly)\/[a-z]+\/[0-9/-]+-(dump|manifest)$/;
const sha256hex = (d: Uint8Array) => createHash('sha256').update(d).digest('hex');

export class DriveBackupError extends Error {
  constructor(message: string, public code = 'drive') { super(message); }
}

/** Reads the Drive store's configuration; null when it is not set (the backup then refuses to run). */
export function driveConfigFromEnv(env: NodeJS.ProcessEnv = process.env): DriveBackupConfig | null {
  const url = env.DRIVE_BACKUP_URL?.trim();
  const token = env.DRIVE_BACKUP_TOKEN?.trim();
  if (!url || !token) return null;
  let u: URL;
  try { u = new URL(url); } catch { throw new Error('DRIVE_BACKUP_URL is not a URL'); }
  if (u.protocol !== 'https:' || u.hostname !== 'script.google.com' || !/^\/macros\/s\/[A-Za-z0-9_-]+\/exec$/.test(u.pathname)) {
    throw new Error('DRIVE_BACKUP_URL must be the Apps Script web app address (https://script.google.com/macros/s/…/exec)');
  }
  if (token.length < 32) throw new Error('DRIVE_BACKUP_TOKEN must be at least 32 characters');
  return { url: u.toString(), token };
}

export class DriveBackupStore implements BackupStore {
  constructor(private cfg: DriveBackupConfig, private fetchFn: typeof fetch = fetch) {}

  private async call(body: Record<string, unknown>, timeoutMs: number): Promise<any> {
    const key = String(body.key ?? '');
    if (!KEY.test(key) || key.includes('..') || key.includes('//')) throw new DriveBackupError('unsafe backup key', 'key');
    let res: Response;
    try {
      res = await this.fetchFn(this.cfg.url, {
        method: 'POST', redirect: 'follow', signal: AbortSignal.timeout(timeoutMs),
        headers: { 'content-type': 'text/plain;charset=utf-8' },   // a «simple» body: Apps Script reads it as postData.contents
        body: JSON.stringify({ token: this.cfg.token, ...body }),
      });
    } catch (e: any) {
      throw new DriveBackupError(`Drive ${String(body.op)}: ${e?.name === 'TimeoutError' ? 'timed out' : 'not reachable'}`);
    }
    const text = await res.text();
    let out: any;
    try { out = JSON.parse(text); } catch {
      // a script error or a sign-in page comes back as HTML: never print it (it can hold the account's e-mail)
      throw new DriveBackupError(`Drive ${String(body.op)}: HTTP ${res.status}, not the backup script's answer — is the web app deployed with access «Anyone»?`);
    }
    if (!out || out.ok !== true) {
      const err = String(out?.error ?? 'failed').slice(0, 120);
      throw new DriveBackupError(`Drive ${String(body.op)}: ${err}`, err === 'exists' ? 'exists' : err === 'unauthorized' ? 'unauthorized' : 'drive');
    }
    return out;
  }

  async head(key: string) {
    const r = await this.call({ op: 'head', key }, 60_000);
    return r.exists ? { size: Number(r.size), sha256: typeof r.sha256 === 'string' ? r.sha256 : null } : null;
  }

  /** Writes a file only if the key is free (the script refuses an existing key: nothing is ever overwritten). */
  async put(key: string, data: Uint8Array, _contentType: string, sha256: string, timeoutMs = 300_000) {
    if (!/^[a-f0-9]{64}$/.test(sha256) || sha256hex(data) !== sha256) throw new DriveBackupError('sha256 mismatch before upload', 'integrity');
    if (data.byteLength > DRIVE_MAX_BYTES) throw new DriveBackupError(`backup too big for the Drive script (${data.byteLength} bytes > ${DRIVE_MAX_BYTES})`, 'size');
    const r = await this.call({ op: 'put', key, sha256, data: Buffer.from(data).toString('base64') }, timeoutMs);
    if (r.sha256 !== sha256 || Number(r.size) !== data.byteLength) throw new DriveBackupError(`Drive put: the stored copy of ${key} does not match`, 'integrity');
    return { sha256: r.sha256 as string };
  }

  /** Reads a whole file back; with expectSha256, a copy that differs by one byte is refused (integrity). */
  async get(key: string, expectSha256?: string, timeoutMs = 300_000) {
    const r = await this.call({ op: 'get', key }, timeoutMs);
    if (!r.exists) return null;
    const data = new Uint8Array(Buffer.from(String(r.data ?? ''), 'base64'));
    if (expectSha256 && sha256hex(data) !== expectSha256) throw new DriveBackupError(`integrity check failed for ${key}`, 'integrity');
    return { data };
  }
}
