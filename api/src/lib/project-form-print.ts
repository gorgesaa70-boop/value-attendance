import type { PageSettings } from './project-form-defaults.ts';
import { cleanPage, clean } from './project-form-html.ts';

/**
 * The printable page of a project form (template or generated document), one function for every output:
 *
 *  - engine 'paged' (web app: preview, print, «حفظ PDF» from the browser's print dialog): Paged.js lays the document
 *    out in real pages — the same page size, margins, running header / footer and page numbers in every browser.
 *    Its scripts are the web app's own files (%%VA_BASE%% = the editor folder, filled in by va-editor.js).
 *  - engine 'native' (Android: Printing.convertHtml; also any Chromium print): no script at all. The header and footer
 *    repeat on every page as a table's thead / tfoot (Chromium repeats them on each printed page); page numbers are
 *    CSS @page margin boxes (Chromium 131+).
 *
 * The Cairo font is the app's own (%%VA_FONT_REGULAR%% / %%VA_FONT_BOLD%%: a URL on the web, a data: URL on Android).
 * Everything that goes in is cleaned again here, so nothing but the allowed HTML is ever printed.
 */
export type Engine = 'paged' | 'native';

const css = (p: PageSettings, engine: Engine) => {
  const [w, h] = p.orientation === 'landscape' ? [p.height, p.width] : [p.width, p.height];
  const m = p.margins;
  const nb = p.pageNumbers;
  const num = nb.format === 'n' ? 'counter(page)' : 'counter(page) " / " counter(pages)';
  const footer = p.footer.trim() !== '';
  const header = p.header.trim() !== '';
  // with a footer in the middle of the bottom margin, centred page numbers move to the left corner
  const numBox = nb.position === 'center' ? (footer && engine === 'paged' ? 'bottom-left' : 'bottom-center') : `bottom-${nb.position}`;
  const boxes = [
    engine === 'paged' && header ? `@top-center { content: element(vaHeader); vertical-align: bottom; }` : '',
    engine === 'paged' && footer ? `@bottom-center { content: element(vaFooter); vertical-align: top; }` : '',
    nb.enabled ? `@${numBox} { content: ${num}; font-family: 'Cairo', sans-serif; font-size: 9pt; }` : '',
  ].join(' ');
  return `
@font-face { font-family: 'Cairo'; src: url('%%VA_FONT_REGULAR%%'); font-weight: 400; }
@font-face { font-family: 'Cairo'; src: url('%%VA_FONT_BOLD%%'); font-weight: 700; }
@page { size: ${w}mm ${h}mm; margin: ${m.top}mm ${m.right}mm ${m.bottom}mm ${m.left}mm; ${boxes} }
html, body { margin: 0; padding: 0; background: #fff; }
body { font-family: '${p.fontFamily}', 'Cairo', 'Arial', sans-serif; font-size: ${p.fontSize}pt; line-height: ${p.lineHeight}; color: #000;
  ${engine === 'paged' ? 'direction: ltr;' : 'direction: rtl; text-align: right;'} -webkit-print-color-adjust: exact; print-color-adjust: exact; }
.va-body, .va-run-header, .va-run-footer, table.va-frame { direction: rtl; text-align: right; }
p { margin: 0 0 4px 0; }
table { border-collapse: collapse; max-width: 100%; }
td, th { vertical-align: top; }
img { max-width: 100%; height: auto; }
.va-noborder td, .va-noborder th { border: none; }
.va-field { background: none; border: none; padding: 0; }
.va-field-img { display: inline-block; }
.jodit_page_break { break-before: page; page-break-before: always; height: 0; margin: 0; border: 0; }
.va-run-header { position: running(vaHeader); }
.va-run-footer { position: running(vaFooter); }
table.va-frame, table.va-frame > * > tr > td { border: none; padding: 0; width: 100%; }
table.va-frame > thead > tr > td { padding-bottom: 3mm; }
table.va-frame > tfoot > tr > td { padding-top: 3mm; }`;
};

export function buildPrintHtml(body: string, pageIn: unknown, engine: Engine, title = 'مستند'): string {
  const page = cleanPage(pageIn);
  const html = clean(body);
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  // Paged.js does not split overflowing content when the root is right-to-left (it then breaks only at forced breaks), so
  // for it the root stays left-to-right and every content block is right-to-left (.va-body / header / footer)
  const head = `<!DOCTYPE html><html lang="ar"${engine === 'paged' ? '' : ' dir="rtl"'}><head><meta charset="utf-8"><title>${esc(title)}</title><style>${css(page, engine)}</style>`;
  if (engine === 'paged') {
    return `${head}<script src="%%VA_BASE%%/va-print.js"></script><script src="%%VA_BASE%%/vendor/paged.polyfill.min.js"></script></head><body>`
      + (page.header.trim() ? `<div class="va-run-header">${page.header}</div>` : '')
      + (page.footer.trim() ? `<div class="va-run-footer">${page.footer}</div>` : '')
      + `<div class="va-body">${html}</div></body></html>`;
  }
  if (!page.header.trim() && !page.footer.trim()) return `${head}</head><body><div class="va-body">${html}</div></body></html>`;
  return `${head}</head><body><table class="va-frame">`
    + (page.header.trim() ? `<thead><tr><td>${page.header}</td></tr></thead>` : '')
    + (page.footer.trim() ? `<tfoot><tr><td>${page.footer}</td></tr></tfoot>` : '')
    + `<tbody><tr><td><div class="va-body">${html}</div></td></tr></tbody></table></body></html>`;
}
