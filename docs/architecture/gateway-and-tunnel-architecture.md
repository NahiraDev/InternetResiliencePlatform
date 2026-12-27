# Gateway and Tunnel Architecture

## Purpose

Gateway and tunnel capabilities are execution infrastructure for the resilience platform. They are not part of the decision engine itself.

```text
Observation
   ↓
Diagnosis / Decision
   ↓
Policy + Safety
   ↓
Security evidence verification
   ↓
Path / Gateway selection
   ↓
Provider / Tunnel execution
   ↓
Verification
   ↓
Recovery / rollback
```

## Gateway

A gateway is a network execution point that can provide an egress or path capability to a client or another platform component. Its health, identity, capabilities and policy constraints must be observable by the control plane.

## Tunnel

A tunnel is a transport mechanism between endpoints. The tunnel abstraction must remain provider-neutral so that protocol-specific implementations can be added without changing the autopilot decision model.

## Provider abstraction

Providers expose capabilities through explicit contracts:

- lifecycle;
- health;
- capabilities;
- endpoint identity;
- connection state;
- cost/quality metadata;
- failure reason;
- teardown and rollback behavior.

Provider-specific secrets remain outside telemetry and general application logs.

## Safety

No gateway or tunnel should be selected solely because it exists. Selection must satisfy policy, capability, trust and health constraints. A failed activation must leave the client in a known state and must not silently disable existing connectivity safeguards.

## Multi-gateway operation

Phase 53 introduces the canonical `MultiGatewayFailover` coordinator in `@irp/gateway-registry`. It consumes the Phase 51 `selectGateway(...)` contract for deterministic candidate eligibility and delegates the actual switch to an executor owned by the caller's tunnel/platform layer.

The failover coordinator provides:

- serialized failover operations;
- explicit current-gateway health gating;
- bounded deterministic candidate attempts;
- quarantine/cooldown for failed targets;
- mandatory post-switch health verification;
- failure/exhaustion telemetry;
- no direct route/DNS/platform mutation.

This preserves the domain boundary: `@irp/gateway-registry` decides which gateway is eligible to attempt, while `@irp/tunnel` and platform adapters own how a tunnel is actually established, disconnected, verified or recovered.

## Fleet operations

Phase 54 adds `InMemoryGatewayFleetManager` as the provider-neutral fleet-control boundary. It builds on the canonical `GatewayRegistry` rather than duplicating gateway inventory.

Fleet state covers:

- provisioning metadata and configuration version;
- desired lifecycle (`active`, `draining`, `disabled`);
- bounded capacity limits, allocation and reservations;
- explicit maintenance windows;
- upgrade intent and terminal outcome tracking;
- operational telemetry.

Fleet operations are metadata/control-plane operations. They do not create cloud instances, mutate routes, create tunnels, or execute provider-specific upgrades. Those actions remain external adapters. This keeps provisioning, tunnel execution and safety-critical switching separately testable and auditable.

Retirement is authoritative in the registry: fleet mutations re-check canonical lifecycle state so an out-of-band retirement cannot be undone by a stale fleet record.

## Gateway security and supply-chain hardening

Phase 55 adds `GatewaySecurityVerifier` as the canonical verification boundary for gateway identity and gateway artifact evidence. It is intentionally side-effect free and does not replace the gateway registry trust state.

Security evidence is accepted only when:

- the Ed25519 signer is present in the trusted public-key set and has not been revoked;
- the signed gateway identity matches the canonical gateway ID and provider policy;
- issued/expiry timestamps satisfy bounded freshness and clock-skew rules;
- the supplied gateway artifact hashes to the signed SHA-256 digest;
- artifact and gateway identity evidence use the same trusted signer for the assessment;
- malformed or tampered evidence fails closed.

The verifier never stores private keys, credentials or artifact contents and never mutates routes, DNS, tunnel state or gateway lifecycle/trust. Security telemetry is deliberately limited to gateway ID, timestamp and a bounded reason. Provider adapters remain responsible for obtaining evidence, while higher-level policy decides whether a verified assessment is sufficient for activation.

