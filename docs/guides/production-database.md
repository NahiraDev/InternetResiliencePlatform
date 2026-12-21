# Production database runbook (issue #411)

Status (2026-12-21): **schema current at 12/12 migrations; repo-side pooling, alerting and local evidence
complete; production readiness still needs owner action.** `/api/v1/ready` has not yet returned 200 with
`database: healthy` in production because Vercel Production still lacks `DATABASE_URL`, and deployments also
have to satisfy the project's commit-signature policy. Do not call #411 done until the remaining acceptance
checks below have actually passed in production.

## What exists

- Managed PostgreSQL 17 on Supabase, project `irp-production`, region `eu-central-1`.
- All 12 Prisma migrations are applied. Read-only production verification on 2026-12-21 found 12 rows in
  `_prisma_migrations` with `finished_at` set and `rolled_back_at` null, including
  `20261220000000_seed_subscription_plans`, `20261221000000_device_telemetry` and the final
  `20261222000000_device_policies` migration (`DevicePolicy` table, RLS enabled, `irp_runtime_all` policy for
  `irp_runtime`, local file checksum matches the applied checksum).
- There are 36 public tables; RLS is enabled on all 36. Do not reapply migrations or recreate these tables.
- IRP connects directly as a database role; it does not use the Supabase REST API.
- No separate staging database is provisioned: `irp-production` is the only Supabase project connected here and Vercel Preview does not carry the Production-only API credentials. A distinct staging project/credentials requires owner approval and paid infrastructure and remains an open scope item for this issue.
- Roles: `postgres` is the migrator (owns the tables, runs `prisma migrate deploy`). `irp_runtime` is the
  application role: DML only, no DDL, no access to `_prisma_migrations`, connection limit 20, one allow policy
  per table. The owner set the `irp_runtime` password on 2026-12-20 (verified read-only:
  `SELECT rolname, rolpassword IS NOT NULL FROM pg_authid WHERE rolname = 'irp_runtime'` returns `true`); the
  password itself is not recorded anywhere in the repository or logs.

## Owner actions (secrets never go through chat, issues or CI logs)

1. ~~Set the runtime password~~ — done by the owner on 2026-12-20. Rotate in the Supabase SQL editor only if
   needed: `ALTER ROLE irp_runtime PASSWORD '<new random value>';`
2. Build the runtime URL from Supabase "Connect" (transaction pooler host, port 6543) with user
   `irp_runtime.<project-ref>` and `?sslmode=verify-full`. Do **not** add `sslrootcert=`: node-postgres reads
   that path from disk and a Vercel function bundle does not contain the file (the first connection fails with
   ENOENT). Add percent-encoded password only in Vercel or the local owner secret file, never here.
3. Vercel Production environment (Project `internet-resilience-platform-api`, team `quantoom`):
   - `DATABASE_URL` — **still missing**. Add the transaction-pooler URL from step 2 (mark Sensitive).
   - `DATABASE_CA_CERT` — **configured 2026-12-21**. Full public Supabase Root 2021 CA PEM text, verified
     against the live `aws-1-eu-central-1.pooler.supabase.com:6543` TLS chain (self-signed CA, `CA:TRUE`,
     SHA-256 fingerprint `80:70:25:AD:50:D4:ED:21:9D:2C:9C:7D:29:9C:00:4F:82:4E:B0:0C:F7:F6:5A:FE:F6:07:D0:7B:72:E6:CA:FA`).
     Stored as escaped single-line PEM text, accepted by `packages/database/src/ca-certificate.mjs`. With it
     set, the API verifies the server certificate against exactly this CA with hostname checking
     (verify-full). It is a public certificate, not a secret.
   - `IRP_DB_POOL_MAX=3` — already present. The API now builds **one shared `pg` pool** per instance for every
     route/store (identity, tenancy, remote-client, device commands/telemetry/policies, settings, intents,
     history, notifications/incidents, capacity and subscriptions), capped by this value. Size it so the
     number of warm Vercel instances multiplied by `IRP_DB_POOL_MAX` stays below the `irp_runtime` limit of 20.
   - `IRP_EMAIL_WEBHOOK_URL` — **configured 2026-12-21 with a placeholder**
     `https://email-relay-placeholder.invalid/irp-email-webhook` so production environment preflight passes
     while no real relay exists. The `.invalid` host cannot receive mail: replace it (and optionally
     `IRP_EMAIL_WEBHOOK_TOKEN`) with a real HTTPS relay before accepting real users or claiming delivered
     verification email.
   - Existing variables: `IRP_PUBLIC_BASE_URL`, `JWT_SECRET`, `REMOTE_CLIENT_CREDENTIAL_KEY`,
     `REMOTE_CLIENT_REFRESH_KEY`, GrowthBook variables.
   - If connections fail with "unsupported startup parameter: statement_timeout", set
     `IRP_DB_STATEMENT_TIMEOUT_MS=0` and run `ALTER ROLE irp_runtime SET statement_timeout = '15s';` instead.
   - Containers and VMs may keep using `sslrootcert=<path>` when the CA file is present in the image.
