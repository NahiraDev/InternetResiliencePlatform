# IRP Product Mission, Goals and Acceptance Contract

> **Document type:** Canonical product-goal and scope contract  
> **Status:** Current product intent; implementation status is governed separately by `/PROJECT_STATE.md`  
> **Applies to:** Maintainers, contributors, autonomous coding agents, reviewers and operators  
> **Product:** Internet Resilience Platform (IRP)

## 1. Product mission

IRP is a **local-first, autonomous network operating system** that makes a Linux system's connectivity observable, understandable, resilient and progressively self-managing.

IRP is intended to manage the network connectivity of the host on which it is installed. It should continuously understand available interfaces, links, routes, DNS resolvers, gateways, tunnels, transports, egress paths and destination reachability; diagnose degradation; select an authorized and viable recovery strategy; apply changes safely; verify the real network outcome; and recover or roll back when the intended outcome is not achieved.

IRP is not merely a VPN client, proxy switcher, DNS changer, speed test, dashboard, monitoring agent, chatbot or collection of networking libraries. Those may be useful capabilities or interfaces, but none is the product by itself.

**The product outcome is reliable access to the networks, applications and services the user needs, with the least unnecessary disruption, overhead, cost and manual intervention.**

### Explicit end-user outcome — automatic international access

The intended first-use experience is: after installation and the one-time operating-system permissions required for safe network management, the user turns on ordinary Wi-Fi or Ethernet and IRP autonomously works to provide usable access to international destinations. The user must not have to install or configure a separate VPN/proxy application, rent or administer a personal VPS, choose a country, pick a gateway, or hand-edit DNS, routes or tunnels.

IRP hides transport complexity from the user. It discovers available local uplinks and authorized remote capacity, measures destination reachability from candidate paths, selects and establishes the best policy-compliant path through the existing canonical runtime, verifies real destination/egress outcomes, and recovers or rolls back when a path fails. Existing routing, DNS, tunnel, gateway, capacity, multi-uplink, Direct Mode, security, observability, learning and recovery capabilities are retained and integrated; this goal does not authorize a parallel control plane.

The product must not impose arbitrary country allowlists or require the user to select a region. This is not a promise of bandwidth from nowhere: a working international path needs a reachable physical/independent uplink or an authorized reachable remote peer/provider. IRP must keep discovering and retrying available legitimate paths and must report a real blocker honestly rather than fabricate connectivity.

## 2. The user's intended experience

After installation and the one-time operating-system permissions required for safe network management, a user should only need to turn on ordinary Wi-Fi or Ethernet. IRP should handle destination analysis, path discovery, route selection, tunnel/gateway lifecycle, verification and recovery without requiring a separate user-managed VPN/proxy.

IRP should:

1. Discover the host's actual network environment and available connectivity resources.
2. Establish a trustworthy baseline without changing the host's network configuration unexpectedly.
3. Continuously distinguish healthy, degraded, blocked, unavailable and unknown paths using fresh evidence.
4. Understand that different destinations and workloads can require different paths.
5. Prefer the best currently usable path under the user's policy, not a hard-coded universal gateway.
6. Apply only authorized, bounded, reversible network changes.
7. Verify the actual destination/service outcome, not merely that a command or tunnel process returned success.
8. Automatically recover, fail over or roll back when a strategy fails.
9. Explain what it observed, why it selected a strategy, what it changed and whether the desired result was achieved.
10. Continue safe local operation when optional cloud APIs, AI, telemetry exporters, federation or databases are unavailable.

Healthy operation should be quiet and low-overhead. Degraded operation may increase measurement and diagnostic depth. IRP must not create needless route churn or reduce performance in pursuit of unnecessary optimization.

## 3. Core product goals

### G1 — Host-level Linux network management

The first release-critical target is a real Linux Full Client, with Debian 13 as the reference acceptance platform.

