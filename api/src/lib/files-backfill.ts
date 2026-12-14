import { createHash } from 'node:crypto';
import type { Q } from '../db.ts';
import { one } from '../db.ts';
import { readFileBytes, sniffMime, storeFile, type FileCategory } from './files.ts';
import { FILE_TABLE } from '../split/file-domains.ts';

/**
 * Moving the files still stored INSIDE PostgreSQL to R2 (proposed migration 124). Four steps; none of them changes a
 * business row — the original bytes stay in their column until the owner approves the switch:
 *
 *   plan        how many rows of each of the 16 columns still hold bytes (and how many already have an R2 copy)
 *   copy        each row without a copy: bytes → storeFile (R2 put, then HEAD: size + SHA-256 checked, record
 *               'verified', never linked) → one file_backfill row (table, primary key, column, file id, SHA-256)
 *   verify      each copy: the object downloaded again from R2, its SHA-256 compared with the row's CURRENT bytes
 *               (match / row_changed / r2_missing / r2_mismatch / row_gone / row_linked) — written to file_backfill
 *   switchDry   what an approved switch WOULD do: which rows may be linked (verified 'match' and still holding the
 *               same bytes) and which may not, with the reason. Changes nothing.
 *
 *   link        THE SWITCH (owner's approval, after a clean verify): each 'match' row → <col>_file_id set and the bytes
 *               column cleared in ONE statement that re-checks, on the row itself, that it still holds exactly the
 *               copied bytes (SHA-256 in SQL) and no reference yet; the object is downloaded and compared once more
 *               right before. Without { apply: true } it only reports what it would link.
 * Runs on the single database before the 4-database split (then file_objects / file_backfill move with their category).
 */

/** the 17 columns (16 of 091 + the wallet's, 125) that may still hold bytes: table, bytes column, file id column, primary key, category */
export interface InlineColumn { category: FileCategory; table: string; bytes: string; fileId: string; key: string[]; mime?: string; name?: string }
export const INLINE_COLUMNS: readonly InlineColumn[] = [
  { category: 'employee_photo', table: 'employees', bytes: 'photo', fileId: 'photo_file_id', key: ['id'] },
  { category: 'employee_document', table: 'employee_documents', bytes: 'content', fileId: 'content_file_id', key: ['id'] },
  { category: 'attendance_selfie', table: 'attendance_selfies', bytes: 'image', fileId: 'image_file_id', key: ['attendance_id'] },
  { category: 'advance_attachment', table: 'advance_requests', bytes: 'attachment', fileId: 'attachment_file_id', key: ['id'] },
  { category: 'receipt_attachment', table: 'cash_receipts', bytes: 'attachment', fileId: 'attachment_file_id', key: ['id'] },
  { category: 'expense_attachment', table: 'cash_expenses', bytes: 'attachment', fileId: 'attachment_file_id', key: ['id'] },
  { category: 'cash_attachment', table: 'cash_attachments', bytes: 'attachment', fileId: 'attachment_file_id', key: ['entity', 'entity_id'] },
  { category: 'adjustment_attachment', table: 'salary_adjustments', bytes: 'attachment', fileId: 'attachment_file_id', key: ['id'] },
  { category: 'unit_sale_attachment', table: 'unit_sales', bytes: 'attachment', fileId: 'attachment_file_id', key: ['id'] },
  { category: 'lead_attachment', table: 'lead_attachments', bytes: 'data', fileId: 'data_file_id', key: ['id'] },
  { category: 'unit_file', table: 'ex_unit_files', bytes: 'data', fileId: 'data_file_id', key: ['id'] },
  { category: 'marketing_company_file', table: 'marketing_company_files', bytes: 'data', fileId: 'data_file_id', key: ['company_id', 'kind'] },
  { category: 'project_image', table: 'project_images', bytes: 'data', fileId: 'data_file_id', key: ['project_id'] },
  { category: 'developer_image', table: 'developer_images', bytes: 'data', fileId: 'data_file_id', key: ['developer_id', 'kind'] },
  { category: 'listing_photo', table: 'brokerage_listing_photos', bytes: 'data', fileId: 'data_file_id', key: ['id'] },
  { category: 'company_logo', table: 'company_assets', bytes: 'data', fileId: 'data_file_id', key: ['key'] },
  // R2-only (125): the internal wallet's receipts
  { category: 'wallet_attachment', table: 'wallet_attachments', bytes: 'content', fileId: 'content_file_id', key: ['id'] },
];
/** the categories whose old content is an image embedded in HTML (data: URL), not a bytes column: html-backfill.ts */
export const HTML_IMAGE_CATEGORIES: readonly FileCategory[] = ['form_image', 'doc_image'];

