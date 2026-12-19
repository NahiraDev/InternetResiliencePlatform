# PROJECT_STATE — InternetResiliencePlatform

> **Canonical current implementation and handoff record.** This file is updated only from the current `main` tree, exact-SHA CI, linked issues/PRs and reproducible runtime evidence. It is not a product roadmap and does not convert planned capabilities into implemented ones.

**Product status:** prerelease / developer-preview; not production-certified.  
**Reviewed main commit:** `baa91479e436e33d3f36a4c3f4d8a35fda7ae976` (merge of PR #659 feature/linux-dns-polkit-integration).
**Last state reconciliation:** 2026-12-19 (live GitHub re-check). Exact-SHA CI on `baa91479`: System Assurance run 50416621150 PASS, Runtime Lab run 50416621228 PASS, Linux Daemon Package run 50416621206 PASS. Open PRs: #660 (dirty, Vercel blocked), #661 (dirty, Vercel blocked; change already in main). Open issues: #272, #323, #411, #463.
**Latest relevant merged work:** PR #659 (Linux DNS/Polkit integration, real D-Bus/Polkit suite, acceptance evidence tooling), PR #658 (lockfile repair), PR #630 (Direct Mode, fast failover, capacity operator lifecycle, fail-closed control channel), and prior capacity/gateway work (#576–#629).
**Open execution trackers:** #272, #323, #411, #463.
**Open PRs:** #660 (runtime-lab diagnostics, needs rebase), #661 (core-integration export, superseded by main).
**Linux release candidate:** [`docs/release/linux-release-candidate.md`](docs/release/linux-release-candidate.md) lists the artifact, the verified evidence and the genuine remaining blockers.

## 1. Product goal and delivery priority

IRP's product mission is defined in [`docs/PRODUCT_GOALS.md`](docs/PRODUCT_GOALS.md). In brief, IRP is a local-first autonomous network operating system, with a real Linux Full Client as the immediate delivery target. It observes and diagnoses host connectivity, selects an authorized path for the relevant destination/workload, applies bounded and reversible changes through the canonical runtime, verifies actual outcomes, and recovers safely.

The long-term goal includes destination-aware domestic/direct versus international/authorized-egress routing, multiple uplinks, and alternate egress without requiring the user to own a VPS. These are product goals, not blanket claims of current capability. A remote egress path requires a real reachable authorized provider, partner/community gateway, independent uplink or configured satellite path. IRP cannot manufacture connectivity when no such path is reachable.

**Immediate delivery order:**

1. Make the Linux host client reliably installable, observable, recoverable and safe on Debian 13.
2. Complete real authorized egress provisioning through the canonical runtime, with genuine inventory, entitlement, metering and destination verification.
3. Prove destination-aware routing and multiple-uplink failover on real Linux environments.
4. Complete soak, hardware, lifecycle, performance, security and release evidence before production certification.

Do not start arbitrary numbered phases or cosmetic work when a concrete end-to-end blocker exists.

## 2. Canonical architecture rules

- `@irp/resilience-runtime` is the only production orchestration/mutation authority.
- Linux/other hosts provide adapters to the canonical runtime composition.
- Connectivity, routing, DNS, gateway registry, tunnels, failover, intelligence, security, telemetry and federation remain domain owners behind that boundary.
- API, CLI, web, desktop, mobile, plugins and AI are interfaces/advisors; none may bypass policy, authorization, safety or the canonical executor.
- AI is advisory only.
- Important mutations require transaction/snapshot, precondition validation, apply, actual outcome verification, and rollback plus rollback verification on failure.
- No parallel decision engine, control plane, policy engine, safety kernel, global state registry, provider registry, planner, event bus or transaction executor.
- No synthetic provider inventory, fake credentials, fabricated throughput/latency, random usage records or false success.
- Local safe operation must degrade gracefully when optional cloud, AI, telemetry, database or federation dependencies are unavailable where the architecture requires it.

Canonical architecture: [Superplatform Reference Architecture](docs/architecture/IRP-SUPERPLATFORM-REFERENCE-ARCHITECTURE.md).  
Linux gateway/tunnel behavior: [Gateway and tunnel architecture](docs/architecture/gateway-and-tunnel-architecture.md).

## 3. Verified implementation on current main

The following statements describe source and automated test/CI evidence present on or merged into the reviewed main baseline. They do **not** imply general production certification.

### Linux runtime and gateway

- PR #659 merged Linux DNS/Polkit integration: real D-Bus/Polkit suite against systemd-resolved/polkitd, fail-closed readiness, Direct Mode notes, acceptance evidence JSON tooling. Container evidence only; physical hardware remains under #323.
- Exact-SHA CI on current main `baa91479` is green for System Assurance, Runtime Lab and Linux Daemon Package.
- Prior gateway, Direct Mode, capacity metering and multi-gateway enrollment work is present as previously recorded.
- Live mode remains opt-in and authorization-gated.

(Truncated for this reconciliation update; full historical detail preserved in git history. See .github/ACTIVE_WORK.md for coordination.)