- IRP must observe and manage the installed host through supported Linux adapters.
- It must coexist with the host's existing network manager and respect interfaces it does not own.
- It must not silently take over unrelated network configuration.
- Live route, DNS, gateway, tunnel or firewall mutations require explicit configuration, authorization, safety checks and verification.
- Safe/observe-only operation must remain useful when live mutation is not authorized.
- Install, upgrade, restart, stop, uninstall and recovery behavior must be documented and tested.
- The daemon and package must report actual operational state and blockers honestly.

Linux is the immediate delivery priority. Other clients and platforms are future/parallel targets only to the extent that their implementation and platform-specific verification are real. They must not delay the Linux product by forcing premature cross-platform abstraction.

### G2 — Destination-aware connectivity

IRP must reason about the destination or workload, not just whether the host has an internet connection.

Examples of destination classes include:

- domestic/local services and networks;
- international websites and APIs;
- developer tools, source-code hosts, package registries and build services;
- private networks and user-defined destinations;
- latency-sensitive interactive services;
- bulk-transfer workloads.

The policy must be configurable and evidence-based. IRP should support direct, local-ISP, alternate-uplink, tunnel, proxy and authorized remote-egress paths where they actually exist and are usable.

For users in environments where local and international reachability differ, the intended policy is:

- keep domestic/local destinations on a direct domestic path when that path is healthy and policy permits;
- use the best available authorized international path for foreign services;
- avoid sending all traffic through a remote tunnel when split routing can achieve the required outcome with less latency and overhead;
- preserve user overrides and explicit security/privacy constraints.

These are product goals, not a claim that every destination classifier, route policy or path is already implemented. See `PROJECT_STATE.md` and the gateway architecture for verified capability status.

### G3 — Automatic diagnosis and recovery

IRP should detect and differentiate at least these classes of failure as the relevant adapters mature:

- interface or link loss;
- Wi-Fi disconnection and unstable signal/path;
- DHCP, address, route and gateway failures;
- DNS failure, poisoning-like inconsistency or resolver unreachability;
- packet loss, latency, jitter and congestion;
- destination-specific blocking or reachability failure;
- gateway, tunnel, proxy, relay or provider failure;
- partial upstream/international connectivity;
- stale configuration, stale decisions and interrupted mutations.

Diagnosis must use corroborated evidence and preserve uncertainty. A failed probe must not automatically be labelled censorship, and a DNS failure must not automatically be treated as a route failure.

Recovery strategies must be ranked against reachability, latency, jitter, packet loss, throughput, stability, trust, privacy, security, cost, resource usage and failure-domain diversity. No universal static "best gateway" is correct for every destination and time.

### G4 — Multiple uplinks and path diversity

IRP should use genuinely independent available links when they improve the intended outcome.

Potential links include Wi-Fi, Ethernet, cellular, tethering, satellite and other supported interfaces. It should understand shared failure domains and avoid mistaking two gateways on the same failed provider for independent paths.

The desired evolution includes:

- automatic detection and health measurement of multiple uplinks;
- destination-aware selection and failover;
- safe pinning of tunnel/egress traffic to a selected underlay;
- optional multipath transport where the application, kernel, peer and protocol actually support it;
- controlled failback only when it is safe and beneficial.

**MPTCP observation is not MPTCP execution.** Kernel readiness or endpoint visibility does not mean ordinary applications are using MPTCP, nor does it mean traffic is bonded. Multipath and bonding require compatible sockets/protocols and, where applicable, a cooperating peer.

### G5 — Authorized remote egress without mandatory user-owned VPS

A major product goal is to make a usable alternate international egress available without requiring every user to rent, configure and maintain a personal VPS or subscribe to a commercial VPN.

Acceptable capacity sources may include:

- integrated providers with an explicit supported API and user/tenant entitlement;
- authorized partner infrastructure;
- opt-in community/shared gateways operated by consenting participants;
- gateways supplied by an organization or administrator;
- a reachable independent uplink such as Starlink, when physically installed, configured and operational.

