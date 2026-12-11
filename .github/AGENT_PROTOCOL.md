# Agent Protocol

This protocol is mandatory for every human or AI contributor, including agents spawned by other agents. Its purpose is to prevent duplicated work, stale assumptions, architectural drift, fabricated completion and unnecessary changes.

## 1. Mandatory reading order

Before planning, coding, reviewing or changing documentation:

1. Read `AGENTS.md`.
2. Read `PROJECT_STATE.md` for current verified implementation truth and blockers.
3. Read `.github/ACTIVE_WORK.md` for current ownership, priorities, branches and PRs.
4. Read `docs/PRODUCT_GOALS.md` for the actual product mission, intended user outcomes, non-goals and delivery order.
5. Read `docs/architecture/IRP-SUPERPLATFORM-REFERENCE-ARCHITECTURE.md` for canonical architecture and authority boundaries.
6. Read `docs/architecture/gateway-and-tunnel-architecture.md` or the relevant subsystem contract for the code being touched.
7. Read `docs/roadmap/MASTER_ROADMAP_V2.md` only for planning taxonomy and dependencies. It is not proof of implementation.
8. Read the relevant phase record, issue, PR discussion and tests.
9. Inspect the live `main` SHA, open PRs, branch heads and exact-SHA checks before assuming any task is still open.

If any required source is missing, contradictory or stale, resolve the documentation/source conflict before implementation. Do not guess.

## 2. Source-of-truth hierarchy

When sources disagree, use this order:

1. Current source, tests and reproducible runtime behavior at the exact reviewed commit.
2. `PROJECT_STATE.md` — verified implementation state and blockers.
3. `.github/ACTIVE_WORK.md` — current task coordination and ownership.
4. `docs/PRODUCT_GOALS.md` — product intent, priorities and non-goals.
5. Canonical architecture and subsystem contracts — ownership and invariants.
6. `docs/roadmap/MASTER_ROADMAP_V2.md` — target planning and dependencies.
7. Phase reports, audit reports, old roadmaps, changelogs, issue descriptions and PR summaries — historical evidence unless revalidated.

A feature branch is not main. A merged PR is not automatically production-ready. A test fixture is not a deployed service. A CI check proves only what it actually executed.

## 3. Work selection and scope

Before editing, write a short task declaration:

```text
User-visible outcome:
Current verified behavior:
Exact missing end-to-end behavior:
Canonical owner / production consumer:
Issue / PR / active branch checked:
In scope:
Explicit non-goals:
Acceptance criteria:
Verification plan:
External dependencies / risks:
```

Choose the highest-priority unresolved end-to-end gap that can be completed safely. Prefer one narrow vertical slice over broad refactoring. Do not start an arbitrary next phase, rewrite the architecture, polish unrelated UI/docs, or create an abstraction before proving the existing owner cannot be extended.

Search the repository for existing types, services, consumers, adapters, tests, docs and active PRs before adding any. Never duplicate an active agent's work or edit files owned by another agent without coordination.

## 4. Architecture and authority invariants

- `@irp/resilience-runtime` is the sole canonical production orchestration/mutation authority.
- Hosts use the canonical runtime composition and inject platform/domain adapters.
- Connectivity, routing, DNS, gateway registry, tunnel, failover, intelligence, security, telemetry and federation are domain owners behind that boundary.
- API, CLI, Web, Desktop, Mobile, plugins and AI do not become alternate privileged control planes.
- AI is advisory only; it cannot bypass policy, security, safety, authorization or verification.
- Do not introduce duplicate decision engines, policy engines, safety kernels, global state registries, provider registries, event buses, planners, schedulers or transaction executors.
- Important mutations must be transactional and outcome-verified, with rollback and rollback verification.
- Remote/provider/community evidence must be authenticated, authorized, fresh and scope-bound.
- Local safe behavior must not depend unnecessarily on optional remote services.
- Do not weaken architecture validators or tests to make an implementation pass.

Any genuine architecture evolution must update the canonical architecture document, machine-readable contract, validator and tests in the same reviewed change. Do not alter architecture merely to accommodate a local implementation shortcut.

## 5. Product-specific reality rules

