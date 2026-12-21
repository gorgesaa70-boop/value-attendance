#!/usr/bin/env bash
# The phase-4 drill on THROWAWAY databases (no business database is reachable from here): a source built like
# production (db/migrations + what production applied from db/proposed + demo data), four empty targets, then every
# step of tools/split in order, each checked. Run from api/ with ADMIN_URL = an admin connection to a local server.
# Used by .github/workflows/db-split-drill.yml (and runnable on any machine with PostgreSQL).
set -euo pipefail
: "${ADMIN_URL:?ADMIN_URL (admin connection to a throwaway PostgreSQL) is required}"
PSQL_BIN="${PSQL:-psql}"
base="${ADMIN_URL%/*}"
db() { "$PSQL_BIN" --no-psqlrc -qAt -v ON_ERROR_STOP=1 --dbname "$ADMIN_URL" -c "$1"; }
for n in drill_src drill_core drill_crm drill_finance drill_realestate; do db "DROP DATABASE IF EXISTS $n WITH (FORCE)"; db "CREATE DATABASE $n"; done
# the runtime role exists on Neon (a group role): here too, so «schema» grants it as there and the fingerprints compare
db "DO \$\$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'valunivo_app') THEN CREATE ROLE valunivo_app NOLOGIN; END IF; END \$\$"

echo "== source: production's schema + demo data"
DATABASE_URL="$base/drill_src" npx tsx src/migrate.ts > /dev/null
for f in $(npx tsx -e "import('./src/split/tool.ts').then(m => console.log(m.PRODUCTION_PROPOSED.join(' ')))"); do
  "$PSQL_BIN" --no-psqlrc -q -v ON_ERROR_STOP=1 --dbname "$base/drill_src" -f "../db/proposed/$f" > /dev/null
  "$PSQL_BIN" --no-psqlrc -qAt --dbname "$base/drill_src" -c "INSERT INTO schema_migrations (name) VALUES ('$f') ON CONFLICT DO NOTHING"
done
DATABASE_URL="$base/drill_src" npx tsx src/seed-dev.ts > /dev/null 2>&1
echo "source tables: $("$PSQL_BIN" --no-psqlrc -qAt --dbname "$base/drill_src" -c "SELECT count(*) FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r'")"

export SPLIT_SOURCE_URL="$base/drill_src" SPLIT_URL_CORE="$base/drill_core" SPLIT_URL_CRM="$base/drill_crm" \
       SPLIT_URL_FINANCE="$base/drill_finance" SPLIT_URL_REALESTATE="$base/drill_realestate"
T() { npx tsx ../tools/split/split.mts "$@"; }
expect_fail() { if "$@" > /tmp/drill.out 2>&1; then echo "FAIL: expected a refusal: $*"; cat /tmp/drill.out; exit 1; fi; echo "refused as expected: $(tail -1 /tmp/drill.out)"; }

echo "== guards"
expect_fail T copy                                                                      # no SPLIT_CONFIRM
export SPLIT_CONFIRM=yes
expect_fail env SPLIT_URL_CRM="$base/drill_finance" npx tsx ../tools/split/split.mts verify   # one database twice
expect_fail T prepare                                                                   # no schema yet

echo "== schema → prepare → copy → verify"
T schema
expect_fail T schema                                                                    # targets not empty any more
# a database in use (here: the source itself given as the crm target) is never prepared — and nothing is installed
expect_fail env SPLIT_URL_CRM="$base/drill_src" SPLIT_SOURCE_URL="$base/postgres" npx tsx ../tools/split/split.mts prepare
[ "$("$PSQL_BIN" --no-psqlrc -qAt --dbname "$base/drill_src" -c "SELECT to_regclass('public.split_identity') IS NULL")" = t ] || { echo "FAIL: something was installed"; exit 1; }
[ "$("$PSQL_BIN" --no-psqlrc -qAt --dbname "$base/drill_core" -c "SELECT to_regclass('public.split_identity') IS NULL")" = t ] || { echo "FAIL: core was prepared before the refusal"; exit 1; }
T prepare
T copy
T verify | tee /tmp/verify.json
grep -q '"ok": true' /tmp/verify.json
expect_fail T copy                                                                      # tables not empty any more

echo "== catalog fingerprints after copy (fresh reference for the Neon targets, same code)"
for d in core crm finance realestate; do
  echo "-- $d"; "$PSQL_BIN" --no-psqlrc -qAt -F ' ' --dbname "$base/drill_$d" -f ../tools/split/catalog-fingerprint.sql | awk '{print $1, $2, substr($3,1,8)}'
  echo "-- $d triggers"; "$PSQL_BIN" --no-psqlrc -qAt --dbname "$base/drill_$d" -c "SELECT c.relname||'.'||t.tgname||':'||t.tgenabled::text||':'||left(md5(pg_get_triggerdef(t.oid)),8) FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid WHERE c.relnamespace='public'::regnamespace AND NOT t.tgisinternal ORDER BY 1"
done

echo "== after the switch"
T migrate
T orphans | grep -q '"ok": true'
T verify-after-switch | grep -q '"ok": true'
T reverse-dry | tee /tmp/reverse.json
grep -q '"changed": \[\]' /tmp/reverse.json
T verify-reverse | grep -q '"ok": true'
expect_fail T reverse                                                                   # no SPLIT_CONFIRM_REVERSE
echo "DRILL PASSED"