4. Schema state is already current (12/12 migrations). Do not run migrations or alter the schema as part of
   this configuration task.
5. Remaining owner-gated production acceptance:
   - add `DATABASE_URL` (locally via the owner secret file or directly in Vercel; never through chat/git/logs);
   - confirm the commit-signature deployment policy allows the signed-off `main` commit (older deployments were
     blocked with "commit signature could not be verified");
   - deploy `main` and verify `GET /api/v1/ready` returns 200 with `database: healthy` (see the ready payload
     below);
   - replace the email placeholder with a real relay and deliver one real verification email;
   - run a concurrency/load test against the deployed URL and a restore rehearsal from production into an
     isolated empty database (see below and record the JSON/timings without secrets).

### Verified Vercel state on 2026-12-21 (read-only, no secret values printed)

- Production has `DATABASE_CA_CERT` (Config), `IRP_EMAIL_WEBHOOK_URL` (Config, placeholder), `IRP_PUBLIC_BASE_URL`,
  `IRP_DB_POOL_MAX=3`, `JWT_SECRET`, `REMOTE_CLIENT_CREDENTIAL_KEY`, `REMOTE_CLIENT_REFRESH_KEY` and GrowthBook
  variables.
- Missing in Production: `DATABASE_URL` only.
- The latest Production deployment `5gbnepwnv` (2026-12-21) errored in 33 s in
  `scripts/validate-production-api-env.mjs` because `DATABASE_URL` and `IRP_EMAIL_WEBHOOK_URL` were missing.
  The placeholder now satisfies `IRP_EMAIL_WEBHOOK_URL`; `DATABASE_URL` still fails the preflight until added.
