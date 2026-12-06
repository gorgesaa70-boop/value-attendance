import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { harness, cast, type Harness } from './helpers.ts';

/**
 * Before migration 109 is applied (production until the owner approves it): the document templates library is closed
 * (its permission keys do not exist yet), «active» answers «nothing customized» — so every screen prints its built-in
 * document exactly as before — and the cash records the vouchers are printed from work as before.
 */
let h: Harness; let c: Awaited<ReturnType<typeof cast>>;
before(async () => { h = await harness('2026-12-06T10:00:00Z', { migrationsExcept: ['109_app_document_templates.sql'] }); c = await cast(h); });
after(async () => { await h.close(); });

test('without migration 109: the library is closed, nothing is customized, printing falls back to the built-in layouts', async () => {
  assert.equal((await h.db.query(`SELECT to_regclass('public.app_doc_templates') AS t`)).rows[0].t, null);
  assert.equal((await h.call(c.t.owner, 'GET', '/doc-templates')).status, 403);
  assert.equal((await h.call(c.t.owner, 'GET', '/doc-templates/voucher_expense')).status, 403);
  const a = await h.call(c.t.acc, 'GET', '/doc-templates/active');
  assert.equal(a.status, 200);
  assert.deepEqual(a.body.active, {});
});
