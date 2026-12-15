import type { Db, Q } from '../db.ts';
import type { Dbs } from '../db-split.ts';
import { claimDue, jobsInstalled, markDue } from './jobs.ts';
import { valueAqarChanged } from '../lib/bell.ts';
import { DOMAINS, type Domain } from '../db-domains.ts';
import { REPLICA_OWNER, REPLICA_REDACT, replicaJson } from './replicas.ts';
import { route } from '../db-router.ts';

/**
 * The 4-database split, phase 1 step 1 (plan «خطة تقسيم فاليو نيفو»): how the databases stay in step without one
 * transaction spanning two of them — the outbox / inbox of db/proposed/123_split_outbox.sql.
 *
 *   replica copies  — a change to a replicated table (employees, permissions, settings … from core; projects, units …
 *                     from realestate) is captured by a trigger in the owner database, in the same transaction. The
 *                     relay re-reads those rows from the owner and writes them into the read-only copy of every other
 *                     database. Re-reading (not replaying) makes the order of delivery irrelevant: a copy always ends
 *                     up equal to the owner's current row, or deleted when the owner no longer has it.
 *   notifications   — notify() inside a crm / finance / realestate transaction writes an outbox event in that same
 *                     transaction; the relay delivers it to core (the preference check, the row, the phone push).
 *                     The notification exists if and only if the business change committed.
 *
 * Each receiving database records (source, outbox id) in inbox_processed in the same transaction as the apply, so an
 * event is applied exactly once even when the relay stops between the two databases and runs again.
 * The relay runs right after every commit that wrote an event (db-router.ts) and on the minute heartbeat
 * (POST /backup/sweep). A failing event is retried, its error kept on the outbox row, and never blocks the others.
 */

/** marks a Q handed out by the split router: which database its transaction is on (null: nothing pinned yet) */
export const SPLIT_Q = Symbol.for('valunivo.split-q');
export interface SplitMark {
  domain(): Domain | null;
  /** the router outside this transaction: reads of another database (names, logos, counts — never a write) */
  side(): Q;
  /** one database outside this transaction, for statements that name no table (to_regclass, information_schema) */
  on(domain: Domain): Q;
  /** puts this transaction on `domain` now (before a statement that names no table, e.g. an advisory lock) */
  pin(domain: Domain): Promise<void>;
}

/**
 * The transaction runs on `domain` from here on (split mode; one database: nothing to do). Use it before a statement
 * whose database the router cannot see — an advisory lock taken for a finance operation must be taken IN finance.
 */
export async function pinTo(q: Q, domain: Domain): Promise<void> { await splitMark(q)?.pin(domain); }
export function splitMark(q: Q): SplitMark | undefined { return (q as unknown as Record<symbol, SplitMark | undefined>)[SPLIT_Q]; }

/**
 * A READ of another database's tables from inside a transaction (split mode: outside the transaction, on that
 * database; single database: in the transaction, exactly as before — locks included). For what the transaction checks
 * or shows and never writes back to that database: a lead's visibility, a display name, a logo's date. In split mode a
 * FOR UPDATE here locks nothing beyond the statement (the other database is not in this transaction). Writes refused.
 */
export async function sideRead<R = any>(q: Q, sql: string, values?: unknown[], on?: Domain): Promise<{ rows: R[]; rowCount: number | null }> {
  if (/^\s*(?:with\b[\s\S]*?\)\s*)?(insert|update|delete|truncate|merge)\b/i.test(sql)) throw new Error('sideRead is for reads only');
  const m = splitMark(q);
  if (!m) return q.query<R>(sql, values);
  // already on that database: in the transaction (it sees its own writes)
  const need = route(sql).domains[0] ?? on;
  if (need && m.domain() === need) return q.query<R>(sql, values);
  return (on && !route(sql).domains.length ? m.on(on) : m.side()).query<R>(sql, values);
}
/**
 * One statement on a given database, outside any transaction (split mode; one database: q itself). For a statement the
 * router cannot place by its tables: a per-database table (action_otps, form_counters …) used outside a transaction —
 * e.g. counting a wrong code on a payment's OTP, which lives in finance.
 */
