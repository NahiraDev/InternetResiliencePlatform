#!/usr/bin/env bash
# Backup + restore rehearsal for the IRP PostgreSQL database (issue #411).
#
#   SOURCE_DATABASE_URL  database to back up (an owner/admin role: the Prisma migration history lives in a
#                        table the application role irp_runtime is deliberately denied)
#   TARGET_DATABASE_URL  EMPTY, isolated database to restore into (never production)
#   RUNTIME_TARGET_DATABASE_URL optional URL for the restored target as the irp_runtime role; used with
#                        APPLY_GRANTS to prove application-role readability. Never printed.
#   APPLY_GRANTS         1 = after the restore, apply infra/postgres/runtime-grants.sql to the target and
#                        prove the application role can read the application tables again. The dump is
#                        taken with --no-privileges (a backup must not carry ACLs between environments), so
#                        a restored database is NOT usable by irp_runtime until those grants are re-applied.
#   MIGRATOR_DATABASE_URL optional URL of the restored target owned by the migrator role, used for the
#                        grant step. Defaults to TARGET_DATABASE_URL.
#   IRP_MIGRATOR_ROLE   owner role name passed to runtime-grants.sql (default postgres).
#   BACKUP_PUSHGATEWAY_URL optional; on success publishes irp_db_restore_drill_last_success_timestamp_seconds
#                        so IRPDatabaseRestoreDrillStale can alert when nobody has rehearsed a restore.
#   IRP_ENVIRONMENT      label for that metric (default production).
#
# Takes a custom-format pg_dump, restores it into the target, then verifies the restore three ways:
# per-table row counts (data), a structural digest of columns/indexes/RLS/enums (schema), and the Prisma
# migration history (version). Prints timings and one JSON evidence line on stdout.
#
# Connection strings are read from the environment and never printed. The script refuses to run when source
# and target resolve to the same database, or when the target already contains tables, so a rehearsal can
# never overwrite a populated environment.
set -euo pipefail

: "${SOURCE_DATABASE_URL:?set SOURCE_DATABASE_URL}"
: "${TARGET_DATABASE_URL:?set TARGET_DATABASE_URL}"
for need in psql pg_dump pg_restore python3 stat; do
  command -v "$need" >/dev/null || { echo "refusing: $need is not available" >&2; exit 2; }
done
[ "$SOURCE_DATABASE_URL" != "$TARGET_DATABASE_URL" ] || { echo "refusing: source and target are identical" >&2; exit 2; }

# Compare the resolved endpoint, not just the raw text: two differently formatted URLs can name one database.
same_endpoint="$(python3 - <<'PY'
import os
from urllib.parse import urlsplit
a = urlsplit(os.environ["SOURCE_DATABASE_URL"]); b = urlsplit(os.environ["TARGET_DATABASE_URL"])
print("same" if (a.hostname, a.port, a.path) == (b.hostname, b.port, b.path) else "distinct")
PY
)"
[ "$same_endpoint" = "distinct" ] || { echo "refusing: source and target resolve to the same database" >&2; exit 2; }

# Portable across GNU coreutils and BusyBox (postgres:*-alpine): the template must end in X's.
dump="$(mktemp "${TMPDIR:-/tmp}/irp-rehearsal-dump-XXXXXX")"
list="$(mktemp "${TMPDIR:-/tmp}/irp-rehearsal-list-XXXXXX")"
trap 'rm -f "$dump" "$list"' EXIT
now() { date +%s; }
q() { psql "$1" -X -A -t -v ON_ERROR_STOP=1 -c "$2"; }

existing="$(q "$TARGET_DATABASE_URL" "select count(*) from information_schema.tables where table_schema='public'")"
[ "$existing" = "0" ] || { echo "refusing: target already has $existing tables; restore into an empty database" >&2; exit 2; }

# A schema-scoped dump does not carry extensions (citext, uuid-ossp, ...): recreate the source's in the target.
while IFS= read -r ext; do
  [ -n "$ext" ] && q "$TARGET_DATABASE_URL" "create extension if not exists \"$ext\" schema public" >/dev/null
done < <(q "$SOURCE_DATABASE_URL" "select extname from pg_extension where extname not in ('plpgsql') order by 1")

t0="$(now)"
pg_dump "$SOURCE_DATABASE_URL" --format=custom --no-owner --no-privileges --schema=public --file="$dump"
t1="$(now)"
# The target already has an (empty) public schema, so skip the dump's CREATE SCHEMA entry and its
# comment: only the schema's owner may COMMENT on it, and a non-superuser migrator is not the owner.
pg_restore --list "$dump" | grep -v -E '^[0-9]+; [0-9]+ [0-9]+ (SCHEMA - public|COMMENT - SCHEMA public) ' > "$list"
pg_restore --dbname="$TARGET_DATABASE_URL" --no-owner --no-privileges --exit-on-error --use-list="$list" "$dump"
t2="$(now)"

