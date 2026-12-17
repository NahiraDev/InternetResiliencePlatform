# Active Work

Canonical coordination record for parallel agents. Keep this file short and factual. Detailed product intent lives in [`docs/PRODUCT_GOALS.md`](../docs/PRODUCT_GOALS.md); verified implementation truth lives in [`PROJECT_STATE.md`](../PROJECT_STATE.md).

## Current baseline

- Repository: `NahiraDev/InternetResiliencePlatform`
- Default branch: `main`
<<<<<<< HEAD
- Reviewed main SHA: `d5769cdd8409d8e8121ef7c157be5c8e504b2649` (PR #620 merge). Its Linux Daemon Package, System Assurance and Runtime Lab passed; `Validate repository` failed the production Docker smoke because the Docker `deps` stage omitted `patches/` before `pnpm install --frozen-lockfile`.
=======
- Reviewed main SHA: `fba34f89ae1be49daeff694b08f7e9889e9afc79` (merge of PR #630, 2026-12-16). Exact-SHA CI for `fba34f89`: `CI` run [49913001734](https://github.com/NahiraDev/InternetResiliencePlatform/actions/runs/49913001734) — namespace chain, Debian 13 primary device, Architecture contract and required Linux gateway E2E `SUCCESS`, `Validate repository` still in progress at last check; `Linux Daemon Package` run [49913001644](https://github.com/NahiraDev/InternetResiliencePlatform/actions/runs/49913001644) likewise in progress — re-check both before quoting `fba34f89` as fully green. Prior exact-SHA baseline `4a825323`: `CI` passed and the packaged soak passed (6/6 failovers, 12/12 failback checks); Docker Publish failed the fail-closed Trivy scan (46 HIGH, 0 CRITICAL), so no image was signed.
>>>>>>> origin/main
- Product status: prerelease / developer-preview; not production-certified.
- Immediate delivery target: real Linux Full Client, Debian 13 reference platform.
- Canonical production orchestration authority: `@irp/resilience-runtime`.
- Latest merged slices on main: PR #625 (vite 6.4.6 security fix), PR #624 (code-scanning alert fix), PR #623 (vite override 6.4.6), PR #622 (capacity: verified release and usage-allocation ownership isolation), PR #621 (capacity: durable allocation seed, restart-stable counter baseline, idempotent gap replay, ledger-to-entitlement reconciliation and allocation ownership), PR #620 (packaging/CI fixes for the capacity slice), PR #619 (transparent-egress runtime corrections), PR #618 (capacity data-path recovery), PR #617 (CI fix: order CLI build before daemon acceptance tests; update macOS runner), PR #616 (gateway: entitlement admission, kernel byte metering and release on capacity end), PR #600 (production CA configuration and Docker scan diagnostics), PRs #594/#596 (daemon cloud command poller), PR #593 (effect advisory), PR #591 (durable device command queue, server-side), PR #590 (failback E2E decision race), PR #584 (Polkit DNS for `irp`), #585 (fail-closed capacity metering), #586 (route intent into `RoutingEngine`), #587 (probe-only gateway), PR #578 (IPv4 default-route uplink failover), PR #580 (opt-in controlled failback), PR #581 (packaged-daemon soak coverage for opt-in failback); PR #575/#576 remain the MPTCP-observation and strict-capacity-admission slices. CapacityProvisioningService has been wired to ResilienceRuntime via PrivilegedMutationBoundary and ActionTransactionEngine (CapacityProvisioningRuntimeAdapter), with SharedInfrastructureAdapter reused for acquisition and real byte-counter metering through GatewayInterfaceCounterReader/GatewayUsageLedger.
- **Daemon integration (MISSION 4):** CapacityProvisioningRuntimeAdapter registered in the daemon's RuntimeAdapterRegistry (`apps/daemon/src/index.ts`) and reachable through the production runtime cycle; route/DNS mutations wired to canonical Linux `RoutingEngine` and DNS control planes with verified rollback; daemon-level integration tests added (`apps/daemon/src/capacity-daemon-integration.test.ts`) covering discovery, invocation, failure/rollback at tunnel, route and egress stages, idempotency, release and rollback verification.
- Open master/workstream trackers: #272, #323, #411, #463. #410 is CLOSED and must not be reopened without evidence of a regressed acceptance criterion.
- **Open PR:** none at 2026-12-16 reconciliation. Active branch `feature/issue-463-multi-gateway-wireguard-failover` (based on `fba34f89`, issue #463 plan comment 7787022717, local only — no push/PR without owner approval) adds enrolled multi-gateway WireGuard selection with namespace E2E evidence; see "Current active change" below.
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

<<<<<<< HEAD
- #463 slice on `feature/463-capacity-data-path-recovery` (base `d5769cdd8409d8e8121ef7c157be5c8e504b2649`): production Docker `deps` now stages `patches/` before frozen install; macOS loads the extensionless SystemConfiguration framework through `ffi.DynamicLibrary`; capacity provisioning begins the exact allocation in the canonical durable `GatewayUsageLedger` before route installation, samples cumulatively, folds allocations on release/rollback and derives quota from measured ledger usage; restart reconciliation re-proves tunnel/interface/route/egress and resumes metering, while interrupted nonterminal sessions are compensated rather than silently replaced; tenant/plan lookups report ambiguity instead of choosing first/last; `provision()` returns the completed bounded result and `provisionStart()` is the explicit acceptance/polling contract. File-backed capacity stores remain in use. Local focused evidence at commit `7d73ee95fb7c89afd313180b51452a448f6d9002`: resilience-runtime 1126 passed, daemon 165 passed, tunnel 47 passed, capacity/file-store/tunnel regression tests passed, architecture check passed. Still missing for #463: real authorized provider capacity source, end-to-end egress verification on real Linux, throughput verification, physical host acceptance, PostgreSQL/owner-backed accounting; issues #463, #323 and #272 remain open.
=======
- **Branch `feature/issue-463-multi-gateway-wireguard-failover`** (base `fba34f89`, issue #463): enrolled multi-gateway WireGuard selection — host-held enrollment file with per-gateway endpoint/peer key/credential/interface, owner consent (`enabled`) and operator trust (`trusted`); one WireGuard provider per gateway behind one authorized-provider tunnel plane; gateway plane decoupled gateway id from underlay source id with legacy behavior preserved; enrollment re-read each synchronize with removal = revocation. New required namespace E2E (`gateway-two-gateways.integration.test.ts` in the `linux-gateway-e2e` job + manifest) proves peer-observed egress, measured switch on owner stop, and revoked-gateway refusal. Operator surface: `irp gateway list|validate`. Local evidence (Node 24, namespace): resilience-runtime 1167 passed, gateway-registry 147 passed, tunnel 47 passed, linux-client 311 passed, daemon 203 passed, CLI 49 passed; two-gateway + legacy egress/chain + one daemon gateway E2E scenario passed under `unshare`; architecture check, eslint and per-package tsc clean. Not pushed/merged; physical hardware, a real gateway provider and hosted PostgreSQL remain external blockers. Direct Mode (PR #630) is merged on main; Docker Publish stays red at the fail-closed Trivy gate.
- **Merged PR #630** (record): Direct Mode delivery, fast failover wake, capacity operator activation, live DNS readback verification, fail-closed control channel fix. Exact-SHA CI status for `fba34f89` is recorded in the baseline above.
- Dependabot alert clearance on branch `fix/dependabot-security-alerts` (base main `4a8253230ca468d7b8e306676003c94e26bf3f30`): clears all 10 open Dependabot alerts (2 critical `tinypool`, 8 moderate `vitest`/`@vitest/mocker`/`glob`/`minimatch`) by updating parents within existing ranges — workspace overrides `vitest`/`@vitest/coverage-v8` 3.2.7 → 4.1.12 (root/metrics exact pins aligned; tinypool and the test-exclude/glob@10/minimatch@9 path leave the graph) and `@fastify/static` 10.1.5 → 10.1.12 (glob ^14 → minimatch ^11.0.8), plus `typescript-eslint` updated within `^8.72.2` to the latest 8.x (minimatch ^11.0.1). Lockfile regenerated with pnpm 11.21.0. Local evidence: `pnpm audit` 0 vulnerabilities (was 2 critical + 8 moderate); full turbo test 88/88 tasks under vitest 4.1.12; typecheck 82/82; lint 82/82; `pnpm validate`, `architecture:check`/`guards` clean; daemon build clean. The `@opentelemetry/api` peer warning (`pnpm peers check`) is pre-existing and unchanged. Dependabot's own grouped update run on `4a825323` failed (manifest-only bump against the overrides) and is superseded by this branch.
- Read-only Supabase verification confirms 9/9 migrations and `DeviceCommand` with RLS/policy already present; do not reapply migrations or recreate tables. The `irp_runtime` role still needs an owner-set password. The connected Vercel account exposes no IRP project, so production variables/readiness remain unverified.
- Physical-device acceptance and a real egress provider remain external tasks (see `PROJECT_STATE.md` section 4). Do not represent namespace or container evidence as hardware evidence.
>>>>>>> origin/main
- Read-only Supabase verification confirms 9/9 migrations and `DeviceCommand` with RLS/policy already present; do not reapply migrations or recreate tables. The `irp_runtime` role still needs an owner-set password. The connected Vercel account exposes no IRP project, so production variables/readiness remain unverified.
- Physical-device acceptance and a real egress provider remain external tasks (see `PROJECT_STATE.md` section 4). Do not represent namespace or container evidence as hardware evidence.
