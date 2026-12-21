import type { Db } from './db.ts';
import type { Dbs } from './db-split.ts';
import type { Clock } from './lib/time.ts';
import type { Router } from './http/router.ts';

/**
 * db   — the statement router (db-router.ts): sends each statement to the database that owns its tables;
 *        in the single-database build it is simply the one database
 * dbs  — the 4 domain connections (db-split.ts). Until the split is enabled all four are the same database as db.
 */
export interface Ctx { db: Db; dbs: Dbs; clock: Clock }
/** what callers pass to buildRouter: dbs is optional (absent → all four domains on db) */
export type CtxInput = Omit<Ctx, 'dbs'> & { dbs?: Dbs };
export type Module = (r: Router, ctx: Ctx) => void;

export const ok = (json: unknown, status = 200) => ({ status, json });
