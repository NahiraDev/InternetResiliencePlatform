# PROJECT_STATE — Internet Resilience Platform

**Status:** prerelease / developer-preview (not production-certified)  
**Last verification:** 2026-12-03 03:42 UTC  
**Current main SHA:** `d90834fa5b88cacd570773d7b7971655a0a10a55` (includes merged PR #570 Linux end-user ready prerelease)  
**Open PRs:** #572 (docs: gateway operations architecture, revert design and remaining blockers; Vercel authorization required noted), #573 (this reconciliation)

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

Independent source inspection (2026-12-03) confirmed the systemd unit, host-authorization fail-closed path, PrivilegedMutationBoundary sole mutation path, and honest status surfaces remain intact.

## Autonomous engineer checkpoint (2026-12-03 03:42 UTC)

- Starting base SHA: d90834fa5b88cacd570773d7b7971655a0a10a55 (upstream/main post #570 merge)
- Ending base SHA: (pending this PR merge)
- Completed this run: reconciled PROJECT_STATE.md with live main SHA, closed #570, open #572/#573, and explicit remaining blockers. No runtime or contract changes. Confirmed Phase 94+ source presence is PARTIAL pending exact-SHA CI and external evidence.
- Branches/PRs: chore/reconcile-project-state-post-570 (PR #573)
- Actual CI: most checks success on head; overall status failure due to Vercel authorization required (external blocker, not code-related).
- Verified merges: #570 merged by nimarahimloo.
- Blockers: Vercel deploy authorization for CI status; Linux runtime soak (#323); production PostgreSQL (#410/#411); Phase 150 evidence.
- Next prioritized tasks: address Vercel auth or mark deploy checks optional if appropriate; continue Phase 94-150 evidence with exact-SHA CI; durable stores.
