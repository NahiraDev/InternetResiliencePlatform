# PROJECT_STATE — InternetResiliencePlatform

> **Canonical current implementation and handoff record.** This file is updated only from the current `main` tree, exact-SHA CI, linked issues/PRs and reproducible runtime evidence. It is not a product roadmap and does not convert planned capabilities into implemented ones.

**Product status:** prerelease / developer-preview; not production-certified.  
**Reviewed main commit:** `2f886dafd58c00d1ba5eff42f8761b42f313ace9` (merge of PR #628).  
**Last state reconciliation:** 2026-12-16.  
**Latest relevant merged work:** PR #628 (Linux Direct Mode one-action activation path and fast uplink-probe wake for failover), PR #627 (Dependabot alert clearance: vitest 4.1.12, tinypool removal, @fastify/static 10.1.12, typescript-eslint update), PR #626 (canonical capacity operator lifecycle over the daemon control socket and `irp capacity` CLI, with provisioning/operator-operation serialization and guarded post-mutation reads; Kilo review fixes in head `72eb500b`), PR #625 (vite 6.4.6 security fix), PR #624 (code-scanning alert fix: incomplete string escaping), PR #623 (vite override 6.4.6), PR #622 (capacity: verified release and usage-allocation ownership isolation), PR #621 (capacity usage accounting and restart recovery: durable allocation seed, counter-gap replay, entitlement reconciliation and provider-interface identity), PR #620 (stage patch files for daemon assembly), PR #619 (transparent egress runtime), PR #618 (wire capacity provisioning into the daemon runtime; provider egress still pending), PR #617 (CI fix: order CLI build before daemon acceptance tests; update macOS runner), PR #616 (gateway: entitlement admission, kernel byte metering and release on capacity end), PR #600 (production database CA configuration and Docker image scan reporting), PRs #594/#596 (daemon cloud command poller, hardened bounded responses), PR #593 (`effect` advisory fix), PR #591 (durable cloud-to-device command queue, server side), PR #590 (failback E2E decision race fix), PR #587 (probe-only external gateway can no longer claim an active connection), PR #586 (explicit route intent reaches the canonical `RoutingEngine`), PR #585 (fail-closed capacity metering/entitlement hardening of the legacy provisioning service), PR #584 (narrowly scoped Polkit DNS authorization for `User=irp`), PR #581 (packaged-daemon runtime soak with opt-in controlled failback in an isolated network namespace), PR #580 (opt-in controlled failback), PR #578 (IPv4 default-route uplink failover), PR #576 (strict shared-capacity admission and fail-closed egress verification), and PR #575 (read-only Linux MPTCP readiness observation).  
**Open execution trackers:** #272, #323, #411, #463.  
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

### Linux Direct Mode activation (PR #628 — merged)

- `irp enable --direct` performs a read-only preflight (platform/kernel/root, systemd unit, physical interfaces, default routes, route managers, per-link DNS, real resolver probe), writes a managed-keys-only live block to `/etc/irp/irp.env` (with verbatim backup), enables/restarts the daemon, and verifies daemon health reports live-authorized direct-connect state.
- `irp disable --direct` restores the pre-activation managed lines (or packaged safe defaults) and restarts in safe mode. Only IRP-owned keys are touched.
- Fast failover detection: dedicated 1s interface-bound probe loop wakes the canonical scheduler on active-uplink-down transitions (route change remains through the existing runtime/boundary/executor).
- This is operator-explicit, reversible activation of live mode on the host's existing physical uplinks. It does not introduce VPN/proxy/tunnel/gateway/provider dependencies and does not claim multi-destination routing or real-provider egress.

### Destination-aware route intent (PR #586 — merged)

- The daemon now passes an explicit `routeIntent` from the active compiled intent, or from the observation that names the exact same destination, into the existing canonical `RoutingEngine`.
- Supported values are `direct`, `vpn-required`, `vpn-preferred` and `unknown`; malformed explicit values fail closed.
- The RoutingEngine rejects non-direct candidates for `direct` intent and preserves the existing VPN-required/preferred behavior.
- This is intent propagation and candidate-policy enforcement, not an automatic domestic/international classifier or proof of per-destination kernel packet separation. No geolocation, country inference or fabricated domain catalog is used. Per-destination apply/verify and multi-destination real-host evidence remain open.

### Linux DNS for the `irp` daemon account (PR #584)

- `dns.write` is authorized for `User=irp` only when the exact root-owned IRP Polkit rule is installed (regular file, root-owned, not group/world-writable, exact expected contents) and `polkitd` is present; root remains supported and everything else stays fail-closed.
- The rule grants only `org.freedesktop.resolve1.set-dns-servers`: no DNS domains, DNSSEC, DNS-over-TLS, default-route or broad revert permissions. Restoration clears only the per-link nameserver override (`resolvectl dns LINK ""`), not `resolvectl revert`.
- The disposable Debian 13 systemd package acceptance performs a real D-Bus/Polkit `SetLinkDNS` call as `irp` on a non-loopback container interface and asserts that the same account is denied `SetLinkDomains` and `RevertLink`. This is container evidence; no physical host DNS was changed or tested.

### Capacity metering and probe-only gateways (PRs #585, #587)

- The legacy provisioning service no longer fabricates usage or mints entitlements: it requires an injected cumulative byte-counter reader from the real tunnel/provider, a pre-issued entitlement, and degrades the session on counter reset, source change or reader failure. It is **not** wired into `ResilienceRuntime`, no Linux/provider counter reader is registered, no baseline survives a restart and the ledger and entitlement writes are not one atomic transaction, so this is hardening, not production metering.
- The external Starlink gateway adapter is probe-only: capabilities are `monitor` and `health-check`, a healthy probe is `available` (never `active`), and `connect`/`activate` fail explicitly, so ConnectivityManager cannot select it as an egress path. It is not a real provider integration.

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

- Exact-SHA checks for main `2f886dafd58c00d1ba5eff42f8761b42f313ace9` (PR #628 merge, 2026-12-15): `CI` and `Linux Daemon Package` workflows succeeded (including Linux gateway E2E, network-namespace E2E, Debian 13 primary device, Architecture contract, Validate repository, clean Debian 13 systemd install and packaged namespace soak). Docker Publish failed the fail-closed Trivy scan (Debian 13 OS package findings; no fixed versions in trixie). These are CI/namespace/container evidence, not physical-hardware or provider-egress evidence.
- PR #627 (Dependabot security alert clearance) merged 2026-12-15. Local and CI evidence confirmed 0 open Dependabot alerts after the parent updates and lockfile regeneration.
- Prior exact-SHA evidence for main `c5bd935fc6b81689d75ff2c1a931fe414ad50071` (PR #626) and earlier baselines remain as historical records in this file.
- A green CI result proves only the checks actually executed. It does not prove physical hardware behavior, real provider capacity, kernel WireGuard behavior on every target, production deployment health or release certification.
- Always re-check exact-SHA checks before a new merge or release; do not copy old green results to a new head SHA.

## 4. Explicit gaps and blockers

| Area                                       | Current status | What is still required |
| ------------------------------------------ | -------------- | ---------------------- |
| Linux real-hardware acceptance             | PARTIAL / external evidence pending (namespace soak of the packaged daemon exists) | Kernel WireGuard, real Wi-Fi/Ethernet or tethered uplinks, cable/link loss, reboot, process interruption, long-running soak and recovery on Debian 13 hardware/representative host |
| Linux DNS mutation                         | IMPLEMENTED; container-verified only (PR #584); fail-closed otherwise | Real-host verification of the Polkit rule on Debian 13 (packaged install, systemd-resolved, real link), reboot persistence and operator revert on hardware |
| External egress source                     | NOT ESTABLISHED | A real authorized provider/partner/community gateway or independent uplink with actual credentials, reachable endpoint, entitlement and terms |
| Production PostgreSQL                      | BLOCKED (owner approval required) | Provisioned hosted database, pooling, backup/restore evidence, password for irp_runtime role |
| Docker image scan                          | FAIL-CLOSED | Fixed packages for the 11 unique HIGH CVEs in Debian 13 trixie base of node:26-slim (no fixed version available in trixie at last scan) |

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
3. **#410 — Durable PostgreSQL repositories:** production API persistence (closed; do not reopen without regression evidence).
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
