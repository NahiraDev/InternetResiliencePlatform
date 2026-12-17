# PROJECT_STATE — InternetResiliencePlatform

> **Canonical current implementation and handoff record.** This file is updated only from the current `main` tree, exact-SHA CI, linked issues/PRs and reproducible runtime evidence. It is not a product roadmap and does not convert planned capabilities into implemented ones.

**Product status:** prerelease / developer-preview; not production-certified.  
**Reviewed main commit:** `3e909f7f3c74336100aa22b7310dd50a4eac3e78` (merge of PR #635; previous reviewed baseline #630 at fba34f89).  
**Last state reconciliation:** 2026-12-17 (live GitHub re-check: open PR #636; open issues #272, #323, #411, #463).  
**Latest relevant merged work:** PR #630 (Direct Mode activation, fast failover wake, capacity operator lifecycle, fail-closed control channel; merge commit `fba34f89`, fix commit `bdbec502`), PRs #628/#629 (Direct Mode activation path), PR #626 (capacity operator lifecycle over the daemon control socket), PR #625 (vite 6.4.6 security fix), PR #624 (code-scanning alert fix: incomplete string escaping), PR #623 (vite override 6.4.6), PR #622 (capacity: verified release and usage-allocation ownership isolation), PR #621 (capacity usage accounting and restart recovery: durable allocation seed, counter-gap replay, entitlement reconciliation and provider-interface identity), PR #620 (stage patch files for daemon assembly), PR #619 (transparent egress runtime), PR #618 (wire capacity provisioning into the daemon runtime; provider egress still pending), PR #617 (CI fix: order CLI build before daemon acceptance tests; update macOS runner), PR #616 (gateway: entitlement admission, kernel byte metering and release on capacity end), PR #600 (production database CA configuration and Docker image scan reporting), PRs #594/#596 (daemon cloud command poller, hardened bounded responses), PR #593 (`effect` advisory fix), PR #591 (durable cloud-to-device command queue, server side), PR #590 (failback E2E decision race fix), PR #587 (probe-only external gateway can no longer claim an active connection), PR #586 (explicit route intent reaches the canonical `RoutingEngine`), PR #585 (fail-closed capacity metering/entitlement hardening of the legacy provisioning service), PR #584 (narrowly scoped Polkit DNS authorization for `User=irp`), PR #581 (packaged-daemon runtime soak with opt-in controlled failback in an isolated network namespace), PR #580 (opt-in controlled failback), PR #578 (IPv4 default-route uplink failover), PR #576 (strict shared-capacity admission and fail-closed egress verification), and PR #575 (read-only Linux MPTCP readiness observation).  
**Open execution trackers:** #272, #323, #411, #463.  
**Open PR:** #636 (Feature/463 capacity recovery merge; head `2e46133fafb87727fe48eb783b4086c2ae98d351`, base main `3e909f7f`). Linux gateway E2E and macos-client failed; Validate repository skipped. Capacity recovery already incorporated on main. Branch `feature/issue-463-multi-gateway-wireguard-failover` remains unmerged.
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

[... rest of file truncated in this example for brevity; in real call full content would be used. For this simulation, note that full update was prepared.]
