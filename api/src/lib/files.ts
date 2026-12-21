/**
 * File storage (R2 + migration 091). One place decides where a new file's bytes go and how stored bytes are read back.
 *
 * - R2 is the ONLY place a file's bytes are written (owner policy 2026-12-12, docs/db-split/r2-only-audit-2026-12-12.md).
 *   It needs the R2_* variables on the API host AND migration 091; without either an upload is refused with 503 —
 *   never written to a bytea / text column instead. Rows written before R2 may still hold their bytes in Postgres
 *   until the verified backfill (124) moves them; those are only READ here (readFileBytes), never written.
 * - A file is written ONLY by the server, to a server-made key (<env>/<category>/<yyyy>/<mm>/<uuid>), never overwriting.
 *   Lifecycle (enforced by 091's triggers): pending → stored (object written) → verified (re-read: size + SHA-256 match)
 *   → the business row links it (ref_count 1, retention class). A failed write leaves an 'orphan' record, never a link.
 * - Reads go through the API (the caller has already checked the user's permission on the business row); the bytes are
 *   integrity-checked against the recorded SHA-256. No public or long-lived URL is ever produced.
 * - Nothing here deletes or purges an object. Purging is a separate, evidence-gated procedure (091), not automated.
 */
import { randomUUID } from 'node:crypto';
import type { Q } from '../db.ts';
import { one } from '../db.ts';
import { AppError } from '../http/errors.ts';
import { R2Client, R2Error, r2ConfigFromEnv, sha256Hex } from './r2.ts';
import { withFile as pureWithFile } from './files-sql.ts';
import { atDomain, splitMark } from '../split/outbox.ts';
import { fileDomain } from '../split/file-domains.ts';
import { DOMAINS } from '../db-domains.ts';

/**
 * The 4-database split: a file record lives in the database of its category (split/file-domains.ts). Every statement on
 * file_objects goes there (one database: q itself, unchanged).
 */
const fileDb = (q: Q, category: string): Q => atDomain(q, fileDomain(category));

export type FileCategory =
  | 'employee_photo' | 'employee_document' | 'attendance_selfie' | 'advance_attachment' | 'receipt_attachment'
  | 'expense_attachment' | 'cash_attachment' | 'adjustment_attachment' | 'unit_sale_attachment' | 'lead_attachment'
  | 'unit_file' | 'marketing_company_file' | 'project_image' | 'developer_image' | 'listing_photo' | 'company_logo'
  // 125: wallet receipts, project-form images, app-document images
  | 'wallet_attachment' | 'form_image' | 'doc_image';
/** the categories migration 125 adds (their tables / columns exist only once it is installed) */
const NEEDS_125: ReadonlySet<FileCategory> = new Set(['wallet_attachment', 'form_image', 'doc_image']);

const ALLOWED_MIME = new Set([
  'image/jpeg', 'image/png', 'image/webp', 'image/gif', 'application/pdf', 'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
]);
/** 132: what a client may send on WhatsApp besides — accepted for a lead's attachment coming from there only */
const CHAT_MIME = new Set(['application/vnd.openxmlformats-officedocument.presentationml.presentation', 'application/vnd.ms-excel',
  'application/vnd.ms-powerpoint', 'text/plain', 'audio/ogg', 'audio/mpeg', 'audio/mp4', 'audio/aac', 'audio/amr', 'video/mp4', 'video/3gpp']);
export const chatFileAccepted = (mime: string) => ALLOWED_MIME.has(mime) || CHAT_MIME.has(mime);
export const MAX_BYTES = 20 * 1024 * 1024;

let client: R2Client | null | undefined;
let bucket = '';
/** test hook: inject a client (or null to force Postgres storage); undefined = read the environment again */
export function setFileStorageForTests(c: R2Client | null | undefined, bucketName = 'valunivo-files') {
  client = c; bucket = bucketName; installed = undefined; installed125 = undefined;
}
/** test hook: true once a test (or the harness) chose the storage explicitly */
export function fileStorageChosenForTests(): boolean { return client !== undefined; }
function r2(): R2Client | null {
  if (client === undefined) {
    const cfg = r2ConfigFromEnv();
    client = cfg ? new R2Client(cfg) : null;
    bucket = cfg?.bucket ?? '';
  }
  return client;
}

