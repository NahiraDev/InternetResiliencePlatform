# Linux Release Candidate — Debian 13 (amd64)

**Status:** release candidate path for the first real Linux release. **Prerelease / developer preview; not production-certified.** Nothing here is tagged or published. Tagging, publishing and any production claim need the repository owner's explicit approval.

Evidence base: `main` at `73ce56669ab5ca0c2064489319a646409c7d2e27` (PR #596 merge), whose exact-SHA CI and Linux Daemon Package workflow both completed successfully on 2026-12-10. It includes the packaged-daemon soak with opt-in controlled failback, the purge-aware package, the effect advisory fix (PR #593) and the daemon cloud command poller (PRs #594, #596). Do not cut a candidate from a head whose own CI is not green, and re-check the exact SHA of any later head.

## The artifact

| Item            | Value                                                                                                                                       |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Package         | `irp-daemon_<version>_amd64.deb` (version defaults to `0.3.0~prerelease`; set `IRP_DAEMON_VERSION` at build time)                           |
| Built by        | `scripts/build-linux-daemon-deb.sh`, in a `debian:13` container (`.github/workflows/linux-daemon-package.yml`, job _Build irp-daemon .deb_) |
| Reproducibility | CI rebuilds from a second checkout path and requires a byte-identical `.deb` (`cmp`)                                                        |
| Checksums       | `<package>.deb.sha256` from the build; the release path additionally writes `SHA256SUMS.txt` and re-verifies it                             |
| Contents        | Self-contained daemon and CLI trees (no source checkout, no workspace symlinks), `irp-daemon.service`, `/etc/irp/irp.env`, `/usr/bin/irp`   |

The installed daemon runs as the dedicated non-root `irp` account with only `CAP_NET_ADMIN`. It starts in observe/safe mode; live route mutation and gateway mode are never enabled by the package.

## Install, upgrade, remove

```bash
sha256sum -c SHA256SUMS.txt
sudo apt install ./irp-daemon_*_amd64.deb      # resolves iproute2, wireguard-tools, ... from Debian
sudo systemctl status irp-daemon
irp status                                      # control socket; no network port by default
sudo apt install ./irp-daemon_<newer>_amd64.deb # upgrade: keeps /etc/irp/irp.env and credentials
sudo apt remove irp-daemon                      # stops the service; configuration kept
sudo apt purge irp-daemon                       # purge; check /etc/irp and /var/lib/irp afterwards
```

Operation, configuration and uninstall details: [Linux end-user guide](../operations/linux-enduser-guide.md). Recovery: [Recovery and rollback](../operations/recovery.md) and [Uplink failover](../operations/linux-uplink-failover.md) (operator recovery of IRP's own route).

## Verified evidence

Evidence level is stated for each row. CI rows are exact-SHA GitHub Actions results and only prove the checks that ran.

**Latest exact-SHA check (main `73ce56669ab5ca0c2064489319a646409c7d2e27`, completed 2026-12-10):** the `CI` workflow (Architecture contract, Linux primary device, Linux network-namespace chain, Linux gateway daemon E2E, `Validate repository` with its real PostgreSQL migration/drift and integration path), Runtime Lab, System Assurance and Code Quality all succeeded. The Linux Daemon Package workflow passed _Build irp-daemon .deb_, _Clean Debian 13 install under systemd_ and _Packaged daemon runtime soak (namespace)_; its `draft-release` job is skipped by design outside an owner-dispatched tag run. `macos-client` is cancelled on some runs and is outside the Linux gate.

| Artifact (built from `73ce566`) | Value |
| --- | --- |
| File | `irp-daemon_0.3.0~prerelease_amd64.deb` |
| SHA-256 | `e349e83873b57cb3ba7bb4d93267dcdba8ca9ed9c32ba3fe80700491d512fccb` (CI rebuilt it from a second checkout path and required a byte-identical result) |
| Soak report | 6 rounds, 6/6 verified failovers (max 53.197 s), 158 health samples, 0 scheduler failures, RSS 131252 to 135656 KB, open fds 96 to 97, opt-in failback 12/12 checks (returns after 146.962 s and 109.610 s) |

This is namespace and container evidence only, not hardware. The SHA-256 above is for the CI build of this exact SHA; a later commit, including a documentation-only one that the package copies, produces a different artifact, so the checksum of the artifact you actually publish is the one in its own `SHA256SUMS.txt`. Runs: [CI #48453803262](https://github.com/NahiraDev/InternetResiliencePlatform/actions/runs/48453803262) and [Linux Daemon Package #48453803439](https://github.com/NahiraDev/InternetResiliencePlatform/actions/runs/48453803439).

| Release requirement                                                                                                      | Evidence                                                                                                                              | Level                                                                                                              |
| ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Package builds, is inspectable and reproducible                                                                          | _Build irp-daemon .deb_                                                                                                               | CI, Debian 13 container                                                                                            |
| Clean install with no source checkout, dedicated account, enabled unit, healthy daemon, status via CLI                   | _Clean Debian 13 install under systemd_ (`scripts/accept-linux-daemon-deb.sh`, `IRP_ACCEPT_REQUIRE_SYSTEMD=1`)                        | CI, real systemd in a privileged container                                                                         |
| systemd lifecycle: start, stop, restart, enable; no active service left after removal                                    | same job                                                                                                                              | CI, container                                                                                                      |
| Crash recovery: `SIGKILL` under systemd, same gateway and kernel state recovered                                         | same job (gateway section)                                                                                                            | CI, namespace lab                                                                                                  |
| Same-artifact package replacement/reinstall preserves `irp.env` and credentials, restarts the daemon, and replaces a simulated earlier symlinked layout | `scripts/accept-linux-daemon-deb.sh` in the clean systemd acceptance job | CI, disposable Debian 13 systemd container; not a distinct-version upgrade |
| Removal and reinstall leave no broken paths and keep `irp.env`; purge removes `/etc/irp`, `/var/lib/irp` and the `irp` account (never `/etc/credstore`) | same job (purge assertions; package `postrm`, PR #588) | CI, container |
| Optional cloud command channel (device polls the durable command queue; `report-status`, `refresh-probes`, `revert-gateway` only, through the daemon `ControlPort`) | `apps/daemon/src/cloud-commands.test.ts` (unit); server queue verified against real PostgreSQL in `device-command-api` tests; secret via systemd credential `irp-cloud-device-secret` | Unit and API integration only. Disabled unless configured. Not exercised against the hosted API: the `DeviceCommand` migration is not applied to `irp-production` |
| Kernel/network behavior: route, tunnel, destination verification, rollback, interrupted-transaction recovery             | _Linux network-namespace end-to-end chain_, _Linux gateway end-to-end (daemon, namespaces, required)_ with the required-test manifest | CI, disposable namespaces; WireGuard is kernel when the runner has the module, otherwise a labelled userspace shim |
| Local uplink failover between two existing uplinks (default route), verified rollback, restart recovery and opt-in controlled failback | required daemon scenarios in `apps/daemon/src/gateway-e2e.test.ts`, listed in `infra/ci/gateway-e2e-required.json`; opt-in failback added to the packaged soak by PR #581 | CI, isolated namespaces only; IPv4; no physical-uplink evidence |
| Operator recovery (status, revert, resume)                                                                               | gateway operator tests and the acceptance job                                                                                         | CI                                                                                                                 |
| **Sustained runtime soak of the packaged daemon**                                                                        | `scripts/soak-linux-daemon.mjs`, CI job _Packaged daemon runtime soak (namespace)_; exact-SHA report: 6/6 failovers, 12/12 failback checks, 155 samples, zero scheduler failures/violations | CI, isolated namespace only; passed on `73ce566`, not physical hardware |

### Controlled failback scenario (opt-in, namespace)

After the default rounds, the same soak restarts the packaged daemon with `IRP_UPLINK_FAILBACK_ENABLED=1` (3 consecutive probes, 120 s dwell) and checks, in one bounded scenario of about 11 minutes: failure of the preferred uplink moves the IRP-owned default route to the secondary; the route does **not** return while the dwell gate is open even though the preferred uplink is healthy; it returns only after the dwell gate; after a `SIGKILL` and restart while on the secondary the committed route is unchanged and does not move to a failed preferred uplink; after recovery it does not return before the probe gate is satisfied; the returned route survives another `SIGKILL`; there is never more than one IRP-owned default route and no foreign default route changes. The results are in the `failback` block of `soak-report.json`, labelled network-namespace evidence, not physical hardware acceptance.

### Local soak run (packaged daemon, this change)

The daemon unpacked from a locally built `.deb` ran under `unshare -n` against the dual-uplink lab for **30 minutes**: 13 rounds of _uplink loses upstream → default route moved and verified → upstream restored → `SIGKILL` → restart_, with health, RSS and file descriptors sampled every 10 s.

- 13 of 13 failovers completed (worst 53.3 s, bounded by the fixed 30 s scheduler cycle and debounce).
- After every restart the committed route was unchanged; the route never moved back without a cause; never more than one IRP-owned default route.
- 0 scheduler failures; 0 violations. RSS 118 MB → at most 133 MB; open file descriptors 96 → at most 97 (no growth trend over the run).
- Kernel 6.18 sandbox, Node 24; plain veth uplinks.

This is **namespace evidence, not hardware**. The harness refuses to run outside an isolated namespace so it cannot disturb a real network.

## Not verified: genuine remaining blockers

### Release blockers (cannot be closed from CI or a sandbox)

1. **Physical Debian 13 amd64 acceptance** (#323): clean install, reboot persistence, restart after failure, real interface/route/DNS discovery, upgrade and removal on a real device, as required by [Debian device acceptance](debian-device-acceptance.md). Needs hardware and a person.
2. **Real uplink failure behavior** (#323): cable/link loss, Wi-Fi/Ethernet/tethered uplinks and NetworkManager/systemd-networkd interaction on the same device.
3. **Hardware soak**: a long run on the target device. The namespace soak above is not a substitute.
4. **Kernel WireGuard on the target kernel** if the gateway path is part of the release. CI uses the kernel module only when the runner provides it; check the _Select the WireGuard implementation_ step of the exact-SHA run.
5. **Owner decisions**: version number, tag, and publishing the draft release. The draft path below never publishes.

### Post-release capabilities (do not block a Linux prerelease)

- Real authorized egress source and one-click provisioning (#463): no real provider, entitlement or byte metering exists; not claimed.
- API durability #410: PostgreSQL-backed repositories and integration-test coverage exist in source; the `Validate repository` job, including real-PostgreSQL migration/drift validation, passed on exact SHA `73ce566`. Reconcile #410's tracker against its acceptance criteria without duplicating implementation. Production hosted-API database provisioning and operational evidence remain separate under #411, require owner approval, and do not block the Linux daemon package itself.
- Real-host verification of DNS mutation under `User=irp` (PR #584 ships the narrow Polkit rule and proves it in the Debian 13 systemd container; it has not been run on a physical host).
- IPv6 for local uplink failover; active MPTCP; `arm64`.
- Production certification.

## Producing the release candidate (owner action)

1. Merge the change (owner approval).
2. Create the version tag (owner). The existing `v0.3.0` tag was never released; choose deliberately.
3. Run the **Linux Daemon Package** workflow manually (`.github/workflows/linux-daemon-package.yml`, _Run workflow_) _with the tag selected as the ref_. It runs build, clean-install acceptance and the soak, and only if all pass its `draft-release` job attaches the `.deb`, its checksum and `SHA256SUMS.txt` to a **draft** prerelease.
4. Review the draft, complete the hardware checks above, then publish (owner). Do not describe the result as production-certified.

The multi-platform `IRP Release` workflow is unchanged; it does not build the Debian package and is not part of this path.
