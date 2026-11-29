## [0.3.0-prerelease] — 2026-11-29 (continuous verification 21:52 UTC)

### Verified
- Continuous re-verification of `release/linux-enduser-ready` against origin/main (`a5765ecc9276da5b418a858361cb18b0be319a50`).
- Branch tip at verification: `ba85038644a252a5d99f42dfe1c53fc3d7b34bab`.
- `scripts/verify-linux-prerelease.sh` all contracts green (EXIT 0).
- Independent source review: systemd least-privilege (User=irp + CAP_NET_ADMIN only), fail-closed host trust (dns.write requires euid===0 + resolvectl), dual live opt-in, PrivilegedMutationBoundary sole mutation path (apply→verify→rollback→verifyRollback), honest status surfaces (releaseStatus, prereleaseBlockers, liveActive), self-contained packaging (0.3.0-prerelease), operator docs.
- Confirmed no second control plane. Open PR #567 for owner approval.
- Remaining blockers explicit. Status: prerelease / developer-preview only. Not production-certified.

## [0.3.0-prerelease] — 2026-11-29 (continuous verification 19:40 UTC)

### Verified
- Continuous re-verification of `release/linux-enduser-ready` against origin/main (`a5765ecc9276da5b418a858361cb18b0be319a50`).
- Branch tip at verification: `77598ae44795973668be641d7478415c71563a74`.
- `scripts/verify-linux-prerelease.sh` all contracts green (EXIT 0).
- Independent source review: systemd least-privilege (User=irp + CAP_NET_ADMIN only), fail-closed host trust (dns.write requires euid===0 + resolvectl), dual live opt-in, PrivilegedMutationBoundary sole mutation path (apply→verify→rollback→verifyRollback), honest status surfaces (releaseStatus, prereleaseBlockers, liveActive), self-contained packaging (0.3.0-prerelease), operator docs.
- Confirmed no second control plane. Open PR #567 for owner approval.
- Remaining blockers explicit. Status: prerelease / developer-preview only. Not production-certified.

## [0.3.0-prerelease] — 2026-11-29 (continuous verification 18:50 UTC)

### Verified
- Continuous re-verification of `release/linux-enduser-ready` against origin/main (`a5765ecc9276da5b418a858361cb18b0be319a50`).
- Branch tip at verification: `4a72a15a206f41715d2125013043241686609cb1`.
- `scripts/verify-linux-prerelease.sh` all contracts green (EXIT 0).
- Independent source review: systemd least-privilege (User=irp + CAP_NET_ADMIN only), fail-closed host trust (dns.write requires euid===0 + resolvectl), dual live opt-in, PrivilegedMutationBoundary sole mutation path (apply→verify→rollback→verifyRollback), honest status surfaces (releaseStatus, prereleaseBlockers, liveActive), self-contained packaging (0.3.0-prerelease), operator docs.
- Confirmed no second control plane. Open PR #567 for owner approval.
- Remaining blockers explicit. Status: prerelease / developer-preview only. Not production-certified.

## [0.3.0-prerelease] — 2026-11-29 (continuous verification 16:40 UTC)

### Verified
- Continuous re-verification of `release/linux-enduser-ready` against origin/main (`a5765ecc9276da5b418a858361cb18b0be319a50`).
- Branch tip at verification: `ad92f74f0cce240ec12c91eeb54d19e068b77366`.
- `scripts/verify-linux-prerelease.sh` all contracts green (EXIT 0).
- Independent source review: systemd least-privilege (User=irp + CAP_NET_ADMIN only), fail-closed host trust (dns.write requires euid===0 + resolvectl), dual live opt-in, PrivilegedMutationBoundary sole mutation path (apply→verify→rollback→verifyRollback), honest status surfaces (releaseStatus, prereleaseBlockers, liveActive), self-contained packaging (0.3.0-prerelease), operator docs.
- Confirmed no second control plane. Open PR #567 for owner approval.
- Remaining blockers explicit. Status: prerelease / developer-preview only. Not production-certified.

## [0.3.0-prerelease] — 2026-11-29 (continuous verification 15:49 UTC)

### Verified
- Continuous re-verification of `release/linux-enduser-ready` against origin/main (`a5765ecc9276da5b418a858361cb18b0be319a50`).
- Branch tip at verification: `268e8366b354139d7eb6454e89127a74543c1c10`.
- `scripts/verify-linux-prerelease.sh` all contracts green (EXIT 0).
- Independent source review: systemd least-privilege (User=irp + CAP_NET_ADMIN only), fail-closed host trust (dns.write requires euid===0 + resolvectl), dual live opt-in, PrivilegedMutationBoundary sole mutation path (apply→verify→rollback→verifyRollback), honest status surfaces (releaseStatus, prereleaseBlockers, liveActive), self-contained packaging (0.3.0-prerelease), operator docs.
- Confirmed no second control plane. Open PR #567 for owner approval.
- Remaining blockers explicit. Status: prerelease / developer-preview only. Not production-certified.

## [0.3.0-prerelease] — 2026-11-29 (continuous verification + operator doc alignment 15:00 UTC)

### Fixed
- Operator docs: `docs/operations/running-the-daemon.md` Debian package example updated from outdated `0.2.5` to current packaging default `0.3.0~prerelease`.

### Verified
- Continuous re-verification of `release/linux-enduser-ready` against origin/main (`a5765ecc9276da5b418a858361cb18b0be319a50`).
- Branch tip at verification: `3bd980142a2fee835ee3ab5a08d678245fa3a0e5` (updated in subsequent commit).
- `scripts/verify-linux-prerelease.sh` all contracts green (EXIT 0).
- Independent source review: systemd least-privilege (User=irp + CAP_NET_ADMIN only), fail-closed host trust (dns.write requires euid===0 + resolvectl), dual live opt-in, PrivilegedMutationBoundary sole mutation path (apply→verify→rollback→verifyRollback), honest status surfaces (releaseStatus, prereleaseBlockers, liveActive), self-contained packaging (0.3.0-prerelease), operator docs.
- Confirmed no second control plane. Open PR #567 for owner approval.
- Remaining blockers explicit. Status: prerelease / developer-preview only. Not production-certified.

## [0.3.0-prerelease] — 2026-11-29 (continuous verification checkpoint 13:45 UTC)

### Verified
- Continuous re-verification of `release/linux-enduser-ready` against origin/main (`a5765ecc9276da5b418a858361cb18b0be319a50`).
- Branch tip at verification: `41fa523ee47e0c4540649203699e39a76a165451` (updated in subsequent commit).
- `scripts/verify-linux-prerelease.sh` all contracts green (EXIT 0).
- Independent source review: systemd least-privilege (User=irp + CAP_NET_ADMIN only), fail-closed host trust (dns.write requires euid===0 + resolvectl), dual live opt-in, PrivilegedMutationBoundary sole mutation path (apply→verify→rollback→verifyRollback), honest status surfaces (releaseStatus, prereleaseBlockers, liveActive), self-contained packaging (0.3.0-prerelease), operator docs.
- Confirmed no second control plane. Open PR #567 for owner approval (up to date).
- Remaining blockers explicit. Status: prerelease / developer-preview only. Not production-certified.
