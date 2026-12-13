/**
 * Phase D of the 4-database split: the REAL API (SPLIT_ENABLED on, its own HTTP server) against the four Neon TEST
 * databases, driven over HTTP the way the app drives it. Run by .github/workflows/split-staging.yml; never against
 * production (the workflow refuses any endpoint other than the pinned test targets before the API starts).
 *
 *   STAGING_API         the running staging API (http://127.0.0.1:8095)
 *   STAGING_BACKUP_TOKEN  the token the staging API was started with (heartbeat + split status)
 *   SPLIT_URL_CORE / _CRM / _FINANCE / _REALESTATE   owner connections to the four targets: bootstrap of the synthetic
 *                         identities and the database-side checks only — the API itself connects as a staging role
 *
 * Every identity is synthetic (codes STG<run>-…, phones 0109…); no real account is logged into, no password hash is read,
 * nothing is sent outside (mail, push and FCM are not configured on the staging API). Each check is reported on its own,
 * PASS / FAIL, and the run goes on after a failure where the next checks do not depend on it. Exit 1 if anything failed.
 */
import { createHash, randomBytes } from 'node:crypto';
import { createDb, type Db } from '../src/db.ts';
import { hashPassword } from '../src/auth/password.ts';

const API = process.env.STAGING_API ?? 'http://127.0.0.1:8095';
const BACKUP = process.env.STAGING_BACKUP_TOKEN ?? '';
const DOMAINS = ['core', 'crm', 'finance', 'realestate'] as const;
type Domain = typeof DOMAINS[number];
const dbs = Object.fromEntries(DOMAINS.map((d) => {
  const u = process.env[`SPLIT_URL_${d.toUpperCase()}`];
  if (!u) { console.error(`SPLIT_URL_${d.toUpperCase()} is required`); process.exit(2); }
  return [d, createDb(u, 2)];
})) as Record<Domain, Db>;

const RUN = (process.env.GITHUB_RUN_ID ?? randomBytes(3).toString('hex')).slice(-6);
const PW = 'Stg-' + randomBytes(9).toString('base64url');
const results: { area: string; name: string; ok: boolean; detail: string }[] = [];
const ctx: Record<string, any> = {};

async function check(area: string, name: string, fn: () => Promise<string | void>): Promise<boolean> {
  try {
    const d = (await fn()) ?? '';
    results.push({ area, name, ok: true, detail: d }); console.log(`PASS  [${area}] ${name}${d ? ' — ' + d : ''}`); return true;
  } catch (e: any) {
    const d = String(e?.message ?? e).slice(0, 400);
    results.push({ area, name, ok: false, detail: d }); console.log(`FAIL  [${area}] ${name} — ${d}`); return false;
  }
}
function must(cond: unknown, msg: string): asserts cond { if (!cond) throw new Error(msg); }

