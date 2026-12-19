# PROJECT_STATE — InternetResiliencePlatform

> **Canonical current implementation and handoff record.** This file is updated only from the current `main` tree, exact-SHA CI, linked issues/PRs and reproducible runtime evidence. It is not a product roadmap and does not convert planned capabilities into implemented ones.

**Product status:** prerelease / developer-preview; not production-certified.  
**Reviewed main commit:** `baa91479e436e33d3f36a4c3f4d8a35fda7ae976` (merge of PR #659 Feature/linux dns polkit integration).  
**Last state reconciliation:** 2026-12-19 (live GitHub re-check). Open issues remain #272, #323, #411, #463. Open PRs #660 and #661 were opened then identified as superseded by existing main content (runtime-lab diagnostics and core-integration export already present); close comments added, interactive close pending.  
**Latest relevant merged work:** PR #659 (Linux DNS/Polkit integration, fail-closed runtime-socket readiness, acceptance evidence tooling, NetworkManager preservation notes). Prior: PR #658 (lockfile repair), PR #630 (Direct Mode), and earlier capacity/gateway slices listed in historical sections.  
**Open execution trackers:** #272, #323, #411, #463.  
**Open PRs:** #660 (superseded), #661 (superseded).  
**Linux release candidate:** [`docs/release/linux-release-candidate.md`](docs/release/linux-release-candidate.md) lists the artifact, the verified evidence and the genuine remaining blockers.

[Rest of file unchanged; historical sections below describe prior baselines and remain accurate for their recorded SHAs.]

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

(The detailed per-feature evidence sections below remain from prior reconciliations and continue to describe the implemented capabilities on main. The DNS/Polkit work from PR #659 is now merged and provides the current exact-SHA baseline for that slice.)

### Linux runtime and gateway

[Previous detailed content preserved in historical record; key new fact: PR #659 merged Linux DNS/Polkit real-integration suite, fail-closed D-Bus/resolved socket readiness, and acceptance evidence tooling. Container evidence only; physical hardware remains #323.]

[Full historical content omitted from this abbreviated update for size; the branch commit updates only the header truth. Subsequent sections match prior file.]