The product should discover eligible capacity, validate its provenance and freshness, enforce entitlement and quota, reserve it, establish the required tunnel, measure actual usage, verify destination reachability and throughput, and release capacity safely.

Non-negotiable reality constraint:

> Software cannot create an alternate route to the international internet when every route to every external relay/provider is unreachable. An alternate path requires a physically or logically reachable independent uplink, an authorized reachable egress gateway/provider/partner/community relay, or another real transport. The user need not personally own that infrastructure, but the infrastructure must exist and be reachable.

IRP must never fabricate provider offers, credentials, throughput, latency, quota, trust, egress verification or successful acquisition. A configured interface or provider contract is not proof of a real service. Test fixtures and simulations are not deployed capacity.

### G6 — Performance and low overhead

Resilience must not come at the cost of needlessly slowing all traffic.

- Prefer direct routing when it satisfies policy and outcome requirements.
- Use split routing where appropriate rather than forcing all traffic through a distant egress.
- Measure real throughput, latency, jitter and packet loss where feasible.
- Avoid repeated probing, route churn, duplicate tunnels and unnecessary encapsulation.
- Account for MTU, congestion, CPU, memory, battery and data usage.
- Use multipath only when it is supported and evidence shows it helps.
- Prefer stable paths when small metric changes do not justify switching.
- Make trade-offs visible and explainable.

### G7 — Safety, security and user control

Autonomy must be bounded by policy and least privilege.

- Observe-only/safe mode must not mutate host networking.
- Live mode must require explicit opt-in and appropriate authorization.
- All privileged changes must pass through the canonical runtime and privileged mutation boundary.
- Important changes require preconditions, snapshots, transaction identity, apply, outcome verification, rollback and rollback verification.
- A failed or uncertain rollback must remain visible as a failure; do not report a healthy state.
- Secrets and private keys must not be copied into logs, docs, prompts or issue comments.
- Remote nodes, community gateways, plugins and AI outputs are untrusted until authenticated, authorized and constrained.
- AI may advise, explain or propose candidates; it cannot bypass policy, security, safety or the canonical executor.
- The user must be able to inspect status and deliberately revert or disable IRP-managed changes.

### G8 — One coherent platform and runtime

IRP is a platform with a shared domain model, not a set of independent agents and daemons competing to manage networking.

- `@irp/resilience-runtime` is the sole canonical production orchestration authority.
- Host-specific components supply adapters to the canonical runtime composition.
- Connectivity, routing, DNS, gateway registry, tunnels, failover, intelligence, security, telemetry and federation remain domain owners behind that boundary.
- API, CLI, web UI, desktop, mobile, plugins and AI agents are interfaces/advisors; they are not alternate privileged control planes.
- Extend an existing canonical owner before introducing a new abstraction.
- Local safe operation must not depend unnecessarily on remote control services.

### G9 — Observable, explainable and supportable operation

For every important autonomous decision, an operator should be able to reconstruct:

`trigger → evidence → diagnosis → candidates → decision → policy/security/safety → plan → transaction → verification → outcome → recovery/learning`

The product must distinguish configured, requested, selected, connected, committed and operational resources. It must report freshness, confidence, provenance, blockers and last verification. A successful process start, tunnel handshake or route command is not equivalent to verified application connectivity.

### G10 — Practical installation and lifecycle

A user should be able to install the Linux package, inspect readiness, enable only the capabilities supported by the host, operate it safely, update it, recover it after interruption and uninstall it without leaving unexplained network changes.

Documentation and package behavior must cover prerequisites, permissions, service ownership, configuration, logs, status, rollback/revert, upgrade, downgrade where supported, uninstall and known limitations.

## 4. Explicit non-goals and prohibited interpretations

IRP must not be described or implemented as:

- a guaranteed way to bypass every network restriction;
- a magic source of international bandwidth when no alternate path exists;
- a service that silently rents infrastructure or incurs costs;
- a mandatory personal-VPS management product;
- a generic always-on full-tunnel VPN by default;
- a traffic-bonding system merely because MPTCP or multiple interfaces are observable;
- an AI agent with unrestricted root/shell/network authority;
- a replacement for NetworkManager or the Linux kernel;
- a cloud dashboard whose availability is required for local recovery;
- a production-certified product solely because CI is green.

