# Production database runbook (issue #411)

Status (2026-12-24): **repository-side work is complete and verified against a production-shaped
PostgreSQL 17 harness; the hosted production deployment is still blocked on owner-only provider access.**
`/api/v1/ready` returns 200 with `database: healthy` in that harness (TLS verify-full, least-privilege
role, real migrations, bounded pool), and 503 `database: degraded` when the database is stopped, when the
credentials lose `CONNECT`, and when the schema is not deployed. Vercel Production still lacks
`DATABASE_URL` and the deployment must satisfy the commit-signature policy, so the acceptance criterion
"healthy on the intended deployment" remains open. See the evidence record
[docs/audits/evidence/2026-12-24-issue-411-db-verification.md](../audits/evidence/2026-12-24-issue-411-db-verification.md)
and the owner actions below. No credential, URL or certificate value appears in this file or in CI output.

## No external server or VPS is required (2026-12-28)

Owner direction: the project must not depend on an external server or VPS. The repository now enforces
that in the code, not only in prose:

- **The device is self-contained.** The standalone Linux daemon keeps its durable state on the device and
  only talks to a control plane when the operator opts in (`IRP_CLOUD_API_URL`, `IRP_CLOUD_CREDENTIAL_ID`
  and a systemd credential). With those unset, every cloud path reports `enabled: false` and nothing
  external is contacted.
- **The API is provider-agnostic.** `scripts/validate-production-api-env.mjs` no longer requires a
  specific managed provider: any PostgreSQL host and port are accepted (managed pooler, self-hosted
  server or a database on the same machine). What it still requires is the security posture — PostgreSQL,
  `sslmode=verify-full`, the root CA as PEM text, and a dedicated least-privilege runtime role. The
  expected role name is configurable (`IRP_DB_RUNTIME_ROLE`, default `irp_runtime`), and a loopback
  database is refused unless the operator declares a single-host deployment with
  `IRP_ALLOW_LOOPBACK_DATABASE=true`.
- **The preflight also gates self-hosted production.** It runs for a Vercel production build *and* for any
  deployment that sets `IRP_DEPLOYMENT_ENV=production`; local and preview builds stay unblocked.
- **Third-party analytics is opt-in.** `injectAnalyticsIntoHtml` / `injectSpeedInsightsIntoHtml` return the
  HTML unchanged unless `IRP_ANALYTICS_ENABLED=true`, so no external script or analytics provider is
  contacted by default.

- **The email relay is optional too.** `IRP_EMAIL_WEBHOOK_URL` is no longer a production requirement and
  is no longer part of the preflight's required set (when it is set it must still be https). Without a
  relay the API starts normally and `resolveEmailSender` returns `UnavailableEmailSender`, whose every
  `send()` throws: registration answers `emailDelivery: "failed"`, the account stays `pending` with no
  privileges, and `email.delivery_failed` is audited. Issue #412's property — never pretend an email was
  delivered — is preserved; what changed is that a missing relay no longer stops the deployment from
  running.

Vercel and Supabase remain supported deployment choices; they are no longer requirements, and neither is
any other external service: a deployment can run entirely on one machine with a local PostgreSQL.

### Verified local self-hosted run (2026-12-28, no external service)

PostgreSQL 16.16 in a local container with TLS and a locally generated CA, `roles.sql` +
`prisma migrate deploy` (12 migrations) + `runtime-grants.sql` (36 tables, 35 runtime SELECT grants,
migration history hidden), then the API built and started with
`IRP_DEPLOYMENT_ENV=production`, a loopback `DATABASE_URL`, `IRP_ALLOW_LOOPBACK_DATABASE=true`,
`DATABASE_CA_CERT` and **no** email relay:

- preflight: PASS (values redacted)
- `GET /api/v1/ready` → 200 `database: healthy` (~13 ms); `/api/v1/health` and `/api/v1/live` → 200
- metrics: `irp_dependency_ready{dependency="postgresql"} 1`, `irp_dependency_pool_max 3`, no failures
- bounded load test (`scripts/ops/db-connection-load-test.mjs`, 8 x 120): all 200, p50 23 ms / p95 158 ms,
  pool peak exactly 3
- database stopped → `ready` 503 `database: degraded` while `health` stayed 200; database restarted → 200
  `healthy` again
- no non-loopback socket was observed on the API process

## Provisioning is code, secrets are not

[infra/postgres/README.md](../../infra/postgres/README.md) indexes the executable artefacts:

- `infra/postgres/roles.sql` - creates/rotates `irp_migrator` (DDL, connection limit 4) and `irp_runtime`
  (DML only, connection limit 20, `statement_timeout=15s`, `idle_in_transaction_session_timeout=60s`,
  `lock_timeout=5s`, `application_name=irp-api`), locks down `public`, and pre-creates the trusted
  extensions. Passwords arrive only as `psql` variables; the script fails closed when either is missing.
- `infra/postgres/runtime-grants.sql` - the DML-only grant set plus `ALTER DEFAULT PRIVILEGES`, and it
  revokes `_prisma_migrations` from the application role. Run after every migration AND after every restore.
- `infra/postgres/verify.sql` - read-only assertions (TLS, least privilege, migration count, table
  reachability, RLS-without-policy, DDL refusal, connection budget). Non-zero exit on failure so a pipeline
  can gate on it. `-v ci_rehearsal=1` relaxes only the environment checks for the ephemeral CI container.

## What exists

- Managed PostgreSQL 17 on Supabase, project `irp-production`, region `eu-central-1`.
- All 12 Prisma migrations are applied. Read-only production verification on 2026-12-21 found 12 rows in
  `_prisma_migrations` with `finished_at` set and `rolled_back_at` null, including
  `20261220000000_seed_subscription_plans`, `20261221000000_device_telemetry` and the final
  `20261222000000_device_policies` migration (`DevicePolicy` table, RLS enabled, `irp_runtime_all` policy for
  `irp_runtime`, local file checksum matches the applied checksum).
