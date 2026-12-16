import type { Db, Q } from './db.ts';
import type { Dbs } from './db-split.ts';
import { TABLE_DOMAIN, type Domain } from './db-domains.ts';
import { markSplit, WRITES_OUTBOX, drain, checkOnUse, outboxJob, OUTBOX_LOOK_MINUTES, type NotifyEvent } from './split/outbox.ts';
import { currentJob, jobsInstalled, markDue, settleDue } from './split/jobs.ts';
import { ringBeat, ringPartners, valueAqarChanged } from './lib/bell.ts';

/**
 * Statement router for the 4 databases (plan phase 1). Every module keeps calling ctx.db; the router sends each
 * statement to the database that owns its tables.
 *
 * Safety rules (split mode):
 *   - a statement whose tables belong to two databases is REFUSED (CrossDatabaseError) — never sent anywhere;
 *   - a transaction runs on ONE database; a statement for a second database inside it is REFUSED and the whole
 *     transaction rolls back — nothing is half written;
 *   - reads of the replicated tables (REPLICA_OWNER: a read-only copy in every database, synced from the owner)
 *     run where the transaction already is; WRITES to them always go to the owner database;
 *   - per-database tables (audit_log, archive, outbox …) are written in the database the transaction runs on.
 * A statement sent to the wrong database fails loudly ("relation does not exist"): each database holds only its
 * own tables and the replicas, so a mistake can never write into another domain's data.
 * Single-database mode (today): everything goes to core, unchanged.
 */
export { REPLICA_OWNER, REPLICATED, PER_DATABASE } from './split/replicas.ts';
import { REPLICA_OWNER, REPLICATED, PER_DATABASE, REPLICA_REDACT } from './split/replicas.ts';

export class CrossDatabaseError extends Error {
  constructor(public domains: Domain[], public sql: string) {
    super(`statement spans ${domains.join(' + ')} — split it per database: ${sql.replace(/\s+/g, ' ').slice(0, 160)}`);
  }
}

const REF = /\b(from|join|into|update|table|truncate|using)\s+(?:only\s+)?(?:"?public"?\.)?"?([a-z_][a-z0-9_]*)"?/gi;
/**
 * The other tables of a FROM / USING list: `FROM a x, b y` names b too (REF sees only the first). Each later item is
 * `, [ONLY] [public.]name [[AS] alias]`; a sub-select or a function after a comma is not a table.
 */
const LIST = /\b(?:from|using)\s+((?:(?:only\s+)?(?:"?public"?\.)?"?[a-z_][a-z0-9_]*"?(?:\s+(?:as\s+)?(?!where\b|join\b|left\b|right\b|inner\b|full\b|cross\b|on\b|order\b|group\b|limit\b|for\b|returning\b|set\b)[a-z_][a-z0-9_]*)?\s*,\s*)+(?:only\s+)?(?:"?public"?\.)?"?[a-z_][a-z0-9_]*"?)/gi;

/** every table name a statement mentions, with the keyword that introduced it */
export function tableRefs(sql: string): { kw: string; table: string }[] {
  const out: { kw: string; table: string }[] = [];
  const text = sql.replace(/--[^\n]*/g, ' ').replace(/'(?:[^']|'')*'/g, "''");   // comments and string literals name no table
  let m: RegExpExecArray | null; REF.lastIndex = 0;
  while ((m = REF.exec(text))) out.push({ kw: m[1].toLowerCase(), table: m[2].toLowerCase() });
  LIST.lastIndex = 0;
  while ((m = LIST.exec(text))) {
    for (const item of m[1].split(',').slice(1)) {
      const t = /^\s*(?:only\s+)?(?:"?public"?\.)?"?([a-z_][a-z0-9_]*)"?/i.exec(item);
      if (t) out.push({ kw: 'from', table: t[1].toLowerCase() });
    }
  }
  return out;
}
/** a write to what the crm jobs' deadlines are made of (leads.ts nextLeadsDue) */
const DEADLINES = /\b(?:into|update|from)\s+(?:only\s+)?(?:"?public"?\.)?"?(leads|lead_stages|tasks)\b/i;
const WRITE = /^\s*(?:with\b[\s\S]*?\)\s*)?(insert|update|delete|truncate|merge)\b/i;

/** a statement that takes a lock held until the end of the transaction */
export const LOCKS = /\bfor\s+(update|share|no\s+key\s+update|key\s+share)\b|pg_advisory_xact_lock/i;

/** a statement on a per-database table (action_otps, form_counters, archive …): its rows are those of the database the
 *  transaction is on — read or written before the transaction knows its database, they would be core's */