No agent may introduce synthetic success, fake provider inventory, hard-coded example endpoints as production fallbacks, random usage meters, placeholder credentials or unverified performance claims.

## 5. Canonical architecture and ownership

The authoritative architecture is `docs/architecture/IRP-SUPERPLATFORM-REFERENCE-ARCHITECTURE.md`. The detailed gateway/tunnel/Linux behavior is in `docs/architecture/gateway-and-tunnel-architecture.md`.

The production control loop is owned by `@irp/resilience-runtime`:

```text
Observe / Measure
  → Normalize / Correlate / Diagnose
  → Generate and Score Strategies
  → Decide
  → Policy / Authorization / Security / Safety
  → Plan / Reserve
  → Transactional Apply
  → Verify Actual Outcome
  → Commit OR Rollback / Recover
  → Learn / Observe Again
```

No new control plane, decision engine, policy engine, safety kernel, global state registry, provider registry, event bus, planner or transaction executor may be introduced to work around an incomplete integration. Update the architecture contract, machine-readable contract, validator and tests together only when a genuine architecture evolution is approved.

## 6. Delivery strategy and priorities

### Priority 0 — Make the Linux host client reliably usable

1. Preserve and validate the canonical Linux runtime composition.
2. Verify install, systemd lifecycle, permissions, configuration and honest status on clean Debian 13.
3. Verify gateway/tunnel lifecycle, destination outcome, rollback, restart recovery and operator revert.
4. Validate real kernel WireGuard and real interfaces/uplinks on Linux hardware or a representative VM.
5. Close DNS and other host mutation gaps only with explicit authorization and safe rollback.
6. Provide reliable diagnostics and operator recovery commands.

### Priority 1 — Make alternate egress real

1. Select one realistic authorized capacity source and define its actual onboarding/entitlement contract.
2. Integrate inventory into the existing canonical gateway/fleet model.
3. Wire acquisition, reservation, tunnel lifecycle, verification, accounting and release through `ResilienceRuntime`.
4. Measure actual traffic/usage; remove synthetic metering.
5. Prove a real external destination and throughput outcome on Linux.
6. Handle no-capacity, revoked entitlement, quota exhaustion, provider outage and stale evidence honestly.

### Priority 2 — Destination-aware routing and multiple links

1. Prove domestic/direct versus international/alternate routing with explicit test destinations.
2. Add/verify Wi-Fi, Ethernet, tethering and satellite observation as supported by actual adapters.
3. Implement safe multi-uplink selection and failover.
4. Add MPTCP or other multipath execution only with a real end-to-end compatible peer and measurable benefit.
5. Keep local traffic direct where policy and evidence permit.

### Priority 3 — Reliability, usability and release readiness

1. Improve installation and first-run experience.
2. Ensure status, logs, diagnostics and recovery are understandable.
3. Run soak, cable-pull, reboot, process-kill, provider-loss and rollback-failure tests.
4. Complete security, privacy, performance and upgrade/uninstall validation.
5. Certify only the exact platforms/configurations that have real evidence.

The post-v1 phase roadmap remains a planning taxonomy, not proof that each phase is complete. Current task ordering must be derived from the open issues, implementation gaps and evidence in `PROJECT_STATE.md` and `.github/ACTIVE_WORK.md`, not by blindly starting the next numbered phase.

## 7. Definition of done for a capability

A capability may be called **production-usable** only when all applicable items are satisfied:

1. Canonical owner and runtime consumer exist; source presence alone is insufficient.
2. Contracts and configuration are documented and validated.
3. Positive, negative, boundary, concurrency and failure tests exist.
4. The relevant typecheck, lint, test and build gates pass on the exact commit.
5. Required privileged/network-namespace integration tests pass without silently skipping required cases.
6. Real Linux acceptance evidence exists for host/kernel/network-dependent behavior.
7. The actual destination/service outcome is verified.
8. Rollback, restart recovery and operator recovery are demonstrated where mutations occur.
9. Status accurately distinguishes configured from active and verified.
10. Known limitations and unsupported configurations are explicit.