const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;
const sha256Hex = (b: Buffer) => createHash('sha256').update(b).digest('hex');

/** a bytes column is bytea (raw) or text (base64, possibly a data: URL) — decoded the same way the routes show it */
export function decodeInline(v: unknown): Buffer | null {
  if (v == null) return null;
  if (Buffer.isBuffer(v)) return v.length ? v : null;
  if (v instanceof Uint8Array) return v.length ? Buffer.from(v) : null;
  const s = String(v).replace(/^data:[^,]*;base64,/, '').replace(/\s+/g, '');
  if (!s) return null;
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(s)) return null;   // not base64: never guessed at
  const b = Buffer.from(s, 'base64');
  return b.length ? b : null;
}

async function ready(q: Q) {
  if (!(await one(q, `SELECT to_regclass('public.file_objects') IS NOT NULL AND to_regclass('public.file_backfill') IS NOT NULL AS ok`))?.ok) {
    throw new Error('files-backfill: migrations 091 and 124 (proposed) must be installed');
  }
}
const keyJson = (c: InlineColumn) => `jsonb_build_object(${c.key.map((k) => `'${k}', x.${ident(k)}`).join(', ')})`;
const keyMatch = (c: InlineColumn, p: number) => c.key.map((k) => `x.${ident(k)}::text = ($${p}::jsonb ->> '${k}')`).join(' AND ');

/** what is still in PostgreSQL, per column */
export async function plan(q: Q) {
  await ready(q);
  const out: { table: string; column: string; category: string; inline: number; inlineBytes: number; copied: number; linked: number }[] = [];
  for (const c of INLINE_COLUMNS) {
    const r = await one(q, `SELECT count(*) FILTER (WHERE x.${ident(c.bytes)} IS NOT NULL)::int AS inline,
        coalesce(sum(octet_length(x.${ident(c.bytes)})), 0)::bigint AS bytes,
        count(*) FILTER (WHERE x.${ident(c.fileId)} IS NOT NULL)::int AS linked,
        count(*) FILTER (WHERE x.${ident(c.bytes)} IS NOT NULL AND EXISTS (SELECT 1 FROM file_backfill b
          WHERE b.table_name = $1 AND b.bytes_column = $2 AND b.row_key = ${keyJson(c)}))::int AS copied
      FROM ${ident(c.table)} x`, [c.table, c.bytes]);
    out.push({ table: c.table, column: c.bytes, category: c.category, inline: r.inline, inlineBytes: Number(r.bytes), copied: r.copied, linked: r.linked });
  }
  return out;
}

/**
 * Copies to R2 every row of `only` (or of all 16 columns) that still holds bytes and has no copy yet. A row whose bytes
 * are not one of the accepted types (sniffed from the bytes) stays in PostgreSQL and is reported, never forced.
 */
