## [0.3.0-prerelease] — 2026-11-30 10:48 UTC

### Verified
- Continuous re-verification of Linux end-user path: `scripts/verify-linux-prerelease.sh` green (EXIT 0).
- systemd User=irp least-privilege, fail-closed host trust, PrivilegedMutationBoundary sole mutation path (apply → verify → rollback → verifyRollback), honest status surfaces, self-contained packaging, operator docs.
- Explicit remaining blockers listed in PROJECT_STATE.md and status.

### Notes
- Still prerelease / developer-preview. Not production-certified.
- PR #567 open for repository owner approval. Base SHA `a5765ecc9276da5b418a858361cb18b0be319a50`.

## [0.3.0-prerelease] — 2026-11-30 09:40 UTC

### Verified
- Continuous re-verification of Linux end-user path: `scripts/verify-linux-prerelease.sh` green (EXIT 0).
- systemd User=irp least-privilege, fail-closed host trust, PrivilegedMutationBoundary sole mutation path (apply → verify → rollback → verifyRollback), honest status surfaces, self-contained packaging, operator docs.
- Explicit remaining blockers listed in PROJECT_STATE.md and status.

### Notes
- Still prerelease / developer-preview. Not production-certified.
- PR #567 open for repository owner approval. Base SHA `a5765ecc9276da5b418a858361cb18b0be319a50`.

## [0.3.0-prerelease] — 2026-11-30 08:49 UTC

### Verified
- Continuous re-verification of Linux end-user path: `scripts/verify-linux-prerelease.sh` green.
- systemd User=irp least-privilege, fail-closed host trust, PrivilegedMutationBoundary sole mutation path, honest status surfaces, self-contained packaging, operator docs.
- Explicit remaining blockers listed in PROJECT_STATE.md and status.

### Notes
- Still prerelease / developer-preview. Not production-certified.
- PR #567 open for repository owner approval.

## [0.3.0-prerelease] — 2026-11-30 07:40 UTC

### Verified
- Continuous re-verification of Linux end-user path: `scripts/verify-linux-prerelease.sh` green.
- systemd User=irp least-privilege, fail-closed host trust, PrivilegedMutationBoundary sole mutation path, honest status surfaces, self-contained packaging, operator docs.
- Explicit remaining blockers listed in PROJECT_STATE.md and status.

### Notes
- Still prerelease / developer-preview. Not production-certified.
- PR #567 open for repository owner approval.

## [0.3.0-prerelease] — 2026-11-30 (continuous verification 06:40 UTC)

### Verified
- Continuous re-verification of `release/linux-enduser-ready` against origin/main (`a5765ecc9276da5b418a858361cb18b0be319a50`).
- Branch tip at verification: `c547aab9c395b60da2a2f7e9156899d2311a2c6a`.
- `scripts/verify-linux-prerelease.sh` all contracts green (EXIT 0).
- Independent source review: systemd least-privilege (User=irp + CAP_NET_ADMIN only), fail-closed host trust (dns.write requires euid===0 + resolvectl), dual live opt-in, PrivilegedMutationBoundary sole mutation path (apply→verify→rollback→verifyRollback), honest status surfaces (releaseStatus, prereleaseBlockers, liveActive), self-contained packaging (0.3.0-prerelease), operator docs.
- Confirmed no second control plane. Open PR #567 for owner approval.
- Remaining blockers explicit. Status: prerelease / developer-preview only. Not production-certified.

## [0.3.0-prerelease] — 2026-11-30 (continuous verification 05:40 UTC)

### Verified
- Continuous re-verification of `release/linux-enduser-ready` against origin/main (`a5765ecc9276da5b418a858361cb18b0be319a50`).
- Branch tip at verification: `5894166594d174eb616c1109d46b71f8f0aac780`.
- `scripts/verify-linux-prerelease.sh` all contracts green (EXIT 0).
- Independent source review: systemd least-privilege (User=irp + CAP_NET_ADMIN only), fail-closed host trust (dns.write requires euid===0 + resolvectl), dual live opt-in, PrivilegedMutationBoundary sole mutation path (apply→verify→rollback→verifyRollback), honest status surfaces (releaseStatus, prereleaseBlockers, liveActive), self-contained packaging (0.3.0-prerelease), operator docs.
- Confirmed no second control plane. Open PR #567 for owner approval.
- Remaining blockers explicit. Status: prerelease / developer-preview only. Not production-certified.

