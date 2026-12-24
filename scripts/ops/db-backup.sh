#!/usr/bin/env bash
# PostgreSQL backup with retention for the hosted API (issue #411).
#
# Supabase's free plan ships no scheduled backup, so the repository carries the backup tooling and the
# retention policy, and the owner schedules it (infra/systemd/irp-db-backup.timer, or any cron). Each run:
#
#   1. dumps the database in pg_dump custom format (restore-capable, compressed, parallel-restorable),
#   2. records a SHA-256 and verifies the archive is readable with pg_restore --list,
#   3. applies retention by age AND by count (so a short window can never delete the only backup),
#   4. publishes the backup-age metrics consumed by ops/observability/prometheus/irp-database-backup-alerts.yml,
#   5. prints one JSON evidence line (timings, sizes, counts) on stdout.
#
# Environment:
#   BACKUP_DATABASE_URL   required. Never printed. Use a role that can read every table and read
#                         public._prisma_migrations (the application role is denied that table on purpose).
#   BACKUP_DIR            required. Directory the dumps live in (operator-managed off-box copy is separate).
#   IRP_ENVIRONMENT       label for metrics and filenames, e.g. production or staging (default production).
#   RETENTION_DAYS        keep dumps newer than this many days (default 7).
#   RETENTION_MIN_KEEP    always keep at least this many newest dumps (default 7).
#   PGSSLROOTCERT         optional CA bundle path for TLS, as usual for libpq clients. DATABASE_CA_CERT
#                         (PEM text) is materialised to a 0600 temp file automatically if no PGSSLROOTCERT
#                         is set, so the same managed CA can be reused without committing it to git.
#   BACKUP_METRIC_TEXTFILE  optional node_exporter textfile directory to write metrics to.
#   BACKUP_PUSHGATEWAY_URL  optional pushgateway base URL, e.g. http://127.0.0.1:9091.
#
# Secrets: nothing but non-sensitive evidence is written to stdout, to the metric files or to the log.
# The dump file itself contains data and is therefore created with mode 0600.
set -euo pipefail

: "${BACKUP_DATABASE_URL:?set BACKUP_DATABASE_URL}"
: "${BACKUP_DIR:?set BACKUP_DIR}"
IRP_ENVIRONMENT="${IRP_ENVIRONMENT:-production}"
RETENTION_DAYS="${RETENTION_DAYS:-7}"
RETENTION_MIN_KEEP="${RETENTION_MIN_KEEP:-7}"
for need in pg_dump pg_restore psql sha256sum python3 flock; do
  command -v "$need" >/dev/null || { echo "refusing: $need is not available" >&2; exit 2; }
done
case "$IRP_ENVIRONMENT" in
  *[!a-z0-9-]*|'') echo "IRP_ENVIRONMENT must be lowercase alphanumeric or hyphen" >&2; exit 2 ;;
esac

umask 077
mkdir -p "$BACKUP_DIR"
lock="$BACKUP_DIR/.irp-backup.lock"
exec 9>"$lock"
flock -n 9 || { echo "refusing: another backup holds $lock" >&2; exit 3; }

ca_file=""
cleanup_ca() { [ -z "$ca_file" ] || rm -f "$ca_file"; return 0; }
trap cleanup_ca EXIT
if [ -z "${PGSSLROOTCERT:-}" ] && [ -n "${DATABASE_CA_CERT:-}" ]; then
  ca_file="$(mktemp "${TMPDIR:-/tmp}/irp-backup-ca-XXXXXX.pem")"
  printf '%b\n' "$DATABASE_CA_CERT" > "$ca_file"
  chmod 600 "$ca_file"
  export PGSSLROOTCERT="$ca_file"
fi

dbname="$(python3 - <<'PY'
import os
from urllib.parse import urlsplit
print(urlsplit(os.environ["BACKUP_DATABASE_URL"]).path.lstrip('/') or 'postgres')
PY
)"
server_version="$(psql "$BACKUP_DATABASE_URL" -X -A -t -v ON_ERROR_STOP=1 -c "select current_setting('server_version')")"

stamp="$(date -u +%Y%m%dT%H%M%SZ)"
dump="$BACKUP_DIR/irp-${IRP_ENVIRONMENT}-${dbname}-${stamp}.dump"
metrics_tmp="$(mktemp "${TMPDIR:-/tmp}/irp-backup-metrics-XXXXXX")"