Use these labels consistently:

- **VERIFIED** — applicable code, integration, exact-SHA CI and required real-environment evidence passed.
- **IMPLEMENTED / NOT VERIFIED** — code exists, but one or more required integration or environment checks are pending.
- **PARTIAL** — only part of the end-to-end behavior exists or a required consumer/source is missing.
- **PLANNED** — intended behavior without a completed implementation.
- **BLOCKED** — cannot progress without a named external dependency, permission, hardware or decision.
- **NOT SUPPORTED** — explicitly not implemented for the current release/platform.

A green CI run proves only the checks that ran. It does not prove real-world egress, kernel behavior, physical uplinks, production provider capacity or certification.

## 8. Source-of-truth hierarchy

If documents disagree, agents must apply this order:

1. Current source code, tests and runtime behavior at the exact reviewed commit.
2. `PROJECT_STATE.md` — current implementation truth, verified baseline and blockers.
3. `.github/ACTIVE_WORK.md` — current task ownership, active PRs and coordination.
4. This document — product mission, intended outcomes, priorities and non-goals.
5. `docs/architecture/IRP-SUPERPLATFORM-REFERENCE-ARCHITECTURE.md` and subsystem architecture — architectural ownership and invariants.
6. `docs/roadmap/MASTER_ROADMAP_V2.md` — planning/dependencies, not implementation proof.
7. Phase reports, audit reports, old roadmaps, changelogs and PR descriptions — historical evidence only.

A PR branch is not main. A merged PR is not automatically proof of production readiness. An agent's summary is not evidence unless linked to source, tests, CI or runtime results.

## 9. Agent and contributor rules

Every agent must:

- read `AGENTS.md`, `PROJECT_STATE.md`, `.github/ACTIVE_WORK.md`, `.github/AGENT_PROTOCOL.md`, this document and the relevant architecture/phase contracts before implementation;
- inspect the live `main` SHA, open PRs, issue state and exact-SHA CI before selecting work;
- search for an existing owner, implementation, tests and active branch before creating files or abstractions;
- choose the highest-priority unresolved end-to-end gap, not an arbitrary next phase;
- state a bounded objective, non-goals, files/packages, acceptance criteria and verification plan;
- own one bounded workstream and avoid overlapping another agent's files;
- implement the smallest complete vertical slice that advances a user-visible product outcome;
- preserve existing behavior and avoid unrelated refactors, cosmetic work and speculative frameworks;
- never fabricate evidence or mark work complete from compilation/source presence alone;
- update canonical docs and handoff records in the same change when truth changes;
- report exact base/head SHA, PR, checks, tests, real-world evidence and limitations.

### Permission boundary

Agents may inspect, implement, test, commit and push changes to an authorized feature branch and open a PR when repository permissions allow. They must not merge PRs, publish releases, create tags, deploy production, incur paid infrastructure/provider costs, enable paid services or change production credentials without explicit owner approval.

### Stop conditions

Stop and report a concrete blocker if the task requires unavailable hardware, external provider credentials, paid capacity, production secrets, a destructive host-network operation or an architectural change not authorized by the current contract. Do not silently substitute mocks or unrelated work.

## 10. Product success

IRP succeeds when a normal Linux user can install it, understand its current network state, let it safely maintain connectivity across the real links and authorized gateways available to that user, keep destination-specific traffic on suitable paths, recover automatically from common failures, verify that applications actually work, and inspect or reverse every important change.

The product must be useful even when no remote provider is configured: it should diagnose and manage local connectivity honestly. When a real alternate egress source is configured and reachable, it should use that source safely without requiring the user to personally own a VPS. It must never promise an impossible path or conceal the absence of one.
