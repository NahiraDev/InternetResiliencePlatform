# Running the IRP daemon on Linux

The daemon (`apps/daemon`) hosts `ResilienceRuntime`, the single production authority for network
mutation. The `irp` CLI is a client of that running daemon: it never builds its own runtime.

## Install

Requirements: Linux (Debian 13 is the release-critical gate), Node.js >= 24, pnpm (for source builds), iproute2 (`ip`). Live DNS switching additionally needs a running `systemd-resolved` (`resolvectl` and its runtime socket `/run/systemd/resolve/io.systemd.Resolve`), the running system D-Bus socket (`/run/dbus/system_bus_socket`), `polkitd`, and the root-owned IRP Polkit rule installed by the Debian package or source installer.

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

| `IRP_RUNTIME_MODE` | Behaviour                                                                                                                        |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| `safe` (default)   | Observes the host, decides, records decisions and incidents. Never changes routes or DNS.                                        |
| `simulation`       | Same, decisions marked simulated.                                                                                                |
| `live`             | May apply route/DNS changes. Refused at startup unless `IRP_ENABLE_LIVE_ROUTE_MUTATION=true` is also set. Needs `CAP_NET_ADMIN`. |

`IRP_RUNTIME_ENABLED=1` starts the periodic 30 s cycle; otherwise cycles run when requested.
Live mode can never be requested over the control socket or from a cycle request. The one
operator activation that persists live configuration is the explicit host-local action
`sudo irp enable --direct` (Direct Mode): read-only preflight, verbatim `irp.env` backup,
managed-keys-only write, service enable/restart, daemon-health verification
(`healthy`/`degraded`/`blocked`/`no-upstream`). `sudo irp disable --direct` restores the
pre-activation values. Direct Mode manages only the host's existing physical uplinks — no
VPN/proxy/tunnel/gateway/provider is involved or required. With two independent uplinks in a
family and that family's failover probe configured (IPv4 and/or IPv6), a dedicated 1 s
interface-bound probe loop wakes the scheduler on active-uplink loss instead of waiting for the
30 s cycle; with one uplink there is no failover capacity to claim. Existing TCP/UDP sessions do
not survive a default-route change.

## What the daemon is authorized to do

Trust is derived by the daemon itself, never supplied by a caller. It is the intersection of the
operator's request and facts probed from the host:

| Granted                    | Requires                                                                                            |
| -------------------------- | --------------------------------------------------------------------------------------------------- |
| `network.observe` (always) | nothing                                                                                             |
| route mutation             | Linux + CAP_NET_ADMIN + `ip` on PATH + dual live opt-in                                             |
| DNS write                  | root, or `User=irp` + packaged root-owned Polkit rule, plus `resolvectl`, the system D-Bus socket and the systemd-resolved runtime socket |

The Polkit rule grants only `org.freedesktop.resolve1.set-dns-servers` to the exact `irp` account. It does not grant DNS domains, DNSSEC, DNS-over-TLS, default-route changes, route mutation or other system administration. If the rule, `polkitd`, `resolvectl` or either socket is missing, the daemon withholds `dns.write` and reports the blocker. DNS snapshots are restored by resetting only that interface's DNS server list; the daemon does not use `resolvectl revert`, which would also clear unrelated per-link resolver settings. NetworkManager and systemd-networkd are never stopped, disabled or reconfigured; Direct Mode preflight reports active route managers as a note and IRP owns only its IRP-tagged routes.

## Tunnel and gateway settings

Off by default. Gateway execution needs `IRP_TUNNEL_ENABLED=1`, `IRP_GATEWAY_SELECTION_ENABLED=1`,
`IRP_GATEWAY_TRUSTED_SOURCE_IDS` (for example `linux-host:eth0`), `IRP_GATEWAY_DESTINATION_HOST` and
`IRP_GATEWAY_DESTINATION_PORT`, the tunnel settings `IRP_WIREGUARD_ENDPOINT_HOST`, `_ENDPOINT_PORT`,
`_PEER_PUBLIC_KEY`, `_CREDENTIAL_REF`, `_INTERFACE_NAME`, `_ADDRESS_CIDR`, `_ALLOWED_IPS`,
`_ROUTING_MODE=splitTunnel` (the default) and optionally `_KEEPALIVE_SECONDS`, `CREDENTIALS_DIRECTORY` holding the file
named by the credential reference, and `wireguard-tools` on the host. Changing the host also needs the
live settings below. The shipped package and unit do not provision any of this yet.

### Gateway capacity admission (optional)

Set `IRP_GATEWAY_CAPACITY_EVIDENCE_FILE` (absolute path, requires gateway selection) to make the canonical
gateway selection plane refuse any gateway that has no fresh capacity evidence. The file is written by a real
provider, partner or operator agent, never by IRP:

```json
{
  "schemaVersion": 1,
  "gateways": {
    "<gatewayId>": {
      "region": "...",
      "throughputClassMbps": 0,
      "quotaBytes": 0,
      "termsRef": "...",
      "trustScore": 0,
      "failureDomain": "...",
      "entitlementScope": "...",
      "evidenceRef": "...",
      "evidenceSource": "provider-reported",
      "validatedAt": "<ISO>",
      "expiresAt": "<ISO>"
    }
  }
}
```

The file must be a regular file of at most 256 KiB, owned by root or the daemon user and not writable by group or
others. Evidence older than `IRP_GATEWAY_CAPACITY_MAX_EVIDENCE_AGE_SECONDS` (default 300, range 1 to 86400,
requires the file) or past `expiresAt` stops admitting the gateway. A refused gateway is not reserved or
established, and `irp gateway status` shows each verdict under `selection.capacityAdmission`. Evidence whose own `expiresAt` has passed releases a gateway that is
already committed (see below); merely stale evidence, or a missing file, is reported but never tears a working
tunnel down. Without the file, behaviour is unchanged and status reports `enforced: false`. Admission does not verify
throughput.

#### Tenant entitlement, byte metering and release (optional)

Set `IRP_GATEWAY_ENTITLEMENT_FILE` (absolute path; requires the capacity evidence file and a daemon state directory)
to charge a gateway to a plan-issued tenant entitlement. IRP never creates or raises an entitlement; the plan owner
writes it, with the same ownership and permission rules as the evidence file:

```json
{
  "schemaVersion": 1,
  "gateways": {
    "<gatewayId>": {
      "entitlementId": "...",
      "tenantId": "...",
      "planId": "...",
      "scope": "<must equal the evidence entitlementScope>",
      "quotaBytes": 0,
      "usedBytes": 0,
      "expiresAt": "<ISO>",
      "renewal": { "autoRenew": false },
      "status": "active"
    }
  }
}
```

- Before any capacity is reserved or the network changed, a gateway is refused unless its entitlement is `active`,
  unexpired, in the exact scope and has quota left. `quotaBytes: 0` means unlimited within scope.
- Usage is measured from the kernel's own byte counters of the tunnel interface (`ip -s -j link`, received plus
  sent) starting from a baseline read before traffic is routed. A tunnel that cannot be metered is not established.
  Quota left is `quotaBytes - usedBytes (issuer) - bytes this host measured`; the issuer's `usedBytes` is trusted and
  the local ledger is added on top, so an issuer that also counts this host's traffic over-counts (fails closed).
- Measured bytes are kept in `gateway-usage.json` in the state directory (local file, owner-only, atomic writes,
  idempotent per sample, usable without any database). A counter that goes backwards (interface recreated) is a
  reset, not usage; bytes during that gap are not observed and not guessed. An unreadable ledger refuses admission.
- On each runtime cycle the plane samples the counters. If the entitlement is revoked, expired or used up, or the
  evidence passes its `expiresAt`, the gateway is released through the plane's normal teardown path (final sample,
  tunnel and route removed, reservation released), the removal is observed on the host and reported as
  `lastEnforcement` in `irp gateway status`, and the runtime may then select another admitted gateway. A transient
  counter read failure is reported under `usage.lastError` and does not tear a working tunnel down.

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

## Capacity sessions

Autonomous capacity-provisioning sessions are visible and operable through the same control socket:

```bash
sudo irp capacity status     # GET /v1/capacity
sudo irp capacity list       # GET /v1/capacity/sessions (safe summaries only)
sudo irp capacity show <id>  # GET /v1/capacity/sessions/<id>
sudo irp capacity release <id>  # POST /v1/capacity/release
sudo irp capacity rollback <id> # POST /v1/capacity/rollback
sudo irp capacity recover       # POST /v1/capacity/recovery
```

```bash
sudo irp capacity provision <tenantId> <planId> --throughput <mbps> --days <days> [--region <region>] [--destination <prefix>]
```

Reads work in any mode. `provision`, `release`, `rollback` and `recover` are refused with HTTP 409 while the daemon is not running, with HTTP 403 while it is running but not live-authorized, and with HTTP 409 while another provisioning/release/rollback/recovery operation is already operating on the same session. `provision` enters only through `ResilienceRuntime.provisionCapacity`'s privileged-boundary transaction (never a direct socket-to-service call), after fresh gateway evidence is stamped onto the registry and issuer entitlement records are replicated from `IRP_GATEWAY_ENTITLEMENT_FILE`; it fails closed without a matching issued entitlement, authorized evidence, fleet capacity and a configured tunnel plane. `release` stops metering and frees the provider allocation but deliberately leaves the tunnel and route in place; `rollback` removes the route (before the tunnel), tears the tunnel down and verifies the cleanup, and never re-releases a provider resource that a prior release already confirmed released. Session summaries never include credentials, raw tunnel configuration or fencing tokens. With no real authorized capacity source (#463) these commands report zero sessions.

## Safety

- All live mutations go only through `PrivilegedMutationBoundary` (apply → verify → rollback → verifyRollback).
- Control plane rejects live cycle requests; mode is fixed by daemon configuration.
- There is no second control plane.
- This release is **not production-certified**.
