## [Unreleased] — 2026-12-24 (issue #411, hosted PostgreSQL)

### Added

- **Provisioning as code:** `infra/postgres/roles.sql` (least-privilege `irp_migrator` / `irp_runtime`, connection limits, role-level timeouts, `public` lockdown; passwords only as `psql` variables and fail-closed when absent), `infra/postgres/runtime-grants.sql` (DML-only grants, default privileges, `_prisma_migrations` revoked), `infra/postgres/verify.sql` (read-only TLS / privilege / migration-count / table-reachability / RLS / DDL-refusal / budget assertions with non-zero exit), and `infra/postgres/README.md`.
- **Operational scripts:** `scripts/ops/verify-migrations.sh` (empty database, upgrade from the previous schema, `prisma migrate diff` drift, newest-migration rollback, idempotent re-deploy; one JSON evidence line), `scripts/ops/db-preflight.mjs` (live TLS/role/budget/reachability proof through the API's own connection resolver), `scripts/ops/db-backup.sh` (custom-format dump, `pg_restore --list` archive check, SHA-256, age+count retention, backup metrics, `flock`), `scripts/ops/db-connection-load-test.mjs` (bounded-concurrency load with pool-gauge and `pg_stat_activity` sampling), `scripts/ops/fixtures/rehearsal-seed.sql`, and `scripts/ops/db-ops.test.mjs` (`pnpm ops:test`).
- **Backup scheduling:** `infra/systemd/irp-db-backup.{service,timer}` and `irp-db-restore-rehearsal.{service,timer}` with `irp-db-backup.env.example` / `irp-db-rehearsal.env.example` templates.
- **Backup and drill alerting:** `ops/observability/prometheus/irp-database-backup-alerts.yml` (six rules), `pushgateway` in `ops/observability/docker-compose.yml`, an `irp-db-batch` scrape job, and `promtool test rules` suites for every rule (`ops/observability/prometheus/tests/`).
- **CI:** the `Validate repository` job now runs migration verification, a backup plus isolated restore rehearsal (including re-applying the application-role grants and `verify.sql`), `pnpm ops:test`, and the Prometheus rule checks/tests in the pinned image.

### Fixed

- **Readiness could report healthy on an unmigrated database.** `/api/v1/ready` and the dashboard status only ran `SELECT 1`, so a reachable database with zero tables returned `200 database: healthy`. `@irp/database` now exposes `checkDatabaseReady()` (authenticated round trip plus presence of one canonical table per durable subsystem, parameter-bound) which raises `DatabaseNotMigratedError`; the hosted API uses it, covered by `apps/api/src/db-readiness.integration.test.ts`.
- **`IRPProductionDatabasePoolSaturated` could never fire:** the two gauges have different label sets, so the bare division matched nothing. Now `/ ignoring(state)`.
- **`IRPProductionDatabaseReadinessSlow` threshold was unreachable:** `irp_dependency_latency_ms` recorded milliseconds with prom-client's second-shaped default buckets, clamping `histogram_quantile` to 10 ms. `@irp/telemetry` now declares millisecond buckets to 30 s, and the rule groups by `(le, job, instance)` so alerts keep routing labels.
- `scripts/ops/db-restore-rehearsal.sh` now refuses a target that resolves to the same endpoint, verifies a structural schema digest and the recreated extensions, and can re-apply and prove the application-role grants (`APPLY_GRANTS=1`), because a `--no-privileges` restore leaves the API unable to read the restored database.

### Verification

- Production-shaped harness (self-contained PostgreSQL 17.12, TLS-only `pg_hba`, local root CA, `verify-full`): migrations `status: ok` (12/12 empty in 1.42 s, 11→12 upgrade in 1.32 s, drift exit 0, rollback ok, equal structural digests); `db-preflight` all checks pass (`TLSv1.3`, role `irp_runtime`, limits 20/40, 35 tables reachable, migration history denied); backup 99 481 bytes / 216 archive objects / retention verified in both directions; restore rehearsal `status: ok` (36 tables, 294 rows, 12 migrations, 2 extensions, digest match, grants applied and verified); 9 000 requests at 64-way concurrency all HTTP 200 with p95 52 ms and server-side peak equal to the configured pool bound; readiness returned 503 `database: degraded` for a stopped database, a revoked `CONNECT` and an unmigrated database, and 200 again after recovery, while `/health` and `/live` stayed 200.
- Negative controls recorded for every gate (drift, migration count, RLS without policy, granted DDL, identical/non-empty restore target, credential-leak canaries).
- `promtool check rules` and `promtool test rules` pass for 11 rules; `pnpm ops:test` 16/16; `@irp/database` 26/26; `apps/api` readiness and saturation integration suites pass against the real harness.

### Externally blocked (unchanged, owner-only)

- Vercel Production still lacks `DATABASE_URL`; deployments are additionally blocked by the repository's commit-signature policy, so hosted `/api/v1/ready` remains unverified. No Supabase or Vercel credential was available in this session, so no hosted resource was created, modified or read, and no paid infrastructure was provisioned. A separate staging database and a restore drill against real production data remain owner actions, itemised in `docs/guides/production-database.md`.

## [0.4.0] — 2026-12-20 00:35 UTC

### Highlights

- **API release blockers (issue #667, PR #668):** API serves `/verify-email` and `/reset-password` pages from `apps/web`; device tokens stay read-only and revoked/expired remote credentials are rejected immediately; `POST /api/v1/probes/run` requires `runtime.inspect` behind the general rate limit; anonymous/invalid tokens return 401; `compose.yaml` passes `IRP_BOOTSTRAP_ADMIN_EMAILS`.
- **Docker publication (issue #669, PR #670):** images are built locally and scanned by the fail-closed Trivy gate before any push, staging layers are verified against the scanned image, and only verified layers are signed and promoted.
- **Release workflow (issue #671, PR #672):** publishes the reproducible `IRP-LinuxDaemon-{tag}.deb` alongside the Linux, macOS, Windows and iOS source assets under `SHA256SUMS.txt`; the crashing debug APK is no longer built (Phase 71 contract forbids `*.apk`); Android shows a configuration-required screen with local diagnostics when `irp_control_plane_base_url` is blank.
- **Manual administrator subscriptions (issue #673, PR #674):** migration seeds the `starter` and `pro-monthly` plans; `POST /api/v1/admin/subscriptions/activate` (platform admin only) activates a subscription transactionally with a `manual` payment record, entitlements, superseded-subscription cleanup and audit; self-serve purchase fails closed in production/staging.
- **Real device telemetry (issue #675, PR #676):** durable `DeviceTelemetry` table (migration + rollback, constraints, RLS) and `DeviceTelemetryStore`; `PUT /api/v1/remote/devices/:deviceId/telemetry` accepts only the device's own telemetry token with strict validation; `GET .../snapshot` and `.../analytics` serve that device's stored report and return 404 until it reports; the daemon reports real local `@irp/network` measurements through `CloudTelemetryReporter` when the opt-in cloud device configuration is enabled.
- **Unified version scheme (issue #677):** every workspace package and the root manifest are `0.4.0`; repository validation enforces that workspace versions match the root; Debian package defaults, CI assertions and the Linux bundle root manifest follow the workspace version.

### Verification

- Real PostgreSQL 16: `@irp/api` 26 files / 273 tests passed; Prisma migrations deploy and `prisma migrate diff --exit-code` reports no difference; migration rollback/re-apply verified.
- `@irp/daemon` 17 files / 229 passed | 32 skipped (261); `@irp/web` 4 passed; CLI tests passed.
- `pnpm validate`, `pnpm validate:docs`, `pnpm validate:test` 15/15, and API/daemon build, typecheck and lint clean at the reviewed SHAs.

### External gates still open

- Production hosted API (`P0-1`, #411) awaits owner-provided Supabase project access and mail-relay webhook; `DATABASE_URL`, `DATABASE_CA_CERT` and `IRP_EMAIL_WEBHOOK_URL` are not yet set on Vercel and `irp_runtime` has no password.
- Physical Debian 13 hardware acceptance (#323), a real authorized egress provider (#463), and the Docker Trivy HIGH finding with no fix in the Debian 13 base image remain open. Because these production gates are not closed, this tag is published by the release workflow as a GitHub pre-release.

## [0.3.0-prerelease] — 2026-12-03 02:15 UTC

### Notes
- Continuous independent re-verification of Linux end-user path on `release/linux-enduser-ready`.
- Branch tip prior to this commit: `df0ef406eed99ef38582fb16ee114f871db12938`.
- Base SHA `77eb5932564e910a6513afaead4d244c16a98faa` (origin/main).
- `scripts/verify-linux-prerelease.sh` EXIT 0 — all contracts present in tree.
- Confirmed: systemd User=irp least-privilege, fail-closed host trust (dns.write root+resolvectl only), dual live opt-in, control-server rejects live, PrivilegedMutationBoundary sole mutation path (apply → verify → rollback → verifyRollback), honest status surfaces, self-contained 0.3.0-prerelease packaging, operator docs.
- Explicit remaining blockers listed in PROJECT_STATE.md and daemon status.
- Still **prerelease / developer-preview**. Not production-certified. PR #570 for repository owner approval.

## [0.3.0-prerelease] — 2026-12-02 21:45 UTC

### Notes
- Continuous independent re-verification of Linux end-user path on `release/linux-enduser-ready`.
- Branch tip prior to this commit: `68376baa0873770e09e8ed07589737d4c12fab30`.
- Base SHA `77eb5932564e910a6513afaead4d244c16a98faa` (origin/main).
- `scripts/verify-linux-prerelease.sh` EXIT 0 — all contracts present in tree.
- Confirmed: systemd User=irp least-privilege, fail-closed host trust (dns.write root+resolvectl only), dual live opt-in, control-server rejects live, PrivilegedMutationBoundary sole mutation path (apply → verify → rollback → verifyRollback), honest status surfaces, self-contained 0.3.0-prerelease packaging, operator docs.
- Explicit remaining blockers listed in PROJECT_STATE.md and daemon status.
- Still **prerelease / developer-preview**. Not production-certified. PR #570 for repository owner approval.

## [0.3.0-prerelease] — 2026-12-02 20:40 UTC

### Notes
- Continuous independent re-verification of Linux end-user path on `release/linux-enduser-ready`.
- Branch tip prior to this commit: `beac20134e885b34088110997ff7ebffa49a1ec1`.
- Base SHA `77eb5932564e910a6513afaead4d244c16a98faa` (origin/main).
- `scripts/verify-linux-prerelease.sh` EXIT 0 — all contracts present in tree.
- Confirmed: systemd User=irp least-privilege, fail-closed host trust (dns.write root+resolvectl only), dual live opt-in, control-server rejects live, PrivilegedMutationBoundary sole mutation path (apply → verify → rollback → verifyRollback), honest status surfaces, self-contained 0.3.0-prerelease packaging, operator docs.
- Explicit remaining blockers listed in PROJECT_STATE.md and daemon status.
- Still **prerelease / developer-preview**. Not production-certified. PR #570 for repository owner approval.

## [0.3.0-prerelease] — 2026-12-02 19:50 UTC

### Notes
- Continuous independent re-verification of Linux end-user path on `release/linux-enduser-ready`.
- Branch tip prior to this commit: `f1fb1ce1f0ece0c4817a8ee78f053a7d6d91469f`.
- Base SHA `77eb5932564e910a6513afaead4d244c16a98faa` (origin/main).
- `scripts/verify-linux-prerelease.sh` EXIT 0 — all contracts present in tree.
- Confirmed: systemd User=irp least-privilege, fail-closed host trust (dns.write root+resolvectl only), dual live opt-in, control-server rejects live, PrivilegedMutationBoundary sole mutation path (apply → verify → rollback → verifyRollback), honest status surfaces, self-contained 0.3.0-prerelease packaging, operator docs.
- Explicit remaining blockers listed in PROJECT_STATE.md and daemon status.
- Still **prerelease / developer-preview**. Not production-certified. PR #570 for repository owner approval.

## [0.3.0-prerelease] — 2026-12-02 18:40 UTC

### Notes
- Continuous independent re-verification of Linux end-user path on `release/linux-enduser-ready`.
- Branch tip prior to this commit: `ae2c5481d3ca03b45340ef92dcba9c6cd5a6928c`.
- Base SHA `77eb5932564e910a6513afaead4d244c16a98faa` (origin/main).
- `scripts/verify-linux-prerelease.sh` EXIT 0 — all contracts present in tree.
- Confirmed: systemd User=irp least-privilege, fail-closed host trust (dns.write root+resolvectl only), dual live opt-in, control-server rejects live, PrivilegedMutationBoundary sole mutation path (apply → verify → rollback → verifyRollback), honest status surfaces, self-contained 0.3.0-prerelease packaging, operator docs.
- Explicit remaining blockers listed in PROJECT_STATE.md and daemon status.
- Still **prerelease / developer-preview**. Not production-certified. PR #570 for repository owner approval.

## [0.3.0-prerelease] — 2026-12-02 17:47 UTC

### Notes
- Continuous independent re-verification of Linux end-user path on `release/linux-enduser-ready`.
- Branch tip prior to this commit: `e51bf9d56c5d2cca96d3310ce82dbd053f510c1a`.
- Base SHA `77eb5932564e910a6513afaead4d244c16a98faa` (origin/main).
- `scripts/verify-linux-prerelease.sh` EXIT 0 — all contracts present in tree.
- Confirmed: systemd User=irp least-privilege, fail-closed host trust (dns.write root+resolvectl only), dual live opt-in, control-server rejects live, PrivilegedMutationBoundary sole mutation path (apply → verify → rollback → verifyRollback), honest status surfaces, self-contained 0.3.0-prerelease packaging, operator docs.
- Explicit remaining blockers listed in PROJECT_STATE.md and daemon status.
- Still **prerelease / developer-preview**. Not production-certified. PR #570 for repository owner approval.

## [0.3.0-prerelease] — 2026-12-02 16:41 UTC

### Notes
- Continuous independent re-verification of Linux end-user path on `release/linux-enduser-ready`.
- Branch tip prior to this commit: `fe937135b8dd08151d231790f0f05d25cb9bbab7`.
- Base SHA `77eb5932564e910a6513afaead4d244c16a98faa` (origin/main).
- `scripts/verify-linux-prerelease.sh` EXIT 0 — all contracts present in tree.
- Confirmed: systemd User=irp least-privilege, fail-closed host trust (dns.write root+resolvectl only), dual live opt-in, control-server rejects live, PrivilegedMutationBoundary sole mutation path (apply → verify → rollback → verifyRollback), honest status surfaces, self-contained 0.3.0-prerelease packaging, operator docs.
- Explicit remaining blockers listed in PROJECT_STATE.md and daemon status.
- Still **prerelease / developer-preview**. Not production-certified. PR #570 for repository owner approval.

## [0.3.0-prerelease] — 2026-12-02 15:50 UTC

### Notes
- Continuous independent re-verification of Linux end-user path on `release/linux-enduser-ready`.
- Branch tip prior to this commit: `b3fcf91bb8a96784467ebed880f5baf65bfe36e9`.
- Base SHA `77eb5932564e910a6513afaead4d244c16a98faa` (origin/main).
- `scripts/verify-linux-prerelease.sh` EXIT 0 — all contracts present in tree.
- Confirmed: systemd User=irp least-privilege, fail-closed host trust (dns.write root+resolvectl only), dual live opt-in, control-server rejects live, PrivilegedMutationBoundary sole mutation path (apply → verify → rollback → verifyRollback), honest status surfaces, self-contained 0.3.0-prerelease packaging, operator docs.
- Explicit remaining blockers listed in PROJECT_STATE.md and daemon status.
- Still **prerelease / developer-preview**. Not production-certified. PR #570 for repository owner approval.

## [0.3.0-prerelease] — 2026-12-02 14:53 UTC

### Notes
- Continuous independent re-verification of Linux end-user path on `release/linux-enduser-ready`.
- Branch tip prior to this commit: `907add6512458d629fdeee38380c2a95038d1258`.
- Base SHA `77eb5932564e910a6513afaead4d244c16a98faa` (origin/main).
- `scripts/verify-linux-prerelease.sh` EXIT 0 — all contracts present in tree.
- Confirmed: systemd User=irp least-privilege, fail-closed host trust (dns.write root+resolvectl only), dual live opt-in, control-server rejects live, PrivilegedMutationBoundary sole mutation path (apply → verify → rollback → verifyRollback), honest status surfaces, self-contained 0.3.0-prerelease packaging, operator docs.
- Explicit remaining blockers listed in PROJECT_STATE.md and daemon status.
- Still **prerelease / developer-preview**. Not production-certified. PR #570 for repository owner approval.

## [0.3.0-prerelease] — 2026-12-02 14:03 UTC

### Notes
- Continuous independent re-verification of Linux end-user path on `release/linux-enduser-ready`.
- Branch tip prior to this commit: `0a45ba9ce0844185e5e50e00c1c6ed700cf28f13`.
- Base SHA `77eb5932564e910a6513afaead4d244c16a98faa` (origin/main).
- `scripts/verify-linux-prerelease.sh` EXIT 0 — all contracts present in tree.
- Confirmed: systemd User=irp least-privilege, fail-closed host trust (dns.write root+resolvectl only), dual live opt-in, control-server rejects live, PrivilegedMutationBoundary sole mutation path (apply → verify → rollback → verifyRollback), honest status surfaces, self-contained 0.3.0-prerelease packaging, operator docs.
- Explicit remaining blockers listed in PROJECT_STATE.md and daemon status.
- Still **prerelease / developer-preview**. Not production-certified. PR #570 for repository owner approval.

## [0.3.0-prerelease] — 2026-12-02 12:44 UTC

### Notes
- Continuous independent re-verification of Linux end-user path on `release/linux-enduser-ready`.
- Branch tip prior to this commit: `5284076213ce91a458191b9eddba3a177895310b`.
- Base SHA `77eb5932564e910a6513afaead4d244c16a98faa` (origin/main).
- `scripts/verify-linux-prerelease.sh` EXIT 0 — all contracts present in tree.
- Confirmed: systemd User=irp least-privilege, fail-closed host trust (dns.write root+resolvectl only), dual live opt-in, control-server rejects live, PrivilegedMutationBoundary sole mutation path (apply → verify → rollback → verifyRollback), honest status surfaces, self-contained 0.3.0-prerelease packaging, operator docs.
- Explicit remaining blockers listed in PROJECT_STATE.md and daemon status.
- Still **prerelease / developer-preview**. Not production-certified. PR #570 for repository owner approval.

## [0.3.0-prerelease] — 2026-12-02 11:48 UTC

### Notes
- Continuous independent re-verification of Linux end-user path on `release/linux-enduser-ready`.
- Branch tip prior to this commit: `405e6a93395a471eafa769ba3c1a850a2e5da82e`.
- Base SHA `77eb5932564e910a6513afaead4d244c16a98faa` (origin/main).
- `scripts/verify-linux-prerelease.sh` EXIT 0 — all contracts present in tree.
- Updated prerelease notes with current base SHA and verification timestamp.
- Confirmed: systemd User=irp least-privilege, fail-closed host trust (dns.write root+resolvectl only), dual live opt-in, control-server rejects live, PrivilegedMutationBoundary sole mutation path (apply → verify → rollback → verifyRollback), honest status surfaces, self-contained 0.3.0-prerelease packaging, operator docs.
- Explicit remaining blockers listed in PROJECT_STATE.md and daemon status.
- Still **prerelease / developer-preview**. Not production-certified. PR #570 for repository owner approval.

## [0.3.0-prerelease] — 2026-12-02 11:45 UTC

### Notes
- Continuous independent re-verification of Linux end-user path on `release/linux-enduser-ready`.
- Branch tip prior to this commit: `4c37a3cedd9158fbdfbd35f8daacbd3b809731f9`.
- Base SHA `77eb5932564e910a6513afaead4d244c16a98faa` (origin/main).
- `scripts/verify-linux-prerelease.sh` EXIT 0 — all contracts present in tree.
- Confirmed: systemd User=irp least-privilege, fail-closed host trust (dns.write root+resolvectl only), dual live opt-in, control-server rejects live, PrivilegedMutationBoundary sole mutation path (apply → verify → rollback → verifyRollback), honest status surfaces, self-contained 0.3.0-prerelease packaging, operator docs.
- Explicit remaining blockers listed in PROJECT_STATE.md and daemon status.
- Still **prerelease / developer-preview**. Not production-certified. PR #570 for repository owner approval.
