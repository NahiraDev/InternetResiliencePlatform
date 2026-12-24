# Active Work

## Live repository status — 2026-12-24

- **Repository:** `NahiraDev/InternetResiliencePlatform`
- **Main baseline:** `00b299b4516e2d809f8878453ff895566474f068` (merge of PR #710). Re-read live main before every implementation slice.
- **Open PRs:** #711 (interface-bound DoH recovery for destination DNS, #701). Head `9a43068bdd05feab6078ff9fc4cb749f9a7a2a6c`.
- **Product status:** prerelease / developer-preview; not production-certified.
- **North star:** after installation and required one-time OS authorization, the user turns on ordinary Wi-Fi/Ethernet. IRP autonomously discovers available links and authorized international capacity, evaluates destination-specific paths, establishes and verifies the best path, and recovers without asking the user to configure a separate VPN/proxy, rent/manage a VPS, select a country/gateway, or manually edit DNS/routes/tunnels.
- **Subsystems retained:** Direct Mode, routing, DNS, tunnels, gateways, capacity acquisition, multi-uplink, intelligence, security, policy, transactions, verification, failover, recovery, telemetry, federation, simulation and learning remain integrated under the single canonical `@irp/resilience-runtime`. Do not delete/rewrite these as a replacement architecture and do not create a second control plane.
- **Physical constraint:** software cannot create upstream bandwidth when every path to every peer/provider is unreachable. The engineering requirement is to keep discovering, trying and recovering all legitimate reachable transports/capacity sources; never fake success or make the user configure a separate VPN/proxy.

## Exact-main CI — SHA `00b299b4516e2d809f8878453ff895566474f068`

CI and package workflows for the current main are tracked live. Vercel deployment status remains separately blocked and is not a local Linux gate.

## Current priority order


1. **Complete destination-bound DNS (#701).** PR #711 adds interface-bound DoH recovery (curl `--interface --doh-url`) when `resolvectl query --interface` fails for non-private names, plus a regression test. Private/split-DNS names remain protected. Await exact-head CI on `9a43068`. Remaining: rotatable DoH endpoints, fuller A/AAAA/TTL/negative caching integration, and end-to-end DNS→HTTPS verification in namespace/physical environments.
2. **Harden and integrate managed community TCP transport (#702).** PR #703 added only an initial `TorProvider` scaffold. It is not integrated into Linux production composition, RoutingEngine candidate discovery, daemon/systemd configuration or Debian packaging. Fix Snowflake client configuration, managed torrc/data directory, dynamic loopback SOCKS port, safe supervision/restart/backoff, robust SOCKS5 remote-hostname CONNECT and external TLS/HTTP verification. Integrate as optional application-scoped TCP-only candidate; never claim UDP/QUIC/VoIP or full-device routing through Tor.
3. **Deliver zero-touch real international egress (#463).** G8 one-click API/panel and canonical intent/device-ownership path are implemented and tested via PR #694. Capacity-end replacement code/tests landed via #684/#686. Still missing: platform-managed signed bootstrap/trust lifecycle, real authorized provider/partner/consenting community inventory and credentials, dynamic provider registration/revocation without daemon restart, real destination/throughput verification and provider-terms/security evidence. No real provider-backed egress is demonstrated.
4. **Physical Linux acceptance (#323).** Keep exact-SHA CI, clean Debian 13 install, physical host/kernel and route-manager acceptance, actual independent uplink/authorized egress, reboot/interrupted-transaction recovery and sustained host soak as distinct evidence gates. Namespace/QEMU/container evidence is not physical-host evidence. Do not run destructive tests on the owner's daily-use workstation.
5. **Hosted API/database (#411) — deferred.** PR #695 improved shared pool bounds, readiness/metrics and alerts, but production DATABASE_URL/CA/email webhook/deployment policy and production readiness/backup-restore evidence remain unverified. This does not block the local-first Linux runtime; no paid infrastructure or production-secret mutation without owner approval.
5. **Hosted API/database (#411) — deferred, repository side complete.** PR #695 landed shared pool bounds, readiness/metrics and alerts. On 2026-12-24 the remaining repository-side work was finished and verified against a production-shaped PostgreSQL 17.12 harness: provisioning SQL (`infra/postgres/roles.sql`, `runtime-grants.sql`, `verify.sql`), migration verification (empty + 11→12 upgrade + drift + rollback), live preflight, backup with retention and metrics, isolated restore rehearsal including application-role grants, bounded-connection load test, systemd timers, `promtool` alert-rule tests, and fixes for three defects (readiness healthy on an unmigrated database, pool-saturation rule never firing, unreachable readiness-latency alert). Still unverified because it needs owner credentials: Vercel Production `DATABASE_URL`, the signed-commit deployment policy, the real email relay, a provisioned staging database, and readiness/concurrency/restore evidence from the hosted environment. No paid infrastructure or production-secret mutation is authorised by this note; this does not block the local-first Linux runtime.

## Open issue disposition

- [#272](https://github.com/NahiraDev/InternetResiliencePlatform/issues/272): master mission; keep open until end-to-end product outcome and all gates have evidence.
- [#323](https://github.com/NahiraDev/InternetResiliencePlatform/issues/323): keep open for exact-main CI, physical Linux and final evidence.
- [#411](https://github.com/NahiraDev/InternetResiliencePlatform/issues/411): keep open / deferred for hosted production DB operations only (repository-side provisioning, verification tooling and alerting complete on 2026-12-24; see `docs/guides/production-database.md` acceptance table for the exact owner-gated remainder).
- [#463](https://github.com/NahiraDev/InternetResiliencePlatform/issues/463): keep open; G8 source/UI/API implemented, real capacity and G0/G9 remain blocked.
- [#701](https://github.com/NahiraDev/InternetResiliencePlatform/issues/701): keep open; PR #711 advances interface-bound DoH recovery; full resolver path and physical evidence remain.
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

- PR #710 — fix(linux): use curl's default redirect behavior.
- PR #709 — corrected Linux HTTPS outcome assertions.
- PR #708 — documentation reconciliation.
- PR #707 — first interface-scoped `resolvectl` lookup for destination probes.
- PR #700 — destination/interface HTTPS path scoring.
- PR #703 — initial TorProvider scaffold only; not production-integrated.
- PR #694 — tenant-facing one-click capacity API/panel, canonical intent/device ownership and durable audit sink.

## Active implementation note — #701

PR #711 (head `9a43068bdd05feab6078ff9fc4cb749f9a7a2a6c`) adds an interface-bound DoH recovery path in `resolveHostnameViaDoh` using `curl --interface --doh-url` against a public endpoint when `resolvectl` fails for non-private names. A regression test scripts the command runner to assert the DoH call is interface-bound and the returned address is used. This is a partial encrypted resolver transport; it does not yet demonstrate independent A/AAAA/TTL caching beyond existing logic or physical-host evidence. Namespace execution remains capability-dependent.
