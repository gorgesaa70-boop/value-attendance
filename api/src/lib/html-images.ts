/**
 * Images of templates and documents (project forms 107, app documents 109) — R2 ONLY (owner policy 2026-12-12).
 *
 * Stored HTML never holds an image's bytes. An image is an R2 object with a file record (category form_image in
 * finance, doc_image in core) and one row in project_form_images / app_doc_images (125), and the HTML refers to it:
 *     <img src="va-file:form_image/<file id>">
 * A merge-field image (a logo filled from the record) is stored with the placeholder src "va-field:image"; the value
 * written in when a document is generated is again a va-file: reference (the logo copied once into form_image).
 *
 * - The same picture is stored once: the image row is unique by SHA-256 (and by its source file for a copied logo).
 * - A reference is honoured only through the image table of its own kind: an id of any other file (an employee's
 *   document, a receipt) can never be shown through a template, whoever typed it in.
 * - Bytes appear only in RESPONSES that are printed (materialize): read from R2 per request, never written back.
 */
import { createHash } from 'node:crypto';
import type { Q } from '../db.ts';
import { one } from '../db.ts';
import { AppError, invalid } from '../http/errors.ts';
import { imageType, unsupportedFile } from '../http/validate.ts';
import { readFileBytes, r2OnlySchemaReady, storageUnavailable, storeFile } from './files.ts';
import { atDomain } from '../split/outbox.ts';
import { fileDomain } from '../split/file-domains.ts';

export type HtmlImageKind = 'form_image' | 'doc_image';
const TABLE: Record<HtmlImageKind, string> = { form_image: 'project_form_images', doc_image: 'app_doc_images' };
export const MAX_IMAGE = 2_000_000;

/** the placeholder src of a merge-field image in a template (filled when a document is made) */
export const FIELD_SRC = 'va-field:image';
/** what older editors put there: a 1×1 transparent GIF — recognised and replaced by FIELD_SRC, never stored */
export const LEGACY_PLACEHOLDER = 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==';

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
/** a reference as stored in a src attribute */
export const REF_SRC = new RegExp(`^va-file:(form_image|doc_image)/(${UUID})$`);
export const refOf = (kind: HtmlImageKind, id: string) => `va-file:${kind}/${id}`;

const db_ = (q: Q, kind: HtmlImageKind) => atDomain(q, fileDomain(kind));
const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');

/** every reference in a piece of HTML, in order, without repeats */
export function refsIn(html: string): { kind: HtmlImageKind; id: string }[] {
  const out = new Map<string, { kind: HtmlImageKind; id: string }>();
  for (const m of html.matchAll(new RegExp(`va-file:(form_image|doc_image)/(${UUID})`, 'g'))) out.set(m[0], { kind: m[1] as HtmlImageKind, id: m[2] });
  return [...out.values()];
}

/**
 * Stores an image for templates / documents (R2 first, then its row) — or returns the one already stored with the same
 * bytes. `source` (a copied logo's own file id) lets the next document skip even the download.
 */
export async function storeHtmlImage(db: Q, kind: HtmlImageKind, bytes: Buffer, by: string | null,
  source: string | null = null): Promise<{ id: string; ref: string; reused: boolean }> {
  if (!(await r2OnlySchemaReady(db))) throw storageUnavailable('storage_schema_missing');
  const q = db_(db, kind);
  const mime = imageType(bytes);
  if (!mime) throw unsupportedFile(bytes, 'image');
  if (bytes.length > MAX_IMAGE) throw new AppError('payload_too_large', 'الصورة أكبر من 2 ميجا — صغّرها الأول', { field: 'image' });
  const sha = sha256(bytes);
  const have = await one(q, `SELECT file_id FROM ${TABLE[kind]} WHERE sha256 = $1`, [sha]);
  if (have) return { id: String(have.file_id), ref: refOf(kind, String(have.file_id)), reused: true };
  const fileId = await storeFile(db, { category: kind, bytes, mime, name: 'image', createdBy: by });
  const row = await one(q, `INSERT INTO ${TABLE[kind]} (file_id, sha256, mime, size_bytes, created_by, copied_from)
    VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (sha256) DO NOTHING RETURNING file_id`, [fileId, sha, mime, bytes.length, by, source]);
  // two uploads of the same picture at once: the other one's row wins (this verified object stays unlinked: health shows it)
  const id = row ? String(row.file_id) : String((await one(q, `SELECT file_id FROM ${TABLE[kind]} WHERE sha256 = $1`, [sha])).file_id);
  return { id, ref: refOf(kind, id), reused: !row };
}

