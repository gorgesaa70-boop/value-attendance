import type { Q } from '../db.ts';
import { DOMAINS, TABLE_DOMAIN, type Domain } from '../db-domains.ts';
import { placement, livesIn } from './layout.ts';
import { REPLICA_OWNER } from './replicas.ts';

/**
 * The database side of the 4-database split: what runs INSIDE PostgreSQL — triggers, the functions they call, views,
 * check constraints, column defaults — cannot be seen by the statement router (db-router.ts reads only the SQL the API
 * sends). A trigger on a finance table that writes a core table works in today's single database and fails (or, worse,
 * reads an empty table) once the four are split. This audit reads the catalogue of ONE database that holds the whole
 * schema and reports every object that would need a table of another database.
 *
 * Where a trigger runs: in the database that writes its table — the owner (a replica copy's own triggers are switched
 * off by split_install_triggers, 123), or every database for a per-database table. A finding is
 *   absent        — the body reads or writes a table that is not in that database at all (empty there, guarded)
 *   replica_write — the body writes a read-only copy (refused by the replica guard)
 *   dynamic       — the body builds SQL at run time (EXECUTE format(...)); the tables it names are listed from the
 *                   string literals in the body so they are checked too, and the finding stays for a human to confirm
 *   two_domains   — a function (not a trigger) whose tables belong to two databases: no single database can run it
 *   shared_sequence — one sequence feeds tables of two databases: after the split each database counts on its own copy
 *                   and the two hand out the same numbers
 * Accepted findings are listed in ACCEPTED with the reason, and nowhere else.
 */
export interface Finding { kind: 'absent' | 'replica_write' | 'dynamic' | 'two_domains' | 'shared_sequence'; object: string; runsIn: string; table?: string; detail: string }

const REF = /\b(from|join|into|update|table|truncate|delete\s+from)\s+(?:only\s+)?(?:public\.)?([a-z_][a-z0-9_]*)/gi;
const WRITE_KW = new Set(['into', 'update', 'truncate', 'delete from']);
const SQL_WORDS = new Set(['select', 'lateral', 'unnest', 'jsonb_each', 'jsonb_array_elements', 'jsonb_object_keys', 'new_rows', 'old_rows',
  'generate_series', 'pg_class', 'pg_index', 'pg_attribute', 'pg_trigger', 'pg_constraint', 'pg_namespace', 'pg_proc', 'information_schema', 'only', 'if', 'exists']);

/** tables named in a function body, with whether each is written */
export function tablesIn(body: string, known: ReadonlySet<string>): Map<string, boolean> {
  const out = new Map<string, boolean>();
  const clean = body.replace(/--[^\n]*/g, ' ');
  let m: RegExpExecArray | null; REF.lastIndex = 0;
  while ((m = REF.exec(clean))) {
    const kw = m[1].toLowerCase().replace(/\s+/g, ' '); const t = m[2].toLowerCase();
    if (SQL_WORDS.has(t) || !known.has(t)) continue;
    out.set(t, (out.get(t) ?? false) || WRITE_KW.has(kw));
  }
  // dynamic SQL: table names given as string literals ('cash_receipts', tbl := 'employees' …) are checked as reads
  if (/\bEXECUTE\b/i.test(clean)) {
    for (const lit of clean.matchAll(/'([a-z_][a-z0-9_]*)'/g)) if (known.has(lit[1]) && !out.has(lit[1])) out.set(lit[1], false);
  }
  return out;
}

/** where a table's triggers run: its owner, or every database (per-database bookkeeping) */
export function runsIn(table: string): Domain[] {
  const own = TABLE_DOMAIN.get(table);
  if (own) return [own];
  return DOMAINS.filter((d) => placement(table, d) === 'per-db');
}

export interface AuditInput {
  triggers: { table: string; trigger: string; fn: string; enabled: boolean }[];
  functions: { name: string; body: string }[];
  views: { name: string; body: string }[];
  checks: { table: string; name: string; def: string }[];
  defaults: { table: string; column: string; seq: string }[];
  tables: string[];
}

