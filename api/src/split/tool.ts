import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Db, Q } from '../db.ts';
import { DOMAINS, TABLE_DOMAIN, type Domain } from '../db-domains.ts';
import { migrate, MIGRATIONS_DIR } from '../migrate-core.ts';
import { categoriesOf } from './file-domains.ts';
import { layoutJson, placement, perDbTarget, PER_DB_COPY, PER_DB_SEQUENCES, SEQUENCE_OFFSET, RUNTIME_ROLES } from './layout.ts';
import { replicaJson } from './replicas.ts';

/**
 * Phase 3 of the 4-database split: the tool that builds the four databases from the single one, checks them, and
 * copies back whatever was written after the switch (plan «خطة تقسيم فاليو نيفو», «أداة النسخ»). CLI: tools/split.
 *
 *   schema   — each EMPTY target gets a structural clone of the source (pg_dump --schema-only), plus the source's
 *              schema_migrations rows (so every later migration applies to all four the same way)
 *   prepare  — 122 (archive instead of delete), 123 (outbox), split/000 and split/<domain>/001 (the layout)
 *   copy     — every table a database holds (own, read-only copies, its share of the bookkeeping) is filled from the
 *              source, into EMPTY tables only, in foreign-key order; sequences follow (never backwards)
 *   verify   — row count + digest of every table against the source; every other table empty; sequences; soft
 *              references without a target (orphans) across the four
 *   reverse  — after the switch: what the four databases hold that the single one does not (new or changed rows) is
 *              written back into it, so going back loses nothing. Rows deleted after the switch are only listed,
 *              unless applyDeletes (then they are archived by 122 first, never removed without a copy)
 *
 * Reports are aggregate figures only (tables, counts, digests): never a row, a name or a phone number.
 * Nothing here deletes data in a target; copy and schema refuse any target that already holds rows.
 */

export type Targets = Record<Domain, Db>;
const PROPOSED = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'db', 'proposed');
export const SPLIT_DIR = join(PROPOSED, 'split');
/** files `prepare` applies in each database, in order (the last one per domain) */
export const PREPARE_FILES = ['122_archive_instead_of_delete.sql', '123_split_outbox.sql', 'split/000_split_layout.sql'] as const;
export const domainFile = (d: Domain) => `split/${d}/001_layout.sql`;
/** applied after the domain's layout, once each (a database prepared earlier gets them on the next «prepare») */
export const AFTER_LAYOUT_FILES = ['split/002_replica_delete_grant.sql'] as const;
/**
 * Applied in production from db/proposed, not (yet) in db/migrations (production's schema_migrations, read 2026-11-30):
 * the layout files and the phase-3 test build the schema production really has.
 */
export const PRODUCTION_PROPOSED = ['099_gps_location_policy.sql', '100_kpi_role_templates_periods.sql'] as const;

