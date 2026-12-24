# Issue #411 — hosted PostgreSQL verification evidence (2026-12-24)

Repository-side implementation evidence for
[docs/guides/production-database.md](../../guides/production-database.md). Every value below is
non-sensitive: durations, counts, digests, HTTP codes and statuses. No connection string, host+credential
pair, password, token or certificate text appears here, in the scripts, in CI output or in the issue.

## Harness

A production-shaped environment assembled inside the development sandbox, because the hosted providers
(Supabase project dashboard, Vercel environment) are owner-only and were not part of this change:

| Property | Value |
| --- | --- |
| Server | self-contained PostgreSQL 17.12 in the harness, TLS required |
| TLS | local root CA, server certificate with matching hostname, `sslmode=verify-full`; `pg_hba.conf` accepts only `hostssl` for the application roles |
| Roles | `irp_migrator` (DDL, connection limit 4), `irp_runtime` (DML only, connection limit 20, role-level timeouts) created by `infra/postgres/roles.sql` |
| API | repository build (`apps/api/dist/remote-entrypoint.js`), `NODE_ENV=production`, one shared bounded pool |
| Databases | migrated lab database, separate staging-shaped database, isolated empty restore targets, scratch migration databases |

Negative results are recorded as deliberately as the positive ones: a check that has never been seen to fail
is not evidence.

## 1. Provisioning and least privilege (`infra/postgres/*.sql`)

`roles.sql` applied twice (rotation) — summary it prints (no password values, only presence):

```text
   rolname    | rolsuper | rolcanlogin | rolconnlimit | password_is_set | valid_until
 irp_migrator | f        | t           |            4 | t               |
 irp_runtime  | f        | t           |           20 | t               |
```

`runtime-grants.sql` summary: `public_tables=36 | runtime_select_grants=35 | migration_history_hidden=true`
(35 = 36 minus `_prisma_migrations`).

`verify.sql` (as an administrative role, TLS session):

```text
PASS: TLS TLSv1.3 / cipher TLS_AES_256_GCM_SHA384
PASS: irp_runtime is least-privilege (connection limit 20; role settings: statement_timeout=15s,
      idle_in_transaction_session_timeout=60s, lock_timeout=5s, application_name=irp-api)
PASS: 12 applied migrations, 0 failed/rolled back
PASS: 35 tables reachable by irp_runtime (32 without RLS, reported as advisories)
PASS: irp_runtime is denied DDL
 irp_runtime_backends | idle_in_transaction | runtime_connection_limit | server_max_connections | unencrypted_runtime_backends
                    0 |                   0 |                       20 |                     40 |                          0
```

Negative controls for `verify.sql`, each exiting non-zero:

| Injected fault | Result |
| --- | --- |
| `-v expected_migration_count=13` | `FAIL: 12 migration(s) applied but the repository declares 13` (exit 3) |
| table with RLS enabled and no `irp_runtime` policy/grant | `FAIL: 1 table(s) unreachable … and 1 table(s) with RLS but no runtime policy` (exit 3) |
| `GRANT CREATE ON SCHEMA public TO irp_runtime` | `FAIL: irp_runtime was able to execute DDL` (exit 3) |
| TLS-disabled connection attempt | refused by the server: `no pg_hba.conf entry … no encryption` |
| migrator variable pointed at a superuser role | `refusing to provision …: it is a SUPERUSER role` (exit 3) |
| migrator variable pointed at `postgres` | same refusal (exit 3) — protects the provider control plane |
| `roles.sql` re-applied with the intended roles | exit 0, idempotent, passwords rotated in place |

End-to-end provisioning of a fresh environment, run exactly as the runbook documents it (2026-12-24):
create database owned by `irp_migrator` → `roles.sql` with the non-superuser migrator → `prisma migrate
deploy` **as `irp_migrator`** → `runtime-grants.sql` as the migrator → `verify.sql` as the admin.

```text
All migrations have been successfully applied.            (non-superuser migrator, 12 migrations)
public_tables=36 | runtime_select_grants=35 | migration_history_hidden=true
verify.sql: exit 0, five PASS assertions
db-preflight: {"status":"pass","failed_checks":[],"tables_probed":35,"role_connection_limit":20}
```

This matters because the repository had never demonstrated that a dedicated migrator role — rather than a
superuser — can own this schema; the trusted-extension behaviour (`citext`, `uuid-ossp`) is what makes it
possible, and it is now shown rather than assumed.

Role-level behavioural checks as `irp_runtime`:

