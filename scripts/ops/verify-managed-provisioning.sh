#!/usr/bin/env bash
# Runs the provisioning runbook the way a managed provider forces it to run: with an admin that has
# CREATEROLE and CREATEDB but is NOT a superuser (issue #735). Covers roles.sql (twice), migrations as
# the migrator, runtime-grants.sql, verify.sql and a restore into a second database.
#
# DESTRUCTIVE: drops and recreates the irp_* roles and irp_managed_* databases of the whole server.
# Only for a disposable cluster such as the CI service container.
#
#   SUPERUSER_DATABASE_URL  superuser URL of the disposable cluster (no query string)
#   IRP_DISPOSABLE_CLUSTER  must be 1
#   IRP_MIGRATE_COMMAND     applies migrations to $DATABASE_URL (default: prisma migrate deploy)
set -euo pipefail

: "${SUPERUSER_DATABASE_URL:?set SUPERUSER_DATABASE_URL}"
[ "${IRP_DISPOSABLE_CLUSTER:-}" = "1" ] || { echo "refusing: set IRP_DISPOSABLE_CLUSTER=1 (this drops roles)" >&2; exit 2; }
cd "$(dirname "$0")/../.."
migrate="${IRP_MIGRATE_COMMAND:-pnpm --filter @irp/database prisma:migrate:deploy}"

# Throwaway credentials for a throwaway cluster; they authenticate nothing real.
pw=irp_disposable_only
hostpart="${SUPERUSER_DATABASE_URL#*@}"; hostpart="${hostpart%%/*}"
url() { printf 'postgresql://%s:%s@%s/%s' "$1" "$pw" "$hostpart" "$2"; }
q() { psql "$SUPERUSER_DATABASE_URL" -X -q -v ON_ERROR_STOP=1 -c "$1"; }

cleanup() {
  for db in irp_managed_source irp_managed_target; do q "drop database if exists $db with (force)" || true; done
  for role in irp_runtime irp_migrator irp_managed_admin; do q "drop role if exists $role" || true; done
}
trap cleanup EXIT
cleanup

q "create role irp_managed_admin login createrole createdb password '$pw'"
for db in irp_managed_source irp_managed_target; do q "create database $db owner irp_managed_admin"; done

provision() {
  psql "$(url irp_managed_admin "$1")" -X -q -v irp_migrator_password="$pw" \
    -v irp_runtime_password="$pw" -f infra/postgres/roles.sql >/dev/null
}
verify() {
  local count
  count=$(find packages/database/prisma/migrations -mindepth 1 -maxdepth 1 -type d | wc -l)
  psql "$(url irp_managed_admin "$1")" -X -q -v expected_migration_count="$count" -v ci_no_tls=1 \
    -f infra/postgres/verify.sql >/dev/null
}

provision irp_managed_source
provision irp_managed_source # re-applying rotates passwords and must stay idempotent
DATABASE_URL="$(url irp_migrator irp_managed_source)" bash -c "$migrate" >/dev/null
psql "$(url irp_migrator irp_managed_source)" -X -q -v irp_migrator_role=irp_migrator \
  -f infra/postgres/runtime-grants.sql >/dev/null
verify irp_managed_source

provision irp_managed_target
SOURCE_DATABASE_URL="$(url irp_migrator irp_managed_source)" \
  TARGET_DATABASE_URL="$(url irp_migrator irp_managed_target)" \
  RUNTIME_TARGET_DATABASE_URL="$(url irp_runtime irp_managed_target)" \
  APPLY_GRANTS=1 IRP_MIGRATOR_ROLE=irp_migrator bash scripts/ops/db-restore-rehearsal.sh >/dev/null
verify irp_managed_target
echo '{"check":"managed_provisioning","status":"ok","admin":"non-superuser"}'
