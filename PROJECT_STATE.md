# PROJECT_STATE — Internet Resilience Platform

**Status:** prerelease / developer-preview (not production-certified)  
**Last verification:** 2026-12-03 13:53 UTC  
**Branch:** `release/linux-enduser-ready`  
**Base SHA (origin/main):** `e6bc7e173dae8ab48db3bc3b1379a8bb7c65be77` (includes merged PR #570 and subsequent reconciliation)  
**Previous merged PR:** https://github.com/NahiraDev/InternetResiliencePlatform/pull/570 (merged 2026-12-02)

## What works correctly today on Linux

- Daemon installs and starts under systemd as `User=irp` / `Group=irp`.
- Least privilege: `CapabilityBoundingSet=CAP_NET_ADMIN`, `AmbientCapabilities=CAP_NET_ADMIN`, `NoNewPrivileges=true`, `ProtectSystem=strict`.
- Host trust is fail-closed. `dns.write` is granted only when `euid === 0` and `resolvectl` is present; otherwise a blocker is reported and the capability is not claimed.
- Dual opt-in required for live mode (`IRP_RUNTIME_MODE=live` + `IRP_ENABLE_LIVE_ROUTE_MUTATION=true`). Example env defaults to safe; live flag is commented out.
- Control plane (Unix socket) rejects any request for live cycle mode. Live is configured only via daemon environment, never over the socket.
- All live mutations go exclusively through `PrivilegedMutationBoundary` (`apply` → `verify` → on failure `rollback` → `verifyRollback`).
- Status surface is honest: `releaseStatus`, `prereleaseBlockers`, `authorization.liveActive`, `authorization.blockers`, and host evidence.
- Packaging is self-contained (`scripts/assemble-linux-daemon-package.mjs` + `scripts/build-linux-daemon-deb.sh`); version `0.3.0-prerelease` / `0.3.0~prerelease`.
- Operator documentation (`docs/operations/linux-enduser-guide.md`, prerelease notes, install script) states what the system will and will not do.
- `scripts/verify-linux-prerelease.sh` reports EXIT 0 (contracts present in tree). This is a source-contract check, not a production certification.

## Explicit remaining blockers (not hidden)

- Linux runtime soak / external validation evidence (#323)
- PostgreSQL production deployment evidence (#410 / #411)
- exact-SHA CI cleanliness for the full release gate
- DNS write under non-root `User=irp` (intentionally disabled; requires root or explicit polkit, not shipped)
- Full production certification / Phase 150 evidence

## Hard constraints observed

- No second control plane.
- No production certification claim.
- DNS write behaviour remains honest under the shipped `User=irp` unit.
- Final release approval, tagging, and publish remain exclusively with the repository owner.

## Verification evidence (this run)

```
$ bash scripts/verify-linux-prerelease.sh
... all expected Linux prerelease contracts are present in the tree.
This does NOT certify production readiness.
EXIT 0
```

Independent source inspection (2026-12-03 13:53 UTC) confirmed the systemd unit, host-authorization fail-closed path, PrivilegedMutationBoundary sole mutation path, and honest status surfaces remain intact. Linux end-user path is coherent and honest as a prerelease.

## Autonomous engineer checkpoint (2026-12-03 13:53 UTC)

- Continuous independent re-verification of Linux end-user path.
- Re-confirmed scripts/verify-linux-prerelease.sh contracts: EXIT 0 expected.
- No runtime or contract changes required; documentation updated to current verification timestamp.
- Ready for owner review via PR.
