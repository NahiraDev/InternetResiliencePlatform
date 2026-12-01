## [0.3.0-prerelease] — 2026-12-01 01:39 UTC

### Notes
- Post-merge re-verification of Linux end-user path after #567 merge into main (`caa00f4e7a47b00e7ef4665742663f6db69d7ee8`).
- `scripts/verify-linux-prerelease.sh` green (EXIT 0).
- systemd User=irp least-privilege, fail-closed host trust, PrivilegedMutationBoundary sole mutation path (apply → verify → rollback → verifyRollback), honest status surfaces, self-contained packaging, operator docs.
- Explicit remaining blockers listed in PROJECT_STATE.md and status.
- Still prerelease / developer-preview. Not production-certified. New PR open for repository owner approval. Base SHA `caa00f4e7a47b00e7ef4665742663f6db69d7ee8`.

