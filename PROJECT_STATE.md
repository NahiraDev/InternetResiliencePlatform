# PROJECT_STATE — InternetResiliencePlatform

> **Canonical current implementation and handoff record.** This file is updated only from the current `main` tree, exact-SHA CI, linked issues/PRs and reproducible runtime evidence. It is not a product roadmap and does not convert planned capabilities into implemented ones.

**Product status:** prerelease / developer-preview; not production-certified.  
**Reviewed main commit:** `a0e1a029c689c448276fd699f7a0952b12454524` (squash merge of PR #588).  
**Last state reconciliation:** 2026-12-08.  
**Latest relevant merged work:** PR #588 (CI lint fix and Debian acceptance env-file/purge restoration), PR #587 (probe-only gateway capabilities), PR #586 (routeIntent into RoutingEngine), PR #585 (fail-closed capacity metering), PR #584 (Polkit DNS authorization), PR #581 (packaged-daemon soak with controlled failback).  
**Open execution trackers:** #272, #323, #410, #411, #463.  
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

- The Linux gateway lifecycle is connected through the canonical runtime composition rather than an independent host control plane.
- Gateway setup is transactional: apply, verify, rollback on failure and verify rollback.
- Gateway restart recovery and operator status/revert/resume flows are present.
- Linux network-namespace tests exercise gateway daemon behavior, route/tunnel lifecycle, destination verification and failover paths.
- Debian 13 package build and clean-install/systemd acceptance checks are included in CI.
- Live mode remains opt-in and authorization-gated. Status must distinguish requested/configured/selected/connected/committed/operational state and report blockers.
- Gateway/tunnel behavior is not a claim that full-tunnel routing, arbitrary remote relay discovery, or every host mutation is available.
- PR #588 restored full gateway selection, upgrade/reinstall, purge, and secret-hygiene assertions in the Debian acceptance script and added a purge-only postrm.

### Destination-aware route intent (merged via PR #586)

- The daemon passes an explicit `routeIntent` from the active compiled intent, or from the observation that names the exact same destination, into the existing canonical `RoutingEngine`.
- Supported values are `direct`, `vpn-required`, `vpn-preferred` and `unknown`; malformed explicit values fail closed.
- The RoutingEngine rejects non-direct candidates for `direct` intent and preserves the existing VPN-required/preferred behavior.
- This is intent propagation and candidate-policy enforcement, not an automatic domestic/international classifier or proof of per-destination kernel packet separation. No geolocation, country inference or fabricated domain catalog is used. Per-destination apply/verify and multi-destination real-host evidence remain open.

### Gateway capacity and egress evidence

- Gateway metadata can carry a validated service-capacity profile with freshness, throughput class, quota, terms, trust, failure domain and evidence provenance.
- Shared capacity discovery is restricted to explicitly authorized, active/trusted, pre-enrolled gateways with fresh evidence, actual tunnel endpoint/credential references and fleet capacity.
- Acquisition revalidates the offer and entitlement and reserves capacity through the existing fleet manager.
- Egress verification is injected and must provide fresh real evidence; no default fake endpoint, credentials, throughput, latency or success is manufactured.
- PR #585 hardened fail-closed capacity metering. A capacity profile and test fixture do not establish that a real provider or deployed external egress exists.

### Linux DNS

- PR #584 added an explicit Polkit authorization path for privileged DNS mutation while preserving fail-closed defaults.
- Container/namespace verification exists; physical-host operator controls and full evidence remain partial.

### Linux MPTCP (PR #575)

- Linux MPTCP kernel readiness, configured endpoints and limits can be observed and exposed as read-only topology evidence.
- This is **observation only**, not active MPTCP socket adoption, system-wide traffic conversion, packet bonding or bandwidth aggregation.

### CI and repository checks

- PR #588 was squash-merged to main as `a0e1a029c689c448276fd699f7a0952b12454524`.
- Exact-SHA CI on the pre-merge head of #588 (880493bc) showed success for Architecture contract, Linux primary device (Debian 13), Linux network-namespace E2E, Linux gateway daemon E2E, Validate repository, Debian 13 package acceptance, and packaged-daemon namespace soak.
- Vercel status contexts remain rate-limited / failing and are outside the Linux product gate.
- Always re-check exact-SHA checks on the new main before further merges or releases.

## 4. Explicit gaps and blockers

| Area | Current status | What is still required |
|---|---|---|
| Linux real-hardware acceptance | PARTIAL / external evidence pending | Kernel WireGuard, real Wi-Fi/Ethernet or tethered uplinks, cable/link loss, reboot, process interruption, long-running soak and recovery on Debian 13 hardware |
| Linux DNS mutation | PARTIAL — Polkit path implemented (PR #584); container evidence only | Full physical-host operator controls, authorization UX, and verification |
| External egress source | NOT ESTABLISHED | A real authorized provider/partner/community gateway or independent uplink with actual credentials, reachable endpoint, entitlement and terms |
| Egress provisioning runtime | PARTIAL | Connect real inventory/acquisition/reservation/tunnel lifecycle/usage accounting/release to the canonical `ResilienceRuntime` |
| Usage metering | PARTIAL — fail-closed hardening present | Actual measured-byte accounting and allocation lifecycle |
| Destination-aware routing policy | PARTIAL — routeIntent reaches RoutingEngine | Authoritative classification, per-destination kernel route apply/verify, multi-destination real-host evidence |
| Multi-uplink and multipath | PARTIAL | Physical uplinks, NetworkManager interaction, IPv6, hardware soak; active MPTCP still requires compatible app+peer |
| Production API persistence | IMPLEMENTED IN SOURCE; CI VERIFIED on prior SHA; #410 open | Reconcile/close #410 against acceptance criteria |
| Production PostgreSQL infrastructure | OPEN (#411) | Owner-approved provisioning, pooling, backup/restore |
| Full external validation and certification | OPEN (#323) | Clean-state suite, exact-SHA remote evidence, hardware soak, release inventory |
| Production certification | NOT CERTIFIED | All product, hardware, security, reliability, operational and release gates |

Issue #463 remains OPEN. Strict admission boundaries exist but no real provider integration or one-click provisioning is complete.

## 5. Safe operating assumptions

- Linux Debian 13 is the immediate reference target.
- Observe/safe mode is the default unless explicitly configured otherwise.
- Live host mutation requires explicit opt-in and authorization.
- Do not assume root, CAP_NET_ADMIN, kernel WireGuard, systemd, multiple uplinks, Starlink, provider credentials or a reachable relay are present on every host.
- Do not take ownership of NetworkManager or host networking beyond the explicit adapter contract.
- Never put secrets, private keys, provider credentials or personal tokens in docs, logs, PRs or agent context.
- No paid service, managed database, VPS, provider plan, cloud resource or production deployment may be activated without owner approval.
- Vercel is not a Linux product gate for the current phase.

## 6. Current work selection

The master execution tracker is #272. Current open workstreams relevant to delivery:

1. **#323 — External validation gate:** real Linux runtime soak, exact-SHA validation and release evidence.
2. **#463 — Autonomous egress provisioning:** real authorized capacity source and canonical runtime integration.
3. **#410 — Durable PostgreSQL repositories:** production API persistence.
4. **#411 — Production PostgreSQL infrastructure:** external database provisioning and operational evidence.

The next implementation task must be selected by inspecting the live issue state, current main source, existing branches/PRs and dependencies. Prefer the smallest complete vertical slice that closes a user-visible gap.

## 7. Exact evidence and update protocol

For every change, record base main SHA, branch, objective, non-goals, files changed, canonical owner, tests run, exact PR head SHA and CI status, runtime evidence if required, and remaining blockers.

A feature is not VERIFIED merely because a type, class, interface, test fixture or documentation page exists. Distinguish VERIFIED, IMPLEMENTED / NOT VERIFIED, PARTIAL, PLANNED, BLOCKED and NOT SUPPORTED.

Update this file and `.github/ACTIVE_WORK.md` only when the facts change. Never leave stale SHA/PR claims.
