import { generateKeyPairSync } from 'node:crypto';
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import type { Q } from '../src/db.ts';

/** 2026-12-15: phone push — high priority only when it matters, and one more try when Google is busy. FCM is a stub. */
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
process.env.FCM_SERVICE_ACCOUNT = JSON.stringify({ project_id: 'stub', client_email: 'stub@stub.test',
  private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() });
const { pushTo } = await import('../src/lib/fcm.ts');
const real = globalThis.fetch;
let answers: (number | 'down')[] = []; let sent: any[] = [];
globalThis.fetch = (async (u: string, i: RequestInit) => {
  if (String(u).includes('oauth2')) return new Response(JSON.stringify({ access_token: 't', expires_in: 3600 }));
  sent.push(JSON.parse(String(i.body)).message);
  const a = answers.shift() ?? 200;
  if (a === 'down') throw new Error('network');
  return new Response('{}', { status: a });
}) as typeof fetch;
after(() => { globalThis.fetch = real; });
beforeEach(() => { answers = []; sent = []; });
const q = { query: async (sql: string) => ({ rows: /FROM push_tokens p JOIN/.test(sql) ? [{ token: 'phone' }] : [], rowCount: 0 }) } as unknown as Q;
const push = async (type: string) => (await pushTo(q, '11111111-1111-4111-8111-111111111111', { id: 'n1', type, title: 'x', body: '' })).fcm;

test('a request to answer wakes the phone; plain news does not; a ring keeps its own high-priority message', async () => {
  for (const [type, want] of [['request_awaiting', 'HIGH'], ['lead_assigned', 'HIGH'], ['some_new_type', 'HIGH'], ['back_in_office', 'NORMAL'], ['tracking_weak_gps', 'NORMAL']]) {
    sent = []; await push(type);
    assert.equal(sent[0].android.priority, want, type);
    assert.equal(sent[0].notification.title, 'x', 'Android shows it by itself, the app stays closed');
  }
  sent = []; await push('unauthorized_exit');
  assert.deepEqual([sent[0].android.priority, sent[0].data.ring, sent[0].notification], ['HIGH', '1', undefined]);
});

test('busy or unreachable: sent once more, under the same tag so it shows once; a refusal is final', async () => {
  for (const bad of [503, 429, 'down'] as const) {
    sent = []; answers = [bad, 200];
    assert.deepEqual([(await push('lead_assigned')).sent, sent.length], [1, 2], String(bad));
    assert.deepEqual(sent.map((m) => m.android.notification.tag), ['n1', 'n1']);
  }
  sent = []; answers = [503, 503];
  assert.deepEqual([(await push('lead_assigned')).failed, sent.length], [1, 2], 'twice at most');
  sent = []; answers = [403];
  assert.deepEqual([(await push('lead_assigned')).failed, sent.length], [1, 1]);
});
