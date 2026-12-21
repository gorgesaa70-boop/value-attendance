import sanitizeHtml from 'sanitize-html';
import { invalid } from '../http/errors.ts';
import { FIELD_SRC, LEGACY_PLACEHOLDER, REF_SRC } from './html-images.ts';
import { DEFAULT_PAGE, type PageSettings } from './project-form-defaults.ts';
import { BLANK, FIELD_BY_KEY, formatValue, type FieldDef } from './project-form-fields.ts';

/** The merge fields a template may hold and how each value is written: the project forms' catalog by default; each
 *  application document type has its own (app-doc-types.ts). */
export interface FieldCatalog {
  byKey: Map<string, FieldDef>;
  format: (def: FieldDef, v: string | number | null) => string;
}
export const PROJECT_CATALOG: FieldCatalog = { byKey: FIELD_BY_KEY, format: formatValue };

/**
 * The HTML a project form may hold. Everything the editor (Jodit) writes for text, tables, images and page breaks is
 * kept; anything that could run code or reach outside (scripts, event handlers, links, iframes, external images, CSS
 * url(...)) is dropped on the server, whatever the client sent. (contenteditable is not stored: the editor marks every
 * .va-field as not editable itself when it loads a document.)
 */
export const MAX_HTML = 3_000_000; // characters; images are R2 references (html-images.ts), never embedded

const CSS_VALUE = /^(?![\s\S]*(?:url|expression|image-set|attr|var|javascript)\s*\()[#\p{L}\p{N}\s.,%'"\-+()/!]{0,200}$/iu;
const STYLES = ['color', 'background-color', 'background', 'font-size', 'font-family', 'font-weight', 'font-style', 'text-decoration',
  'text-decoration-line', 'text-align', 'text-indent', 'line-height', 'letter-spacing', 'word-spacing', 'white-space', 'direction', 'unicode-bidi',
  'vertical-align', 'width', 'height', 'min-width', 'min-height', 'max-width', 'max-height', 'display', 'float', 'clear',
  'margin', 'margin-top', 'margin-right', 'margin-bottom', 'margin-left', 'margin-inline-start', 'margin-inline-end',
  'padding', 'padding-top', 'padding-right', 'padding-bottom', 'padding-left', 'padding-inline-start', 'padding-inline-end',
  'border', 'border-top', 'border-right', 'border-bottom', 'border-left', 'border-width', 'border-style', 'border-color', 'border-collapse',
  'border-spacing', 'border-radius', 'list-style-type', 'page-break-before', 'page-break-after', 'page-break-inside', 'break-before',
  'break-after', 'break-inside', 'table-layout', 'object-fit'];
/** a VALUE written into a merge-field image (never stored as data:: project forms write R2 references) */
const IMG_DATA = /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=\s]+$/;
/** the only src a STORED image may have: an R2 reference, or the placeholder of a merge-field image */
const IMG_STORED = (src: string) => REF_SRC.test(src) || src === FIELD_SRC;

/**
 * R2-only (owner policy 2026-12-12): an image embedded in the HTML is REFUSED (400 embedded_file) — the editor uploads
 * it first and inserts its reference. The one exception is the 1×1 placeholder GIF older editors put on a merge-field
 * image (a logo slot): it carries no content and is replaced by the placeholder src, never stored.
 */
function refuseEmbedded(html: string, field: string): string {
  return html.replace(/<img\b[^>]*>/gi, (tag) => {
    const m = /\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
    const src = (m?.[1] ?? m?.[2] ?? m?.[3] ?? '').replace(/\s+/g, '');
    if (!/^data:/i.test(src)) return tag;
    if (/\sdata-field\s*=/i.test(tag) && src === LEGACY_PLACEHOLDER) return tag.replace(m![0], ` src="${FIELD_SRC}"`);
    throw invalid('الصور بتترفع الأول — مش مسموح صورة جوه المستند نفسه', { field, reason: 'embedded_file' });
  });
}

function options(extra: Partial<sanitizeHtml.IOptions> = {}): sanitizeHtml.IOptions {
  return {
    allowedTags: ['p', 'div', 'span', 'br', 'b', 'strong', 'i', 'em', 'u', 's', 'strike', 'del', 'ins', 'sub', 'sup', 'h1', 'h2', 'h3', 'h4',
      'h5', 'h6', 'ul', 'ol', 'li', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'colgroup', 'col', 'caption', 'img', 'hr',
      'blockquote', 'font', 'pre'],
    allowedAttributes: {
      '*': ['style', 'class', 'dir', 'align', 'lang', 'title', 'data-field', 'data-if', 'data-blank', 'data-va'],
      td: ['colspan', 'rowspan', 'width', 'height', 'valign'],
      th: ['colspan', 'rowspan', 'width', 'height', 'valign'],
      table: ['border', 'cellpadding', 'cellspacing', 'width'],
      col: ['span', 'width'],
      img: ['src', 'alt', 'width', 'height'],
      font: ['color', 'face', 'size'],
      ol: ['start', 'type'],
    },
    allowedClasses: { '*': ['va-*', 'jodit_page_break'] },
    allowedStyles: { '*': Object.fromEntries(STYLES.map((k) => [k, [CSS_VALUE]])) },
    allowedSchemes: [],
    allowedSchemesByTag: { img: ['va-file', 'va-field'] },
    allowProtocolRelative: false,
    disallowedTagsMode: 'discard',
    // an image is kept only as an R2 reference (or a merge-field placeholder): never embedded, never a link elsewhere
    exclusiveFilter: (frame) => frame.tag === 'img' && !IMG_STORED(frame.attribs.src ?? ''),
    ...extra,
  };
}

export const clean = (html: string) => sanitizeHtml(html, options());

/** The merge fields used in a piece of HTML (spans, logo images, data-if and plain {{key}}). */
export function fieldsIn(html: string): string[] {
  const out = new Set<string>();
  for (const m of html.matchAll(/data-(?:field|if)="([^"]*)"/g)) out.add(m[1]);
  for (const m of html.matchAll(/\{\{\s*([a-z0-9_]+)\s*\}\}/g)) out.add(m[1]);
  return [...out];
}

/** A template's HTML from the client: cleaned, size-checked, and every field one the catalog knows. */
export function cleanTemplateHtml(html: unknown, field = 'html', cat: FieldCatalog = PROJECT_CATALOG): string {
  if (typeof html !== 'string') throw invalid('المحتوى ناقص', { field });
  if (html.length > MAX_HTML) throw invalid('المستند كبير جداً', { field, reason: 'too_large' });
  const out = clean(refuseEmbedded(html, field));
  const unknown = fieldsIn(out).filter((k) => !cat.byKey.has(k));
  if (unknown.length) throw invalid('في المستند حقول مش معروفة', { field, reason: 'unknown_fields', fields: unknown });
  return out;
}

const SIZES: Record<string, [number, number]> = { A4: [210, 297], A5: [148, 210], Letter: [216, 279], Legal: [216, 356] };
const mm = (v: unknown, def: number, min: number, max: number) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(Math.max(n, min), max) : def;
};