counts() {
  q "$1" "select string_agg(format('select %L as t, count(*) as n from public.%I', tablename, tablename), ' union all ' order by tablename) from pg_tables where schemaname='public'" \
    | xargs -0 -I{} psql "$1" -X -A -t -v ON_ERROR_STOP=1 -c "{} order by t"
}
# Structural fingerprint: columns, indexes, RLS flags and enum labels. A restored database must match the
# source exactly; this is the "schema verified" half of the acceptance evidence.
digest() {
  q "$1" "select md5(string_agg(line, '|' order by line)) from (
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
src_counts="$(counts "$SOURCE_DATABASE_URL")"
dst_counts="$(counts "$TARGET_DATABASE_URL")"
src_migrations="$(q "$SOURCE_DATABASE_URL" "select migration_name||':'||checksum from public._prisma_migrations where finished_at is not null order by 1")"
dst_migrations="$(q "$TARGET_DATABASE_URL" "select migration_name||':'||checksum from public._prisma_migrations where finished_at is not null order by 1")"
src_digest="$(digest "$SOURCE_DATABASE_URL")"
dst_digest="$(digest "$TARGET_DATABASE_URL")"

grants_status=skipped
probes=0
if [ "${APPLY_GRANTS:-0}" = "1" ]; then
  grants_sql="$(dirname "$0")/../../infra/postgres/runtime-grants.sql"
  [ -f "$grants_sql" ] || { echo "refusing: $grants_sql not found" >&2; exit 2; }
  grant_target="${MIGRATOR_DATABASE_URL:-$TARGET_DATABASE_URL}"
  if psql "$grant_target" -X -q -v ON_ERROR_STOP=1 -v irp_migrator_role="${IRP_MIGRATOR_ROLE:-postgres}" \
       -f "$grants_sql" >/dev/null 2>&1; then
    grants_status=applied_unverified
    # Prove the restored database serves the APPLICATION role, not just the owner. A restore taken with
    # --no-privileges carries no ACLs, so without this step the API starts and reports degraded forever.
    if [ -n "${RUNTIME_TARGET_DATABASE_URL:-}" ]; then
      # EXISTS (not COUNT) so a rehearsal never full-scans production-sized tables just to prove access.
      probes="$(q "$RUNTIME_TARGET_DATABASE_URL" \
        "select string_agg(format('select %L as t, exists(select 1 from public.%I) as reachable, has_table_privilege(''irp_runtime''::regrole, ''public.%I''::regclass, ''SELECT'') as granted', tablename, tablename, tablename), ' union all ' order by tablename)
           from pg_tables where schemaname='public' and tablename <> '_prisma_migrations'" \
        | xargs -0 -I{} psql "$RUNTIME_TARGET_DATABASE_URL" -X -A -t -v ON_ERROR_STOP=1 -c "{}" 2>/dev/null | grep -c '|t$' || true)"
      [ "${probes:-0}" -gt 0 ] && grants_status=applied_and_verified || grants_status=runtime_tables_unreadable
    fi
  else
    grants_status=grant_step_failed
  fi
fi

status=ok
[ "$src_counts" = "$dst_counts" ] || { status=row_count_mismatch; diff <(echo "$src_counts") <(echo "$dst_counts") >&2 || true; }
[ "$src_digest" = "$dst_digest" ] || { status=schema_digest_mismatch; echo "source digest $src_digest != restored digest $dst_digest" >&2; }
[ "$src_migrations" = "$dst_migrations" ] || status=migration_history_mismatch
tables="$(echo "$dst_counts" | grep -c . || true)"
extensions="$(q "$TARGET_DATABASE_URL" "select count(*) from pg_extension where extname not in ('plpgsql')")"
rows="$(echo "$dst_counts" | awk -F'|' '{s+=$2} END{print s+0}')"
migrations="$(echo "$src_migrations" | grep -c . || true)"

if [ "$status" = ok ] && case "$grants_status" in grant_step_failed|runtime_tables_unreadable) true;; *) false;; esac; then
  status="grants_${grants_status}"
fi

if [ "$status" = ok ] && [ -n "${BACKUP_PUSHGATEWAY_URL:-}" ]; then
  metrics="$(mktemp "${TMPDIR:-/tmp}/irp-drill-metrics-XXXXXX")"
  drill_env="${IRP_ENVIRONMENT:-production}"
  printf 'irp_db_restore_drill_last_success_timestamp_seconds{environment="%s"} %s\n' "$drill_env" "$(date +%s)" > "$metrics"
  curl -fsS --max-time 20 --data-binary "@${metrics}" \
    "${BACKUP_PUSHGATEWAY_URL%/}/metrics/job/irp_db_restore_drill/environment/${drill_env}" >/dev/null \
    || echo "warning: could not push the restore-drill metric to the configured pushgateway" >&2
  rm -f "$metrics"
fi

printf '{"check":"restore_rehearsal","status":"%s","backup_seconds":%d,"restore_seconds":%d,"tables_verified":%d,"rows_verified":%d,"migrations_verified":%d,"extensions_recreated":%d,"dump_bytes":%d,"schema_digest_match":"%s","grants":"%s"}\n' \
  "$status" "$((t1-t0))" "$((t2-t1))" "$tables" "$rows" "$migrations" "$extensions" "$(stat -c %s "$dump" 2>/dev/null || stat -f %z "$dump")" "$([ "$src_digest" = "$dst_digest" ] && echo true || echo false)" "$grants_status"
[ "$status" = ok ]