export async function readCatalogue(q: Q): Promise<AuditInput> {
  const triggers = (await q.query(`
    SELECT c.relname AS table, t.tgname AS trigger, p.proname AS fn, t.tgenabled <> 'D' AS enabled
      FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_proc p ON p.oid = t.tgfoid
     WHERE NOT t.tgisinternal AND c.relnamespace = 'public'::regnamespace ORDER BY 1, 2`)).rows;
  const functions = (await q.query(`
    SELECT p.proname AS name, string_agg(p.prosrc, E'\\n') AS body FROM pg_proc p
     WHERE p.pronamespace = 'public'::regnamespace AND p.prokind IN ('f', 'p') GROUP BY p.proname ORDER BY 1`)).rows;
  const views = (await q.query(`SELECT viewname AS name, definition AS body FROM pg_views WHERE schemaname = 'public' ORDER BY 1`)).rows;
  const checks = (await q.query(`
    SELECT c.relname AS table, con.conname AS name, pg_get_constraintdef(con.oid) AS def FROM pg_constraint con
      JOIN pg_class c ON c.oid = con.conrelid WHERE con.contype = 'c' AND c.relnamespace = 'public'::regnamespace`)).rows;
  const defaults = (await q.query(`
    SELECT c.relname AS table, a.attname AS column, substring(pg_get_expr(d.adbin, d.adrelid) from 'nextval\\(''(?:public\\.)?([a-z0-9_]+)''') AS seq
      FROM pg_attrdef d JOIN pg_class c ON c.oid = d.adrelid JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum
     WHERE c.relnamespace = 'public'::regnamespace AND pg_get_expr(d.adbin, d.adrelid) LIKE 'nextval(%'`)).rows;
  const tables = (await q.query(`SELECT relname AS t FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p') ORDER BY 1`)).rows.map((r) => r.t);
  return { triggers, functions, views, checks, defaults, tables };
}

/**
 * Findings accepted on purpose. Each key: `<kind>:<object>:<table>`. Nothing else may be accepted silently.
 */
export const ACCEPTED: Readonly<Record<string, string>> = {};

/**
 * Functions whose findings are accepted wherever they run, with the reason (checked against the function bodies of 091
 * and 122 when this was written; a change to one of these functions must be re-read here).
 */
export const ACCEPTED_FUNCTIONS: Readonly<Record<string, { kinds: Finding['kind'][]; reason: string }>> = {
  archive_table_before_truncate: { kinds: ['dynamic'], reason: '122: copies its OWN table (TG_TABLE_NAME) into archived_rows, a per-database table — never another database' },
  file_protect_truncate: { kinds: ['dynamic'], reason: '091: reads its OWN table (TG_TABLE_NAME) joined to file_objects, which holds this database\'s categories' },
  html_images_only_changed: { kinds: ['dynamic', 'absent', 'two_domains'], reason: '125: checks a va-file: reference only against the image table of its kind IN THIS database (to_regclass first); a kind whose table this database lacks is refused (false), never read elsewhere' },
  file_is_referenced: { kinds: ['dynamic', 'absent', 'two_domains'], reason: '091: reads only the table of the category it is given; every caller passes a record of this database, and the split\'s category guard (aa_split_file_category) refuses any other category here' },
};
const fnOf = (f: Finding) => (f.object.match(/→ (\w+)\(\)$/) ?? f.object.match(/^function (\w+)\(\)$/))?.[1];
/** the reason a finding is accepted, or null */
export function acceptedReason(f: Finding): string | null {
  const a = ACCEPTED[findingKey(f)];
  if (a) return a;
  const fn = fnOf(f); const r = fn ? ACCEPTED_FUNCTIONS[fn] : undefined;
  return r && r.kinds.includes(f.kind) ? r.reason : null;
}

/**
 * `onlyIn`: the catalogue is that of ONE prepared database of the split (its own triggers, after the layout); only what
 * runs there is checked. Without it the catalogue holds the whole single-database schema and every database is checked.
 */