- There are 36 public tables. **Open finding (2026-12-24):** the repository's own migrations enable RLS on
  only three of them (`DeviceCommand`, `DeviceTelemetry`, `DevicePolicy`). Replaying all 12 migrations into a
  fresh PostgreSQL 17 leaves 32 application tables without RLS, which contradicts the 2026-12-21 note that
  "RLS is enabled on all 36". Either the live project carries out-of-band DDL (schema drift that
  `prisma migrate diff` cannot see, because RLS is not expressed in `schema.prisma`) or that note was
  recorded from a different project. Re-verify with
  `psql "$ADMIN_URL" -v expected_migration_count=12 -f infra/postgres/verify.sql` before any further claim.
  The dangerous variant is the opposite one: a table with RLS **and no** `irp_runtime` policy returns zero
  rows to the API, so `infra/postgres/verify.sql` and `scripts/ops/db-preflight.mjs` both fail on it.
  Do not reapply migrations or recreate these tables.
- IRP connects directly as a database role; it does not use the Supabase REST API.
- No separate staging database is provisioned: `irp-production` is the only Supabase project connected here and Vercel Preview does not carry the Production-only API credentials. A distinct staging project/credentials requires owner approval and paid infrastructure and remains an open scope item for this issue.
- Roles: `postgres` is the migrator (owns the tables, runs `prisma migrate deploy`). `irp_runtime` is the
  application role: DML only, no DDL, no access to `_prisma_migrations`, connection limit 20, one allow policy
  per table. The owner set the `irp_runtime` password on 2026-12-20 (verified read-only:
  `SELECT rolname, rolpassword IS NOT NULL FROM pg_authid WHERE rolname = 'irp_runtime'` returns `true`); the
  password itself is not recorded anywhere in the repository or logs.

## Configuration record (owner actions as of 2026-12-21; secrets never go through chat, issues or CI logs)

1. ~~Set the runtime password~~ — done by the owner on 2026-12-20. Rotate in the Supabase SQL editor only if
   needed: `ALTER ROLE irp_runtime PASSWORD '<new random value>';`
2. Build the runtime URL from Supabase "Connect" (transaction pooler host, port 6543) with user
   `irp_runtime.<project-ref>` and `?sslmode=verify-full`. Do **not** add `sslrootcert=`: node-postgres reads
   that path from disk and a Vercel function bundle does not contain the file (the first connection fails with
   ENOENT). Add percent-encoded password only in Vercel or the local owner secret file, never here.
3. Vercel Production environment (Project `internet-resilience-platform-api`, team `quantoom`) — the same
   variables are required for a staging environment once one is provisioned, with staging-only values:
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

## Migration verification

`scripts/ops/verify-migrations.sh` runs the four proofs (empty, upgrade from the previous schema, drift,
rollback of the newest migration) against scratch databases it creates and drops, and prints one JSON
evidence line. CI runs it in the `Validate repository` job, so this is no longer a manual claim.

PostgreSQL 17.12 harness, 2026-12-24 (`status: ok`, exit 0):

```json
{"check":"migrations","status":"ok","migrations_total":12,"newest_migration":"20261222000000_device_policies",
 "empty_path":{"applied":12,"tables":36,"duration_ms":1415,"schema_digest":"9689ab11…e0c6"},
 "upgrade_path":{"base_applied":11,"final_applied":12,"tables":36,"previous_duration_ms":1354,
                 "upgrade_duration_ms":1320,"redeploy_duration_ms":1327,"schema_digest":"9689ab11…e0c6"},
 "drift":{"exit_code":0,"duration_ms":1297},
 "rollback":{"status":"ok","down_ms":32,"reapply_ms":1280}}
```

Both paths produced the same structural digest, so the upgrade path cannot drift from a fresh install.
Negative control: adding a column to `schema.prisma` without a migration flipped the same script to
`{"status":"schema_drift","drift":{"exit_code":2}}` with a non-zero exit, so the gate really gates.

Local migration-path verification against disposable PostgreSQL 16 on 2026-12-21:

- Empty database → all 12 migrations applied in 2.05 s; `prisma migrate diff --from-migrations ... --to-schema-datamodel ... --shadow-database-url ... --exit-code` reported no difference (exit 0).
- Upgrade from the previous 11-migration schema → 12th migration applied in 1.32 s, created `DevicePolicy` with
  RLS and the `irp_runtime` policy, 36 tables total.
- No schema drift or pending migration remains.

## Readiness semantics

`/api/v1/ready` reports `database: healthy` only after `checkDatabaseReady()` in
[../../packages/database/src/index.ts](../../packages/database/src/index.ts) completes an authenticated
round trip **and** proves the versioned schema is present (one canonical table per durable subsystem,
matched through a bound `text[]` parameter). Readiness used to run `SELECT 1` only: a reachable but
unmigrated database — the exact placeholder-database failure this issue exists to prevent — returned
`200 healthy`. `apps/api/src/db-readiness.integration.test.ts` and `scripts/ops/db-preflight.mjs` now
close that hole.

Verified against the live API in the 2026-12-24 harness (same build the container runs):

| Scenario | `/api/v1/ready` | `/api/v1/health` | `/api/v1/live` | `irp_dependency_ready` |
| --- | --- | --- | --- | --- |
| migrated database, TLS, `irp_runtime` | 200 `database: healthy` (+ `databaseLatencyMs`) | 200 | 200 | 1 |
| database process stopped | **503** `database: degraded` | 200 | 200 | **0** |
| `CONNECT` revoked from the role | **503** `database: degraded` | 200 | 200 | **0** |
| reachable database with 0 tables | **503** `database: degraded` | 200 | 200 | **0** |

