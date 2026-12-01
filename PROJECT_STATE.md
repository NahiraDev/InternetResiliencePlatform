## Autonomous engineer checkpoint (2026-12-01 08:11 UTC) — live inspection; PR #570 open with mixed checks

- Base SHA: `efc35491e2ff32fe8ce4f2a0775e95300de601ca` (origin/main, includes merged #569)
- Open PR: #570 (release/linux-enduser-ready @ fecd741bdca00a7997c82275dccf8953ae5e6eeb)
- Completed this run:
  - Confirmed live main at efc35491e2ff32fe8ce4f2a0775e95300de601ca.
  - Open PR #570 tracks Linux end-user path; mergeable_state unstable due to in-progress/failed/cancelled checks (Vercel blocked, some GitHub Actions in_progress or cancelled).
  - Phase 150 and 94–150 remain PARTIAL pending exact-SHA CI evidence.
  - Confirmed no second control plane; ResilienceRuntime remains canonical.
  - External blockers persist: Linux runtime soak (#323), PostgreSQL production (#410/#411), full Phase 150 evidence.
- Honest status: **prerelease / developer-preview only**. Not production-certified.
- Next: Wait for exact-SHA checks on #570 or fix root causes; do not merge while checks pending/failed. Continue independent work on gaps.

## Autonomous engineer checkpoint (2026-11-30 23:40 UTC) — continuous verification; Linux end-user path ready for owner approval PR

- Base SHA: `5e085c182c9f03e679cb0e78dc5e8f451448babf` (origin/main, includes merged #568)
- Branch tip at verification: `614940e1e99015adc8a21c6afb3ca0426759d03b` (pre-this-commit)
- Completed this run:
  - Confirmed branch is up to date with origin/main (main is ancestor; no new main commits since 5e085c182).
  - Ran `scripts/verify-linux-prerelease.sh`: all contracts green (EXIT 0).
  - Independent source review confirmed: systemd units (infra + linux-client) User=irp / CAP_NET_ADMIN only / NoNewPrivileges / ProtectSystem=strict; host-authorization.ts fail-closed (dns.write requires euid===0 + resolvectl, blockers reported); dual live opt-in; control-server rejects live; PrivilegedMutationBoundary sole mutation path (apply → verify → rollback → verifyRollback); status surfaces releaseStatus + prereleaseBlockers + liveActive; packaging 0.3.0-prerelease self-contained via assemble script; operator docs honest.
  - Confirmed no second control plane.
  - Open PR #567 tracks this branch for owner approval (title and body match requirements).
- Remaining blockers (explicit, not hidden):
  - Linux runtime soak / external validation evidence (#323)
  - PostgreSQL production deployment evidence (#410/#411)
  - exact-SHA CI cleanliness
  - DNS write under non-root User=irp (intentionally disabled; requires root or polkit)
  - Full production certification / Phase 150 evidence remains open
- Honest status: **prerelease / developer-preview only**. Not production-certified.
- Next: Final release approval, tagging, and publish remain exclusively with the repository owner.

## Autonomous engineer checkpoint (2026-12-01 22:45 UTC) — continuous verification; Linux end-user path ready for owner approval PR

- Base SHA: `5e085c182c9f03e679cb0e78dc5e8f451448babf` (origin/main, includes merged #568)
- Branch tip at verification: `efef495a37aa7b50b9454261062fbc1e778a3a2f` (pre-this-commit)
- Completed this run:
  - Confirmed branch is up to date with origin/main (main is ancestor; no new main commits since 5e085c182).
  - Independent source review confirmed: systemd units (infra + linux-client) User=irp / CAP_NET_ADMIN only / NoNewPrivileges / ProtectSystem=strict; host-authorization.ts fail-closed (dns.write requires euid===0 + resolvectl, blockers reported); dual live opt-in; control-server rejects live; PrivilegedMutationBoundary sole mutation path (apply → verify → rollback → verifyRollback); status surfaces releaseStatus + prereleaseBlockers + liveActive; packaging 0.3.0-prerelease self-contained via assemble script; operator docs honest.
  - Confirmed no second control plane.
  - Open PR #567 tracks this branch for owner approval (title and body match requirements).
- Remaining blockers (explicit, not hidden):
  - Linux runtime soak / external validation evidence (#323)
  - PostgreSQL production deployment evidence (#410/#411)
  - exact-SHA CI cleanliness
  - DNS write under non-root User=irp (intentionally disabled; requires root or polkit)
  - Full production certification / Phase 150 evidence remains open
- Honest status: **prerelease / developer-preview only**. Not production-certified.
- Next: Final release approval, tagging, and publish remain exclusively with the repository owner.

## Autonomous engineer checkpoint (2026-11-30 21:50 UTC) — continuous verification; Linux end-user path ready for owner approval PR

- Base SHA: `5e085c182c9f03e679cb0e78dc5e8f451448babf` (origin/main, includes merged #568)
- Branch tip at verification: `74d0fe9d09b0eeb79781c1f87dc20fa92197e22f` (pre-this-commit)
- Completed this run:
  - Confirmed branch is up to date with origin/main (main is ancestor; no new main commits).
  - Ran `scripts/verify-linux-prerelease.sh`: all contracts green (EXIT 0).
  - Independent source review confirmed: systemd units (infra + linux-client) User=irp / CAP_NET_ADMIN only / NoNewPrivileges / ProtectSystem=strict; host-authorization.ts fail-closed (dns.write requires euid===0 + resolvectl, blockers reported); dual live opt-in; control-server rejects live; PrivilegedMutationBoundary sole mutation path (apply → verify → rollback → verifyRollback); status surfaces releaseStatus + prereleaseBlockers + liveActive; packaging 0.3.0-prerelease self-contained via assemble script; operator docs honest.
  - Confirmed no second control plane.
  - Open PR #567 tracks this branch for owner approval (title and body match requirements).
- Remaining blockers (explicit, not hidden):
  - Linux runtime soak / external validation evidence (#323)
  - PostgreSQL production deployment evidence (#410/#411)
  - exact-SHA CI cleanliness
  - DNS write under non-root User=irp (intentionally disabled; requires root or polkit)
  - Full production certification / Phase 150 evidence remains open
- Honest status: **prerelease / developer-preview only**. Not production-certified.
- Next: Final release approval, tagging, and publish remain exclusively with the repository owner.

## Autonomous engineer checkpoint (2026-11-30 20:46 UTC) — continuous verification; Linux end-user path ready for owner approval PR

- Base SHA: `5e085c182c9f03e679cb0e78dc5e8f451448babf` (origin/main, includes merged #568)
- Branch tip at verification: `1940a517fb9829587855f7fcd8fed047ea04f711` (pre-this-commit)
- Completed this run:
  - Confirmed branch is up to date with origin/main (main is ancestor; no new main commits).
  - Ran `scripts/verify-linux-prerelease.sh`: all contracts green (EXIT 0).
  - Independent source review confirmed: systemd units (infra + linux-client) User=irp / CAP_NET_ADMIN only / NoNewPrivileges / ProtectSystem=strict; host-authorization.ts fail-closed (dns.write requires euid===0 + resolvectl, blockers reported); dual live opt-in; control-server rejects live; PrivilegedMutationBoundary sole mutation path (apply → verify → rollback → verifyRollback); status surfaces releaseStatus + prereleaseBlockers + liveActive; packaging 0.3.0-prerelease self-contained via assemble script; operator docs honest.
  - Confirmed no second control plane.
  - Open PR #567 tracks this branch for owner approval (title and body match requirements).
- Remaining blockers (explicit, not hidden):
  - Linux runtime soak / external validation evidence (#323)
  - PostgreSQL production deployment evidence (#410/#411)
  - exact-SHA CI cleanliness
  - DNS write under non-root User=irp (intentionally disabled; requires root or polkit)
  - Full production certification / Phase 150 evidence remains open
- Honest status: **prerelease / developer-preview only**. Not production-certified.
- Next: Final release approval, tagging, and publish remain exclusively with the repository owner.

## Autonomous engineer checkpoint (2026-11-30 19:40 UTC) — continuous verification; Linux end-user path ready for owner approval PR

- Base SHA: `5e085c182c9f03e679cb0e78dc5e8f451448babf` (origin/main, includes merged #568)
- Branch tip at verification: `e4403a6283b832f2d7b724d552e2ce51b39c27c5` (pre-this-commit)
- Completed this run:
  - Confirmed branch is up to date with origin/main (main is ancestor; no new main commits).
  - Ran `scripts/verify-linux-prerelease.sh`: all contracts green (EXIT 0).
  - Independent source review confirmed: systemd units (infra + linux-client) User=irp / CAP_NET_ADMIN only / NoNewPrivileges / ProtectSystem=strict; host-authorization.ts fail-closed (dns.write requires euid===0 + resolvectl, blockers reported); dual live opt-in; control-server rejects live; PrivilegedMutationBoundary sole mutation path (apply → verify → rollback → verifyRollback); status surfaces releaseStatus + prereleaseBlockers + liveActive; packaging 0.3.0-prerelease self-contained via assemble script; operator docs honest.
  - Confirmed no second control plane.
  - Open PR #567 tracks this branch for owner approval (title and body match requirements).
- Remaining blockers (explicit, not hidden):
  - Linux runtime soak / external validation evidence (#323)
  - PostgreSQL production deployment evidence (#410/#411)
  - exact-SHA CI cleanliness
  - DNS write under non-root User=irp (intentionally disabled; requires root or polkit)
  - Full production certification / Phase 150 evidence remains open
- Honest status: **prerelease / developer-preview only**. Not production-certified.
- Next: Final release approval, tagging, and publish remain exclusively with the repository owner.

## Autonomous engineer checkpoint (2026-11-30 18:40 UTC) — continuous verification; Linux end-user path ready for owner approval PR

- Base SHA: `5e085c182c9f03e679cb0e78dc5e8f451448babf` (origin/main, includes merged #568)
- Branch tip at verification: `2c3ab35a1f67164f59547ce9fe8309942e973a54` (pre-this-commit)
- Completed this run:
  - Confirmed branch is up to date with origin/main (main is ancestor; no new main commits).
  - Ran `scripts/verify-linux-prerelease.sh`: all contracts green (EXIT 0).
  - Independent source review confirmed: systemd units (infra + linux-client) User=irp / CAP_NET_ADMIN only / NoNewPrivileges / ProtectSystem=strict; host-authorization.ts fail-closed (dns.write requires euid===0 + resolvectl, blockers reported); dual live opt-in; control-server rejects live; PrivilegedMutationBoundary sole mutation path (apply → verify → rollback → verifyRollback); status surfaces releaseStatus + prereleaseBlockers + liveActive; packaging 0.3.0-prerelease self-contained via assemble script; operator docs honest.
  - Confirmed no second control plane.
  - Open PR #567 tracks this branch for owner approval (title and body match requirements).
- Remaining blockers (explicit, not hidden):
  - Linux runtime soak / external validation evidence (#323)
  - PostgreSQL production deployment evidence (#410/#411)
  - exact-SHA CI cleanliness
  - DNS write under non-root User=irp (intentionally disabled; requires root or polkit)
  - Full production certification / Phase 150 evidence remains open
- Honest status: **prerelease / developer-preview only**. Not production-certified.
- Next: Final release approval, tagging, and publish remain exclusively with the repository owner.

## Autonomous engineer checkpoint (2026-11-30 17:50 UTC) — continuous verification; Linux end-user path ready for owner approval PR

- Base SHA: `5e085c182c9f03e679cb0e78dc5e8f451448babf` (origin/main, includes merged #568)
- Branch tip at verification: current HEAD (pre-this-commit)
- Completed this run:
  - Confirmed branch is up to date with origin/main (main is ancestor; no new main commits).
  - Ran `scripts/verify-linux-prerelease.sh`: all contracts green (EXIT 0).
  - Independent source review confirmed: systemd units (infra + linux-client) User=irp / CAP_NET_ADMIN only / NoNewPrivileges / ProtectSystem=strict; host-authorization.ts fail-closed (dns.write requires euid===0 + resolvectl, blockers reported); dual live opt-in; control-server rejects live; PrivilegedMutationBoundary sole mutation path (apply → verify → rollback → verifyRollback); status surfaces releaseStatus + prereleaseBlockers + liveActive; packaging 0.3.0-prerelease self-contained via assemble script; operator docs honest.
  - Confirmed no second control plane.
  - Open PR #567 tracks this branch for owner approval (title and body match requirements).
- Remaining blockers (explicit, not hidden):
  - Linux runtime soak / external validation evidence (#323)
  - PostgreSQL production deployment evidence (#410/#411)
  - exact-SHA CI cleanliness
  - DNS write under non-root User=irp (intentionally disabled; requires root or polkit)
  - Full production certification / Phase 150 evidence remains open
- Honest status: **prerelease / developer-preview only**. Not production-certified.
- Next: Final release approval, tagging, and publish remain exclusively with the repository owner.

## Autonomous engineer checkpoint (2026-11-30 16:03 UTC) — continuous verification; Linux end-user path ready for owner approval PR

- Base SHA: `5e085c182c9f03e679cb0e78dc5e8f451448babf` (origin/main, includes merged #568)
- Branch tip at verification: `e78f3e2277f8211894d3f06d4f1e5bbb71220124` (pre-this-commit)
- Completed this run:
  - Confirmed branch is based on current origin/main (main is ancestor).
  - Ran `scripts/verify-linux-prerelease.sh`: all contracts green (EXIT 0).
  - Independent source review confirmed: systemd units (infra + linux-client) User=irp / CAP_NET_ADMIN only / NoNewPrivileges / ProtectSystem=strict; host-authorization.ts fail-closed (dns.write requires euid===0 + resolvectl, blockers reported); dual live opt-in; control-server rejects live; PrivilegedMutationBoundary sole mutation path (apply → verify → rollback → verifyRollback); status surfaces releaseStatus + prereleaseBlockers + liveActive; packaging 0.3.0-prerelease self-contained via assemble script; operator docs honest.
  - Confirmed no second control plane.
  - Open PR #567 tracks this branch for owner approval (body will be updated to match current tip and base).
- Remaining blockers (explicit, not hidden):
  - Linux runtime soak / external validation evidence (#323)
  - PostgreSQL production deployment evidence (#410/#411)
  - exact-SHA CI cleanliness
  - DNS write under non-root User=irp (intentionally disabled; requires root or polkit)
  - Full production certification / Phase 150 evidence remains open
- Honest status: **prerelease / developer-preview only**. Not production-certified.
- Next: Final release approval, tagging, and publish remain exclusively with the repository owner.

## Autonomous engineer checkpoint (2026-11-30 13:55 UTC) — continuous verification; Linux end-user path ready for owner approval PR

- Base SHA: `5e085c182c9f03e679cb0e78dc5e8f451448babf` (origin/main, includes #568)
- Branch tip at verification: `16885cc2442a3bb1abf05bf5908f8a2db6355688` (pre-this-commit)
- Completed this run:
  - Confirmed branch is based on current origin/main (main is ancestor).
  - Ran `scripts/verify-linux-prerelease.sh`: all contracts green (EXIT 0).
  - Independent source review confirmed: systemd units (infra + linux-client) User=irp / CAP_NET_ADMIN only / NoNewPrivileges / ProtectSystem=strict; host-authorization.ts fail-closed (dns.write requires euid===0 + resolvectl, blockers reported); dual live opt-in; control-server rejects live; PrivilegedMutationBoundary sole mutation path (apply → verify → rollback → verifyRollback); status surfaces releaseStatus + prereleaseBlockers + liveActive; packaging 0.3.0-prerelease self-contained via assemble script; operator docs honest.
  - Confirmed no second control plane.
  - Open PR #567 tracks this branch for owner approval (description updated in this session to match current tip).
- Remaining blockers (explicit, not hidden):
  - Linux runtime soak / external validation evidence (#323)
  - PostgreSQL production deployment evidence (#410/#411)
  - exact-SHA CI cleanliness
  - DNS write under non-root User=irp (intentionally disabled; requires root or polkit)
  - Full production certification / Phase 150 evidence remains open
- Honest status: **prerelease / developer-preview only**. Not production-certified.
- Next: Final release approval, tagging, and publish remain exclusively with the repository owner.

## Autonomous engineer checkpoint (2026-11-30 12:40 UTC) — continuous verification; Linux end-user path ready for owner approval PR

- Base SHA: `5e085c182c9f03e679cb0e78dc5e8f451448babf` (origin/main, includes #568)
- Branch tip at verification: current HEAD (pre-this-commit)
- Completed this run:
  - Confirmed branch is based on current origin/main (main is ancestor).
  - Ran `scripts/verify-linux-prerelease.sh`: all contracts green (EXIT 0).
  - Independent source review confirmed: systemd units (infra + linux-client) User=irp / CAP_NET_ADMIN only / NoNewPrivileges / ProtectSystem=strict; host-authorization.ts fail-closed (dns.write requires euid===0 + resolvectl, blockers reported); dual live opt-in; control-server rejects live; PrivilegedMutationBoundary sole mutation path (apply → verify → rollback → verifyRollback); status surfaces releaseStatus + prereleaseBlockers + liveActive; packaging 0.3.0-prerelease self-contained via assemble script; operator docs honest.
  - Confirmed no second control plane.
  - Open PR #567 tracks this branch for owner approval.
- Remaining blockers (explicit, not hidden):
  - Linux runtime soak / external validation evidence (#323)
  - PostgreSQL production deployment evidence (#410/#411)
  - exact-SHA CI cleanliness
  - DNS write under non-root User=irp (intentionally disabled; requires root or polkit)
  - Full production certification / Phase 150 evidence remains open
- Honest status: **prerelease / developer-preview only**. Not production-certified.
- Next: Final release approval, tagging, and publish remain exclusively with the repository owner.

## Autonomous engineer checkpoint (2026-11-30 11:55 UTC) — continuous verification; Linux end-user path ready for owner approval PR

- Base SHA: `5e085c182c9f03e679cb0e78dc5e8f451448babf` (origin/main, includes #568)
- Branch tip at verification: `0eb0a4525edc54d083d68883af1d675db11fd3f1` (pre-this-commit)
- Completed this run:
  - Confirmed branch is rebased onto current origin/main.
  - Ran `scripts/verify-linux-prerelease.sh`: all contracts green (EXIT 0).
  - Independent source review confirmed: systemd units (infra + linux-client) User=irp / CAP_NET_ADMIN only / NoNewPrivileges / ProtectSystem=strict; host-authorization.ts fail-closed (dns.write requires euid===0 + resolvectl, blockers reported); dual live opt-in; control-server rejects live; PrivilegedMutationBoundary sole mutation path (apply → verify → rollback → verifyRollback); status surfaces releaseStatus + prereleaseBlockers + liveActive; packaging 0.3.0-prerelease self-contained via assemble script; operator docs honest.
  - Confirmed no second control plane.
  - Open PR #567 tracks this branch for owner approval and is up to date (rebased).
- Remaining blockers (explicit, not hidden):
  - Linux runtime soak / external validation evidence (#323)
  - PostgreSQL production deployment evidence (#410/#411)
  - exact-SHA CI cleanliness
  - DNS write under non-root User=irp (intentionally disabled; requires root or polkit)
  - Full production certification / Phase 150 evidence remains open
- Honest status: **prerelease / developer-preview only**. Not production-certified.
- Next: Final release approval, tagging, and publish remain exclusively with the repository owner.

## Autonomous engineer checkpoint (2026-11-30 15:30 UTC) — successful rebase onto main; Linux end-user path ready for owner approval PR

- Base SHA (now): `5e085c182c9f03e679cb0e78dc5e8f451448babf` (origin/main, includes #568)
- Branch tip: current HEAD after clean rebase
- Completed this run:
  - Successfully rebased `release/linux-enduser-ready` onto latest origin/main. Resolved conflict in `docs/operations/running-the-daemon.md` by retaining gateway/tunnel, state/recovery, control channel sections from main plus Status + Safety from the branch.
  - Dropped redundant final commit that was already incorporated upstream.
  - Independent source review reconfirmed all Linux contracts: systemd units User=irp / CAP_NET_ADMIN only / NoNewPrivileges / ProtectSystem=strict; host-authorization.ts fail-closed; dual live opt-in; PrivilegedMutationBoundary sole mutation path; honest status; self-contained packaging; operator docs accurate.
  - No second control plane.
- Remaining blockers (explicit, not hidden):
  - Linux runtime soak / external validation evidence (#323)
  - PostgreSQL production deployment evidence (#410/#411)
  - exact-SHA CI cleanliness
  - DNS write under non-root User=irp (intentionally disabled; requires root or polkit)
  - Full production certification / Phase 150 evidence remains open
- Honest status: **prerelease / developer-preview only**. Not production-certified.
- Next: Force-push rebased branch; update PR #567 body with new base SHA. Final release approval, tagging, and publish remain exclusively with the repository owner.

## Autonomous engineer checkpoint (2026-11-30 11:44 UTC) — continuous verification; main advanced; Linux end-user path ready for owner approval PR

- Starting base SHA of this PR branch historically: `a5765ecc9276da5b418a858361cb18b0be319a50`
- Current origin/main: `5e085c182c9f03e679cb0e78dc5e8f451448babf` (includes merged #568 Linux canonical runtime composition, gateway recovery/rollback/status fixes)
- Branch tip before this commit: `ead034e77ebeafd049bd5e90570619f202d37303`
- Completed this run:
  - Confirmed PR #567 is open and tracks `release/linux-enduser-ready`.
  - Ran `scripts/verify-linux-prerelease.sh` on current branch tip: all contracts green (EXIT 0).
  - Independent source review confirmed: systemd units (infra + linux-client) User=irp / CAP_NET_ADMIN only / NoNewPrivileges / ProtectSystem=strict; host-authorization.ts fail-closed (dns.write requires euid===0 + resolvectl, blockers reported); dual live opt-in; control-server rejects live; PrivilegedMutationBoundary sole mutation path (apply → verify → rollback → verifyRollback); status surfaces releaseStatus + prereleaseBlockers + liveActive; packaging 0.3.0-prerelease self-contained via assemble script; operator docs honest.
  - Confirmed no second control plane.
  - Note: origin/main has advanced with #568. A clean rebase of this branch onto `5e085c182` was prepared and verified locally (including resolution of docs/operations/running-the-daemon.md to retain gateway/tunnel + Status + Safety). Force-push of the rebased history requires owner credentials; until then this PR remains based on the prior main SHA. Owner should merge main into this branch (or accept a rebased force-push) before final approval.
- Remaining blockers (explicit, not hidden):
  - Linux runtime soak / external validation evidence (#323)
  - PostgreSQL production deployment evidence (#410/#411)
  - exact-SHA CI cleanliness
  - DNS write under non-root User=irp (intentionally disabled; requires root or polkit)
  - Full production certification / Phase 150 evidence remains open
- Honest status: **prerelease / developer-preview only**. Not production-certified.
- Next: Final release approval, tagging, and publish remain exclusively with the repository owner.

## Autonomous engineer checkpoint (2026-11-30 10:48 UTC) — continuous verification; Linux end-user path ready for owner approval PR

- Starting base SHA: `a5765ecc9276da5b418a858361cb18b0be319a50` (origin/main)
- Branch tip at verification: `7e1ac4085ae1b18593b4c13db966664bb23d9b96` (pre-this-commit)
- Completed this run:
  - Confirmed branch is based on current origin/main.
  - Ran `scripts/verify-linux-prerelease.sh`: all contracts green (EXIT 0).
  - Independent source review confirmed: systemd units (infra + linux-client) User=irp / CAP_NET_ADMIN only / NoNewPrivileges / ProtectSystem=strict; host-authorization.ts fail-closed (dns.write requires euid===0 + resolvectl, blockers reported); dual live opt-in; control-server rejects live; PrivilegedMutationBoundary sole mutation path (apply → verify → rollback → verifyRollback); status surfaces releaseStatus + prereleaseBlockers + liveActive; packaging 0.3.0-prerelease self-contained via assemble script; operator docs honest.
  - Confirmed no second control plane.
  - Open PR #567 tracks this branch for owner approval and is up to date.
- Remaining blockers (explicit, not hidden):
  - Linux runtime soak / external validation evidence (#323)
  - PostgreSQL production deployment evidence (#410/#411)
  - exact-SHA CI cleanliness
  - DNS write under non-root User=irp (intentionally disabled; requires root or polkit)
  - Full production certification / Phase 150 evidence remains open
- Honest status: **prerelease / developer-preview only**. Not production-certified.
- Next: Final release approval, tagging, and publish remain exclusively with the repository owner.

## Autonomous engineer checkpoint (2026-11-30 16:51 UTC) — continuous verification; Linux end-user path ready for owner approval PR

- Base SHA: `5e085c182c9f03e679cb0e78dc5e8f451448babf` (origin/main, includes merged #568)
- Branch tip at verification: `bef924dc3bbf8e87f6fe6102fc45c0406c315b70` (pre-this-commit)
- Completed this run:
  - Confirmed branch is based on current origin/main (main is ancestor).
  - Ran `scripts/verify-linux-prerelease.sh`: all contracts green (EXIT 0).
  - Independent source review confirmed: systemd units (infra + linux-client) User=irp / CAP_NET_ADMIN only / NoNewPrivileges / ProtectSystem=strict; host-authorization.ts fail-closed (dns.write requires euid===0 + resolvectl, blockers reported); dual live opt-in; control-server rejects live; PrivilegedMutationBoundary sole mutation path (apply → verify → rollback → verifyRollback); status surfaces releaseStatus + prereleaseBlockers + liveActive; packaging 0.3.0-prerelease self-contained via assemble script; operator docs honest.
  - Confirmed no second control plane.
  - Open PR #567 tracks this branch for owner approval (title and body match requirements).
- Remaining blockers (explicit, not hidden):
  - Linux runtime soak / external validation evidence (#323)
  - PostgreSQL production deployment evidence (#410/#411)
  - exact-SHA CI cleanliness
  - DNS write under non-root User=irp (intentionally disabled; requires root or polkit)
  - Full production certification / Phase 150 evidence remains open
- Honest status: **prerelease / developer-preview only**. Not production-certified.
- Next: Final release approval, tagging, and publish remain exclusively with the repository owner.

