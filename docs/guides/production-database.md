# Production database runbook (issue #411)

Status: the database and schema exist; the items under "Owner actions" still need the owner. Nothing here is
evidence that `/api/v1/ready` is healthy in production until that check has actually passed.

## What exists

- Managed PostgreSQL 17 on Supabase, project `irp-production`, region `eu-central-1`.
- All 11 Prisma migrations are applied (read-only verification on 2026-12-20: 11 rows in `_prisma_migrations` with
  `finished_at` set and `rolled_back_at` null, including `20261220000000_seed_subscription_plans` and
  `20261221000000_device_telemetry`).
- `DeviceCommand`, `DeviceTelemetry`, `Subscription`, `Entitlement`, `SubscriptionPlan`, `Device` and `User` exist
  with RLS enabled. Do not reapply migrations or recreate these tables.
- IRP connects directly as a database role; it does not use the Supabase REST API.
- Roles: `postgres` is the migrator (owns the tables, runs `prisma migrate deploy`). `irp_runtime` is the
  application role: DML only, no DDL, no access to `_prisma_migrations`, connection limit 20, one allow policy per
  table. The owner set the `irp_runtime` password on 2026-12-20 (verified read-only:
  `SELECT rolname, rolpassword IS NOT NULL FROM pg_authid WHERE rolname = 'irp_runtime'` returns `true`); the
  password itself is not recorded anywhere in the repository or logs.

## Owner actions (secrets never go through chat, issues or CI logs)

1. ~~Set the runtime password~~ — done by the owner on 2026-12-20. Rotate in the Supabase SQL editor only if needed:
   `ALTER ROLE irp_runtime PASSWORD '<new random value>';`
2. Build the runtime URL from Supabase "Connect" (transaction pooler host, port 6543) with user
   `irp_runtime.<project-ref>` and `?sslmode=verify-full`. Do **not** add `sslrootcert=`: node-postgres reads that
   path from disk and a Vercel function bundle does not contain the file (the first connection fails with ENOENT).
3. In Vercel (Project, Settings, Environment Variables, Production):
   - `DATABASE_URL` = the URL above (mark Sensitive).
   - `DATABASE_CA_CERT` = the full text of the Supabase root CA (Supabase, Settings, Database, SSL configuration,
     "Download certificate"), including the `-----BEGIN CERTIFICATE-----` / `-----END CERTIFICATE-----` lines. It is a
     public certificate, not a secret. `\n`-escaped single-line values are accepted. With it set, the API verifies the
     server certificate against exactly this CA with hostname checking (verify-full).
   - `IRP_DB_POOL_MAX` (start with 3: every Vercel instance holds its own pool, and the API builds up to two). Already
     present in Production.
   - `IRP_EMAIL_WEBHOOK_URL` (required by `scripts/validate-production-api-env.mjs`; required for the deployment
     environment schema even though it is not database configuration).
   If connections fail with "unsupported startup parameter: statement_timeout", set `IRP_DB_STATEMENT_TIMEOUT_MS=0` and
   run `ALTER ROLE irp_runtime SET statement_timeout = '15s';` instead.
   Containers and VMs may keep using `sslrootcert=<path>` when the CA file is present in the image.
4. Schema state is already current (11/11 migrations). Do not run migrations or alter the schema as part of this
   configuration task.
5. After the production variables are configured and a signed-off production commit is deployed, verify
   `GET /api/v1/ready` returns 200 with `database: healthy`.

### Verified Vercel state on 2026-12-20 (read-only, no secret values read)

- Project `internet-resilience-platform-api` exists in Vercel team `quantoom` (root directory `apps/api`,
  production branch `main`); the earlier note that the connected account exposed no IRP project is superseded.
- Production environment has `JWT_SECRET`, `REMOTE_CLIENT_CREDENTIAL_KEY`, `REMOTE_CLIENT_REFRESH_KEY`,
  `IRP_PUBLIC_BASE_URL`, `IRP_DB_POOL_MAX` and GrowthBook variables.
- Missing in Production: `DATABASE_URL`, `DATABASE_CA_CERT`, `IRP_EMAIL_WEBHOOK_URL`.
- The project's production URL currently returns 404 `DEPLOYMENT_NOT_FOUND`; recent Production deployments were
  blocked because the commit signature could not be verified (unsigned `main` commits vs the project's deployment
  policy). That policy has to be satisfied (signed commits or an owner-approved policy change) before readiness can
  be verified.

## Device command schema verification (PR #591)

Re-verified read-only on 2026-12-20 (first checked 2026-12-10):

```sql
SELECT count(*) FROM "_prisma_migrations"
 WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL; -- 11
SELECT to_regclass('public."DeviceCommand"');              -- public."DeviceCommand"
SELECT relrowsecurity FROM pg_class
 WHERE oid = '"DeviceCommand"'::regclass;                 -- true
SELECT policyname, roles FROM pg_policies
 WHERE tablename = 'DeviceCommand';                       -- irp_runtime_all {irp_runtime}
SELECT relname, relrowsecurity FROM pg_class
 WHERE relname IN ('DeviceTelemetry','DeviceCommand','Subscription','Entitlement',
                   'SubscriptionPlan','Device','User') ORDER BY 1; -- all true
```

The schema is already applied and the tables are present with RLS and the runtime policies.
No migration, table creation, policy change or rollback is required for this work.

## Adding a table later

New tables must get `ENABLE ROW LEVEL SECURITY` and a policy for `irp_runtime` in the same migration:

```sql
ALTER TABLE "NewTable" ENABLE ROW LEVEL SECURITY;
CREATE POLICY irp_runtime_all ON "NewTable" FOR ALL TO irp_runtime USING (true) WITH CHECK (true);
```

Without the policy the runtime role cannot read the table; without RLS the table is exposed to the Supabase API
roles' default grants. Check Supabase's security advisor after every migration.

## Connection limits and saturation

Pools never wait forever: `connectionTimeoutMs` defaults to 5 s and statements to 15 s for both database clients.
`apps/api/src/db-saturation.integration.test.ts` proves that with every connection busy `/api/v1/ready` and login
answer 503 within seconds and recover once connections free up, and that the history/intents/notifications client
times out instead of queueing. It does not measure real Vercel concurrency; run a load test against a preview
deployment before launch and alert on database unavailability and connection saturation.

## Backup and restore rehearsal

Supabase's free plan has no scheduled backups. Do not call #411 done on it: upgrade, or run
`scripts/ops/db-restore-rehearsal.sh` on a schedule from a trusted machine.

```bash
SOURCE_DATABASE_URL=...   # production, read-only role
TARGET_DATABASE_URL=...   # EMPTY isolated database, never production
scripts/ops/db-restore-rehearsal.sh
```

It dumps, restores into the empty target (recreating the source's extensions first), compares every table's row
count and the migration history, and prints a JSON summary with timings. Keep that output as the evidence.
Rehearsal verified locally against PostgreSQL 16 (33 tables, 52 rows); it has not yet run against Supabase.
