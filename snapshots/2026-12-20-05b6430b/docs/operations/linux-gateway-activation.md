# Linux gateway activation runbook (single device)

How to take one Linux workstation from the packaged safe-mode install to a
verified tunnel through an enrolled WireGuard gateway — with read-only
preflight, explicit go/no-go gates, and a tested rollback. Enrollment format:
[Linux gateway enrollment](linux-gateway-enrollment.md). Nothing in this
runbook changes host networking until the marked **LIVE** step, which requires
both live opt-ins in `/etc/irp/irp.env`. Direct Mode (`irp enable --direct`)
is a different capability (physical uplinks only) and is **not** a substitute
for this procedure.

## GO/NO-GO gates

| #   | Gate                   | Check (read-only unless noted)                                                                                                                | GO condition                                                                         |
| --- | ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| G0  | Daemon healthy         | `irp doctor`, `systemctl is-active irp-daemon`                                                                                                | healthy, safe mode                                                                   |
| G1  | Gateway server exists  | Server-side test below (from the gateway host)                                                                                                | WG peer up; gateway reaches the destination itself                                   |
| G2  | Client key provisioned | `irp-provision-wireguard-key` (writes `/etc/credstore/…`, prints public key)                                                                  | credential file exists, `0600 root:root`                                             |
| G3  | Enrollment file valid  | `irp gateway validate` after safe-mode restart (step 3)                                                                                       | `configured: true`, no `configurationErrors`, no `enrollmentError`                   |
| G4  | Endpoint reachable     | `irp gateway list` + journal probe lines                                                                                                      | gateway `trusted`, `active`; ICMP latency/loss measured or route-only fallback noted |
| G5  | Live authorization     | `IRP_RUNTIME_MODE=live` **and** `IRP_ENABLE_LIVE_ROUTE_MUTATION=true` in env; `irp doctor` authorization evidence (`capNetAdmin`, `ipBinary`) | both lines set deliberately by the operator                                          |
| G6  | Tunnel verified        | `irp gateway list` → `operational: true`; `ip route get <destination>` → `dev irpwg0`; `curl https://<destination-host>` succeeds             | all three, plus handshake in `wg show`                                               |

Any gate failing = NO-GO: fix that gate, do not skip ahead.

## Step 0 — Server side (gateway host, separate machine)

The gateway is an ordinary WireGuard host (any Linux box/server/VPS with real
international egress). IRP does not manage it. It must:

1. Have a public reachable UDP endpoint (`endpointHost:endpointPort`).
2. Accept the client's tunnel address and forward/NAT to the Internet:

```ini
# /etc/wireguard/wg0.conf (server)
[Interface]
Address = 10.90.0.1/32
ListenPort = 51820
PrivateKey = <server private key>
PostUp = sysctl -w net.ipv4.ip_forward=1; nft add rule inet filter forward iifname %i accept; nft add rule inet nat postrouting oifname eth0 masquerade

[Peer]
# one per authorized IRP client
PublicKey = <client public key from irp-provision-wireguard-key>
AllowedIPs = 10.90.0.2/32
```

3. Prove its own egress first: from the gateway host,
   `curl -I https://<destination>` must succeed **before** any client work.
   A WireGuard handshake proves nothing about egress.

## Step 1 — Client key (this workstation)

```bash
sudo irp-provision-wireguard-key --generate   # prints the PUBLIC key; register it on the server peer
sudo irp-provision-wireguard-key --name gw-other-key --generate --force   # only for per-gateway keys (see below)
```

Credential-import constraint (read before choosing per-gateway keys): the
packaged unit imports credential **`irp-wireguard-key`** by default. The
simple supported convention is **one client keypair for all enrolled
gateways** (each gateway peer allows the same client public key; revoke a
gateway by removing its peer entry server-side or its enrollment entry
client-side). For distinct per-gateway keys, add systemd drop-ins:

```bash
sudo mkdir -p /etc/systemd/system/irp-daemon.service.d
printf '[Service]\nImportCredential=gw-other-key\n' | sudo tee /etc/systemd/system/irp-daemon.service.d/gateways.conf
sudo systemctl daemon-reload
```

## Step 2 — Enrollment file (this workstation, no live change yet)

```bash
sudo cp /etc/irp/gateways.json.example /etc/irp/gateways.json
sudoedit /etc/irp/gateways.json   # fill: endpointHost/Port, peerPublicKey (server's), underlaySourceId, allowedIPs containing the destination
sudo chown root:irp /etc/irp/gateways.json && sudo chmod 0640 /etc/irp/gateways.json
```

Discover your underlay source id from the daemon log line
`connectivitySources` (`journalctl -u irp-daemon | grep connectivitySources`),
e.g. `linux-host:wlp0s20f3`. Rules that bite in practice:

- `IRP_GATEWAY_DESTINATION_HOST` (step 3) must be an IP literal **inside**
  `allowedIPs`, otherwise the tunnel cannot carry it.
- `credentialRef` must match an imported credential name (step 1).
- `trusted: true` + `enabled: true` are both required to be selectable;
  enrollment alone never grants trust.

## Step 3 — Safe-mode preflight (still no host changes)

Add **only** these lines to `/etc/irp/irp.env` (leave mode `safe`):

```ini
IRP_GATEWAY_SELECTION_ENABLED=1
IRP_GATEWAY_ENROLLMENT_FILE=/etc/irp/gateways.json
IRP_GATEWAY_DESTINATION_HOST=<destination IPv4 literal>
IRP_GATEWAY_DESTINATION_PORT=443
```

```bash
sudo systemctl restart irp-daemon
irp gateway validate   # expect valid: true (or read `missing` — it names each prerequisite)
irp gateway list       # expect the gateway: trust=trusted, lifecycle=active
irp doctor             # gateway findings must be absent or info-level operational
```

In safe mode the daemon may compute selection but executes nothing. Fix every
validate error here before going live.

## Step 4 — LIVE activation (explicit operator decision)

```ini
IRP_RUNTIME_MODE=live
IRP_ENABLE_LIVE_ROUTE_MUTATION=true
```

```bash
sudo systemctl restart irp-daemon
journalctl -u irp-daemon -f   # watch probe → select → establish → verify
irp gateway list              # G6: operational must become true
ip route get <destination>    # must show dev irpwg0 (source = client tunnel address)
curl -I https://<destination-host>
```

If G6 does not pass, the plane rolls back by itself (route + tunnel removed
and proven) and selection retries next cycle. Do not hand-edit routes.

## Rollback and recovery

```bash
irp gateway status                       # identify committed gateway + revision
sudo irp gateway revert <gatewayId>      # removes tunnel+routes, verifies clean, holds selection
# then remove the two live lines (and gateway lines if retiring IRP gateways entirely)
sudo systemctl restart irp-daemon        # back to safe
ip route get <destination>               # must show the physical interface again
```

- **Stopping the daemon does not remove a committed gateway** (survives
  restart by design and is re-adopted). Always revert first; never delete the
  interface/routes by hand.
- Daemon crash/SIGKILL/reboot: the durable transaction record is reconciled at
  startup (adopt if still trusted+configured, otherwise reverted) — check
  `startupRecovery` in `irp gateway status` after any unexpected restart.
- Revoke a gateway permanently: remove its enrollment entry (or set
  `enabled: false` to pause) and restart; next synchronize revokes it.
