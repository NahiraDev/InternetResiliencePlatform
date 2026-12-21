# Final Product Readiness Assessment

Date: 2026-11-28. The assessment changed no application code. The P0-3 section was updated later the same day, together with the fix on PR #566.

**Verdict: not ready for production release.** 5 P0 and 11 P1 items are open for the first-release scope below.

**Update (P0-3):** a fix is merged via PR #566 (and earlier #565); P0-3 packaging is now self-contained on main. See [P0-3 fix evidence](#p0-3-fix-evidence-pr-566).

**Update (v0.4.0 published, 2026-12-20):** annotated tag `v0.4.0` → `d1801b8f`; IRP Release run [50646234685](https://github.com/NahiraDev/InternetResiliencePlatform/actions/runs/50646234685) succeeded (prepare, Linux, macOS, Windows, iOS source, publish) and published the GitHub prerelease with `IRP-Linux-v0.4.0.tar.gz`, `IRP-LinuxDaemon-v0.4.0.deb`, `IRP-macOS-v0.4.0.tar.gz`, `IRP-Windows-v0.4.0.zip`, `IRP-iOS-source-v0.4.0.zip` and `SHA256SUMS.txt`. Independently re-verified after download: `sha256sum --check` OK for all five assets, `scripts/phase71-release.mjs v0.4.0` PASS, daemon .deb is `irp-daemon 0.4.0 amd64`. Three failed runs preceded it and were fixed before the successful publish: bundle pnpm overrides (#680/PR #681), bundle `@prisma/client` build allowance (#682), retired `macos-14` iOS runner → `macos-15` (#683). This does not close the external gates: P0-1 production deployment (#411), physical Debian 13 hardware (#323), real egress provider (#463), and the Trivy HIGH no-fix Docker gate remain open, so the release stays a prerelease.

**Update (issue #411 repo-side finalization, 2026-12-21):** Supabase `irp-production` now verifies 12/12 Prisma migrations (36 public tables, RLS on all 36, including `DevicePolicy` with its `irp_runtime_all` policy). The API builds one shared PostgreSQL pool bounded by `IRP_DB_POOL_MAX`; `/api/v1/metrics` reports pool and readiness gauges and `ops/observability/prometheus/irp-database-alerts.yml` alerts on database unavailability, slow readiness and pool saturation/waiting. Local real-PostgreSQL 16 evidence passed: empty-DB 12/12 migration + `prisma migrate diff` no difference, 11→12 upgrade with `DevicePolicy` + RLS, restore rehearsal (`status: ok`, 36 tables, 14 rows) on Debian and Alpine images, and 4 integration files / 69 tests including 40 concurrent `/ready` requests peaking at or below `IRP_DB_POOL_MAX=2`. Vercel Production now has the public `DATABASE_CA_CERT` and a placeholder `IRP_EMAIL_WEBHOOK_URL` (non-functional until a real relay replaces it); `DATABASE_URL` is still missing, the latest deployment failed preflight, older deployments were blocked by the commit-signature policy, and the production URL returns 404. P0-1 stays open until the owner adds `DATABASE_URL`, replaces the placeholder relay, resolves the signature policy, deploys and verifies `/api/v1/ready` returns 200 with `database: healthy`; production restore rehearsal + schedule and a deployed concurrency/load test also remain open under #411. No credentials or connection strings are recorded in the repository or logs.

**Update (issue #677, merged via PR #678 at `16660b6b`):** P1-10 — owner chose **v0.4.0** as the release version. All 45 workspace manifests (root + 44 packages) are `0.4.0`; repository validation now requires an exact semantic root version and rejects any workspace package version that differs, so the split `0.1.0` / `0.3.0-prerelease` scheme cannot return. Debian builders default to `0.4.0`, CI package filenames/version assertions and `verify-linux-prerelease.sh` are aligned, the Linux bundle root manifest reads the root version, the CLI fallback is `0.4.0`, and `CHANGELOG.md` records the v0.4.0 release. Local evidence: `pnpm validate` / `validate:docs` / `validate:test` 15/15, `phase71:test` 15/15, `bundle:test` 10/10, CLI 60 tests, full workspace lint/typecheck/test (84 tasks) and build, and a local `irp-linux-client_0.4.0_amd64.deb` with matching checksum. Merged via PR #678; the tag and release run follow separately.

**Update (issue #673, merged via PR #674 at `4967cd7a`):** P0-5 — owner chose **manual administrator activation**. A new migration seeds the first-release plan catalog (`starter`, `pro-monthly`, both with the `connect` feature; rollback file included), and platform administrators activate a customer's plan through `POST /api/v1/admin/subscriptions/activate` (one transaction: ACTIVE subscription, SUCCEEDED `manual` payment record, ACTIVE entitlements; superseded unpaid pending purchases are cancelled/failed; audited). In production/staging, self-serve purchase now fails closed with 403 instead of creating dead-end pending transactions, `/api/v1/subscriptions/plans` reports `selfServePayments`, and web/dashboard show administrator-activation guidance instead of a dead-end Subscribe button. Evidence against real PostgreSQL 16: new activation tests 2/2 (production admin activation → connect entitlement → device enrollment; pending-purchase supersede) and existing payment-guard tests 4/4 pass; seeded migration up/down/up verified. Not merged; hosted deploy remains P0-1 owner-gated.

**Update (issue #671, merged via PR #672 at `9ebc1f69`):** P0-4/P1-11 code side — `release.yml` no longer builds/publishes the debug APK (which crashed at start on its empty control-plane URL; the Phase 71 contract now forbids `*.apk`), and the Linux job additionally builds the reproducible `irp-daemon` .deb via the existing builder with its version derived from the release tag, uploading `IRP-LinuxDaemon-{tag}.deb` under the `SHA256SUMS.txt` contract (verified locally: `phase71:test` 15/15, .deb built and checksum-verified). Android `MainActivity` now shows a configuration-required screen with local diagnostics instead of crashing when the URL is blank. Still owner-gated: creating the fresh release tag and running the publish (step 11); this was resolved for v0.4.0 by #677/#678 (all workspace versions unified at `0.4.0`; the unused `v0.3.0` tag is not reused).

**Update (issue #675, merged via PR #676 at `a85d48af`):** P1-2 code side — device telemetry is now real and device-scoped. A new durable `DeviceTelemetry` table (migration `20261221000000_device_telemetry`, rollback file) stores the latest report per enrolled device; `PUT /api/v1/remote/devices/:deviceId/telemetry` accepts only that device's `remote_client` token with strict bounded validation; `GET .../snapshot` and `GET .../analytics` read the stored report and return 404 until the device has reported instead of returning the API server's own probes. The daemon (`apps/daemon/src/cloud-telemetry.ts`) captures actual local measurements through `@irp/network` `NetworkMonitoringService`, authenticates with the existing opt-in cloud device credential, and reports periodically (default 60 s, clamped 30–3600 s via `IRP_CLOUD_TELEMETRY_INTERVAL_SECONDS`), with token reuse/one-time 401 renewal and failure backoff. Local evidence against real PostgreSQL 16: `@irp/api` 27 files / 275 tests passed (including the durable-store injection in the #674 activation suite), Prisma migrations + `migrate diff --exit-code` clean, `@irp/daemon` 17 files / 229 passed | 32 skipped (261), API/daemon build/typecheck/lint clean, `pnpm validate` / `validate:docs` / `validate:test` 15/15 passed. Merged via PR #676. Owner-only items (P0-1, P0-4, P0-5, #323, #463, Trivy gate) are unchanged.

**Update (issue #669, merged via PR #670 at `ae23f318`):** P1-3 publication flow fix — the image is built locally, scanned by Trivy (unchanged fail-closed HIGH/CRITICAL gate), and only then published to a staging tag; staging layer digests are verified against the scanned image (`scripts/docker-image-layers.mjs`) before the release tag is promoted and cosign-signed, so a failed scan leaves nothing published and a layer mismatch never reaches the release tag (runs 50508894340/50503199209). The gated-CI-commit check now requires ancestry of current main instead of equality with the moving `main` tip (run 50549680382). A green publish run is still blocked externally: every HIGH finding in those runs was 'no fix available' in Debian 13.8 base packages.

**Update (issue #667, merged via PR #668 at `3355cc07`):** code-side fixes for P0-2, P1-1, P1-4, P1-5 and P1-6 are implemented and locally tested (`@irp/api` 204 passed | 64 skipped, `@irp/auth` 15 passed, `@irp/web` 4 passed, `validate:test` 15 passed; lint/typecheck/build clean for affected packages); exact-SHA CI and review are pending, so these items are not closed by this note. P0-2: the API now serves `/verify-email` and `/reset-password` from `apps/web` with same-origin external assets. P1-1: policy writes require an administrator session with `runtime.execute` (device tokens stay read-only and revoked credentials fail immediately). P1-4: probes require `runtime.inspect` behind the general rate limit. P1-5: missing/invalid/expired tokens return 401. P1-6: `compose.yaml` passes `IRP_BOOTSTRAP_ADMIN_EMAILS`. Owner-only items (P0-1, P0-4, P0-5, #323, #463, Trivy gate) are unchanged.

**Update (2026-11-30, Linux gateway execution):** a change on branch `fix/linux-canonical-runtime-composition`, pushed and not merged, connects Linux gateway and tunnel execution to the canonical runtime and verifies it in network namespaces with userspace WireGuard. The assessment below still describes `main`. See [Linux execution](../architecture/gateway-and-tunnel-architecture.md#linux-execution-through-the-canonical-runtime) for evidence and remaining blockers. It does not close any item.

## 0. Scope and method

**Assumed first-release scope** (owner to confirm): the hosted control-plane API plus the Linux device package. `PROJECT_STATE.md` and `docs/release/linux-primary-platform.md` name Linux as the first production target. Android, iOS, Windows and macOS are listed separately in section 4. `ROADMAP.md` describes full clients on all five platforms; if all must ship at once, the platform items in section 4 become release blockers too.

**Evidence used**

- Source at the SHA below, GitHub Actions, GitHub releases and issues, Vercel build logs, and Supabase project metadata (read-only).
- Local build; API started with `NODE_ENV=production` against a throwaway PostgreSQL 16 with fake credentials; routes called over HTTP.
- Test accounts were activated by editing the throwaway database, because no mail relay exists locally.
- Both Debian packages built; the daemon package installed and run in this container, then purged.

**Evidence labels:** *Reproduced* = observed by running it. *Code* = read in source or configuration, not executed. *Missing* = no evidence found.

**Independent review:** a second agent tried to refute the P0 and P1 findings from code and GitHub and refuted none on substance; its corrections are included. It did not re-run the reproductions.

**Not done:** no real Android, iOS, Windows or macOS device; no hosted production request (the Vercel alias is behind Vercel login); no load or soak run; Prisma CLI migrations not run locally (engine download blocked; the SQL files were applied with `psql`).

## 1. Verified main SHA

`d6fa748f4526a75845b30c6aa1bdf5e9335cd614` (merge of PR #564). No pull request was open when the assessment started. PR #565 (owner, `release/linux-enduser-ready`, head `a798ce26`) was opened during it: documentation and `scripts/install-linux.sh` only. It changes no finding below. Its GitHub check runs passed except `macos-client` (cancelled); both Vercel commit statuses on it failed with "Deployment was blocked" (cause not investigated).

| Check at this SHA | Result |
| --- | --- |
| CI (repository validation, Debian 13 package, network-namespace chain, architecture) | success, run 46090660952 |
| System Assurance, Runtime Lab, CodeQL | success |
| Docker Publish | **failure**, run 46091954089 |
| Vercel `internet-resilience-platform-api` production | **ERROR**, `dpl_8gPoCT3FNgjBMUip9pX4ZFNgNrmP` |
| Vercel `my-repo` | rate limited |

Platform client workflows run on pull requests only, so they did not run on this SHA. On PR #564 `macos-client` was cancelled (unsupported runner configuration).

The previous main CI runs I listed (`2a980afc`, `4a8f9ea8`, `3f30d791`, `97abdb91`) all failed; `d6fa748f` is the first green one after them.

**Local run:** build passed (44/44 tasks). Tests: 87/88 tasks passed; `apps/api` 245/245 with PostgreSQL. The one failure, `packages/gateway-registry/src/probe.test.ts` (expects a timeout, got `ECONNREFUSED`), depends on this container's network; CI passed on the same SHA.

## 2. Actual product capabilities

| Area | What works | Evidence |
| --- | --- | --- |
| API startup | Starts in production mode; refuses missing database, mail relay or public URL; `/api/v1/ready` checks the database | Reproduced |
| Identity | Register, token-based email confirmation, login, sessions revocable server-side, bootstrap administrator via `IRP_BOOTSTRAP_ADMIN_EMAILS` | Reproduced |
| Authorization | Anonymous and unprivileged callers get 401/403 on admin, runtime, autopilot, intent and incident routes | Reproduced |
| Organizations | Create, add member; member sees own organization; outsider gets 404 | Reproduced; PostgreSQL integration tests |
| Remote device credentials | Admin enrollment, token exchange, a device cannot read another device's path | Reproduced |
| Persistence | Identity, tenancy, subscriptions, remote credentials and settings are PostgreSQL-backed | Code; integration tests |
| Linux network recovery | Real kernel route change, destination verification, commit and rollback in a network namespace | `packages/linux-client/src/linux-chain.e2e.test.ts`, CI job "Linux network-namespace end-to-end chain" |
| `irp-linux-client` package | Builds, installs on `debian:13` and passes a smoke test | CI "Linux primary device"; built locally |
| Observability | Structured request and error logs, metrics endpoint, telemetry setup | Reproduced (logs, `/api/v1/metrics`) |
| Backup rehearsal script | Dump and restore with row-count check works | Reproduced locally (33 tables, 42 rows, with a hand-made `_prisma_migrations` table) |

**Limits of these capabilities**

- The API's resilience runtime is built with `executionMode: 'simulation'` (`apps/api/src/index.ts`). Host network changes happen only on a Linux device.
- Neither `apps/daemon` nor `packages/linux-client` calls the control-plane API. The Linux device is standalone.

## 3. Production blockers (P0)

### P0-1. Hosted production cannot deploy

- **Component:** Vercel production environment; `scripts/validate-production-api-env.mjs` (working as intended).
- **Status (Reproduced from build log):** the preflight rejects the build. `DATABASE_URL` points to loopback and is not the TLS-verified transaction pooler with the `irp_runtime` role; `IRP_PUBLIC_BASE_URL` and `IRP_EMAIL_WEBHOOK_URL` are missing.
- **Related:** the Supabase project `irp-production` exists and reports healthy. `docs/guides/production-database.md` states the `irp_runtime` role has no password yet (not verified here). The most recent production build Vercel lists as `READY` that I saw is `d1a60714`, behind current main; GitHub reports that deployment's checks as failed, and I did not verify which build the production domain serves.
- **Existing tests:** `apps/api/src/production-env.test.mjs`.
- **Missing acceptance:** a production deployment of the release SHA with `/api/v1/ready` returning 200 and `database: healthy`; one real verification email delivered.
- **Type:** owner configuration. No code change. Issue #411.

### P0-2. Verification and password-reset links lead to 404

- **Component:** `apps/api/src/identity/auth-service.ts` (line 91 builds `<IRP_PUBLIC_BASE_URL>/verify-email?token=` and `/reset-password?token=`).
- **Status (Reproduced):** the API returns 404 for both paths. I found no page in `apps/web` or `apps/api/src/dashboard.ts` that consumes the token. The POST confirm endpoints work.
- **Existing tests:** `apps/api/src/auth-lifecycle.test.ts` exercises the API endpoints; nothing follows the emailed link.
- **Missing acceptance:** clicking the emailed link verifies the account, and the reset link sets a new password.
- **Note:** if `IRP_PUBLIC_BASE_URL` is a separate site that serves these paths, that site is not in this repository.

### P0-3. `irp-daemon` Debian package does not run away from its build machine

- **Component:** `scripts/build-linux-daemon-deb.sh` (`pnpm deploy --legacy`).
- **Status (Reproduced):** the package contains 20 symlinks into the build checkout's `packages/` directory. With that directory hidden, the installed daemon and CLI both fail with `ERR_MODULE_NOT_FOUND` (`@irp/core`, `@irp/config`).
- **Existing tests:** none. No workflow builds this package; CI covers only `irp-linux-client`. `docs/operations/linux-enduser-guide.md` recommends the daemon package to end users.
- **Source installer:** `scripts/install-linux.sh` uses the same deploy command. A deploy of `@irp/daemon` left 13 `@irp` links pointing into the checkout, so that installation depends on the checkout staying in place (the script itself was not run).
- **Missing acceptance:** build in CI, install on a clean `debian:13` with no checkout, `systemctl start irp-daemon`, `irp status` succeeds.

#### P0-3 fix evidence (PR #566)

**State:** merged via PR #566 (and earlier packaging work on #565). Packaging is self-contained on main. Remaining: full Linux Daemon Package workflow evidence on main if not yet green.

**Two causes the assessment missed:** besides the 20 links into `packages/` (22 counting 2 into `apps/`), neither app shipped the `config/*.yaml` files that `@irp/config` loads, so removing the links alone still left `irp config` failing; and `pnpm deploy --legacy` resolved registry versions afresh instead of from `pnpm-lock.yaml`.

| Item | Value |
| --- | --- |
| Code commit | `14813051b0e8e14d47855259d5bc0b50eafe6666` (CI built merge ref `32309c34`, identical tree) |
| Package | `irp-daemon_0.3.0~prerelease_amd64.deb` |
| SHA-256 | `52af47424dd6b382c287de90997a5c2f87a50b0fb6434e82b861656d0d98a7af` |
| Install target | Debian GNU/Linux 13.8 (trixie), systemd 257.13-1~deb13u1, Node.js 24.22.3, privileged container on a GitHub runner, no repository checkout |
| CI run | `Linux Daemon Package` 46183854480; artifact `irp-daemon-deb-32309c34…`, kept until 2026-12-12 |
| Symlinks | 0 of 20347 package entries; none in the installed tree after install, reinstall, upgrade and remove/reinstall |
| Clean-machine installation | Passed, systemd verified |
| Reproducibility | Same SHA-256 from two checkout paths in CI and from a separate Ubuntu 24.04 host given the same `SOURCE_DATE_EPOCH` |

The checksum belongs to that commit: file times come from the built commit, so a later commit gives a different value.

**Passed on Debian 13 with systemd:** 159 daemon and 148 CLI dependencies resolve and every `@irp` package and both entry points import; CLI starts; unit references installed paths and keeps its hardening; `irp status` exits 3 with no daemon; `systemctl start`, 15 s without restart, process owned by `irp`, `irp status` answers (exit 2, degraded), restart, stop; second install leaves `/etc/irp/irp.env` unchanged; upgrade from a recreated old layout; remove and reinstall.

**Passed locally (Ubuntu 24.04, no systemd):** the same script with the checkout renamed away; upgrade from a really built old package; `scripts/install-linux.sh` with `NO_SYSTEMD=1`; `pnpm daemon-package:test` 5/5; `pnpm validate`; deployment-contract tests 7/7.

**Reviews:** the Codex and Kilo review bots reported no findings. Codex reviewed `3e573e25`, before the one-line compressor change.

**Remaining limitations**

- No physical or virtual machine, and no reboot. The test machine is a privileged container.
- `irp status` reports `degraded` in that environment; a healthy state and live route changes are not covered by this test.
- amd64 only.
- Upgrading leaves the service stopped (existing `prerm`/`postinst` behaviour).
- The unit sets no `NODE_ENV`, so `config/development.yaml` applies and the daemon logs at debug level.
- `scripts/install-linux.sh` with systemd was not run.
- Publishing the package in a release is still P0-4.

### P0-4. No installable release has been produced

- **Component:** `.github/workflows/release.yml`.
- **Status (Reproduced from GitHub):** the only GitHub release, `v0.2.3`, has no assets. The latest tag run (`v0.3.0`, run 41933641608) was cancelled after the Android build failed, so publishing was skipped. The other release runs listed failed. The workflow builds neither Debian package; its Linux asset is a `.tar.gz` of `linux-client`.
- **Existing tests:** `scripts/phase71-release.test.mjs`, `scripts/package-linux-bundle.test.mjs`.
- **Missing acceptance:** a tag run on the release SHA that publishes the Linux package and checksums.
- **Note:** the workflow has changed since those runs may have executed; its current version has not been run.

### P0-5. No customer can activate a subscription or enroll a subscription device

- **Component:** `apps/api/src/subscription-api.ts`, `packages/database/prisma/migrations`.
- **Status (Reproduced and Code):** no migration or script inserts a `SubscriptionPlan`, so `/api/v1/subscriptions/plans` is empty and purchase returns 404. I found no route that creates plans. Payment verification accepts only the `test` provider, which production rejects; any other provider throws "not configured". `/api/v1/devices/enroll` then returns 403.
- **Existing tests:** `apps/api/src/subscription-payment-guard.test.ts` (inserts its own plan).
- **Missing acceptance:** a verified user obtains an entitlement and enrolls a device in production mode.
- **Owner decision needed:** integrate a payment provider, add manual administrator activation, or remove subscriptions from the first release. Admin-issued remote device credentials work without a subscription.

## 4. Missing real-world acceptance tests

| Area | State | Missing |
| --- | --- | --- |
| Linux | Package install and namespace chain in CI | Run on a real machine: boot, reboot, upgrade, uninstall, real link failure and recovery |
| Long-running stability | Weekly public soak: last two runs failed in setup steps (45012717279, 43702673350); earlier ones succeeded on older SHAs | Soak of the release SHA (#323) |
| Multi-device | Missing | Two or more enrolled devices against one control plane |
| Network failure and recovery | Namespace tests; database saturation test | Real WAN loss; database outage and recovery on the hosted deployment |
| Production database | Local rehearsal only: PostgreSQL 16 with 12 migrations, 36 tables and 14 rows on Debian/Alpine images; production restore rehearsal not run | Restore rehearsal from `irp-production`; scheduled backups and backup-failure alert (#411) |
| Regional validation | Runs listed were cancelled | One successful run, if required for release |
| Android | Unit tests and debug APK on pull requests | Device run. See below |
| iOS | Simulator build, unsigned | Signing, device run |
| Windows, macOS | Typecheck, lint, unit tests | Installer, device run. Both are packages with no installer |

**Platform defects (outside first-release scope unless the platform ships)**

- **Android app crashes at start as built (Code, not run on a device):** `res/values/strings.xml` has an empty `irp_control_plane_base_url`; `MainActivity.onCreate` passes it to `HttpControlPlaneClient.create`, which uses `require(isNotBlank)` with no handler. See P1-11 because `release.yml` would publish this APK.
- **Android VPN (Code):** the default transport `UnavailablePacketForwardingTransport` always returns false.
- **iOS VPN (Code):** `runTransport` in `PacketTunnel/PacketTunnelProvider.swift` always throws `transportUnavailable`.
- **iOS configuration:** `IRPControlPlaneBaseURL` is empty (handled without a crash); distribution is source only.

## 5. Existing completed functionality (do not rebuild)

- Fail-closed production configuration and mail-relay requirement.
- PostgreSQL repositories for identity, sessions, tenancy, remote credentials, settings, rate limits (#410 source work; the issue is still open).
- Organization, project and workspace management; Phase 119 tenant-isolation hardening.
- Linux observe, route, verify and rollback chain with privilege gates.
- `irp-linux-client` packaging and install test.
- Production database schema documented as applied on `irp-production`. Supabase's own migration list is empty, which is expected if Prisma history is in `_prisma_migrations` (not queried). The only security advisory is an informational one on that table.
- Docker image build and the Compose smoke test.

## 6. Remaining work

### P1: must fix before production

| ID | Component | Status and evidence | Missing acceptance | Existing tests |
| --- | --- | --- | --- | --- |
| P1-1 | `apps/api/src/index.ts` ~1426, `POST /api/v1/remote/devices/:deviceId/policy` | Reproduced: a device token holding only read scopes switched the **server-wide** runtime to `live`; an admin snapshot confirmed it. `requiredPermissions: []`. Code: `requireRemoteClient` only verifies the token signature and expiry, with no revocation lookup, so a revoked device keeps access until its token expires (900 s) | Write needs a write scope or admin; one device cannot change global state | `device-data-plane.test.ts` (this refusal not covered, as far as read) |
| P1-2 | Same file ~1362-1414; `apps/daemon` | Reproduced/Code: device snapshot and analytics return the API server's own measurements; no route receives device telemetry; the daemon never calls the API. P0 if remote device monitoring is promised | Device data comes from the device, or the claim and screens are removed | none for real device data |
| P1-3 | `.github/workflows/docker-publish.yml` | Reproduced: scan reference omits the owner (`ghcr.io/internetresilienceplatform@…`, `NAME_INVALID`). The image is pushed **before** the scan, so `sha-d6fa748` was pushed unscanned and unsigned | Correct reference; unscanned images are not left published; a green publish run with signature | `scripts/docker-publication-policy.test.mjs` (tags only) |
| P1-4 | `apps/api/src/index.ts:1227`, `POST /api/v1/probes/run` | Reproduced: anonymous caller triggers outbound network probes; no pre-handler or rate limit | Authentication and rate limit | none found |
| P1-5 | `apps/api/src/subscription-api.ts:46` | Reproduced: anonymous `GET /api/v1/devices` and `/admin/subscriptions` return 500, not 401. Clients cannot tell an expired session from a server fault | 401 for missing or expired token | none found |
| P1-6 | `compose.yaml` | Code: `IRP_BOOTSTRAP_ADMIN_EMAILS` is not passed to the API container, so a Compose deployment cannot create its first administrator without a Compose override or a database edit | First admin can be created in a Compose deployment | `docker-smoke.sh` does not check it |
| P1-7 | `scripts/ops/db-restore-rehearsal.sh`, #411 | Missing: no run against production; no schedule. The guide says the free plan has no scheduled backups (plan not verified). Local rehearsal now passes on PostgreSQL 16 with 12 migrations (36 tables, 14 rows) on Debian/Alpine images; database alert rules added for unavailability/saturation | Recorded restore from production; backup schedule; alert on failure | local rehearsal only |
| P1-8 | Linux runtime, #323 | Missing: no soak or real-machine evidence for the release SHA | Recorded soak and failure-recovery run on the release SHA | CI namespace chain |
| P1-9 | Packaging, `packages/database/prisma/rollbacks` | Missing: no install-over-previous or rollback acceptance; 2 of 8 migrations have rollback files | Upgrade and rollback of the package and of the API with its schema, executed once and written down | version-ordering assertion; fresh install |
| P1-10 | `package.json` files, tags, `CHANGELOG.md` | Resolved for v0.4.0: all 45 workspace manifests are `0.4.0`, repository validation enforces root/workspace version equality, packaging defaults and CI assertions are aligned, and `CHANGELOG.md` records the release | One version scheme and an unused release tag | none |
| P1-11 | `release.yml`, `clients/android` | Code: release would publish a debug APK that crashes at start | Configure the URL and launch on a device, or drop the APK from the release | Android unit tests do not launch the activity |

### P2: important, can follow the first release

| Item | Evidence |
| --- | --- |
| Federation routes answer 503 in production (no durable store) | Reproduced; deliberate fail-closed |
| Anonymous access to `/api/v1/platform/status`, `/measurements`, `/metrics`, `/docs` | Reproduced; confirm it is intended |
| Ordinary users cannot create organizations (members have no permissions) | Reproduced; product decision |
| Dependency advisories. Full `pnpm audit`: 2 critical, 2 high, 8 moderate, 1 low (matches GitHub's count of 13). Both criticals are `tinypool` through `vitest`, and one high is `vite`: development tooling, which the `Dockerfile` leaves out of the runtime image. `pnpm audit --prod`: 1 high (`effect`, through `prisma`), 2 moderate | Reproduced; reachability not analysed; Dependabot alert details not readable (403) |
| Stray files in repository root: `workspace.patch` (2231 lines), `compose.dev.yaml.bak-*` | Code |
| `RELEASE_GATE_ROADMAP.md` says a `latest` image tag is published; the policy forbids it | Code |
| `compose.yaml` publishes PostgreSQL port 5432 on the host | Code |
| `fly.toml` sets no database or mail configuration and conflicting memory values | Code; confirm whether Fly is a target |
| `gateway-registry` timeout test depends on the network it runs in | Reproduced |
| `macos-client` runner configuration unsupported | PR #564 check |

### P3: future enhancement

- Autonomous egress provisioning without a user-owned server (#463).
- Kubernetes and Terraform (`infra/` holds placeholder READMEs only).
- Android and iOS packet forwarding, Windows and macOS installers, if those platforms are outside the first release.
- DNS writes by the non-root daemon (documented as intentionally disabled).

## 7. Shortest path to production release

1. **Confirm scope** (owner): Linux plus hosted API; subscriptions in or out (P0-5).
2. **P0-3:** self-contained `irp-daemon` package, built and install-tested in CI.
3. **P0-4 with P1-10, P1-11:** release workflow publishes that package under a fresh version; no broken APK.
4. **P0-2, P1-5:** working email link pages and correct 401s.
5. **P1-1, P1-4:** close the device policy write and anonymous probe.
6. **P1-3, P1-6:** fix image publication; pass the bootstrap admin variable.
7. **P0-1** (owner): set production variables and the database role password; deploy the release SHA.
8. **P0-5:** implement the chosen subscription path.
9. **P1-2:** connect device data, or remove the remote monitoring claim.
10. **Acceptance on the release SHA:** P1-7, P1-8, P1-9.
11. Tag and publish.

Steps 2 to 6 need no hosted access. Step 7 can run in parallel.
