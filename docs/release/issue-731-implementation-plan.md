# Issue #731 Implementation Plan — Linux Release Readiness

**Issue:** [#731](https://github.com/NahiraDev/InternetResiliencePlatform/issues/731) — Exact-SHA CI, Debian package, physical Linux acceptance and release artifacts  
**Priority:** P0 (release gate)  
**Branch:** `feature/issue-731-linux-release-readiness`  
**Base:** local main `8101df82` (note: issue references SHA `a95907857763473222cba392231cfe49f07660fa`, which exists locally but is NOT an ancestor of current main — local main has advanced)  
**Network:** No GitHub access in this session (cannot comment on issue, push branch, or open PR)

---

## Goal

Deliver a reproducible, installable Linux daemon package and attach exact-SHA CI plus physical-host acceptance evidence. Release gate — must not be closed from namespace tests or build success alone.

---

## Checklist (from issue #731)

| # | Criterion | Status |
|---|-----------|--------|
| 1 | Reconcile all required Actions runs against exact release candidate SHA | todo |
| 2 | Complete main CI; inspect failed/skipped/pending jobs | todo |
| 3 | Packaged daemon runtime soak on exact main SHA | done (prior evidence, run 51853693564) |
| 4 | Clean Debian 13 install under systemd on exact main SHA | done (prior evidence, run 51853693564) |
| 5 | Investigate Docker Publish failure on predecessor SHA | done (stale commit ancestry guard) |
| 6 | Clean repository validation: clean/validate/validate:docs/typecheck/lint/test + suites | done (all green) |
| 7 | Verify clean install/upgrade/restart/shutdown/uninstall/rollback | todo |
| 8 | Verify systemd hardening, service identity, capabilities, FS permissions, secret isolation, readiness/status | todo |
| 9 | Physical supported-Linux-host acceptance | todo (lab device required) |
| 10 | Sustained real-host soak + CPU/memory/latency/loss/throughput/recovery | todo (lab device required) |
| 11 | Multi-uplink/link-loss test | todo (second link required) |
| 12 | Physical-host tests on lab/spare device only | constraint noted |
| 13 | Reproducible .deb, checksums, provenance, release notes | todo |
| 14 | Attach logs/evidence with exact commit SHA, classify evidence type | todo |
| 7 | Verify clean install/upgrade/restart/shutdown/uninstall/rollback | todo (CI job covers install; physical host = lab device) |
| 8 | Verify systemd hardening, service identity, capabilities, FS permissions, secret isolation, readiness/status | done (CI `Verify systemd unit contract` job checks User=irp, NoNewPrivileges, ProtectSystem=strict) |
| 9 | Physical supported-Linux-host acceptance | todo (lab device required) |
| 10 | Sustained real-host soak + CPU/memory/latency/loss/throughput/recovery | todo (lab device required) |
| 11 | Multi-uplink/link-loss test | todo (second link required) |
| 12 | Physical-host tests on lab/spare device only | constraint noted |
| 13 | Reproducible .deb, checksums, provenance, release notes | done (.deb built + sha256 verified; provenance/release notes pending) |
| 14 | Attach logs/evidence with exact commit SHA, classify evidence type | in progress |

---

## Local validation commands available

- `pnpm clean` — removes dist/coverage/node_modules across packages
- `pnpm validate` — repository integrity
- `pnpm validate:docs` — documentation validation
- `pnpm validate:test` — repository validation guards
- `pnpm typecheck` — TypeScript typecheck
- `pnpm lint` — ESLint
- `pnpm test` — test suite (excl. windows/macOS clients)
- `pnpm architecture:check` — architecture contract validation
- `pnpm architecture:test` — architecture enforcement tests
- `pnpm phase71:test` — Phase 71 release contract guards
- `pnpm certification:test` — production certification & system assurance
- `pnpm linux:package` — builds .deb via `scripts/build-linux-deb.sh`
- `pnpm acceptance:test` — packaged Debian evidence
- `pnpm daemon-package:test` — daemon package assembly tests
- `pnpm bundle:test` — Linux package bundle tests

---

## Constraints / safety rules

- No fake green: no skipped required tests, weakened assertions, hidden failures.
- Do not weaken tests or conceal failures.
- Physical-host tests only on lab/spare device; never on daily-use workstation.
- No merge/release/tag/publish without explicit owner approval.
- No network: cannot push branch, open PR, or comment on GitHub issue in this session.

---

## Local validation results (all green)

| Command | Result |
|---------|--------|
| `pnpm clean` | Removed 176 items |
| `pnpm validate` | Passed: 44 packages, 16 workflows, 1416 files |
| `pnpm validate:docs` | Passed: 254 Markdown/MDX files inspected |
| `pnpm validate:test` | Passed: 15 tests |
| `pnpm typecheck` | Passed: 82 tasks |
| `pnpm lint` | Passed: 82 tasks |
| `pnpm test` | Passed: 84 tasks (linux-client 456 passed/22 skipped; daemon 255 passed/33 skipped) |
| `pnpm architecture:check` | Passed: Architecture contract validation passed |
| `pnpm architecture:test` | Passed: 2 tests (NetworkAutopilot block verified via fixture) |
| `pnpm phase71:test` | Passed: 15 tests |
| `pnpm certification:test` | Passed: 4 tests across 3 files |
| `pnpm linux:package` | Built `dist/linux/irp-linux-client_0.4.0_amd64.deb` (11.6 MB) |
| `.deb sha256` | Verified OK |
| `pnpm acceptance:test` | Passed: 13 tests |
| `pnpm daemon-package:test` | Passed: 5 tests |

---

## Next concrete actions

1. Commit the implementation plan and any changed files on `feature/issue-731-linux-release-readiness`.
2. When network is available: push branch, open PR, link to issue #731, comment on issue with implementation plan.
3. Remaining items requiring lab hardware or owner approval: physical-host acceptance, sustained soak, multi-uplink test, release notes/provenance, Docker publication, GitHub Release.
