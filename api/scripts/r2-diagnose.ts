/**
 * READ-ONLY diagnosis of an R2 token that the smoke check refuses (403). Writes nothing, deletes nothing.
 *
 *   R2_ACCOUNT_ID=… R2_ACCESS_KEY_ID=… R2_SECRET_ACCESS_KEY=… R2_BUCKET=valunivo-files \
 *     node --experimental-transform-types --no-warnings scripts/r2-diagnose.ts
 *
 * Prints only: the SHAPE of the credentials (lengths / hex or not — never a value), the clock offset to R2, and per probe
 * the HTTP status and R2's <Code> / <Message> (any 32-hex string in a message is masked). Then which cause fits.
 * Probes, on the EU endpoint (where the bucket lives) and on the default endpoint:
 *   HeadBucket, ListObjectsV2 (prefix staging/smoke/, 1 key), HeadObject on a key never written, ListBuckets.
 */
import { createHash } from 'node:crypto';
import { signV4, uriEncode } from '../src/lib/r2.ts';

const env = (k: string) => (process.env[k] ?? '').trim();
const accountId = env('R2_ACCOUNT_ID'), keyId = env('R2_ACCESS_KEY_ID'), secret = env('R2_SECRET_ACCESS_KEY'), bucket = env('R2_BUCKET') || 'valunivo-files';
const raw = { accountId: process.env.R2_ACCOUNT_ID ?? '', keyId: process.env.R2_ACCESS_KEY_ID ?? '', secret: process.env.R2_SECRET_ACCESS_KEY ?? '' };
const shape = (v: string, r: string) => ({ set: v.length > 0, length: v.length, hex: /^[a-f0-9]+$/.test(v), hadWhitespace: r !== r.trim() || /\s/.test(r.trim()) });
console.log('credentials (shape only):', JSON.stringify({
  accountId: { ...shape(accountId, raw.accountId), expected: '32 hex' },
  accessKeyId: { ...shape(keyId, raw.keyId), expected: '32 hex (the R2 token id)' },
  secretAccessKey: { ...shape(secret, raw.secret), expected: '64 hex (SHA-256 of the token value)' },
  bucket,
}));
if (!accountId || !keyId || !secret) { console.log('VERDICT: a secret is not set at all'); process.exit(1); }

const mask = (s: string) => s.replace(/[a-f0-9]{32}/g, '<32-hex>');
const amzNow = () => new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
let skewSec: number | null = null;

async function probe(label: string, host: string, method: string, path: string, query: Record<string, string> = {}) {
  const amzDate = amzNow();
  const payloadHash = hash('');
  const headers: Record<string, string> = { 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate };
  const { signature, signedHeaders, scope } = signV4({ method, host, path, query, headers, payloadHash, amzDate, region: 'auto', accessKeyId: keyId, secretAccessKey: secret });
  headers.authorization = `AWS4-HMAC-SHA256 Credential=${keyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  const qs = Object.keys(query).sort().map((k) => `${uriEncode(k)}=${uriEncode(query[k])}`).join('&');
  try {
    const res = await fetch(`https://${host}${path}${qs ? `?${qs}` : ''}`, { method, headers, signal: AbortSignal.timeout(15000) });
    const date = res.headers.get('date');
    if (date && skewSec === null) skewSec = Math.round((Date.now() - Date.parse(date)) / 1000);
    const body = method === 'HEAD' ? '' : await res.text();
    const code = /<Code>([^<]+)<\/Code>/.exec(body)?.[1] ?? '';
    const msg = /<Message>([^<]+)<\/Message>/.exec(body)?.[1] ?? '';
    console.log(`${label.padEnd(44)} ${res.status} ${code} ${mask(msg)}`.trimEnd());
    return { status: res.status, code };
  } catch (e) {
    console.log(`${label.padEnd(44)} unreachable (${(e as Error).name})`);
    return { status: 0, code: 'unreachable' };
  }
}

const hosts = { eu: `${accountId}.eu.r2.cloudflarestorage.com`, default: `${accountId}.r2.cloudflarestorage.com` };
const b = `/${uriEncode(bucket)}`;
const r: Record<string, { status: number; code: string }> = {};
for (const [j, h] of Object.entries(hosts)) {
  r[`${j}.headBucket`] = await probe(`[${j}] HeadBucket`, h, 'HEAD', b);
  r[`${j}.list`] = await probe(`[${j}] ListObjectsV2 staging/smoke/ (1 key)`, h, 'GET', b, { 'list-type': '2', 'max-keys': '1', prefix: 'staging/smoke/' });
  r[`${j}.headObject`] = await probe(`[${j}] HeadObject (a key never written)`, h, 'HEAD', `${b}/staging/health/probe`);
  r[`${j}.listBuckets`] = await probe(`[${j}] ListBuckets`, h, 'GET', '/');
}
console.log(`clock offset to R2: ${skewSec ?? 'unknown'} s`);

const codes = Object.values(r).map((x) => x.code);
const objectOk = (j: string) => r[`${j}.headObject`].status === 404 || r[`${j}.headObject`].status === 200;
let verdict: string;
if (codes.includes('SignatureDoesNotMatch')) verdict = 'the secret does not belong to this access key id (secret wrong, or not the SHA-256 of the token value)';
else if (codes.includes('InvalidAccessKeyId') || codes.includes('Unauthorized')) verdict = 'the access key id is unknown to R2 (token deleted / rolled, or from another account)';
else if (codes.includes('RequestTimeTooSkewed')) verdict = 'clock skew';
else if (Object.values(r).every((x) => x.status === 0 || x.status >= 500)) verdict = 'R2 not reachable for this account id (TLS / 5xx on every probe): the account id is wrong, or the network blocks R2';
else if (objectOk('eu')) verdict = 'the token works on the EU bucket — the earlier 403 is not reproduced';
else if (objectOk('default')) verdict = 'the token reaches a NON-EU bucket of this name: the bucket / token jurisdiction does not match R2_JURISDICTION=eu';
else if (r['default.headBucket'].code === 'NoSuchBucket' || r['default.headBucket'].status === 404) verdict = 'the bucket exists only in the EU jurisdiction and the token is valid but has NO permission on it: token expired, its bucket scope / jurisdiction does not include valunivo-files (EU), its permission level is not Object Read & Write, or a client-IP filter excludes this runner';
else if (Object.values(r).some((x) => x.status === 403)) verdict = 'valid signature, no permission anywhere (403): token expired, scoped to other buckets, or IP-filtered';
else verdict = `unexpected answers — see the lines above`;
console.log(`VERDICT: ${verdict}`);
