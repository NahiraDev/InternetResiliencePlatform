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