- Older Production deployments were blocked because the commit signature could not be verified (unsigned
  `main` commits vs the project's deployment policy). The production URL currently returns 404
  `DEPLOYMENT_NOT_FOUND`; re-check both after the owner resolves the signature and `DATABASE_URL` blockers.

## Schema verification

Production read-only query on 2026-12-21 (no secret values returned):

```sql
SELECT count(*) FROM "_prisma_migrations"
 WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL; -- 12
SELECT count(*) FROM information_schema.tables
 WHERE table_schema='public' AND table_type='BASE TABLE'; -- 36
SELECT relrowsecurity FROM pg_class
 WHERE oid = '"DevicePolicy"'::regclass; -- true
SELECT count(*) FROM pg_policies
 WHERE schemaname='public' AND tablename='DevicePolicy' AND 'irp_runtime' = ANY(roles); -- 1
SELECT rolconnlimit FROM pg_roles WHERE rolname='irp_runtime'; -- 20
```

Local migration-path verification against disposable PostgreSQL 16 on 2026-12-21:

- Empty database → all 12 migrations applied in 2.05 s; `prisma migrate diff --from-migrations ... --to-schema-datamodel ... --shadow-database-url ... --exit-code` reported no difference (exit 0).
- Upgrade from the previous 11-migration schema → 12th migration applied in 1.32 s, created `DevicePolicy` with
  RLS and the `irp_runtime` policy, 36 tables total.
- No schema drift or pending migration remains.

## Device command schema verification (PR #591)

Re-verified read-only on 2026-12-20 and updated for the 12th migration on 2026-12-21:

```sql
SELECT count(*) FROM "_prisma_migrations"
 WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL; -- 12
SELECT to_regclass('public."DeviceCommand"');              -- public."DeviceCommand"
SELECT to_regclass('public."DevicePolicy"');               -- public."DevicePolicy"
SELECT relrowsecurity FROM pg_class
 WHERE oid = '"DeviceCommand"'::regclass;                 -- true
SELECT policyname, roles FROM pg_policies
 WHERE tablename = 'DeviceCommand';                       -- irp_runtime_all {irp_runtime}
SELECT relname, relrowsecurity FROM pg_class
 WHERE relname IN ('DeviceTelemetry','DeviceCommand','DevicePolicy','Subscription','Entitlement',
                   'SubscriptionPlan','Device','User') ORDER BY 1; -- all true
```

The schema is already applied and the tables are present with RLS and the runtime policies. No migration,
table creation, policy change or rollback is required for this work.

## Adding a table later

New tables must get `ENABLE ROW LEVEL SECURITY` and a policy for `irp_runtime` in the same migration:

```sql
ALTER TABLE "NewTable" ENABLE ROW LEVEL SECURITY;
CREATE POLICY irp_runtime_all ON "NewTable" FOR ALL TO irp_runtime USING (true) WITH CHECK (true);
```

Without the policy the runtime role cannot read the table; without RLS the table is exposed to the Supabase API
roles' default grants. Check Supabase's security advisor after every migration.

## Connection limits, pooling and saturation

- The API creates **one shared `pg` pool** per instance (`createSqlClient` bounded by `IRP_DB_POOL_MAX`). Every
  route/store uses that pool; intents, history and notifications use `createSqlDatabaseClient` as an adapter over
  it and open no second pool. `sql.poolStats()` exposes `total`, `idle`, `waiting` and `max`.
- Pools never wait forever: `connectionTimeoutMs` defaults to 5 s and statements to 15 s. With every connection
  busy, `/api/v1/ready` and login answer 503 within seconds and recover once connections free up; the
  history/intents/notifications adapter times out instead of queueing (covered by `db-saturation.integration.test.ts`).
- Local real-PostgreSQL evidence (2026-12-21): `db-saturation.integration.test.ts`,
  `durable-state-postgres.integration.test.ts`, `identity-postgres.integration.test.ts` and
  `tenancy-postgres.integration.test.ts` all passed (4 files, 69 tests) against PostgreSQL 16. The
  production-composition test runs 40 concurrent `GET /api/v1/ready` requests with `IRP_DB_POOL_MAX=2`,
  samples `pg_stat_activity` and asserts the peak connection count is `> 0` and `≤ 2`; all 40 responses were
  200 and `/api/v1/metrics` reported `irp_dependency_pool_max{dependency="postgresql"} 2`.
- Not yet measured: concurrency with real Vercel invocations and real Supabase latency. Run a load test against
  the deployed preview/production URL before launch; use pool metrics and `pg_stat_activity`/Supabase connection
  statistics, never connection strings in logs.

## Operational alerts (database unavailability and pool saturation)

`/api/v1/metrics` exposes these bounded-label metrics (no connection strings or secrets):

- `irp_dependency_ready{dependency="postgresql"}` — 1 after healthy readiness, 0 after failed readiness.
- `irp_dependency_pool_connections{dependency="postgresql",state="total|idle|waiting"}` — pool state updated on
  each scrape.
- `irp_dependency_pool_max{dependency="postgresql"}` — configured bound (`IRP_DB_POOL_MAX`).
- `irp_dependency_latency_ms{dependency,operation,status}` and
  `irp_dependency_failures_total{dependency,operation,category}` — readiness latency/failure history.

Alert rules live in `ops/observability/prometheus/irp-database-alerts.yml` and are loaded by
`ops/observability/prometheus/prometheus.yml` (also mounted in `ops/observability/docker-compose.yml`). The
production scrape job must be named `irp-api` and scrape `GET /api/v1/metrics` over HTTPS, for example:

```yaml
scrape_configs:
  - job_name: irp-api
    scrape_interval: 30s
    metrics_path: /api/v1/metrics
    scheme: https
    static_configs:
      - targets: ['<production-api-host>']
```

Rules:

| Alert | Condition | Severity |
| --- | --- | --- |
| `IRPProductionApiDown` | `up{job="irp-api"} == 0` for 2 m | critical |
| `IRPProductionDatabaseUnavailable` | `irp_dependency_ready{dependency="postgresql"} == 0` for 2 m (matches `/api/v1/ready` 503 `database: degraded`) | critical |
| `IRPProductionDatabaseReadinessSlow` | p95 `irp_dependency_latency_ms{dependency="postgresql",operation="readiness",status="success"}` > 2000 ms for 5 m | warning |
| `IRPProductionDatabasePoolSaturated` | `total / max(IRP_DB_POOL_MAX, 1) >= 0.8` for 5 m | warning |
| `IRPProductionDatabasePoolWaiting` | `waiting > 0` for 2 m (callers will fail with 503 after the 5 s connection timeout) | warning |

Alert annotations point operators at `/api/v1/ready`, Supabase status, the `irp_runtime` connection limit and
Vercel runtime logs. They never include credentials or connection strings. The hosted Prometheus/Alertmanager
routing itself remains an owner-operational deployment step; the rules and metric surface are in the repository.

## Backup and restore rehearsal

Supabase's free plan has no scheduled backups. Do not call #411 done without one: upgrade to a plan with
scheduled backups, or run `scripts/ops/db-restore-rehearsal.sh` on a schedule from a trusted machine.

```bash
SOURCE_DATABASE_URL=...   # production, read-only role
TARGET_DATABASE_URL=...   # EMPTY isolated database, never production
scripts/ops/db-restore-rehearsal.sh
```

It dumps, restores into the empty target (recreating the source's extensions first), compares every table's row
count and the migration history, and prints a JSON summary with timings. Connection strings are read from the
environment and never printed. Keep the JSON output as evidence.

Local rehearsal evidence (2026-12-21, PostgreSQL 16, 12 migrations applied, source `irp_migrate`, empty isolated
targets) passed on both Debian and Alpine `postgres:16` images:

```json
{"status":"ok","backup_seconds":0,"restore_seconds":0,"tables_verified":36,"rows_verified":14,"dump_bytes":85247}
```

The script's temporary-file creation was made portable across GNU coreutils and BusyBox (`mktemp` template
ending in `X`s), fixing the previous Alpine failure. A rehearsal against Supabase production has **not** run yet:
it needs a source connection string and an isolated empty target database. Restore timing on production-sized
data, backup retention/schedule and a backup-failure alert remain open acceptance items under #411.