| Action | Result |
| --- | --- |
| `SELECT count(*) FROM "SubscriptionPlan"` | allowed (2 rows) |
| `SELECT … FROM "_prisma_migrations"` | `permission denied for table _prisma_migrations` |
| `CREATE TABLE …` | permission denied |
| connect with `sslmode=disable` | refused |

## 2. Migrations (`scripts/ops/verify-migrations.sh`)

```json
{"check":"migrations","status":"ok","migrations_total":12,"newest_migration":"20261222000000_device_policies","postgres_version":"17.12","empty_path":{"applied":12,"tables":36,"duration_ms":1415,"schema_digest":"9689ab112ffd4bfe7bddceb86de0e0c6"},"upgrade_path":{"base_applied":11,"final_applied":12,"tables":36,"previous_duration_ms":1354,"upgrade_duration_ms":1320,"redeploy_duration_ms":1327,"schema_digest":"9689ab112ffd4bfe7bddceb86de0e0c6"},"drift":{"exit_code":0,"duration_ms":1297},"rollback":{"status":"ok","down_ms":32,"reapply_ms":1280}}
```

Negative control: a `schema.prisma` column with no migration produced
`status: schema_drift`, `drift.exit_code: 2`, exit code 1.

## 3. Preflight (`scripts/ops/db-preflight.mjs`)

Run as the application role through the repository's own TLS resolver (`DATABASE_CA_CERT` PEM text, URL
without `sslrootcert`):

```json
{"check":"db_preflight","status":"pass","database_name":"<lab db>","server_version":"17.12","role":"irp_runtime","role_connection_limit":20,"server_max_connections":40,"irp_db_pool_max":3,"connect_latency_ms":27,"tables_probed":35,"failed_checks":[]}
```

Checks passed: url protocol, non-loopback, sslmode, CA present, authenticated connection, TLS active,
TLS ≥ 1.2 (`TLSv1.3`), role matches, role not superuser, role limit bounded, pool bound within role limit,
instance budget fits role limit (6 × 3 = 18 ≤ 20, headroom 2), server `max_connections` headroom,
statement timeout enforced (15 000 ms), all 35 application tables selectable, no table with RLS but no
policy, transaction round trip, migration history denied.

Negative controls (each exit 1, output free of the credential):

| Injected fault | Result |
| --- | --- |
| expected role set to something else | `failed_checks: ["role_matches_expected","instance_budget_fits_role_limit"]` |
| `IRP_WARM_INSTANCE_ASSUMPTION=20` with pool 3 | `instance_budget_fits_role_limit`, `server_max_connections_headroom` |
| loopback host without the harness flag | fails before connecting |
| `verify-full` without `DATABASE_CA_CERT` | `authenticated_connection` fails with `sqlstate: SELF_SIGNED_CERT_IN_CHAIN` only — no host, no URL |

## 4. Backup and retention (`scripts/ops/db-backup.sh`)

```json
{"check":"backup","status":"ok","environment":"harness","server_version":"17.12","duration_seconds":0,"size_bytes":99481,"archive_objects":216,"applied_migrations":12,"approx_live_rows":294,"sha256":"e3658f9d…23ad9","files_retained":3,"files_deleted":1,"retention_days":7,"retention_min_keep":3}
```

Published metrics (textfile collector form, also pushable to a Pushgateway):

```text
irp_db_backup_last_run_success{environment="harness"} 1
irp_db_backup_run_duration_seconds{environment="harness"} 0
irp_db_backup_last_size_bytes{environment="harness"} 99481
irp_db_backup_files_retained{environment="harness"} 2
irp_db_backup_last_success_timestamp_seconds{environment="harness"} 1798068697
```

Retention behaviour observed: with a mix of fresh and 9-20 day old dumps and
`RETENTION_DAYS=7 RETENTION_MIN_KEEP=3`, three old files were deleted and the three newest kept; with a
directory of only stale files, deletion stopped at the `RETENTION_MIN_KEEP` floor. Dump files are created
`0600` and concurrent runs are excluded with `flock`.

## 5. Restore rehearsal (`scripts/ops/db-restore-rehearsal.sh`)

```json
{"check":"restore_rehearsal","status":"ok","backup_seconds":1,"restore_seconds":0,"tables_verified":36,"rows_verified":294,"migrations_verified":12,"extensions_recreated":2,"dump_bytes":99118,"schema_digest_match":"true","grants":"applied_and_verified"}
```

`infra/postgres/verify.sql` run against the restored target subsequently reported the same five PASS lines
as the source database, so the drill ends in a deployable state.

Negative controls:

| Injected fault | Result |
| --- | --- |
| source and target identical | `refusing: source and target are identical` (exit 2) |
| target already holding 36 tables | `refusing: target already has 36 tables; restore into an empty database` (exit 2) |
| grants step skipped | `has_table_privilege('irp_runtime','"User"','SELECT')` measured `false` after restore, `true` after `runtime-grants.sql`; `migration_history_hidden=true` in both |