/** Page settings from the client: only the known keys, each within its range; header / footer cleaned like the body. */
export function cleanPage(v: unknown, cat: FieldCatalog = PROJECT_CATALOG): PageSettings {
  const b = (v && typeof v === 'object' ? v : {}) as Record<string, any>;
  const size = ['A4', 'A5', 'Letter', 'Legal', 'custom'].includes(b.size) ? b.size : 'A4';
  const [w, h] = size === 'custom' ? [mm(b.width, 210, 50, 1000), mm(b.height, 297, 50, 1000)] : SIZES[size];
  const m = (b.margins && typeof b.margins === 'object' ? b.margins : {}) as Record<string, unknown>;
  const pn = (b.pageNumbers && typeof b.pageNumbers === 'object' ? b.pageNumbers : {}) as Record<string, unknown>;
  const header = typeof b.header === 'string' ? b.header : '';
  const footer = typeof b.footer === 'string' ? b.footer : '';
  const fam = typeof b.fontFamily === 'string' && /^[\p{L}\p{N} \-]{1,40}$/u.test(b.fontFamily) ? b.fontFamily : DEFAULT_PAGE.fontFamily;
  return {
    size, width: w, height: h,
    orientation: b.orientation === 'landscape' ? 'landscape' : 'portrait',
    margins: { top: mm(m.top, 15, 0, 80), right: mm(m.right, 20, 0, 80), bottom: mm(m.bottom, 15, 0, 80), left: mm(m.left, 20, 0, 80) },
    header: cleanTemplateHtml(header.slice(0, MAX_HTML), 'page.header', cat),
    footer: cleanTemplateHtml(footer.slice(0, MAX_HTML), 'page.footer', cat),
    pageNumbers: { enabled: pn.enabled === true, position: pn.position === 'left' || pn.position === 'right' ? pn.position : 'center',
      format: pn.format === 'n' ? 'n' : 'n/N' },
    fontFamily: fam,
    fontSize: mm(b.fontSize, DEFAULT_PAGE.fontSize, 6, 40),
    lineHeight: mm(b.lineHeight, DEFAULT_PAGE.lineHeight, 0.8, 4),
  };
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const TD = 'border:0.6px solid #888;padding:5px 6px;text-align:center';
/** a 'table' field's value (JSON string[][], app-doc-types.ts valuesOf) as a table: every cell escaped, never HTML */
export function tableHtml(def: FieldDef, v: string | number | null): string {
  let rows: unknown;
  try { rows = JSON.parse(String(v ?? '[]')); } catch { rows = []; }
  const list = Array.isArray(rows) ? rows.filter(Array.isArray) as unknown[][] : [];
  const cols = def.columns ?? [];
  const head = cols.length ? `<thead><tr>${cols.map((c) => `<th style="${TD};background-color:#f1f5f9;font-weight:bold">${esc(c)}</th>`).join('')}</tr></thead>` : '';
  const body = list.map((r) => `<tr>${(cols.length ? cols.map((_, i) => r[i]) : r).map((c) => `<td style="${TD}">${esc(String(c ?? ''))}</td>`).join('')}</tr>`).join('');
  return `<table class="va-table" style="width:100%;border-collapse:collapse;margin:6px 0">${head}<tbody>${body}</tbody></table>`;
}
const unesc = (s: string) => s.replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

/**
 * Writes the values into a template's HTML. `values` holds the raw value of every field (null = not recorded);
 * `withheld` lists the fields this person may not see — written as «……» like a missing value.
 * Returns the HTML and the text actually written for each field used (the document's snapshot).
 */
export function resolveHtml(html: string, values: Record<string, string | number | null>, withheld: Set<string>, cat: FieldCatalog = PROJECT_CATALOG) {
  const FIELD_BY_KEY = cat.byKey;
  const formatValue = cat.format;
  const written: Record<string, string> = {};
  const present = (k: string) => !withheld.has(k) && values[k] != null && values[k] !== '';
  const text = (k: string, blank?: string) => {
    const def = FIELD_BY_KEY.get(k);
    if (!def) return BLANK;
    const t = present(k) ? formatValue(def, values[k]) : (blank && blank.length ? blank : formatValue(def, null));
    written[k] = present(k) ? t : '';
    return t;
  };
  const out = sanitizeHtml(html, options({
    // a filled merge-field image may carry a data: VALUE in a response that is printed, never stored (app documents:
    // the values the printing screen sends); project forms write R2 references, so their stored documents never do
    allowedSchemesByTag: { img: ['va-file', 'va-field', 'data'] },
    exclusiveFilter: (frame) => {
      if (frame.tag === 'img' && !frame.attribs['data-field'] && !IMG_STORED(frame.attribs.src ?? '')) return true;
      // a part shown only when its value exists (data-if) / a logo with no logo uploaded
      if (frame.attribs['data-if'] && !present(frame.attribs['data-if'])) return true;
      if (frame.tag === 'img' && frame.attribs['data-field']) {
        const k = frame.attribs['data-field'];
        if (FIELD_BY_KEY.get(k)?.format !== 'image' || !present(k) || !(IMG_DATA.test(String(values[k])) || REF_SRC.test(String(values[k])))) { written[k] = ''; return true; }
      }
      return false;
    },
    transformTags: {
      span: (tag, attribs) => {
        const k = attribs['data-field'];
        if (!k) return { tagName: tag, attribs };
        const blank = attribs['data-blank'] ? unesc(attribs['data-blank']) : undefined;
        const { 'data-blank': _b, ...rest } = attribs;
        // a table field: a marker here, the table itself written in below (every cell escaped there)
        if (FIELD_BY_KEY.get(k)?.format === 'table' && present(k)) {
          written[k] = String(values[k]);
          return { tagName: 'span', attribs: { class: 'va-table-at' }, text: `[[va-table:${k}]]` };
        }
        return { tagName: 'span', attribs: { ...rest, class: 'va-field va-resolved' }, text: text(k, blank) };
      },
      img: (tag, attribs) => {
        const k = attribs['data-field'];
        if (!k || FIELD_BY_KEY.get(k)?.format !== 'image' || !present(k)) return { tagName: tag, attribs };
        written[k] = 'image';
        return { tagName: 'img', attribs: { ...attribs, src: String(values[k]), class: 'va-field-img va-resolved' } };
      },
    },
    // plain {{key}} typed as text (the editor's span is the usual way)
    textFilter: (t) => t.replace(/\{\{\s*([a-z0-9_]+)\s*\}\}/g, (_m, k: string) => (FIELD_BY_KEY.has(k) ? esc(text(k)) : _m)),
  }));
  const withTables = out.replace(/<span class="va-table-at">\[\[va-table:([a-z0-9_]+)\]\]<\/span>/g, (m, k: string) => {
    const def = FIELD_BY_KEY.get(k);
    return def?.format === 'table' && present(k) ? tableHtml(def, values[k]) : m;
  });
  return { html: withTables, written };
}