export function atDomain(q: Q, domain: Domain): Q { const m = splitMark(q); return m ? m.on(domain) : q; }

/** a Q for the reads of another database (sideRead for every statement; `on`: the database of table-less checks) */
export function foreign(q: Q, on?: Domain): Q { return { query: (t: string, v?: unknown[]) => sideRead(q, t, v, on) } as Q; }

export function markSplit<T extends Q>(q: T, mark: SplitMark): T {
  Object.defineProperty(q, SPLIT_Q, { value: mark, enumerable: false });
  return q;
}

/** an outbox write (the router drains after the commit) */
export const WRITES_OUTBOX = /\binto\s+outbox\b/i;

export interface NotifyEvent { to: string; type: string; title: string; body?: string; entity?: string; entityId?: string; dedupeKey: string; push?: false | { sessionIds: string[] } }

/** notify() in a non-core transaction: the event commits (or rolls back) with the business change */
export async function enqueueNotify(q: Q, n: NotifyEvent): Promise<void> {
  await q.query(`INSERT INTO outbox (kind, payload, pending) VALUES ('notify', $1::jsonb, '{core}')`, [JSON.stringify(n)]);
}

/** upserts parent tables first, deletes children first (the copies reference each other) */
export const REPLICA_ORDER = ['departments', 'roles', 'permissions', 'work_schedules', 'teams', 'employees', 'role_permissions', 'employee_permissions',
  'company_settings', 'developers', 'commission_projects', 'marketing_companies', 'lead_campaigns', 'ex_units', 'brokerage_deals'];
for (const t of REPLICA_OWNER.keys()) if (!REPLICA_ORDER.includes(t)) throw new Error(`outbox: replica ${t} has no apply order`);

interface Event { id: number; kind: 'replica' | 'notify' | 'command'; payload: any; pending: Domain[] }

