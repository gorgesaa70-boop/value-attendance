// Playwright tests of the in-app document editor (web) and its print / PDF output, under the production CSP.
// Run from api/ (it uses the API's print builder and default templates):  node --import tsx --test ../app/web_editor/test/
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serve } from './serve.mjs';
import { buildPrintHtml } from '../../../api/src/lib/project-form-print.ts';
import { resolveHtml } from '../../../api/src/lib/project-form-html.ts';
import { BOOKING_HTML, BOOKING_PAGE, CONTRACT_HTML, CONTRACT_PAGE } from '../../../api/src/lib/project-form-defaults.ts';
import { FIELDS, FIELD_GROUPS, rawValues } from '../../../api/src/lib/project-form-fields.ts';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const HOST = `<!DOCTYPE html><html><head><meta charset="utf-8"><script src="editor/va-editor.js"></script></head>
<body style="margin:0"><div id="host" style="width:1100px;height:900px"></div><div id="pv" style="width:1000px;height:1200px"></div></body></html>`;
let srv: any; let base = ''; let browser: any; let page: any;
const problems: string[] = [];
const tmp = mkdtempSync(join(tmpdir(), 'va-editor-'));

before(async () => {
  srv = await serve({ '/valunivo/': HOST });
  base = srv.base;
  browser = await chromium.launch();
  page = await browser.newPage({ viewport: { width: 1200, height: 1000 } });
  page.on('console', (m: any) => { if (m.type() === 'error' || /Refused to|Content Security Policy/.test(m.text())) problems.push(m.text()); });
  page.on('pageerror', (e: any) => problems.push('pageerror: ' + e.message));
  await page.goto(base + '/valunivo/');
});
after(async () => { await browser?.close(); srv?.server.close(); });

const FIELD_JSON = FIELDS.map((f) => ({ ...f, allowed: !f.restricted }));
async function mount(html: string, pageSettings: any = BOOKING_PAGE) {
  return page.evaluate(async ([h, p, f, g]: any) => {
    (window as any).events = [];
    for (const id of Object.keys((window as any).VaEditor._editors)) (window as any).VaEditor.destroy(id);
    return (window as any).VaEditor.mount(document.getElementById('host'), JSON.stringify({ html: h, page: p, fields: f, groups: g }),
      (t: string) => (window as any).events.push(t));
  }, [html, pageSettings, FIELD_JSON, FIELD_GROUPS]);
}
const state = async (id: string) => JSON.parse(await page.evaluate((i: string) => (window as any).VaEditor.getState(i), id));
const wys = '.va-ed-page .jodit-wysiwyg';

test('loads under the production CSP (no eval, no inline script): no errors, right-to-left editing', async () => {
  const id = await mount('<p>عميل عربي ومعه English text و 123</p>');
  assert.match(id, /^va\d+$/);
  assert.equal(await page.$eval(wys, (e: any) => getComputedStyle(e).direction), 'rtl');
  assert.equal(await page.$eval(wys, (e: any) => getComputedStyle(e).fontFamily.includes('Cairo')), true);
  // typing mixed Arabic / English at the end of the paragraph
  await page.click(`${wys} p`);
  await page.keyboard.press('End');
  await page.keyboard.type(' — مرحبا Hello ٢٠٢٦');
  await page.waitForTimeout(400);
  const s = await state(id);
  assert.ok(s.html.includes('عميل عربي ومعه English text و 123 — مرحبا Hello ٢٠٢٦'), s.html);
  assert.ok((await page.evaluate(() => (window as any).events)).includes('change'), 'changes are reported (autosave)');
  assert.deepEqual(problems, []);
});

