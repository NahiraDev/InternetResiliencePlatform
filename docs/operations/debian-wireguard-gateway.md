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
| `irp-daemon.service` | `irp` (not root) | `CAP_NET_ADMIN` only, `NoNewPrivileges`, `ProtectSystem=strict` |
| Private key | file owned by root, `0600`, in `/etc/credstore/` | delivered by systemd into a private ramfs (`$CREDENTIALS_DIRECTORY`); the `irp` user never reads `/etc/credstore` |
| `/etc/irp/irp.env` | `root:irp 0640` | operator config, no secrets; **never overwritten on upgrade** |

The private key is never placed in the environment, on a command line, in logs, or in reports.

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
and something is wrong, the daemon logs one error per problem, keeps running without mutating
the host, and `irp gateway status` lists them.

| Diagnostic code | Meaning / fix |
|---|---|
| `invalid-configuration` | an `IRP_WIREGUARD_*` value is malformed or missing; the message names the variable |
| `credentials-directory-missing` | the unit did not hand over credentials (old systemd, unit overridden) |
| `credential-unavailable` | no `/etc/credstore/irp-wireguard-key`, wrong mode (must not be group/other accessible), larger than 128 bytes, or not a valid key |
| `tool-missing` | `wg` or `ip` not installed |
| `capability-missing` | the process lacks `CAP_NET_ADMIN` (unit overridden) |
| `wireguard-unavailable` | the host can create no WireGuard interface (module missing) |
| `not-live` (warning) | gateway configured but runtime is not in live mode, so nothing will be applied |

## Operating

```sh
irp gateway status                    # records, kernel-verified state, held gateways, provisioning
irp gateway revert <id> --revision <updatedAt>   # remove a committed gateway (idempotent)
irp gateway resume <id>               # allow a held gateway to be used again
```

Revert refuses an unknown, stale or ambiguous id/revision and never touches an interface or
route IRP does not own. It reports success only after the host is observed clean, and says so
plainly when it is only partly done. A restart finishes an interrupted revert.

## Upgrade

`apt install ./irp-daemon_<newer>.deb` keeps `/etc/irp/irp.env`, `/etc/credstore/*` and
`/var/lib/irp`. The gateway is re-established or recovered from its persisted transaction record
on start.

## Evidence

Automated acceptance (`scripts/accept-linux-daemon-deb.sh`) exercises this procedure inside
isolated network namespaces. That is package-level integration evidence; it is not physical
hardware evidence (real uplinks, real internet gateway, hardware NICs).
