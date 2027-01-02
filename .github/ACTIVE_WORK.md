# Active Work

## Live repository status — 2027-01-02

- **Repository:** `NahiraDev/InternetResiliencePlatform`
- **Current main:** `88371c35d3e9a20c95207650a863f76091b850b8`
- **Open PRs:** #755 (archaeology refresh), #756/#757/#758 (dependabot).
- **Product status:** prerelease / developer-preview; not production-certified.
- **Open release issues:** #731 (P0), #732, #733, #734.
- **Architecture invariant:** `@irp/resilience-runtime` sole production mutation authority.
- **Recent merged slices:** PR #753 (Tor fallback provider binding/consent), #752 (archaeology refresh), #751 (signed feed bootstrap), and prior #732/#734/#731 slices since a9590785.
- **Exact-main CI:** SUCCESS on current SHA (run 52917775251).

## Remaining priority order (unchanged in substance)

1. **#731 P0:** exact-SHA CI green on current main, Debian package reproducibility, physical Linux acceptance, artifacts/checksums. Namespace results ≠ physical.
2. **#732:** finish remaining DNS TTL/negative/coalesce/cancellation semantics with evidence; DoH trust policy.
3. **#733:** complete Tor/Snowflake package integration, lifecycle, real TCP egress under consent; never default-on.
4. **#734:** connect real authorized source; measured egress; security/terms. Single-writer and signed bootstrap advanced.
5. Physical soak and release certification only with owner approval for publish.

Historical status (2026-12-26) retained below.

# Active Work

## Live repository status — 2026-12-26

- **Repository:** `NahiraDev/InternetResiliencePlatform`
- **Current main:** `a95907857763473222cba392231cfe49f07660fa`
- **Open PRs before this implementation slice:** none.
- **Product status:** prerelease / developer-preview; not production-certified.
- **Primary release objective:** complete the full Linux single-device experience first. The user installs IRP, grants required OS authorization, uses ordinary Wi-Fi/Ethernet, and IRP safely discovers, measures, chooses, verifies and recovers available paths without manual DNS/route/tunnel/proxy setup.
- **Architecture invariant:** `@irp/resilience-runtime` remains the only production orchestration/mutation authority. Retain Direct Mode, routing, DNS, tunnels, gateways, capacity acquisition, multi-uplink, intelligence, security, policy, transactions, verification, failover, recovery, telemetry, simulation and learning. Do not delete capabilities or add a competing controller.
- **Physical constraint:** no software can create an upstream route or bandwidth when all legitimate peers/providers are unreachable. Never fabricate capacity, throughput, credentials or success.

## Canonical release issue map

- [#730 — Linux-first Release Readiness](https://github.com/NahiraDev/InternetResiliencePlatform/issues/730): parent release tracker.
- [#731 — exact-SHA CI, Debian package, physical Linux acceptance and artifacts](https://github.com/NahiraDev/InternetResiliencePlatform/issues/731): P0 release gate.
- [#732 — destination-bound DNS and resolver recovery](https://github.com/NahiraDev/InternetResiliencePlatform/issues/732): current narrow implementation slice.
- [#733 — managed community transport fallback](https://github.com/NahiraDev/InternetResiliencePlatform/issues/733): Tor/Snowflake remains incomplete and opt-in.
- [#734 — real capacity bootstrap, provisioning, egress verification and security](https://github.com/NahiraDev/InternetResiliencePlatform/issues/734): requires a real authorized source and independent egress evidence.
- [#735 — API/PostgreSQL certification](https://github.com/NahiraDev/InternetResiliencePlatform/issues/735): closed 2026-12-28 as self-hosted certification (no external server or VPS dependency; a hosted deployment is optional and uncertified); never a gate for the standalone Linux daemon release.

## Exact-main CI — SHA `a95907857763473222cba392231cfe49f07660fa`

Last checked 2026-12-26:
- System Assurance, Runtime Lab and Code Quality: success.
- Linux Daemon Package on exact main SHA: success — `.deb` build, clean Debian 13 systemd install and packaged namespace soak all passed. Physical-host acceptance remains separate.
- Main CI: pending at last poll; run [51853693543](https://github.com/NahiraDev/InternetResiliencePlatform/actions/runs/51853693543).
- Docker Publish on predecessor SHA stopped at the stale commit ancestry guard (`0f816251...` not an ancestor of main); Trivy had zero findings before the guard. Do not bypass or publish stale SHA.

## Current implementation ownership

**Branch:** `fix/issue-730-candidate-dns-fail-closed`  
**Base:** `a95907857763473222cba392231cfe49f07660fa`  
**Current slice:** candidate DNS fails closed instead of borrowing process-wide Node DNS after the bound `resolvectl` and DoH paths fail. DoH uses the configured curl binary, binds to the candidate interface, pins resolver hostnames to documented anycast bootstrap IPs using `--resolve`, and clears upper/lower-case proxy environment variables (`NO_PROXY=*`, `HTTPS_PROXY/ALL_PROXY` and HTTP variants empty). Before public DoH, the probe reads exact per-link DNS search/routing domains, blocks matching split-DNS suffixes, treats route-only `~.` as a catch-all and fails closed if scope cannot be verified. Tests cover no global DNS fallback, bootstrap/failover mappings, DoH proxy isolation, candidate interface binding, custom curl binary, arbitrary split DNS, root route-only scope, scope-inspection failure and SNI fixture. In-flight lookups are coalesced; actual response TTL propagation and authenticated/rotatable bootstrap policy remain open. Exact-head CI is required; local tests have not been run in this session.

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

