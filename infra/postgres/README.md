# PostgreSQL provisioning and operations (issue #411)

Executable, reviewable provisioning artefacts for the hosted API database. The runbook with the current
environment state is [docs/guides/production-database.md](../../docs/guides/production-database.md).

Nothing in this directory contains a credential. Passwords arrive as `psql` variables from the operator's
secret store and are never committed, echoed, logged or pasted into an issue.

| File | Role | Run as | When |
| --- | --- | --- | --- |
| `roles.sql` | creates/rotates `irp_migrator` and `irp_runtime`, sets connection limits and role timeouts, locks down `public` | privileged role | once per environment, before the first migration |
| `runtime-grants.sql` | DML-only grants to `irp_runtime`, default privileges for future tables, keeps `_prisma_migrations` owner-only | migrator/owner | after **every** `prisma migrate deploy` and after **every** restore |
| `verify.sql` | read-only assertions: TLS, least privilege, migration count, table reachability, DDL refusal, connection budget | privileged role | before/after every deploy, drill or on-call investigation |

## Role model

- `irp_migrator` - owns the schema and runs `prisma migrate deploy`. `CONNECTION LIMIT 4`. Never used by the API.
- `irp_runtime` - the only API credential. `LOGIN`, no `SUPERUSER`/`CREATEROLE`/`CREATEDB`/`BYPASSRLS`,
  `CONNECTION LIMIT 20`, `statement_timeout=15s`, `idle_in_transaction_session_timeout=60s`, `lock_timeout=5s`,
  `application_name=irp-api`. DML on application tables only; `_prisma_migrations` is revoked.
- Timeouts are set **on the role**, not per session, because a transaction-mode pooler (Supabase port 6543,
  PgBouncer) resets session state between requests.

## Managed providers (non-superuser admin)

From PostgreSQL 16 an admin that creates a role gets only `ADMIN` on it. `roles.sql` therefore grants a
non-superuser admin `INHERIT` on `irp_migrator` (so `verify.sql` can read the migration history) and
`SET` on `irp_runtime` (so it can prove DDL is refused). `verify.sql` fails if it cannot assume the
runtime role. `scripts/ops/verify-managed-provisioning.sh` runs this whole path on a disposable
cluster; CI runs it on every change.

## Transaction-mode poolers

The API sends `statement_timeout` as a connection startup parameter. PgBouncer in transaction mode
rejects it (`unsupported startup parameter`), so every query fails and `/api/v1/ready` returns 503.
Set `IRP_DB_STATEMENT_TIMEOUT_MS=0` on such a deployment; `roles.sql` already sets the same 15s limit
on `irp_runtime`. `db-preflight.mjs` checks the connection with the API's parameters; run it through
the pooler with the deployment's environment. Whether a given hosted pooler rejects the parameter must
be confirmed there.

## Per environment

Staging and production must use **different** projects/databases, different role passwords and different
Vercel environments. Same scripts, run twice:

```bash
# 1. roles (idempotent; re-running rotates the password)
psql "$STAGING_ADMIN_URL" -v irp_migrator_role=irp_migrator \
  -v irp_migrator_password="$STAGING_MIGRATOR_PASSWORD" \
  -v irp_runtime_password="$STAGING_RUNTIME_PASSWORD" \
  -v irp_runtime_connection_limit=20 \
  -f infra/postgres/roles.sql

# 2. schema
DATABASE_URL="$STAGING_MIGRATOR_URL" pnpm --filter @irp/database prisma:migrate:deploy

# 3. grants (repeat after every migration and every restore)
psql "$STAGING_MIGRATOR_URL" -v irp_migrator_role=irp_migrator -f infra/postgres/runtime-grants.sql

# 4. assertions - prints only PASS/FAIL, versions and counts
psql "$STAGING_ADMIN_URL" -v expected_migration_count=12 -f infra/postgres/verify.sql
```

## Connection budget

```
warm API instances x IRP_DB_POOL_MAX  <=  irp_runtime CONNECTION LIMIT  <=  role budget on the server
```

`scripts/ops/db-preflight.mjs` checks this inequality against the live server before a release, and
`scripts/ops/db-connection-load-test.mjs` measures the peak under load. `IRP_DB_POOL_MAX` is a per
*instance* bound, so the instance count is part of the multiplication.

## Verification scripts

| Script | Purpose |
| --- | --- |
| `scripts/ops/verify-migrations.sh` | empty-database, upgrade-from-previous, drift and rollback proofs on scratch databases |
| `scripts/ops/db-preflight.mjs` | live TLS/auth/role/budget/table-reachability check through the same code path the API uses |
| `scripts/ops/db-backup.sh` | dump, verify archive, checksum, retention, publish backup-age metrics |
| `scripts/ops/db-restore-rehearsal.sh` | restore into an empty isolated database and prove data, schema, history and application-role access |
| `scripts/ops/db-connection-load-test.mjs` | bounded-concurrency load with pool and `pg_stat_activity` sampling |

Scheduling for the last two lives in `infra/systemd/irp-db-backup.timer` and
`infra/systemd/irp-db-restore-rehearsal.timer`; the alerts they feed are
`ops/observability/prometheus/irp-database-alerts.yml` and
`ops/observability/prometheus/irp-database-backup-alerts.yml` (verified by
`ops/observability/prometheus/tests/*.test.yml` with `promtool test rules`).
