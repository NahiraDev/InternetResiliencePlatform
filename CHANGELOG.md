## [0.3.0-prerelease] — 2026-11-30 (final autonomous engineer checkpoint)

### Verified
- Final continuous verification of `release/linux-enduser-ready` against origin/main (`a5765ecc9276da5b418a858361cb18b0be319a50`).
- Branch tip after this commit. Open PR #567 for owner approval.
- All Linux prerelease contracts previously verified green via `scripts/verify-linux-prerelease.sh`.
- Independent source review: systemd least-privilege (User=irp + CAP_NET_ADMIN only), fail-closed host trust (dns.write requires euid===0 + resolvectl), dual live opt-in, PrivilegedMutationBoundary sole mutation path (apply→verify→rollback→verifyRollback), honest status surfaces (releaseStatus, prereleaseBlockers, liveActive), self-contained packaging (0.3.0-prerelease), operator docs.
- Confirmed no second control plane.
- Remaining blockers explicit. Status: prerelease / developer-preview only. Not production-certified.
- Final release approval, tagging, and publish remain exclusively with the repository owner.

## [0.3.0-prerelease] — 2026-11-29 (continuous verification 21:52 UTC)

### Verified
- Continuous re-verification of `release/linux-enduser-ready` against origin/main (`a5765ecc9276da5b418a858361cb18b0be319a50`).
- Branch tip at verification: `ba85038644a252a5d99f42dfe1c53fc3d7b34bab`.
- `scripts/verify-linux-prerelease.sh` all contracts green (EXIT 0).
- Independent source review: systemd least-privilege (User=irp + CAP_NET_ADMIN only), fail-closed host trust (dns.write requires euid===0 + resolvectl), dual live opt-in, PrivilegedMutationBoundary sole mutation path (apply→verify→rollback→verifyRollback), honest status surfaces (releaseStatus, prereleaseBlockers, liveActive), self-contained packaging (0.3.0-prerelease), operator docs.
- Confirmed no second control plane. Open PR #567 for owner approval.
- Remaining blockers explicit. Status: prerelease / developer-preview only. Not production-certified.
