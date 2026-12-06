// Test server for the editor: the web build's layout (/valunivo/editor/…, /valunivo/assets/assets/fonts/…) with the
// production Content-Security-Policy and X-Frame-Options read from app/deploy/hostinger/.htaccess — so a test fails
// if the editor needs anything the enforced CSP does not allow.
import { createServer } from 'node:http';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { join, dirname, extname, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const app = join(here, '..', '..');
const htaccess = readFileSync(join(app, 'deploy', 'hostinger', '.htaccess'), 'utf8');
export const CSP = /Content-Security-Policy "([^"]+)"/.exec(htaccess)[1];
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.ttf': 'font/ttf', '.json': 'application/json' };

export function serve(extraPages = {}) {
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    let file = null;
    if (extraPages[url.pathname]) {
      res.writeHead(200, { 'content-type': TYPES['.html'], 'content-security-policy': CSP, 'x-frame-options': 'DENY' });
      return res.end(extraPages[url.pathname]);
    }
    if (url.pathname.startsWith('/valunivo/editor/')) file = join(app, 'web_editor', normalize(url.pathname.slice('/valunivo/editor/'.length)));
    else if (url.pathname.startsWith('/valunivo/assets/assets/')) file = join(app, 'assets', normalize(url.pathname.slice('/valunivo/assets/assets/'.length)));
    if (!file || !file.startsWith(app) || !existsSync(file) || !statSync(file).isFile()) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream', 'content-security-policy': CSP, 'x-frame-options': 'DENY' });
    res.end(readFileSync(file));
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, base: `http://127.0.0.1:${server.address().port}` })));
}