const ident = (s: string) => '"' + s.replace(/"/g, '""') + '"';

// ---------------------------------------------------------------- catalog

export interface TableInfo {
  name: string;
  pk: { col: string; type: string }[];
  /** insertable columns (generated ones excluded), quoted */
  cols: string[];
  /** columns written in a second pass (a foreign key to the table itself, or one that closes a cycle) — see fkPlan */
  selfCols: string[];
  /** the row as JSON (alias x) when it is not plain to_jsonb(x): a read-only copy's redacted projection (replicas.ts) */
  json?: string;
}

const rowJson = (t: TableInfo) => t.json ?? 'to_jsonb(x)';

/** the projection a database's copy of `name` holds: redacted where `name` is only a read-only copy there */
function asPlaced(t: TableInfo, d: Domain): TableInfo {
  if (placement(t.name, d) !== 'replica') return t;
  const j = replicaJson(t.name, t.cols.map((c) => c.replace(/^"|"$/g, '')));
  return j === 'to_jsonb(x)' ? t : { ...t, json: j };
}

export async function tables(q: Q): Promise<string[]> {
  return (await q.query<{ t: string }>(`SELECT c.relname AS t FROM pg_class c
     WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND NOT c.relispartition ORDER BY c.relname COLLATE "C"`)).rows.map((r) => r.t);
}

export async function tableInfo(q: Q, name: string, late: string[] = []): Promise<TableInfo> {
  const pk = (await q.query<{ col: string; type: string }>(`
      SELECT quote_ident(a.attname) AS col, format_type(a.atttypid, a.atttypmod) AS type
        FROM pg_index i JOIN LATERAL unnest(i.indkey) WITH ORDINALITY k(attnum, n) ON true
        JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
       WHERE i.indrelid = format('public.%I', $1::text)::regclass AND i.indisprimary ORDER BY k.n`, [name])).rows;
  if (!pk.length) throw new Error(`split: table ${name} has no primary key`);
  const cols = (await q.query<{ c: string }>(`SELECT quote_ident(attname) AS c FROM pg_attribute
      WHERE attrelid = format('public.%I', $1::text)::regclass AND attnum > 0 AND NOT attisdropped AND attgenerated = '' ORDER BY attnum`, [name])).rows.map((r) => r.c);
  return { name, pk, cols, selfCols: late };
}

interface FkEdge { child: string; parent: string; name: string; cols: string[]; nullable: boolean }

/** the foreign keys of this database (quoted column names; nullable = every column of the key may be NULL) */
async function fkEdges(q: Q): Promise<FkEdge[]> {
  return (await q.query<FkEdge>(`SELECT cl.relname AS child, pl.relname AS parent, con.conname AS name,
        array_agg(quote_ident(a.attname) ORDER BY k.i) AS cols, bool_and(NOT a.attnotnull) AS nullable
      FROM pg_constraint con JOIN pg_class cl ON cl.oid = con.conrelid JOIN pg_class pl ON pl.oid = con.confrelid
      JOIN LATERAL unnest(con.conkey) WITH ORDINALITY k(n, i) ON true JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.n
     WHERE con.contype = 'f' AND cl.relnamespace = 'public'::regnamespace GROUP BY 1, 2, 3`)).rows;
}

export interface FkPlan {
  /** parents before children */
  order: string[];
  /** table → columns written NULL first and filled after every table is in (self references, cycle breakers) */
  late: Map<string, string[]>;
}

/**
 * The order in which `names` can be filled with every foreign key checked: parents first. A reference to the same
 * table, and one edge of each cycle between tables (employees ↔ file_objects: the photo, the uploader), are written
 * in a second pass — the edge chosen must have nullable columns, otherwise the copy is refused.
 */
export async function fkPlan(q: Q, names: string[]): Promise<FkPlan> {
  const want = new Set(names);
  const all = (await fkEdges(q)).filter((e) => want.has(e.child) && want.has(e.parent));
  const lateEdges = new Set<FkEdge>();
  for (const e of all) if (e.child === e.parent) {
    if (!e.nullable) throw new Error(`split: ${e.child} refers to itself through NOT NULL column(s) ${e.cols.join(', ')}`);
    lateEdges.add(e);
  }
  for (;;) {
    const out: string[] = []; const state = new Map<string, 1 | 2>(); let cycle: FkEdge[] | null = null;
    const visit = (t: string, path: FkEdge[]): void => {
      if (cycle || state.get(t) === 2) return;
      state.set(t, 1);
      for (const e of all.filter((x) => x.child === t && !lateEdges.has(x)).sort((x, y) => x.parent.localeCompare(y.parent) || x.name.localeCompare(y.name))) {
        if (cycle) return;
        if (state.get(e.parent) === 1) {
          const from = path.findIndex((p) => p.child === e.parent);
          cycle = [...(from >= 0 ? path.slice(from) : []), e];
          return;
        }
        visit(e.parent, [...path, e]);
      }
      state.set(t, 2); out.push(t);
    };
    for (const t of [...names].sort()) { visit(t, []); if (cycle) break; }
    if (!cycle) {
      const late = new Map<string, string[]>();
      for (const e of lateEdges) late.set(e.child, [...new Set([...(late.get(e.child) ?? []), ...e.cols])]);
      return { order: out, late };
    }
    const breaker = (cycle as FkEdge[]).find((e) => e.nullable);
    if (!breaker) throw new Error(`split: foreign-key cycle ${(cycle as FkEdge[]).map((e) => `${e.child}.${e.name}`).join(' → ')} has no nullable link`);
    lateEdges.add(breaker);
  }
}

/** parents before children (see fkPlan) */
export async function fkOrder(q: Q, names: string[]): Promise<string[]> { return (await fkPlan(q, names)).order; }

// ---------------------------------------------------------------- what each database holds

/** the rows of `table` that database `d` holds: 'all', a WHERE condition on the source (alias x), or null (none) */
export function share(table: string, d: Domain): 'all' | string | null {
  const p = placement(table, d);
  if (p === 'own' || p === 'replica') return 'all';
  if (p === 'absent') return null;
  const how = PER_DB_COPY[table] ?? 'none';
  if (how === 'core') return d === 'core' ? 'all' : null;
  if (how === 'every') return 'all';
  if (how === 'by-archived-table') {
    const mine = [...TABLE_DOMAIN].filter(([, dom]) => dom === d).map(([t]) => t);
    // tables outside the domain map (none today) go with core
    const known = [...TABLE_DOMAIN.keys()];
    const lit = (xs: string[]) => `ARRAY[${xs.map((t) => `'${t.replace(/'/g, "''")}'`).join(',')}]::text[]`;
    const cond = d === 'core'
      ? `(%T = ANY(${lit(mine)}) OR NOT (%T = ANY(${lit(known)})))`
      : `%T = ANY(${lit(mine)})`;
    return table === 'archived_rows'
      ? cond.replaceAll('%T', 'x.table_name')
      : cond.replaceAll('%T', '(SELECT ar.table_name FROM archived_rows ar WHERE ar.id = x.archive_id)');
  }
  if (how === 'by-file-category') {
    const lit = `ARRAY[${categoriesOf(d).map((c) => `'${c}'`).join(',')}]::text[]`;
    return table === 'file_objects' || table === 'file_backfill' ? `x.category = ANY(${lit})`
      : `(SELECT fo.category FROM file_objects fo WHERE fo.id = x.file_id) = ANY(${lit})`;
  }
  return null;
}

/** tables a database writes itself during setup (never compared with the source, never refused as "not empty") */
const SETUP_TABLES = new Set(['schema_migrations', 'split_identity', 'split_soft_refs', 'split_copy_log', 'split_placements', 'outbox', 'inbox_processed']);

// ---------------------------------------------------------------- digests

/** count + digest of a table's rows (all, or those matching `where`), independent of column order */
export async function digest(q: Q, t: TableInfo, where?: string): Promise<{ rows: number; digest: string }> {
  const order = t.pk.map((c) => `x.${c.col}`).join(', ');
  const r = (await q.query<{ n: string; d: string | null }>(`SELECT count(*)::text AS n,
      md5(string_agg(md5(${rowJson(t)}::text), '' ORDER BY ${order})) AS d FROM public.${ident(t.name)} x ${where ? `WHERE ${where}` : ''}`)).rows[0];
  return { rows: Number(r.n), digest: r.d ?? '-' };
}

/** key (as JSON text) → md5 of the row, for a reverse comparison */
async function rowHashes(q: Q, t: TableInfo, where?: string): Promise<Map<string, string>> {
  const key = `jsonb_build_array(${t.pk.map((c) => `x.${c.col}`).join(', ')})::text`;
  const m = new Map<string, string>();
  const res = await q.query<{ k: string; h: string }>(`SELECT ${key} AS k, md5(${rowJson(t)}::text) AS h FROM public.${ident(t.name)} x ${where ? `WHERE ${where}` : ''}`);
  for (const r of res.rows) m.set(r.k, r.h);
  return m;
}

// ---------------------------------------------------------------- moving rows

const BATCH = 250;