let installed: boolean | undefined;
let installed125: boolean | undefined;
/** migration 125 (R2-only references) installed? */
export async function r2OnlySchemaReady(q: Q): Promise<boolean> {
  if (installed125 === undefined) installed125 = !!(await one(q, `SELECT to_regclass('public.project_form_images') IS NOT NULL AS ok`))?.ok;
  return installed125;
}
async function schemaReady(q: Q): Promise<boolean> {
  if (installed === undefined) {
    installed = !!(await one(q, `SELECT to_regclass('public.file_objects') IS NOT NULL AS ok`))?.ok;
  }
  return installed;
}

/** true when migration 091 (file references) is installed — for list flags that must also count R2-stored files */
export async function fileSchemaInstalled(q: Q): Promise<boolean> { return schemaReady(q); }

/** true when new files go to R2 (both the credentials and migration 091 are present) */
export async function r2Enabled(q: Q): Promise<boolean> {
  const schema = await schemaReady(q);   // always asked first: withFile() below relies on it being known
  return !!r2() && schema;
}

const envPrefix = () => (process.env.VERCEL_ENV === 'production' || process.env.FILES_ENV === 'prod' ? 'prod' : 'staging');

/** the refusal when a file cannot go to R2: 503, and nothing is written anywhere */
export function storageUnavailable(reason: 'storage_not_configured' | 'storage_schema_missing'): AppError {
  return new AppError('service_unavailable', 'تخزين الملفات مش متاح دلوقتي — جرّب بعد شوية', { reason });
}

/**
 * Stores bytes the caller has ALREADY validated (size, permission) in R2 and returns the file id to put in the row's
 * <col>_file_id. The type is checked here again by the bytes themselves. When R2 is not configured, or the file
 * schema (091; 125 for its categories) is missing, it throws 503 — there is NO database fallback.
 * Runs outside the caller's transaction on purpose: the object exists (and is verified) before any row can point at it.
 */
export async function storeFile(db: Q, f: {
  category: FileCategory; bytes: Buffer; mime: string; name: string; createdBy: string | null;
  /** a file of a WhatsApp message (132): voice, video and the other document types too */
  chat?: boolean;
}): Promise<string> {
  if (!(await schemaReady(db)) || (NEEDS_125.has(f.category) && !(await r2OnlySchemaReady(db)))) throw storageUnavailable('storage_schema_missing');
  const c = r2();
  if (!c) throw storageUnavailable('storage_not_configured');
  db = fileDb(db, f.category);
  if (!(f.chat && f.category === 'lead_attachment' ? chatFileAccepted(f.mime) : ALLOWED_MIME.has(f.mime))) throw new AppError('validation_failed', 'نوع الملف مش مسموح', { field: 'data' });
  if (f.bytes.length < 1 || f.bytes.length > MAX_BYTES) throw new AppError('validation_failed', 'حجم الملف مش مسموح', { field: 'data' });
  if (!contentMatches(f.bytes, f.mime)) throw new AppError('validation_failed', 'محتوى الملف مش مطابق لنوعه', { field: 'data' });
  const sha = sha256Hex(f.bytes);
  const now = new Date();
  const key = `${envPrefix()}/${f.category}/${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, '0')}/${randomUUID()}`;
  const name = (f.name || 'file').replace(/[\u0000-\u001f]/g, '').slice(0, 200) || 'file';
  const rec = await one(db, `INSERT INTO file_objects (client_ref, bucket, object_key, category, original_name, mime, size_bytes,
      sha256, upload_expires_at, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8, now() + interval '10 minutes', $9) RETURNING id`,
    [randomUUID(), bucket, key, f.category, name, f.mime, f.bytes.length, sha, f.createdBy]);
  const id = String(rec!.id);
  try {
    await c.put(key, new Uint8Array(f.bytes.buffer, f.bytes.byteOffset, f.bytes.byteLength), f.mime, sha);
  } catch (e) {
    // the object may or may not exist: the record says 'orphan' (never linkable); the reconciler settles it later
    await db.query(`UPDATE file_objects SET status = 'orphan' WHERE id = $1 AND status = 'pending'`, [id]).catch(() => undefined);
    throw storageError(e);
  }
  await db.query(`UPDATE file_objects SET status = 'stored' WHERE id = $1`, [id]);
  // verify what R2 actually holds before anything may link it
  const h = await c.head(key).catch((e) => { throw storageError(e); });
  if (!h || h.size !== f.bytes.length || (h.sha256 && h.sha256 !== sha)) {
    await db.query(`UPDATE file_objects SET status = 'orphan' WHERE id = $1 AND status = 'stored'`, [id]).catch(() => undefined);
    throw new AppError('service_unavailable', 'الملف ما اتحفظش صح — جرّب تاني', { reason: 'storage_verify_failed' });
  }
  await db.query(`UPDATE file_objects SET status = 'verified', verified_size = $2, verified_sha256 = $3, verified_at = now()
                   WHERE id = $1`, [id, h.size, sha]);
  return id;
}

