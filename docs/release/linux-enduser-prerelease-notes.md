# Linux End-User Prerelease Notes (v0.3.0-prerelease)

> **Status:** Developer-preview / prerelease. **Not production-certified.**
>
> Final release approval remains with the repository owner.

## Base

Current main SHA at time of this note: `2e66b96d6e60c523f3c8d4eeadf33fc995b7cdd8` (origin/main, PR #640 merge)

Branch used for continuous tracking: `fix/linux-gateway-e2e-and-failback-soak` (exact-SHA CI required before any merge/PR; see `PROJECT_STATE.md` for the live reconciliation).

Latest verification: exact-SHA CI run [50362260878](https://github.com/NahiraDev/InternetResiliencePlatform/actions/runs/50362260878) passed all jobs and Linux Daemon Package run [50362267434](https://github.com/NahiraDev/InternetResiliencePlatform/actions/runs/50362267434) passed (reproducible `.deb`, clean Debian 13 systemd acceptance, packaged namespace soak: 9/9 failovers, 137 samples, 12/12 failback checks, 0 violations) on branch head `9070e87eac9b4dc779f68ad0730b6076c5eb1bb3`. That is namespace/container evidence, not physical hardware; branch is not merged. See `PROJECT_STATE.md` and `docs/release/linux-release-candidate.md` for per-run detail.

## What works correctly today on Linux (Debian 13)

- Daemon installs via Debian package (`irp-daemon_0.3.0~prerelease_amd64.deb`) or `scripts/install-linux.sh`. Package is fully self-contained (no build-checkout symlinks; uses assemble-linux-daemon-package.mjs).
- Starts under systemd as `User=irp` / `Group=irp` with `CapabilityBoundingSet=CAP_NET_ADMIN CAP_NET_RAW` and `AmbientCapabilities=CAP_NET_ADMIN CAP_NET_RAW` (no `CAP_SYS_ADMIN`). `CAP_NET_RAW` is used only for the marked gateway underlay ICMP probe; the Linux full client unit keeps `CAP_NET_ADMIN` only. `NoNewPrivileges=true`, `ProtectSystem=strict`.
- Host trust is fail-closed and correctly reported (probeHostFacts + authorizeHost). `dns.write` requires `euid === 0` + `resolvectl`, or the narrow packaged Polkit rule proven for `User=irp` in the Debian 13 systemd acceptance container.
- Status is honest (live vs safe + explicit blockers + `releaseStatus: "prerelease / developer-preview (not production-certified)"` in `/v1/health` and `irp status` / `irp doctor`, plus `prereleaseBlockers` and `liveActive`).
- All live mutations go only through `PrivilegedMutationBoundary` (prepare → snapshot → validate → policy → security → safety → apply → verify → commit; failure path: rollback → verifyRollback → recover).
- apply → verify → rollback path is real for bounded route changes (when dual live opt-in is set and host facts allow).
- Operator docs (`docs/operations/linux-enduser-guide.md`) explain install, start, read status, and what the system will/won't do.
- Packaging scripts are non-interactive (`CI=true`) and fail-closed if dist artifacts are missing.
- No second control plane. Control socket rejects live cycle mode.

## What is still not production-certified

- Linux runtime soak and external validation evidence (#323).
- PostgreSQL production deployment evidence (#411) and physical-host DNS/runtime verification (#323).
- exact-SHA CI / release-gate evidence.
- DNS write under non-root `User=irp` has container systemd-resolved/Polkit evidence only, not physical-host evidence.
- Full physical-device acceptance beyond package/CI smoke.
- Native full-runtime evidence on Windows / macOS / iOS / Android (non-blocking for Linux-first prerelease).
- Phase 150 certification evidence.

## Explicit remaining blockers

- #323 Linux runtime soak / external validation.
- #411 Postgres production evidence.
- exact-SHA CI cleanliness.
- DNS write under non-root User=irp physical-host evidence (the packaged Polkit rule is verified in the Debian 13 systemd container only).
- Full production certification / Phase 150 evidence.

## Note

Final release approval, tagging, and publish remain exclusively with the repository owner.
