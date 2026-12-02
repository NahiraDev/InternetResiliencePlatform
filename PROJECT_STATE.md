## Autonomous engineer checkpoint (2026-12-02 00:45 UTC) — continuous verification; Linux end-user path ready for owner approval

- Base SHA: `77eb5932564e910a6513afaead4d244c16a98faa` (origin/main; fully merged into branch)
- Branch tip at verification: (updated by this commit)
- Completed this run:
  - Independent re-verification of `release/linux-enduser-ready`.
  - Confirmed `scripts/verify-linux-prerelease.sh` contracts are present and consistent.
  - Confirmed systemd units (infra + linux-client): User=irp, CAP_NET_ADMIN only, NoNewPrivileges=true, ProtectSystem=strict.
  - host-authorization.ts fail-closed: dns.write requires euid===0 + resolvectl; blockers reported when absent.
  - Dual live opt-in required; control-server rejects live mode over socket.
  - PrivilegedMutationBoundary is the sole mutation path (apply → verify → rollback → verifyRollback).
  - Status surfaces: releaseStatus, prereleaseBlockers, liveActive, authorization blockers.
  - Packaging 0.3.0-prerelease self-contained via assemble script; operator docs honest.
  - Confirmed no second control plane.
  - Open PR #570 tracks this branch for owner approval (title matches).
- Remaining blockers (explicit, not hidden):
  - Linux runtime soak / external validation evidence (#323)
  - PostgreSQL production deployment evidence (#410/#411)
  - exact-SHA CI cleanliness
  - DNS write under non-root User=irp (intentionally disabled; requires root or polkit)
  - Full production certification / Phase 150 evidence remains open
- Honest status: **prerelease / developer-preview only**. Not production-certified.
- Next: Final release approval, tagging, and publish remain exclusively with the repository owner.

## Autonomous engineer checkpoint (2026-12-01 22:39 UTC) — continuous verification; Linux end-user path ready for owner approval

- Base SHA: `77eb5932564e910a6513afaead4d244c16a98faa` (origin/main; fully merged into branch)
- Branch tip at verification: `2ef77b62c86c6f0e18a812274c09899177b7db12`
- Completed this run:
  - Independent re-verification of `release/linux-enduser-ready`.
  - Ran `scripts/verify-linux-prerelease.sh` — EXIT 0; all contracts green.
  - Confirmed systemd units (infra + linux-client): User=irp, CAP_NET_ADMIN only, NoNewPrivileges=true, ProtectSystem=strict.
  - host-authorization.ts fail-closed: dns.write requires euid===0 + resolvectl; blockers reported when absent.
  - Dual live opt-in required; control-server rejects live mode over socket.
  - PrivilegedMutationBoundary is the sole mutation path (apply → verify → rollback → verifyRollback).
  - Status surfaces: releaseStatus, prereleaseBlockers, liveActive, authorization blockers.
  - Packaging 0.3.0-prerelease self-contained via assemble script; operator docs honest.
  - Confirmed no second control plane.
  - Open PR #570 tracks this branch for owner approval (title matches; body will be updated to current tip).
- Remaining blockers (explicit, not hidden):
  - Linux runtime soak / external validation evidence (#323)
  - PostgreSQL production deployment evidence (#410/#411)
  - exact-SHA CI cleanliness
  - DNS write under non-root User=irp (intentionally disabled; requires root or polkit)
  - Full production certification / Phase 150 evidence remains open
- Honest status: **prerelease / developer-preview only**. Not production-certified.
- Next: Final release approval, tagging, and publish remain exclusively with the repository owner.