export async function copy(q: Q, opts: { only?: string[]; limit?: number; createdBy?: string | null } = {}) {
  await ready(q);
  const res = { copied: 0, skipped: [] as { table: string; key: unknown; reason: string }[], failed: [] as { table: string; key: unknown; error: string }[] };
  for (const c of INLINE_COLUMNS) {
    if (opts.only && !opts.only.includes(c.table)) continue;
    const rows = (await q.query(`SELECT ${keyJson(c)} AS k, x.${ident(c.bytes)} AS b FROM ${ident(c.table)} x
        WHERE x.${ident(c.bytes)} IS NOT NULL AND x.${ident(c.fileId)} IS NULL
          AND NOT EXISTS (SELECT 1 FROM file_backfill f WHERE f.table_name = $1 AND f.bytes_column = $2 AND f.row_key = ${keyJson(c)})
        ORDER BY 1 LIMIT $3`, [c.table, c.bytes, opts.limit ?? 1_000_000])).rows;
    for (const r of rows) {
      const bytes = decodeInline(r.b);
      if (!bytes) { res.skipped.push({ table: c.table, key: r.k, reason: 'unreadable' }); continue; }
      const mime = sniffMime(bytes);   // image / PDF; anything else stays in PostgreSQL and is reported
      if (!mime) { res.skipped.push({ table: c.table, key: r.k, reason: 'unsupported_format' }); continue; }
      try {
        const id = await storeFile(q, { category: c.category, bytes, mime, name: `${c.table}-${Object.values(r.k).join('-')}`, createdBy: opts.createdBy ?? null });
        if (!id) throw new Error('R2 is not configured');
        await q.query(`INSERT INTO file_backfill (table_name, row_key, bytes_column, file_id, category, size_bytes, sha256)
                       VALUES ($1, $2::jsonb, $3, $4, $5, $6, $7)`, [c.table, JSON.stringify(r.k), c.bytes, id, c.category, bytes.length, sha256Hex(bytes)]);
        res.copied++;
      } catch (e) {
        res.failed.push({ table: c.table, key: r.k, error: e instanceof Error ? e.message : String(e) });
      }
    }
  }
  return res;
}

type Verdict = 'match' | 'row_changed' | 'r2_missing' | 'r2_mismatch' | 'row_gone' | 'row_linked';

/** downloads every copy again and compares its SHA-256 with the row's current bytes; the verdict is recorded */
export async function verify(q: Q, opts: { only?: string[] } = {}) {
  await ready(q);
  const tally: Record<Verdict, number> = { match: 0, row_changed: 0, r2_missing: 0, r2_mismatch: 0, row_gone: 0, row_linked: 0 };
  const problems: { table: string; key: unknown; verdict: Verdict }[] = [];
  for (const c of INLINE_COLUMNS) {
    if (opts.only && !opts.only.includes(c.table)) continue;
    const copies = (await q.query(`SELECT row_key, file_id, sha256, size_bytes FROM file_backfill WHERE table_name = $1 AND bytes_column = $2 ORDER BY copied_at`,
      [c.table, c.bytes])).rows;
    for (const f of copies) {
      const row = await one(q, `SELECT x.${ident(c.bytes)} AS b, x.${ident(c.fileId)} AS fid FROM ${ident(c.table)} x WHERE ${keyMatch(c, 1)}`, [JSON.stringify(f.row_key)]);
      let v: Verdict;
      if (!row) v = 'row_gone';
      else if (row.fid) v = row.fid === f.file_id ? 'row_linked' : 'row_changed';
      else {
        const now = decodeInline(row.b);
        if (!now || sha256Hex(now) !== f.sha256) v = 'row_changed';
        else {
          let got: Buffer | null = null;
          try { got = await readFileBytes(q, null, f.file_id, c.category); } catch { got = null; }
          v = !got ? 'r2_missing' : sha256Hex(got) === f.sha256 && got.length === f.size_bytes ? 'match' : 'r2_mismatch';
        }
      }
      tally[v]++;
      if (v !== 'match' && v !== 'row_linked') problems.push({ table: c.table, key: f.row_key, verdict: v });
      await q.query(`UPDATE file_backfill SET verify_result = $4, verified_at = CASE WHEN $4 = 'match' THEN now() ELSE verified_at END
                     WHERE table_name = $1 AND bytes_column = $2 AND row_key = $3::jsonb`, [c.table, c.bytes, JSON.stringify(f.row_key), v]);
    }
  }
  return { tally, problems };
}

/** what an approved switch would do — read only */
export async function switchDry(q: Q) {
  await ready(q);
  const out: { table: string; ready: number; blocked: Record<string, number>; notCopied: number }[] = [];
  for (const c of INLINE_COLUMNS) {
    const r = await one(q, `SELECT
        count(*) FILTER (WHERE f.verify_result = 'match' AND x.${ident(c.fileId)} IS NULL AND x.${ident(c.bytes)} IS NOT NULL)::int AS ready,
        count(*) FILTER (WHERE f.file_id IS NULL AND x.${ident(c.bytes)} IS NOT NULL AND x.${ident(c.fileId)} IS NULL)::int AS not_copied
      FROM ${ident(c.table)} x LEFT JOIN file_backfill f ON f.table_name = $1 AND f.bytes_column = $2 AND f.row_key = ${keyJson(c)}`, [c.table, c.bytes]);
    const blocked = (await q.query(`SELECT coalesce(f.verify_result, 'unverified') AS v, count(*)::int AS n FROM file_backfill f
        WHERE f.table_name = $1 AND f.bytes_column = $2 AND f.verify_result IS DISTINCT FROM 'match' GROUP BY 1`, [c.table, c.bytes])).rows;
    out.push({ table: c.table, ready: r.ready, notCopied: r.not_copied, blocked: Object.fromEntries(blocked.map((b) => [b.v, b.n])) });
  }
  return out;
}

