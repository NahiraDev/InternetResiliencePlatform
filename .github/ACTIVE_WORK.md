# Active Work

Canonical coordination record for parallel agents. Keep this file short and factual. Detailed product intent lives in [`docs/PRODUCT_GOALS.md`](../docs/PRODUCT_GOALS.md); verified implementation truth lives in [`PROJECT_STATE.md`](../PROJECT_STATE.md).

## Current baseline

- Repository: `NahiraDev/InternetResiliencePlatform`
- Default branch: `main`
- Reviewed main SHA: `7d4d7baa32d955c5f5e930d8f9cc8a5d637ca4ee` (PR #600 merge). Exact-SHA CI and Linux Daemon Package succeeded on 2026-12-10; Docker Publish failed on image scan (diagnostics improved in open PR #601). Re-check before any later merge.
- Product status: prerelease / developer-preview; not production-certified.
- Immediate delivery target: real Linux Full Client, Debian 13 reference platform.
- Canonical production orchestration authority: `@irp/resilience-runtime`.
- Latest merged slices: PR #600 (DB TLS CA cert + image scan), PR #599 (cloud command idempotency), PRs #594/#596 (daemon cloud command poller), PR #593 (effect advisory), PR #591 (durable device command queue, server-side), PR #590 (failback E2E decision race), PR #584 (Polkit DNS for `irp`), #585 (fail-closed capacity metering), #586 (route intent into `RoutingEngine`), #587 (probe-only gateway), PR #578 (IPv4 default-route uplink failover), PR #580 (opt-in controlled failback), PR #581 (packaged-daemon soak coverage for opt-in failback); PR #575/#576 remain the MPTCP-observation and strict-capacity-admission slices.
- Current documentation reconciliation: this PR (docs only).
- Open master/workstream trackers: #272, #323, #410, #411, #463.
- Vercel checks are not part of the current Linux delivery priority; do not spend implementation time on them unless explicitly reprioritized.

## Current priority order

1. **Linux real usability and external validation (#323):** validate clean Debian 13 installation, daemon/systemd lifecycle, kernel/real-interface behavior, restart and interrupted-transaction recovery, operator revert, and a real runtime soak.
2. **Real alternate egress (#463):** choose and integrate an actual authorized provider/partner/community capacity source; connect discovery, entitlement, reservation, tunnel lifecycle, real metering, destination verification and release through the canonical runtime.
3. **API durability and hosted database (#410/#411):** #410's PostgreSQL repository implementation and integration suites are validated by successful exact-SHA `Validate repository` jobs on recent main SHAs; reconcile the tracker against its acceptance criteria. #411 remains the separate owner-approved production database, pooling, backup and restore work.
4. Continue only with the smallest end-to-end work item that advances one of these outcomes.

Do not create a new phase or broad refactor as a substitute for closing a concrete integration gap.

## Active agent slots

| Slot | Role | Scope | Rule |
|---|---|---|---|
| A | Linux implementation owner | One Linux runtime/package issue | One owner per affected package/files |
| B | Runtime/CI verifier | Exact-SHA CI, runtime and failure evidence | May not weaken or skip required tests |
| C | Architecture reviewer | Ownership, contracts and dependency direction | Review before any architecture evolution |
| D | Egress integration owner | #463 real capacity source/runtime path | No synthetic provider, fake credentials or usage |
| E | Documentation/integration owner | Current state, handoffs and cross-PR reconciliation | Never treat historical docs as current truth |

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

- Documentation reconciliation to main `7d4d7baa` (this PR); no code change.
- Physical-device acceptance, a real egress provider, applying the `DeviceCommand` migration to `irp-production`, and the owner's Vercel production configuration (`DATABASE_URL`, `DATABASE_CA_CERT`, `IRP_EMAIL_WEBHOOK_URL`, `IRP_PUBLIC_BASE_URL`) remain external tasks (see `PROJECT_STATE.md` section 4). Do not represent namespace or container evidence as hardware evidence.