## Roadmap relationship

Gateway/tunnel implementation is primarily covered by Phases 46–55. Earlier resilience-runtime and connectivity components provide the abstractions those phases extend.

## Linux execution through the canonical runtime

Both Linux hosts (`apps/daemon`, `packages/linux-client`) take their network ports from one function, `createLinuxNetworkControlPlane`. Neither builds its own tunnel or gateway object.

```text
env (IRP_TUNNEL_*, IRP_WIREGUARD_*, IRP_GATEWAY_*) ── readLinuxNetworkingEnvironment
                                                          │  (invalid input becomes configurationErrors)
                                          createLinuxNetworkControlPlane
   ┌──────────────┬──────────────┬───────────────┬─────────┴──────────┬───────────────────────┐
 connectivity   routing      tunnel view    gateway selection   destination probe   egress observation
                (iproute2 +  (read/verify   plane + fleet +     + transaction record
                 journal)     only)         underlay probe
                                          │
                       createCanonicalRuntime (one per host process)
                                          │
          observe → diagnose → decide → policy/safety → PrivilegedMutationBoundary
```

In gateway mode the gateway plane is the only owner of the tunnel: the tunnel port the rest of the runtime sees refuses `connect` and `reconnect`.

### Execution flow of one live cycle

1. The egress observation probes `IRP_GATEWAY_DESTINATION_HOST:PORT`. Unreachable is diagnosed as `upstream_or_egress_issue`, which proposes `connectivity_failover`.
2. Only sources listed in `IRP_GATEWAY_TRUSTED_SOURCE_IDS` are candidates. A candidate is selectable only if that source's interface has its own usable route to the WireGuard endpoint.
3. Inside the privileged boundary: write the transaction record, pin the endpoint to the selected source (see below), create the WireGuard tunnel and confirm the peer, install the split route through the route executor, verify the destination through it.
4. The boundary verifies again, then commits: the route is confirmed and the record becomes `committed`.
5. Any failure removes the route and the interface, restores the previous source, and proves the removal. A cancel or timeout after apply takes the same path.

### Several uplinks

Each trusted source reaches the same WireGuard endpoint over its own route.

- **Pin.** When the endpoint is an IP literal and the source reaches it through a next hop, a host route (`endpoint/32 via <next hop> dev <source>`) is installed before the tunnel connects, recorded with the gateway, kept across restarts and removed on rollback. A host route that IRP did not install is never replaced: if it points at another interface, establishment is refused.
- **Order.** The established gateway while it still carries the destination; then sources that have not failed; then the one that failed longest ago; then the lower route metric.
- **Failover.** An upstream failure (link still up) or a lost link moves the gateway to another trusted source. The kernel moves tunnel packets by itself when a link goes down, so a gateway is `operational` only while those packets leave through its own source.
- **No automatic failback.** A recovered preferred uplink is used again only when the current one fails.
- The failure history is kept in memory and starts empty after a restart. A host-name endpoint is not pinned, so only the uplink the kernel already prefers can be used.

### Enrolled gateways (multiple gateway servers)

`IRP_GATEWAY_ENROLLMENT_FILE` names a host-held JSON enrollment of gateway
servers (see [Linux gateway enrollment](../operations/linux-gateway-enrollment.md)).
Each entry is a distinct gateway: its own endpoint, WireGuard peer public key,
credential reference, tunnel interface and address, owner consent (`enabled`)
and operator trust decision (`trusted`), reached through a declared local
underlay source (`underlaySourceId`) that several gateways may share. The Linux
composition builds one `WireGuardProvider` instance per enrolled gateway behind
a single `TunnelRegistryControlPlane` that authorizes exactly those providers;
the plane connects the selected gateway through its own provider and keeps the
physical underlay as the active connectivity source. The enrollment file is
re-read on every synchronize: removal revokes the gateway, `trusted: false`
de-trusts it, `enabled: false` (owner stop-sharing) disables it, and an
unreadable file fails closed with the error surfaced in status.

