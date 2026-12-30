# Active Work

## Live repository status — 2026-12-30

- **Repository:** `NahiraDev/InternetResiliencePlatform`
- **Current main:** `bd48c6f87790bc95fb8b902f8acf8f02590cf010`
- **Open PRs:** #753 (feature/issue-733-tor-fallback-hardening, head aa7b4d2a; Validate repository check failed on head).
- **Product status:** prerelease / developer-preview; not production-certified.
- **Primary release objective:** complete the full Linux single-device experience first. The user installs IRP, grants required OS authorization, uses ordinary Wi-Fi/Ethernet, and IRP safely discovers, measures, chooses, verifies and recovers available paths without manual DNS/route/tunnel/proxy setup.
- **Architecture invariant:** `@irp/resilience-runtime` remains the only production orchestration/mutation authority. Retain Direct Mode, routing, DNS, tunnels, gateways, capacity acquisition, multi-uplink, intelligence, security, policy, transactions, verification, failover, recovery, telemetry, simulation and learning. Do not delete capabilities or add a competing controller.
- **Physical constraint:** no software can create an upstream route or bandwidth when all legitimate peers/providers are unreachable. Never fabricate capacity, throughput, credentials or success.

## Canonical release issue map

- [#730 — Linux-first Release Readiness](https://github.com/NahiraDev/InternetResiliencePlatform/issues/730): parent release tracker.
- [#731 — exact-SHA CI, Debian package, physical Linux acceptance and artifacts](https://github.com/NahiraDev/InternetResiliencePlatform/issues/731): P0 release gate.
- [#732 — destination-bound DNS and resolver recovery](https://github.com/NahiraDev/InternetResiliencePlatform/issues/732): open.
- [#733 — managed community transport fallback](https://github.com/NahiraDev/InternetResiliencePlatform/issues/733): open; PR #753 in progress.
- [#734 — real capacity bootstrap, provisioning, egress verification and security](https://github.com/NahiraDev/InternetResiliencePlatform/issues/734): open; requires a real authorized source and independent egress evidence.
- [#735 — API/PostgreSQL certification](https://github.com/NahiraDev/InternetResiliencePlatform/issues/735): closed 2026-12-28 as self-hosted certification (no external server or VPS dependency; a hosted deployment is optional and uncertified); never a gate for the standalone Linux daemon release.

## Exact-main CI — SHA `bd48c6f87790bc95fb8b902f8acf8f02590cf010`

Last checked 2026-12-30:
- System Assurance, Runtime Lab, Code Quality, Linux Daemon Package: SUCCESS on recent main workflows.
- Main CI: SUCCESS on the #752 merge.
- Docker Publish: not published on this SHA (ancestry/skip patterns observed).

## Current implementation ownership

**Branch:** `feature/issue-733-tor-fallback-hardening` (PR #753)  
**Base:** `bd48c6f87790bc95fb8b902f8acf8f02590cf010`  
**Current slice:** hardens managed Tor fallback binding, consent gate and failure-path tests. Strict provider binding on canonical tunnel plane; explicit consent required; hermetic tests for failure paths. "Validate repository" failed on head; other checks mostly green. Physical evidence and package-level consent remain open.

## Remaining priority order

1. **#731 — release CI and Debian package:** ensure exact-main workflows green; produce reproducible artifact/checksum. Physical-host acceptance and long soak are separate gates.
2. **#732 — DNS:** complete DoH/bootstrap trust and endpoint policy, A/AAAA and actual DNS TTL semantics, negative cache, coalescing/cancellation, split-DNS protection, DNS→HTTPS verification/recovery, namespace and physical evidence.
3. **#733 — managed transport:** complete integration, package consent, real TCP egress evidence after #753 lands.
4. **#734 — real capacity:** implement signed bootstrap/trust lifecycle and connect a real authorized provider/partner/consenting community source; verify live single-process file-backed allocation/entitlement/session durability and restart recovery, add multi-process locking/atomicity only if required, and complete canonical transaction, real egress/throughput and security/terms evidence. No mock source or synthetic byte counters count.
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

## Remaining priority order

1. **#731 — release CI and Debian package:** wait for exact-main workflow completion; resolve real failures, finish namespace package soak, investigate Docker Publish predecessor failure, then run all repository/package validation and produce reproducible artifact/checksum. Physical-host acceptance and long soak are separate gates.
2. **#732 — DNS:** complete DoH/bootstrap trust and endpoint policy, A/AAAA and actual DNS TTL semantics, negative cache, coalescing/cancellation, split-DNS protection, DNS→HTTPS verification/recovery, namespace and physical evidence. The current patch only closes the global-resolver fallback misclassification.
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