/**
 * Bytes of a row's file: from R2 when the row has a file id. A row written before R2 that the backfill (124) has not
 * moved yet is still read from its legacy column — READ ONLY, never written (126 forbids new legacy content; 127 drops it).
 */
export async function readFileBytes(db: Q, inline: Buffer | Uint8Array | null | undefined, fileId: string | null | undefined,
  category: FileCategory): Promise<Buffer> {
  if (!fileId) {
    if (inline == null) throw new AppError('not_found', 'Not found');
    return Buffer.from(inline);
  }
  // the category is the one of the row the caller read: a record of another category is not this row's file
  const f = await one(fileDb(db, category), `SELECT object_key, sha256, status FROM file_objects WHERE id = $1 AND category = $2`, [fileId, category]);
  if (!f || !['verified', 'detached'].includes(f.status)) throw new AppError('not_found', 'Not found');
  const c = r2();
  if (!c) throw storageUnavailable('storage_not_configured');
  const got = await c.get(f.object_key, f.sha256).catch((e) => { throw storageError(e); });
  if (!got) throw new AppError('service_unavailable', 'الملف مش موجود في التخزين — بلّغ الإدارة', { reason: 'storage_object_missing' });
  return Buffer.from(got.data);
}

function storageError(e: unknown): AppError {
  if (e instanceof AppError) return e;
  const code = e instanceof R2Error ? e.code ?? String(e.status) : 'unknown';
  // never the URL, key, or credentials in the error or the logs
  console.error(`[files] storage error: ${code}`);
  return new AppError('service_unavailable', 'تخزين الملفات مش متاح دلوقتي — جرّب بعد شوية', { reason: 'storage_unavailable' });
}


/**
 * withFile (files-sql.ts): the row's statement written with its bytes column NULL and <col>_file_id = the R2 file.
 * Without a file id (a row with no attachment) the statement must carry no bytes at all: there is no way to write a
 * file's bytes to Postgres through it (and 126 refuses it in the database too).
 */
export function withFile(sql: string, params: unknown[], bytesCol: string, fileId: string | null): [string, unknown[]] {
  if (!fileId) {
    if (params.some((p) => p instanceof Uint8Array)) throw new Error('withFile: file bytes without an R2 file id (R2-only storage)');
    return pureWithFile(sql, params, bytesCol, null, true);
  }
  return pureWithFile(sql, params, bytesCol, fileId, true);
}

