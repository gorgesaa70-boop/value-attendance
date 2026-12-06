// Playwright tests of the phone's editor host (web_editor/host.html + va-host.js, run by the Android app in a WebView —
// editor_bridge_native.dart). The files are laid out as the APK bundles them (flutter_assets/web_editor/…, the fonts in
// flutter_assets/assets/fonts/) and opened from file://, as the WebView opens them; the app's JavaScript channel
// (VaBridge) is played by the test. This checks the editor itself, the messages the app relies on, the CSP and that
// nothing is fetched from the network. It does NOT replace trying the APK on a real phone.
// Run from api/:  node --import tsx --test ../app/web_editor/test/host.test.ts
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { cpSync, mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { APP_DOC_BY_KEY } from '../../../api/src/lib/app-doc-types.ts';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const here = resolve(import.meta.dirname, '..');
const root = mkdtempSync(join(tmpdir(), 'va-host-'));
const assets = join(root, 'flutter_assets');
let browser: any; let page: any;
const problems: string[] = [];
const requests: string[] = [];
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

before(async () => {
  mkdirSync(join(assets, 'assets', 'fonts'), { recursive: true });
  cpSync(here, join(assets, 'web_editor'), { recursive: true, filter: (s) => !s.includes(`${'/'}test`) });
  cpSync(resolve(here, '../assets/fonts'), join(assets, 'assets', 'fonts'), { recursive: true });
  browser = await chromium.launch();
  page = await browser.newPage({ viewport: { width: 412, height: 860 }, isMobile: true, hasTouch: true }); // a phone
  page.on('console', (m: any) => { if (m.type() === 'error' || /Refused to|Content Security Policy/.test(m.text())) problems.push(m.text()); });
  page.on('pageerror', (e: any) => problems.push('pageerror: ' + e.message));
  page.on('request', (r: any) => requests.push(r.url()));
  // the app's channel: every message the host sends, kept in order
  // (a string: tsx's helpers must not leak into the page)
  await page.addInitScript({ content: 'window.msgs = []; window.VaBridge = { postMessage: function (s) { window.msgs.push(JSON.parse(s)); } };' });
  await page.goto(pathToFileURL(join(assets, 'web_editor', 'host.html')).href);
});
after(async () => { await browser?.close(); });

const msgs = () => page.evaluate(() => (window as any).msgs);
async function waitFor(ev: string, after = 0) {
  await page.waitForFunction(([e, n]: any) => (window as any).msgs.slice(n).some((m: any) => m.event === e), [ev, after], { timeout: 30000 });
  const all = await msgs();
  return all.slice(after).filter((m: any) => m.event === ev).pop();
}

const T = APP_DOC_BY_KEY.get('voucher_expense')!;

test('the host loads, mounts the editor with a document type\'s fields and sends its state', async () => {
  await waitFor('loaded');
  await page.evaluate((cfg: string) => (window as any).VaHost.mount(cfg),
    JSON.stringify({ html: T.html, page: T.page, fields: T.fields.map((f) => ({ ...f, allowed: true })), groups: T.groups, readOnly: false, mode: 'template' }));
  const m = await waitFor('mounted');
  assert.ok(m.id);
  const st = JSON.parse(m.state);
  assert.ok(st.html.includes('data-field="amount"'), 'the merge fields are kept');
  assert.equal(st.page.size, 'A4');
  assert.ok(await page.locator('.va-ed-bar .jodit-toolbar-button_vaImage').first().isVisible(), 'the toolbar (with «صورة من الجهاز») is on the screen');
  const fit = await page.evaluate(() => {
    const f = document.querySelector('.va-ed-page') as HTMLElement;
    return { zoom: Number(getComputedStyle(f).zoom), right: f.getBoundingClientRect().right, width: document.documentElement.clientWidth };
  });
  assert.ok(fit.zoom < 1 && fit.right <= fit.width + 1, `the A4 page fits the phone's width (${JSON.stringify(fit)})`);
});

test('typing reaches the app (debounced change with the state); flush answers at once', async () => {
  const n = (await msgs()).length;
  await page.locator('.jodit-wysiwyg').first().click();
  await page.keyboard.press('End');
  await page.keyboard.type(' نص من الموبايل');
  const c = await waitFor('change', n);
  assert.ok(JSON.parse(c.state).html.includes('نص من الموبايل'));
  const n2 = (await msgs()).length;
  await page.keyboard.type(' كمان');
  await page.evaluate(() => (window as any).VaHost.flush());
  const s = await waitFor('state', n2);
  assert.ok(JSON.parse(s.state).html.includes('كمان'), 'the last keystrokes are in the flushed state');
});

test('a picture: the editor asks the app, inserts only a real data: image', async () => {
  const n = (await msgs()).length;
  await page.locator('.va-ed-bar .jodit-toolbar-button_vaImage button').first().click(); // «صورة من الجهاز»
  await waitFor('pickImage', n);
  await page.evaluate(() => (window as any).VaHost.insertImage('data:image/png;base64,AAA" onerror="alert(1)'));
  await page.evaluate(() => (window as any).VaHost.flush());
  let s = JSON.parse((await waitFor('state', n)).state);
  assert.ok(!s.html.includes('onerror'), 'a value that is not a data: image is refused');
  const n2 = (await msgs()).length;
  await page.locator('.va-ed-bar .jodit-toolbar-button_vaImage button').first().click();
  await waitFor('pickImage', n2);
  await page.evaluate((src: string) => (window as any).VaHost.insertImage(src), PNG);
  await page.evaluate(() => (window as any).VaHost.flush());
  s = JSON.parse((await waitFor('state', n2)).state);
  assert.ok(s.html.includes(PNG.slice(0, 40)), 'the picture is in the document');
});

test('page settings from the app; read-only', async () => {
  const n = (await msgs()).length;
  await page.evaluate(() => (window as any).VaHost.setPage(JSON.stringify({ size: 'A5', width: 148, height: 210, orientation: 'portrait',
    margins: { top: 10, right: 10, bottom: 10, left: 10 }, fontSize: 12, lineHeight: 1.5 })));
  const c = await waitFor('change', n);
  const st = JSON.parse(c.state);
  assert.equal(st.page.size, 'A5');
  assert.ok(st.page.header !== undefined, 'the header / footer are kept');
  await page.evaluate(() => (window as any).VaHost.setReadOnly(true));
  assert.ok(await page.locator('.va-ed-readonly').count() > 0);
  await page.evaluate(() => (window as any).VaHost.setReadOnly(false));
});

test('the Cairo font loads from the bundled assets; no CSP violation; nothing from the network', async () => {
  const ok = await page.evaluate(async () => { await document.fonts.ready; return document.fonts.check('16px Cairo'); });
  assert.ok(ok, 'Cairo');
  assert.deepEqual(problems, []);
  // (blob: — the editor's own in-page image copies)
  const outside = requests.filter((u) => !/^(file|data|blob):/.test(u));
  assert.deepEqual(outside, [], 'only the bundled files');
});