The enrollment is reconciled into the running daemon rather than a startup
snapshot: the same canonical `TunnelRegistryControlPlane` gains, replaces and
loses authorized providers (with their validated configurations and kill-switch
policies) and the canonical `RoutingEngine` gains and loses the matching
route-discovery providers, while the kernel route reader asks for the current
interface monitors on every discovery. No second tunnel manager, provider
registry, route-discovery owner or interface-monitor list is created. The
ordering is fixed: the gateway plane first releases every establishment the new
enrollment no longer authorizes (delisted, owner stop-sharing, trust withdrawn,
or declaration changed), and only then reconciles the host providers; when a
release cannot be proven complete the synchronize fails and nothing is
reconciled. This is the
transport-provider extension point for Layer C: a future transport implements
the same `TunnelProvider` contract and registers as another authorized provider
instance; no second transport binary is integrated yet (AmneziaWG/Hysteria2 are
the recorded next candidates; Psiphon/sing-box are GPL-licensed and Xray is
MPL-2.0, and Nethopper carries no license, so none is copied or embedded).

### Reuse existing transport primitives

IRP should compose proven protocols and open implementations instead of inventing a replacement VPN or multipath transport.

- **Secure IP overlay — WireGuard.** Keep WireGuard as the current encrypted Layer-3 tunnel provider. WireGuard encapsulates IP packets over UDP and deliberately leaves peer discovery, key distribution and configuration to higher layers. IRP owns those higher layers: gateway trust, credential lifecycle, route policy, end-to-end destination verification and recovery. A WireGuard handshake alone is not proof that the destination has working Internet egress. References: [WireGuard protocol](https://www.wireguard.com/protocol/) and [known limitations](https://www.wireguard.com/known-limitations/).
- **TCP multipath — Linux MPTCP.** Prefer the Linux kernel implementation, path manager and packet scheduler over a custom TCP bonding protocol. MPTCP can aggregate or fail over TCP subflows, but the remote peer must negotiate MPTCP support; unsupported paths can fall back to ordinary TCP. MPTCP is a TCP facility, not a way to carry the current WireGuard UDP packets. Any future MPTCP integration must be a separately capability-gated transport for compatible TCP sessions or a purpose-built relay, with ordinary TCP fallback. Reference: [Linux kernel MPTCP documentation](https://www.kernel.org/doc/html/latest/networking/mptcp.html).
- **Packet-level bonding — Speedify as a design reference.** Packet distribution across independent uplinks and reassembly at a remote bonding server is a proven pattern. It requires a cooperating remote endpoint; a local-only scheduler cannot combine the capacity of unrelated paths for one arbitrary flow. IRP should reuse the pattern only with its own authenticated relay/gateway service and explicit capacity/cost policy, not reproduce a proprietary protocol. References: [Speedify channel bonding](https://speedify.com/features/channel-bonding/) and [how its client/server bonding works](https://support.speedify.com/article/273-how-speedify-works).
- **Censorship-resistant relay discovery — Psiphon as an open reference.** Reuse the ideas of authenticated server entries, verified discovery updates, controlled enumeration, multiple transport options and racing candidate connections. Never treat arbitrary public proxy lists as trusted gateways. Discovery still requires at least one reachable bootstrap path; it cannot create international egress when every route to a relay is unavailable. References: [Psiphon system overview](https://github.com/Psiphon-Inc/psiphon) and [Psiphon tunnel-core server discovery and transport design](https://github.com/Psiphon-Labs/psiphon-tunnel-core).

The Linux MPTCP readiness slice is now implemented by `LinuxMptcpObservationProvider`. It reads the current network namespace's `/proc/sys/net/mptcp/*` settings and the configured endpoints and limits exposed by `ip -j mptcp endpoint/limits show`. The observations enter the canonical runtime through the same Linux composition as connectivity and gateway evidence, and the read-only daemon topology endpoint exposes the detailed snapshot. The provider does not write sysctls, add/remove endpoints, install `mptcpd`, or compete with NetworkManager.

This is capability and configuration visibility, **not yet active multipath execution**. Linux MPTCP is used by sockets that opt into `IPPROTO_MPTCP` (or an explicit application integration), and additional subflows require a peer that negotiates MPTCP. Ordinary TCP applications are not automatically converted, and WireGuard's UDP transport is not carried over MPTCP. IRP does not claim system-wide traffic conversion or bandwidth aggregation from this observer.

The remaining MPTCP execution, packet bonding, authenticated relay discovery, traffic obfuscation, full-tunnel routing, and active Starlink failover remain integration work. Packet bonding still requires a cooperating remote relay; no local scheduler can manufacture remote egress or aggregate arbitrary flows without one.

### Restart

| Left behind                                                              | Live start                                                                                           | Safe start | Simulation start                  |
| ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------- | ---------- | --------------------------------- |
| Committed record, interface present, still trusted and same destination  | Adopted without reconfiguring (`restored`)                                                           | Adopted    | Adopted in memory; host unchanged |
| Committed record, trust revoked or destination or interface name changed | Route and interface removed (`reverted`); an interface that was renamed cannot be removed (`failed`) | `pending`  | `pending`                         |
| Committed record, interface gone                                         | Route and record removed (`discarded-stale`)                                                         | `pending`  | `pending`                         |
| Uncommitted record                                                       | Route and interface removed (`reverted`)                                                             | `pending`  | `pending`                         |

A `failed` or `pending` record is never written over: nothing new is established, health reports it as `unreconciled`, and recovery is retried on later cycles. If gateway selection is no longer configured, the record, route and interface are left unchanged and reported. A Linux client that cannot recover a record refuses to start.

Stopping the **daemon** keeps a committed gateway. Stopping the **Linux client** reverts a gateway that this client process established, not one it adopted. A committed daemon gateway is reverted through `irp gateway revert <id> [--revision <r>]`; do not manually delete its interface or routes. The operator-revert flow uses the canonical runtime and is described below.

### Status

`health` separates `requested`, `configured`, `selectedGatewayId`, `connectedGatewayId` (tunnel verified now), `committedGatewayId` and `operationalGatewayId` (connected, committed, the destination currently routed through the tunnel and verified recently), and lists `configurationErrors` and the last startup recovery.

### Capability status

| Capability                                                                                                       | State                                                                                                                                                                                                                      |
| ---------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Select a trusted source, establish WireGuard, split route, verify, commit                                        | Operational in network namespaces                                                                                                                                                                                          |
| Rollback on failed verification; restart recovery; simulation makes no change                                    | Operational in network namespaces                                                                                                                                                                                          |
| Linux client composition                                                                                         | Unit tested; not run end to end                                                                                                                                                                                            |
| Tunnel without gateway selection (`IRP_TUNNEL_ENABLED` only)                                                     | Configured and observed; not run end to end                                                                                                                                                                                |
| `IRP_WIREGUARD_AUTOCONNECT` in gateway mode                                                                      | Not used: the gateway lifecycle decides                                                                                                                                                                                    |
| Kill switch, DNS through the tunnel                                                                              | Not applied by this path (reported as not active)                                                                                                                                                                          |
| Failover of one tunnel endpoint between two uplinks (upstream loss, link down)                                   | Operational in network namespaces, IPv4                                                                                                                                                                                    |
| IPv6 uplink pinning                                                                                              | Implemented, not tested                                                                                                                                                                                                    |
| Local failover of the host IPv4 default route between existing uplinks (no tunnel; `IRP_UPLINK_FAILOVER_*`)      | Operational in network namespaces; optional controlled failback via `IRP_UPLINK_FAILBACK_*` is also covered by daemon E2E; see `docs/operations/linux-uplink-failover.md`                                                  |
| Local failover of the host IPv6 default route between existing uplinks (no tunnel; `IRP_UPLINK_FAILOVER_IPV6_*`) | Implemented and wired to the same runtime path; unit/wiring tests only, no namespace or physical-hardware evidence yet; optional failback via `IRP_UPLINK_FAILBACK_IPV6_*`; see `docs/operations/linux-uplink-failover.md` |
| Operator inspect / revert / resume of a committed gateway (`irp gateway status                                   | revert                                                                                                                                                                                                                     | resume`, daemon control API) | Operational in network namespaces |
| Enrolled multiple gateway servers (enrollment file, per-gateway WireGuard providers, revocation on removal)      | Operational in network namespaces (required CI: `gateway-two-gateways.integration.test.ts`); not physical hardware                                                                                                         |
| Dynamic enrollment add / replace / remove / delist / disable / de-trust without a daemon restart                  | Unit and composition tested (provider, configuration, kill-switch policy, route discovery and interface monitors follow the enrollment; invalidated establishments are released first); no namespace or physical-hardware evidence for the dynamic path yet |
| Full-tunnel routing                                                                                              | Not implemented                                                                                                                                                                                                            |

In gateway mode only the tunnel moves between uplinks. The host's default route is not changed, and nothing is done until the destination is unreachable without the tunnel. Uplink failover is a separate, mutually exclusive mode that does change the default route.

Other limits: the pre-selection probe is transport evidence only (underlay route plus a bound ICMP ping measuring endpoint latency/loss when `ping` is present; ICMP loss scores a gateway down but never excludes it, since the UDP handshake is proven only at establishment); a destination that stays unreachable is retried every cycle; a short destination outage after commit causes teardown and re-establishment; a gateway mutation that cannot be proven undone is reported as failed and the runtime stays failed until restart; if the runtime's own check fails just after commit, the cycle is `degraded`, the committed gateway stays, and a later cycle replaces it if the destination is still unreachable.

### Test evidence (2026-11-30, Ubuntu 24.04 container, root)

The container kernel has no WireGuard module, so privileged runs used **userspace `wireguard-go`** through a test-only `ip` wrapper that is not part of the repository. Kernel WireGuard and physical hardware are unverified.

```bash
pnpm turbo run build --filter=@irp/daemon...
# real daemon process, empty namespace: 7 passed (2026-12-01), two of them with two uplinks
(cd apps/daemon && unshare -n env IRP_GATEWAY_E2E=1 IRP_REQUIRE_NETNS_E2E=1 npx vitest run src/gateway-e2e.test.ts)
# gateway egress: 2 passed
(cd packages/linux-client && unshare -n npx vitest run src/gateway-egress.integration.test.ts)
# existing namespace chain and route mutation
(cd packages/linux-client && IRP_REQUIRE_NETNS_E2E=1 npx vitest run src/linux-chain.e2e.test.ts src/linux-route-mutation.integration.test.ts)
```

The gateway daemon E2E and the gateway unit suites are a **required CI job** (`linux-gateway-e2e`): `scripts/require-test-results.mjs` fails it if any listed test is skipped, failed, undiscovered or unlisted (`infra/ci/gateway-e2e-required.json`). The job uses kernel WireGuard when the runner has it and test-only `wireguard-go` otherwise, and records which in its summary; userspace runs are not kernel validation.

### Operator revert design

`irp gateway revert <id> [--revision <r>]` goes through `ResilienceRuntime.revertGateway` and the privileged mutation boundary (intent `gateway_revert`), never around it. The record moves `committed` to `reverting` (persisted before the first mutation, so a restart finishes the revert rather than adopting the gateway), then the existing rollback removes the tunnel and pinned routes, and the record becomes `held` only after the host is observed clean. `held` blocks re-establishment until `irp gateway resume <id>`. Ids and revisions that do not match, interfaces IRP does not own, or interfaces that cannot be inspected are refused with nothing changed. Operator mutations exclude the scheduled cycle. Operations guide: `docs/operations/debian-wireguard-gateway.md`.

### Remaining blockers for a personal Linux Alpha

1. Nothing has run with kernel WireGuard end to end, or on physical hardware with a real uplink and server. The Debian 13 package acceptance (`linux-daemon-package.yml`) has not run yet on this branch; the local rehearsal used Ubuntu 24.04, userspace WireGuard and a hand-delivered credential.
2. `apt remove` does not undo a live gateway (documented; revert first).
3. IPv6 pinning is untested; no automatic failback.
