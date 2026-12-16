# Active Work

Canonical coordination record for parallel agents. Keep this file short and factual. Detailed product intent lives in [`docs/PRODUCT_GOALS.md`](../docs/PRODUCT_GOALS.md); verified implementation truth lives in [`PROJECT_STATE.md`](../PROJECT_STATE.md).

## Current baseline

- Repository: `NahiraDev/InternetResiliencePlatform`
- Default branch: `main`
- Reviewed main SHA: `2f886dafd58c00d1ba5eff42f8761b42f313ace9` (PR #628 merge, 2026-12-15). Exact-SHA `CI` and `Linux Daemon Package` workflows succeeded (gateway E2E, network-namespace E2E, Debian 13 primary device, Architecture contract, Validate repository, clean systemd install, packaged namespace soak). Docker Publish failed the fail-closed Trivy scan (Debian 13 OS findings; no fixed versions in trixie).
- Product status: prerelease / developer-preview; not production-certified.
- Immediate delivery target: real Linux Full Client, Debian 13 reference platform.
- Canonical production orchestration authority: `@irp/resilience-runtime`.
- Latest merged slices: PR #628 (Linux Direct Mode one-action activation + fast uplink-probe wake), PR #627 (Dependabot alert clearance: vitest 4.1.12 / tinypool / @fastify/static / typescript-eslint), PR #626 (capacity operator lifecycle over the control socket + `irp capacity` CLI), and prior capacity, DNS, route-intent, failover and packaging slices listed in `PROJECT_STATE.md`.
- Open master/workstream trackers: #272, #323, #411, #463. #410 is CLOSED and must not be reopened without evidence of a regressed acceptance criterion.
- Open PR: #629 (Feat/linux activation path) — follow-up or continuation; gateway E2E check failed on its head; re-check before any merge.
- Vercel checks are not part of the current Linux delivery priority; do not spend implementation time on them unless explicitly reprioritized.

## Current priority order

1. **Linux real usability and external validation (#323):** validate clean Debian 13 installation, daemon/systemd lifecycle, kernel/real-interface behavior, restart and interrupted-transaction recovery, operator revert, and a real runtime soak.
2. **Real alternate egress (#463):** choose and integrate an actual authorized provider/partner/community capacity source; connect discovery, entitlement, reservation, tunnel lifecycle, real metering, destination verification and release through the canonical runtime.
3. **API durability and hosted database (#410/#411):** #410's PostgreSQL repository implementation and integration suites were validated by the exact-SHA `Validate repository` job on earlier baselines; #411 remains separate owner-approved production database, pooling, backup and restore work.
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

- State reconciliation on branch `docs/update-state-2026-12-16` (base main `2f886daf`): updates `PROJECT_STATE.md` and this file to the current main SHA after merges of PR #627 (Dependabot clearance) and PR #628 (Direct Mode activation + fast failover wake). Exact-SHA CI on `2f886daf` is green for the Linux product gates. Docker Publish remains fail-closed on Debian 13 OS findings. Physical-device acceptance and a real egress provider remain external blockers. Open PR #629 requires its gateway E2E failure to be resolved before merge consideration.
- Physical-device acceptance and a real egress provider remain external tasks (see `PROJECT_STATE.md` section 4). Do not represent namespace or container evidence as hardware evidence.