export const PER_DB_REF = /\b(from|join|into|update)\s+(?:public\.)?(action_otps|form_counters|archived_rows|archive_restores|outbox|inbox_processed|file_objects|file_purge_log|file_backfill)\b/i;

export interface Routed {
  domains: Domain[]; floating: boolean; writesReplica: boolean;
  /** the owners of the replicated tables the statement reads (a read on its own goes there: fresh, and unredacted) */
  owners: Domain[];
  /** the owners of those of them whose copies hold stand-ins for secrets (split/replicas.ts REPLICA_REDACT) */
  secretOwners: Domain[];
}

/** which databases a statement needs: floating = only replicated / per-database tables (runs anywhere) */
export function route(sql: string): Routed {
  const own = new Set<Domain>(); const owners = new Set<Domain>(); const secretOwners = new Set<Domain>(); let floating = true; let writesReplica = false;
  const writing = WRITE.test(sql);
  // the table a DELETE removes rows from (a FROM inside its sub-selects only reads)
  const delTarget = /^\s*(?:with\b[\s\S]*?\)\s*)?delete\s+from\s+(?:only\s+)?(?:"?public"?\.)?"?([a-z_][a-z0-9_]*)/i.exec(sql)?.[1]?.toLowerCase();
  for (const { kw, table: t } of tableRefs(sql)) {
    const d = TABLE_DOMAIN.get(t);
    if (!d && !PER_DATABASE.has(t)) continue;
    if (PER_DATABASE.has(t)) continue;
    if (REPLICATED.has(t)) {
      owners.add(REPLICA_OWNER.get(t)!);
      if (REPLICA_REDACT[t]) secretOwners.add(REPLICA_OWNER.get(t)!);
      if (writing && (kw === 'into' || kw === 'update' || kw === 'truncate' || (kw === 'from' && t === delTarget))) {
        writesReplica = true; own.add(REPLICA_OWNER.get(t)!); floating = false;
      }
      continue;
    }
    own.add(d!); floating = false;
  }
  return { domains: [...own].sort() as Domain[], floating, writesReplica, owners: [...owners].sort() as Domain[], secretOwners: [...secretOwners].sort() as Domain[] };
}

export interface RouterOptions {
  /** delivers the outbox right after a commit that wrote an event (default: the relay of split/outbox.ts) */
  afterCommit?: (domain: Domain) => Promise<void>;
  /** checks once, before the first statement, that each connection string points at its own database (default: on) */
  checkIdentity?: boolean;
  /** refuse to start when a connection's role can read a table its database does not hold (default: on) */
  leastPrivilege?: boolean;
}

/** the default relay: delivers the events of `domain`; a failure never fails the request (the heartbeat retries) */
export function relayAfterCommit(dbs: Dbs) {
  const deliver = async (q: Q, n: NotifyEvent) => (await import('./modules/notify.ts')).notify(q, n);
  return async (domain: Domain) => {
    // said to core first, so the heartbeat knows where to look if this instance ends before the delivery does
    const told = domain !== 'core' && await jobsInstalled(dbs.core).then((y) => y && markDue(dbs.core, outboxJob(domain)).then(() => true)).catch(() => false);
    try {
      const r = await drain(dbs, domain, deliver);
      if (told && !r.failed) await settleDue(dbs.core, outboxJob(domain), new Date(Date.now() + OUTBOX_LOOK_MINUTES * 60_000)).catch(() => undefined);
      if (r.failed) await ringBeat();   // still due: the heartbeat tries again at its next beat
      if (r.errors.length) console.error({ outbox: domain, failed: r.failed, errors: r.errors.slice(0, 3) });
    } catch (e) { console.error({ outbox: domain, error: (e as Error).message }); }
  };
}