The failure path logs `{"level":"warn","msg":"database readiness check failed", … }` with the error
**type/category only**; `irp_dependency_failures_total{dependency="postgresql",operation="readiness",
category="database"}` increments, which is what the alert rules read. Neither the log line nor the metrics
contain a URL, host, user, password or CA text (asserted by `pnpm ops:test`, and by grepping the runtime
log for the harness password: 0 matches).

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
- **Connection budget rule:** `warm instances x IRP_DB_POOL_MAX <= irp_runtime CONNECTION LIMIT`, and the
  managed server's own limit must stay above that. `scripts/ops/db-preflight.mjs` asserts the inequality
  against the live server before a release; `scripts/ops/db-connection-load-test.mjs` measures the peak.
- Operator load test (`pnpm db:loadtest`): fixed worker count against any deployment, samples
  `/api/v1/metrics` and (optionally) `pg_stat_activity` through a separate administrative URL, and fails on
  a bound breach, an unexpected 5xx class or a request slower than `MAX_LATENCY_MS`. Output is counts,
  percentiles and pool gauges — no URL, no credential, no response body.
- 2026-12-24 harness measurements (real API process, real PostgreSQL 17 over TLS, role `irp_runtime`):

```json
{"concurrency":64,"requests":9000,"statuses":{"200":9000},"latency_ms":{"p50":15,"p95":52,"p99":81,"max":151},
 "pool":{"reported_max":2,"total_peak":2,"idle_peak":2,"waiting_peak":62,"server_side_peak":2}}
```

  9 000 requests at 64-way concurrency kept the server-side `irp_runtime` backend count at exactly the
  configured bound (`pg_stat_activity` sampled from a *different* role), `waiting` peaked at 62 callers
  that were served as soon as connections freed, and no request exceeded 151 ms. Two simultaneously warm
  instances with `IRP_DB_POOL_MAX=3` produced server-side peak 5-6 = the sum of both per-instance bounds,
  which is the multiplication the budget rule above is about.
- Transaction-pooling compatibility: the API and the migrations use no session state that a transaction
  pooler discards — audit on 2026-12-24 found no `LISTEN`/`PGnotify`, no `pg_advisory_lock`, no
  `SET LOCAL`/`SET SESSION`, no `CREATE TEMP`, no `PREPARE`/cursor usage in `apps/api/src`,
  `packages/database/src` or the migration SQL. Role-level timeouts in `infra/postgres/roles.sql` are used
  for the same reason (a pooler resets session settings). `IRP_DB_STATEMENT_TIMEOUT_MS=0` remains the
  escape hatch for poolers that reject the startup parameter.
- Not yet measured: concurrency with real Vercel invocations and real Supabase latency. Re-run the same
  script against the deployed URL once `DATABASE_URL` exists there.

## Operational alerts (database unavailability, saturation, backups)

Two defects found while verifying the rules shipped by PR #695 — both made an alert unable to fire, and
both are now covered by `promtool test rules`:

1. `IRPProductionDatabasePoolSaturated` divided two gauges with different label sets
   (`state="total"` on one side only). Prometheus 1-to-1 matching then produced an empty vector, so the
   alert could never fire. Fixed with `/ ignoring(state)`.
2. `IRPProductionDatabaseReadinessSlow` computed `histogram_quantile` over
   `irp_dependency_latency_ms_bucket`, but that histogram is recorded in **milliseconds** with prom-client's
   default second-shaped buckets (`0.005 … 10`). Every reading above 10 ms landed only in `+Inf`, clamping
   the quantile to 10 and making a `> 2000` threshold unreachable. `packages/telemetry/src/index.ts` now
   declares millisecond buckets up to 30 s, and the rule groups by `(le, job, instance)` so the alert
   keeps the labels needed for routing instead of losing them in the aggregation.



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

Both files are unit-tested, not just reviewed: `ops/observability/prometheus/tests/*.test.yml` run under
`promtool test rules` (in CI via `prom/prometheus:v3.5.0`) and assert that each alert fires, carries the
expected labels/annotations, and resolves. `pnpm ops:test` additionally fails the build if a rule references
a series that neither `@irp/telemetry` nor the backup job emits — the class of mistake that made the two
rules above silent.

Rules (`ops/observability/prometheus/irp-database-alerts.yml`):

| Alert | Condition | Severity |
| --- | --- | --- |
| `IRPProductionApiDown` | `up{job="irp-api"} == 0` for 2 m | critical |
| `IRPProductionDatabaseUnavailable` | `irp_dependency_ready{dependency="postgresql"} == 0` for 2 m (matches `/api/v1/ready` 503 `database: degraded`) | critical |
| `IRPProductionDatabaseReadinessSlow` | p95 `irp_dependency_latency_ms{dependency="postgresql",operation="readiness",status="success"}` > 2000 ms for 5 m | warning |
| `IRPProductionDatabasePoolSaturated` | `total / max(IRP_DB_POOL_MAX, 1) >= 0.8` for 5 m | warning |
| `IRPProductionDatabasePoolWaiting` | `waiting > 0` for 2 m (callers fail with 503 after the 5 s connection timeout) | warning |

Rules (`ops/observability/prometheus/irp-database-backup-alerts.yml`, fed by the batch jobs):

