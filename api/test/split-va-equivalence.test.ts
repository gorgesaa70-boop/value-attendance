import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { harness, cast, type Harness } from './helpers.ts';

/**
 * 116 (va_deal_changed, the single database) and its split form (split_va_deal_forward in finance + split_va_deal_apply
 * in realestate, db/proposed/split/000_split_layout.sql) are two copies of one rule. This test keeps them from drifting:
 *   1. the text: 116's body, with NEW.<col> written as the apply's u_<col>, IS the forward's guard + the apply's body
 *      (comments, spacing and the RETURN / RETURN NULL of a trigger aside) — editing either one alone fails here;
 *   2. the behaviour: a matrix of reservations run with 116's trigger and again with the split pair (the forward's guard,
 *      then split_va_deal_apply on the same row) must leave the same Value Aqar feed and the same inventory state.
 */
const M116 = readFileSync(new URL('../../db/migrations/116_valueaqar_two_way.sql', import.meta.url), 'utf8');
const LAYOUT = readFileSync(new URL('../../db/proposed/split/000_split_layout.sql', import.meta.url), 'utf8');

const fnBody = (src: string, name: string, tag: string) => {
  const t = tag.replace(/\$/g, '\\$');
  const m = new RegExp(`CREATE OR REPLACE FUNCTION ${name}\\([^)]*\\)[^$]*${t}([\\s\\S]*?)${t}`).exec(src);
  assert.ok(m, `${name} not found`);
  return m[1];
};
const norm = (s: string) => s.replace(/--[^\n]*/g, '').replace(/\s+/g, ' ').trim();

test('116 and its split form are the same rule, statement for statement', () => {
  const single = norm(fnBody(M116, 'va_deal_changed', '$$'));
  const forward = norm(fnBody(LAYOUT, 'split_va_deal_forward', '$fn$'));
  const apply = norm(fnBody(LAYOUT, 'split_va_deal_apply', '$fn$'));
  // the forward keeps 116's two guards verbatim
  const guards = /^BEGIN (IF va_remote\(\) THEN RETURN NULL; END IF; IF TG_OP = 'UPDATE' AND .*? THEN RETURN NULL; END IF;)/.exec(forward)?.[1];
  assert.ok(guards, 'forward guards'); assert.ok(single.includes(guards), '116 guards = forward guards');
  // 116 rewritten in the apply's names
  const asApply = single
    .replace(/^DECLARE inv record; st text; BEGIN /, '')
    .replace(guards + ' ', '')
    .replace(/NEW\.project_id/g, 'u_project').replace(/NEW\.inventory_id/g, 'u_inv').replace(/NEW\.unit_no/g, 'u_no')
    .replace(/NEW\.status/g, 'u_status').replace(/NEW\.id/g, 'u_id')
    .replace(/ex_units u WHERE u\.project_id/g, 'ex_units x WHERE x.project_id').replace(/\bu\.(id|status|inventory_id|unit_no)\b/g, 'x.$1')
    .replace(/RETURN NULL;/g, 'RETURN;');
  const applyCore = apply
    .replace(/^DECLARE inv record; st text; u_id uuid := .*? BEGIN /, '')
    .replace(/^IF to_regclass\('public\.partner_changes'\) IS NULL THEN RETURN; END IF; /, '');
  assert.equal(applyCore, asApply.replace(/ RETURN; END$/, ' END'));
});

let h: Harness; let ids: Record<string, string>; let project: string;

before(async () => {
  h = await harness('2026-12-11T08:00:00Z');
  ({ ids } = await cast(h));
  project = (await h.db.query(`INSERT INTO commission_projects (name, kind, total_pct, sales_pct, manager_pct, company_pct, created_by)
      VALUES ('مشروع VA', 'marketing', 2, 1, 0, 1, $1) RETURNING id`, [ids.owner])).rows[0].id;
  // the split pair in this one database: realestate's apply, called by a trigger that has the forward's guards
  await h.db.query(/^CREATE OR REPLACE FUNCTION split_va_deal_apply[\s\S]*?\$fn\$;/m.exec(LAYOUT)![0]);
  const guards = /BEGIN\s+(IF va_remote\(\)[\s\S]*?RETURN NULL; END IF;\s+IF TG_OP = 'UPDATE'[\s\S]*?RETURN NULL; END IF;)/.exec(fnBody(LAYOUT, 'split_va_deal_forward', '$fn$'))![1];
  await h.db.query(`CREATE FUNCTION zz_split_pair() RETURNS trigger LANGUAGE plpgsql AS $fn$ BEGIN ${guards}
      PERFORM split_va_deal_apply(to_jsonb(NEW), CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) END); RETURN NULL; END $fn$`);
  await h.db.query(`CREATE TRIGGER zz_split_pair AFTER INSERT OR UPDATE ON ex_units FOR EACH ROW EXECUTE FUNCTION zz_split_pair()`);
  await h.db.query(`ALTER TABLE ex_units DISABLE TRIGGER zz_split_pair`);
});
after(async () => { await h.close(); });

type Step = (s: Scenario) => Promise<void>;
interface Scenario { tag: string; inv: Record<string, string>; units: Record<string, string> }

