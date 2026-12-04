# PROJECT_STATE — Internet Resilience Platform

**Status:** prerelease / developer-preview (not production-certified)  
**Last verification:** 2026-12-04  
**Current main SHA:** `e6bc7e173dae8ab48db3bc3b1379a8bb7c65be77` (merge of PR #573 post-#570 Linux end-user ready prerelease)  
**Open PRs:** #572 (docs: gateway operations architecture, revert design and remaining blockers; Vercel rate-limit + Validate repository failure on head)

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
- exact-SHA CI cleanliness for the full release gate (Phases 94–150 remain PARTIAL pending this)
- DNS write under non-root `User=irp` (intentionally disabled; requires root or explicit polkit, not shipped)
- Full production certification / Phase 150 evidence
- Vercel deployment rate limit on open PRs (external)

## Hard constraints observed

- No second control plane.
- No production certification claim.
- DNS write behaviour remains honest under the shipped `User=irp` unit.
- Final release approval, tagging, and publish remain exclusively with the repository owner.

## Verification evidence (this run)

Independent source inspection (2026-12-04) confirmed current main at e6bc7e173dae8ab48db3bc3b1379a8bb7c65be77 after #573 merge. Phase documents 94–150 exist on main with PARTIAL status pending exact-SHA CI. ResilienceRuntime remains sole mutation authority.

## Autonomous engineer checkpoint (2026-12-04)

- Starting base SHA: e6bc7e173dae8ab48db3bc3b1379a8bb7c65be77
- Completed this run: updated PROJECT_STATE with live main SHA, open PR #572 status (Vercel rate-limit + Validate repository failure), and explicit remaining external blockers. No runtime or contract changes.
- Branches/PRs: chore/reconcile-project-state-2026-12-04
- Actual CI: not yet run on this head.
- Blockers: Vercel rate limit; Validate repository on #572; Linux runtime soak (#323); production PostgreSQL (#410/#411); Phase 150 exact-SHA evidence.
- Next prioritized tasks: diagnose and fix Validate repository failure on #572 if root cause is in the branch; continue gathering exact-SHA CI evidence; durable stores.