## [0.3.0-prerelease] — 2026-11-30 (continuous verification 04:40 UTC)

### Verified
- Continuous re-verification of `release/linux-enduser-ready` against origin/main (`a5765ecc9276da5b418a858361cb18b0be319a50`).
- Branch tip at verification: `fad4b9abdebfe43f461602bed83c6c3747a166a0`.
- `scripts/verify-linux-prerelease.sh` all contracts green (EXIT 0).
- Independent source review: systemd least-privilege (User=irp + CAP_NET_ADMIN only), fail-closed host trust (dns.write requires euid===0 + resolvectl), dual live opt-in, PrivilegedMutationBoundary sole mutation path (apply→verify→rollback→verifyRollback), honest status surfaces (releaseStatus, prereleaseBlockers, liveActive), self-contained packaging (0.3.0-prerelease), operator docs.
- Confirmed no second control plane. Open PR #567 for owner approval.
- Remaining blockers explicit. Status: prerelease / developer-preview only. Not production-certified.

## [0.3.0-prerelease] — 2026-11-30 (continuous verification 03:50 UTC)

### Verified
- Continuous re-verification of `release/linux-enduser-ready` against origin/main (`a5765ecc9276da5b418a858361cb18b0be319a50`).
- Branch tip at verification: `f61fe38f7c81959bbdd8e5f772f182d59e077cad`.
- `scripts/verify-linux-prerelease.sh` all contracts green (EXIT 0).
- Independent source review: systemd least-privilege (User=irp + CAP_NET_ADMIN only), fail-closed host trust (dns.write requires euid===0 + resolvectl), dual live opt-in, PrivilegedMutationBoundary sole mutation path (apply→verify→rollback→verifyRollback), honest status surfaces (releaseStatus, prereleaseBlockers, liveActive), self-contained packaging (0.3.0-prerelease), operator docs.
- Confirmed no second control plane. Open PR #567 for owner approval.
- Remaining blockers explicit. Status: prerelease / developer-preview only. Not production-certified.

## [0.3.0-prerelease] — 2026-11-30 (continuous verification 02:40 UTC)

### Verified
- Continuous re-verification of `release/linux-enduser-ready` against origin/main (`a5765ecc9276da5b418a858361cb18b0be319a50`).
- Branch tip at verification: `3fee01295083f734494c23b36046a1bf4b642ddf`.
- `scripts/verify-linux-prerelease.sh` all contracts green (EXIT 0).
- Independent source review: systemd least-privilege (User=irp + CAP_NET_ADMIN only), fail-closed host trust (dns.write requires euid===0 + resolvectl), dual live opt-in, PrivilegedMutationBoundary sole mutation path (apply→verify→rollback→verifyRollback), honest status surfaces (releaseStatus, prereleaseBlockers, liveActive), self-contained packaging (0.3.0-prerelease), operator docs.
- Confirmed no second control plane. Open PR #567 for owner approval.
- Remaining blockers explicit. Status: prerelease / developer-preview only. Not production-certified.

## [0.3.0-prerelease] — 2026-11-30 (continuous verification 01:39 UTC)

### Verified
- Continuous re-verification of `release/linux-enduser-ready` against origin/main (`a5765ecc9276da5b418a858361cb18b0be319a50`).
- Branch tip at verification: `8a5f9ff589a202b40abe13d63ea3a8eb9b213883`.
- `scripts/verify-linux-prerelease.sh` all contracts green (EXIT 0).
- Independent source review: systemd least-privilege (User=irp + CAP_NET_ADMIN only), fail-closed host trust (dns.write requires euid===0 + resolvectl), dual live opt-in, PrivilegedMutationBoundary sole mutation path (apply→verify→rollback→verifyRollback), honest status surfaces (releaseStatus, prereleaseBlockers, liveActive), self-contained packaging (0.3.0-prerelease), operator docs.
- Confirmed no second control plane. Open PR #567 for owner approval.
- Remaining blockers explicit. Status: prerelease / developer-preview only. Not production-certified.