## 6. Readiness behaviour (live API build)

| Scenario | Code | Body |
| --- | --- | --- |
| migrated database, TLS, `irp_runtime` | 200 | `{"state":"healthy","checks":{"api":"healthy","database":"healthy"},"databaseLatencyMs":3}` |
| database process stopped | 503 | `{"state":"degraded","checks":{"api":"healthy","database":"degraded"}}` |
| `CONNECT` revoked + backends terminated | 503 | `{"state":"degraded","checks":{"api":"healthy","database":"degraded"}}` |
| reachable database with zero tables (unmigrated) | 503 | `{"state":"degraded","checks":{"api":"healthy","database":"degraded"}}` |
| after the database came back | 200 | healthy again with no process restart |

Three consecutive probes during the privilege revocation all returned 503 (no flapping), and the same
process exported the failure classification the alert rules read:

```text
irp_dependency_failures_total{dependency="postgresql",operation="readiness",category="authorization"} 3
irp_dependency_failures_total{dependency="postgresql",operation="readiness",category="database"} 1
irp_dependency_ready{dependency="postgresql"} 0
```

`category="authorization"` is the revoked-`CONNECT` signature and `category="database"` is the transport
failure, so the two failure modes are distinguishable without exposing why the server refused.

During the outage the same process served `/api/v1/health` 200 and `/api/v1/live` 200, and exported
`irp_dependency_ready{dependency="postgresql"} 0` and
`irp_dependency_failures_total{dependency="postgresql",operation="readiness",category="database"} 1`.
The warning log line recorded only `connect ECONNREFUSED` and the error category; a scan of both instance
logs for the harness runtime password returned **0 matches**.

## 7. Concurrency and connection bounds (`scripts/ops/db-connection-load-test.mjs`)

Single instance, deliberate `IRP_DB_POOL_MAX=2`, 9 000 requests at 64-way concurrency:

```json
{"check":"connection_load_test","status":"pass","concurrency":64,"requests":9000,"duration_ms":2923,"statuses":{"200":9000},"latency_ms":{"p50":15,"p95":52,"p99":81,"max":151},"pool":{"reported_max":2,"total_peak":2,"idle_peak":2,"waiting_peak":62,"server_side_peak":2,"metric_scrapes":35}}
```

Gauges captured while saturated (`/api/v1/metrics`):

```text
irp_dependency_pool_max{dependency="postgresql"} 2
irp_dependency_pool_connections{dependency="postgresql",state="total"} 2
irp_dependency_pool_connections{dependency="postgresql",state="waiting"} 59
irp_dependency_ready{dependency="postgresql"} 1
```

`server_side_peak` comes from `pg_stat_activity` sampled over a *different* role, so the bound is confirmed
on the server and not merely reported by the client. Two warm instances configured
`IRP_DB_POOL_MAX=3` each produced a combined server-side peak of 5-6, i.e. the sum of the two per-instance
bounds, which is the multiplication in `warm instances × IRP_DB_POOL_MAX ≤ role connection limit`.

## 8. Alert rules

`promtool check rules` (Prometheus 3.5.0): 5 rules and 6 rules, both `SUCCESS`.
`promtool test rules`: `SUCCESS` for both
[rule test files](../../../ops/observability/prometheus/tests/). Coverage: database unavailable
(fires and resolves), API scrape down, pool saturated, pool waiting, readiness p95 slow, backup failed,
backup shrunk, backup stale, backup job not reporting.

## 9. Repository gates

- `packages/database` vitest: 4 files, 26 tests pass, including the new `readiness.test.ts`.
- `apps/api` full suite against the harness with `CI=1` (a missing `IRP_TEST_DATABASE_URL` is a hard
  failure): **31 files, 304 tests passed**, including the new `db-readiness.integration.test.ts` (2 tests)
  and `db-saturation.integration.test.ts` (4 tests). The only failure seen in an earlier run was
  `index.test.ts` asserting `diagnostics.service === 'irp-api'` while the sandbox exported an unrelated
  `OTEL_SERVICE_NAME`; with that variable removed it passes, so it was environmental, not a regression.
- `scripts/ops/db-ops.test.mjs` (`pnpm ops:test`): 16 tests pass — leak canaries, fail-closed inputs,
  alert-rule/metric surface contract, no literal credentials in the SQL and runbook.
- `apps/api` `production-env.test.mjs`: 12 tests pass, including the new loopback-placeholder case.

## What this does **not** prove

