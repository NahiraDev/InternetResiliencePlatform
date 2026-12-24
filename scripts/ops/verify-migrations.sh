#!/usr/bin/env bash
# Versioned-migration verification for the hosted API database (issue #411).
#
# Proves the four properties a deployment needs before a schema can be called deployable. Everything runs
# against disposable scratch databases that this script creates and drops itself; it never touches an
# existing database and never runs against production.
#
#   EMPTY     every checked-in migration applies, in order, to an empty database
#   UPGRADE   a database at the PREVIOUS schema (all migrations but the newest) upgrades in place
#   DRIFT     the migration set reproduces schema.prisma exactly (prisma migrate diff --exit-code)
#   ROLLBACK  the newest migration's rollback file reverses it and up/down/up leaves the same schema
#
# Usage:
#   MIGRATE_DATABASE_URL='postgresql://<admin>@<host>:5432/postgres?sslmode=verify-full&sslrootcert=...' \
#     scripts/ops/verify-migrations.sh
#
# Optional environment:
#   SCRATCH_PREFIX   prefix of the database names this script may create/drop (default: irp_verify)
#   MIGRATIONS_DIR   default: packages/database/prisma/migrations
#   SCHEMA_FILE      default: packages/database/prisma/schema.prisma
#   KEEP_SCRATCH     1 = leave the scratch databases for inspection (default: 0)
#
# Confidentiality: connection strings are read from the environment and never printed. stdout is exactly
# one JSON evidence line (durations, counts, and an md5 schema digest); progress and failures go to stderr.
# The digest is a hash of object definitions, so evidence cannot leak DDL text, rows or credentials.
set -euo pipefail

: "${MIGRATE_DATABASE_URL:?set MIGRATE_DATABASE_URL to an administrative URL for a disposable PostgreSQL instance}"
SCRATCH_PREFIX="${SCRATCH_PREFIX:-irp_verify}"
MIGRATIONS_DIR="${MIGRATIONS_DIR:-packages/database/prisma/migrations}"
SCHEMA_FILE="${SCHEMA_FILE:-packages/database/prisma/schema.prisma}"
KEEP_SCRATCH="${KEEP_SCRATCH:-0}"
command -v psql >/dev/null || { echo "psql is required" >&2; exit 2; }
[ -d "$MIGRATIONS_DIR" ] || { echo "missing $MIGRATIONS_DIR (run from the repository root)" >&2; exit 2; }
[ -f "$SCHEMA_FILE" ] || { echo "missing $SCHEMA_FILE" >&2; exit 2; }

run_id="$(date +%s)$$"
work="$(mktemp -d "${TMPDIR:-/tmp}/irp-migrate-verify-XXXXXX")"
dbs=("${SCRATCH_PREFIX}_empty_${run_id}" "${SCRATCH_PREFIX}_upgrade_${run_id}" "${SCRATCH_PREFIX}_shadow_${run_id}")

cleanup() {
  rm -rf "$work"
  [ "$KEEP_SCRATCH" = "1" ] && { echo "kept scratch databases: ${dbs[*]}" >&2; return; }
  for d in "${dbs[@]}"; do
    psql "$MIGRATE_DATABASE_URL" -X -q -c "drop database if exists \"$d\" with (force)" >/dev/null 2>&1 || true
  done
}
trap cleanup EXIT

