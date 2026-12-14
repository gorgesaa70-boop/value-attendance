import { DOMAINS, TABLE_DOMAIN, IN_EVERY_DATABASE, type Domain } from '../db-domains.ts';
import { REPLICA_OWNER, PER_DATABASE } from './replicas.ts';
import { FILE_DOMAIN, fileDomain } from './file-domains.ts';

/**
 * Phase 3 of the 4-database split (plan «خطة تقسيم فاليو نيفو على 4 قواعد بيانات»): what lives in each database.
 *
 * Every database carries the SAME schema (a structural clone of today's single database, so every later migration of
 * db/migrations applies to all four unchanged). What differs is which tables hold rows there:
 *   own       — the tables of its domain (db-domains.ts): the only place they are written
 *   replica   — read-only copies of another domain's tables (replicas.ts), written only by the relay
 *   per-db    — bookkeeping every database keeps for itself (migrations, its own audit log and archive, outbox …)
 *   absent    — everything else: empty forever here, and a row trigger refuses any write (a swapped connection string
 *               can never put finance rows into the CRM database)
 *
 * The layout is handed to split_apply_layout() (db/proposed/split/000_split_layout.sql) as JSON. That function turns
 * every foreign key that would cross two databases into a recorded soft reference (split_soft_refs), so the row it
 * points to is checked by the API and by the daily orphan check instead of by PostgreSQL.
 */
export type Placement = 'own' | 'replica' | 'per-db' | 'absent';

// schema_migration_rollbacks (091) goes with schema_migrations: the ledger of rolled-back migrations of each database
const EVERY = new Set<string>([...IN_EVERY_DATABASE, ...PER_DATABASE, 'split_soft_refs', 'split_copy_log', 'split_placements', 'schema_migration_rollbacks',
  'file_backfill']);   // 124 (proposed): the R2 copy of a file still in PostgreSQL goes with its file record

export function placement(table: string, here: Domain): Placement {
  if (EVERY.has(table)) return 'per-db';
  const owner = REPLICA_OWNER.get(table);
  const d = TABLE_DOMAIN.get(table);
  if (d === here) return 'own';
  if (owner && owner !== here) return 'replica';
  return 'absent';
}

/** where a table lives in a database: anything but 'absent' holds rows there */
export const livesIn = (table: string, here: Domain) => placement(table, here) !== 'absent';

/** the JSON given to split_apply_layout(domain, layout) — the same for all 4 databases */
/**
 * The runtime role(s) the API connects with in production (docs/CLOUDFLARE_HYBRID_ARCHITECTURE.md §4: valunivo_app).
 * split_apply_layout revokes every privilege they have on a table the database does not hold, and the API refuses to
 * start the split when its own role can still read one (split/outbox.ts checkIdentity).
 */
export const RUNTIME_ROLES = ['valunivo_app'] as const;

export function layoutJson(): { tables: Record<string, Domain>; replicas: Record<string, Domain>; every: string[]; fileCategories: Record<string, Domain>; runtimeRoles: string[] } {
  return {
    runtimeRoles: [...RUNTIME_ROLES],
    fileCategories: Object.fromEntries(Object.entries(FILE_DOMAIN).sort(([a], [b]) => a.localeCompare(b))),
    tables: Object.fromEntries([...TABLE_DOMAIN].filter(([t]) => !EVERY.has(t)).sort(([a], [b]) => a.localeCompare(b))),
    replicas: Object.fromEntries([...REPLICA_OWNER].sort(([a], [b]) => a.localeCompare(b))),
    every: [...EVERY].sort(),
  };
}

/**
 * Bookkeeping tables whose rows are copied from the single database into ONE of the four (the copy tool):
 *   audit_log, form_counters → core (they were written by core's modules until now); action_otps (one-time codes) none;
 *   schema_migration_rollbacks → every database (it goes with each database's schema_migrations);
 *   archived_rows / archive_restores      → the database owning archived_rows.table_name (a restore puts a row back
 *                                           where its table lives);
 *   file_objects / file_purge_log         → the database of the file's category (file-domains.ts).
 * Never copied: schema_migrations (comes with the schema), the outbox / inbox / identity / soft refs (per database).
 */
export const PER_DB_COPY: Readonly<Record<string, 'core' | 'every' | 'by-archived-table' | 'by-file-category' | 'none'>> = {
  schema_migration_rollbacks: 'every',
  audit_log: 'core', form_counters: 'core', action_otps: 'none',
  archived_rows: 'by-archived-table', archive_restores: 'by-archived-table',
  file_objects: 'by-file-category', file_purge_log: 'by-file-category', file_backfill: 'by-file-category',
  schema_migrations: 'none', outbox: 'none', inbox_processed: 'none', split_identity: 'none', directory_employees: 'none',
  split_soft_refs: 'none', split_copy_log: 'none', split_placements: 'none',
};

/** where the rows of a per-database table go when copied (null: never copied) */
export function perDbTarget(table: string, archivedTable?: string, fileCategory?: string): Domain | null {
  const how = PER_DB_COPY[table] ?? 'none';
  if (how === 'by-file-category') return fileCategory ? fileDomain(fileCategory) : null;
  if (how === 'core' || how === 'every') return 'core';
  if (how === 'by-archived-table') return (archivedTable && TABLE_DOMAIN.get(archivedTable)) || 'core';
  return null;
}

/**
 * Per-database bigserial tables: each database numbers its own rows from a separate range, so the four never hand out
 * the same id (a reverse copy back into one database merges them by key without collisions). core keeps the single
 * database's numbering; crm / finance / realestate start at 1e15 · (1, 2, 3).
 */
export const PER_DB_SEQUENCES = ['audit_log_id_seq', 'archived_rows_id_seq'] as const;
export const SEQUENCE_OFFSET: Record<Domain, bigint> = { core: 0n, crm: 1_000_000_000_000_000n, finance: 2_000_000_000_000_000n, realestate: 3_000_000_000_000_000n };

export { DOMAINS };
