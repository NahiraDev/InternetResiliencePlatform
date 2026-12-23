# Active Work

## Live repository status — 2026-12-23

- **Repository:** `NahiraDev/InternetResiliencePlatform`
- **Main baseline:** `63cc480ee745022784a365dc5465247cb95f6343` (parent `5b33e97d`, PR #707 merge). Re-read live main before every implementation slice.
- **Open PRs:** #708 (documentation-only reconciliation) and #709 (two Linux DNS-probe assertion corrections) are open and unmerged. PR #700 and #707 are merged; do not keep working against their old branches.
- **Product status:** prerelease / developer-preview; not production-certified.
- **North star:** after installation and required one-time OS authorization, the user turns on ordinary Wi-Fi/Ethernet. IRP autonomously discovers available links and authorized international capacity, evaluates destination-specific paths, establishes and verifies the best path, and recovers without asking the user to configure a separate VPN/proxy, rent/manage a VPS, select a country/gateway, or manually edit DNS/routes/tunnels.
- **Subsystems retained:** Direct Mode, routing, DNS, tunnels, gateways, capacity acquisition, multi-uplink, intelligence, security, policy, transactions, verification, failover, recovery, telemetry, federation, simulation and learning remain integrated under the single canonical `@irp/resilience-runtime`. Do not delete/rewrite these as a replacement architecture and do not create a second control plane.
- **Physical constraint:** software cannot create upstream bandwidth when every path to every peer/provider is unreachable. The engineering requirement is to keep discovering, trying and recovering all legitimate reachable transports/capacity sources; never fake success or make the user configure a separate VPN/proxy.

## Exact-main CI — SHA `63cc480ee745022784a365dc5465247cb95f6343`

| Workflow | Result | Evidence |
|---|---|---|
| CI | **FAILURE** — two Linux client assertions in `linux-https-destination-probe.test.ts` (lines 481, 506): expected `reachable`, got `ok` | [51287396529](https://github.com/NahiraDev/InternetResiliencePlatform/actions/runs/51287396529) |
| System Assurance | SUCCESS | [51287396257](https://github.com/NahiraDev/InternetResiliencePlatform/actions/runs/51287396257) |
| Runtime Lab | SUCCESS | [51287396108](https://github.com/NahiraDev/InternetResiliencePlatform/actions/runs/51287396108) |
| Linux Daemon Package | SUCCESS | [51287396252](https://github.com/NahiraDev/InternetResiliencePlatform/actions/runs/51287396252) |
| Namespace E2E / Gateway E2E / Architecture Contract (within CI) | SUCCESS | [51287396529](https://github.com/NahiraDev/InternetResiliencePlatform/actions/runs/51287396529) |
| Vercel deployment status | BLOCKED separately; not a local Linux gate | [deployment status](https://github.com/NahiraDev/InternetResiliencePlatform/commit/63cc480ee745022784a365dc5465247cb95f6343) |

**Immediate action:** inspect the Linux HTTPS probe outcome contract and its mocks; decide whether the implementation or assertions are wrong; fix without weakening tests; rerun exact-SHA CI. Do not call main green until this passes.

## Current priority order

1. **Repair #701's exact-main CI regression.** PR #707 merged the first `resolvectl query --interface=<iface>` attempt and fallback. The two incorrect assertions are corrected in open PR #709 to expect the existing `ok` outcome. Await exact-head CI, then rerun the required exact-main workflows.
2. **Complete destination-bound DNS (#701).** Continue from the existing DNS subsystem and Linux probe. Implement genuine candidate-link resolver behavior beyond a systemd-resolved lookup with global resolver fallback; trusted/rotatable DoH bootstrap addresses where appropriate; A/AAAA, TTL and negative caching, coalescing/cancellation, split-DNS/private-name protection, failure classification, and end-to-end DNS→HTTPS destination verification. Keep scoring read-only; persistent DNS changes only through the canonical transaction/readback/rollback boundary.
3. **Harden and integrate managed community TCP transport (#702).** PR #703 added only an initial `TorProvider` scaffold. It is not integrated into Linux production composition, RoutingEngine candidate discovery, daemon/systemd configuration or Debian packaging. Fix Snowflake client configuration, managed torrc/data directory, dynamic loopback SOCKS port, safe supervision/restart/backoff, robust SOCKS5 remote-hostname CONNECT and external TLS/HTTP verification. Integrate as optional application-scoped TCP-only candidate; never claim UDP/QUIC/VoIP or full-device routing through Tor. Latest recorded feature branch was not pushed; re-check live branches before resuming.
4. **Deliver zero-touch real international egress (#463).** G8 one-click API/panel and canonical intent/device-ownership path are implemented and tested via PR #694. Capacity-end replacement code/tests landed via #684/#686. Still missing: platform-managed signed bootstrap/trust lifecycle, real authorized provider/partner/consenting community inventory and credentials, dynamic provider registration/revocation without daemon restart, real destination/throughput verification and provider-terms/security evidence. No real provider-backed egress is demonstrated.
5. **Physical Linux acceptance (#323).** Keep exact-SHA CI, clean Debian 13 install, physical host/kernel and route-manager acceptance, actual independent uplink/authorized egress, reboot/interrupted-transaction recovery and sustained host soak as distinct evidence gates. Namespace/QEMU/container evidence is not physical-host evidence. Do not run destructive tests on the owner's daily-use workstation.
6. **Hosted API/database (#411) — deferred.** PR #695 improved shared pool bounds, readiness/metrics and alerts, but production DATABASE_URL/CA/email webhook/deployment policy and production readiness/backup-restore evidence remain unverified. This does not block the local-first Linux runtime; no paid infrastructure or production-secret mutation without owner approval.

## Open issue disposition

- [#272](https://github.com/NahiraDev/InternetResiliencePlatform/issues/272): master mission; keep open until end-to-end product outcome and all gates have evidence.
- [#323](https://github.com/NahiraDev/InternetResiliencePlatform/issues/323): keep open for exact-main CI, physical Linux and final evidence.
- [#411](https://github.com/NahiraDev/InternetResiliencePlatform/issues/411): keep open / deferred for hosted production DB operations only.
- [#463](https://github.com/NahiraDev/InternetResiliencePlatform/issues/463): keep open; G8 source/UI/API implemented, real capacity and G0/G9 remain blocked.
- [#701](https://github.com/NahiraDev/InternetResiliencePlatform/issues/701): keep open; PR #707 is partial and current Linux client tests fail.
- [#702](https://github.com/NahiraDev/InternetResiliencePlatform/issues/702): keep open; Tor scaffold is not yet a safe integrated transport.

## Coordination and safety rules

- Before changing code, inspect current main, open PRs, branch heads, issue state, affected source/tests and exact-SHA CI. Never trust a stale SHA in a handoff.
- Extend canonical package owners and production consumers; do not add duplicate DNS managers, tunnel registries, route engines, policy engines, planners, schedulers or transaction executors.
- Candidate discovery/scoring is read-only. Privileged network mutations must pass policy, authorization, security, safety, transaction, destination verification, commit/rollback and rollback verification.
- Do not change the owner's daily-host routes, DNS, firewall, Wi-Fi or VPN without explicit authorization. Prefer namespace/container/harness tests.
- No fake green: no skipped tests, weakened assertions, mock success presented as egress, or simulation presented as physical/provider evidence.
- AI, plugins, API, CLI and UI are interfaces/advisors; they must not bypass the canonical mutation boundary.
- No merge, release, tag, production deployment, paid infrastructure activation or provider purchase without explicit owner approval.
- Every handoff must include current main SHA, branch/PR head, exact checks, source/runtime evidence, limitations and the next concrete dependency.

## Recently merged slices

- PR #700 — destination/interface HTTPS path scoring, proxy-independent probes, bounded caching/coalescing and automatic Linux underlay selection.
- PR #707 — first interface-scoped `resolvectl` lookup for destination probes; partial DNS slice, with two current failing assertions to fix.
- PR #703 — initial TorProvider scaffold only; not production-integrated.
- PR #694 — tenant-facing one-click capacity API/panel, canonical intent/device ownership and durable audit sink.
- PRs #684/#686 — bounded capacity-end replacement logic and operator replace path.
- PR #695 — shared API DB pool/readiness/metrics/alerts; hosted production infrastructure remains deferred.