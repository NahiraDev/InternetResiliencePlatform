# Active Work

## Current live status — 2026-12-22

- **Repository:** `NahiraDev/InternetResiliencePlatform`
- **Main baseline:** `e9422a39b1b884345b62045089bd0475816dfc21` (PR #699 merge). Re-check main before every new implementation slice.
- **Active PR:** [#700 — destination-aware autonomous Linux path scoring](https://github.com/NahiraDev/InternetResiliencePlatform/pull/700), branch `feature/linux-autonomous-destination-reachability`; open, not merged. Read the current head and ahead/behind count live from GitHub, never from a copied summary.
- **Product status:** prerelease / developer-preview; not production-certified.
- **North star:** after install and the required one-time OS authorization, the user turns on ordinary Wi-Fi/Ethernet. IRP autonomously discovers local links and authorized international capacity, identifies working paths for destinations, establishes and verifies the best path, and recovers without asking the user to configure a separate VPN/proxy, rent/manage a VPS, choose a country or gateway, or edit DNS/routes/tunnels.
- **No artificial geography restrictions:** IRP must not impose arbitrary country allowlists or manual transport choices. Existing subsystems are retained and integrated under the single canonical `@irp/resilience-runtime`; no second control plane.
- **Physical constraint:** real egress still requires a reachable independent uplink or authorized reachable gateway/provider/community peer. Do not fabricate an offer, credential, throughput or success.

## Current priority order

1. **Close the current Linux implementation slice (#700).** Destination/interface-bound HTTPS probes now contribute evidence to the existing RoutingEngine; proxy environment is bypassed; probe work is bounded by TTL/LRU cache and in-flight coalescing. Gateway feed can discover a new offer's underlay from active Linux default-route + host-interface evidence. Fixes were also added for package Polkit fallback and a Linux lint issue. Confirm all required jobs on the exact live PR head; do not merge without owner approval.
2. **Implement destination-bound DNS and resolver-path recovery (#701).** Use the existing DNS subsystem and canonical runtime; keep candidate scoring read-only, protect split-DNS/private names, preserve SNI/hostname verification, and commit persistent changes only through the existing DNS transaction.
3. **Deliver zero-touch real international egress (#463).** Still required: platform-managed signed bootstrap/trust root, real provider/partner/consenting community capacity, authenticated owner-scoped credentials, dynamic gateway/provider registration and revocation without daemon restart, real destination/throughput verification and external provider/terms evidence. The issue is OPEN again.
4. **Physical Linux acceptance (#323).** Exact-SHA CI, clean Debian 13 install, physical host/kernel acceptance, actual independent uplink and egress, reboot/recovery and sustained host soak must remain separate evidence gates. Namespace/QEMU/container evidence is not physical-host evidence.
5. **Hosted API/database (#411).** Keep its production deployment/configuration blockers visible, but do not let hosted control-plane work block the local-first Linux runtime when it is not a dependency.

## Current blockers — do not claim these are complete

- The signed gateway feed still needs a platform-managed bootstrap URL and publisher trust lifecycle; normal users must not manually enter feed URLs or pinned keys.
- A clean install still needs safe bootstrap/enrollment from an empty state.
- Feed updates can refresh enrollment data, but daemon provider registry and authorized tunnel-provider set are captured at composition; live registration/revocation without restart is incomplete.
- The actual authorized international gateway/provider/peer and its authenticated credential issuance are not yet supplied or proven.
- DNS scoring is still host-resolver based; #701 owns candidate-interface DNS resolution/recovery.
- Real destination/throughput egress and physical-device soak are not yet proven.

## Coordination roles

| Slot | Role | Scope | Rule |
|---|---|---|---|
| A | Linux implementation owner | One Linux runtime/package work item | One owner per affected package/files |
| B | Runtime/CI verifier | Exact-SHA CI, runtime and failure evidence | Never weaken/skip required tests |
| C | Architecture reviewer | Ownership, contracts and dependency direction | Preserve canonical runtime authority |
| D | Egress integration owner | #463 capacity and provider runtime path | No synthetic provider, fake credentials or usage |
| E | Documentation/integration owner | Current state and cross-PR reconciliation | Never treat historical docs as current truth |

These are coordination roles, not a requirement to launch five agents. Use only the smallest number of contributors needed.

## Coordination rules

- Before any change, inspect current main, open PRs, issue state, affected source/tests and exact-SHA CI.
- Identify the canonical package/runtime owner and consumer path; extend it rather than creating duplicate engines, registries or authorities.
- State the user-visible outcome, actual implementation gap, non-goals and acceptance evidence in every work item.
- Keep candidate discovery and scoring read-only. Privileged network mutations must pass through policy, authorization, safety, transaction, destination verification and rollback.
- Do not change the user's daily host routes, DNS, firewall, Wi-Fi or VPN without explicit authorization. Prefer namespace/container/harness tests.
- No fake green: no skipped tests, weakened assertions, mock success presented as egress, or simulation presented as physical evidence.
- AI, plugins, API, CLI and UI are advisors/interfaces; they must not bypass the canonical mutation boundary.
- Agents may commit/push feature branches and open PRs when authorized. No merge, release, tag, production deployment, paid infrastructure activation or provider purchase without explicit owner approval.
- For any external dependency, report exactly what is missing and preserve a testable adapter boundary; do not silently substitute a demo provider.
- Every handoff must include current main SHA, current branch/PR head, exact checks, source/runtime evidence, known limitations and next concrete dependency.

## Active implementation details

- [PR #700](https://github.com/NahiraDev/InternetResiliencePlatform/pull/700): Linux route candidate HTTPS evidence, environment-proxy-independent probe, bounded cache/coalescing, automatic host default-route underlay selection for new feed offers, regression test fixes, Polkit acceptance shell fix, and reconciled mission/status documentation.
- [Issue #701](https://github.com/NahiraDev/InternetResiliencePlatform/issues/701): next code workstream for interface-aware DNS resolution and resolver recovery.
- [Issue #463](https://github.com/NahiraDev/InternetResiliencePlatform/issues/463): zero-touch trust/bootstrap, dynamic gateway lifecycle and real authorized capacity; open.
- [Issue #323](https://github.com/NahiraDev/InternetResiliencePlatform/issues/323): exact-SHA, Debian, physical Linux and sustained soak evidence; open.
- [Issue #411](https://github.com/NahiraDev/InternetResiliencePlatform/issues/411): hosted PostgreSQL/API deployment; open.

Current PR head and action conclusions must be read live; do not pin moving branch SHAs in this file.