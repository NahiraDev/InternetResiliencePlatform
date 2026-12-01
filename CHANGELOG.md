## [0.3.0-prerelease] — 2026-12-01 03:47 UTC

### Notes
- Integrated origin/main after #569 (gateway uplink failover + tunnel slot fix) into `release/linux-enduser-ready`.
- Continuous re-verification of Linux end-user path: `scripts/verify-linux-prerelease.sh` green (EXIT 0).
- Base SHA `efc35491e2ff32fe8ce4f2a0775e95300de601ca` (origin/main, includes #567 and #569).
- systemd User=irp least-privilege, fail-closed host trust, PrivilegedMutationBoundary sole mutation path (apply → verify → rollback → verifyRollback), honest status surfaces, self-contained packaging, operator docs.
- Explicit remaining blockers listed in PROJECT_STATE.md and status.
- Still prerelease / developer-preview. Not production-certified. PR for repository owner approval. Base SHA `efc35491e2ff32fe8ce4f2a0775e95300de601ca`.

## [0.3.0-prerelease] — 2026-12-01 01:39 UTC

### Notes
- Post-merge re-verification of Linux end-user path after #567 merge into main (`caa00f4e7a47b00e7ef4665742663f6db69d7ee8`).
- `scripts/verify-linux-prerelease.sh` green (EXIT 0).
- systemd User=irp least-privilege, fail-closed host trust, PrivilegedMutationBoundary sole mutation path (apply → verify → rollback → verifyRollback), honest status surfaces, self-contained packaging, operator docs.
- Explicit remaining blockers listed in PROJECT_STATE.md and status.
- Still prerelease / developer-preview. Not production-certified. New PR open for repository owner approval. Base SHA `caa00f4e7a47b00e7ef4665742663f6db69d7ee8`.
