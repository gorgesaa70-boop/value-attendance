import { createHash } from 'node:crypto';
import type { Q } from '../db.ts';
import { one } from '../db.ts';
import { FIELD_SRC, LEGACY_PLACEHOLDER, readHtmlImage, storeHtmlImage, type HtmlImageKind } from './html-images.ts';

/**
 * Moving the images EMBEDDED in template / document HTML (data: URLs, before 125) to R2.
 *
 *   htmlPlan     how many rows of each HTML / JSON column still embed an image (and how many images)
 *   htmlConvert  for each such row: every embedded image → storeHtmlImage (R2 put + HEAD size / SHA-256, then the
 *                image table, once per picture) → downloaded AGAIN and its SHA-256 compared with the embedded bytes →
 *                the row's text rebuilt with references (va-file:<kind>/<id>; the 1×1 field placeholder → va-field:image)
 *                → the rebuilt text mapped back (each reference → the exact original data: URL) must equal the original
 *                character for character. Only then, and only with { apply: true }, is the row rewritten — in its own
 *                statement, and only if the row still holds exactly the text that was checked (a row edited
 *                meanwhile is reported, never overwritten).
 *
 * Without apply nothing in a business row changes (the R2 copies and image rows are additive). Rewriting rows on
 * production is the owner's decision (after a clean dry run); see db/proposed/126_r2_only_enforce.sql.
 */
interface Target { table: string; key: string; kind: HtmlImageKind; html: string[]; json: string[] }
export const HTML_TARGETS: readonly Target[] = [
  { table: 'project_form_templates', key: 'id', kind: 'form_image', html: ['draft_html'], json: ['draft_page'] },
  { table: 'project_form_template_versions', key: 'id', kind: 'form_image', html: ['html'], json: ['page'] },
  { table: 'project_form_documents', key: 'id', kind: 'form_image', html: ['html'], json: ['page', 'field_values'] },
  { table: 'app_doc_templates', key: 'doc_type', kind: 'doc_image', html: ['draft_html'], json: ['draft_page'] },
  { table: 'app_doc_template_versions', key: 'id', kind: 'doc_image', html: ['html'], json: ['page'] },
  { table: 'app_doc_issues', key: 'id', kind: 'doc_image', html: [], json: ['field_values'] },
];

/** an embedded image: data:image/<type>;base64,<payload> (whitespace inside the payload allowed, as browsers do) */
const DATA_IMG = /data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]+/gi;
const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const colsOf = (t: Target) => [...t.html, ...t.json];
const textOf = (t: Target, c: string) => (t.json.includes(c) ? `${ident(c)}::text` : ident(c));
/** rows that still embed something: a data: image or the legacy placeholder */
const embeds = (t: Target) => colsOf(t).map((c) => `${textOf(t, c)} LIKE '%data:image/%'`).join(' OR ');

export async function htmlPlan(q: Q) {
  const out: { table: string; rows: number; images: number }[] = [];
  for (const t of HTML_TARGETS) {
    if (!(await one(q, `SELECT to_regclass($1) IS NOT NULL AS ok`, [`public.${t.table}`]))!.ok) continue;
    const rows = (await q.query(`SELECT ${colsOf(t).map((c) => `${textOf(t, c)} AS ${ident(c)}`).join(', ')} FROM ${ident(t.table)} WHERE ${embeds(t)}`)).rows;
    out.push({ table: t.table, rows: rows.length, images: rows.reduce((n, r) => n + colsOf(t).reduce((m, c) => m + (String(r[c] ?? '').match(DATA_IMG)?.length ?? 0), 0), 0) });
  }
  return out;
}

type Outcome = 'converted' | 'would_convert' | 'row_changed' | 'unsupported_image' | 'verify_failed' | 'failed';
export interface HtmlConvertResult { tally: Record<Outcome, number>; images: number; problems: { table: string; key: string; outcome: Outcome; detail?: string }[] }

/**
 * converts one text: every image to a reference (stored, then downloaded again), the placeholder to va-field:image.
 * Checked per occurrence: the bytes R2 holds under the reference = the bytes embedded at that place (SHA-256 + size);
 * the text between the images is copied unchanged; nothing embedded is left.
 */