| Alert | Condition | Severity |
| --- | --- | --- |
| `IRPDatabaseBackupNotReporting` | `absent(irp_db_backup_last_success_timestamp_seconds)` for 15 m | critical |
| `IRPDatabaseBackupMissingPerEnvironment` | no production backup series inside 30 m | critical |
| `IRPDatabaseBackupFailed` | `irp_db_backup_last_run_success == 0` for 5 m | critical |
| `IRPDatabaseBackupStale` | `time() - last_success > 90000` for 10 m (daily schedule + slack) | critical |
| `IRPDatabaseBackupShrunk` | new dump < 10 % of the previous day for 30 m | warning |
| `IRPDatabaseRestoreDrillStale` | last verified rehearsal older than 50 days | warning |

The backup series come from `scripts/ops/db-backup.sh` / `scripts/ops/db-restore-rehearsal.sh` through a
node_exporter textfile directory or the Pushgateway (`ops/observability/docker-compose.yml` service
`pushgateway`, scraped by the `irp-db-batch` job in `prometheus.yml`). They contain timestamps, sizes and
counts only — never a URL, credential or row.

Alert annotations point operators at `/api/v1/ready`, the provider status page, the `irp_runtime` connection
limit and the runtime logs. They never include credentials or connection strings. Wiring the hosted
Alertmanager routing (receiver, escalation, on-call rota) remains an owner deployment step; the rules,
metrics and tests are in the repository.

## Backup, retention and restore procedure

Supabase's free plan has no scheduled backup, so the repository carries the tooling and the owner schedules
it. Do not call #411 done until a drill has run against the real project.

### Take a backup

```bash
BACKUP_DATABASE_URL="<owner secret store>" BACKUP_DIR=/var/backups/irp IRP_ENVIRONMENT=production \
  RETENTION_DAYS=7 RETENTION_MIN_KEEP=7 pnpm db:backup
```

`scripts/ops/db-backup.sh` dumps custom format, `pg_restore --list`-verifies the archive is readable and
non-empty, records a SHA-256, holds an `flock` so two runs cannot collide, writes dumps `0600`, applies
retention **by age and by count** (it never deletes below `RETENTION_MIN_KEEP`, so a short window cannot
destroy the only copy) and publishes `irp_db_backup_*` metrics to a textfile directory and/or Pushgateway.
Use an administrative/migrator URL: the application role is denied `_prisma_migrations` by design.

Scheduling: `infra/systemd/irp-db-backup.timer` (hourly at :15, `Persistent=true`, unprivileged
`irp-backup` user, `ProtectSystem=strict`) with the credential in `/etc/irp/db-backup.env` — template
`infra/systemd/irp-db-backup.env.example`.

### Restore procedure (incident)

