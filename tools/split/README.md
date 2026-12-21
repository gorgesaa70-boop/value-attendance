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
| `prepare` | 122 (archive instead of delete), 123 (outbox), `db/proposed/split/000_split_layout.sql`, `db/proposed/split/<domain>/001_layout.sql` — each once, recorded in that database | targets |
| `copy` | every table a database holds (its own, its read-only copies, its share of the bookkeeping) filled from the source, **empty tables only**, parents first, one transaction per database; sequences follow (never backwards) | targets |
| `verify` | count + digest of every table against the source; every other table empty; sequences; soft references with no target row; no foreign key left between two databases | — |
| `verify-after-switch` | the same without the row comparison (the four have moved on) | — |
| `orphans` | the daily check of the soft references (former cross-database foreign keys) | — |
| `reverse-dry` | after the switch: what the four hold that the single database does not (new / changed / deleted rows), counted | — |
| `reverse` | writes those new and changed rows back into the single database (parents first, all four); deleted rows only listed, unless `--apply-deletes` (then 122 archives each one first; refused without the archive) | single database |
| `verify-reverse` | after `reverse`: every row the four own is in the single database, unchanged | — |
| `migrate-dry` | read-only: the migrations `migrate` would apply to each database | targets |
| `migrate` | the split's migration runner: `db/migrations` in each database, then its layout again | targets |

The same database given twice (e.g. one variable pasted in two places) is refused. pg_dump / psql must be at least the
server's major version (Neon: 18) — set `PG_DUMP` / `PSQL` / `PG_RESTORE` to their paths if the default ones are older.

## What each database holds

All four have the **same schema** (so every later migration applies to all of them). The layout
(`api/src/split/layout.ts`, written out per database in `db/proposed/split/<domain>/001_layout.sql`) places each table:

* **own** — written only here;
* **read-only copy** — of another database's table, written only by the relay (123);
* **its own bookkeeping** — migrations, audit log, archive, outbox; audit-log and archive ids come from a separate range
  per database (core continues today's numbering; crm / finance / realestate start at 1e15 · 1 / 2 / 3), so the four never
  hand out the same id and a reverse copy merges them without collisions;
* **absent** — another database's table: empty for ever, any write refused (`not_in_this_database`).

* **file records (R2, 091)** — `file_objects` / `file_purge_log` (and the proposed `file_backfill`, 124) exist in every
  database; each record lives in the database of its **category** (`api/src/split/file-domains.ts`: the category's
  table's database). The layout installs a guard (`aa_split_file_category`) that refuses any other category there, so
  091's triggers (link / release / protect) keep running in ONE transaction with the row they count.

Every database also holds `split_placements`: the ownership registry (own / replica / per-db / absent + owner) for every
table, written by the layout, readable by the runtime role.

**Runtime role.** The layout revokes every privilege on an *absent* table from `valunivo_app` (layout `runtimeRoles`), so
a query routed to the wrong database fails with `permission denied` instead of returning nothing; the API refuses to
start in split mode when its connection can read any absent table (`checkIdentity`). Production must therefore connect
as `valunivo_app`, not as the database owner, and the role must exist before `prepare` (re-run the layout otherwise).
`schema` gives the role production's table grants in each target (`db/roles/valunivo_app_least_privilege.sql`: SELECT,
INSERT, UPDATE; no UPDATE on `audit_log`; DELETE only on the API's list; sequences USAGE+SELECT) when the role exists
there, before `prepare` takes back the absent tables; the layout leaves it SELECT only on `split_placements` /
`split_identity` and nothing on `split_soft_refs` / `split_copy_log`. Create the role (NOLOGIN, no administrative
attribute) and give it CONNECT on the database and USAGE on `public` BEFORE `schema`.

**Pools.** One database: 10 connections (as before). Split: 5 per database by default (4 × 5 = 20 per instance);
`DB_POOL_MAX` overrides. A transaction never needs a second connection of its own database (tested with 1).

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

## Files still inside PostgreSQL → R2 (before the split; proposed 124)

`api/scripts/files-backfill.ts plan | copy | verify | switch-dry` on the single database (091 and 124 installed, R2
configured). `copy` stores each row's bytes through the normal path (R2 put, HEAD size + SHA-256, record `verified`) and
records the copy in `file_backfill`; the row is **not** touched. `verify` downloads every copy again and compares its
SHA-256 with the row's current bytes. `switch-dry` lists what an approved switch would link. Linking the rows and
clearing the PostgreSQL bytes is a separate step that does not exist yet and needs the owner's approval after a clean
`verify`. Bytes that are not an image or a PDF (e.g. old .doc/.docx) stay in PostgreSQL and are reported.

## Order of the real run (each step needs the owner's approval)

1. Neon branches: one of `valunivo-attendance-eu` (the source copy) and an empty database in each of the three other projects
   (core can be a second database in the attendance project's branch).
2. `schema` → `prepare` → `copy` → `verify` (must say `ok: true`).
3. Vercel Preview with the four `DATABASE_URL_*` and the split switched on; the whole test plan.
4. Switch drill: `reverse-dry`, `reverse`, `verify-reverse` on the branches.
5. Only then the real switch in a maintenance window (see the plan).