/** reads the source in key order, page by page; rows as JSON text (numbers, times and bytes exactly as stored) */
async function* pages(src: Q, t: TableInfo, where?: string, keys?: string[]): AsyncGenerator<string[]> {
  const cols = t.pk.map((c) => `x.${c.col}`);
  if (keys) {
    for (let i = 0; i < keys.length; i += BATCH) {
      const part = keys.slice(i, i + BATCH);
      const res = await src.query<{ j: string }>(`SELECT ${rowJson(t)}::text AS j FROM public.${ident(t.name)} x
          WHERE jsonb_build_array(${cols.join(', ')})::text = ANY($1::text[]) ORDER BY ${cols.join(', ')}`, [part]);
      yield res.rows.map((r) => r.j);
    }
    return;
  }
  let after: string[] | null = null;
  for (;;) {
    const cond: string[] = [];
    if (where) cond.push(`(${where})`);
    if (after) cond.push(`(${cols.join(', ')}) > (${t.pk.map((c, i) => `$${i + 1}::text::${c.type}`).join(', ')})`);
    const res: { rows: { j: string; k: string[] }[] } = await src.query(`SELECT ${rowJson(t)}::text AS j, ARRAY[${cols.map((c) => `${c}::text`).join(', ')}] AS k
        FROM public.${ident(t.name)} x ${cond.length ? `WHERE ${cond.join(' AND ')}` : ''} ORDER BY ${cols.join(', ')} LIMIT ${BATCH}`, after ?? []);
    if (!res.rows.length) return;
    yield res.rows.map((r) => r.j);
    if (res.rows.length < BATCH) return;
    after = res.rows[res.rows.length - 1].k;
  }
}

/** the user triggers of a table that are on now (the copy switches exactly these off and back on) */
async function enabledTriggers(q: Q, table: string): Promise<string[]> {
  return (await q.query<{ n: string }>(`SELECT tgname AS n FROM pg_trigger WHERE tgrelid = format('public.%I', $1::text)::regclass
      AND NOT tgisinternal AND tgenabled <> 'D'`, [table])).rows.map((r) => r.n);
}

/**
 * Writes rows (JSON text) into `t` of `q` (inside the caller's transaction, triggers of the table already off):
 * upsert = update a row with the same key; otherwise a plain insert (a duplicate key fails the copy).
 * The late columns (t.selfCols) are written NULL here — a new row — or left as they are — an existing row — and
 * filled by writeLate once every table is in.
 */
async function writeRows(q: Q, t: TableInfo, rows: string[], upsert: boolean): Promise<void> {
  if (!rows.length) return;
  const json = '[' + rows.join(',') + ']';
  const firstCols = t.cols.map((c) => (t.selfCols.includes(c) ? `NULL` : `r.${c}`));
  const keep = t.cols.filter((c) => !t.pk.some((p) => p.col === c) && !t.selfCols.includes(c));
  const conflict = upsert
    ? `ON CONFLICT (${t.pk.map((c) => c.col).join(', ')}) DO ${keep.length ? `UPDATE SET ${keep.map((c) => `${c} = EXCLUDED.${c}`).join(', ')}` : 'NOTHING'}`
    : '';
  await q.query(`INSERT INTO public.${ident(t.name)} (${t.cols.join(', ')}) OVERRIDING SYSTEM VALUE
      SELECT ${firstCols.join(', ')} FROM jsonb_populate_recordset(NULL::public.${ident(t.name)}, $1::jsonb) r ${conflict}`, [json]);
}

/** the second pass: the late columns of rows already written */
async function writeLate(q: Q, t: TableInfo, rows: string[]): Promise<void> {
  if (!rows.length || !t.selfCols.length) return;
  await q.query(`UPDATE public.${ident(t.name)} x SET ${t.selfCols.map((c) => `${c} = r.${c}`).join(', ')}
      FROM jsonb_populate_recordset(NULL::public.${ident(t.name)}, $1::jsonb) r
     WHERE ${t.pk.map((c) => `x.${c.col} = r.${c.col}`).join(' AND ')}`, [json(rows)]);
}
const json = (rows: string[]) => '[' + rows.join(',') + ']';

interface HeldCheck { table: string; name: string; def: string }

/**
 * The CHECK constraints of `t` that read one of its late columns. The first pass writes those columns NULL, which such a
 * check can refuse although the finished row satisfies it (lead_actions: a reply has no stage, only its parent_id —
 * CHECK (parent_id IS NOT NULL OR stage IS NOT NULL)). They are taken off before the first pass and put back, exactly
 * as they were (pg_get_constraintdef, NOT VALID kept), after the second — adding one back checks every row, so a row the
 * source would not accept still fails the copy. All inside the caller's transaction: a failure leaves the schema as it was.
 */
async function holdLateChecks(q: Q, t: TableInfo): Promise<HeldCheck[]> {
  if (!t.selfCols.length) return [];
  const held = (await q.query<{ name: string; def: string }>(`SELECT con.conname AS name, pg_get_constraintdef(con.oid) AS def
      FROM pg_constraint con
     WHERE con.conrelid = format('public.%I', $1::text)::regclass AND con.contype = 'c'
       AND EXISTS (SELECT 1 FROM unnest(con.conkey) k(n) JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.n
                    WHERE quote_ident(a.attname) = ANY($2::text[]))
     ORDER BY con.conname`, [t.name, t.selfCols])).rows.map((r) => ({ table: t.name, ...r }));
  for (const c of held) await q.query(`ALTER TABLE public.${ident(c.table)} DROP CONSTRAINT ${ident(c.name)}`);
  return held;
}

async function restoreChecks(q: Q, held: HeldCheck[]): Promise<void> {
  for (const c of held) await q.query(`ALTER TABLE public.${ident(c.table)} ADD CONSTRAINT ${ident(c.name)} ${c.def}`);
}

/** runs fn with the table's own triggers off (business rules, archive, capture, guards), all back on after */
async function triggersOff<T>(q: Q, table: string, fn: () => Promise<T>): Promise<T> {
  const on = await enabledTriggers(q, table);
  for (const n of on) await q.query(`ALTER TABLE public.${ident(table)} DISABLE TRIGGER ${ident(n)}`);
  const out = await fn();
  for (const n of on) await q.query(`ALTER TABLE public.${ident(table)} ENABLE TRIGGER ${ident(n)}`);
  return out;
}

// ---------------------------------------------------------------- sequences

async function sequences(q: Q): Promise<Map<string, { last: string; called: boolean }>> {
  const m = new Map<string, { last: string; called: boolean }>();
  for (const s of (await q.query<{ s: string }>(`SELECT c.relname AS s FROM pg_class c WHERE c.relkind = 'S' AND c.relnamespace = 'public'::regnamespace ORDER BY 1`)).rows) {
    const v = (await q.query<{ l: string; c: boolean }>(`SELECT last_value::text AS l, is_called AS c FROM public.${ident(s.s)}`)).rows[0];
    m.set(s.s, { last: v.l, called: v.c });
  }
  return m;
}
/** the next value a sequence hands out */
const nextOf = (v: { last: string; called: boolean }) => BigInt(v.last) + (v.called ? 1n : 0n);

