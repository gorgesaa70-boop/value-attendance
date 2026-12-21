import pg from 'pg';
import { SUPABASE_CA } from './lib/supabase-ca.ts';

// numeric -> JS number (all our numerics are small money/score values), date -> 'YYYY-MM-DD' string.
pg.types.setTypeParser(1700, (v) => Number(v));
pg.types.setTypeParser(20, (v) => Number(v));
pg.types.setTypeParser(1082, (v) => v);

export interface Q {
  query<R = any>(text: string, values?: unknown[]): Promise<{ rows: R[]; rowCount: number | null }>;
}

export interface Db extends Q {
  tx<T>(fn: (q: Q) => Promise<T>): Promise<T>;
  end(): Promise<void>;
}

/**
 * How a connection string is handed to pg. Supabase (*.supabase.com / *.supabase.co): always TLS, checked against its own
 * root certificate; the URL's ssl* parameters are dropped because pg lets them override the `ssl` option. Any other
 * host (Neon, local) is passed on untouched.
 */
export function connectionOptions(connectionString: string): { connectionString: string; ssl?: { ca: string; rejectUnauthorized: true } } {
  let u: URL;
  try { u = new URL(connectionString); } catch { return { connectionString }; }
  if (!/\.supabase\.(com|co)$/.test(u.hostname)) return { connectionString };
  for (const k of ['ssl', 'sslmode', 'sslrootcert', 'sslcert', 'sslkey', 'uselibpqcompat']) u.searchParams.delete(k);
  return { connectionString: u.toString(), ssl: { ca: SUPABASE_CA, rejectUnauthorized: true } };
}

export function createDb(connectionString: string, max = 10): Db {
  const pool = new pg.Pool({ ...connectionOptions(connectionString), max, idleTimeoutMillis: 10_000 });
  pool.on('error', () => { /* idle client errors are surfaced on next query */ });
  return {
    query: (t, v) => pool.query(t, v),
    async tx(fn) {
      const c = await pool.connect();
      // pg-pool takes its own error listener off a client while it is checked out: a connection dropped between two
      // statements of a transaction (server restart, failover, a Neon compute suspended, the network) would otherwise
      // emit an 'error' nobody listens to — an uncaught exception that ends the process. The broken client is destroyed
      // on release instead of going back to the pool.
      let broken: Error | undefined;
      const onError = (e: Error) => { broken = e; };
      c.on('error', onError);
      try {
        await c.query('BEGIN');
        const out = await fn(c);
        await c.query('COMMIT');
        return out;
      } catch (e) {
        await c.query('ROLLBACK').catch((r: Error) => { broken ??= r; });
        throw e;
      } finally {
        c.removeListener('error', onError);
        c.release(broken);
      }
    },
    end: () => pool.end(),
  };
}

export async function one<R = any>(q: Q, text: string, values?: unknown[]): Promise<R | undefined> {
  const r = await q.query<R>(text, values);
  return r.rows[0];
}

/**
 * Whether a migration's table / column exists — read from pg_catalog. Never information_schema: it lists only what the
 * role may touch, and under the 4-database split the runtime role has no privilege on a table another database owns,
 * so «is 112 installed?» answered from core said no (2026-12-14: Value Aqar's incoming listings, Meta's ad account).
 */
export async function hasColumn(q: Q, table: string, column: string): Promise<boolean> {
  return !!(await one(q, `SELECT 1 AS ok FROM pg_attribute WHERE attrelid = to_regclass($1) AND attname = $2 AND attnum > 0 AND NOT attisdropped`,
    [`public.${table}`, column]));
}
export async function hasTable(q: Q, table: string): Promise<boolean> {
  return !!(await one(q, `SELECT to_regclass($1) IS NOT NULL AS ok`, [`public.${table}`]))?.ok;
}