elapsed_start="$(date +%s)"
now_ts() { date +%s; }
emit_metrics() { # emit_metrics <success 0|1> <duration_s> <size_bytes> <kept>
  {
    printf 'irp_db_backup_last_run_success{environment="%s"} %s\n' "$IRP_ENVIRONMENT" "$1"
    printf 'irp_db_backup_run_duration_seconds{environment="%s"} %s\n' "$IRP_ENVIRONMENT" "$2"
    printf 'irp_db_backup_last_size_bytes{environment="%s"} %s\n' "$IRP_ENVIRONMENT" "$3"
    printf 'irp_db_backup_files_retained{environment="%s"} %s\n' "$IRP_ENVIRONMENT" "$4"
    [ "$1" = "1" ] && printf 'irp_db_backup_last_success_timestamp_seconds{environment="%s"} %s\n' "$IRP_ENVIRONMENT" "$(now_ts)"
  } > "$metrics_tmp"
  if [ -n "${BACKUP_METRIC_TEXTFILE:-}" ]; then
    mkdir -p "$BACKUP_METRIC_TEXTFILE"
    install -m 0644 "$metrics_tmp" "$BACKUP_METRIC_TEXTFILE/irp-db-backup.prom"
  fi
  if [ -n "${BACKUP_PUSHGATEWAY_URL:-}" ]; then
    curl -fsS --max-time 20 --data-binary "@${metrics_tmp}" \
      "${BACKUP_PUSHGATEWAY_URL%/}/metrics/job/irp_db_backup/environment/${IRP_ENVIRONMENT}" >/dev/null \
      || echo "warning: could not push backup metrics to the configured pushgateway" >&2
  fi
}

fail_run() {
  local reason="$1"; shift || true
  emit_metrics 0 "$(( $(now_ts) - elapsed_start ))" 0 "$(ls -1 "$BACKUP_DIR"/irp-"$IRP_ENVIRONMENT"-*.dump 2>/dev/null | wc -l)"
  printf '{"check":"backup","status":"fail","environment":"%s","error":"%s"}\n' "$IRP_ENVIRONMENT" "$reason"
  exit 1
}

t0="$(now_ts)"
pg_dump "$BACKUP_DATABASE_URL" --format=custom --compress=6 --no-owner --no-privileges \
  --file="$dump" || fail_run pg_dump_failed
t1="$(now_ts)"
chmod 600 "$dump"

# Integrity without restoring: the archive must parse and contain table data objects.
pg_restore --list "$dump" > "${dump}.list" || fail_run archive_unreadable
objects="$(grep -cE '^[0-9]+; [0-9]+ [0-9]+' "${dump}.list" || true)"
tables_dumped="$(grep -cE '^[0-9]+; [0-9]+ [0-9]+ TABLE DATA ' "${dump}.list" || true)"
[ "$objects" -gt 0 ] || fail_run empty_archive
rm -f "${dump}.list"

sha="$(sha256sum "$dump" | cut -d' ' -f1)"
size="$(stat -c %s "$dump")"
# Approximate row volume straight from the statistics collector: a nightly backup must never full-scan
# production tables just to write an evidence number.
approx_rows="$(psql "$BACKUP_DATABASE_URL" -X -A -t -v ON_ERROR_STOP=1 -c "
  select coalesce(sum(n_live_tup),0)::bigint from pg_stat_user_tables where schemaname='public'" 2>/dev/null || echo -1)"
migrations="$(psql "$BACKUP_DATABASE_URL" -X -A -t -v ON_ERROR_STOP=1 -c "
  select count(*) from public._prisma_migrations where finished_at is not null and rolled_back_at is null" 2>/dev/null || echo -1)"

# Retention: drop files older than RETENTION_DAYS, but never drop below RETENTION_MIN_KEEP newest files.
mapfile -t all < <(ls -1t "$BACKUP_DIR"/irp-"$IRP_ENVIRONMENT"-*.dump 2>/dev/null || true)
kept=0
deleted=0
for f in "${all[@]}"; do
  idx=$kept
  kept=$((kept + 1))
  if [ "$idx" -ge "$RETENTION_MIN_KEEP" ]; then
    age_days=$(( ( $(now_ts) - $(stat -c %Y "$f") ) / 86400 ))
    if [ "$age_days" -ge "$RETENTION_DAYS" ]; then
      rm -f "$f"
      deleted=$((deleted + 1))
      kept=$((kept - 1))
    fi
  fi
done

emit_metrics 1 "$((t1 - t0))" "$size" "$kept"
printf '{"check":"backup","status":"ok","environment":"%s","database_name":"%s","server_version":"%s","finished_at":"%s","duration_seconds":%d,"size_bytes":%d,"archive_objects":%d,"tables_in_archive":%d,"applied_migrations":%d,"approx_live_rows":%d,"sha256":"%s","files_retained":%d,"files_deleted":%d,"retention_days":%d,"retention_min_keep":%d}\n' \
  "$IRP_ENVIRONMENT" "$dbname" "$server_version" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$((t1 - t0))" "$size" \
  "$objects" "$tables_dumped" "$migrations" "$approx_rows" "$sha" "$kept" "$deleted" "$RETENTION_DAYS" "$RETENTION_MIN_KEEP"
