# Local uplink failover (Linux host default route)

Status: **developer preview**. IPv4 failover is verified in disposable network namespaces only
(see "Evidence"). IPv6 failover is implemented and wired through the same runtime path, with unit
and wiring tests only. Neither family has run on physical hardware, a real ISP pair or a soak.

## What it does

With two or more existing uplinks (for example Ethernet and a phone tether), IRP measures each
uplink on its own path. When the uplink the host is using stops reaching the probe target while the
link is still up, IRP moves the host's IPv4 and/or IPv6 default route to an uplink that still
reaches it, checks the result, and undoes the change if it cannot prove it. No VPS, tunnel or
gateway is involved. IPv4 and IPv6 failover are independent: either can be enabled alone, or both
together.

It adds no engine: the runtime decides, `PrivilegedMutationBoundary` authorizes, the routing engine
plans, and `LinuxRouteExecutor` mutates with its journal, rollback and restart recovery.

## Configuration

Off by default. Every input is explicit; a wrong value is reported as a configuration error and
the affected feature stays off. IPv4 and IPv6 have separate enable switches and settings.

### IPv4

| Variable                                | Meaning                                                                                                            |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `IRP_UPLINK_FAILOVER_ENABLED`           | `1` to enable                                                                                                      |
| `IRP_UPLINK_FAILOVER_INTERFACES`        | At least two interface names, comma separated, preferred first. The order only breaks ties between working uplinks |
| `IRP_UPLINK_FAILOVER_PROBE_HOST`        | IPv4 literal reached through each uplink in turn (no host names: no DNS)                                           |
| `IRP_UPLINK_FAILOVER_PROBE_PORT`        | TCP port on that host                                                                                              |
| `IRP_UPLINK_FAILOVER_PROBE_TIMEOUT_MS`  | Optional, default 900 (short enough to finish inside the 1 s detection loop)                                       |
| `IRP_UPLINK_FAILOVER_FAILURE_THRESHOLD` | Optional, consecutive failed probes before an uplink counts as down, default 2                                     |
| `IRP_UPLINK_FAILOVER_RESERVED_METRIC`   | Optional, default 10                                                                                               |
| `IRP_UPLINK_FAILBACK_ENABLED`           | Optional; must be `1` to enable controlled IPv4 failback (off by default)                                          |
| `IRP_UPLINK_FAILBACK_SUCCESS_THRESHOLD` | Optional; consecutive successful probes on the preferred uplink, default 3 (range 2–10)                            |
| `IRP_UPLINK_FAILBACK_MIN_DWELL_MS`      | Optional; minimum time on the current IRP-owned route before failback, default 120000 ms (range 0–86400000)        |

### IPv6

| Variable                                     | Meaning                                                                                                            |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `IRP_UPLINK_FAILOVER_IPV6_ENABLED`           | `1` to enable                                                                                                      |
| `IRP_UPLINK_FAILOVER_IPV6_INTERFACES`        | At least two interface names, comma separated, preferred first. The order only breaks ties between working uplinks |
| `IRP_UPLINK_FAILOVER_IPV6_PROBE_HOST`        | IPv6 literal reached through each uplink in turn (no host names: no DNS)                                           |
| `IRP_UPLINK_FAILOVER_IPV6_PROBE_PORT`        | TCP port on that host                                                                                              |
| `IRP_UPLINK_FAILOVER_IPV6_PROBE_TIMEOUT_MS`  | Optional, default 900 (short enough to finish inside the 1 s detection loop)                                       |
| `IRP_UPLINK_FAILOVER_IPV6_FAILURE_THRESHOLD` | Optional, consecutive failed probes before an uplink counts as down, default 2                                     |
| `IRP_UPLINK_FAILOVER_IPV6_RESERVED_METRIC`   | Optional, default 60                                                                                               |
| `IRP_UPLINK_FAILBACK_IPV6_ENABLED`           | Optional; must be `1` to enable controlled IPv6 failback (off by default)                                          |
| `IRP_UPLINK_FAILBACK_IPV6_SUCCESS_THRESHOLD` | Optional; consecutive successful probes on the preferred uplink, default 3 (range 2–10)                            |
| `IRP_UPLINK_FAILBACK_IPV6_MIN_DWELL_MS`      | Optional; minimum time on the current IRP-owned route before failback, default 120000 ms (range 0–86400000)        |

Mutations also need the usual live-mutation settings (`IRP_RUNTIME_MODE=live`,
`IRP_ENABLE_LIVE_ROUTE_MUTATION=true`, `CAP_NET_ADMIN`). Without them the cycle is simulated and the
host is not changed. Neither family can be combined with gateway selection
(`IRP_GATEWAY_SELECTION_ENABLED`): both manage routes, and enabling them together is a configuration
error. Enabling IPv4 and IPv6 failover together is supported.

## How it behaves

- **Measurement.** A fixed `perl` program (`perl-base`, present on Debian) opens a TCP connection
  with `SO_BINDTODEVICE`, so each uplink is judged through its own interface whatever the default
  route is. IPv4 and IPv6 probe literals are both supported; each family uses its own configured
  interfaces, target and port. A probe that cannot run says nothing about the uplink. One failed
  probe is not enough.
