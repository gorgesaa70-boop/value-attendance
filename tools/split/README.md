# tools/split — building the 4 databases (phase 3 of «خطة تقسيم فاليو نيفو على 4 قواعد بيانات»)

Nothing here runs against Neon without the owner's approval. First run: on Neon **branches** (copies), never on
production. Every mode that writes asks for `SPLIT_CONFIRM=yes`; `reverse` (writes into the single database) also for
`SPLIT_CONFIRM_REVERSE=yes`. Reports are aggregate figures only (tables, row counts, digests) — never a row.

```
cd api
export SPLIT_SOURCE_URL=…            # the single database (a Neon branch of valunivo-attendance-eu while testing)
export SPLIT_URL_CORE=… SPLIT_URL_CRM=… SPLIT_URL_FINANCE=… SPLIT_URL_REALESTATE=…   # owner / migration role
npx tsx ../tools/split/split.mts <mode>
```

| mode | what it does | writes |
| --- | --- | --- |
| `schema` | each **empty** target gets a structural clone of the source (`pg_dump --schema-only`, no owners, no grants) and the source's `schema_migrations` rows | targets |
| `prepare` | 107 (archive instead of delete), 108 (outbox), `db/proposed/split/000_split_layout.sql`, `db/proposed/split/<domain>/001_layout.sql` — each once, recorded in that database | targets |
| `copy` | every table a database holds (its own, its read-only copies, its share of the bookkeeping) filled from the source, **empty tables only**, parents first, one transaction per database; sequences follow (never backwards) | targets |
| `verify` | count + digest of every table against the source; every other table empty; sequences; soft references with no target row; no foreign key left between two databases | — |
| `verify-after-switch` | the same without the row comparison (the four have moved on) | — |
| `orphans` | the daily check of the soft references (former cross-database foreign keys) | — |
| `reverse-dry` | after the switch: what the four hold that the single database does not (new / changed / deleted rows), counted | — |
| `reverse` | writes those new and changed rows back into the single database (parents first, all four); deleted rows only listed, unless `--apply-deletes` (then 107 archives each one first; refused without the archive) | single database |
| `verify-reverse` | after `reverse`: every row the four own is in the single database, unchanged | — |
| `migrate` | the split's migration runner: `db/migrations` in each database, then its layout again | targets |

The same database given twice (e.g. one variable pasted in two places) is refused. pg_dump / psql must be at least the
server's major version (Neon: 18) — set `PG_DUMP` / `PSQL` / `PG_RESTORE` to their paths if the default ones are older.

## What each database holds

All four have the **same schema** (so every later migration applies to all of them). The layout
(`api/src/split/layout.ts`, written out per database in `db/proposed/split/<domain>/001_layout.sql`) places each table:

* **own** — written only here;
* **read-only copy** — of another database's table, written only by the relay (108);
* **its own bookkeeping** — migrations, audit log, archive, outbox; audit-log and archive ids come from a separate range
  per database (core continues today's numbering; crm / finance / realestate start at 1e15 · 1 / 2 / 3), so the four never
  hand out the same id and a reverse copy merges them without collisions;
* **absent** — another database's table: empty for ever, any write refused (`not_in_this_database`).

A foreign key that would point into another database (e.g. `ex_units.lead_id → leads`) is removed as a constraint and kept
in `split_soft_refs` with its full definition: the API checks the row before writing and `orphans` finds any left.

## Backups — `backup.mts` (daily, `.github/workflows/db-backup-r2.yml`)

`pg_dump` of each configured database → AES-256-GCM (`BACKUP_ENCRYPTION_KEY`) → R2 `backups/<database>/<yyyy>/<mm>/<time>-dump`
plus a manifest; written only if the name is free, read back and checked. Nothing deletes or replaces a backup.
To open one: `node tools/split/backup-open.mjs <downloaded> out.dump`, then `pg_restore --no-owner --dbname <EMPTY db> out.dump`.

## The drill on GitHub — `.github/workflows/db-split-drill.yml`

`selftest` runs the whole sequence and every guard on throwaway databases (`tools/split/drill-selftest.sh`, PostgreSQL 18)
on every change to the tool. `neon` runs the modes you ask for (workflow input, or the first line of
`.github/split-drill.trigger`) against the Neon branches whose connection strings are in the environment `split-drill`;
never `reverse`. `prepare` refuses any database that is not a fresh, empty clone — checked on all four before anything is
installed — so a connection string pointing at production by mistake changes nothing.

## Order of the real run (each step needs the owner's approval)

1. Neon branches: one of `valunivo-attendance-eu` (the source copy) and an empty database in each of the three other projects
   (core can be a second database in the attendance project's branch).
2. `schema` → `prepare` → `copy` → `verify` (must say `ok: true`).
3. Vercel Preview with the four `DATABASE_URL_*` and the split switched on; the whole test plan.
4. Switch drill: `reverse-dry`, `reverse`, `verify-reverse` on the branches.
5. Only then the real switch in a maintenance window (see the plan).