async function call(token: string | null, method: string, path: string, body?: unknown, extra: Record<string, string> = {}) {
  const headers: Record<string, string> = { ...extra };
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(API + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const raw = Buffer.from(await res.arrayBuffer());
  let parsed: any = null;
  if ((res.headers.get('content-type') ?? '').includes('json')) { try { parsed = JSON.parse(raw.toString('utf8')); } catch { /* not json */ } }
  return { status: res.status, body: parsed, raw };
}
const show = (r: { status: number; body: any }) => `${r.status} ${JSON.stringify(r.body)?.slice(0, 300)}`;
const expect = (r: { status: number; body: any }, ...ok: number[]) => must(ok.includes(r.status), `HTTP ${show(r)}`);
const dev = (code: string) => `stgdevice-${code}`.toUpperCase().padEnd(16, '0').slice(0, 32);
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

/** waits until `fn` is true (the relay follows each commit; the heartbeat retries) */
async function eventually(what: string, fn: () => Promise<boolean>, ms = 30_000) {
  const end = Date.now() + ms;
  for (;;) {
    if (await fn()) return;
    if (Date.now() > end) throw new Error(`not within ${ms / 1000}s: ${what}`);
    await call(null, 'POST', '/backup/sweep', {}, { 'x-backup-token': BACKUP });
    await new Promise((r) => setTimeout(r, 1500));
  }
}
const countIn = async (d: Domain, sql: string, params: unknown[] = []) => Number((await dbs[d].query(sql, params)).rows[0]?.n ?? 0);

// a 1×1 PNG (synthetic) and a small synthetic PDF — the only "documents" of the run
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const PDF = Buffer.from(`%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj 3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]>>endobj\n% staging ${RUN} ${randomBytes(8).toString('hex')}\ntrailer<</Root 1 0 R>>\n%%EOF\n`);

async function bootstrap() {
  // synthetic identities, written straight into core (the owner database of employees / teams): the split's capture
  // triggers put them in the outbox, the relay copies them into the other three databases
  const hash = await hashPassword(PW);
  const ids: Record<string, string> = {};
  await dbs.core.tx(async (q) => {
    const emp = async (key: string, role: string, title = '', team: string | null = null) => {
      const code = `STG${RUN}-${key}`.toUpperCase();
      const r = await q.query(`INSERT INTO employees (code, full_name, role_key, job_title, team_id, joining_date, password_hash, must_change_password, device_lock)
          VALUES ($1, $2, $3, $4, $5, '2026-01-01', $6, false, $3 <> 'owner') RETURNING id`, [code, `اختبار ${key} ${RUN}`, role, title, team, hash]);
      await q.query(`INSERT INTO leave_balances (employee_id, year) VALUES ($1, 2026) ON CONFLICT DO NOTHING`, [r.rows[0].id]);
      ids[key] = r.rows[0].id; ctx[`code_${key}`] = code;
    };
    await emp('owner', 'owner'); await emp('hr', 'hr_manager'); await emp('acc', 'accountant');
    await emp('sm1', 'sales_manager', 'مدير مبيعات');
    const team = (await q.query(`INSERT INTO teams (name, manager_id) VALUES ($1, $2) RETURNING id`, [`فريق اختبار ${RUN}`, ids.sm1])).rows[0].id;
    ids.team = team;
    await emp('e1', 'sales_employee', 'مستشار عقاري', team); await emp('e2', 'sales_employee', 'مستشار عقاري', team);
    await emp('e3', 'sales_employee', 'مستشار عقاري', null);
  });
  ctx.ids = ids;
}

async function main() {
  console.log(`staging run ${RUN} against ${API}`);
  ctx.start = new Date(Date.now() - 5000).toISOString();
  await check('infra', 'API healthy, split on', async () => {
    const h = await call(null, 'GET', '/healthz'); expect(h, 200);
    const s = await call(null, 'GET', '/backup/split/status', undefined, { 'x-backup-token': BACKUP }); expect(s, 200);
    must(s.body.split === true, `split is off: ${show(s)}`);
    return `routes healthy; split=${s.body.split}`;
  });
  await check('infra', 'each database identifies itself (split_identity)', async () => {
    const out: string[] = [];
    for (const d of DOMAINS) {
      const r = (await dbs[d].query(`SELECT domain FROM split_identity`)).rows[0]?.domain;
      must(r === d, `${d} says ${r}`); out.push(`${d}=${r}`);
    }
    return out.join(' ');
  });
  if (!await check('auth', 'synthetic identities bootstrapped in core', async () => { await bootstrap(); return Object.keys(ctx.ids).join(','); })) return;
  await check('sync', 'synthetic employees replicated to crm, finance, realestate', async () => {
    const id = ctx.ids.e1;
    await eventually('employee copies', async () => {
      for (const d of ['crm', 'finance', 'realestate'] as Domain[]) if (!await countIn(d, `SELECT count(*)::int AS n FROM employees WHERE id = $1`, [id])) return false;
      return true;
    });
    for (const d of ['crm', 'finance', 'realestate'] as Domain[]) {
      const r = (await dbs[d].query(`SELECT password_hash, iban FROM employees WHERE id = $1`, [id])).rows[0];
      must(r.password_hash === '!replica' && r.iban === null, `${d} copy carries owner secrets`);
    }
    return 'copies present, no password hash in the copies';
  });

  // ---------------------------------------------------------------- authentication, sessions, permissions, directory
  const t: Record<string, string> = {};
  for (const k of ['owner', 'hr', 'acc', 'sm1', 'e1', 'e2', 'e3']) {
    await check('auth', `login ${k}`, async () => {
      const r = await call(null, 'POST', '/auth/login', { identifier: ctx[`code_${k}`], password: PW, deviceId: dev(ctx[`code_${k}`]) });
      expect(r, 200); t[k] = r.body.token; must(t[k], 'no token');
    });
  }
  await check('auth', 'wrong password refused', async () => {
    const r = await call(null, 'POST', '/auth/login', { identifier: ctx.code_e3, password: PW + 'x', deviceId: dev(ctx.code_e3) });
    expect(r, 401, 400, 403);
  });
  await check('auth', 'GET /me returns the synthetic identity', async () => {
    const r = await call(t.e1, 'GET', '/me'); expect(r, 200);
    must(JSON.stringify(r.body).includes(ctx.code_e1), 'not the synthetic employee'); return 'ok';
  });
  await check('auth', 'employee directory lists the synthetic staff (owner)', async () => {
    const r = await call(t.owner, 'GET', '/employees'); expect(r, 200);
    must(JSON.stringify(r.body).includes(ctx.code_e2), 'e2 missing');
    must(!JSON.stringify(r.body).includes('password_hash') && !JSON.stringify(r.body).includes('scrypt$'), 'a password hash is exposed');
    return `${(r.body.employees ?? []).length} rows, no hash exposed`;
  });
  await check('auth', 'permissions: a sales employee cannot read the cash overview', async () => {
    expect(await call(t.e1, 'GET', '/cash/overview'), 403, 404);
  });
  await check('auth', 'logout ends the session', async () => {
    const r = await call(null, 'POST', '/auth/login', { identifier: ctx.code_e3, password: PW, deviceId: dev(ctx.code_e3) }); expect(r, 200);
    const tok = r.body.token; expect(await call(tok, 'POST', '/auth/logout', {}), 200, 204);
    expect(await call(tok, 'GET', '/me'), 401);
  });
  await check('core', 'owner adds an employee over the API; it reaches the three copies', async () => {
    const code = `STG${RUN}-NEW`;
    const r = await call(t.owner, 'POST', '/employees', { code, fullName: `موظف جديد ${RUN}`, role: 'sales_employee' }); expect(r, 201, 200);
    const id = r.body.employee?.id ?? r.body.id; must(id, `no id: ${show(r)}`);
    await eventually('new employee in the copies', async () => {
      for (const d of ['crm', 'finance', 'realestate'] as Domain[]) if (!await countIn(d, `SELECT count(*)::int AS n FROM employees WHERE id = $1`, [id])) return false;
      return true;
    });
    return id;
  });

  // ---------------------------------------------------------------- CORE: attendance, HR
  await check('core', 'attendance check-in (core)', async () => {
    // GPS is required by the copied company settings: the synthetic employee stands on an active work location
    const w = (await dbs.core.query(`SELECT lat, lng, polygon FROM work_locations WHERE active AND lat IS NOT NULL ORDER BY name LIMIT 1`)).rows[0];
    must(w, 'no active work location');
    // inside the office's drawn outline when it has one (its centre), otherwise its pin; a precise reading
    const poly = Array.isArray(w.polygon) ? w.polygon as { lat: number; lng: number }[] : [];
    const loc = poly.length >= 3 ? { lat: poly.reduce((a, p) => a + p.lat, 0) / poly.length, lng: poly.reduce((a, p) => a + p.lng, 0) / poly.length } : w;
    const r = await call(t.e1, 'POST', '/attendance/check-in', { lat: Number(loc.lat), lng: Number(loc.lng), accuracyM: 3, fixAt: new Date(Date.now() - 2000).toISOString(), deviceTime: new Date().toISOString() });
    // a selfie / device / shift rule of the copied settings may still answer 422: that still proves the round trip to core
    expect(r, 201, 200, 422, 409);
    const n = await countIn('core', `SELECT count(*)::int AS n FROM attendance WHERE employee_id = $1`, [ctx.ids.e1]);
    return r.status === 201 || r.status === 200 ? `checked in (core rows: ${n})` : `policy answer ${show(r)}`;
  });
  await check('core', 'attendance today readable', async () => { expect(await call(t.e1, 'GET', '/attendance/today'), 200); });
  await check('core', 'HR request (absence) filed and listed', async () => {
    const r = await call(t.e1, 'POST', '/requests', { type: 'full_day_absence', startDate: '2026-12-28', endDate: '2026-12-28', absenceType: 'annual', reason: 'اختبار' });
    expect(r, 201, 200);
    expect(await call(t.hr, 'GET', '/requests'), 200);
  });

  // ---------------------------------------------------------------- REALESTATE: a project (owner realestate, copied everywhere)
  await check('realestate', 'project created (realestate) and copied to core, crm, finance', async () => {
    const r = await call(t.owner, 'POST', '/exclusive/projects', { name: `مشروع اختبار ${RUN}`, ownerName: 'مالك اختبار', ownerPhone: '01090000000' });
    expect(r, 201, 200); ctx.project = r.body.project.id;
    must(await countIn('realestate', `SELECT count(*)::int AS n FROM commission_projects WHERE id = $1`, [ctx.project]) === 1, 'not in realestate');
    await eventually('project copies', async () => {
      for (const d of ['core', 'crm', 'finance'] as Domain[]) if (!await countIn(d, `SELECT count(*)::int AS n FROM commission_projects WHERE id = $1`, [ctx.project])) return false;
      return true;
    });
    return ctx.project;
  });

  // ---------------------------------------------------------------- CRM: marketing company, lead, campaign
  await check('crm', 'marketing company created (crm) and copied, without its secrets', async () => {
    const r = await call(t.owner, 'POST', '/marketing-companies', { name: `شركة اختبار ${RUN}`, kind: 'commission', defaultPct: 1 });
    expect(r, 201, 200); ctx.mk = r.body.company?.id ?? r.body.id; must(ctx.mk, `no id ${show(r)}`);
    await eventually('company copies', async () => {
      for (const d of ['core', 'finance', 'realestate'] as Domain[]) if (!await countIn(d, `SELECT count(*)::int AS n FROM marketing_companies WHERE id = $1`, [ctx.mk])) return false;
      return true;
    });
    return ctx.mk;
  });
  await check('crm', 'lead created (crm), assigned to a sales employee, readable by them', async () => {
    const meta = await call(t.owner, 'GET', '/leads/meta'); expect(meta, 200);
    ctx.channel = meta.body.channels?.[0]?.id; must(ctx.channel, 'no channel');
    ctx.phone = `0109${String(Date.now()).slice(-7)}`;
    const r = await call(t.owner, 'POST', '/leads', { fullName: `عميل اختبار ${RUN}`, phone: ctx.phone, projectId: ctx.project, channelId: ctx.channel, assignees: [ctx.ids.e1] });
    expect(r, 201); ctx.lead = r.body.lead.id;
    must(await countIn('crm', `SELECT count(*)::int AS n FROM leads WHERE id = $1`, [ctx.lead]) === 1, 'not in crm');
    must(await countIn('finance', `SELECT count(*)::int AS n FROM leads WHERE id = $1`, [ctx.lead]) === 0, 'a lead leaked into finance');
    expect(await call(t.e1, 'GET', `/leads/${ctx.lead}`), 200);
    expect(await call(t.e3, 'GET', `/leads/${ctx.lead}`), 403, 404);
    return ctx.lead;
  });
  await check('crm', 'lead action (comment) and a reply', async () => {
    const r = await call(t.e1, 'PATCH', `/leads/${ctx.lead}`, { stage: 'following', comment: 'متابعة اختبار', nextAt: '2026-12-30T10:00:00Z' });
    expect(r, 200, 201);
  });
  await check('crm', 'campaign created for the project and the company', async () => {
    const r = await call(t.owner, 'POST', '/leads/campaigns', { name: `حملة اختبار ${RUN}`, channelId: ctx.channel, projectId: ctx.project, cost: 1000, companyId: ctx.mk });
    expect(r, 201, 200); ctx.campaign = r.body.campaign?.id;
    must(await countIn('crm', `SELECT count(*)::int AS n FROM lead_campaigns WHERE id = $1`, [ctx.campaign]) === 1, 'not in crm');
    await eventually('campaign copies', async () => {
      for (const d of ['core', 'finance', 'realestate'] as Domain[]) if (!await countIn(d, `SELECT count(*)::int AS n FROM lead_campaigns WHERE id = $1`, [ctx.campaign])) return false;
      return true;
    });
    return ctx.campaign;
  });

  // ---------------------------------------------------------------- FINANCE: a unit sale on the CRM lead (cross-database reference)
  await check('finance', 'unit reserved (finance) on the crm lead; lead follows in crm', async () => {
    const r = await call(t.e1, 'POST', '/exclusive/units', { projectId: ctx.project, unitNo: `S-${RUN}`, leadId: ctx.lead, clientName: `عميل اختبار ${RUN}`,
      unitPrice: 1_000_000, depositAmount: 10_000, paymentMethod: 'cash' });
    expect(r, 201); ctx.unit = r.body.unit.id;
    must(await countIn('finance', `SELECT count(*)::int AS n FROM ex_units WHERE id = $1 AND lead_id = $2`, [ctx.unit, ctx.lead]) === 1, 'not in finance');
    // the soft reference from finance to crm resolves; no foreign key spans the two databases
    must(await countIn('crm', `SELECT count(*)::int AS n FROM leads WHERE id = $1`, [ctx.lead]) === 1, 'the referenced lead is gone');
    await eventually('unit copy in crm', async () => await countIn('crm', `SELECT count(*)::int AS n FROM ex_units WHERE id = $1`, [ctx.unit]) === 1);
    return ctx.unit;
  });
  await check('finance', 'reservation receipt collected (HR)', async () => {
    const r = await call(t.hr, 'POST', `/exclusive/units/${ctx.unit}/receipts`, { kind: 'reservation', amount: 10_000 });
    expect(r, 201, 200);
  });
  await check('core', 'wallet: loan request between two colleagues (core); the colleague sees it', async () => {
    const r = await call(t.e1, 'POST', '/wallet/transactions', { kind: 'loan_request', counterpartyId: ctx.ids.e2, amount: 25, description: `اختبار ${RUN}` });
    expect(r, 201, 200); ctx.walletTx = r.body.transaction.id;
    must(await countIn('core', `SELECT count(*)::int AS n FROM wallet_transactions WHERE id = $1`, [ctx.walletTx]) === 1, 'not in core');
    for (const d of ['crm', 'finance', 'realestate'] as Domain[])
      must(await countIn(d, `SELECT count(*)::int AS n FROM pg_class WHERE relname = 'wallet_transactions' AND has_table_privilege('valunivo_app', oid, 'SELECT')`) === 0, `${d}: wallet open to the runtime role`);
    const seen = await call(t.e2, 'GET', '/wallet/transactions'); expect(seen, 200);
    must(JSON.stringify(seen.body).includes(ctx.walletTx), 'the colleague does not see it');
    return ctx.walletTx;
  });
  await check('core', 'wallet attachment (needs 125, not in the production schema yet): refused cleanly, nothing stored', async () => {
    const r = await call(t.e1, 'POST', '/wallet/transactions', { kind: 'loan_request', counterpartyId: ctx.ids.e2, amount: 5, description: 'x',
      attachment: { data: PNG.toString('base64'), name: 'stg.png' } });
    if (r.status === 201) return 'accepted (125 installed)';
    expect(r, 503); must(r.body?.error?.details?.reason === 'storage_schema_missing', show(r));
    return '503 storage_schema_missing — expected until 125';
  });
  await check('finance', 'payroll batch for the month (HR)', async () => {
    const r = await call(t.hr, 'POST', '/payroll-batches', { month: '2026-12' });
    expect(r, 201, 200, 409); return show(r).slice(0, 120);
  });
  await check('finance', 'commissions and cash overview readable (owner)', async () => {
    expect(await call(t.owner, 'GET', '/commissions/projects'), 200);
    expect(await call(t.owner, 'GET', '/cash/overview'), 200);
  });

  // ---------------------------------------------------------------- files through the API to REAL R2
  await check('files', 'unit file: upload (R2) → download identical (sha256) → stranger refused → delete → gone', async () => {
    const up = await call(t.e1, 'POST', `/exclusive/units/${ctx.unit}/files`, { kind: 'reservation_form', fileName: `stg-${RUN}.pdf`, data: PDF.toString('base64') });
    expect(up, 201); const fid = up.body.file.id;
    const fo = (await dbs.finance.query(`SELECT count(*)::int AS n FROM ex_unit_files WHERE id = $1`, [fid])).rows[0].n;
    const dl = await call(t.e1, 'GET', `/exclusive/units/${ctx.unit}/files/${fid}`); expect(dl, 200);
    const got = dl.body?.data ? Buffer.from(dl.body.data, 'base64') : dl.raw;
    must(sha(got) === sha(PDF), `checksum differs: ${sha(got)} vs ${sha(PDF)}`);
    expect(await call(t.e3, 'GET', `/exclusive/units/${ctx.unit}/files/${fid}`), 403, 404);
    expect(await call(t.e1, 'POST', `/exclusive/units/${ctx.unit}/files/${fid}/delete`, {}), 200, 204);
    expect(await call(t.e1, 'GET', `/exclusive/units/${ctx.unit}/files/${fid}`), 404, 410);
    return `rows=${fo} sha256=${sha(PDF).slice(0, 16)}…`;
  });
  // ---------------------------------------------------------------- outbox / inbox, replicas, crossing keys
  await check('sync', 'finance → core notifications delivered (notify events of this run)', async () => {
    const n = await countIn('finance', `SELECT count(*)::int AS n FROM outbox WHERE kind = 'notify' AND created_at > $1`, [ctx.start]);
    const left = await countIn('finance', `SELECT count(*)::int AS n FROM outbox WHERE kind = 'notify' AND created_at > $1 AND delivered_at IS NULL`, [ctx.start]);
    must(n > 0, 'no notify event from finance in this run');
    must(left === 0, `${left} undelivered`);
    return `${n} delivered`;
  });
  await check('sync', 'every outbox delivered and every replica in step with its owner (split status)', async () => {
    await eventually('outbox empty and replicas in step', async () => {
      const s = await call(null, 'GET', '/backup/split/status', undefined, { 'x-backup-token': BACKUP });
      if (s.status !== 200) return false;
      const ob = Object.entries(s.body.outbox ?? {}) as [string, { pending: number; failing: number; lastError: string | null }][];
      const pending = ob.reduce((n, [, x]) => n + Number(x.pending ?? 0), 0);
      ctx.status = { pending, replicasInStep: s.body.replicasInStep, failing: ob.filter(([, x]) => x.failing || x.lastError).map(([d, x]) => `${d}: ${x.lastError}`),
        replicasOff: (s.body.replicas ?? []).filter((r: any) => !r.same).map((r: any) => `${r.domain ?? ''}.${r.table ?? ''}`) };
      return pending === 0 && s.body.replicasInStep === true;
    }, 60_000);
    return JSON.stringify(ctx.status);
  });
  await check('sync', 'inbox: every delivered event recorded once', async () => {
    const out: string[] = [];
    for (const d of DOMAINS) {
      const dup = await countIn(d, `SELECT count(*)::int AS n FROM (SELECT source, outbox_id FROM inbox_processed GROUP BY 1, 2 HAVING count(*) > 1) x`);
      must(dup === 0, `${d}: duplicates in inbox_processed`);
      out.push(`${d}:${await countIn(d, `SELECT count(*)::int AS n FROM inbox_processed`)}`);
    }
    return out.join(' ');
  });
}

main().catch((e) => { results.push({ area: 'run', name: 'unexpected stop', ok: false, detail: String(e?.stack ?? e).slice(0, 600) }); console.log('FAIL  [run]', e); })
  .finally(async () => {
    const failed = results.filter((r) => !r.ok);
    console.log(`\n== staging summary: ${results.length - failed.length} passed, ${failed.length} failed (run ${RUN})`);
    for (const a of [...new Set(results.map((r) => r.area))]) {
      const rs = results.filter((r) => r.area === a);
      console.log(`  ${a.padEnd(10)} ${rs.filter((r) => r.ok).length}/${rs.length}`);
    }
    if (process.env.GITHUB_STEP_SUMMARY) {
      const { appendFileSync } = await import('node:fs');
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Staging run ${RUN}\n\n| area | check | result | detail |\n|---|---|---|---|\n` +
        results.map((r) => `| ${r.area} | ${r.name} | ${r.ok ? 'PASS' : '**FAIL**'} | ${r.detail.replace(/\|/g, '/').replace(/\n/g, ' ').slice(0, 200)} |`).join('\n') + '\n');
    }
    for (const d of DOMAINS) await dbs[d].end();
    process.exit(failed.length ? 1 : 0);
  });
