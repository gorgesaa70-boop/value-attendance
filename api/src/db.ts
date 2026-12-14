import pg from 'pg';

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

export function createDb(connectionString: string, max = 10): Db {
  const pool = new pg.Pool({ connectionString, max, idleTimeoutMillis: 10_000 });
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
