# Active Work

Canonical coordination record for parallel agents. Keep this file short and factual. Detailed product intent lives in [`docs/PRODUCT_GOALS.md`](../docs/PRODUCT_GOALS.md); verified implementation truth lives in [`PROJECT_STATE.md`](../PROJECT_STATE.md).

## Current baseline

- Repository: `NahiraDev/InternetResiliencePlatform`
- Default branch: `main`
- Reviewed main SHA: `4a8253230ca468d7b8e306676003c94e26bf3f30` (PR #625 merge); `CI` ([run 49323045807](https://github.com/NahiraDev/InternetResiliencePlatform/actions/runs/49323045807)) passed all required jobs and `Linux Daemon Package` ([run 49323045546](https://github.com/NahiraDev/InternetResiliencePlatform/actions/runs/49323045546)) passed the `.deb` build, clean Debian 13 install and packaged-daemon soak (6/6 failovers, 12/12 failback checks, 158 samples, 0 violations). Docker Publish ([run 49330807428](https://github.com/NahiraDev/InternetResiliencePlatform/actions/runs/49330807428)) failed the fail-closed Trivy scan on the same SHA (46 HIGH, 0 CRITICAL Debian 13 OS findings; no fixed versions in trixie, fixes only in unstable; bookworm is not a fix for ncurses/sqlite3/systemd/acl/perl), so no image was signed. Prior exact-SHA checks for `8b381a92` and `6db5c99f` are retained in `PROJECT_STATE.md`.
- Product status: prerelease / developer-preview; not production-certified.
- Immediate delivery target: real Linux Full Client, Debian 13 reference platform.
- Canonical production orchestration authority: `@irp/resilience-runtime`.
- Latest merged slices: PR #625 (vite 6.4.6 security fix), PR #624 (code-scanning alert fix), PR #623 (vite override 6.4.6), PR #622 (capacity: verified release and usage-allocation ownership isolation), PR #621 (capacity: durable allocation seed, restart-stable counter baseline, idempotent gap replay, ledger-to-entitlement reconciliation and allocation ownership), PR #620 (packaging/CI fixes for the capacity slice), PR #619 (transparent-egress runtime corrections), PR #618 (capacity data-path recovery), PR #617 (CI fix: order CLI build before daemon acceptance tests; update macOS runner), PR #616 (gateway: entitlement admission, kernel byte metering and release on capacity end), PR #600 (production CA configuration and Docker scan diagnostics), PRs #594/#596 (daemon cloud command poller), PR #593 (effect advisory), PR #591 (durable device command queue, server-side), PR #590 (failback E2E decision race), PR #584 (Polkit DNS for `irp`), #585 (fail-closed capacity metering), #586 (route intent into `RoutingEngine`), #587 (probe-only gateway), PR #578 (IPv4 default-route uplink failover), PR #580 (opt-in controlled failback), PR #581 (packaged-daemon soak coverage for opt-in failback); PR #575/#576 remain the MPTCP-observation and strict-capacity-admission slices. CapacityProvisioningService has been wired to ResilienceRuntime via PrivilegedMutationBoundary and ActionTransactionEngine (CapacityProvisioningRuntimeAdapter), with SharedInfrastructureAdapter reused for acquisition and real byte-counter metering through GatewayInterfaceCounterReader/GatewayUsageLedger.
- **Daemon integration (MISSION 4):** CapacityProvisioningRuntimeAdapter registered in the daemon's RuntimeAdapterRegistry (`apps/daemon/src/index.ts`) and reachable through the production runtime cycle; route/DNS mutations wired to canonical Linux `RoutingEngine` and DNS control planes with verified rollback; daemon-level integration tests added (`apps/daemon/src/capacity-daemon-integration.test.ts`) covering discovery, invocation, failure/rollback at tunnel, route and egress stages, idempotency, release and rollback verification.
- Open master/workstream trackers: #272, #323, #411, #463. #410 is CLOSED and must not be reopened without evidence of a regressed acceptance criterion.
- Vercel checks are not part of the current Linux delivery priority; do not spend implementation time on them unless explicitly reprioritized.

## Current priority order

1. **Linux real usability and external validation (#323):** validate clean Debian 13 installation, daemon/systemd lifecycle, kernel/real-interface behavior, restart and interrupted-transaction recovery, operator revert, and a real runtime soak.
2. **Real alternate egress (#463):** choose and integrate an actual authorized provider/partner/community capacity source; connect discovery, entitlement, reservation, tunnel lifecycle, real metering, destination verification and release through the canonical runtime.
3. **API durability and hosted database (#410/#411):** #410's PostgreSQL repository implementation and integration suites were validated by the exact-SHA `Validate repository` job on `73ce566`; reconcile the tracker against its acceptance criteria. #411 remains separate owner-approved production database, pooling, backup and restore work.
4. Continue only with the smallest end-to-end work item that advances one of these outcomes.

Do not create a new phase or broad refactor as a substitute for closing a concrete integration gap.

## Active agent slots

| Slot | Role                            | Scope                                               | Rule                                             |
| ---- | ------------------------------- | --------------------------------------------------- | ------------------------------------------------ |
| A    | Linux implementation owner      | One Linux runtime/package issue                     | One owner per affected package/files             |
| B    | Runtime/CI verifier             | Exact-SHA CI, runtime and failure evidence          | May not weaken or skip required tests            |
| C    | Architecture reviewer           | Ownership, contracts and dependency direction       | Review before any architecture evolution         |
| D    | Egress integration owner        | #463 real capacity source/runtime path              | No synthetic provider, fake credentials or usage |
| E    | Documentation/integration owner | Current state, handoffs and cross-PR reconciliation | Never treat historical docs as current truth     |

Slots are coordination roles, not a requirement to launch five agents. Use only the smallest number of agents needed.

## Coordination rules

- One agent owns a file/package at a time. Announce scope and inspect existing branches/PRs before editing.
- Every task must identify the user-visible outcome, canonical owner, current implementation gap, non-goals and acceptance evidence.
- The canonical architecture is in `docs/architecture/IRP-SUPERPLATFORM-REFERENCE-ARCHITECTURE.md`; do not create a competing control plane or decision authority.
- Read `AGENTS.md`, `PROJECT_STATE.md`, this file, `.github/AGENT_PROTOCOL.md`, `docs/PRODUCT_GOALS.md` and the relevant subsystem/phase contract before work.
- Check current `main`, open PRs, issue state and exact-SHA CI. Do not rely on an agent's pasted summary or stale SHA.
- Extend existing canonical owners. Search for current implementation and consumers before adding abstractions or files.
- Keep changes narrow; no unrelated formatting, cosmetic redesign, speculative frameworks or duplicate documentation.
- A green build or unit test is not proof of runtime, hardware, external-provider or production readiness.
- Never claim a capability from source presence, mocks, simulations or test fixtures alone.
- Keep Vercel/deployment work out of the Linux critical path unless the owner explicitly changes priorities.
- Agents may commit/push feature branches and open PRs when authorized. No merge, release, tag, production deployment, paid infrastructure activation or provider purchase without explicit owner approval.
- If a task needs hardware, external credentials, paid services, destructive network changes or an architecture decision, isolate the blocker and report it; do not silently substitute a mock.
- Every handoff must include base/head SHA, PR, exact tests/CI, runtime evidence, known limitations and the next concrete dependency.

## Current active change

- Linux Full Client completion on branch `fix/linux-full-client-completion` (base main `4a825323`, **opened as PR #626 on 2026-12-15 — feature commit `389a997c91e957fc88513800fc853a9852ef286c`, doc commits `dc84d7a7`/`a19ca593`, then Kilo review fixes (provisioning/operator-operation serialization and guarded post-mutation reads) on the same branch): (1) canonical capacity operator surface — `CapacityProvisioningService.listSessions()` plus per-session release/rollback/recovery serialization and no-double-provider-release rollback semantics (`packages/resilience-runtime/src/capacity/capacity-provisioning.ts`); safe session-summary projection (`apps/daemon/src/capacity-control.ts`, no credentials/raw tunnel config/fencing tokens); `ControlPort`/`ControlServer` capacity routes (`GET /v1/capacity`, `GET /v1/capacity/sessions[/:id]`, `POST /v1/capacity/release|rollback|recovery`) with strict validation, 404/403/409 mapping and running+live-authorization gating; `controlPort()` wiring with runtime events; `irp capacity status|list|show|release|rollback|recover` CLI commands; (2) truth-doc reconciliation — `PROJECT_STATE.md`, this file, release-candidate/debian-acceptance/end-user/running-the-daemon docs and the capacity architecture doc updated to the `4a825323` evidence base (CI 49323045807, package 49323045546, Docker Publish 49330807428) and the polkit-shipped DNS state. Local evidence: focused vitest suites 135 passed (daemon index/control-server/capacity integration, CLI, capacity provisioning incl. new operator-lifecycle tests), daemon/CLI/resilience-runtime `tsc --noEmit` clean, resilience-runtime rebuilt for workspace dist. Still open: Docker Publish stays red at the fail-closed Trivy gate (46 HIGH/0 CRITICAL Debian 13 OS findings, no fixed version in trixie; bookworm not a fix for 5 of 6 affected source packages) — no honest fix exists in a supported base, so the gate was preserved and documented; real provider capacity, physical hardware and hosted PostgreSQL remain external blockers. Issues #463, #323, #272, #411 remain open; #410 stays closed.
- Read-only Supabase verification confirms 9/9 migrations and `DeviceCommand` with RLS/policy already present; do not reapply migrations or recreate tables. The `irp_runtime` role still needs an owner-set password. The connected Vercel account exposes no IRP project, so production variables/readiness remain unverified.
- Physical-device acceptance and a real egress provider remain external tasks (see `PROJECT_STATE.md` section 4). Do not represent namespace or container evidence as hardware evidence.