- **Trigger.** Only while the active uplink for a family is down does that family's observation name
  its default route (`0.0.0.0/0` or `::/0`) as a destination, which asks the routing engine for a
  change. A healthy cycle plans nothing. Each configured family starts a 1-second interface-bound
  probe loop that wakes the scheduler when the active uplink fails; all mutations still go through
  the runtime and the canonical transaction path.
- **The change.** IRP owns exactly one IPv4 default route in the main table, at the reserved metric
  (default 10, below ordinary uplink metrics) and tagged `proto 250`. Independently, it owns exactly
  one IPv6 default route in the main table, at the reserved metric (default 60) and tagged
  `proto 251`. `ip route replace` / `ip -6 route replace` on that key swaps the uplink in one step.
  Existing default routes are never edited or deleted. The two families manage separate routes and
  the routing engine keeps them on matching-family destinations.
- **Verification.** After a change, IRP reads the current default routes for that family and probes
  the target again through the family's active uplink (bound to that interface), so a route change
  that failed to install the intended path cannot appear verified through the old uplink. If the
  target is not reachable, the change is rolled back and the kernel is returned to its previous
  state.
- **Restart.** The route stays; a restart adopts it. A change that was applied but not verified when
  the process died is rolled back at startup from the journal.
- **Controlled failback (opt-in per family).** By default a recovered preferred uplink does not take
  the route back. When explicitly enabled for a family, IRP waits for the configured number of
  consecutive successful interface-bound probes and the minimum dwell period on the current
  IRP-owned route. The existing RoutingEngine then rejects only the other IRP-owned uplink
  candidates for that default-route decision; ResilienceRuntime applies, verifies and journals the
  return transition. A foreign route is never taken over, and failback is inactive unless the
  current default route for that family is IRP-owned. Remove the owned routes with
  `ip route del default metric 10 proto 250` and `ip -6 route del default metric 60 proto 251`
  (adjust if a custom reserved metric was configured).
- **Foreign routes.** If someone else's default route for a family already sits at or below that
  family's reserved metric, IRP changes nothing for that family and reports why in `GET /v1/health`
  (`uplinkFailover.blocker` or `uplinkFailoverIPv6.blocker`). A route IRP did not install is never
  overwritten, even at the exact key.
- **Host route managers.** IRP never stops, disables or reconfigures NetworkManager or
  systemd-networkd. Direct Mode preflight reports active route managers as a note, and IRP owns only
  its tagged default routes; foreign routes are never taken over. Physical-host interaction with a
  route manager remains unverified.
- **Link down.** When an interface loses its link the kernel removes its routes and already moves
  traffic to the other uplink, so IRP does nothing.
- **Status.** `GET /v1/health` reports `uplinkFailover` and `uplinkFailoverIPv6` separately. Each is
  `{ "configured": false }` when off, or reports per-uplink reachability, the active uplink, the
  owned route, any blocker, reserved metric, kernel protocol and failback state when configured.

## Evidence

IPv4 daemon scenarios in `apps/daemon/src/gateway-e2e.test.ts` (block "daemon uplink failover"), run
in an empty network namespace and listed in `infra/ci/gateway-e2e-required.json`: failover on
upstream loss with the link up, optional controlled failback after recovery, rollback when the new
path cannot be verified, default no-failback crash recovery, a change applied but not verified when
the process died, a foreign route at the reserved metric, and a link-down no-op. The interface-bound
probe is checked against real namespaces by
`packages/linux-client/src/linux-destination-probe.bound.integration.test.ts`.

Route-manager preservation is covered by `apps/cli/src/direct-mode.test.ts` (active managers are
reported as a note and only read-only `systemctl is-active` probes run), `packages/linux-client/src/linux-mptcp-management.test.ts`
(MPTCP mutations are refused when NetworkManager owns endpoints, with no `nmcli`/`systemctl`/`service`
calls), and the package acceptance evidence records NetworkManager/systemd-networkd before/after
state without stopping or reconfiguring them.

IPv6 is covered by unit and wiring tests only: `packages/linux-client/src/linux-uplink-failover-ipv6.test.ts`
(failover, failback, verification, route ownership), `linux-uplink-failover.test.ts` (environment
validation for both families), `linux-production-runtime.test.ts` and `apps/daemon/src/index.test.ts`
(runtime/daemon wiring and health), `apps/cli/src/direct-mode.test.ts` and `apps/cli/src/index.test.ts`
(Direct Mode and CLI flags), and `linux-host-detection.test.ts` (IPv6 addresses and default routes).
There is no IPv6 namespace E2E, packaged soak or physical-hardware evidence yet.

## Limits

IPv4 and IPv6 default routes in the `main` table only; failback is opt-in per family; no policy
routing, per-destination routing, DNS, tunnel, gateway or MPTCP; the probe target is one TCP service
chosen by the operator, and a target that is down for every uplink causes no change. IPv6 failover
has not been verified in a network namespace or on physical hardware. There is no evidence yet from
physical uplinks, a tethered phone, a hot-plugged interface, a network manager that rewrites routes,
or a soak. Per-uplink DNS and captive portals are not considered.