test('formatting toolbar: bold / italic / underline / colour / alignment / lists / undo-redo', async () => {
  const id = await mount('<p>نص للتنسيق</p>');
  await page.click(`${wys} p`);
  await page.keyboard.press('Control+A');
  for (const b of ['bold', 'italic', 'underline']) await page.click(`.jodit-toolbar-button_${b} button`);
  let s = await state(id);
  assert.ok(/<strong>|<b>/.test(s.html) && /<em>|<i>/.test(s.html) && /<u>/.test(s.html), s.html);
  await page.click('.jodit-toolbar-button_center button');
  s = await state(id);
  assert.match(s.html, /text-align:\s*center/);
  await page.click('.jodit-toolbar-button_ul button');
  s = await state(id);
  assert.match(s.html, /<ul>/);
  await page.click('.jodit-toolbar-button_undo button');
  s = await state(id);
  assert.doesNotMatch(s.html, /<ul>/, 'undo');
  await page.click('.jodit-toolbar-button_redo button');
  assert.match((await state(id)).html, /<ul>/, 'redo');
  // colour / highlight and line height through the editor's own commands (the same the toolbar menus run)
  await page.evaluate((i: string) => {
    const j = (window as any).VaEditor._editors[i].jodit;
    j.s.select(j.editor.querySelector('li') ?? j.editor.firstChild, true);
    j.execCommand('foreColor', false, '#c00000');
    j.execCommand('backColor', false, '#ffff00');
  }, id);
  s = await state(id);
  assert.match(s.html, /color:\s*(#c00000|rgb\(192, 0, 0\))/);
  assert.match(s.html, /background-color:\s*(#ffff00|rgb\(255, 255, 0\))/);
  assert.deepEqual(problems, []);
});

test('«إدراج حقل»: fields by group, restricted ones disabled, inserted as a locked piece that can be deleted', async () => {
  const id = await mount('<p>اسم العميل: </p>');
  await page.click(`${wys} p`);
  await page.keyboard.press('End');
  await page.click('.jodit-toolbar-button_vaField button');
  await page.waitForSelector('.va-field-menu');
  const groups = await page.$$eval('.va-field-menu h4', (xs: any[]) => xs.map((x) => x.textContent));
  assert.ok(groups.includes('العميل') && groups.includes('الوحدة') && groups.includes('السعر وخطة السداد'));
  assert.equal(await page.$eval('.va-field-menu button[data-key="client_phone"]', (b: any) => b.disabled), true, 'needs the client permission');
  await page.click('.va-field-menu button[data-key="client_name"]');
  let s = await state(id);
  assert.match(s.html, /<span class="va-field" data-field="client_name" contenteditable="false">اسم العميل<\/span>/);
  assert.equal(await page.$eval(`${wys} .va-field`, (e: any) => e.isContentEditable), false, 'its text cannot be typed into');
  // deleting it removes it whole
  await page.evaluate((i: string) => {
    const j = (window as any).VaEditor._editors[i].jodit;
    const f = j.editor.querySelector('.va-field');
    const r = j.ed.createRange(); r.setStartAfter(f); r.collapse(true); j.s.selectRange(r);
  }, id);
  await page.keyboard.press('Backspace');
  await page.keyboard.press('Backspace');
  s = await state(id);
  assert.doesNotMatch(s.html, /data-field/, s.html);
  // moving: cut + paste keeps it one piece
  await mount('<p>أ <span class="va-field" data-field="unit_no">رقم الوحدة</span> ب</p><p>ج</p>');
  const moved = await page.evaluate(() => {
    const ed = Object.values((window as any).VaEditor._editors)[0] as any;
    const f = ed.jodit.editor.querySelector('.va-field');
    ed.jodit.editor.querySelectorAll('p')[1].appendChild(f);
    ed.jodit.synchronizeValues();
    return ed.jodit.value;
  });
  assert.match(moved, /<p>ج<span class="va-field" data-field="unit_no"/);
  assert.deepEqual(problems, []);
});

test('tables with merged cells, images (embedded, resized), logo, signature area and page breaks survive a save', async () => {
  const id = await mount('<table style="width:100%;border-collapse:collapse"><tbody><tr><td style="border:1px solid #000">١</td><td style="border:1px solid #000">٢</td></tr>'
    + '<tr><td style="border:1px solid #000">٣</td><td style="border:1px solid #000">٤</td></tr></tbody></table><p>بعد الجدول</p>');
  const merged = await page.evaluate((i: string) => {
    const j = (window as any).VaEditor._editors[i].jodit;
    const tds = j.editor.querySelectorAll('td');
    const t = j.getInstance('Table', j.o);
    t.addSelection(tds[0]); t.addSelection(tds[1]);
    t.mergeSelected(j.editor.querySelector('table'));
    j.synchronizeValues();
    return j.value;
  }, id);
  assert.match(merged, /colspan="2"/, 'merged');
  const png = readFileSync(join(import.meta.dirname, '..', '..', 'assets', 'images', 'logo_letter.png')).toString('base64');
  await page.evaluate(([i, b64]: any) => {
    const j = (window as any).VaEditor._editors[i].jodit;
    j.s.setCursorIn(j.editor.querySelector('p'));
    j.s.insertHTML(`<img src="data:image/png;base64,${b64}" style="width:120px;float:left;margin:4px" alt="">`);
  }, [id, png]);
  await page.click(`${wys} p`);
  for (const b of ['vaLogo', 'vaSignature', 'vaPageBreak']) await page.click(`.jodit-toolbar-button_${b} button`);
  const s = await state(id);
  assert.match(s.html, /<img src="data:image\/png;base64,/);
  assert.match(s.html, /width:\s*120px/);
  assert.match(s.html, /data-field="developer_logo"/);
  assert.match(s.html, /va-signature/);
  assert.match(s.html, /jodit_page_break/);
  // R2-only: the server refuses a picture inside the HTML; the app uploads it first and sends its R2 reference
  // (app/lib/jph/pages/project_forms/editor_images.dart) — then the server keeps all of it
  const { cleanTemplateHtml } = await import('../../../api/src/lib/project-form-html.ts');
  assert.throws(() => cleanTemplateHtml(s.html), /الصور بتترفع الأول/);
  const ref = 'va-file:form_image/11111111-1111-4111-8111-111111111111';
  const sent = s.html.replace(/data:image\/png;base64,[A-Za-z0-9+/=]+/g, ref);
  const kept = cleanTemplateHtml(sent);
  for (const k of ['colspan="2"', ref, 'width:120px', 'developer_logo', 'va-signature', 'jodit_page_break']) assert.ok(kept.includes(k), k);
  assert.ok(!kept.includes('data:image/'), 'no picture inside what is stored');
  assert.deepEqual(problems, []);
});

test('page setup: size, orientation, margins; header and footer edited on their own tabs', async () => {
  const id = await mount('<p>محتوى</p>');
  await page.evaluate((i: string) => (window as any).VaEditor.setPage(i, JSON.stringify({ size: 'A5', orientation: 'landscape',
    margins: { top: 10, right: 12, bottom: 10, left: 12 }, pageNumbers: { enabled: true, position: 'center', format: 'n/N' }, fontSize: 12, lineHeight: 1.5 })), id);
  const w = await page.$eval('.va-ed-page', (e: any) => e.getBoundingClientRect().width);
  assert.ok(Math.abs(w - 210 * 96 / 25.4) < 2, `A5 landscape is 210mm wide (${w}px)`);
  await page.click('.va-ed-tabs button[data-part="header"]');
  await page.evaluate((i: string) => { (window as any).VaEditor._editors[i].jodit.value = '<p style="text-align:center">رأس الصفحة <span class="va-field" data-field="project_name">اسم المشروع</span></p>'; }, id);
  await page.click('.va-ed-tabs button[data-part="footer"]');
  await page.evaluate((i: string) => { (window as any).VaEditor._editors[i].jodit.value = '<p>تذييل ثابت</p>'; }, id);
  await page.click('.va-ed-tabs button[data-part="body"]');
  const s = await state(id);
  assert.equal(s.html, '<p>محتوى</p>');
  assert.match(s.page.header, /رأس الصفحة/);
  assert.match(s.page.header, /data-field="project_name"/);
  assert.equal(s.page.footer, '<p>تذييل ثابت</p>');
  assert.deepEqual([s.page.size, s.page.orientation, s.page.margins.top], ['A5', 'landscape', 10]);
  assert.deepEqual(problems, []);
});

const sampleRow = {
  unit_price: 3_000_000, deposit_amount: 50_000, area_m2: 42.5, planned_down_payment: 250_000, planned_installments: 8, planned_every_months: 3,
  unit_no: 'B-7', unit_type: 'تجاري', floor: 'أرضي', client_name: 'عميل تجريبي', client_phone: '01000000000', project_name: 'مشروع تجريبي',
  deposit_method: 'bank_transfer', deposit_paid_on: '2026-11-10', down_payment_due: '2026-12-01', reserved_on: '2026-11-10', developer_name: 'شركة تطوير تجريبية',
};
const longBody = (n: number) => Array.from({ length: n }, (_, i) => `<p>فقرة رقم ${i + 1} — نص عربي طويل لاختبار تعدد الصفحات، Mixed English ${i + 1}.</p>`).join('');

async function paged(printHtml: string) {
  return page.evaluate(async (h: string) => {
    const el = document.getElementById('pv')!;
    const pages = await (window as any).VaEditor.preview(el, h);
    const d = (el.querySelector('iframe') as HTMLIFrameElement).contentDocument!;
    const pageEls = [...d.querySelectorAll('.pagedjs_page')];
    const r = (pageEls[0] as HTMLElement).getBoundingClientRect();
    return { pages, n: pageEls.length,
      header: pageEls.map((p) => (p.querySelector('.pagedjs_margin-top-center')?.textContent ?? '').trim()),
      footer: pageEls.map((p) => (p.querySelector('.pagedjs_margin-bottom-center')?.textContent ?? '').trim()),
      w: r.width, h: r.height, dir: getComputedStyle(d.querySelector('.va-body')!).direction, text: d.body.innerText };
  }, printHtml);
}

test('preview (Paged.js): real A4 pages, page breaks, multi-page, header / footer on every page, page numbers, RTL', async () => {
  const values = rawValues(sampleRow, '2026-12-06', null);
  const body = resolveHtml(BOOKING_HTML, values, new Set()).html;
  const one = await paged(buildPrintHtml(body, BOOKING_PAGE, 'paged'));
  assert.equal(one.n, 1, 'the approved booking form is one page');
  assert.equal(one.pages, 1);
  assert.ok(Math.abs(one.w - 210 * 96 / 25.4) < 2 && Math.abs(one.h - 297 * 96 / 25.4) < 2, `A4 ${one.w}×${one.h}`);
  assert.equal(one.dir, 'rtl');
  assert.ok(one.text.includes('عميل تجريبي') && one.text.includes('50,000') && one.text.includes('خمسون ألفاً'));
  const pageSettings = { ...CONTRACT_PAGE, header: '<p>رأس — مشروع تجريبي</p>', footer: '<p>تذييل الصفحة</p>', pageNumbers: { enabled: true, position: 'right', format: 'n/N' } };
  const multi = await paged(buildPrintHtml(longBody(60) + '<div class="jodit_page_break"></div><p>صفحة بعد الفاصل</p>', pageSettings, 'paged'));
  assert.ok(multi.n >= 3, `several pages (${multi.n})`);
  assert.ok(multi.header.every((x: string) => x === 'رأس — مشروع تجريبي'), JSON.stringify(multi.header));
  assert.ok(multi.footer.every((x: string) => x === 'تذييل الصفحة'), JSON.stringify(multi.footer));
  const lastText = await page.evaluate(() => {
    const d = (document.querySelector('#pv iframe') as HTMLIFrameElement).contentDocument!;
    const ps = [...d.querySelectorAll('.pagedjs_page')];
    return (ps[ps.length - 1].querySelector('.pagedjs_page_content') as HTMLElement).innerText.trim();
  });
  assert.equal(lastText, 'صفحة بعد الفاصل', 'the page break starts a new page');
  const nums = await page.evaluate(() => {
    const d = (document.querySelector('#pv iframe') as HTMLIFrameElement).contentDocument!;
    return [...d.querySelectorAll('.pagedjs_margin-bottom-right > .pagedjs_margin-content')].map((m) => getComputedStyle(m, '::after').content);
  });
  assert.equal(nums.length, multi.n);
  assert.ok(nums.every((c: string) => /counter\(page\)|"\d+ \/ \d+"|\d/.test(c) || c.includes('counter')), JSON.stringify(nums));
  assert.deepEqual(problems, []);
});

function pdfInfo(file: string) {
  const info = execFileSync('pdfinfo', [file]).toString();
  const text = execFileSync('pdftotext', ['-layout', file, '-']).toString();
  return { pages: Number(/Pages:\s+(\d+)/.exec(info)![1]), size: /Page size:\s+([\d.]+) x ([\d.]+)/.exec(info)!.slice(1).map(Number), text };
}

test('PDF from the paged print (what «طباعة / حفظ PDF» gives): pages, A4, Arabic text, header / footer / numbers', async () => {
  const values = rawValues(sampleRow, '2026-12-06', null);
  const body = resolveHtml(CONTRACT_HTML, values, new Set()).html + longBody(30);
  const settings = { ...CONTRACT_PAGE, header: '<p>رأس الصفحة</p>', footer: '<p>تذييل</p>' };
  const printPage = await browser.newPage();
  printPage.on('console', (m: any) => { if (m.type() === 'error') problems.push('print: ' + m.text()); });
  const pages: Record<string, string> = {};
  const s2 = await serve(pages);
  pages['/valunivo/print'] = buildPrintHtml(body, settings, 'paged').split('%%VA_BASE%%').join(`/valunivo/editor`)
    .split('%%VA_FONT_REGULAR%%').join(`/valunivo/assets/assets/fonts/Cairo-Regular.ttf`).split('%%VA_FONT_BOLD%%').join(`/valunivo/assets/assets/fonts/Cairo-Bold.ttf`);
  await printPage.goto(`${s2.base}/valunivo/print`);
  await printPage.waitForFunction(() => document.querySelectorAll('.pagedjs_page').length > 1, undefined, { timeout: 20000 });
  await printPage.waitForTimeout(800);
  const n = await printPage.evaluate(() => document.querySelectorAll('.pagedjs_page').length);
  const file = join(tmp, 'paged.pdf');
  writeFileSync(file, await printPage.pdf({ preferCSSPageSize: true, printBackground: true }));
  await printPage.close(); s2.server.close();
  const p = pdfInfo(file);
  assert.equal(p.pages, n, 'one PDF page per laid-out page');
  assert.ok(p.pages >= 2);
  assert.ok(Math.abs(p.size[0] - 595.28) < 2 && Math.abs(p.size[1] - 841.89) < 2, `A4 points ${p.size}`);
  assert.ok(p.text.includes('B-7') && p.text.includes('3,000,000'));
  assert.ok(/تجريبي|يبيرجت/.test(p.text), 'Arabic text is real text in the PDF');
  assert.ok((p.text.match(/\d+\s*\/\s*\d+/g) ?? []).length >= p.pages, 'page numbers');
  assert.deepEqual(problems, []);
  assert.ok((p.text.match(/الصفحة رأس|رأس الصفحة/g) ?? []).length >= p.pages, 'the header on every page');
});

test('PDF from the native print (Android / Chromium, no script): header and footer repeat, page numbers, Arabic', async () => {
  const font = (f: string) => `data:font/ttf;base64,${readFileSync(join(import.meta.dirname, '..', '..', 'assets', 'fonts', f)).toString('base64')}`;
  const values = rawValues(sampleRow, '2026-12-06', null);
  const body = resolveHtml(CONTRACT_HTML, values, new Set()).html + longBody(40);
  const settings = { ...CONTRACT_PAGE, header: '<p>رأس الصفحة</p>', footer: '<p>تذييل</p>', pageNumbers: { enabled: true, position: 'center', format: 'n/N' } };
  const html = buildPrintHtml(body, settings, 'native').split('%%VA_FONT_REGULAR%%').join(font('Cairo-Regular.ttf')).split('%%VA_FONT_BOLD%%').join(font('Cairo-Bold.ttf'));
  assert.ok(!/<script/i.test(html), 'no script');
  const p2 = await browser.newPage();
  await p2.setContent(html, { waitUntil: 'load' });
  const file = join(tmp, 'native.pdf');
  writeFileSync(file, await p2.pdf({ preferCSSPageSize: true, printBackground: true }));
  await p2.close();
  const p = pdfInfo(file);
  assert.ok(p.pages >= 2, `${p.pages} pages`);
  assert.ok((p.text.match(/الصفحة رأس|رأس الصفحة/g) ?? []).length >= p.pages, 'the header on every page');
  assert.ok((p.text.match(/تذييل|ليييذت|ليذت/g) ?? []).length >= p.pages, 'the footer on every page');
  assert.ok((p.text.match(/\d+\s*\/\s*\d+/g) ?? []).length >= p.pages, 'page numbers');
  assert.ok(p.text.includes('B-7'));
});

test('print(): the browser print dialog is opened on the laid-out pages (no popup, nothing left behind)', async () => {
  const r = await page.evaluate(async (h: string) => {
    let printed = 0;
    const orig = HTMLIFrameElement.prototype;
    const pages = await new Promise<number>((res, rej) => {
      const obs = new MutationObserver(() => {
        const f = document.querySelector('iframe[name^="vaprint"][aria-hidden]') as HTMLIFrameElement | null;
        if (f && f.contentWindow && !(f as any)._hooked) { (f as any)._hooked = true; f.contentWindow.print = () => { printed++; }; }
      });
      obs.observe(document.body, { childList: true });
      (window as any).VaEditor.print(h).then(res, rej).finally(() => obs.disconnect());
    });
    return { pages, printed, orig: !!orig };
  }, buildPrintHtml('<p>طباعة</p>', BOOKING_PAGE, 'paged'));
  assert.equal(r.pages, 1);
  assert.equal(r.printed, 1);
  assert.deepEqual(problems, []);
});