1. Stop the API (or keep it pointed at the old database) and provision an **empty** database.
2. `pg_restore --dbname="$TARGET" --no-owner --no-privileges --exit-on-error <archive>` — the same
   invocation the rehearsal script uses (skipping the dump's `CREATE SCHEMA public` entry).
3. **Re-create the extensions** (`citext`, `uuid-ossp`) — a schema-scoped dump does not carry them.
4. Apply `infra/postgres/roles.sql` (rotation) and then `infra/postgres/runtime-grants.sql`. A `--no-privileges`
   dump carries **no ACLs**, so without this step the restored database is structurally perfect and the API
   still reports `database: degraded`. The 2026-12-24 rehearsal measured exactly this: immediately after the
   restore `has_table_privilege('irp_runtime', '"User"', 'SELECT')` was `false`; after the grants step it was
   `true` and the migration history stayed hidden from the application role.
5. `psql "$ADMIN_URL" -v expected_migration_count=12 -f infra/postgres/verify.sql`.
6. Point `DATABASE_URL` at the restored database, start the API, and require
   `GET /api/v1/ready` → 200 `database: healthy` before reopening traffic.

### Rehearse (weekly, isolated)

```bash
SOURCE_DATABASE_URL="<production, read enough for pg_dump>" TARGET_DATABASE_URL="<empty scratch db>" \
  MIGRATOR_DATABASE_URL="<empty scratch db>" RUNTIME_TARGET_DATABASE_URL="<scratch db as irp_runtime>" \
  APPLY_GRANTS=1 IRP_MIGRATOR_ROLE=irp_migrator IRP_ENVIRONMENT=production pnpm db:restore:rehearsal
```

`scripts/ops/db-restore-rehearsal.sh` refuses identical source/target endpoints, refuses a non-empty
target, recreates extensions, restores, then verifies **data** (per-table row counts), **schema**
(columns/indexes/RLS/enum digest) and **version** (`_prisma_migrations` name+checksum), and with
`APPLY_GRANTS=1` proves the application role can read the restored tables. It publishes
`irp_db_restore_drill_last_success_timestamp_seconds` so `IRPDatabaseRestoreDrillStale` fires when nobody
has rehearsed.

Harness evidence (PostgreSQL 17.12, 294 seeded rows of synthetic fixture data from
`scripts/ops/fixtures/rehearsal-seed.sql`, isolated empty target):

```json
{"check":"restore_rehearsal","status":"ok","backup_seconds":1,"restore_seconds":0,"tables_verified":36,
 "rows_verified":294,"migrations_verified":12,"extensions_recreated":2,"dump_bytes":99118,
 "schema_digest_match":"true","grants":"applied_and_verified"}
```

Backup evidence from the same run: 99 481-byte archive, 216 TOC objects, 12 applied migrations,
SHA-256 recorded, retention verified with 6 dumps (3 deleted, 3 retained with
`RETENTION_DAYS=7 RETENTION_MIN_KEEP=3`) and again with an all-old set (deletion stopped at the floor).
Negative controls: an identical source/target pair exits 2, and a populated target exits 2 with the table
count it refused to overwrite.

The **same rehearsal now runs on every CI push** in the `Validate repository` job, together with
`infra/postgres/verify.sql`, so "we can restore" stays a tested claim instead of a remembered one.

Rehearsing against real Supabase production data still needs the owner's credentials and an isolated
target; its timing on production-sized data is the remaining open item.

## Acceptance status

| Criterion | Status | Evidence |
| --- | --- | --- |
| Empty and upgrade migrations pass | **done** (repo) | `pnpm db:migrations:verify` + CI job; digests equal; drift exit 0 |
| Restore rehearsal in isolation, schema+data verified | **done** (repo harness + CI) | JSON above; grants step proven; real-project drill pending owner |
| Concurrent load within configured connection limits | **done** (repo harness) | 9 000 req @ 64 concurrency, server-side peak = pool bound |
| Database failures degrade readiness accurately | **done** (repo) | 503 table above, both outage variants, plus unmigrated schema |
| Alerts cover outage and saturation | **done** (repo) | 11 rules, `promtool test rules` green in CI; two dead rules fixed |
| Staging + production environments provisioned | **blocked on owner** | staging needs a second managed project + credentials (paid infra approval) |
| Production `/api/v1/ready` healthy on the intended deployment | **blocked on owner** | Vercel `DATABASE_URL` absent; commit-signature deployment policy |
| No secrets in repository or CI output | **done** | `pnpm ops:test` leak canaries; scripts print allowlisted fields only |

## Owner actions to close #411

1. Add Vercel Production `DATABASE_URL` (transaction-pooler URL, `irp_runtime.<ref>` user,
   `sslmode=verify-full`, no `sslrootcert`) marked **Sensitive**; `DATABASE_CA_CERT` is already configured.
2. Resolve the commit-signature policy so `main` deploys (`web_commit_signoff_required` is enabled on the
   repository; the DCO check is also in CI).
3. Deploy, then run `pnpm db:preflight` and `pnpm db:loadtest` against `https://internet-resilience-platform-api.vercel.app`
   and record both JSON lines on #411.
4. Approve/provision a staging database (separate Supabase project, separate role passwords,
   `IRP_ENVIRONMENT=staging`) and run `infra/postgres/roles.sql` + `runtime-grants.sql` there.
5. Install the backup/rehearsal timers on a trusted host (`infra/systemd/irp-db-*.timer`) with
   off-box copy of `BACKUP_DIR`, and scrape the pushgateway job so the backup alerts have data.
6. Re-verify the live RLS position (the 32-table finding above) and decide whether legacy tables get RLS in
   a new migration.
7. Replace the `IRP_EMAIL_WEBHOOK_URL` placeholder with a real HTTPS relay before accepting real users.

## Provisioning and least privilege — verified 2026-12-24

`roles.sql`, `runtime-grants.sql` and `verify.sql` describe the environment that used to exist only as
prose in this runbook. Apply them per environment (`staging`, then `production`) with a privileged role;
passwords arrive only as `psql` variables and are never written to a file, a terminal transcript or a log.
`infra/postgres/README.md` is the operator entry point.

The role model the API expects:

| Role | Purpose | Limits |
| --- | --- | --- |
| `irp_migrator` | owns the schema, runs `prisma migrate deploy` | non-superuser, `CONNECTION LIMIT 4`, never used by the API |
| `irp_runtime` | the only role the API connects as | `CONNECTION LIMIT 20`, DML only, no DDL, no `_prisma_migrations`, role-level `statement_timeout=15s`, `idle_in_transaction_session_timeout=60s`, `lock_timeout=5s`, `application_name=irp-api`, TLS-only `pg_hba` |

Verification on 2026-12-24 against a fresh provisioning (`psql "$URL" -v expected_migration_count=12 -f infra/postgres/verify.sql`, exit 0):

```text
PASS: TLS TLSv1.3 / cipher TLS_AES_256_GCM_SHA384
PASS: irp_runtime is least-privilege (connection limit 20; role settings: statement_timeout=15s,
      idle_in_transaction_session_timeout=60s, lock_timeout=5s, application_name=irp-api)
PASS: 12 applied migrations, 0 failed/rolled back
PASS: 35 tables reachable by irp_runtime (32 without RLS, reported as advisories)
PASS: irp_runtime is denied DDL
```

Negative controls proving the gate bites (each exited non-zero): an inflated `expected_migration_count`,
a table with RLS enabled but no `irp_runtime` policy, and `GRANT CREATE ON SCHEMA public TO irp_runtime`.
As `irp_runtime` itself: application reads succeed, `SELECT … FROM "_prisma_migrations"` returns
`permission denied`, `CREATE TABLE` is denied, and a non-TLS connection is refused by the server.

`roles.sql` refuses to mutate a superuser, which is what stops it from rotating a provider admin account
(`postgres`, `supabase_admin`) on Supabase and locking the operator out of their own control plane. Two
negative controls confirmed the refusal and a non-zero exit; a re-apply with the intended non-superuser
`irp_migrator` is a no-op that rotates credentials in place.

The complete sequence was then exercised on a fresh empty database exactly as documented, including the
part that used to be an assumption: `prisma migrate deploy` run **as `irp_migrator`** applied all 12
migrations (the trusted-extension path works for a non-superuser holding `CREATE` on schema `public`),
`runtime-grants.sql` produced `36 tables / 35 runtime grants / migration history hidden`, and
`verify.sql` exited 0. `db-preflight.mjs` against that environment reported `status: pass` with 0 failed
checks and 35 reachable tables.

**Open provisioning question.** The repository's migrations enable RLS only on `DeviceCommand`,
`DeviceTelemetry` and `DevicePolicy`, so a fresh replay leaves 32 of 35 application tables without RLS.
That does not match the 2026-12-21 note in this file claiming RLS on all 36 tables. Either the live project
has out-of-band DDL (invisible to `prisma migrate diff`, because RLS is not modelled in `schema.prisma`)
or that note was recorded from another project. `verify.sql` re-tests this in seconds; run it against
production and reconcile whichever way it lands. Do **not** "fix" it by enabling RLS without also adding a
policy for `irp_runtime` — that combination returns zero rows to the API and would put
`/api/v1/ready` into a permanent 503.

## Migration verification (`scripts/ops/verify-migrations.sh`)

One command, four proofs, all on scratch databases that the script creates and drops: empty database,
upgrade from the previous schema (N-1 then N), drift against `schema.prisma`, and the newest migration's
rollback file followed by a re-apply. stdout is a single JSON line (counts, durations and a structural
md5 digest of columns, indexes, RLS flags and enum labels); nothing verbose and no URL is printed.

PostgreSQL 17.12, 2026-12-24 (exit 0):

```json
{"check":"migrations","status":"ok","migrations_total":12,"newest_migration":"20261222000000_device_policies",
 "empty_path":{"applied":12,"tables":36,"duration_ms":1415,"schema_digest":"9689ab11…"},
 "upgrade_path":{"base_applied":11,"final_applied":12,"tables":36,"previous_duration_ms":1354,
                 "upgrade_duration_ms":1320,"redeploy_duration_ms":1327,"schema_digest":"9689ab11…"},
 "drift":{"exit_code":0,"duration_ms":1297},
 "rollback":{"status":"ok","down_ms":32,"reapply_ms":1280}}
```

The two digests match, so the upgrade path and a from-zero install converge on the same schema. Negative
control: adding a column to `schema.prisma` without a migration produced
`{"status":"schema_drift","drift":{"exit_code":2}}` and exit 1. The CI `Validate repository` job now runs
this script, and `ci.yml` supplies only an ephemeral service-container credential.

## Live preflight (`scripts/ops/db-preflight.mjs`)

Runs against a **reachable** database using the same `resolvePostgresConnection()` path the API uses, so it
tests the real thing: `DATABASE_URL` hygiene (protocol, not loopback, `sslmode=verify-full`), the presence
of `DATABASE_CA_CERT`, TLS actually negotiated, protocol ≥ 1.2, the connecting role is the expected
least-privilege role and not a superuser, the role has a connection limit, `IRP_DB_POOL_MAX` fits inside
it, `warm instances × IRP_DB_POOL_MAX` fits inside it, the role timeouts are in force, every application
table is readable by the application role, no table has RLS without a policy, a transaction round trip
works, and `_prisma_migrations` is **denied**. All checks passed on 2026-12-24 (`TLSv1.3`, role
`irp_runtime`, limit 20, pool 3, 6 assumed instances → 18 ≤ 20, 35 tables probed). Failures are reported as
`sqlstate` codes only — the URL, user, password and CA text are never serialised, which `pnpm ops:test`
asserts with a canary secret.

## Backups, retention and scheduling (`scripts/ops/db-backup.sh`)

```bash
BACKUP_DATABASE_URL=... BACKUP_DIR=/var/backups/irp IRP_ENVIRONMENT=production pnpm db:backup
```

Custom-format dump, `pg_restore --list` archive verification, SHA-256, retention by **age and count**
(never deleting below `RETENTION_MIN_KEEP`), `flock` so two runs cannot overlap, `0600` dump permissions,
`DATABASE_CA_CERT` materialised to a temporary 0600 PEM when `PGSSLROOTCERT` is unset, and publication of
`irp_db_backup_*` series to a textfile directory and/or Pushgateway. Evidence from 2026-12-24:

```json
{"check":"backup","status":"ok","duration_seconds":0,"size_bytes":99481,"archive_objects":216,
 "tables_in_archive":36,"applied_migrations":12,"approx_live_rows":294,"sha256":"e3658f9d…",
 "files_retained":3,"files_deleted":3,"retention_days":7,"retention_min_keep":3}
```

Retention was exercised with a mix of fresh and stale files (three stale removed, three newest kept) and
with an all-stale directory, where deletion stopped at the `RETENTION_MIN_KEEP` floor rather than emptying
the backup dir. `infra/systemd/irp-db-backup.{service,timer}` runs it hourly (`:15`, `Persistent=true`) as
an unprivileged `irp-backup` user with `ProtectSystem=strict`; `infra/systemd/irp-db-backup.env.example`
shows the file layout. Keep an off-site copy of `BACKUP_DIR`: local retention alone is not a backup
strategy.

## Restore procedure and rehearsal

Rehearse into an empty, isolated database:

```bash
SOURCE_DATABASE_URL=... TARGET_DATABASE_URL=... MIGRATOR_DATABASE_URL=... \
RUNTIME_TARGET_DATABASE_URL=... APPLY_GRANTS=1 IRP_MIGRATOR_ROLE=irp_migrator pnpm db:restore:rehearsal
```

The script refuses an identical source/target and a non-empty target, recreates the source's extensions,
restores, then compares per-table row counts, a structural digest and the `_prisma_migrations`
name+checksum list, and (with `APPLY_GRANTS=1` + `RUNTIME_TARGET_DATABASE_URL`) re-applies
`infra/postgres/runtime-grants.sql` and proves the application role can read every restored table. From
2026-12-24:

```json
{"check":"restore_rehearsal","status":"ok","backup_seconds":1,"restore_seconds":0,"tables_verified":36,
 "rows_verified":294,"migrations_verified":12,"extensions_recreated":2,"dump_bytes":99118,
 "schema_digest_match":"true","grants":"applied_and_verified"}
```

**The grants step is not optional.** A `--no-privileges` dump carries no ACLs: immediately after the
restore `has_table_privilege('irp_runtime','"User"','SELECT')` measured `false`, and only after
`runtime-grants.sql` did it become `true` (with `_prisma_migrations` still hidden). A restore that skips
step 4 produces a structurally perfect database the API cannot use — which is precisely why the drill must
be run with `APPLY_GRANTS=1`.

For an actual incident, restore into a fresh empty database using the same `pg_restore` invocation, apply
`roles.sql` + `runtime-grants.sql`, run `verify.sql`, then point the API at it and require
`GET /api/v1/ready` → 200 `database: healthy` before reopening traffic. Never restore over a populated
environment. The weekly drill timer is `infra/systemd/irp-db-restore-rehearsal.timer` (Saturday 04:40 UTC),
and it publishes `irp_db_restore_drill_last_success_timestamp_seconds` so `IRPDatabaseRestoreDrillStale`
fires when nobody has rehearsed.

## Connection limits and load verification (`scripts/ops/db-connection-load-test.mjs`)

Drives a deployed URL with a fixed concurrency, samples `GET /api/v1/metrics` and (optionally)
`pg_stat_activity` through a separate administrative URL, and fails on a bound breach, a timeout, or an
unexpected 5xx class. Output is counts, percentiles and pool gauges only. Results against the built API on
2026-12-24:

| Run | Requests | Concurrency | Statuses | p50 / p95 / max (ms) | Pool max | Client peak | Server-side peak |
| --- | --- | --- | --- | --- | --- | --- | --- |
| single instance | 9 000 | 64 | 9 000 × 200 | 15 / 52 / 151 | 2 | 2 | 2 |
| two warm instances (`IRP_DB_POOL_MAX` 2 + 3) | 2 × 1 600 | 80 each | all 200 | ≤ 541 | 2 / 3 | ≤ bound | 5 |

Server-side counts come from `pg_stat_activity` as a *different* role, so the bound is confirmed by the
database rather than merely reported by the client; the combined peak equals the sum of the per-instance
bounds, which is the multiplication in `warm instances × IRP_DB_POOL_MAX ≤ role CONNECTION LIMIT`. Under
saturation `waiting` reached 62 callers while `total` stayed at the bound, and the API answered in
milliseconds rather than queueing. Not yet measured: real Vercel invocation counts and real Supabase
latency — re-run the same command against the deployed URL once `DATABASE_URL` exists there.

Pools never wait forever: `connectionTimeoutMillis` 5 s, `statement_timeout` 15 s (role-level, which is
what survives a transaction pooler), and `IRP_DB_STATEMENT_TIMEOUT_MS=0` remains the opt-out for poolers
that reject the startup parameter.

## Alert rules are unit-tested

`ops/observability/prometheus/tests/irp-database-alerts.test.yml` and
`irp-database-backup-alerts.test.yml` are `promtool test rules` suites covering every rule in both files,
including a resolve assertion (the availability alert must clear when readiness recovers) and the
`absent()`/`absent_over_time()` cases for a backup job that stopped reporting. Validated with promtool
3.5.0 on 2026-12-24: `SUCCESS: 5 rules` + `SUCCESS: 6 rules`, both test files `SUCCESS`. `pnpm ops:test`
also asserts that alerts reference only series that `@irp/telemetry` or the backup job actually emits.

Two defects this testing found (both shipped in PR #695, both silently unable to fire) are fixed in
`ops/observability/prometheus/irp-database-alerts.yml` and `packages/telemetry/src/index.ts`: the
pool-saturation vector division, and millisecond latency recorded against second-shaped histogram buckets.
The latency rule additionally now groups by `(le, job, instance)` so the alert keeps routing labels.

## Readiness semantics (what `healthy` actually claims)

`/api/v1/ready` calls `repos.ping()` and `checkDatabaseReady()`: an authenticated round trip **plus** proof
that one canonical table per durable subsystem exists (`REQUIRED_SCHEMA_TABLES` in
`packages/database/src/index.ts`). Readiness used to run `SELECT 1` only, so a reachable database with
zero tables reported `200 database: healthy` — verified during this work against an unmigrated scratch
database, which is exactly the placeholder-database failure mode #411 exists to prevent.

Measured on 2026-12-24 against the built API and a real PostgreSQL 17 over TLS:

| Scenario | `/api/v1/ready` | `/api/v1/health` | `/api/v1/live` | `irp_dependency_ready` |
| --- | --- | --- | --- | --- |
| migrated database, TLS, `irp_runtime` | 200 `database: healthy` | 200 | 200 | 1 |
| `POSTGRES` process stopped | 503 `database: degraded` | 200 | 200 | 0 |
| `CONNECT` revoked + backends terminated | 503 `database: degraded` | 200 | 200 | 0 |
| reachable database with zero tables | 503 `database: degraded` | 200 | 200 | 0 |
| after recovery | 200 `database: healthy` | 200 | 200 | 1 |

Failures increment `irp_dependency_failures_total` with `category="database"` (transport) or
`category="authorization"` (revoke), and the degraded path keeps the warning log to the error type,
message and category. Grepping the API logs for the harness password returned zero matches, and
`pnpm ops:test` fails the build if a canary credential ever appears in a script's stdout/stderr.

## Staging

No separate staging database exists: the owner has one Supabase project, and provisioning a second (or a
branch) is a paid, approval-gated action outside this session's authority. The repository side is ready —
`roles.sql`, `runtime-grants.sql` and `verify.sql` are environment-agnostic, `Vercel` staging/preview
reuse the same variable names, and `IRP_ENVIRONMENT` already labels backup metrics so staging and
production alerts stay separable. To create it: provision the project, run the three SQL files once each
with **distinct** passwords, deploy with `DATABASE_URL`/`DATABASE_CA_CERT` pointing at it, then run
`verify.sql`, `db-preflight.mjs` and `db-connection-load-test.mjs` before production.

## Non-superuser rehearsal (issue #735, 2026-12-26)

Run on a local PostgreSQL 17.12 with TLS (private CA) and a `CREATEROLE CREATEDB` non-superuser admin.
This is a production-shaped local server, **not** the hosted environment.

Defects found and fixed. The earlier evidence in this document did not exercise a non-superuser admin:

- `roles.sql` aborted with `Only roles with the SUPERUSER attribute may change the SUPERUSER attribute`.
- `verify.sql` could not read `_prisma_migrations`.
- `verify.sql` reported `PASS: irp_runtime is denied DDL` although the admin could not `SET ROLE` at all.
- The restore rehearsal failed with `must be owner of schema public`.

After the fixes: all five `verify.sql` checks passed on the source and the restored database; restore
verified 36 tables, 294 seeded rows and 12 migrations with a matching schema digest; preflight passed
with `IRP_DB_POOL_MAX=3`; 1000 readiness requests at concurrency 50 all returned 200 with at most 3
server connections; readiness returned 503 with the database stopped or the password wrong and 200
after recovery.

Migrations were applied with `psql` in that run because the Prisma schema engine could not be
downloaded. CI applies them with `prisma migrate deploy`.

## Hosted state check (issue #735, 2026-12-27, read-only)

Observed through the Supabase and Vercel connectors. Nothing was changed and no secret value was read.

**Supabase `irp-production`** (eu-central-1, PostgreSQL 17.12, healthy):

- All 12 migrations in `_prisma_migrations` are finished and none rolled back, through `20261222000000_device_policies`. `DeviceCommand`, `DeviceTelemetry` and `DevicePolicy` exist. Row-level security is enabled on every public table.
- `SubscriptionPlan` has 2 rows. Every other table is empty, so there is no production traffic yet.
- `irp_runtime` exists: not superuser, no CREATEROLE, no CREATEDB, no BYPASSRLS, no REPLICATION.
- `irp_migrator` does not exist, so migrations were applied by the `postgres` role. The separate migration credential is not in place.
- Server `ssl` is on. `max_connections` is 60 with 14 sessions open at the time of the check.
- The only security advisory is informational: `_prisma_migrations` has RLS enabled and no policies.
- No staging project exists.

**Vercel `internet-resilience-platform-api` (Production):**

- Variables present (names only): `DATABASE_URL`, `DATABASE_CA_CERT`, `IRP_DB_POOL_MAX`, `IRP_EMAIL_WEBHOOK_URL`, `IRP_PUBLIC_BASE_URL`, `JWT_SECRET`, `REMOTE_CLIENT_CREDENTIAL_KEY`, `REMOTE_CLIENT_REFRESH_KEY`.
- The latest production deployment is READY from `main` at `522189f2`.
- Not verified: the host, port and role inside `DATABASE_URL` (needs decryption), and `/api/v1/ready` (not reachable from the check environment).

**Superseded on 2026-12-28:** issue #735 was re-scoped to self-hosted certification and closed. A hosted deployment is optional; if one is ever wanted again, its provider-specific items (separate migration credential on the provider, staging database, provider backup/retention, restore rehearsal against the real provider, readiness/load/alerts on that deployment) belong in a new issue.

## Live readiness check (issue #735, 2026-12-27, read-only)

Observed live against `https://internet-resilience-platform-api.vercel.app`. Nothing was changed and no secret value was read or printed.

- `GET /api/v1/ready` → **503** `{"state":"degraded","checks":{"api":"healthy","database":"degraded"}}`. `GET /api/v1/health` and `GET /api/v1/live` → 200 (api/process healthy; only the database degraded).
- `GET /api/v1/metrics` → `irp_dependency_ready{dependency="postgresql"} 0`; 22 readiness failures recorded, all with `category="authentication"`; failure latency ~1.3 s average per probe (sum 28.5 s over 22 failures); `irp_dependency_pool_max{dependency="postgresql"} 3` with pool total 0 / waiting 0 at scrape time. No failure carries a URL, host, user, password or CA text.
- Bounded load test (`scripts/ops/db-connection-load-test.mjs`): 8 concurrent workers x 48 requests against `/api/v1/ready` → all 48 **503**, latency p50 1.6 s / p95 3.8 s / max 3.9 s (budget 15 s, none hung), pool reported max 3, per-instance total peak 3, waiting peak 1, server-side peak 0 (no observer URL available). Output: `{"check":"connection_load_test","status":"fail",...,"problems":["no request succeeded"]}` — every request failed because the database is unreachable, which is the expected bounded behaviour while the database is down.

Interpretation: the deployment is not healthy. The readiness path degrades correctly (503 + `irp_dependency_ready` 0 + the failure counter), but for an **authentication** failure, not for an outage: the `DATABASE_URL` credentials in the Vercel Production environment do not authenticate against `irp-production` (wrong password/role/host in the URL, or the role password was rotated since the URL was set). The exact value is not known here and is not read or printed; the Vercel CLI in this environment answers `Not authorized` and the Vercel/Supabase MCP connectors are not connected, so the fix is owner-gated.

**Owner action needed:** re-check `DATABASE_URL` in the hosting provider's secret-management UI (transaction-pooler host, port 6543, `irp_runtime.<project-ref>` user, `sslmode=verify-full`, no `sslrootcert`) or rotate the `irp_runtime` password to match, then re-run this check: `/api/v1/ready` must return 200 `database: healthy`, and the degraded path must return 503 while the database is stopped or credentials are wrong. Issue #735 was closed on 2026-12-28 as self-hosted certification; the hosted deployment remains uncertified and optional.