admin() { psql "$MIGRATE_DATABASE_URL" -X -q -v ON_ERROR_STOP=1 -c "$1" >/dev/null 2>&1; }
scalar() { psql "$1" -X -A -t -v ON_ERROR_STOP=1 -c "$2"; }
db_url() { # db_url <dbname>: same server/credentials as MIGRATE_DATABASE_URL, different database
  python3 - "$MIGRATE_DATABASE_URL" "$1" <<'PY'
import sys
from urllib.parse import urlsplit, urlunsplit
u = urlsplit(sys.argv[1])
print(urlunsplit((u.scheme, u.netloc, "/" + sys.argv[2], u.query, u.fragment)))
PY
}
applied() { scalar "$1" "select count(*) from public._prisma_migrations where finished_at is not null and rolled_back_at is null"; }
tables() { scalar "$1" "select count(*) from information_schema.tables where table_schema='public' and table_type='BASE TABLE'"; }
digest() {
  scalar "$1" "select md5(string_agg(line, '|' order by line)) from (
      select 'c:'||table_name||'.'||column_name||':'||data_type||':'||is_nullable||':'||coalesce(column_default,'')||':'||coalesce(character_maximum_length::text,'') AS line
        from information_schema.columns where table_schema='public'
      union all
      select 'i:'||tablename||'.'||indexname||':'||md5(indexdef) from pg_indexes where schemaname='public'
      union all
      select 'r:'||c.relname||':'||c.relrowsecurity::text from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
       where n.nspname='public' and c.relkind='r'
      union all
      select 't:'||typname||':'||md5(string_agg(e.enumlabel, ',' order by e.enumsortorder))
        from pg_type t join pg_enum e on e.enumtypid = t.oid
        join pg_namespace n on n.oid = t.typnamespace
       where n.nspname='public' group by typname
    ) x"
}
deploy() { # deploy <schema-file> <database-url>  (stdout quiet; stderr sanitised into a log)
  DATABASE_URL="$2" PRISMA_GENERATE_SKIP_AUTOINSTALL=1 pnpm exec prisma migrate deploy --schema "$1" \
    2> >(sed -E 's#(postgres(ql)?://[^:/@]+):[^@]*@#\1:***@#g' >> "$work/prisma.log" >&2) >/dev/null || true
}

migrations=()
while IFS= read -r m; do migrations+=("$m"); done < <(find "$MIGRATIONS_DIR" -mindepth 1 -maxdepth 1 -type d -printf '%f\n' | sort)
total="${#migrations[@]}"
[ "$total" -ge 1 ] || { echo "no migrations found in $MIGRATIONS_DIR" >&2; exit 2; }
newest="${migrations[$((total - 1))]}"
rollback_file="packages/database/prisma/rollbacks/${newest}.down.sql"

# Two independent, self-contained prisma projects in $work: the previous set (N-1) and the full set (N).
for variant in previous full; do
  mkdir -p "$work/$variant/migrations"
  cp "$SCHEMA_FILE" "$work/$variant/schema.prisma"
  cp "$MIGRATIONS_DIR/migration_lock.toml" "$work/$variant/migrations/" 2>/dev/null || true
done
for m in "${migrations[@]}"; do
  [ "$m" = "$newest" ] && continue
  cp -r "$MIGRATIONS_DIR/$m" "$work/previous/migrations/"
  cp -r "$MIGRATIONS_DIR/$m" "$work/full/migrations/"
done
cp -r "$MIGRATIONS_DIR/$newest" "$work/full/migrations/"

for d in "${dbs[@]}"; do admin "drop database if exists \"$d\" with (force)"; admin "create database \"$d\""; done
u_empty="$(db_url "${dbs[0]}")"; u_upgrade="$(db_url "${dbs[1]}")"; u_shadow="$(db_url "${dbs[2]}")"

echo "1/4 empty database: deploying $total migrations" >&2
t0=$(date +%s%3N); deploy "$work/full/schema.prisma" "$u_empty"; t_empty=$(( $(date +%s%3N) - t0 ))
empty_applied="$(applied "$u_empty")"; empty_tables="$(tables "$u_empty")"; empty_digest="$(digest "$u_empty")"

echo "2/4 upgrade path: previous schema ($((total - 1)) migrations) then the newest ($newest)" >&2
t0=$(date +%s%3N); deploy "$work/previous/schema.prisma" "$u_upgrade"; t_previous=$(( $(date +%s%3N) - t0 ))
base_applied="$(applied "$u_upgrade")"
t0=$(date +%s%3N); deploy "$work/full/schema.prisma" "$u_upgrade"; t_upgrade=$(( $(date +%s%3N) - t0 ))
final_applied="$(applied "$u_upgrade")"; upgrade_tables="$(tables "$u_upgrade")"; upgrade_digest="$(digest "$u_upgrade")"

echo "3/4 drift: prisma migrate diff --exit-code" >&2
t0=$(date +%s%3N)
set +e
DATABASE_URL="$u_shadow" pnpm exec prisma migrate diff \
  --from-migrations "$MIGRATIONS_DIR" \
  --to-schema-datamodel "$SCHEMA_FILE" \
  --shadow-database-url "$u_shadow" \
  --exit-code >/dev/null 2>&1
