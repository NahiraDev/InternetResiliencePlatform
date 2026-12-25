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
- It will not enable IPv4 or IPv6 local uplink failover unless you explicitly configure it, either with the Direct Mode probe flags above or the `IRP_UPLINK_FAILOVER_*` / `IRP_UPLINK_FAILOVER_IPV6_*` keys in [Local uplink failover](linux-uplink-failover.md).
- Even then, live route mutation is granted only when the process is on Linux, holds `CAP_NET_ADMIN`, and `ip` is on PATH.
- **DNS write under `User=irp` is narrow.** Besides the live opt-ins, it additionally requires `resolvectl`, `polkitd` and the exact root-owned IRP Polkit rule that the Debian package installs, plus the running system D-Bus socket (`/run/dbus/system_bus_socket`) and systemd-resolved runtime socket (`/run/systemd/resolve/io.systemd.Resolve`) (root, `euid === 0`, is also supported but still needs those sockets). When any of these is missing the daemon reports it as a blocker and does not pretend the capability exists. The narrow rule has been verified in the disposable Debian 13 systemd container; physical-host verification is still open (#323).
- **Host route managers are left untouched.** IRP never stops, disables or reconfigures NetworkManager or systemd-networkd. Direct Mode preflight reports active route managers as a note; IRP owns only its IRP-tagged default routes and leaves foreign routes untouched. Physical-host interaction with a route manager remains unverified.
- There is no second control plane. All mutation goes through `@irp/resilience-runtime` and `PrivilegedMutationBoundary`.

## Install

### Option A — Debian package (recommended for end users)

```bash
# Prerequisite: Node.js >= 24 at /usr/bin/node. Stock Debian 13 ships an older
# nodejs, so install Node 24 first (the same step CI uses):
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt install -y nodejs
# After obtaining the release artifact and its .sha256
sha256sum -c irp-daemon_<version>_amd64.deb.sha256
sudo dpkg -i irp-daemon_<version>_amd64.deb
sudo systemctl start irp-daemon
sudo irp status
```

The package creates the `irp` user/group, installs `/etc/irp/irp.env` from the example (safe defaults), and enables the unit. To use the CLI as your normal user instead of `sudo irp …`, join the operator group and re-login: `sudo usermod -aG irp $USER` (the unit grants the group control-socket access; state files stay owner-only). Build it yourself with `scripts/build-linux-daemon-deb.sh` (requires Node.js >= 24, pnpm, and a prior `pnpm install --frozen-lockfile`).

### Option B — From a source checkout

Requirements: Debian 13, Node.js >= 24 (stock Debian 13 `nodejs` is older — install Node 24 from NodeSource as in Option A, since the daemon and CLI wrappers call `/usr/bin/node`), pnpm, `iproute2`, and (optional) `systemd-resolved` if you later want DNS experiments as root.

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

## Important distinction: Direct Mode is not international-access completion

Direct Mode operates the user's existing physical uplink(s) and can perform authorized local route/failover management. It does **not** by itself provide an alternate international egress, bypass upstream filtering, start a remote gateway, or guarantee access to blocked destinations. The full zero-touch international-access goal is tracked by #272/#463 and is not yet delivered or production-certified. The user-facing goal remains that no separate VPN/proxy app or user-owned VPS should be required; IRP must supply the transport lifecycle internally when a real authorized path is available. Do not interpret a healthy Direct Mode state as proof of international access.

## Direct Mode: one-action activation (recommended)

Direct Mode manages your **existing** physical connection(s) — no VPN, proxy, tunnel, remote gateway or external provider is installed, started or required. One explicit action performs a read-only preflight (distro/kernel, root, systemd unit, physical interfaces, IPv4 and IPv6 default routes, route manager, per-link DNS, a real resolver lookup), takes a verbatim backup of `/etc/irp/irp.env`, writes only the Direct Mode keys (`IRP_RUNTIME_MODE=live`, `IRP_ENABLE_LIVE_ROUTE_MUTATION=true`, `IRP_RUNTIME_ENABLED=1`) plus the optional family failover keys when two independent uplinks and explicit probes are supplied, enables/starts the service, and verifies through the daemon's own health that it is genuinely live-authorized and managing:

```bash
sudo irp enable --direct
# Two genuinely independent uplinks? Also configure the failover probe (an IP literal
# of that family reachable via both uplinks). IPv4 and IPv6 are configured separately:
sudo irp enable --direct --probe-host <ipv4> --probe-port <port>
sudo irp enable --direct --probe-host-ipv6 <ipv6> --probe-port-ipv6 <port>
# Both families have two independent uplinks? Pass both pairs in one action:
sudo irp enable --direct \
  --probe-host <ipv4> --probe-port <port> \
  --probe-host-ipv6 <ipv6> --probe-port-ipv6 <port>
sudo irp status
```

The result is printed as JSON with `state` one of `healthy`, `degraded`, `blocked` or `no-upstream`, plus the exact reasons. Exit code is non-zero unless `healthy`. The preflight is read-only; when NetworkManager or systemd-networkd is active, it records that fact as a note and leaves the manager running and unconfigured — IRP manages only its own IRP-tagged default routes and does not claim route-manager interaction has been verified. If the preflight finds two independent uplinks of a family but the matching probe flags were not supplied, it reports a note and leaves that family's failover off rather than guessing a probe target. With one physical connection (or a single upstream in each family) there is no failover to claim — the daemon monitors it and recovers what it safely can; with two uplinks in a configured family, a dedicated 1-second interface-bound probe loop detects a dead active uplink and wakes the scheduler immediately instead of waiting for the 30-second cycle, and the route change still goes through the canonical verified transaction. See [Local uplink failover](linux-uplink-failover.md) for every failover/failback variable and the current evidence limits. Session continuity across a failover is **not** guaranteed: existing TCP/UDP flows through the old default route are interrupted by the route change; new connections use the new uplink.

Undo at any time (restores the pre-activation configuration lines verbatim — whatever they were before activation — and restarts the service in that configuration if it is running):

```bash
sudo irp disable --direct
```

Installation alone never enables live mutation; activation is explicit, reversible, and preserves every non-IRP line of your env file. IRP cannot create bandwidth your ISP doesn't provide, bypass ISP restrictions, or keep sessions alive across a physical link loss.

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
- `authorization` listing exactly which capabilities are granted and why each blocked one is blocked (for example a missing Polkit rule or `resolvectl` under `User=irp`)

This confirms the honest status surface is working.

## Configuration (`/etc/irp/irp.env`)

| Variable                         | Default | Meaning                                                                               |
| -------------------------------- | ------- | ------------------------------------------------------------------------------------- |
| `IRP_RUNTIME_MODE`               | `safe`  | `safe` / `simulation` / `live`. Live is refused unless the next variable is also set. |
| `IRP_ENABLE_LIVE_ROUTE_MUTATION` | unset   | Must be exactly `true` for live route mutation.                                       |
| `IRP_RUNTIME_ENABLED`            | `1`     | Run the periodic 30 s cycle.                                                          |

Optional local IPv4 and IPv6 failover/failback keys are documented in [Local uplink failover](linux-uplink-failover.md). Direct Mode writes the family failover keys only when two independent uplinks of that family and matching literal probes are supplied; `irp disable --direct` restores the pre-activation configuration verbatim. After editing `/etc/irp/irp.env`, `sudo systemctl restart irp-daemon`.

## What the system will and will not do

| Capability                             | Granted when                                                                                                                                                                                                                                                                                                                                |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `network.observe`                      | Always                                                                                                                                                                                                                                                                                                                                      |
| `route.write`, `connectivity.failover` | Linux + `CAP_NET_ADMIN` + `ip` on PATH + both live opt-ins above                                                                                                                                                                                                                                                                            |
| `dns.write`                            | All of the above **plus** `resolvectl`, the system D-Bus socket (`/run/dbus/system_bus_socket`), the running systemd-resolved runtime socket (`/run/systemd/resolve/io.systemd.Resolve`) and — for `User=irp` — `polkitd` plus the exact root-owned packaged Polkit rule; root (`euid === 0`) is also supported but still needs the sockets |

Under the shipped unit (`User=irp`), DNS write is granted only when `polkitd`, the exact packaged Polkit rule, the system D-Bus socket and the systemd-resolved runtime socket are present (the Debian package installs the rule/polkitd dependency and recommends systemd-resolved; its service must be running); otherwise it is withheld and appears in `authorization.blockers`.

Mutation authority is exclusively `@irp/resilience-runtime` + `PrivilegedMutationBoundary`. The CLI and control socket can only request safe/simulation cycles; live mutation cannot be enabled from the socket.

## Capacity session operations

When autonomous capacity provisioning has created sessions, the daemon exposes them through the same owner-only control socket and the CLI:

```bash
sudo irp capacity status            # counts by state, usage gaps, cleanup/rollback attention flags
sudo irp capacity list              # safe session summaries (no credentials, raw tunnel config or fencing tokens)
sudo irp capacity show <sessionId>
sudo irp capacity provision <tenantId> <planId> --throughput <mbps> --days <days> [--region <region>] [--destination <prefix>] [--correlation <id>]
sudo irp capacity release <sessionId>
sudo irp capacity rollback <sessionId>
sudo irp capacity recover
```

Semantics, stated exactly:

- `status`, `list` and `show` are read-only and work in any mode. `status` also reports whether capacity-evidence and entitlement files are configured and how many gateways are authorized (configuration only, never file contents).
- `provision`, `release`, `rollback` and `recover` require the daemon to be running **and** live-authorized: a non-running daemon refuses them with HTTP 409, a running daemon that is not live-authorized with HTTP 403, instead of pretending to act.
- `provision` does not call the capacity service directly: it stamps fresh gateway evidence, replicates the plan owner's entitlement records from `IRP_GATEWAY_ENTITLEMENT_FILE` into the capacity store, then enters the canonical runtime's privileged boundary transaction (`ResilienceRuntime.provisionCapacity`). It succeeds only with a real issued entitlement whose scope matches the request, an authorized gateway with fresh capacity evidence and fleet capacity, a configured tunnel plane, successful route installation and verified egress — otherwise it fails closed and exits non-zero. It never creates entitlement, evidence or capacity.
- `release` stops metering, requires and records a confirmed provider release, verifies the allocation release and transitions the session to `RELEASED`. It deliberately **does not** remove the tunnel or route; the result says so and names `rollback` for network cleanup.
- `rollback` removes the route (before the tunnel), tears the tunnel down, releases the provider allocation and verifies the outcome. For a session already `RELEASED` by `release`, it performs only the remaining network cleanup and never releases the provider resource a second time.
- `recover` reconciles persisted active or interrupted sessions; overlapping operations on the same session are serialized by the capacity service and reported as conflicts (HTTP 409).
- Today no real authorized capacity source exists (#463), so in a fresh install these commands report zero sessions; they do not create, simulate or fake capacity.

## Optional: cloud command channel

Off by default. When enabled, the daemon **polls** the IRP control plane for commands queued by an administrator; it never opens a listening port for them. Each command becomes a call on the same control port as the local `irp` socket, so `ResilienceRuntime` stays the only authority and the daemon's own live-mutation and authorization settings still decide whether anything changes.

Allowed commands: `report-status` (returns runtime health), `refresh-probes` (one safe-mode cycle) and `revert-gateway` (the operator revert for one gateway). Anything else is reported back as failed and is never run.

1. An administrator enrolls the device with the `commands.pull` scope (`POST /api/v1/auth/remote/devices/enroll`). Devices enrolled without it cannot receive commands.
2. Install the device secret as a root-only systemd credential, never in `irp.env`:
   `sudo install -m 0600 /dev/stdin /etc/credstore/irp-cloud-device-secret` (paste the secret, then end input).
3. Add to `/etc/irp/irp.env`: `IRP_CLOUD_API_URL=https://<api host>`, `IRP_CLOUD_CREDENTIAL_ID=<credential id>`, optional `IRP_CLOUD_POLL_INTERVAL_SECONDS` (10-300, default 30). `http` is accepted only for loopback.
4. `sudo systemctl restart irp-daemon` and check `journalctl -u irp-daemon` for `cloud command channel enabled`. A configuration problem is logged as `cloud command channel disabled` and the daemon keeps running without it.

Delivery behavior: the control plane delivers at least once, so the daemon makes execution happen once per command id. It records each outcome in `/var/lib/irp/cloud-commands.json` (mode 0600, last 64 commands or 24 hours) _before_ acknowledging. A command that is delivered again after a lost acknowledgement, a dropped connection, a lease expiry or a daemon restart is acknowledged with the recorded outcome and is not run again. A command whose expiry has passed is never run and is reported as failed. An access token that stops working is renewed once; if the device secret itself is refused (for example the device was revoked), nothing runs and the daemon retries with a backoff of up to five minutes, logging `cloud command poll failed`. If the journal file is unreadable the daemon starts with an empty one and logs it.

Evidence level: unit tests with a stand-in API for the failure cases, and a manual end-to-end run of the real API routes on real PostgreSQL against the real built daemon process (report-status and refresh-probes succeeded, revert-gateway was refused by the runtime with "gateway selection is not configured" and reported as failed, a `kill -9` restart was served by the new process, and a revoked device was refused and stopped). That run was not automated in CI. It has not run against the production API, a configured real gateway through this channel, or hardware.

## MPTCP readiness diagnostics

The daemon's existing read-only `GET /v1/topology` response includes an `mptcp` object on Linux. It reports kernel support and enablement, the selected path manager and scheduler, configured endpoints, and kernel subflow/address limits. This evidence is also collected by the canonical runtime.

The MPTCP observer does not change sysctls or endpoint entries. It deliberately leaves configuration ownership with the host network manager or an explicitly installed `mptcpd` service. A peer must support MPTCP and an application must opt into MPTCP sockets before additional subflows can carry traffic. This diagnostic does not turn ordinary TCP or WireGuard UDP into multipath traffic.

## Current limitations (do not ignore)

- Local uplink failover/failback has isolated network-namespace evidence for IPv4 only. IPv6 failover is implemented and wired through the same runtime path, with unit and wiring tests only; it has no namespace, packaged-soak or physical-host evidence yet. Neither family has physical-hardware acceptance (#323).
- Linux MPTCP is currently observed, not automatically configured or enforced for all applications.
- DNS write under `User=irp` is limited to the narrow packaged Polkit rule, the system D-Bus socket and the systemd-resolved runtime socket, and is container-verified only; physical-host verification remains open (#323).
- The packaged-daemon soak, including opt-in controlled failback, passed on main SHA `4a825323` in isolated network namespaces (6/6 failovers, 12/12 failback checks, 158 samples, zero violations); no physical-host or hardware soak has been recorded yet (#323).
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
- Exact-SHA Linux CI ([run 49323045807](https://github.com/NahiraDev/InternetResiliencePlatform/actions/runs/49323045807)) and the Linux Daemon Package workflow ([run 49323045546](https://github.com/NahiraDev/InternetResiliencePlatform/actions/runs/49323045546)) passed on main `4a8253230ca468d7b8e306676003c94e26bf3f30`; re-check a newer main before release.
- DNS write under the non-root `User=irp` unit ships with the exact narrow Polkit rule and verifies the system D-Bus and systemd-resolved runtime sockets; it is verified in the disposable Debian 13 systemd container; physical-host verification remains open (#323).
- The Docker Publish workflow fails its fail-closed Trivy gate (46 HIGH, 0 CRITICAL Debian 13 OS findings with no fixed version in trixie at scan time); the image is not signed. Do not waive these findings.
- Full production certification / Phase 150 evidence is open.

This package is a **prerelease / developer-preview only**. Final release approval, tagging, and publish remain with the repository owner.

## Optional Tor (Snowflake) fallback

Off by default. It uses volunteer capacity, so it needs no server of your own.

```bash
sudo apt install tor snowflake-client
# in /etc/irp/irp.env
IRP_TOR_FALLBACK_ENABLED=1
sudo systemctl restart irp-daemon
```

Point an application at `socks5h://127.0.0.1:9250` (`h` resolves names through Tor):

```bash
curl --proxy socks5h://127.0.0.1:9250 https://check.torproject.org/api/ip
```

- Only applications you configure use it. Routes, DNS and system proxy settings are unchanged.
- TCP only. UDP and QUIC do not go through it.
- Any user on this machine can connect to the port.
- The first connection can take minutes and may fail. The daemon retries with a growing delay.
- Using Tor can be restricted or risky in some places. Check before enabling it.
