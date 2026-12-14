import { R2Client } from '../src/lib/r2.ts';

/**
 * An in-memory stand-in for R2 behind the REAL signed client (every request is built and signed exactly as for R2;
 * only the network is replaced). Used by default for every test database (helpers.ts), so every upload in the suite
 * goes through the R2-only path. It is NOT evidence of real R2 behaviour: the real bucket is exercised only by the
 * smoke check (r2-smoke.yml, files-r2-workflows.test.ts with R2_TEST_REAL=1).
 */
export interface FakeR2 {
  client: R2Client;
  objects: Map<string, { data: Uint8Array; type: string; sha: string }>;
  /** every request seen: method and object key */
  log: { method: string; key: string }[];
  /** make every request fail (R2 down) until set back */
  down: (on: boolean) => void;
}

export function fakeR2(): FakeR2 {
  const objects = new Map<string, { data: Uint8Array; type: string; sha: string }>();
  const log: { method: string; key: string }[] = [];
  let failing = false;
  const f = (async (url: string, init: RequestInit) => {
    const key = new URL(url).pathname;
    const hd = init.headers as Record<string, string>;
    if (!/^AWS4-HMAC-SHA256 /.test(hd.authorization ?? '')) return new Response(null, { status: 403 });
    log.push({ method: String(init.method), key });
    if (failing) return new Response('<Error><Code>InternalError</Code></Error>', { status: 500 });
    if (init.method === 'PUT') {
      if (hd['if-none-match'] === '*' && objects.has(key)) return new Response('<Error><Code>PreconditionFailed</Code></Error>', { status: 412 });
      objects.set(key, { data: new Uint8Array(init.body as Uint8Array), type: hd['content-type'], sha: hd['x-amz-meta-sha256'] });
      return new Response(null, { status: 200, headers: { etag: '"e"' } });
    }
    const o = objects.get(key);
    if (init.method === 'DELETE') { objects.delete(key); return new Response(null, { status: 204 }); }
    if (!o) return new Response(null, { status: 404 });
    if (init.method === 'HEAD') return new Response(null, { status: 200, headers: { 'content-length': String(o.data.length), 'content-type': o.type, 'x-amz-meta-sha256': o.sha } });
    if (init.method === 'GET') return new Response(o.data as unknown as BodyInit, { status: 200, headers: { 'content-type': o.type } });
    return new Response(null, { status: 405 });
  }) as unknown as typeof fetch;
  const client = new R2Client({ accountId: 'a'.repeat(32), accessKeyId: 'AKID', secretAccessKey: 'SECRET', bucket: 'valunivo-files', jurisdiction: 'eu' }, f);
  return { client, objects, log, down: (on) => { failing = on; } };
}