/** the stored copy of a logo whose own file is `sourceId` (developer_image / company_logo), copied once */
export async function logoRef(db: Q, sourceId: string, sourceCategory: 'developer_image' | 'company_logo', by: string | null): Promise<string | null> {
  if (!(await r2OnlySchemaReady(db))) throw storageUnavailable('storage_schema_missing');
  const have = await one(db_(db, 'form_image'), `SELECT file_id FROM project_form_images WHERE copied_from = $1`, [sourceId]);
  if (have) return refOf('form_image', String(have.file_id));
  const bytes = await readFileBytes(db, null, sourceId, sourceCategory);
  return (await storeHtmlImage(db, 'form_image', bytes, by, sourceId)).ref;
}

/** every reference must be an image of `kind` that exists (an unknown id or another kind is refused, never shown) */
export async function assertRefs(db: Q, kind: HtmlImageKind, ...parts: string[]): Promise<void> {
  const refs = parts.flatMap(refsIn);
  if (!refs.length) return;
  const bad = refs.filter((r) => r.kind !== kind);
  if (bad.length) throw invalid('في صورة مش من الصور المسموحة هنا', { field: 'html', reason: 'foreign_image' });
  if (!(await r2OnlySchemaReady(db))) throw storageUnavailable('storage_schema_missing');
  const ids = [...new Set(refs.map((r) => r.id))];   // the same picture may appear more than once
  const found = (await db_(db, kind).query(`SELECT file_id FROM ${TABLE[kind]} WHERE file_id = ANY($1::uuid[])`, [ids])).rows.length;
  if (found !== ids.length) throw invalid('في صورة مش موجودة — ارفعها تاني', { field: 'html', reason: 'unknown_image' });
}

/** the bytes of one stored image of `kind` (only an image of that table: never any other file) */
export async function readHtmlImage(db: Q, kind: HtmlImageKind, id: string): Promise<{ bytes: Buffer; mime: string }> {
  if (!new RegExp(`^${UUID}$`).test(id)) throw new AppError('not_found', 'Not found');
  if (!(await r2OnlySchemaReady(db))) throw new AppError('not_found', 'Not found');
  const x = await one(db_(db, kind), `SELECT file_id, mime FROM ${TABLE[kind]} WHERE file_id = $1`, [id]);
  if (!x) throw new AppError('not_found', 'Not found');
  return { bytes: await readFileBytes(db, null, String(x.file_id), kind), mime: String(x.mime) };
}

/**
 * For a PRINTED response only: each reference of `kind` replaced by the image itself (a data: URL), the placeholder
 * of an unfilled merge-field image by an invisible 1×1 GIF. Nothing here is ever stored.
 */
export async function materialize(db: Q, kind: HtmlImageKind, html: string): Promise<string> {
  let out = html.split(FIELD_SRC).join(LEGACY_PLACEHOLDER);
  for (const r of refsIn(html)) {
    if (r.kind !== kind) continue;   // never resolved through another kind's table (the sanitizer refuses them anyway)
    let src = LEGACY_PLACEHOLDER;
    try {
      const img = await readHtmlImage(db, kind, r.id);
      src = `data:${img.mime};base64,${img.bytes.toString('base64')}`;
    } catch (e) {
      if (e instanceof AppError && e.status === 503) throw e;   // storage down: say so, do not print a document without its images
    }
    out = out.split(refOf(r.kind, r.id)).join(src);
  }
  return out;
}