## [0.3.0-prerelease] — 2026-11-30 (continuous verification 00:40 UTC)

### Verified
- Continuous re-verification of `release/linux-enduser-ready` against origin/main (`a5765ecc9276da5b418a858361cb18b0be319a50`).
- Branch tip at verification: `33a57f701a657d52a9a17233a20161623eb8e5a5`.
- `scripts/verify-linux-prerelease.sh` all contracts green (EXIT 0).
- Independent source review: systemd least-privilege (User=irp + CAP_NET_ADMIN only), fail-closed host trust (dns.write requires euid===0 + resolvectl), dual live opt-in, PrivilegedMutationBoundary sole mutation path (apply→verify→rollback→verifyRollback), honest status surfaces (releaseStatus, prereleaseBlockers, liveActive), self-contained packaging (0.3.0-prerelease), operator docs.
- Confirmed no second control plane. Open PR #567 for owner approval.
- Remaining blockers explicit. Status: prerelease / developer-preview only. Not production-certified.

## [0.3.0-prerelease] — 2026-11-29 (independent verification 23:40 UTC)

### Verified
- Independent re-verification of `release/linux-enduser-ready` against origin/main (`a5765ecc9276da5b418a858361cb18b0be319a50`).
- Branch tip at verification: `c40ad1959d8f0d8c5e18bce359511f4078f774fa`.
- `scripts/verify-linux-prerelease.sh` all contracts green (EXIT 0).
- Independent source review: systemd least-privilege (User=irp + CAP_NET_ADMIN only), fail-closed host trust (dns.write requires euid===0 + resolvectl), dual live opt-in, PrivilegedMutationBoundary sole mutation path (apply→verify→rollback→verifyRollback), honest status surfaces (releaseStatus, prereleaseBlockers, liveActive), self-contained packaging (0.3.0-prerelease), operator docs.
- Confirmed no second control plane. Open PR #567 for owner approval.
- Remaining blockers explicit. Status: prerelease / developer-preview only. Not production-certified.

## [0.3.0-prerelease] — 2026-11-29 (continuous verification 22:45 UTC)

### Verified
- Continuous re-verification of `release/linux-enduser-ready` against origin/main (`a5765ecc9276da5b418a858361cb18b0be319a50`).
- Branch tip at verification: `9873db7e785629843409c8812b6d4b2dc14547ad`.
- `scripts/verify-linux-prerelease.sh` all contracts green (EXIT 0).
- Independent source review: systemd least-privilege (User=irp + CAP_NET_ADMIN only), fail-closed host trust (dns.write requires euid===0 + resolvectl), dual live opt-in, PrivilegedMutationBoundary sole mutation path (apply→verify→rollback→verifyRollback), honest status surfaces (releaseStatus, prereleaseBlockers, liveActive), self-contained packaging (0.3.0-prerelease), operator docs.
- Confirmed no second control plane. Open PR #567 for owner approval.
- Remaining blockers explicit. Status: prerelease / developer-preview only. Not production-certified.

## [0.3.0-prerelease] — 2026-11-29 (continuous verification 21:55 UTC)

### Verified
- Continuous re-verification of `release/linux-enduser-ready` against origin/main (`a5765ecc9276da5b418a858361cb18b0be319a50`).
- Branch tip at verification: `76243b71f053162ec57413d099503712f1259f00`.
- `scripts/verify-linux-prerelease.sh` all contracts green (EXIT 0).
- Independent source review: systemd least-privilege (User=irp + CAP_NET_ADMIN only), fail-closed host trust (dns.write requires euid===0 + resolvectl), dual live opt-in, PrivilegedMutationBoundary sole mutation path (apply→verify→rollback→verifyRollback), honest status surfaces (releaseStatus, prereleaseBlockers, liveActive), self-contained packaging (0.3.0-prerelease), operator docs.
- Confirmed no second control plane. Open PR #567 for owner approval.
- Remaining blockers explicit. Status: prerelease / developer-preview only. Not production-certified.