async function convertText(q: Q, kind: HtmlImageKind, text: string, by: string | null, seen: Map<string, { ref: string; sha: string; size: number }>): Promise<{ text: string; images: number }> {
  let images = 0;
  const parts: string[] = []; let at = 0;
  for (const m of text.matchAll(DATA_IMG)) {
    const url = m[0]; const i = m.index!;
    parts.push(text.slice(at, i)); at = i + url.length;
    if (url === LEGACY_PLACEHOLDER) { parts.push(FIELD_SRC); continue; }
    const bytes = Buffer.from(url.slice(url.indexOf(',') + 1).replace(/\s+/g, ''), 'base64');
    const want = { sha: sha(bytes), size: bytes.length };
    let got = seen.get(`${kind}:${want.sha}`);
    if (!got) {
      const img = await storeHtmlImage(q, kind, bytes, by);   // 415 for a type that is not an accepted image
      const again = await readHtmlImage(q, kind, img.id);      // downloaded again: the bytes R2 really holds
      got = { ref: img.ref, sha: sha(again.bytes), size: again.bytes.length };
      seen.set(`${kind}:${want.sha}`, got); images++;
    }
    if (got.sha !== want.sha || got.size !== want.size) throw Object.assign(new Error('R2 does not hold the embedded bytes'), { outcome: 'verify_failed' as const });
    parts.push(got.ref);
  }
  parts.push(text.slice(at));
  const out = parts.join('');
  if (/data:image\//i.test(out)) throw Object.assign(new Error('an embedded image is left'), { outcome: 'unsupported_image' as const });
  return { text: out, images };
}

export async function htmlConvert(q: Q, opts: { apply?: boolean; limit?: number; createdBy?: string | null; only?: string[] } = {}): Promise<HtmlConvertResult> {
  const res: HtmlConvertResult = { tally: { converted: 0, would_convert: 0, row_changed: 0, unsupported_image: 0, verify_failed: 0, failed: 0 }, images: 0, problems: [] };
  const seen = new Map<string, { ref: string; sha: string; size: number }>();
  for (const t of HTML_TARGETS) {
    if (opts.only && !opts.only.includes(t.table)) continue;
    if (!(await one(q, `SELECT to_regclass($1) IS NOT NULL AS ok`, [`public.${t.table}`]))!.ok) continue;
    const rows = (await q.query(`SELECT ${ident(t.key)}::text AS k, ${colsOf(t).map((c) => `${textOf(t, c)} AS ${ident(c)}`).join(', ')}
        FROM ${ident(t.table)} WHERE ${embeds(t)} ORDER BY 1 LIMIT $1`, [opts.limit ?? 1_000_000])).rows;
    for (const r of rows) {
      try {
        const next: Record<string, string | null> = {};
        for (const c of colsOf(t)) {
          if (r[c] == null) { next[c] = null; continue; }
          const x = await convertText(q, t.kind, String(r[c]), opts.createdBy ?? null, seen);
          res.images += x.images; next[c] = x.text;
          if (t.json.includes(c)) JSON.parse(x.text);   // still valid JSON
        }
        if (!opts.apply) { res.tally.would_convert++; continue; }
        const changed = await (async () => {
          const sets = colsOf(t).map((c, i) => `${ident(c)} = $${i + 2}${t.json.includes(c) ? '::jsonb' : ''}`).join(', ');
          const same = colsOf(t).map((c, i) => `${textOf(t, c)} IS NOT DISTINCT FROM $${i + 2 + colsOf(t).length}`).join(' AND ');
          // va.html_backfill: the one change the history guards allow (125 §5) — set for this statement's transaction only
          const u = await q.query(`UPDATE ${ident(t.table)} SET ${sets} FROM (SELECT set_config('va.html_backfill', 'on', true)) AS html_backfill
              WHERE ${ident(t.key)}::text = $1 AND ${same}`,
            [r.k, ...colsOf(t).map((c) => next[c]), ...colsOf(t).map((c) => (r[c] == null ? null : String(r[c])))]);
          return u.rowCount === 1;   // one statement: the row is rewritten whole, or not at all
        })();
        if (changed) res.tally.converted++;
        else { res.tally.row_changed++; res.problems.push({ table: t.table, key: r.k, outcome: 'row_changed' }); }
      } catch (e: any) {
        const outcome: Outcome = e?.outcome ?? (e?.code === 'unsupported_media_type' || e?.code === 'payload_too_large' || e?.code === 'validation_failed' ? 'unsupported_image' : 'failed');
        res.tally[outcome]++;
        res.problems.push({ table: t.table, key: r.k, outcome, detail: e instanceof Error ? e.message : String(e) });
      }
    }
  }
  return res;
}
