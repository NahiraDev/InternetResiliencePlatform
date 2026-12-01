# Running the IRP daemon on Linux

The daemon (`apps/daemon`) hosts `ResilienceRuntime`, the single production authority for network
mutation. The `irp` CLI is a client of that running daemon: it never builds its own runtime.

## Install

Requirements: Linux (Debian 13 is the release-critical gate), Node.js >= 24, pnpm (for source builds), iproute2 (`ip`). `systemd-resolved` (`resolvectl`) is needed only for live DNS switching (disabled under the shipped unit).

### Debian package (end-user path)

```bash
sha256sum -c irp-daemon_0.3.0~prerelease_amd64.deb.sha256
sudo dpkg -i irp-daemon_0.3.0~prerelease_amd64.deb
sudo systemctl start irp-daemon
sudo irp status
```

See `docs/operations/linux-enduser-guide.md` for the full operator walkthrough.

### From a source checkout

```bash
pnpm install --frozen-lockfile && pnpm build
sudo scripts/install-linux.sh          # /opt/irp, /usr/local/bin/irp, systemd unit, irp user, /etc/irp/irp.env
sudo systemctl enable --now irp-daemon
sudo irp status
```

Without systemd: `IRP_STATE_DIR=$HOME/.irp IRP_CONTROL_SOCKET=$HOME/.irp/irp.sock node apps/daemon/dist/index.js`.

## Modes

| `IRP_RUNTIME_MODE` | Behaviour |
| --- | --- |
| `safe` (default) | Observes the host, decides, records decisions and incidents. Never changes routes or DNS. |
| `simulation` | Same, decisions marked simulated. |
| `live` | May apply route/DNS changes. Refused at startup unless `IRP_ENABLE_LIVE_ROUTE_MUTATION=true` is also set. Needs `CAP_NET_ADMIN`. |

`IRP_RUNTIME_ENABLED=1` starts the periodic 30 s cycle; otherwise cycles run when requested.
Live mode can never be requested over the control socket or from the CLI.

## What the daemon is authorized to do

Trust is derived by the daemon itself, never supplied by a caller. It is the intersection of the
operator's request and facts probed from the host:

| Granted | Requires |
| --- | --- |
| `network.observe` (always) | nothing |
| route mutation | Linux + CAP_NET_ADMIN + `ip` on PATH + dual live opt-in |
| DNS write | additionally root (`euid === 0`) and `resolvectl` (disabled under shipped `User=irp`) |

Blockers are reported honestly in status. DNS write under the non-root service account is intentionally not granted.

## Tunnel and gateway settings

Off by default. Gateway execution needs `IRP_TUNNEL_ENABLED=1`, `IRP_GATEWAY_SELECTION_ENABLED=1`,
`IRP_GATEWAY_TRUSTED_SOURCE_IDS` (for example `linux-host:eth0`), `IRP_GATEWAY_DESTINATION_HOST` and
`IRP_GATEWAY_DESTINATION_PORT`, the tunnel settings `IRP_WIREGUARD_ENDPOINT_HOST`, `_ENDPOINT_PORT`,
`_PEER_PUBLIC_KEY`, `_CREDENTIAL_REF`, `_INTERFACE_NAME`, `_ADDRESS_CIDR`, `_ALLOWED_IPS`,
`_ROUTING_MODE=splitTunnel` (the default) and optionally `_KEEPALIVE_SECONDS`, `CREDENTIALS_DIRECTORY` holding the file
named by the credential reference, and `wireguard-tools` on the host. Changing the host also needs the
live settings below. The shipped package and unit do not provision any of this yet.

See [Linux execution](../architecture/gateway-and-tunnel-architecture.md#linux-execution-through-the-canonical-runtime)
for behaviour, status fields and limits.

## State and recovery

State lives in `IRP_STATE_DIR` (`/var/lib/irp` for the service): `decisions.jsonl`, `incidents.jsonl`,
`route-journal/`, `dns-original.json` and `gateway-transaction.json`. On start the daemon rolls back any route change that was
issued but never verified (crash during mutation) and restores resolvers it had replaced. On
shutdown it restores the original resolvers.

## Control channel

A Unix socket (`/run/irp/irp.sock`, mode 0600, directory 0700). Filesystem permissions are the only
authentication, so use `sudo irp …` or run as the `irp` user. There is no TCP control port.

## Status

```bash
sudo irp status
# or: curl --unix-socket /run/irp/irp.sock http://localhost/v1/status
```

Status includes `releaseStatus` (`prerelease / developer-preview`), `prereleaseBlockers`, `liveActive`, and authorization blockers.

## Safety

- All live mutations go only through `PrivilegedMutationBoundary` (apply → verify → rollback → verifyRollback).
- Control plane rejects live cycle requests; mode is fixed by daemon configuration.
- There is no second control plane.
- This release is **not production-certified**.
