# Active Work

## Live repository status — 2026-12-27

- **Repository:** `NahiraDev/InternetResiliencePlatform`
- **Current main:** `40c72efcf9f22b6a35c5e325e389e0716fd525fc` (PR #740 merge)
- **Open PRs:** none.
- **Product status:** prerelease / developer-preview; not production-certified.
- **Primary release objective:** complete the full Linux single-device experience first. The user installs IRP, grants required OS authorization, uses ordinary Wi-Fi/Ethernet, and IRP safely discovers, measures, chooses, verifies and recovers available paths without manual DNS/route/tunnel/proxy setup.
- **Architecture invariant:** `@irp/resilience-runtime` remains the only production orchestration/mutation authority. Retain Direct Mode, routing, DNS, tunnels, gateways, capacity acquisition, multi-uplink, intelligence, security, policy, transactions, verification, failover, recovery, telemetry, simulation and learning. Do not delete capabilities or add a competing controller.
- **Physical constraint:** no software can create an upstream route or bandwidth when all legitimate peers/providers are unreachable. Never fabricate capacity, throughput, credentials or success.

## Canonical release issue map

- [#730 — Linux-first Release Readiness](https://github.com/NahiraDev/InternetResiliencePlatform/issues/730): parent release tracker.
- [#731 — exact-SHA CI, Debian package, physical Linux acceptance and artifacts](https://github.com/NahiraDev/InternetResiliencePlatform/issues/731): P0 release gate.
- [#732 — destination-bound DNS and resolver recovery](https://github.com/NahiraDev/InternetResiliencePlatform/issues/732): fail-closed candidate DNS (no global Node fallback) merged via PR #736; remaining: TTL/negative semantics, bootstrap trust policy, namespace/physical evidence.
- [#733 — managed community transport fallback](https://github.com/NahiraDev/InternetResiliencePlatform/issues/733): Tor/Snowflake remains incomplete and opt-in.
- [#734 — real capacity bootstrap, provisioning, egress verification and security](https://github.com/NahiraDev/InternetResiliencePlatform/issues/734): requires a real authorized source and independent egress evidence.
- [#735 — hosted API/PostgreSQL](https://github.com/NahiraDev/InternetResiliencePlatform/issues/735): deferred; not a gate for standalone Linux daemon release. Recent documentation updates on main.

## Exact-main CI — SHA `40c72efcf9f22b6a35c5e325e389e0716fd525fc`

Last checked 2026-12-27:
- System Assurance, Runtime Lab, Code Quality, Linux Daemon Package, and Main CI: SUCCESS.
- Linux Daemon Package: .deb build, clean Debian 13 systemd install and packaged namespace soak passed. Physical-host acceptance remains separate.
- Docker Publish: retry only against exact current main after ancestry guard.

## Current implementation ownership

No active implementation branch. Next concrete slice for #732 is per-answer DNS TTL propagation and negative-answer handling in the candidate-bound probe (packages/linux-client/src/linux-https-destination-probe.ts), without inventing TTLs or falling back to process-global resolution.

## Remaining priority order

1. **#731 — release CI and Debian package:** exact-main CI is green; produce/verify reproducible artifact/checksum if not already attached; physical-host acceptance and long soak remain separate gates.
2. **#732 — DNS:** complete DoH/bootstrap trust and endpoint policy, A/AAAA and actual DNS TTL semantics, negative cache, coalescing/cancellation, split-DNS protection, DNS→HTTPS verification/recovery, namespace and physical evidence. The global-resolver fallback is closed on main.
3. **#733 — managed transport:** integrate the TorProvider behind the existing runtime/tunnel/routing owners, review Snowflake invocation/config, systemd/package dependencies, supervisor lifecycle, remote DNS/TLS and privacy; preserve TCP-only scope. Do not silently enable system-wide Tor or claim UDP/QUIC.
4. **#734 — real capacity:** implement signed bootstrap/trust lifecycle and connect a real authorized provider/partner/consenting community source; verify live single-process file-backed allocation/entitlement/session durability and restart recovery (already implemented through strict fsynced JSONL stores), add multi-process locking/atomicity only if required by the device topology, and complete canonical transaction, real egress/throughput and security/terms evidence. No mock source or synthetic byte counters count.
5. **#731 — physical Linux acceptance:** clean supported Debian/Linux host install, route-manager permissions, reboot/crash/interrupted-transaction recovery, sustained host soak, multi-uplink test when available. Do not run destructive tests on the owner's daily-use device.
6. **#730 — release certification:** version, reproducible artifact, checksum/provenance, known limitations and acceptance report. Publish a GitHub Release only with explicit owner approval.

## Coordination and safety rules

- Re-read live main, open PRs, branch heads and exact-SHA CI before every implementation slice.
- Extend existing canonical package/domain owners; search for existing contracts, adapters, tests and runtime consumers before adding abstractions.
- Candidate discovery/scoring is read-only. Privileged network changes require policy, authorization, security, safety, transaction, actual destination verification, commit/rollback and rollback verification.
- Do not change the owner's daily-host routes, DNS, firewall, Wi-Fi or VPN without explicit authorization. Prefer namespace/container/harness tests.
- No fake green: no skipped required tests, weakened assertions, hidden failures, mock success described as egress, or simulation presented as physical/provider evidence.
- AI, plugins, API, CLI and UI remain interfaces/advisors; none bypasses canonical mutation boundaries.
- No merge, release, tag, production deployment, production-secret change, paid infrastructure activation or provider purchase without explicit owner approval.
- Local tests must be reported only when actually executed. If execution is unavailable, state the limitation and use exact-head CI after opening a PR.
- Every handoff includes current base SHA, branch/PR/head SHA, changed files, tests run, exact-SHA CI, runtime/hardware/provider evidence, limitations and the next concrete action.

## Recently merged slices (historical summary; verify against current main before relying on them)

- PR #724 — OpenTelemetry SDK Node dependency update.
- PR #717 — PostgreSQL 17.12 restore rehearsal alignment; later auth-grant failures were investigated separately.
- PR #710 — Linux curl redirect behavior.
- PR #709 — Linux HTTPS outcome assertion corrections.
- PR #708 — documentation reconciliation.
- PR #707 — first interface-scoped `resolvectl` lookup for destination probes.
- PR #700 — destination/interface HTTPS path scoring.
- PR #703 — initial TorProvider scaffold only; not production-integrated.
- PR #694 — tenant-facing one-click capacity API/panel and durable audit sink.
- PRs #684/#686 — bounded capacity-end detection, teardown and one-level replacement.

