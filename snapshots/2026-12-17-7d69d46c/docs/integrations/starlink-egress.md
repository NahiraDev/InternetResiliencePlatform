# Starlink External Egress Integration

IRP supports Starlink as an optional external egress source without requiring a local Starlink Dish on the client.

The repository catalog in `@irp/gateway-registry` records upstream Starlink gateway projects and services. The adapter in `@irp/connectivity/starlink-gateway` currently exposes only probe evidence; it does not register a usable route, establish a tunnel or participate in source selection/failover.

## Runtime capability boundary

`ExternalStarlinkGatewayProvider` is a probe-only observer. A healthy TCP/provider probe means only that the configured endpoint answered; it does not establish a tunnel or prove that host traffic can egress through it. The adapter therefore advertises only `monitor` and `health-check`, reports healthy profiles as `available` (not `active`), and rejects `connect`/`activate` until a separate tunnel runtime owns and verifies the lifecycle.

This adapter is not a real provider integration by itself. A real gateway endpoint, credential reference, authorization/terms evidence, tunnel establishment, route application and destination verification are still required before it can become a usable egress path.

## Important operational rule

IRP does **not** invent, embed, or distribute public Starlink proxy/VPN credentials. The catalog contains upstream references and capabilities only. A live gateway endpoint must be supplied by the operator through the deployment's configuration/secret-management layer.

This distinction is intentional:

- Self-hosted projects require a Starlink-connected node controlled by the operator.
- Managed services may expose their own service access, subject to their current terms and availability.
- Example/public IP addresses shown by upstream documentation are never treated as reusable IRP endpoints.
- Credentials and private connection strings are never committed to the repository.

## Catalogued upstream resources

- `starlink-reverse-egress` — Reverse WireGuard egress architecture.
- `javidnet` — LEAF/HOP/GATEWAY mesh with SOCKS5 client support.
- `javid-mask` — Xray/VLESS/VMess/Reality and WireGuard/VPS gateway patterns.
- `getastatic` — Managed public IPv4 over WireGuard for Starlink CGNAT.
- `egret` — Managed public IPv4 over WireGuard for Starlink/CGNAT links.
- `nasnet-connect` — Starlink/MikroTik networking and VPN gateway project.
- `starlinux-pi-starlink` — Raspberry Pi/OpenWRT Starlink gateway pattern.
- `gbrandt-pi-starlink` — Self-hosted Raspberry Pi Starlink VPN pattern.
- `raspberry-gateway` — Raspberry/Xray/SOCKS5 gateway pattern.
- `realink-setalink` — Managed service advertised as Starlink-powered.

## Runtime flow

```text
Configured external endpoint
        |
        v
ExternalStarlinkGatewayProvider
        |
        +--> endpoint health probe
        +--> available / degraded / unavailable evidence
        |
        +--> NO activation capability
        +--> NO tunnel / route / egress ownership
```

The adapter intentionally remains probe-only. It advertises only `monitor` and `health-check`, reports healthy probes as `available` (not `active`), and rejects `connect`/`activate`. A separate authorized tunnel/runtime integration must establish the tunnel, apply and verify a route, and prove an external destination before the gateway can be considered a usable egress path.

## Example profile

```ts
const profile = {
  id: 'my-starlink-egress',
  name: 'My Starlink Egress',
  source: 'starlink-reverse-egress',
  protocol: 'wireguard',
  endpoint: 'gateway.example:443',
};
```

The endpoint above is illustrative only. Real deployments must provide their own reachable endpoint and credentials through secure runtime configuration.

## Security boundary

The Starlink catalog is metadata. It is not an endpoint database. The decision engine may select a Starlink-backed source only after normal IRP health, trust, policy, and verification checks succeed.