/** the columns here + the HTML image categories are exactly the categories of file_is_referenced (split/file-domains.ts) */
export function columnsMatchRegistry(): boolean {
  const a = INLINE_COLUMNS.map((c) => `${c.category}:${c.table}`).sort().join();
  const b = Object.entries(FILE_TABLE).filter(([k]) => !HTML_IMAGE_CATEGORIES.includes(k as FileCategory)).map(([k, v]) => `${k}:${v.table}`).sort().join();
  return a === b;
}

/** the SHA-256 of a bytes column as SQL (bytea, or base64 text possibly a data: URL — decoded as decodeInline does) */
async function shaSql(q: Q, c: InlineColumn): Promise<string> {
  const t = (await one(q, `SELECT data_type FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 AND column_name = $2`, [c.table, c.bytes]))?.data_type;
  const col = `x.${ident(c.bytes)}`;
  return t === 'bytea' ? `encode(sha256(${col}), 'hex')`
    : `encode(sha256(decode(regexp_replace(regexp_replace(${col}, '^data:[^,]*;base64,', ''), '\\s', '', 'g'), 'base64')), 'hex')`;
}

type LinkOutcome = 'linked' | 'would_link' | 'r2_mismatch' | 'row_changed' | 'failed';
/** the approved switch (see the header); refuses a copy whose last verification is not 'match' */
export async function link(q: Q, opts: { only?: string[]; apply?: boolean } = {}) {
  await ready(q);
  const tally: Record<LinkOutcome, number> = { linked: 0, would_link: 0, r2_mismatch: 0, row_changed: 0, failed: 0 };
  const problems: { table: string; key: unknown; outcome: LinkOutcome; detail?: string }[] = [];
  for (const c of INLINE_COLUMNS) {
    if (opts.only && !opts.only.includes(c.table)) continue;
    const copies = (await q.query(`SELECT row_key, file_id, sha256, size_bytes FROM file_backfill
        WHERE table_name = $1 AND bytes_column = $2 AND verify_result = 'match' AND linked_at IS NULL ORDER BY copied_at`, [c.table, c.bytes])).rows;
    const shaOf = await shaSql(q, c);
    for (const f of copies) {
      try {
        let got: Buffer | null = null;
        try { got = await readFileBytes(q, null, f.file_id, c.category); } catch { got = null; }
        if (!got || sha256Hex(got) !== f.sha256 || got.length !== f.size_bytes) { tally.r2_mismatch++; problems.push({ table: c.table, key: f.row_key, outcome: 'r2_mismatch' }); continue; }
        if (!opts.apply) { tally.would_link++; continue; }
        const u = await q.query(`UPDATE ${ident(c.table)} x SET ${ident(c.fileId)} = $2, ${ident(c.bytes)} = NULL
            WHERE ${keyMatch(c, 1)} AND x.${ident(c.fileId)} IS NULL AND x.${ident(c.bytes)} IS NOT NULL AND ${shaOf} = $3`,
          [JSON.stringify(f.row_key), f.file_id, f.sha256]);
        if (u.rowCount !== 1) { tally.row_changed++; problems.push({ table: c.table, key: f.row_key, outcome: 'row_changed' }); continue; }
        await q.query(`UPDATE file_backfill SET linked_at = now(), verify_result = 'row_linked' WHERE table_name = $1 AND bytes_column = $2 AND row_key = $3::jsonb`,
          [c.table, c.bytes, JSON.stringify(f.row_key)]);
        tally.linked++;
      } catch (e) {
        tally.failed++; problems.push({ table: c.table, key: f.row_key, outcome: 'failed', detail: e instanceof Error ? e.message : String(e) });
      }
    }
  }
  return { tally, problems };
}