/** moves a sequence forward so its next value is at least `next` (never backwards) */
async function raiseSequence(q: Q, name: string, next: bigint): Promise<boolean> {
  const cur = (await sequences(q)).get(name);
  if (!cur || nextOf(cur) >= next) return false;
  await q.query(`SELECT setval(format('public.%I', $1::text)::regclass, $2::bigint, false)`, [name, next.toString()]);
  return true;
}

// ---------------------------------------------------------------- schema / prepare

export interface Urls { source: string; targets: Record<Domain, string> }

/**
 * A newer pg_dump (17+) starts its script with session settings an older server does not know (SET transaction_timeout);
 * they only tune the restore session itself, so they are left out — the schema is the same.
 */
export function stripSessionSettings(sql: string): string {
  return sql.replace(/^SET transaction_timeout = 0;\r?\n/m, '');
}

/** pg_dump of the same major version as the server, or newer (an older pg_dump refuses a newer server) */
function pgDump(bin = process.env.PG_DUMP ?? 'pg_dump'): string { return bin; }

/**
 * Each EMPTY target gets the source's schema (tables, indexes, constraints, functions, triggers, sequences — no rows,
 * no owners, no grants: the runtime role's grants are given by db/roles per database) and the source's
 * schema_migrations rows. A target that has any table already is refused.
 */