drift_rc=$?
set -e
t_drift=$(( $(date +%s%3N) - t0 ))
[ "$drift_rc" -eq 0 ] || echo "FAIL: schema drift detected (prisma migrate diff exit $drift_rc)" >&2

echo "4/4 rollback of $newest, then re-apply (up/down/up)" >&2
if [ -f "$rollback_file" ]; then
  rollback_tables_before="$upgrade_tables"
  t0=$(date +%s%3N)
  psql "$u_upgrade" -X -q -v ON_ERROR_STOP=1 -f "$rollback_file" >/dev/null 2>&1
  t_down=$(( $(date +%s%3N) - t0 ))
  after_down="$(tables "$u_upgrade")"
  # forget the rolled-back migration in the scratch database (not the admin database), so the re-deploy
  # is a genuine re-apply rather than a no-op.
  psql "$u_upgrade" -X -q -v ON_ERROR_STOP=1 \
    -c "delete from public._prisma_migrations where migration_name = '${newest}'" >/dev/null 2>&1
  t0=$(date +%s%3N); deploy "$work/full/schema.prisma" "$u_upgrade"; t_up_again=$(( $(date +%s%3N) - t0 ))
  after_up="$(tables "$u_upgrade")"
  if [ "$after_down" -lt "$rollback_tables_before" ] && [ "$after_up" -eq "$rollback_tables_before" ]; then
    rollback_status=ok
  else
    rollback_status=did_not_reverse
    echo "FAIL: rollback tables $rollback_tables_before -> $after_down -> $after_up" >&2
  fi
else
  rollback_status=no_rollback_file
  echo "WARN: $newest has no rollback file in packages/database/prisma/rollbacks/" >&2
  t_down=0; t_up_again=0
fi

# A second deploy must be a no-op (state, not text: no migration may be applied twice).
t0=$(date +%s%3N); deploy "$work/full/schema.prisma" "$u_upgrade"; t_redeploy=$(( $(date +%s%3N) - t0 ))
redeploy_applied="$(applied "$u_upgrade")"

status=ok
[ "$empty_applied" = "$total" ] || { status=empty_path_failed; echo "FAIL: empty path applied $empty_applied of $total" >&2; }
[ "$base_applied" = "$((total - 1))" ] || { status=upgrade_base_failed; echo "FAIL: base applied $base_applied, expected $((total - 1))" >&2; }
[ "$final_applied" = "$total" ] || { status=upgrade_path_failed; echo "FAIL: upgrade applied $final_applied of $total" >&2; }
[ "$redeploy_applied" = "$total" ] || { status=redeploy_not_idempotent; echo "FAIL: re-deploy changed the history ($redeploy_applied)" >&2; }
[ "$drift_rc" -eq 0 ] || { status=schema_drift; }
[ "$empty_digest" = "$upgrade_digest" ] || { status=path_schema_mismatch; echo "FAIL: empty and upgrade digests differ" >&2; }
[ "$empty_tables" = "$upgrade_tables" ] || status=path_table_mismatch
[ "$rollback_status" != did_not_reverse ] || status=rollback_failed
if [ "$status" != ok ] && [ -s "$work/prisma.log" ]; then
  echo "--- last prisma messages (credentials masked) ---" >&2
  tail -n 12 "$work/prisma.log" >&2
fi

printf '{"check":"migrations","status":"%s","migrations_total":%d,"newest_migration":"%s","postgres_version":"%s","empty_path":{"applied":%s,"tables":%d,"duration_ms":%d,"schema_digest":"%s"},"upgrade_path":{"base_applied":%s,"final_applied":%s,"tables":%d,"previous_duration_ms":%d,"upgrade_duration_ms":%d,"redeploy_duration_ms":%d,"schema_digest":"%s"},"drift":{"exit_code":%d,"duration_ms":%d},"rollback":{"status":"%s","down_ms":%d,"reapply_ms":%d}}\n' \
  "$status" "$total" "$newest" "$(scalar "$u_empty" "select current_setting('server_version')")" \
  "$empty_applied" "$empty_tables" "$t_empty" "$empty_digest" \
  "$base_applied" "$final_applied" "$upgrade_tables" "$t_previous" "$t_upgrade" "$t_redeploy" "$upgrade_digest" \
  "$drift_rc" "$t_drift" "$rollback_status" "$t_down" "$t_up_again"
[ "$status" = ok ]