const reserve = (key: string, unitNo: string, invKey: string | null) => async (s: Scenario) => {
  s.units[key] = (await h.db.query(`INSERT INTO ex_units (project_id, unit_no, client_name, unit_price, deposit_amount, sales_id, total_pct, contract_pct, sales_pct, manager_pct, inventory_id)
     VALUES ($1, $2, 'عميل', 1000000, 50000, $3, 5, 3, 0.2, 0.1, $4) RETURNING id`, [project, `${s.tag}${unitNo}`, ids.e1, invKey ? s.inv[invKey] : null])).rows[0].id;
};
const status = (key: string, st: string) => async (s: Scenario) => {
  const extra = st === 'contracted' ? `, payment_type = 'cash', down_payment = 1000000, contracted_by = '${ids.owner}'` : '';
  await h.db.query(`UPDATE ex_units SET status = $2 ${extra} WHERE id = $1`, [s.units[key], st]);
};
const remote = (step: Step): Step => async (s) => {
  // a change that came FROM Value Aqar (va.remote = 1) is never sent back
  await h.db.tx(async (q) => { await q.query(`SELECT set_config('va.remote', '1', true)`); const db0 = h.db; (h as any).db = q; try { await step(s); } finally { (h as any).db = db0; } });
};
const touch = (key: string) => async (s: Scenario) => { await h.db.query(`UPDATE ex_units SET client_name = client_name || '.' WHERE id = $1`, [s.units[key]]); };

const MATRIX: Record<string, { inv: [string, string, boolean][]; steps: Step[] }> = {
  'reserve, same state again, cancel': { inv: [['A', '-1', true]], steps: [reserve('a', '-1', 'A'), status('a', 'reserved'), status('a', 'cancelled')] },
  'reserve, contract, cancel': { inv: [['A', '-1', true]], steps: [reserve('a', '-1', 'A'), status('a', 'contracted'), status('a', 'cancelled')] },
  'matched by unit number (no inventory id), spacing and case': { inv: [['A', '-X1', true]], steps: [reserve('a', '-x1 ', null), status('a', 'contracted')] },
  'another live reservation keeps it taken': { inv: [['A', '-1', true]], steps: [reserve('a', '-1', 'A'), reserve('b', '-1b', 'A'), status('a', 'cancelled'), status('b', 'cancelled')] },
  'not a Value Aqar unit: nothing sent': { inv: [['A', '-1', false]], steps: [reserve('a', '-1', 'A'), status('a', 'contracted')] },
  'inventory switched to another unit': { inv: [['A', '-1', true], ['B', '-2', true]], steps: [reserve('a', '-1', 'A'),
    async (s) => { await h.db.query(`UPDATE ex_units SET inventory_id = $2 WHERE id = $1`, [s.units.a, s.inv.B]); }, status('a', 'cancelled')] },
  'an unrelated edit sends nothing': { inv: [['A', '-1', true]], steps: [reserve('a', '-1', 'A'), touch('a'), touch('a')] },
  'a change from Value Aqar is not echoed': { inv: [['A', '-1', true]], steps: [remote(reserve('a', '-1', 'A')), remote(status('a', 'contracted')), status('a', 'cancelled')] },
  'external state cleared by the office reservation': { inv: [['A', '-1', true]], steps: [
    async (s) => { await h.db.query(`UPDATE ex_inventory SET external_state = 'reserved' WHERE id = $1`, [s.inv.A]); }, reserve('a', '-1', 'A')] },
};

let runs = 0;
async function run(name: string, mode: 'single' | 'split'): Promise<unknown> {
  await h.db.query(`ALTER TABLE ex_units ${mode === 'single' ? 'ENABLE' : 'DISABLE'} TRIGGER va_deal_changed`);
  await h.db.query(`ALTER TABLE ex_units ${mode === 'split' ? 'ENABLE' : 'DISABLE'} TRIGGER zz_split_pair`);
  const tag = `${mode[0]}${Object.keys(MATRIX).indexOf(name)}r${++runs}`;
  const s: Scenario = { tag, inv: {}, units: {} };
  for (const [k, no, va] of MATRIX[name].inv) {
    s.inv[k] = (await h.db.query(`INSERT INTO ex_inventory (project_id, unit_no, unit_price, active, external_ref) VALUES ($1, $2, 1000000, true, $3) RETURNING id`,
      [project, `${tag}${no}`, va ? `valueaqar:${tag}${k}` : null])).rows[0].id;
  }
  for (const step of MATRIX[name].steps) await step(s);
  const feed = (await h.db.query(`SELECT replace(ref, $1, '') AS ref, kind, state, data FROM partner_changes WHERE ref LIKE $2 ORDER BY id`,
    [`valueaqar:${tag}`, `valueaqar:${tag}%`])).rows;
  const inv = (await h.db.query(`SELECT replace(unit_no, $1, '') AS unit, external_state FROM ex_inventory WHERE id = ANY($2::uuid[]) ORDER BY 1`,
    [tag, Object.values(s.inv)])).rows;
  return { feed, inv };
}

for (const name of Object.keys(MATRIX)) {
  test(`same feed in one database and split: ${name}`, async () => {
    const a = await run(name, 'single');
    const b = await run(name, 'split');
    assert.deepEqual(b, a);
  });
}

test('the matrix is not empty-handed: the scenarios that should send something did', async () => {
  const r = (await run('reserve, contract, cancel', 'single')) as { feed: { state: string }[] };
  assert.deepEqual(r.feed.map((x) => x.state), ['reserved', 'sold', 'available']);
});
