import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { harness, cast, insertEmployee, PW, type Harness } from './helpers.ts';

/**
 * 113 (owner request 2026-12-10): «مسؤول إداري» edits a project's form template and approves its version, like the
 * owner; archiving stays with the owner / manager; a salesperson still cannot edit.
 */
let h: Harness; let c: Awaited<ReturnType<typeof cast>>; let ao = ''; let tpl = '';
before(async () => {
  h = await harness('2026-12-10T10:00:00Z'); c = await cast(h);
  await insertEmployee(h.db, { code: 'AO1', name: 'المسؤول الإداري', role: 'admin_officer' });
  ao = await h.login('AO1', PW);
  const pr = await h.call(c.t.owner, 'POST', '/exclusive/projects', { name: 'برج القوالب', ownerName: 'أ. سامي', ownerPhone: '0100' });
  assert.equal(pr.status, 201, JSON.stringify(pr.body));
  tpl = (await h.call(c.t.owner, 'GET', `/project-forms/projects/${pr.body.project.id}/templates`)).body.templates[0].id;
});
after(async () => { await h.close(); });

test('the administrative officer edits a template, approves it, and the new version is current; no archive', async () => {
  const t0 = (await h.call(ao, 'GET', `/project-forms/templates/${tpl}`));
  assert.equal(t0.status, 200, JSON.stringify(t0.body));
  const s = await h.call(ao, 'PUT', `/project-forms/templates/${tpl}/draft`,
    { html: t0.body.template.draftHtml + '<p>تعديل المسؤول الإداري</p>', page: t0.body.template.draftPage, rev: t0.body.template.draftRev });
  assert.equal(s.status, 200, JSON.stringify(s.body));
  assert.equal(s.body.template.unpublishedChanges, true);
  const p = await h.call(ao, 'POST', `/project-forms/templates/${tpl}/publish`, { rev: s.body.template.draftRev });
  assert.equal(p.status, 201, JSON.stringify(p.body));
  const t1 = (await h.call(ao, 'GET', `/project-forms/templates/${tpl}`)).body.template;
  assert.deepEqual([t1.currentVersionNo, t1.unpublishedChanges], [2, false]);
  assert.equal((await h.call(ao, 'POST', `/project-forms/templates/${tpl}/archive`, {})).status, 403, 'archiving stays with the owner / manager');
  assert.equal((await h.call(c.t.e1, 'PUT', `/project-forms/templates/${tpl}/draft`, { html: '<p>x</p>', page: {}, rev: t1.draftRev })).status, 403);
});
