import type { Db, Q } from './db.ts';
import type { Dbs } from './db-split.ts';
import { TABLE_DOMAIN, type Domain } from './db-domains.ts';
import { markSplit, WRITES_OUTBOX, drain, checkIdentity, type NotifyEvent } from './split/outbox.ts';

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
import { REPLICA_OWNER, REPLICATED, PER_DATABASE } from './split/replicas.ts';

export class CrossDatabaseError extends Error {
  constructor(public domains: Domain[], public sql: string) {
    super(`statement spans ${domains.join(' + ')} — split it per database: ${sql.replace(/\s+/g, ' ').slice(0, 160)}`);
  }
}

const REF = /\b(from|join|into|update|table|truncate)\s+(?:only\s+)?(?:public\.)?([a-z_][a-z0-9_]*)/gi;
const WRITE = /^\s*(?:with\b[\s\S]*?\)\s*)?(insert|update|delete|truncate|merge)\b/i;

/** a statement that takes a lock held until the end of the transaction */
export const LOCKS = /\bfor\s+(update|share|no\s+key\s+update|key\s+share)\b|pg_advisory_xact_lock/i;

/** a statement on a per-database table (action_otps, form_counters, archive …): its rows are those of the database the
 *  transaction is on — read or written before the transaction knows its database, they would be core's */
export const PER_DB_REF = /\b(from|join|into|update)\s+(?:public\.)?(action_otps|form_counters|archived_rows|archive_restores|outbox|inbox_processed)\b/i;

export interface Routed { domains: Domain[]; floating: boolean; writesReplica: boolean }

/** which databases a statement needs: floating = only replicated / per-database tables (runs anywhere) */
export function route(sql: string): Routed {
  const own = new Set<Domain>(); let floating = true; let writesReplica = false;
  const writing = WRITE.test(sql);
  let m: RegExpExecArray | null; REF.lastIndex = 0;
  while ((m = REF.exec(sql))) {
    const kw = m[1].toLowerCase(); const t = m[2].toLowerCase();
    const d = TABLE_DOMAIN.get(t);
    if (!d && !PER_DATABASE.has(t)) continue;
    if (PER_DATABASE.has(t)) continue;
    if (REPLICATED.has(t)) {
      if (writing && (kw === 'into' || kw === 'update' || kw === 'truncate' || (kw === 'from' && /^\s*delete/i.test(sql)))) {
        writesReplica = true; own.add(REPLICA_OWNER.get(t)!); floating = false;
      }
      continue;
    }
    own.add(d!); floating = false;
  }
  return { domains: [...own].sort() as Domain[], floating, writesReplica };
}

export interface RouterOptions {
  /** delivers the outbox right after a commit that wrote an event (default: the relay of split/outbox.ts) */
  afterCommit?: (domain: Domain) => Promise<void>;
  /** checks once, before the first statement, that each connection string points at its own database (default: on) */
  checkIdentity?: boolean;
}

/** the default relay: delivers the events of `domain`; a failure never fails the request (the heartbeat retries) */
export function relayAfterCommit(dbs: Dbs) {
  const deliver = async (q: Q, n: NotifyEvent) => (await import('./modules/notify.ts')).notify(q, n);
  return async (domain: Domain) => {
    try {
      const r = await drain(dbs, domain, deliver);
      if (r.errors.length) console.error({ outbox: domain, failed: r.failed, errors: r.errors.slice(0, 3) });
    } catch (e) { console.error({ outbox: domain, error: (e as Error).message }); }
  };
}

export function createRouterDb(dbs: Dbs, split: boolean, opts: RouterOptions = {}): Db {
  if (!split) return dbs.core;
  const afterCommit = opts.afterCommit ?? relayAfterCommit(dbs);
  let identity: Promise<void> | null = opts.checkIdentity === false ? Promise.resolve() : null;
  const ready = () => (identity ??= checkIdentity(dbs).catch((e) => { identity = null; throw e; }));
  /** a statement that leaves an event in the outbox of its database: a replicated row written, or notify() */
  const emits = (t: string, r: Routed) => r.writesReplica || WRITES_OUTBOX.test(t);
  const pick = (sql: string, current?: Domain): Domain => {
    const r = route(sql);
    if (r.domains.length > 1) throw new CrossDatabaseError(r.domains, sql);
    return r.domains[0] ?? current ?? 'core';
  };
  const router: Db = markSplit({
    query: async (t: string, v?: unknown[]) => {
      await ready();
      const d = pick(t); const out = await dbs.of(d).query(t, v);
      if (emits(t, route(t))) await afterCommit(d);
      return out;
    },
    async tx(fn) {
      await ready();
      // the transaction starts on core and moves to the first domain it needs, as long as it has only READ so far
      let domain: Domain | null = null; let wrote = false; let locked = false; let emitted = false;
      let open: { d: Domain; q: Q; done: (ok: boolean) => Promise<void> } | null = null;
      const begin = async (d: Domain) => {
        let release!: (ok: boolean) => void; let ready!: (q: Q) => void;
        const qReady = new Promise<Q>((res) => { ready = res; });
        const finished = dbs.of(d).tx((q) => { ready(q); return new Promise<void>((res, rej) => { release = (ok) => (ok ? res() : rej(new Error('rollback'))); }); });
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
          if (WRITE.test(t)) wrote = true;
          if (LOCKS.test(t) || (!r.domains.length && PER_DB_REF.test(t))) locked = true;
          if (emits(t, r)) emitted = true;
          return open!.q.query(t, v);
        },
      } as Q, { domain: () => domain, side: (): Q => router, on: (d: Domain): Q => dbs.of(d), pin: (d: Domain) => place(d, `pin ${d}`) });
      let committed: Domain | null = null;
      try {
        const out = await fn(q);
        if (open) { const o = open as { d: Domain; done: (ok: boolean) => Promise<void> }; await o.done(true); committed = o.d; }
        if (emitted && committed) await afterCommit(committed);
        return out;
      } catch (e) {
        if (open && !committed) await (open as { done: (ok: boolean) => Promise<void> }).done(false).catch(() => {});
        throw e;
      }
    },
    end: () => dbs.end(),
  } as Db, { domain: () => null, side: (): Q => router, on: (d: Domain): Q => dbs.of(d), pin: async () => {} });
  return router;
}
