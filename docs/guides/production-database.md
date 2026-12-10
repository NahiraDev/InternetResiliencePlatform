# Production database runbook (issue #411)

Status: the database and schema exist; the items under "Owner actions" still need the owner. Nothing here is
evidence that `/api/v1/ready` is healthy in production until that check has actually passed.

## What exists

- Managed PostgreSQL 17 on Supabase, project `irp-production`, region `eu-central-1`.
- All 9 Prisma migrations applied, including `20261208000000_device_commands` (applied and verified 2026-12-10, see below), and recorded in `_prisma_migrations` with the real file checksums, so
  `prisma migrate deploy` treats the schema as up to date instead of failing with "database is not empty".
- Row level security is enabled on every table. The Supabase API roles (`anon`, `authenticated`) have no
  privileges. IRP never uses the Supabase REST API; it connects directly as a database role.
- Roles: `postgres` is the migrator (owns the tables, runs `prisma migrate deploy`). `irp_runtime` is the
  application role: DML only, no DDL, no access to `_prisma_migrations`, connection limit 20, one allow policy per
  table. `irp_runtime` has **no password yet**, so it cannot log in until the owner sets one.

## Owner actions (secrets never go through chat, issues or CI logs)

1. Set the runtime password in the Supabase SQL editor, typing it yourself:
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
   - `IRP_DB_POOL_MAX` (start with 3: every Vercel instance holds its own pool, and the API builds up to two).
   If connections fail with "unsupported startup parameter: statement_timeout", set `IRP_DB_STATEMENT_TIMEOUT_MS=0` and
   run `ALTER ROLE irp_runtime SET statement_timeout = '15s';` instead.
   Containers and VMs may keep using `sslrootcert=<path>` when the CA file is present in the image.
4. Migrations: run `prisma migrate deploy` with the `postgres` role's direct or session-pooler URL from a trusted
   machine, never with the runtime role.
5. Redeploy and confirm `GET /api/v1/ready` returns 200 with `database: healthy`.

## Migration `20261208000000_device_commands` (PR #591)

Applied to `irp-production` on 2026-12-10 with the owner's approval, as the `postgres` migrator role, in one
transaction together with its `_prisma_migrations` row (checksum = SHA-256 of `migration.sql`, the same method as the
earlier eight), so `prisma migrate deploy` treats it as applied. Verification results: 9 finished migrations; the four
constraints and three indexes below; RLS on; policy `irp_runtime_all` for `{irp_runtime}`; `irp_runtime` has
DELETE, INSERT, SELECT and UPDATE; `anon`/`authenticated` have no grants; the security advisor reports nothing for the
table. The procedure below is kept for other environments.

1. Pre-check (expect 8 rows and `null`):
   ```sql
   SELECT count(*) FROM "_prisma_migrations" WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL;
   SELECT to_regclass('public."DeviceCommand"');
   ```
2. Apply from a trusted machine with the `postgres` (migrator) role's session-pooler or direct URL, never
   `irp_runtime` and never the transaction pooler:
   `DATABASE_URL='<postgres role URL>' pnpm --filter @irp/database prisma:migrate:deploy`
   It must report exactly one migration applied: `20261208000000_device_commands`.
3. Verify:
   ```sql
   SELECT migration_name, finished_at IS NOT NULL AS finished FROM "_prisma_migrations"
    WHERE migration_name = '20261208000000_device_commands';                         -- finished = true
   SELECT conname FROM pg_constraint WHERE conrelid = '"DeviceCommand"'::regclass ORDER BY 1;
     -- DeviceCommand_attempts_check, DeviceCommand_pkey, DeviceCommand_status_check, DeviceCommand_type_check
   SELECT indexname FROM pg_indexes WHERE tablename = 'DeviceCommand' ORDER BY 1;
     -- DeviceCommand_deviceId_status_createdAt_idx, DeviceCommand_pkey, DeviceCommand_status_leaseExpiresAt_idx
   SELECT relrowsecurity FROM pg_class WHERE oid = '"DeviceCommand"'::regclass;      -- true
   SELECT policyname, roles FROM pg_policies WHERE tablename = 'DeviceCommand';      -- irp_runtime_all {irp_runtime}
   SELECT string_agg(privilege_type, ',' ORDER BY privilege_type) FROM information_schema.role_table_grants
    WHERE table_name = 'DeviceCommand' AND grantee = 'irp_runtime';                  -- DELETE,INSERT,SELECT,UPDATE
   SELECT count(*) FROM information_schema.role_table_grants
    WHERE table_name = 'DeviceCommand' AND grantee IN ('anon', 'authenticated');    -- 0
   ```
4. Run Supabase's security advisor. Rollback, only if needed: `packages/database/prisma/rollbacks/20261208000000_device_commands.down.sql`
   with the migrator role, then delete that row from `_prisma_migrations`.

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
