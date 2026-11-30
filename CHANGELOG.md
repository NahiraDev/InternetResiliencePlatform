## [0.3.0-prerelease] — 2026-11-30 11:50 UTC

### Verified
- Linux end-user path on current main (`5e085c182`, includes #568): `scripts/verify-linux-prerelease.sh` all contracts green (EXIT 0).
- systemd User=irp least-privilege, fail-closed host trust, PrivilegedMutationBoundary sole mutation path (apply → verify → rollback → verifyRollback), honest status surfaces, self-contained packaging 0.3.0-prerelease, operator docs.
- Explicit remaining blockers listed in PROJECT_STATE.md.

### Notes
- Still prerelease / developer-preview. Not production-certified.
- Final release approval remains with the repository owner.

## [0.3.0-prerelease] — 2026-11-28
### Verified (2026-11-28 21:40 UTC continuous engineer)
- Integrated self-contained daemon packaging (P0-3).
- `scripts/verify-linux-prerelease.sh` all contracts green.
- Status: prerelease / developer-preview only. Not production-certified.
