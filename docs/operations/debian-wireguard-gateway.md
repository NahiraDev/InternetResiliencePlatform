# Debian: provisioning the WireGuard gateway

The `irp-daemon` package can run the WireGuard gateway path (tunnel to a gateway peer, endpoint
host-route pinning, failover, operator revert) without editing any installed file. Everything is
**off by default**; the daemon starts in safe (observe-only) mode after install.

Supported: Debian 13 (systemd 257). Needs systemd >= 254 (`ImportCredential=`); the package
declares `wireguard-tools`, `iproute2` and `nodejs (>= 24)`. Kernel WireGuard (`wireguard`
module, in-tree since Linux 5.6) must be available on the host.

## What runs as what

| Part | Account | Notes |
|---|---|---|
| `irp-daemon.service` | `irp` (not root) | `CAP_NET_ADMIN` (route mutation) + `CAP_NET_RAW` (marked gateway underlay ICMP probe only), `NoNewPrivileges`, `ProtectSystem=strict` |
| Private key | file owned by root, `0600`, in `/etc/credstore/` | delivered by systemd into a private ramfs (`$CREDENTIALS_DIRECTORY`); the `irp` user never reads `/etc/credstore` |
| `/etc/irp/irp.env` | `root:irp 0640` | operator config, no secrets; **never overwritten on upgrade** |

The private key is never placed in the environment, on a command line, in logs, or in reports.

Gateway health measurement uses a marked raw-socket ICMP echo probe from the daemon (`CAP_NET_RAW`), and the nftables kill switch exempts only packets carrying that mark so recovery probes work while unmarked application traffic stays blocked. An ordinary host firewall or upstream path that drops ICMP echo from the daemon to the gateway endpoint will still report the gateway as unhealthy even if WireGuard UDP would pass; IRP does not modify host firewall rules outside its own kill switch. IRP does not disable the kill switch on health recovery or clean up a stale table on startup; operator recovery is documented in [Recovery and rollback](../operations/recovery.md).

## Procedure

1. Install: `apt install ./irp-daemon_<version>_amd64.deb`. Check `systemctl status irp-daemon`.
2. Install the key (root). Generate a new pair, or import an existing key from stdin:

   ```sh
   sudo irp-provision-wireguard-key --generate        # prints ONLY the public key
   sudo irp-provision-wireguard-key < /path/to/key    # import
   ```

   Register the printed public key on the gateway peer. An existing credential is kept;
   use `--force` to replace it.
3. Edit `/etc/irp/irp.env` (uncomment and fill the `IRP_WIREGUARD_*` and `IRP_GATEWAY_*` block;
   the file documents each setting). Gateway mode needs all of:
   `IRP_RUNTIME_MODE=live`, `IRP_ENABLE_LIVE_ROUTE_MUTATION=true`, `IRP_TUNNEL_ENABLED=1`,
   `IRP_GATEWAY_SELECTION_ENABLED=true` and a non-empty `IRP_GATEWAY_TRUSTED_SOURCE_IDS`.
4. `sudo systemctl restart irp-daemon`, then `irp gateway status`.

Configuration is validated at start. Nothing is silently enabled: if the gateway is requested
and something is wrong, the daemon logs one error per problem and `irp gateway status` lists
them. The report is diagnostic: establishment then fails on its own (no key, no interface) and
nothing is applied, but the report itself does not gate mutation. Warnings (for example "gateway
configured but the runtime is not in live mode", or WireGuard kernel support that cannot be
confirmed inside a container) are listed beside the problems.

| Diagnostic code | Meaning / fix |
|---|---|
| `invalid-configuration` | an `IRP_WIREGUARD_*` value is malformed or missing; the message names the variable |
| `credentials-directory-missing` | the unit did not hand over credentials (old systemd, unit overridden) |
| `credential-unavailable` | the key was not delivered, or the delivered file is unsafe: any other-access bit, any group write/execute bit, group-read on a file not owned by root:root (systemd delivers credentials as root:root `0440` plus an ACL for the service user), larger than 128 bytes, or not a valid key. The operator source in `/etc/credstore/irp-wireguard-key` stays root:root `0600` |
| `tool-missing` | `wg` or `ip` not installed |
| `capability-missing` | the process lacks `CAP_NET_ADMIN` (unit overridden) |
| `wireguard-unavailable` | the host can create no WireGuard interface (module missing) |


## Operating

```sh
irp gateway status                    # records, kernel-verified state, held gateways, provisioning
irp gateway revert <id> --revision <updatedAt>   # remove a committed gateway (idempotent)
irp gateway resume <id>               # allow a held gateway to be used again
```

Revert refuses an unknown, stale or ambiguous id/revision and does not remove an interface that
carries another WireGuard peer set or is not WireGuard. (Ownership is judged by the interface's
peers: a peerless WireGuard link with the configured name is treated as IRP's.) It reports
`reverted` / `already-reverted` only after the host is observed clean (an interface that cannot
be inspected is refused, not assumed gone) and says plainly when it is only partly done. With
live authority a restart finishes an interrupted revert; this is covered by in-memory tests, and
the namespace E2E kills the daemon only after a revert has completed. `resume` only clears the
operator hold; it needs the same access as every control-socket call (the socket is `0600`).

## Removing the package

`apt remove` stops the daemon but does **not** undo a live gateway: its interface and routes stay
on the host and the record stays in `/var/lib/irp`. Run `irp gateway revert <id>` first (the
package warns if it sees a committed gateway).

## Upgrade

`apt install ./irp-daemon_<newer>.deb` keeps `/etc/irp/irp.env`, `/etc/credstore/*` and
`/var/lib/irp`. The gateway is re-established or recovered from its persisted transaction record
on start. The daemon is restarted by the upgrade only if it was running **and the installed
(old) package already carries this behaviour**; the first upgrade from an earlier build leaves it
stopped, so run `systemctl start irp-daemon` once afterwards.

## Evidence

Automated acceptance (`scripts/accept-linux-daemon-deb.sh`) defaults to a read-only preflight and
requires `--authorize-destructive` (or `IRP_ACCEPT_AUTHORIZE_DESTRUCTIVE=1`) before installing,
exercising or purging the package; it writes JSON evidence (baseline, events, post-run snapshot and
manager preservation). Its gateway checks run this procedure inside isolated network namespaces. It
never stops, disables or reconfigures NetworkManager or systemd-networkd. That is package-level
integration evidence; it is not physical hardware evidence (real uplinks, real internet gateway,
hardware NICs).
