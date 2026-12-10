# Linux End-User Install and Operation Guide (Debian 13)

> **Status:** Developer-preview / prerelease. **Not production-certified.**
>
> This guide is for a careful operator who wants to install the IRP daemon on Debian 13 (trixie) and use it for network observation plus safe, bounded, verified route recovery. Read the limitations before enabling live mode.

## What you can do today

1. Install the daemon and CLI via the Debian package (`irp-daemon_<version>_amd64.deb`) or from a built source checkout.
2. Start and stop the service via systemd as the dedicated non-root `irp` user.
3. Read honest status that distinguishes live vs safe mode and lists every blocker.
4. Observe network conditions.
5. When live mode is explicitly opted in and host facts allow it, apply only bounded route changes that go through verify and rollback.

## What the system will not do automatically

- It will never mutate routes or DNS unless you set both `IRP_RUNTIME_MODE=live` and `IRP_ENABLE_LIVE_ROUTE_MUTATION=true` in `/etc/irp/irp.env` and restart the service.
- Even then, live route mutation is granted only when the process is on Linux, holds `CAP_NET_ADMIN`, and `ip` is on PATH.
- **DNS write is disabled under `User=irp`.** The capability additionally requires root (`euid === 0`) and `resolvectl`. The daemon reports this as a blocker and does not pretend the capability exists.
- There is no second control plane. All mutation goes through `@irp/resilience-runtime` and `PrivilegedMutationBoundary`.

## Install

### Option A — Debian package (recommended for end users)

```bash
# After obtaining the release artifact and its .sha256
sha256sum -c irp-daemon_<version>_amd64.deb.sha256
sudo dpkg -i irp-daemon_<version>_amd64.deb
sudo systemctl start irp-daemon
sudo irp status
```

The package creates the `irp` user/group, installs `/etc/irp/irp.env` from the example (safe defaults), and enables the unit. Build it yourself with `scripts/build-linux-daemon-deb.sh` (requires Node.js >= 24, pnpm, and a prior `pnpm install --frozen-lockfile`).

### Option B — From a source checkout

Requirements: Debian 13, Node.js >= 24, pnpm, `iproute2`, and (optional) `systemd-resolved` if you later want DNS experiments as root.

```bash
git clone https://github.com/NahiraDev/InternetResiliencePlatform.git
cd InternetResiliencePlatform
pnpm install --frozen-lockfile
pnpm build
sudo scripts/install-linux.sh
sudo systemctl enable --now irp-daemon
sudo irp status
```

Without systemd: `IRP_STATE_DIR=$HOME/.irp IRP_CONTROL_SOCKET=$HOME/.irp/irp.sock node apps/daemon/dist/index.js`.

## Start / stop / status

```bash
sudo systemctl status irp-daemon
sudo systemctl start irp-daemon
sudo systemctl stop irp-daemon
sudo systemctl restart irp-daemon
sudo irp status
sudo irp doctor
```

`irp status` and `irp doctor` exit non-zero when the daemon is unreachable or when evidence is incomplete. The status payload includes an explicit `releaseStatus` field confirming this is a prerelease / developer-preview (not production-certified), plus a `prereleaseBlockers` array listing the remaining open items so operators do not need to consult external docs for the current limitations.


## Quick verification after install

After `systemctl enable --now irp-daemon` and a few seconds:

```bash
sudo irp status | jq '.releaseStatus, .prereleaseBlockers, .authorization'
# or without jq:
sudo irp status
```

Expect:
- `releaseStatus` containing "prerelease / developer-preview"
- `prereleaseBlockers` listing the known open items (soak evidence, Postgres evidence, etc.)
- `authorization.liveActive` false unless you have completed the dual opt-in and the host facts allow it
- blockers mentioning DNS write under non-root User=irp (intentional)

This confirms the honest status surface is working.

## Configuration (`/etc/irp/irp.env`)

| Variable | Default | Meaning |
| --- | --- | --- |
| `IRP_RUNTIME_MODE` | `safe` | `safe` / `simulation` / `live`. Live is refused unless the next variable is also set. |
| `IRP_ENABLE_LIVE_ROUTE_MUTATION` | unset | Must be exactly `true` for live route mutation. |
| `IRP_RUNTIME_ENABLED` | `1` | Run the periodic 30 s cycle. |

After editing, `sudo systemctl restart irp-daemon`.

## What the system will and will not do

| Capability | Granted when |
| --- | --- |
| `network.observe` | Always |
| `route.write`, `connectivity.failover` | Linux + `CAP_NET_ADMIN` + `ip` on PATH + both live opt-ins above |
| `dns.write` | All of the above **plus** root (`euid === 0`) and `resolvectl` |

Under the shipped unit (`User=irp`), DNS write is never granted and appears in `authorization.blockers`.

Mutation authority is exclusively `@irp/resilience-runtime` + `PrivilegedMutationBoundary`. The CLI and control socket can only request safe/simulation cycles; live mutation cannot be enabled from the socket.

## Optional: cloud command channel

Off by default. When enabled, the daemon **polls** the IRP control plane for commands queued by an administrator; it never opens a listening port for them. Each command becomes a call on the same control port as the local `irp` socket, so `ResilienceRuntime` stays the only authority and the daemon's own live-mutation and authorization settings still decide whether anything changes.