export function audit(cat: AuditInput, onlyIn?: Domain): Finding[] {
  const known = new Set(cat.tables);
  const fnBody = new Map(cat.functions.map((f) => [f.name, f.body]));
  const fnNames = [...fnBody.keys()];
  // a function and every public function it calls, transitively
  const closure = (start: string): string[] => {
    const seen = new Set<string>([start]); const todo = [start];
    while (todo.length) {
      const b = fnBody.get(todo.pop()!) ?? '';
      for (const n of fnNames) if (!seen.has(n) && new RegExp(`\\b${n}\\s*\\(`).test(b)) { seen.add(n); todo.push(n); }
    }
    return [...seen];
  };
  const out: Finding[] = [];
  const check = (object: string, where: Domain, body: string) => {
    for (const [t, writes] of tablesIn(body, known)) {
      const p = placement(t, where);
      if (p === 'absent') out.push({ kind: 'absent', object, runsIn: where, table: t, detail: `${writes ? 'writes' : 'reads'} ${t} (${TABLE_DOMAIN.get(t) ?? REPLICA_OWNER.get(t)})` });
      else if (p === 'replica' && writes) out.push({ kind: 'replica_write', object, runsIn: where, table: t, detail: `writes the read-only copy ${t}` });
    }
    if (/\bEXECUTE\b/i.test(body)) out.push({ kind: 'dynamic', object, runsIn: where, detail: 'builds SQL at run time: confirm the tables it can name' });
  };
  // 1. triggers: every function they reach, in every database the trigger runs in
  for (const tg of cat.triggers) {
    if (tg.trigger.startsWith('split_') || tg.trigger.startsWith('aa_split_')) continue;   // the split's own machinery
    if (!tg.enabled) continue;   // a replica copy's own triggers are switched off (123)
    for (const where of runsIn(tg.table)) {
      if (onlyIn && where !== onlyIn) continue;
      for (const f of closure(tg.fn)) check(`trigger ${tg.table}.${tg.trigger} → ${f}()`, where, fnBody.get(f) ?? '');
    }
  }
  // 2. functions on their own (called by the API or by a check): the databases their tables need
  for (const f of cat.functions) {
    if (f.name.startsWith('split_')) continue;
    const ds = new Set<Domain>();
    for (const [t] of tablesIn(f.body, known)) { const d = TABLE_DOMAIN.get(t); if (d && !REPLICA_OWNER.has(t)) ds.add(d); }
    if (ds.size > 1) out.push({ kind: 'two_domains', object: `function ${f.name}()`, runsIn: [...ds].sort().join('+'), detail: `tables of ${[...ds].sort().join(' and ')}` });
  }
  // 3. views and check constraints: where the table / view is read
  for (const v of cat.views) {
    const ds = new Set<Domain>();
    for (const [t] of tablesIn(v.body, known)) { const d = TABLE_DOMAIN.get(t); if (d && !REPLICA_OWNER.has(t)) ds.add(d); }
    if (ds.size > 1) out.push({ kind: 'two_domains', object: `view ${v.name}`, runsIn: [...ds].sort().join('+'), detail: `tables of ${[...ds].sort().join(' and ')}` });
  }
  for (const c of cat.checks) {
    for (const f of fnNames) if (new RegExp(`\\b${f}\\s*\\(`).test(c.def))
      for (const where of runsIn(c.table)) if (!onlyIn || where === onlyIn) for (const g of closure(f)) check(`check ${c.table}.${c.name} → ${g}()`, where, fnBody.get(g) ?? '');
  }
  // 4. sequences shared by tables of two databases
  const bySeq = new Map<string, Set<string>>();
  for (const d of cat.defaults) if (d.seq) { const s = bySeq.get(d.seq) ?? new Set(); s.add(d.table); bySeq.set(d.seq, s); }
  for (const [seq, ts] of bySeq) {
    const ds = new Set([...ts].map((t) => TABLE_DOMAIN.get(t)).filter(Boolean));
    if (ds.size > 1) out.push({ kind: 'shared_sequence', object: `sequence ${seq}`, runsIn: [...ds].sort().join('+'), detail: `feeds ${[...ts].sort().join(', ')}` });
  }
  // one line per distinct finding
  const seen = new Set<string>();
  return out.filter((f) => { const k = `${f.kind}|${f.object}|${f.runsIn}|${f.table ?? ''}`; if (seen.has(k)) return false; seen.add(k); return true; });
}

export const findingKey = (f: Finding) => `${f.kind}:${f.object}:${f.table ?? ''}`;
export { livesIn };