const ident = (s: string) => '"' + s.replace(/"/g, '""') + '"';

/** primary-key columns and writable columns of a table, per database (cached for the life of the process) */
const shapeCache = new WeakMap<Db, Map<string, Promise<{ pk: string[]; cols: string[] } | null>>>();
function shape(db: Db, q: Q, table: string) {
  let m = shapeCache.get(db); if (!m) { m = new Map(); shapeCache.set(db, m); }
  let s = m.get(table);
  if (!s) {
    s = (async () => {
      const r = await q.query<{ pk: string[] | null; cols: string[] | null }>(`
        SELECT (SELECT array_agg(a.attname::text ORDER BY k.n) FROM pg_index i
                  JOIN LATERAL unnest(i.indkey) WITH ORDINALITY k(attnum, n) ON true
                  JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
                 WHERE i.indrelid = c.oid AND i.indisprimary) AS pk,
               (SELECT array_agg(a.attname::text ORDER BY a.attnum) FROM pg_attribute a
                 WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = '') AS cols
          FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relname = $1 AND c.relkind = 'r'`, [table]);
      const row = r.rows[0];
      return row?.pk?.length && row.cols?.length ? { pk: row.pk, cols: row.cols } : null;
    })();
    s.catch(() => m!.delete(table));
    m.set(table, s);
  }
  return s;
}

/**
 * Brings the copy of `table` in `target` up to the owner's current rows for `keys` (all rows when keys = 'all').
 * Runs inside the target's transaction t (valunivo.replica_apply = on already set).
 */
async function applyReplica(dbs: Dbs, table: string, keys: unknown[] | 'all', target: Domain, t: Q, phase: 'upsert' | 'delete') {
  const owner = REPLICA_OWNER.get(table);
  if (!owner) throw new Error(`replica event for ${table}, which is not a replicated table`);
  const src = dbs.of(owner); const dst = dbs.of(target);
  const s = await shape(src, src, table); const d = await shape(dst, t, table);
  if (!s || !d) throw new Error(`replica ${table}: table missing in ${!s ? owner : target}`);
  const pk = d.pk.map(ident).join(', ');
  if (d.pk.join() !== s.pk.join()) throw new Error(`replica ${table}: primary key differs between ${owner} and ${target}`);
  const cols = d.cols.filter((c) => s.cols.includes(c));
  const T = ident(table);
  const J = replicaJson(table, s.cols); // a read-only copy never receives the owner's secrets (replicas.ts REPLICA_REDACT)
  const read = keys === 'all'
    ? await src.query<{ r: unknown }>(`SELECT ${J} AS r FROM ${T} x`)
    : await src.query<{ r: unknown }>(`SELECT ${J} AS r FROM ${T} x WHERE (${pk}) IN (SELECT ${pk} FROM jsonb_populate_recordset(NULL::${T}, $1::jsonb))`,
      [JSON.stringify(keys)]);
  const rows = read.rows.map((x) => x.r);
  if (phase === 'upsert') {
    if (!rows.length) return;
    const list = cols.map(ident).join(', ');
    const rest = cols.filter((c) => !d.pk.includes(c));
    await t.query(`INSERT INTO ${T} (${list}) SELECT ${list} FROM jsonb_populate_recordset(NULL::${T}, $1::jsonb)
      ON CONFLICT (${pk}) DO ${rest.length ? 'UPDATE SET ' + rest.map((c) => `${ident(c)} = EXCLUDED.${ident(c)}`).join(', ') : 'NOTHING'}`,
      [JSON.stringify(rows)]);
    return;
  }
  // delete: the keys the owner no longer has (all: every copy row the owner does not have)
  const have = JSON.stringify(rows.map((r: any) => Object.fromEntries(d.pk.map((c) => [c, r[c]]))));
  if (keys === 'all') {
    await t.query(`DELETE FROM ${T} WHERE (${pk}) NOT IN (SELECT ${pk} FROM jsonb_populate_recordset(NULL::${T}, $1::jsonb))`, [have]);
  } else {
    await t.query(`DELETE FROM ${T} WHERE (${pk}) IN (SELECT ${pk} FROM jsonb_populate_recordset(NULL::${T}, $1::jsonb))
                     AND (${pk}) NOT IN (SELECT ${pk} FROM jsonb_populate_recordset(NULL::${T}, $2::jsonb))`, [JSON.stringify(keys), have]);
  }
}

/** applies a batch of events from `source` in `target`, in ONE target transaction (all or nothing) */
async function applyBatch(dbs: Dbs, source: Domain, target: Domain, events: Event[], deliverNotify: (q: Q, n: NotifyEvent) => Promise<unknown>) {
  await ready(dbs, target);
  await dbs.of(target).tx(async (t) => {
    await t.query(`SELECT set_config('valunivo.replica_apply', 'on', true)`);
    await t.query(`SET CONSTRAINTS ALL DEFERRED`);
    const fresh: Event[] = [];
    for (const e of events) {
      const r = await t.query(`INSERT INTO inbox_processed (source, outbox_id) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING outbox_id`, [source, e.id]);
      if (r.rowCount) fresh.push(e);
    }
    // replicas: one pass per table, parents first; then deletes, children first
    const byTable = new Map<string, { all: boolean; keys: unknown[] }>();
    for (const e of fresh.filter((x) => x.kind === 'replica')) {
      const cur = byTable.get(e.payload.table) ?? { all: false, keys: [] };
      if (e.payload.all) cur.all = true; else cur.keys.push(...(e.payload.keys ?? []));
      byTable.set(e.payload.table, cur);
    }
    for (const table of byTable.keys()) if (!REPLICA_ORDER.includes(table)) throw new Error(`replica event for unknown table ${table}`);
    const tables = REPLICA_ORDER.filter((x) => byTable.has(x));
    for (const table of tables) { const b = byTable.get(table)!; await applyReplica(dbs, table, b.all ? 'all' : b.keys, target, t, 'upsert'); }
    for (const table of [...tables].reverse()) { const b = byTable.get(table)!; await applyReplica(dbs, table, b.all ? 'all' : b.keys, target, t, 'delete'); }
    // follow-up writes this database owns, in the order they were made
    const fresh2 = fresh.filter((x) => x.kind === 'command');
    if (fresh2.length) {
      const { runCommand } = await import('./commands.ts');
      await import('./db-commands.ts');   // the commands that database triggers write (split layout)
      for (const e of fresh2) await runCommand(t, target, e.payload);
    }
    for (const e of fresh.filter((x) => x.kind === 'notify')) {
      if (target !== 'core') throw new Error(`notify event addressed to ${target}`);
      await deliverNotify(t, e.payload as NotifyEvent);
    }
  });
}

export interface DrainResult { delivered: number; failed: number; errors: string[] }

/**
 * Delivers the undelivered events of one database. Concurrent relays never take the same event (SKIP LOCKED).
 * A batch that fails is retried event by event, so one bad event never holds back the others.
 */
export async function drain(dbs: Dbs, source: Domain, deliverNotify: (q: Q, n: NotifyEvent) => Promise<unknown>, limit = 200): Promise<DrainResult> {
  const out: DrainResult = { delivered: 0, failed: 0, errors: [] };
  let toRealestate = false;
  await ready(dbs, source);
  await dbs.of(source).tx(async (q) => {
    // one relay per source database at a time: a second one waits, so the follow-up commands of this database are
    // applied in the order they were made (SKIP LOCKED alone would let two relays apply later events first)
    await q.query(`SELECT pg_advisory_xact_lock(hashtextextended('valunivo.outbox.drain', 0))`);
    const events = (await q.query<Event>(`SELECT id, kind, payload, pending FROM outbox WHERE delivered_at IS NULL
      ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED`, [limit])).rows.map((e) => ({ ...e, id: Number(e.id) }));
    if (!events.length) return;
    const done = new Map<number, Set<Domain>>(); const failed = new Map<number, string>();
    const targets = [...new Set(events.flatMap((e) => e.pending))].filter((d): d is Domain => (DOMAINS as readonly string[]).includes(d));
    for (const target of targets) {
      const mine = events.filter((e) => e.pending.includes(target));
      const ok = (e: Event) => { const s = done.get(e.id) ?? new Set(); s.add(target); done.set(e.id, s); };
      try { await applyBatch(dbs, source, target, mine, deliverNotify); mine.forEach(ok); }
      catch {
        // one by one; a command that fails holds back the LATER commands for this target (they wait for it, in order);
        // replica copies converge whatever the order and notifications carry no order, so they go on
        let held: number | null = null;
        for (const e of mine) {
          if (held !== null && e.kind === 'command') { failed.set(e.id, `${target}: waiting for #${held}`); continue; }
          try { await applyBatch(dbs, source, target, [e], deliverNotify); ok(e); }
          catch (err) {
            failed.set(e.id, `${target}: ${(err as Error).message}`.slice(0, 500));
            if (e.kind === 'command') held = e.id;
          }
        }
      }
    }
    for (const e of events) {
      const left = e.pending.filter((d) => !done.get(e.id)?.has(d));
      const err = failed.get(e.id) ?? null;
      await q.query(`UPDATE outbox SET pending = $2::text[], delivered_at = CASE WHEN cardinality($2::text[]) = 0 THEN now() END,
          attempts = attempts + CASE WHEN $3::text IS NULL THEN 0 ELSE 1 END, last_error = coalesce($3, last_error) WHERE id = $1`,
        [e.id, left, err]);
      if (left.length) { out.failed++; if (err) out.errors.push(`#${e.id} ${err}`); } else out.delivered++;
      toRealestate ||= e.pending.includes('realestate') && e.kind === 'command';
    }
  });
  // a sale's follow-up in realestate may be news for Value Aqar (a commit the router did not make)
  if (toRealestate) await valueAqarChanged(dbs.realestate).catch(() => undefined);
  return out;
}

/** every database's undelivered events (the minute heartbeat) */
export async function drainAll(dbs: Dbs, deliverNotify: (q: Q, n: NotifyEvent) => Promise<unknown>) {
  const out: Partial<Record<Domain, DrainResult>> = {};
  for (const d of DOMAINS) out[d] = await drain(dbs, d, deliverNotify);
  return out;
}

/**
 * The minute heartbeat under the split: core's events always (core is awake: the beat reads it); another database's only
 * when a relay said it left something (or never reported back), else every few hours — never woken just to look.
 */
export const OUTBOX_LOOK_MINUTES = 6 * 60;
export const outboxJob = (d: Domain) => `outbox:${d}`;
export async function drainWaiting(dbs: Dbs, now: Date, deliverNotify: (q: Q, n: NotifyEvent) => Promise<unknown>) {
  if (!(await jobsInstalled(dbs.core))) return drainAll(dbs, deliverNotify);
  const out: Partial<Record<Domain, DrainResult>> = { core: await drain(dbs, 'core', deliverNotify) };
  for (const d of DOMAINS) {
    if (d === 'core' || !(await claimDue(dbs.core, outboxJob(d), now, OUTBOX_LOOK_MINUTES))) continue;
    const r = await drain(dbs, d, deliverNotify).catch((e): DrainResult => ({ delivered: 0, failed: 1, errors: [(e as Error).message] }));
    if (r.failed) await markDue(dbs.core, outboxJob(d));
    out[d] = r;
  }
  return out;
}

/** what is waiting, per database: count, oldest, events that already failed (with the last error) */
export async function outboxStatus(dbs: Dbs) {
  const out: Partial<Record<Domain, { pending: number; oldestSeconds: number | null; failing: number; lastError: string | null }>> = {};
  for (const d of DOMAINS) {
    const r = await dbs.of(d).query<{ pending: number; oldest: number | null; failing: number; last_error: string | null }>(`
      SELECT count(*)::int AS pending, extract(epoch FROM now() - min(created_at))::int AS oldest,
             count(*) FILTER (WHERE attempts > 0)::int AS failing,
             (SELECT last_error FROM outbox WHERE delivered_at IS NULL AND last_error IS NOT NULL ORDER BY id DESC LIMIT 1) AS last_error
        FROM outbox WHERE delivered_at IS NULL`);
    const x = r.rows[0];
    out[d] = { pending: x.pending, oldestSeconds: x.oldest, failing: x.failing, lastError: x.last_error };
  }
  return out;
}

/** compares every replica copy with its owner: row count and a checksum of the rows (same columns on both sides) */
export async function verifyReplicas(dbs: Dbs) {
  const out: { table: string; owner: Domain; copy: Domain; ownerRows: number; copyRows: number; same: boolean }[] = [];
  // the owner's side is compared as the copy must hold it: the redacted columns as their stand-ins
  const sum = async (db: Db, table: string, cols: string[], redact = false) => (await db.query<{ n: number; h: string }>(
    `SELECT count(*)::int AS n, md5(coalesce(string_agg(y::text, '|' ORDER BY y::text), '')) AS h FROM (SELECT ${cols.map((c) => {
      const r = redact ? REPLICA_REDACT[table]?.[c] : undefined;
      return r ? `${r} AS ${ident(c)}` : `x.${ident(c)}`;
    }).join(', ')} FROM ${ident(table)} x) y`)).rows[0];
  for (const table of REPLICA_ORDER) {
    const owner = REPLICA_OWNER.get(table)!; const src = dbs.of(owner);
    const s = await shape(src, src, table); if (!s) continue;
    for (const copy of DOMAINS) {
      if (copy === owner || dbs.sameDatabase(copy, owner)) continue;
      const dst = dbs.of(copy); const d = await shape(dst, dst, table);
      if (!d) { out.push({ table, owner, copy, ownerRows: (await sum(src, table, s.cols)).n, copyRows: 0, same: false }); continue; }
      const cols = d.cols.filter((c) => s.cols.includes(c));
      const [a, b] = [await sum(src, table, cols, true), await sum(dst, table, cols)];
      out.push({ table, owner, copy, ownerRows: a.n, copyRows: b.n, same: a.n === b.n && a.h === b.h });
    }
  }
  return out;
}

/** rebuilds one copy from its owner (all rows): the repair when verifyReplicas finds a difference */
export async function resyncReplica(dbs: Dbs, table: string, copy: Domain) {
  const owner = REPLICA_OWNER.get(table);
  if (!owner || owner === copy) throw new Error(`${table} has no copy in ${copy}`);
  await dbs.of(copy).tx(async (t) => {
    await t.query(`SELECT set_config('valunivo.replica_apply', 'on', true)`);
    await t.query(`SET CONSTRAINTS ALL DEFERRED`);
    await applyReplica(dbs, table, 'all', copy, t, 'upsert');
    await applyReplica(dbs, table, 'all', copy, t, 'delete');
  });
}

/**
 * Sets one of the 4 databases up for the split (after 123 is applied there): records which database it is, captures
 * the replicated tables it owns, and makes the copies of the others read-only (their business triggers are switched
 * off on the copy — they already ran in the owner). Idempotent. Never deletes data.
 */
export async function installSplitTriggers(db: Db, domain: Domain) {
  await db.query(`SELECT split_install_triggers($1, $2::jsonb)`, [domain, JSON.stringify(Object.fromEntries(REPLICA_OWNER))]);
}

/**
 * The same check, each database once per process and only before its first use (2026-12-15): a new instance used to check —
 * and wake — all four for a request that needs one.
 */
export type Ready = (d: Domain) => Promise<void>;
const relayReady = new WeakMap<Dbs, Ready>();
export function checkOnUse(dbs: Dbs, opts: { leastPrivilege?: boolean }): Ready {
  const done = new Map<Domain, Promise<void>>();
  const ready: Ready = (d) => {
    let p = done.get(d);
    if (!p) {
      p = checkIdentity(dbs, { ...opts, only: d }).catch((e) => { done.delete(d); throw e; });
      done.set(d, p);
    }
    return p;
  };
  if (!relayReady.has(dbs)) relayReady.set(dbs, ready);   // the relay (below) goes to these connections without the router
  return ready;
}
const ready = async (dbs: Dbs, d: Domain) => relayReady.get(dbs)?.(d);

/** refuses to start the split when a connection string points at the wrong database (or two domains at one) */
export async function checkIdentity(dbs: Dbs, opts: { leastPrivilege?: boolean; only?: Domain } = {}) {
  for (const d of opts.only ? [opts.only] : DOMAINS) {
    // which database this is, and how many tables it does NOT hold (absent: guarded by split_apply_layout) the
    // connecting role can still read — those would answer a misrouted SELECT with an empty result instead of an error
    const r = await dbs.of(d).query<{ domain: string; readable_absent: number }>(`
      SELECT (SELECT domain FROM split_identity) AS domain,
             (SELECT count(*) FROM pg_class c
               WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'
                 AND EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = c.oid AND t.tgname = 'aa_split_absent_guard')
                 AND has_table_privilege(current_user, c.oid, 'SELECT'))::int AS readable_absent`);
    const who = r.rows[0]?.domain;
    if (who !== d) throw new Error(`DATABASE_URL_${d.toUpperCase()} points at ${who ? `the ${who} database` : 'a database that is not set up for the split'}`);
    const readable = Number(r.rows[0]?.readable_absent ?? 0);
    if (opts.leastPrivilege !== false && readable > 0)
      throw new Error(`DATABASE_URL_${d.toUpperCase()}: its role can read ${readable} table(s) the ${d} database does not hold — connect as the runtime role (split_apply_layout revokes them)`);
  }
}
