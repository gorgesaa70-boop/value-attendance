import type { Db, Q } from './db.ts';
import type { Dbs } from './db-split.ts';
import { TABLE_DOMAIN, type Domain } from './db-domains.ts';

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
/**
 * Read-only copies kept in every database, synced from the owner database through the outbox:
 *   identity from core (employees, teams, roles, permissions, settings) and the project / unit catalogue from
 *   realestate (commission_projects, developers, ex_units, brokerage_deals) — read everywhere, written only by the owner.
 */
export const REPLICA_OWNER: ReadonlyMap<string, Domain> = new Map<string, Domain>([
  ...['employees', 'teams', 'departments', 'roles', 'permissions', 'role_permissions', 'employee_permissions', 'company_settings']
    .map((t) => [t, 'core'] as [string, Domain]),
  ...['commission_projects', 'developers', 'ex_units', 'brokerage_deals'].map((t) => [t, 'realestate'] as [string, Domain]),
]);
export const REPLICATED = new Set(REPLICA_OWNER.keys());
export const PER_DATABASE = new Set(['audit_log', 'schema_migrations', 'archived_rows', 'archive_restores', 'outbox',
  'inbox_processed', 'action_otps', 'form_counters']);

export class CrossDatabaseError extends Error {
  constructor(public domains: Domain[], public sql: string) {
    super(`statement spans ${domains.join(' + ')} — split it per database: ${sql.replace(/\s+/g, ' ').slice(0, 160)}`);
  }
}

const REF = /\b(from|join|into|update|table|truncate)\s+(?:only\s+)?(?:public\.)?([a-z_][a-z0-9_]*)/gi;
const WRITE = /^\s*(?:with\b[\s\S]*?\)\s*)?(insert|update|delete|truncate|merge)\b/i;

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

export function createRouterDb(dbs: Dbs, split: boolean): Db {
  if (!split) return dbs.core;
  const pick = (sql: string, current?: Domain): Domain => {
    const r = route(sql);
    if (r.domains.length > 1) throw new CrossDatabaseError(r.domains, sql);
    return r.domains[0] ?? current ?? 'core';
  };
  return {
    query: async (t, v) => dbs.of(pick(t)).query(t, v),
    async tx(fn) {
      // the transaction starts on core and moves to the first domain it needs, as long as it has only READ so far
      let domain: Domain | null = null; let wrote = false;
      let open: { d: Domain; q: Q; done: (ok: boolean) => Promise<void> } | null = null;
      const begin = async (d: Domain) => {
        let release!: (ok: boolean) => void; let ready!: (q: Q) => void;
        const qReady = new Promise<Q>((res) => { ready = res; });
        const finished = dbs.of(d).tx((q) => { ready(q); return new Promise<void>((res, rej) => { release = (ok) => (ok ? res() : rej(new Error('rollback'))); }); });
        const q = await qReady;
        open = { d, q, done: async (ok) => { release(ok); await finished.catch((e) => { if (ok) throw e; }); } };
      };
      const q: Q = {
        async query(t, v) {
          const r = route(t);
          if (r.domains.length > 1) throw new CrossDatabaseError(r.domains, t);
          const need = r.domains[0];
          if (!open) { await begin(need ?? 'core'); domain = need ?? null; }
          else if (need && domain === null && need !== open.d) {
            if (wrote) throw new CrossDatabaseError([open.d, need], t);
            await open.done(true);            // only reads so far: nothing to keep atomic
            await begin(need); domain = need;
          } else if (need && need !== open.d) {
            throw new CrossDatabaseError([open.d, need], t);
          } else if (need && domain === null) domain = need;
          if (WRITE.test(t)) wrote = true;
          return open!.q.query(t, v);
        },
      };
      try {
        const out = await fn(q);
        if (open) await (open as { done: (ok: boolean) => Promise<void> }).done(true);
        return out;
      } catch (e) {
        if (open) await (open as { done: (ok: boolean) => Promise<void> }).done(false).catch(() => {});
        throw e;
      }
    },
    end: () => dbs.end(),
  };
}
