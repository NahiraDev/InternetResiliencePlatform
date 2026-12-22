# Phase 71 — Cross-Platform Distribution & GitHub Releases

## Status

Implementation complete; external release-certification evidence for production remains pending under issue #323. v0.4.0 has been published as a GitHub prerelease with verified assets and checksums.

## Goal

A user should be able to open the GitHub Releases page from a phone or computer and find the artifact appropriate to the platform instead of navigating the source tree.

## Distribution targets

| Platform | Release artifact               | Current boundary                                                                     |
| -------- | ------------------------------ | ------------------------------------------------------------------------------------ |
| Linux    | `irp-daemon_<tag>_amd64.deb` and Linux bundle | Debian package plus self-contained client bundle. |
| macOS    | `IRP-macOS-vX.Y.Z.tar.gz`      | Built macOS client bundle. |
| Windows  | `IRP-Windows-vX.Y.Z.zip`       | Built Windows client bundle. |
| iOS      | `IRP-iOS-source-vX.Y.Z.zip`    | Source/developer bundle only until an Apple-signed distribution path is configured.  |
| Android  | (removed from contract)        | Debug APK no longer part of the Phase 71 required assets after PR #672.              |

The release pipeline must never label an unsigned iOS bundle as an installable iOS application.

## Release model

- Releases are created from existing semantic version tags (`vX.Y.Z`) or manually by selecting an existing tag.
- Every build job checks out the exact release tag before producing an artifact.
- Each platform build is isolated in its native or required runner.
- Release assets are uploaded to the GitHub Release, not retained only as short-lived workflow artifacts.
- Release creation is fail-closed: if any required platform build fails, the release job does not run.
- GitHub Actions uses `contents: write` only for the release workflow.
- A machine-readable release contract defines the expected platform asset set.
- Release assets are validated against the machine-readable contract in `ops/release/phase-71-release.json`.
- A `SHA256SUMS.txt` file is generated before validation, must cover exactly the published assets, and every recorded digest is verified against the asset contents before publication.

## Installation surface

The canonical human-facing entry point is [`docs/downloads.md`](../downloads.md). The release page is the authoritative artifact surface.

## iOS signing boundary

An installable iOS `.ipa` requires Apple code signing/provisioning and an appropriate distribution mechanism. Phase 71 deliberately does not invent credentials, certificates, provisioning profiles or signing secrets. The pipeline therefore publishes an explicitly labelled iOS source/developer bundle only.

## Acceptance criteria

1. A semantic version tag resolves to one deterministic release source revision.
2. Linux produces the required daemon package and bundle.
3. macOS and Windows produce exactly one versioned client bundle each.
4. iOS produces exactly one explicitly labelled source/developer ZIP and no `.ipa`.
5. The release job depends on every required platform build.
6. Release validation rejects missing, duplicate, empty or incorrectly versioned assets.
7. Release validation rejects unsigned iOS `.ipa` output and forbidden APKs.
8. SHA-256 checksums are generated before validation, cover exactly the published assets, and are verified against the asset contents before release publication.
9. Release creation contains no `continue-on-error`, `|| true`, or equivalent false-green mechanism.
10. Human-facing download documentation distinguishes installable artifacts from developer/source bundles.

## Verification

Implementation is complete when the release pipeline is structurally valid and its contract checks pass. Phase 71 is **certified complete only after** a real `vX.Y.Z` tag produces a GitHub Release and every published asset plus checksum file is inspected, plus the external validation gates in #323.

## Release evidence

- **v0.4.0** — published by IRP Release run [50646234685](https://github.com/NahiraDev/InternetResiliencePlatform/actions/runs/50646234685) as a GitHub prerelease (2026-12-20T15:53:37Z) from tag target `d1801b8f`. Independently re-verified: all assets downloaded, `sha256sum --check SHA256SUMS.txt` OK for all five, `node scripts/phase71-release.mjs v0.4.0` PASS, daemon .deb is `irp-daemon 0.4.0 amd64`. Three prior packaging fixes (bundle overrides, bundle build allowance, macos-15 iOS runner) were required.
- Earlier tags (v0.2.x) on the fork are historical and superseded.
- Remaining open under #323: real Linux host/kernel soak, physical hardware acceptance, and production certification evidence.