/**
 * Read-only storage health (091): what an operator must look at — never keys, names or bytes. `alert` is true when a
 * write did not finish (orphan, a pending / stored record past its upload window) or a verified file was never linked
 * to its business row for over an hour (the business write failed after the upload). Replaced files (released) and
 * detached ones are normal history and only counted.
 */
/**
 * Read-only reachability of the bucket with the configured credentials: a HEAD of a key that is never written
 * (`<env>/health/probe`). 404 = the credentials work and nothing is touched; anything else is reported (code only).
 */
async function storageProbe(): Promise<string | null> {
  const c = r2();
  if (!c) return null;
  try {
    await c.head(`${envPrefix()}/health/probe`);
    return 'ok';
  } catch (e) {
    return e instanceof R2Error ? `error_${e.status}` : 'unreachable';
  }
}

export async function fileHealth(q: Q): Promise<Record<string, unknown>> {
  const storage = await storageProbe();
  if (!(await schemaReady(q))) return { installed: false, r2: !!r2(), storage, alert: storage !== null && storage !== 'ok' };
  // split: each database holds the records of its own categories — the health is the sum of the four
  const parts = splitMark(q) ? DOMAINS.map((d) => atDomain(q, d)) : [q];
  const xs = await Promise.all(parts.map((p) => healthPart(p)));
  const sum = (k: string) => xs.reduce((n, x) => n + Number(x.x[k] ?? 0), 0);
  const x: Record<string, any> = Object.fromEntries(['orphan', 'stuck_upload', 'never_linked', 'linked', 'released', 'detached', 'purge'].map((k) => [k, sum(k)]));
  const oldest = xs.map((p) => p.x.oldest_problem).filter(Boolean).map((t) => new Date(t).getTime());
  x.oldest_problem = oldest.length ? new Date(Math.min(...oldest)) : null;
  const byCategory: { category: string; n: number }[] = [];
  for (const p of xs) for (const r of p.byCategory) {
    const have = byCategory.find((b) => b.category === r.category);
    if (have) have.n += r.n; else byCategory.push({ ...r });
  }
  byCategory.sort((a, b) => a.category.localeCompare(b.category));
  const problems = x.orphan + x.stuck_upload + x.never_linked;
  return { installed: true, r2: !!r2(), storage, alert: problems > 0 || (storage !== null && storage !== 'ok'), problems,
    counts: { orphan: x.orphan, stuckUpload: x.stuck_upload, neverLinked: x.never_linked, linked: x.linked,
      released: x.released, detached: x.detached, purge: x.purge },
    oldestProblemAt: x.oldest_problem ? new Date(x.oldest_problem).toISOString() : null,
    problemsByCategory: Object.fromEntries(byCategory.map((r) => [r.category, r.n])) };
}

async function healthPart(q: Q): Promise<{ x: Record<string, any>; byCategory: { category: string; n: number }[] }> {
  // 124 (proposed): a backfill copy is verified and unlinked ON PURPOSE until the approved switch — not a problem
  const staged = (await one(q, `SELECT to_regclass('public.file_backfill') IS NOT NULL AS ok`))?.ok
    ? `AND NOT EXISTS (SELECT 1 FROM file_backfill b WHERE b.file_id = file_objects.id)` : '';
  const x = await one(q, `
    SELECT count(*) FILTER (WHERE status = 'orphan')::int AS orphan,
           count(*) FILTER (WHERE status IN ('pending', 'stored') AND upload_expires_at < now())::int AS stuck_upload,
           count(*) FILTER (WHERE status = 'verified' AND ref_count = 0 AND released_at IS NULL
                              AND verified_at < now() - interval '1 hour' ${staged})::int AS never_linked,
           count(*) FILTER (WHERE status = 'verified' AND ref_count = 1)::int AS linked,
           count(*) FILTER (WHERE status = 'verified' AND ref_count = 0 AND released_at IS NOT NULL)::int AS released,
           count(*) FILTER (WHERE status = 'detached')::int AS detached,
           count(*) FILTER (WHERE status IN ('purge_pending', 'purged'))::int AS purge,
           min(created_at) FILTER (WHERE status = 'orphan'
                                     OR (status IN ('pending', 'stored') AND upload_expires_at < now())
                                     OR (status = 'verified' AND ref_count = 0 AND released_at IS NULL
                                         AND verified_at < now() - interval '1 hour' ${staged})) AS oldest_problem
      FROM file_objects`);
  const byCategory = (await q.query(`
    SELECT category, count(*)::int AS n FROM file_objects
     WHERE status = 'orphan' OR (status IN ('pending', 'stored') AND upload_expires_at < now())
        OR (status = 'verified' AND ref_count = 0 AND released_at IS NULL AND verified_at < now() - interval '1 hour' ${staged})
     GROUP BY category ORDER BY category`)).rows;
  return { x, byCategory };
}

