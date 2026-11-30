import type { Db } from './db.ts';
import { DOMAINS, type Domain } from './db-domains.ts';

/**
 * The 4 database connections (plan «خطة تقسيم فاليو نيفو», phase 0).
 *
 * Each domain reads its own variable — DATABASE_URL_CORE / _CRM / _FINANCE / _REALESTATE — and falls back to
 * DATABASE_URL. While SPLIT_ENABLED is false (this build: the queries that join tables of two domains are not yet
 * rewritten — phase 1) every domain uses the SAME database whatever the variables say: a variable set too early can
 * never send part of the writes to an empty database. One pool per distinct connection string.
 */
export const SPLIT_ENABLED = false;

export const URL_VARIABLE: Record<Domain, string> = {
  core: 'DATABASE_URL_CORE', crm: 'DATABASE_URL_CRM', finance: 'DATABASE_URL_FINANCE', realestate: 'DATABASE_URL_REALESTATE',
};

export interface Dbs {
  readonly core: Db; readonly crm: Db; readonly finance: Db; readonly realestate: Db;
  /** the connection of a domain */
  of(domain: Domain): Db;
  /** true when two domains share one database (always, until the split is enabled) */
  sameDatabase(a: Domain, b: Domain): boolean;
  end(): Promise<void>;
}

export interface ResolvedUrls {
  urls: Record<Domain, string>;
  /** domain variables that were set but not used because this build is single-database (for a startup log line) */
  ignored: string[];
}

/** which connection string each domain uses; throws when nothing is configured */
export function resolveDomainUrls(env: Record<string, string | undefined>, enabled = SPLIT_ENABLED): ResolvedUrls {
  const base = env.DATABASE_URL_CORE || env.DATABASE_URL;
  if (!base) throw new Error('DATABASE_URL is not set');
  const urls = {} as Record<Domain, string>;
  const ignored: string[] = [];
  for (const d of DOMAINS) {
    const own = env[URL_VARIABLE[d]];
    if (enabled) {
      urls[d] = own || base;
    } else {
      urls[d] = base;
      if (own && own !== base && d !== 'core') ignored.push(URL_VARIABLE[d]);
    }
  }
  if (enabled) {
    // all four or none: a half-configured split would read some domains from the old database and some from the new
    const set = DOMAINS.filter((d) => env[URL_VARIABLE[d]]);
    if (set.length && set.length !== DOMAINS.length)
      throw new Error(`split needs all of ${DOMAINS.map((d) => URL_VARIABLE[d]).join(', ')} or none; set: ${set.map((d) => URL_VARIABLE[d]).join(', ')}`);
  }
  return { urls, ignored };
}

/** one Db per distinct connection string; domains with the same string share it */
export function createDbs(urls: Record<Domain, string>, make: (url: string) => Db): Dbs {
  const byUrl = new Map<string, Db>();
  const of = {} as Record<Domain, Db>;
  for (const d of DOMAINS) {
    let db = byUrl.get(urls[d]);
    if (!db) { db = make(urls[d]); byUrl.set(urls[d], db); }
    of[d] = db;
  }
  return {
    ...of,
    of: (d) => of[d],
    sameDatabase: (a, b) => of[a] === of[b],
    end: async () => { await Promise.all([...byUrl.values()].map((db) => db.end())); },
  };
}

/** all four domains on one existing Db (tests, scripts, and every caller that still passes a single db) */
export function singleDbs(db: Db): Dbs {
  return createDbs({ core: 'one', crm: 'one', finance: 'one', realestate: 'one' }, () => db);
}
