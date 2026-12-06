# PROJECT_STATE — InternetResiliencePlatform

> **Canonical current implementation and handoff record.** This file is updated only from the current `main` tree, exact-SHA CI, linked issues/PRs and reproducible runtime evidence. It is not a product roadmap and does not convert planned capabilities into implemented ones.

**Product status:** prerelease / developer-preview; not production-certified.  
**Reviewed main commit:** `40df8ccdd2f8545007a1049d3412df703cbeed70` (merge of PR #581).  
**Last state reconciliation:** 2026-12-07.  
**Latest relevant merged work:** PR #581 (packaged-daemon runtime soak with opt-in controlled failback in an isolated network namespace), PR #580 (opt-in controlled failback), PR #578 (IPv4 default-route uplink failover), PR #576 (strict shared-capacity admission and fail-closed egress verification), and PR #575 (read-only Linux MPTCP readiness observation).  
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

### Gateway capacity and egress evidence (PR #576)

- Gateway metadata can carry a validated service-capacity profile with freshness, throughput class, quota, terms, trust, failure domain and evidence provenance.
- Shared capacity discovery is restricted to explicitly authorized, active/trusted, pre-enrolled gateways with fresh evidence, actual tunnel endpoint/credential references and fleet capacity.
- Acquisition revalidates the offer and entitlement and reserves capacity through the existing fleet manager.
- Egress verification is injected and must provide fresh real evidence; no default fake endpoint, credentials, throughput, latency or success is manufactured.
- A capacity profile and test fixture do not establish that a real provider or deployed external egress exists.

### Linux MPTCP (PR #575)

- Linux MPTCP kernel readiness, configured endpoints and limits can be observed and exposed as read-only topology evidence.
- This is **observation only**, not active MPTCP socket adoption, system-wide traffic conversion, packet bonding or bandwidth aggregation.
- MPTCP execution requires compatible application sockets and a cooperating peer; ordinary TCP and WireGuard UDP are not automatically converted.

### CI and repository checks

- PR #576 was merged to main as commit `01bab7cb7e196cc538ebc1d81c248d65da0dfca4`.
- Exact-SHA CI for reviewed main `40df8ccdd2f8545007a1049d3412df703cbeed70` was re-checked on 2026-12-07. Architecture contract, Linux primary device (Debian 13), Linux network-namespace E2E chain, System Assurance and Runtime Lab completed successfully.
- On the same SHA, Linux gateway end-to-end remained `in_progress` at its required privileged daemon namespace test; the required PostgreSQL/repository validation job had not started because it depends on that gateway job. The GitHub job-log download returned `BlobNotFound`, so no conclusion or failure cause is inferred from the stale in-progress state.
- The Linux Daemon Package workflow on that SHA completed the `.deb` build and clean Debian 13 systemd package-acceptance job successfully. That helper covers install, service lifecycle, same-artifact package replacement/reinstall (including a simulated earlier symlinked layout), removal and purge; it does not prove a distinct-version production upgrade or physical-hardware behavior. Its packaged runtime soak (including the opt-in failback scenario added by PR #581) remained `in_progress` at the soak step when checked. Do not count this as a completed soak until the workflow publishes a final conclusion and report artifact.
- GitHub reported two Vercel status contexts as failed with a build-rate-limit URL. They are outside the current Linux product gate; keep them visible as separate deployment checks rather than describing the entire commit as all-green.
- Do not spend this workstream changing Vercel unless the owner explicitly reprioritizes it.
- A green CI result proves only the checks actually executed. It does not prove physical hardware behavior, real provider capacity, kernel WireGuard behavior on every target, production deployment health or release certification.
- Always re-check exact-SHA checks before a new merge or release; do not copy old green results to a new head SHA.

## 4. Explicit gaps and blockers

| Area | Current status | What is still required |
|---|---|---|
| Linux real-hardware acceptance | PARTIAL / external evidence pending (a namespace soak of the packaged daemon exists: `scripts/soak-linux-daemon.mjs`; it is not hardware evidence) | Kernel WireGuard, real Wi-Fi/Ethernet or tethered uplinks, cable/link loss, reboot, process interruption, long-running soak and recovery on Debian 13 hardware/representative host |
| Linux DNS mutation | Intentionally restricted | A safe, explicit privileged authorization path (e.g. root/polkit) plus tests and operator controls; do not weaken the current fail-closed behavior |
| External egress source | NOT ESTABLISHED | A real authorized provider/partner/community gateway or independent uplink with actual credentials, reachable endpoint, entitlement and terms |
| Egress provisioning runtime | PARTIAL | Connect real inventory/acquisition/reservation/tunnel lifecycle/usage accounting/release to the canonical `ResilienceRuntime` transaction and verification flow |
| Usage metering | NOT VERIFIED as production byte accounting | Replace any synthetic/orphaned metering with actual measured bytes and allocation lifecycle |
| Destination-aware routing policy | PARTIAL | Prove local/direct and international/alternate path behavior against real destination classes without unnecessary full-tunnel routing |
| Multi-uplink and multipath | PARTIAL | Host IPv4 default-route failover and opt-in controlled failback between existing uplinks are implemented and covered by required daemon namespace scenarios. PR #581 adds the opt-in failback path to the packaged-daemon soak; the exact-SHA soak was still running when last checked. Physical uplinks, NetworkManager/systemd-networkd interaction, IPv6 and hardware soak remain unverified; active MPTCP still requires a compatible application and peer. |
| Production API persistence | IMPLEMENTED IN SOURCE; #410 tracker still open | `docs/architecture/api-state-durability.md` inventories the PostgreSQL-backed stores and integration suites (`identity-postgres`, `tenancy-postgres`, `durable-state-postgres`). The exact-SHA `Validate repository` job includes a real PostgreSQL service, migration/drift checks and repository validation, but had not started on `40df8cc` because it depends on the still-running Linux gateway E2E job. Reconcile/close #410 only after the current exact-SHA evidence is final; do not rebuild the repositories. |
| Production PostgreSQL infrastructure | OPEN (#411) | Provision/configure paid or external infrastructure only with owner approval; migrations, pooling, backup/restore and real readiness evidence |
| Full external validation and certification | OPEN (#323) | Clean-state complete suite, exact-SHA remote evidence, Linux runtime soak, package/runtime evidence and release inventory |
| Production certification | NOT CERTIFIED | All applicable product, hardware, security, reliability, operational and release gates with evidence |

Issue #463 remains OPEN. PR #576 removed synthetic shared-capacity behavior and established strict admission/verification boundaries; it did **not** deliver a real provider integration or a complete user-facing one-click provisioning flow. Its acceptance gates must remain open until actual source, runtime consumer and external outcome evidence exist.

The historical roadmap's phase status labels must not override this table. Re-audit current code before changing any status.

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

The next implementation task must be selected by inspecting the live issue state, current main source, existing branches/PRs and dependencies. Prefer the smallest complete vertical slice that closes a user-visible gap. Do not duplicate work already merged or currently owned by another PR/agent.

## 7. Exact evidence and update protocol

For every change, record:

- base `main` SHA and branch name;
- objective and explicit non-goals;
- files/packages changed;
- canonical owner and production consumer;
- tests actually run and their results;
- exact PR head SHA and CI status;
- runtime/hardware/provider evidence, if required;
- known limitations and remaining blockers.

A feature is not VERIFIED merely because a type, class, interface, test fixture, documentation page or phase file exists. Distinguish VERIFIED, IMPLEMENTED / NOT VERIFIED, PARTIAL, PLANNED, BLOCKED and NOT SUPPORTED.

Update this file and `.github/ACTIVE_WORK.md` only when the facts change. Never leave stale SHA/PR claims in either file.