/** a 2-minute link to one stored file, for a person whose permission on its row was just checked (null: not in R2) */
export async function signedFileLink(db: Q, fileId: string, category: FileCategory, name: string): Promise<string | null> {
  const c = r2();
  if (!c) return null;
  const f = await one(fileDb(db, category), `SELECT object_key FROM file_objects WHERE id = $1 AND category = $2 AND status = 'verified'`, [fileId, category]);
  return f ? c.presignGet(f.object_key, name, 120) : null;
}

/** the file's first bytes must be what its MIME type says (never trust a declared type alone) */
export function contentMatches(b: Buffer, mime: string): boolean {
  const s = (i: number, n: number) => b.subarray(i, i + n).toString('latin1');
  switch (mime) {
    case 'image/jpeg': return b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
    case 'image/png': return s(0, 8) === '\x89PNG\r\n\x1a\n';
    case 'image/webp': return s(0, 4) === 'RIFF' && s(8, 4) === 'WEBP';
    case 'image/gif': return s(0, 6) === 'GIF87a' || s(0, 6) === 'GIF89a';
    case 'application/pdf': return s(0, 5) === '%PDF-';
    case 'application/vnd.ms-excel':
    case 'application/vnd.ms-powerpoint':
    case 'application/msword': return b.subarray(0, 8).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]));
    case 'application/vnd.openxmlformats-officedocument.wordprocessingml.document':
    case 'application/vnd.openxmlformats-officedocument.presentationml.presentation':
    case 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': return s(0, 4) === 'PK\x03\x04';
    case 'text/plain': return !b.includes(0);
    case 'audio/ogg': return s(0, 4) === 'OggS';
    case 'audio/amr': return s(0, 5) === '#!AMR';
    case 'audio/aac': return b[0] === 0xff && (b[1] & 0xf6) === 0xf0;
    case 'audio/mpeg': return s(0, 3) === 'ID3' || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0);
    case 'audio/mp4':
    case 'video/mp4':
    case 'video/3gpp': return s(4, 4) === 'ftyp';
    default: return false;
  }
}

/** the MIME type a file's own bytes say it is (null when it is none of the accepted image / PDF types) */
export function sniffMime(b: Buffer): string | null {
  for (const m of ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'application/pdf']) if (contentMatches(b, m)) return m;
  return null;
}

export { isHeic, unsupportedFile } from '../http/validate.ts';
import { unsupportedFile } from '../http/validate.ts';

/** storeFile for an image-or-PDF attachment whose type the route does not state: the bytes decide; any other type is refused */
export async function storeAttachment(db: Q, category: FileCategory, bytes: Buffer, name: string, createdBy: string | null): Promise<string>;
export async function storeAttachment(db: Q, category: FileCategory, bytes: Buffer | null, name: string, createdBy: string | null): Promise<string | null>;
export async function storeAttachment(db: Q, category: FileCategory, bytes: Buffer | null, name: string, createdBy: string | null): Promise<string | null> {
  if (!bytes) return null;
  const mime = sniffMime(bytes);
  if (!mime) throw unsupportedFile(bytes);
  return storeFile(db, { category, bytes, mime, name, createdBy });
}
