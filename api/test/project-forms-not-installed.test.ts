import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { harness, cast, type Harness } from './helpers.ts';

/**
 * Before migration 107 is applied (production until the owner approves it): the new screens answer «not installed»
 * (503, reason not_installed) and every existing workflow — creating a project included — works exactly as before.
 */
let h: Harness; let c: Awaited<ReturnType<typeof cast>>;
before(async () => { h = await harness('2026-11-10T10:00:00Z', { migrationsExcept: ['107_project_documents.sql'] }); c = await cast(h); });
after(async () => { await h.close(); });

test('without migration 107: project forms are «not installed», projects are created as before', async () => {
  assert.equal((await h.db.query(`SELECT to_regclass('public.project_form_templates') AS t`)).rows[0].t, null);
  const pr = await h.call(c.t.owner, 'POST', '/exclusive/projects', { name: 'مشروع قبل 107', ownerName: 'أ. سامي' });
  assert.equal(pr.status, 201, JSON.stringify(pr.body));
  // the permission keys are not in this database yet: nobody holds them, so the screens are closed (403) or not installed (503)
  const r = await h.call(c.t.owner, 'GET', '/project-forms/projects');
  assert.ok([403, 503].includes(r.status), String(r.status));
  if (r.status === 503) assert.equal(r.body.error.details.reason, 'not_installed');
  const g = await h.call(c.t.owner, 'POST', `/project-forms/units/00000000-0000-4000-8000-000000000000/generate`, { kind: 'booking' });
  assert.ok([403, 503].includes(g.status));
});