export async function cloneSchema(source: Db, targets: Targets, urls: Urls, log: (s: string) => void = () => {}): Promise<void> {
  for (const d of DOMAINS) {
    const n = (await tables(targets[d])).length;
    if (n) throw new Error(`split schema: the ${d} target already has ${n} table(s) — only an empty database is accepted`);
  }
  const ddl = stripSessionSettings(execFileSync(pgDump(), ['--schema-only', '--no-owner', '--no-privileges', '--no-publications', '--no-subscriptions', '--dbname', urls.source],
    { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }));
  const migrations = (await source.query<{ name: string; applied_at: string }>(`SELECT name, applied_at::text FROM schema_migrations ORDER BY name`)).rows;
  for (const d of DOMAINS) {
    const r = spawnSync(process.env.PSQL ?? 'psql', ['--no-psqlrc', '-v', 'ON_ERROR_STOP=1', '--single-transaction', '--quiet', '--dbname', urls.targets[d]],
      { input: ddl, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    if (r.status !== 0) throw new Error(`split schema: restoring into ${d} failed: ${(r.stderr || '').split('\n').filter((l) => /ERROR/.test(l)).slice(0, 3).join(' | ')}`);
    await targets[d].tx(async (q) => {
      for (const m of migrations) await q.query(`INSERT INTO schema_migrations (name, applied_at) VALUES ($1, $2::timestamptz)`, [m.name, m.applied_at]);
    });
    log(`${d}: schema cloned (${(await tables(targets[d])).length} tables, ${migrations.length} migrations recorded)`);
    if (await runtimeGrants(targets[d])) log(`${d}: runtime role grants applied (db/roles/valunivo_app_least_privilege.sql)`);
  }
}

/** production's least-privilege grants for the runtime role (the same file production's grants were checked against) */
export const RUNTIME_GRANTS_FILE = join(PROPOSED, '..', 'roles', 'valunivo_app_least_privilege.sql');

/**
 * The runtime role's table/sequence grants, as production has them (db/roles/valunivo_app_least_privilege.sql: SELECT,
 * INSERT, UPDATE everywhere but UPDATE on audit_log, DELETE only on the API's list, sequences USAGE+SELECT, nothing else).
 * Run after the tables exist and BEFORE prepare: the layout then takes back every table this database does not hold.
 * The default privileges are set for the role that runs this (the tables' owner: neondb_owner on Neon). Nothing is done
 * when the role does not exist in this cluster (it is never created here).
 */
export async function runtimeGrants(q: Db): Promise<boolean> {
  const [role] = RUNTIME_ROLES;
  if (!(await q.query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [role])).rows.length) return false;
  const me = (await q.query<{ u: string }>(`SELECT quote_ident(current_user) AS u`)).rows[0].u;
  await q.query(readFileSync(RUNTIME_GRANTS_FILE, 'utf8').replace(/FOR ROLE neondb_owner/g, `FOR ROLE ${me}`));
  return true;
}

/** the per-domain layout file, as written to db/proposed/split/<domain>/001_layout.sql (the SQL part) */
export function layoutStatements(d: Domain): string {
  const floors = PER_DB_SEQUENCES.map((s) => `SELECT split_sequence_floor('${s}', ${SEQUENCE_OFFSET[d]});`).join('\n');
  return `SELECT split_apply_layout('${d}', $layout$${JSON.stringify(layoutJson())}$layout$::jsonb);\n${floors}\n`;
}

async function applyFile(q: Db, name: string, sql: string): Promise<boolean> {
  return q.tx(async (t) => {
    await t.query(`SELECT pg_advisory_xact_lock(hashtextextended('valunivo:schema_migrations', 0))`);
    if ((await t.query(`SELECT 1 FROM schema_migrations WHERE name = $1`, [name])).rows.length) return false;
    await t.query(sql);
    await t.query(`INSERT INTO schema_migrations (name) VALUES ($1)`, [name]);
    return true;
  });
}

/** 122, 123, split/000 and the domain's layout, each once (recorded in that database's schema_migrations) */
export async function prepare(targets: Targets, log: (s: string) => void = () => {}): Promise<void> {
  // 1. all four checked before anything is installed in any of them
  for (const d of DOMAINS) {
    const id = await identity(targets[d]);
    if (id && id !== d) throw new Error(`split prepare: the ${d} connection points at the ${id} database`);
    // never prepared yet: only a fresh clone (schema, no rows) is accepted — a connection string pointing at a database
    // in use (production, a dry-run branch with data) is refused before anything is installed in it
    if (!id) {
      const ts = await tables(targets[d]);
      if (!ts.includes('schema_migrations')) throw new Error(`split prepare: the ${d} database has no schema yet — run «schema» first`);
      const busy: string[] = [];
      for (const t of ts) {
        if (SETUP_TABLES.has(t) || t === 'schema_migration_rollbacks') continue;
        if ((await targets[d].query(`SELECT EXISTS (SELECT 1 FROM public.${ident(t)}) AS x`)).rows[0].x) busy.push(t);
      }
      if (busy.length) throw new Error(`split prepare: the ${d} database is not a fresh clone (${busy.length} table(s) hold rows, e.g. ${busy.slice(0, 3).join(', ')}) — refused`);
    }
  }
  // 2. then each database, each file once
  for (const d of DOMAINS) {
    for (const f of [...PREPARE_FILES, domainFile(d), ...AFTER_LAYOUT_FILES]) {
      if (await applyFile(targets[d], f, readFileSync(join(PROPOSED, f), 'utf8'))) log(`${d}: applied ${f}`);
    }
  }
}

/** which database a target says it is (split_identity), or null before prepare */
export async function identity(q: Q): Promise<Domain | null> {
  if (!(await q.query(`SELECT to_regclass('public.split_identity') IS NOT NULL AS ok`)).rows[0].ok) return null;
  return (await q.query<{ domain: Domain }>(`SELECT domain FROM split_identity`)).rows[0]?.domain ?? null;
}

async function requireIdentities(targets: Targets): Promise<void> {
  for (const d of DOMAINS) {
    const id = await identity(targets[d]);
    if (id !== d) throw new Error(`split: the ${d} connection points at ${id ? `the ${id} database` : 'a database that is not prepared'}`);
  }
}

/** what migrateSplit would apply to each database: READ ONLY transactions, nothing is written */
export async function pendingMigrations(targets: Targets): Promise<Record<Domain, { version: string; pending: string[] }>> {
  const files = readdirSync(MIGRATIONS_DIR).filter((f) => /^\d{3}_.+\.sql$/.test(f)).sort();
  const out = {} as Record<Domain, { version: string; pending: string[] }>;
  for (const d of DOMAINS) {
    out[d] = await targets[d].tx(async (q) => {
      await q.query('SET TRANSACTION READ ONLY');
      const id = await identity(q);
      if (id !== d) throw new Error(`split: the ${d} connection points at ${id ? `the ${id} database` : 'a database that is not prepared'}`);
      const done = new Set((await q.query<{ name: string }>('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
      const version = (await q.query<{ v: string }>(`SELECT current_setting('server_version') AS v`)).rows[0].v;
      return { version, pending: files.filter((f) => !done.has(f)) };
    });
  }
  return out;
}

/**
 * The split's own migration runner (after the switch, instead of migrate()): every database gets the migrations of
 * db/migrations, then its layout again (a table or a foreign key added by a migration is placed at once).
 */
export async function migrateSplit(targets: Targets, log: (s: string) => void = () => {}): Promise<void> {
  await requireIdentities(targets);
  for (const d of DOMAINS) {
    const applied = await migrate(targets[d], MIGRATIONS_DIR);
    const r = (await targets[d].query<{ r: any }>(`SELECT split_apply_layout($1, $2::jsonb) AS r`, [d, JSON.stringify(layoutJson())])).rows[0].r;
    log(`${d}: ${applied.length ? `applied ${applied.join(', ')}` : 'up to date'}; layout ${JSON.stringify(r)}`);
  }
}

// ---------------------------------------------------------------- copy

export interface TableReport { domain: Domain; table: string; rows: number; digest: string }

/** source database name (reports and split_copy_log never carry a connection string) */
const dbName = async (q: Q) => (await q.query<{ d: string }>(`SELECT current_database() AS d`)).rows[0].d;

export async function copy(source: Db, targets: Targets, log: (s: string) => void = () => {}): Promise<TableReport[]> {
  await requireIdentities(targets);
  const srcTables = await tables(source);
  const from = await dbName(source);
  // 1. every table to fill must be empty — checked for all four before the first row is written
  const plan: Record<Domain, string[]> = { core: [], crm: [], finance: [], realestate: [] };
  const busy: string[] = [];
  for (const d of DOMAINS) {
    const here = new Set(await tables(targets[d]));
    for (const t of srcTables) {
      if (SETUP_TABLES.has(t) || !share(t, d)) continue;
      if (!here.has(t)) throw new Error(`split copy: table ${t} is missing in the ${d} database (schema not cloned?)`);
      const n = Number((await targets[d].query(`SELECT count(*)::text AS n FROM public.${ident(t)}`)).rows[0].n);
      if (n) busy.push(`${d}.${t} (${n})`);
      plan[d].push(t);
    }
  }
  if (busy.length) throw new Error(`split copy: only empty tables are filled; these hold rows: ${busy.join(', ')}`);
  // 2. fill, parents first; one transaction per database (all of its tables or none), each table's own triggers off
  //    while it fills; the late columns (self references, cycle breakers) once every table is in
  const out: TableReport[] = [];
  for (const d of DOMAINS) {
    const fp = await fkPlan(targets[d], plan[d]);
    const infos = new Map<string, { src: TableInfo; tgt: TableInfo; where?: string }>();
    for (const t of fp.order) {
      const src = asPlaced(await tableInfo(source, t, fp.late.get(t)), d);
      const tgt = await tableInfo(targets[d], t, fp.late.get(t));
      if (tgt.cols.slice().sort().join() !== src.cols.slice().sort().join()) throw new Error(`split copy: ${d}.${t} columns differ from the source`);
      const s = share(t, d)!;
      infos.set(t, { src, tgt, where: s === 'all' ? undefined : s });
    }
    await targets[d].tx(async (q) => {
      const held: HeldCheck[] = [];
      for (const t of fp.order) held.push(...await holdLateChecks(q, infos.get(t)!.tgt));
      for (const t of fp.order) {
        const { src, tgt, where } = infos.get(t)!;
        await triggersOff(q, t, async () => { for await (const rows of pages(source, src, where)) await writeRows(q, tgt, rows, false); });
      }
      for (const t of fp.order) {
        const { src, tgt, where } = infos.get(t)!;
        if (tgt.selfCols.length) await triggersOff(q, t, async () => { for await (const rows of pages(source, src, where)) await writeLate(q, tgt, rows); });
      }
      await restoreChecks(q, held);
      for (const t of fp.order) {
        const { src, tgt, where } = infos.get(t)!;
        const a = await digest(source, src, where);
        const b = await digest(q, tgt);
        if (a.rows !== b.rows || a.digest !== b.digest) throw new Error(`split copy: ${d}.${t} differs from the source right after the copy (${a.rows} → ${b.rows})`);
        await q.query(`INSERT INTO split_copy_log (table_name, mode, rows, digest, source) VALUES ($1, 'copy', $2, $3, $4)`, [t, b.rows, b.digest, from]);
        out.push({ domain: d, table: t, rows: b.rows, digest: b.digest });
      }
    });
    // 3. sequences: each at least where the source is (a per-database one also at least its own range)
    for (const [name, v] of await sequences(source)) {
      if (d !== 'core' && (PER_DB_SEQUENCES as readonly string[]).includes(name)) continue;
      await raiseSequence(targets[d], name, nextOf(v));
    }
    log(`${d}: ${plan[d].length} tables, ${out.filter((r) => r.domain === d).reduce((s, r) => s + r.rows, 0)} rows`);
  }
  return out;
}

// ---------------------------------------------------------------- verify

export interface VerifyReport {
  ok: boolean;
  tables: { domain: Domain; table: string; source: number; target: number; same: boolean }[];
  /** tables a database must not hold rows in, that do */
  unexpected: { domain: Domain; table: string; rows: number }[];
  /** sequences behind the source */
  sequencesBehind: { domain: Domain; sequence: string }[];
  /** soft references (former cross-database foreign keys) whose target row does not exist */
  orphans: { domain: Domain; table: string; constraint: string; parent: string; missing: number }[];
  /** foreign keys a database still has across two databases (must be none) */
  crossing: { domain: Domain; table: string; constraint: string }[];
}

/**
 * Compares the four databases with the single one. Run right after copy (everything equal) and again before the
 * switch; `{ afterSwitch: true }` skips the row comparison (the four have moved on) and checks the rest.
 */
export async function verify(source: Db, targets: Targets, opts: { afterSwitch?: boolean } = {}): Promise<VerifyReport> {
  await requireIdentities(targets);
  const rep: VerifyReport = { ok: true, tables: [], unexpected: [], sequencesBehind: [], orphans: [], crossing: [] };
  const srcTables = new Set(await tables(source));
  const srcSeq = await sequences(source);
  for (const d of DOMAINS) {
    const q = targets[d];
    for (const t of await tables(q)) {
      if (SETUP_TABLES.has(t)) continue;
      const s = srcTables.has(t) ? share(t, d) : null;
      if (!s) {
        // after the switch a database writes its own bookkeeping; an absent table stays empty for ever
        if (opts.afterSwitch && placement(t, d) === 'per-db') continue;
        const n = Number((await q.query(`SELECT count(*)::text AS n FROM public.${ident(t)}`)).rows[0].n);
        if (n) rep.unexpected.push({ domain: d, table: t, rows: n });
        continue;
      }
      if (opts.afterSwitch) continue;
      const info = asPlaced(await tableInfo(source, t), d);
      const a = await digest(source, info, s === 'all' ? undefined : s);
      const b = await digest(q, await tableInfo(q, t));
      const same = a.rows === b.rows && a.digest === b.digest;
      rep.tables.push({ domain: d, table: t, source: a.rows, target: b.rows, same });
    }
    if (!opts.afterSwitch) {
      const mine = await sequences(q);
      for (const [name, v] of srcSeq) {
        if (d !== 'core' && (PER_DB_SEQUENCES as readonly string[]).includes(name)) continue;
        const m = mine.get(name);
        if (!m || nextOf(m) < nextOf(v)) rep.sequencesBehind.push({ domain: d, sequence: name });
      }
    }
    for (const c of (await q.query<{ child_table: string; constraint_name: string }>(`SELECT child_table, constraint_name FROM split_crossing_keys($1, $2::jsonb)`,
      [d, JSON.stringify(layoutJson())])).rows) rep.crossing.push({ domain: d, table: c.child_table, constraint: c.constraint_name });
  }
  rep.orphans = await orphans(targets);
  rep.ok = rep.tables.every((t) => t.same) && !rep.unexpected.length && !rep.sequencesBehind.length && !rep.orphans.length && !rep.crossing.length;
  return rep;
}

/**
 * The daily orphan check: for every soft reference of every database, the referenced rows must exist in the database
 * where their table lives. Keys are compared in batches; only the number missing is reported.
 */
export async function orphans(targets: Targets): Promise<VerifyReport['orphans']> {
  const out: VerifyReport['orphans'] = [];
  for (const d of DOMAINS) {
    const refs = (await targets[d].query<{ child_table: string; constraint_name: string; child_columns: string[]; parent_table: string; parent_columns: string[]; parent_domain: string; reason: string }>(
      `SELECT * FROM split_soft_refs WHERE reason = 'other_database' ORDER BY child_table, constraint_name`)).rows;
    for (const r of refs) {
      const owner = (TABLE_DOMAIN.get(r.parent_table) ?? r.parent_domain) as Domain;
      if (!DOMAINS.includes(owner)) continue;
      const cc = r.child_columns.map(ident), pc = r.parent_columns.map(ident);
      const keys = (await targets[d].query<{ k: string }>(`SELECT DISTINCT jsonb_build_array(${cc.map((c) => `x.${c}`).join(', ')})::text AS k
          FROM public.${ident(r.child_table)} x WHERE ${cc.map((c) => `x.${c} IS NOT NULL`).join(' AND ')}`)).rows.map((x) => x.k);
      let missing = 0;
      for (let i = 0; i < keys.length; i += 1000) {
        const part = keys.slice(i, i + 1000);
        const found = Number((await targets[owner].query(`SELECT count(DISTINCT jsonb_build_array(${pc.map((c) => `p.${c}`).join(', ')})::text)::text AS n
            FROM public.${ident(r.parent_table)} p WHERE jsonb_build_array(${pc.map((c) => `p.${c}`).join(', ')})::text = ANY($1::text[])`, [part])).rows[0].n);
        missing += part.length - found;
      }
      if (missing) out.push({ domain: d, table: r.child_table, constraint: r.constraint_name, parent: r.parent_table, missing });
    }
  }
  return out;
}

// ---------------------------------------------------------------- reverse

export interface ReverseReport {
  applied: boolean;
  tables: { domain: Domain; table: string; inserted: number; updated: number; deleted: number; deletedApplied: boolean }[];
  sequencesRaised: string[];
  /** events written in the four and not yet delivered. commands (notifications, Value Aqar's unit deal …): their effect
   *  is not in any database yet, so a reverse now would lose it — refused until they are delivered (drainAll).
   *  replicas: only a copy is behind; the owner's row (which is what goes back) already has the change — reported only */
  pendingOutbox: { domain: Domain; commands: number; replicas: number }[];
}

/** undelivered outbox events per database (the four must be at rest before a reverse) */
export async function pendingOutbox(targets: Targets): Promise<{ domain: Domain; commands: number; replicas: number }[]> {
  const out: { domain: Domain; commands: number; replicas: number }[] = [];
  for (const d of DOMAINS) {
    if (!(await targets[d].query(`SELECT to_regclass('public.outbox') IS NOT NULL AS ok`)).rows[0].ok) continue;
    const r = (await targets[d].query(`SELECT count(*) FILTER (WHERE kind <> 'replica')::int AS c, count(*) FILTER (WHERE kind = 'replica')::int AS r
        FROM outbox WHERE delivered_at IS NULL`)).rows[0];
    if (r.c || r.r) out.push({ domain: d, commands: r.c, replicas: r.r });
  }
  return out;
}

/** tables whose rows written in the four databases go back into the single one */
function reverseTables(d: Domain, names: string[]): { table: string; appendOnly: boolean }[] {
  const out: { table: string; appendOnly: boolean }[] = [];
  for (const t of names) {
    if (SETUP_TABLES.has(t)) continue;
    const p = placement(t, d);
    if (p === 'own') out.push({ table: t, appendOnly: false });
    // each database's own audit log and archive (ids in its own range): added back, never changed or removed
    else if (p === 'per-db' && (t === 'audit_log' || PER_DB_COPY[t] === 'by-archived-table')) out.push({ table: t, appendOnly: true });
    // the form counters (core): the higher number wins
    else if (p === 'per-db' && t === 'form_counters' && d === 'core') out.push({ table: t, appendOnly: false });
    // the R2 file registry: each database's records of its own categories (status / link changes go back too)
    else if (p === 'per-db' && PER_DB_COPY[t] === 'by-file-category') out.push({ table: t, appendOnly: false });
  }
  return out;
}

/**
 * Copies back into the single database (`old`) what the four hold and it does not: new rows inserted, changed rows
 * updated (parents first, across all four databases). Rows the old database has and the owner no longer has are
 * counted; with applyDeletes they are deleted in the old database WITH its triggers on, so 122 archives each one
 * first (refused when the old database has no archive). dryRun: count only, write nothing.
 */
export async function reverse(old: Db, targets: Targets, opts: { dryRun?: boolean; applyDeletes?: boolean } = {}): Promise<ReverseReport> {
  await requireIdentities(targets);
  if (opts.applyDeletes && !(await old.query(`SELECT to_regclass('public.archived_rows') IS NOT NULL AS ok`)).rows[0].ok)
    throw new Error('split reverse: deleting needs the archive (122) in the old database — nothing would keep a copy');
  const pending = await pendingOutbox(targets);
  const blocking = pending.filter((p) => p.commands);
  if (blocking.length && !opts.dryRun)
    throw new Error(`split reverse: undelivered events in ${blocking.map((p) => `${p.domain} (${p.commands})`).join(', ')} — deliver them first (drainAll), their effect is not in any database yet`);
  const oldTables = new Set(await tables(old));
  const work: { d: Domain; table: string; appendOnly: boolean }[] = [];
  for (const d of DOMAINS) for (const w of reverseTables(d, await tables(targets[d]))) if (oldTables.has(w.table)) work.push({ d, ...w });
  // parents first over the single database's foreign keys (it still has all of them)
  const fp = await fkPlan(old, [...new Set(work.map((w) => w.table))]);
  const order = fp.order;
  work.sort((a, b) => order.indexOf(a.table) - order.indexOf(b.table) || DOMAINS.indexOf(a.d) - DOMAINS.indexOf(b.d));
  const rep: ReverseReport = { applied: !opts.dryRun, tables: [], sequencesRaised: [], pendingOutbox: pending };
  const plans: { w: typeof work[number]; info: TableInfo; ins: string[]; upd: string[]; del: string[] }[] = [];
  for (const w of work) {
    const info = await tableInfo(old, w.table, fp.late.get(w.table));
    const mine = await rowHashes(targets[w.d], await tableInfo(targets[w.d], w.table));
    const theirs = await rowHashes(old, info, w.table === 'audit_log' || w.table === 'archived_rows'
      ? `x.id >= ${SEQUENCE_OFFSET[w.d]} AND x.id < ${SEQUENCE_OFFSET[w.d] + 1_000_000_000_000_000n}`
      : PER_DB_COPY[w.table] === 'by-file-category' ? share(w.table, w.d) as string : undefined);
    const ins: string[] = [], upd: string[] = [], del: string[] = [];
    for (const [k, h] of mine) { const o = theirs.get(k); if (o === undefined) ins.push(k); else if (o !== h && !w.appendOnly) upd.push(k); }
    if (!w.appendOnly) for (const k of theirs.keys()) if (!mine.has(k)) del.push(k);
    plans.push({ w, info, ins, upd, del });
    rep.tables.push({ domain: w.d, table: w.table, inserted: ins.length, updated: upd.length, deleted: del.length, deletedApplied: false });
  }
  if (opts.dryRun) return rep;
  await old.tx(async (q) => {
    const held: HeldCheck[] = [];
    for (const p of plans) if (p.ins.length || p.upd.length) held.push(...await holdLateChecks(q, p.info));
    for (const p of plans) {
      if (!p.ins.length && !p.upd.length) continue;
      const tgt = await tableInfo(targets[p.w.d], p.w.table);
      await triggersOff(q, p.w.table, async () => {
        for await (const rows of pages(targets[p.w.d], tgt, undefined, [...p.ins, ...p.upd])) await writeRows(q, p.info, rows, true);
      });
    }
    for (const p of plans) {
      if ((!p.ins.length && !p.upd.length) || !p.info.selfCols.length) continue;
      const tgt = await tableInfo(targets[p.w.d], p.w.table);
      await triggersOff(q, p.w.table, async () => {
        for await (const rows of pages(targets[p.w.d], tgt, undefined, [...p.ins, ...p.upd])) await writeLate(q, p.info, rows);
      });
    }
    await restoreChecks(q, held);
    if (opts.applyDeletes) {
      for (const p of [...plans].reverse()) {
        if (!p.del.length) continue;
        const cols = p.info.pk.map((c) => `x.${c.col}`);
        for (let i = 0; i < p.del.length; i += 1000)
          await q.query(`DELETE FROM ONLY public.${ident(p.w.table)} x WHERE jsonb_build_array(${cols.join(', ')})::text = ANY($1::text[])`, [p.del.slice(i, i + 1000)]);
        rep.tables.find((t) => t.domain === p.w.d && t.table === p.w.table)!.deletedApplied = true;
      }
    }
    // sequences: the old database hands out numbers after the highest the four have used
    const per = new Set<string>(PER_DB_SEQUENCES);
    const best = new Map<string, bigint>();
    for (const d of DOMAINS) for (const [n, v] of await sequences(targets[d])) {
      if (per.has(n) && d !== 'core') continue;
      best.set(n, nextOf(v) > (best.get(n) ?? 0n) ? nextOf(v) : best.get(n)!);
    }
    for (const [n, next] of best) if (await raiseSequence(q, n, next)) rep.sequencesRaised.push(n);
    const from = await dbName(targets.core);
    for (const t of rep.tables) if (t.inserted || t.updated)
      if ((await q.query(`SELECT to_regclass('public.split_copy_log') IS NOT NULL AS ok`)).rows[0].ok)
        await q.query(`INSERT INTO split_copy_log (table_name, mode, rows, digest, source) VALUES ($1, 'reverse', $2, '-', $3)`, [t.table, t.inserted + t.updated, from]);
  });
  return rep;
}

/** after a reverse: every row the four own equals the single database's row (no row of theirs missing there) */
export async function verifyReverse(old: Db, targets: Targets): Promise<{ ok: boolean; differing: { domain: Domain; table: string; missingOrDifferent: number }[]; pendingOutbox: { domain: Domain; commands: number; replicas: number }[] }> {
  const rep = await reverse(old, targets, { dryRun: true });
  const differing = rep.tables.filter((t) => t.inserted || t.updated).map((t) => ({ domain: t.domain, table: t.table, missingOrDifferent: t.inserted + t.updated }));
  return { ok: !differing.length && !rep.pendingOutbox.some((p) => p.commands), differing, pendingOutbox: rep.pendingOutbox };
}

export { perDbTarget };

// ---------------------------------------------------------------- the per-domain layout file

export interface LayoutDescription {
  own: string[];
  replicas: { table: string; owner: Domain }[];
  absent: string[];
  perDb: string[];
  /** foreign keys that become soft references in this database */
  softened: { table: string; constraint: string; parent: string; reason: 'other_database' | 'replica_copy' }[];
}

/** what split_apply_layout(d) will do to a database with this schema — computed independently from the catalog */
export async function describeLayout(q: Q, d: Domain): Promise<LayoutDescription> {
  const ts = await tables(q);
  const own = ts.filter((t) => placement(t, d) === 'own');
  const replicas = ts.filter((t) => placement(t, d) === 'replica').map((t) => ({ table: t, owner: (layoutJson().replicas as Record<string, Domain>)[t] }));
  const absent = ts.filter((t) => placement(t, d) === 'absent');
  const perDb = ts.filter((t) => placement(t, d) === 'per-db');
  const softened: LayoutDescription['softened'] = [];
  for (const r of (await q.query<{ c: string; n: string; p: string }>(`SELECT cl.relname AS c, con.conname AS n, pl.relname AS p FROM pg_constraint con
      JOIN pg_class cl ON cl.oid = con.conrelid JOIN pg_class pl ON pl.oid = con.confrelid
     WHERE con.contype = 'f' AND cl.relnamespace = 'public'::regnamespace ORDER BY cl.relname COLLATE "C", con.conname COLLATE "C"`)).rows) {
    const cp = placement(r.c, d);
    if (cp === 'absent') continue;
    if (cp === 'replica') softened.push({ table: r.c, constraint: r.n, parent: r.p, reason: 'replica_copy' });
    else if (placement(r.p, d) === 'absent') softened.push({ table: r.c, constraint: r.n, parent: r.p, reason: 'other_database' });
  }
  return { own, replicas, absent, perDb, softened };
}

const NAMES: Record<Domain, string> = { core: 'valunivo-attendance-eu', crm: 'valunivo-crm-eu', finance: 'valunivo-finance-eu', realestate: 'valunivo-realestate-eu' };
const wrap = (xs: string[], indent = '--   ') => {
  const lines: string[] = []; let cur = '';
  for (const x of xs) { if ((cur + ' ' + x).length > 112) { lines.push(indent + cur.trim()); cur = ''; } cur += ' ' + x; }
  if (cur.trim()) lines.push(indent + cur.trim());
  return lines.join('\n');
};

/** db/proposed/split/<d>/001_layout.sql, generated from the code's layout and a migrated schema (npm run split:gen) */
export function layoutFile(d: Domain, desc: LayoutDescription): string {
  const other = desc.softened.filter((s) => s.reason === 'other_database');
  const copies = desc.softened.filter((s) => s.reason === 'replica_copy');
  return `-- split/${d}/001 — the layout of the ${d.toUpperCase()} database (Neon project ${NAMES[d]}).
-- GENERATED by \`npm run split:gen\` from api/src/db-domains.ts and api/src/split/replicas.ts; do not edit by hand
-- (test/split-phase3.test.ts fails when this file is out of date). PROPOSED: applied by tools/split «prepare» only.
--
-- Tables this database owns (${desc.own.length}):
${wrap(desc.own)}
--
-- Read-only copies kept here (${desc.replicas.length}), written only by the relay from their owner:
${wrap(desc.replicas.map((r) => `${r.table}←${r.owner}`))}
--
-- Tables of the other databases (${desc.absent.length}): empty here, any write refused (not_in_this_database):
${wrap(desc.absent)}
--
-- Foreign keys into another database, kept as soft references in split_soft_refs (${other.length}):
${other.length ? wrap(other.map((s) => `${s.table}.${s.constraint}→${s.parent}`)) : '--   (none)'}
--
-- Foreign keys of the read-only copies (${copies.length}): the owner database keeps them; the copy does not need them.
--
-- Per-database sequences: this database numbers its own audit-log and archive rows from ${SEQUENCE_OFFSET[d]} on.

${layoutStatements(d)}`;
}