- Linux Debian 13 is the immediate release-critical device target.
- IRP must not silently take over unrelated host networking or NetworkManager ownership.
- Safe/observe-only mode remains safe; live mutation requires explicit opt-in and authorization.
- Domestic/direct versus international/alternate routing is a target behavior, not an assumption that all classifiers/routes are already implemented.
- No alternate international egress exists unless a real independent uplink or reachable authorized provider/partner/community relay exists.
- A user-owned VPS must not be a prerequisite, but IRP must not pretend bandwidth can be created from nothing.
- MPTCP observation is not MPTCP execution or packet bonding. Compatible application sockets and a cooperating peer are required.
- Do not claim real throughput, latency, quota, provider capacity, usage, tunnel connectivity or destination success without real evidence.
- Do not invent endpoints, credentials, provider plans or default-success verifiers.
- Never replace real metering with random/synthetic counters.
- Vercel is not a current Linux delivery priority; do not spend time on it unless the owner explicitly reprioritizes it.
- Never activate paid infrastructure, databases, provider plans, VPSs or cloud resources without owner approval.

## 6. Implementation rules

- Preserve existing public contracts unless a deliberate migration is in scope.
- Prefer the smallest complete change that reaches the real runtime consumer.
- Add tests for normal, invalid, stale, boundary, concurrency, cancellation and failure/rollback paths as applicable.
- For host/network changes, include safe-mode assertions and prove the test cannot mutate the developer host unexpectedly.
- For daemon/runtime changes, cover startup, readiness, steady state, failure, cancellation, shutdown and restart recovery as applicable.
- For provider/egress changes, verify actual entitlement, allocation, tunnel, external destination and measured outcome; no mocks count as production evidence.
- Keep secrets out of source, logs, issue comments, PR descriptions and agent prompts.
- Do not run destructive commands or host network mutations without explicit owner approval.

## 7. Verification rules

Run the smallest useful checks during development, then every required gate for the affected package and platform:

- formatting;
- lint;
- typecheck;
- unit tests;
- integration tests;
- build/package;
- network namespace or privileged runtime tests;
- clean install/systemd tests;
- exact-SHA GitHub CI.

Never hide, skip or weaken a failing required test. Distinguish:
- source/unit verification;
- package/integration verification;
- CI verification;
- network namespace simulation;
- real kernel/hardware verification;
- real provider/destination verification;
- production certification.

Only claim the evidence level actually obtained. Re-check the final PR head SHA; earlier green CI does not apply to a later commit.

## 8. Documentation rules

- One fact has one canonical home. Link to it instead of copying it into several stale documents.
- Product intent belongs in `docs/PRODUCT_GOALS.md`.
- Current implementation truth belongs in `PROJECT_STATE.md`.
- Active ownership and next work belongs in `.github/ACTIVE_WORK.md`.
- Agent workflow belongs here in `.github/AGENT_PROTOCOL.md`.
- Architecture ownership belongs in canonical architecture docs.
- Current planning belongs in `docs/roadmap/MASTER_ROADMAP_V2.md`.
- Phase reports and audit records are historical/evidence artifacts, not the current handoff.
- When a change alters behavior, update the canonical doc and the current-state record as part of the same change.
- Never copy stale SHAs, PR numbers, statuses or phase claims forward.
- Do not create a second product-goals, active-work or current-state document.

## 9. Handoff format

Every task must finish with:

```text
Objective:
Base SHA:
Branch / PR / head SHA:
Scope and files:
Canonical owner and runtime consumer:
Implementation:
Tests run:
Exact-SHA CI:
Real runtime/hardware/provider evidence:
Known limitations / blockers:
Next smallest action:
```

The handoff must be reproducible. "Done", "implemented", "all tests pass" or an agent summary without exact evidence is insufficient.

## 10. Permissions and stop conditions

Agents may inspect, implement, test, commit and push changes to an authorized feature branch and open a PR when repository permissions allow.

Agents must not merge PRs, publish releases, create tags, deploy production, change production secrets, activate paid services, provision billable infrastructure or purchase provider capacity without explicit approval from the repository owner.

Stop and report a concrete blocker if the task requires unavailable hardware, external provider credentials, paid capacity, production secrets, destructive host-network operations or an architecture decision outside the current contract. Do not silently substitute a mock, skip a gate or divert into unrelated work.