export function createRouterDb(dbs: Dbs, split: boolean, opts: RouterOptions = {}): Db {
  if (!split) return dbs.core;
  const afterCommit = opts.afterCommit ?? relayAfterCommit(dbs);
  const ready = opts.checkIdentity === false ? async () => {} : checkOnUse(dbs, { leastPrivilege: opts.leastPrivilege });
  /** after a commit that changed something: the crm jobs look again at the next beat (only a change to what they read:
   *  the leads, their stages, the tasks — a marketing company's own bookkeeping is not one); Value Aqar hears of a new change */
  const changed = async (d: Domain, deadlines: boolean) => {
    try {
      if (d === 'crm' && deadlines && currentJob() !== 'crm' && await jobsInstalled(dbs.core)
        && await markDue(dbs.core, 'crm')) await Promise.all([ringBeat(), ringPartners()]);
      if (d === 'realestate') await valueAqarChanged(dbs.realestate);
    } catch (e) { console.error({ changed: d, error: (e as Error).message }); }   // the safety look finds it
  };
  /** a statement that leaves an event in the outbox of its database: a replicated row written, or notify() */
  const emits = (t: string, r: Routed) => r.writesReplica || WRITES_OUTBOX.test(t);
  const pick = (sql: string, current?: Domain): Domain => {
    const r = route(sql);
    if (r.domains.length > 1) throw new CrossDatabaseError(r.domains, sql);
    if (r.domains[0]) return r.domains[0];
    // a statement on its own that reads only copied tables reads them at their owner: the copies may lag the relay and
    // hold stand-ins for the owner's secrets (password hashes, tokens — split/replicas.ts REPLICA_REDACT). A statement
    // on a per-database table (OTPs, counters, archive) stays on core, as before.
    // (several owners: the one whose secrets the statement may need — every database holds a copy of the others' tables)
    const at = r.secretOwners.length === 1 ? r.secretOwners[0] : r.secretOwners.length === 0 && r.owners.length === 1 ? r.owners[0] : null;
    if (!current && at && !PER_DB_REF.test(sql)) return at;
    return current ?? 'core';
  };
  const on = (d: Domain): Q => ({ query: async (t: string, v?: unknown[]) => { await ready(d); return dbs.of(d).query(t, v); } }) as Q;
  const router: Db = markSplit({
    query: async (t: string, v?: unknown[]) => {
      const d = pick(t); await ready(d);
      const out = await dbs.of(d).query(t, v);
      if (emits(t, route(t))) await afterCommit(d);
      if (WRITE.test(t)) await changed(d, DEADLINES.test(t));
      return out;
    },
    async tx(fn) {
      // the transaction starts on core and moves to the first domain it needs, as long as it has only READ so far
      let domain: Domain | null = null; let wrote = false; let deadlines = false; let locked = false; let emitted = false;
      let open: { d: Domain; q: Q; done: (ok: boolean) => Promise<void> } | null = null;
      const begin = async (d: Domain) => {
        await ready(d);
        let release!: (ok: boolean) => void; let opened!: (q: Q) => void;
        const qReady = new Promise<Q>((res) => { opened = res; });
        const finished = dbs.of(d).tx((q) => { opened(q); return new Promise<void>((res, rej) => { release = (ok) => (ok ? res() : rej(new Error('rollback'))); }); });
        const q = await qReady;
        open = { d, q, done: async (ok) => { release(ok); await finished.catch((e) => { if (ok) throw e; }); } };
      };
      const place = async (need: Domain | undefined, t: string) => {
          if (!open) { await begin(need ?? 'core'); domain = need ?? null; }
          else if (need && domain === null && need !== open.d) {
            // a write — or a lock (FOR UPDATE, an advisory lock) — on the first database would be lost by moving
            if (wrote || locked) throw new CrossDatabaseError([open.d, need], t);
            await open.done(true);            // only reads so far: nothing to keep atomic
            await begin(need); domain = need;
          } else if (need && need !== open.d) {
            throw new CrossDatabaseError([open.d, need], t);
          } else if (need && domain === null) domain = need;
      };
      const q: Q = markSplit({
        async query(t: string, v?: unknown[]) {
          const r = route(t);
          if (r.domains.length > 1) throw new CrossDatabaseError(r.domains, t);
          await place(r.domains[0], t);
          if (WRITE.test(t)) { wrote = true; if (DEADLINES.test(t)) deadlines = true; }
          if (LOCKS.test(t) || (!r.domains.length && PER_DB_REF.test(t))) locked = true;
          if (emits(t, r)) emitted = true;
          return open!.q.query(t, v);
        },
      } as Q, { domain: () => domain, side: (): Q => router, on, pin: (d: Domain) => place(d, `pin ${d}`) });
      let committed: Domain | null = null;
      try {
        const out = await fn(q);
        if (open) { const o = open as { d: Domain; done: (ok: boolean) => Promise<void> }; await o.done(true); committed = o.d; }
        if (emitted && committed) await afterCommit(committed);
        if (wrote && committed) await changed(committed, deadlines);
        return out;
      } catch (e) {
        if (open && !committed) await (open as { done: (ok: boolean) => Promise<void> }).done(false).catch(() => {});
        throw e;
      }
    },
    end: () => dbs.end(),
  } as Db, { domain: () => null, side: (): Q => router, on, pin: async () => {} });
  return router;
}