- Nothing here is evidence about the *hosted* Supabase project or the *hosted* Vercel deployment: no
  provider credential was available in this session, so no hosted resource was created, modified or read.
- Production `/api/v1/ready` still returns 503 (missing `DATABASE_URL`; deployments also blocked by the
  commit-signature policy).
- Real Vercel concurrency, real provider latency, real Supabase PITR retention and a drill that restores
  actual production data remain owner actions, itemised in the runbook.

## Re-verification after rebase onto `8d7b0b69`

`main` advanced (PR #711) after the change set was first verified, so the branch was rebased and the whole
evidence set was re-run on the rebased tree. The only file difference the rebase introduced in this change
set is `.github/ACTIVE_WORK.md` (conflict resolution: #711's priority list kept, the #411 item replaced);
`packages/linux-client/*` differences come from #711 itself, not from this branch.

Environment: self-contained PostgreSQL 17.12, `ssl = on`, `ssl_min_protocol_version = TLSv1.2`,
`password_encryption = scram-sha-256`, `max_connections = 40`, `pg_hba` limited to `local peer` plus
`hostssl all all 127.0.0.1/32 scram-sha-256`.

| Step | Result |
| --- | --- |
| `roles.sql` on a fresh database | exit 0; `irp_migrator` limit 4, `irp_runtime` limit 20, both non-superuser, passwords present |
| `prisma migrate deploy` **as `irp_migrator`** | exit 0, 12/12 applied (proves the non-superuser migrator and trusted extensions) |
| `runtime-grants.sql` as the migrator | exit 0; `36 tables / 35 runtime grants / migration_history_hidden=true` |
| `verify.sql` | exit 0, five PASS assertions (`TLSv1.3`, least privilege, 12 migrations, 35 reachable tables, DDL denied) |
| `verify.sql` negative (`expected_migration_count=13`) | `FAIL: 12 migration(s) applied but the repository declares 13` |
| `roles.sql` negative (superuser migrator) | `refusing to provision …: it is a SUPERUSER role` |
| `verify-migrations.sh` | `status ok` — empty 12/12 in 1474 ms, upgrade 11→12 in 1349 ms, drift exit 0, rollback ok, **equal schema digests** |
| `verify-migrations.sh` negative (injected drift) | `status schema_drift`, `drift.exit_code 2`, non-zero exit |
| `db-backup.sh` | exit 0; 98 822-byte archive, 214 TOC objects, 12 migrations, SHA-256 recorded; five metric series published to the textfile dir |
| retention | with three stale files: `files_retained 3, files_deleted 1` — newest three kept, floor respected |
| `db-restore-rehearsal.sh` | `{"status":"ok","tables_verified":36,"rows_verified":294,"migrations_verified":12,"extensions_recreated":2,"schema_digest_match":"true","grants":"applied_and_verified"}` |
| rehearsal negatives | populated target → `refusing: target already has 36 tables`; same endpoint → `refusing: source and target are identical` |
| `verify.sql` on the restored target | exit 0, five PASS assertions |
| `db-preflight.mjs` | `status pass`, 18/18 checks, 0 failed, 35 tables, budget 6×3=18 ≤ 20 |
| `db-preflight.mjs` negative (no CA) | `status fail`, `failed_checks ["ca_certificate_present","authenticated_connection"]`, no URL echoed |
| readiness, migrated database | HTTP 200 `{'api': 'healthy', 'database': 'healthy'}`, `databaseLatencyMs 3` |
| readiness, **unmigrated** database | HTTP 503 `database: degraded` (this is the fix; it previously returned 200) |
| readiness, `CONNECT` revoked + backends terminated | HTTP 503 `database: degraded`, `irp_dependency_ready 0`, `irp_dependency_failures_total{category="authorization"} 1`, while `/health` and `/live` stayed 200 |
| readiness, after re-grant | HTTP 200 healthy, same process, no restart |
| load, two warm instances (`IRP_DB_POOL_MAX=3` each) | 2 × 4 000 requests at 64 concurrency: all HTTP 200, p50 61/72 ms, p95 152/177 ms, per-instance `total_peak 3`, **server-side peak exactly 6 = 2 × 3**, `waiting_peak 61` |
| credential scan | 0 occurrences of the harness password in the API logs or in any evidence artifact |

Suites re-run on the rebased tree with `CI=1` and a real PostgreSQL: `apps/api` **31 files / 304 tests
passed**, `@irp/database` **26**, `@irp/telemetry` **26**, `pnpm ops:test` **17**, and the CI rehearsal
simulation (roles → grants → seed → backup → restore with grants → `verify.sql`) exited 0 end to end.