Allowed commands: `report-status` (returns runtime health), `refresh-probes` (one safe-mode cycle) and `revert-gateway` (the operator revert for one gateway). Anything else is reported back as failed and is never run.

1. An administrator enrolls the device with the `commands.pull` scope (`POST /api/v1/auth/remote/devices/enroll`). Devices enrolled without it cannot receive commands.
2. Install the device secret as a root-only systemd credential, never in `irp.env`:
   `sudo install -m 0600 /dev/stdin /etc/credstore/irp-cloud-device-secret` (paste the secret, then end input).
3. Add to `/etc/irp/irp.env`: `IRP_CLOUD_API_URL=https://<api host>`, `IRP_CLOUD_CREDENTIAL_ID=<credential id>`, optional `IRP_CLOUD_POLL_INTERVAL_SECONDS` (10-300, default 30). `http` is accepted only for loopback.
4. `sudo systemctl restart irp-daemon` and check `journalctl -u irp-daemon` for `cloud command channel enabled`. A configuration problem is logged as `cloud command channel disabled` and the daemon keeps running without it.

Delivery behavior: the control plane delivers at least once, so the daemon makes execution happen once per command id. It records each outcome in `/var/lib/irp/cloud-commands.json` (mode 0600, last 64 commands or 24 hours) *before* acknowledging. A command that is delivered again after a lost acknowledgement, a dropped connection, a lease expiry or a daemon restart is acknowledged with the recorded outcome and is not run again. A command whose expiry has passed is never run and is reported as failed. An access token that stops working is renewed once; if the device secret itself is refused (for example the device was revoked), nothing runs and the daemon retries with a backoff of up to five minutes, logging `cloud command poll failed`. If the journal file is unreadable the daemon starts with an empty one and logs it.

Evidence level: unit tests with a stand-in API for the failure cases, and a manual end-to-end run of the real API routes on real PostgreSQL against the real built daemon process (report-status and refresh-probes succeeded, revert-gateway was refused by the runtime with "gateway selection is not configured" and reported as failed, a `kill -9` restart was served by the new process, and a revoked device was refused and stopped). That run was not automated in CI. It has not run against the production API, a configured real gateway through this channel, or hardware.

## MPTCP readiness diagnostics

The daemon's existing read-only `GET /v1/topology` response includes an `mptcp` object on Linux. It reports kernel support and enablement, the selected path manager and scheduler, configured endpoints, and kernel subflow/address limits. This evidence is also collected by the canonical runtime.

The MPTCP observer does not change sysctls or endpoint entries. It deliberately leaves configuration ownership with the host network manager or an explicitly installed `mptcpd` service. A peer must support MPTCP and an application must opt into MPTCP sockets before additional subflows can carry traffic. This diagnostic does not turn ordinary TCP or WireGuard UDP into multipath traffic.

## Current limitations (do not ignore)

- Linux MPTCP is currently observed, not automatically configured or enforced for all applications.
- DNS write under `User=irp` is disabled by design.
- The packaged-daemon soak, including opt-in controlled failback, passed on main SHA `40df8cc` in isolated network namespaces (6/6 failovers and 12/12 failback checks); no physical-host or hardware soak has been recorded yet (#323).
- PostgreSQL-backed API repositories and real-PostgreSQL integration tests exist in source (#410), and the exact-SHA `Validate repository` CI job passed with migrations/drift checks. Production database provisioning, backups and restore evidence remain separate infrastructure work (#411).
- Re-check exact-SHA CI and physical-device acceptance for any later main commit before making a release claim.
- This is a prerelease. Do not treat it as production-certified.

## Uninstall

```bash
sudo systemctl stop irp-daemon
sudo dpkg -r irp-daemon
# or, for a source install:
sudo systemctl disable --now irp-daemon
sudo rm -rf /opt/irp /etc/irp /usr/local/bin/irp
sudo userdel irp  # if you created it
```

State under `/var/lib/irp` is left in place unless you remove it explicitly.

## Quick readiness check (from source)

Before installing, you can confirm the expected contracts are present in the tree:

```bash
bash scripts/verify-linux-prerelease.sh
```

The script is non-destructive. A successful exit means the systemd unit, host-authorization fail-closed logic, PrivilegedMutationBoundary, and status reporting contracts exist. It does **not** mean the system is production-certified.

## Explicit remaining blockers for this prerelease

These are listed so an operator is not surprised:

- Physical Debian 13 device acceptance and a real host soak remain open (#323); the automated package soak passed but is namespace-only.
- #410's PostgreSQL repository implementation and integration-test path passed in exact-SHA CI. Production database infrastructure and restore evidence remain open separately under #411.
- Exact-SHA Linux CI, repository validation and the Linux Daemon Package workflow all passed on main `40df8ccdd2f8545007a1049d3412df703cbeed70`; re-check a newer main before release.
- DNS write remains intentionally disabled under the non-root `User=irp` unit (requires root or an explicit polkit path that is not shipped).
- Full production certification / Phase 150 evidence is open.

This package is a **prerelease / developer-preview only**. Final release approval, tagging, and publish remain with the repository owner.
