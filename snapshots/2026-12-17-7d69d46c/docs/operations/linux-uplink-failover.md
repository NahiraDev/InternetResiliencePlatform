# Local uplink failover (Linux host default route)

Status: **developer preview**. Verified in disposable network namespaces only (see "Evidence"). Not
run on physical hardware, a real ISP pair or a soak.

## What it does

With two or more existing uplinks (for example Ethernet and a phone tether), IRP measures each
uplink on its own path. When the uplink the host is using stops reaching the probe target while the
link is still up, IRP moves the host's IPv4 default route to an uplink that still reaches it, checks
the result, and undoes the change if it cannot prove it. No VPS, tunnel or gateway is involved.

It adds no engine: the runtime decides, `PrivilegedMutationBoundary` authorizes, the routing engine
plans, and `LinuxRouteExecutor` mutates with its journal, rollback and restart recovery.

## Configuration

Off by default. Every input is explicit; a wrong value is reported as a configuration error and the
feature stays off.

| Variable                                | Meaning                                                                                                            |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `IRP_UPLINK_FAILOVER_ENABLED`           | `1` to enable                                                                                                      |
| `IRP_UPLINK_FAILOVER_INTERFACES`        | At least two interface names, comma separated, preferred first. The order only breaks ties between working uplinks |
| `IRP_UPLINK_FAILOVER_PROBE_HOST`        | IPv4 literal reached through each uplink in turn (no host names: no DNS)                                           |
| `IRP_UPLINK_FAILOVER_PROBE_PORT`        | TCP port on that host                                                                                              |
| `IRP_UPLINK_FAILOVER_PROBE_TIMEOUT_MS`  | Optional, default 900 (short enough to finish inside the 1 s detection loop)                                       |
| `IRP_UPLINK_FAILOVER_FAILURE_THRESHOLD` | Optional, consecutive failed probes before an uplink counts as down, default 2                                     |
| `IRP_UPLINK_FAILOVER_RESERVED_METRIC`   | Optional, default 10                                                                                               |
| `IRP_UPLINK_FAILBACK_ENABLED`           | Optional; must be `1` to enable controlled failback (off by default)                                               |
| `IRP_UPLINK_FAILBACK_SUCCESS_THRESHOLD` | Optional; consecutive successful probes on the preferred uplink, default 3 (range 2–10)                            |
| `IRP_UPLINK_FAILBACK_MIN_DWELL_MS`      | Optional; minimum time on the current IRP-owned route before failback, default 120000 ms (range 0–86400000)        |

Mutations also need the usual live-mutation settings (`IRP_RUNTIME_MODE=live`,
`IRP_ENABLE_LIVE_ROUTE_MUTATION=true`, `CAP_NET_ADMIN`). Without them the cycle is simulated and the
host is not changed. It cannot be combined with gateway selection (`IRP_GATEWAY_SELECTION_ENABLED`):
both manage routes, and enabling both is a configuration error.

## How it behaves

- **Measurement.** A fixed `perl` program (`perl-base`, present on Debian) opens a TCP connection with
  `SO_BINDTODEVICE`, so each uplink is judged through its own interface whatever the default route is.
  IPv4 only. A probe that cannot run says nothing about the uplink. One failed probe is not enough.
- **Trigger.** Only while the uplink in use is down does the observation name the default route as a
  destination, which asks the routing engine for a change. A healthy cycle plans nothing.
- **The change.** IRP owns exactly one IPv4 default route in the main table, at the reserved metric
  (default 10, below ordinary uplink metrics) and tagged `proto 250`. `ip route replace` on that
  key swaps the uplink in one step. Existing default routes are never edited or deleted.
- **Verification.** After the change the probe target must be reachable through the host's own
  routing, not through a bound interface. Otherwise the change is rolled back and the kernel is
  returned to its previous state.
- **Restart.** The route stays; a restart adopts it. A change that was applied but not verified when
  the process died is rolled back at startup from the journal.
- **Controlled failback (opt-in).** By default a recovered preferred uplink does not take the route
  back. When explicitly enabled, IRP waits for the configured number of consecutive successful
  interface-bound probes and the minimum dwell period on the current IRP-owned route. The existing
  RoutingEngine then rejects only the other IRP-owned uplink candidates for that default-route
  decision; ResilienceRuntime applies, verifies and journals the return transition. A foreign route
  is never taken over, and failback is inactive unless the current default route is IRP-owned.
  Remove the owned route with `ip route del default metric 10 proto 250`.
- **Foreign routes.** If someone else's default route already sits at or below the reserved metric, IRP
  changes nothing and reports why in `GET /v1/health` (`uplinkFailover.blocker`). A route IRP did not
  install is never overwritten, even at the exact key.
- **Link down.** When an interface loses its link the kernel removes its routes and already moves
  traffic to the other uplink, so IRP does nothing.
- **Status.** `GET /v1/health` reports `uplinkFailover`: per-uplink reachability, the uplink in use,
  the owned route and any blocker.

## Evidence

Daemon scenarios in `apps/daemon/src/gateway-e2e.test.ts` (block "daemon uplink failover"), run in an
empty network namespace and listed in `infra/ci/gateway-e2e-required.json`: failover on upstream loss
with the link up, optional controlled failback after recovery, rollback when the new path cannot be
verified, default no-failback crash recovery, a change applied but not verified when the process died,
a foreign route at the reserved metric, and a link-down no-op. The interface-bound probe is checked against real namespaces by
`packages/linux-client/src/linux-destination-probe.bound.integration.test.ts`.

## Limits

IPv4 only; one `main`-table default route; failback is opt-in and IPv4-only; no policy routing,
per-destination routing, DNS, tunnel, gateway or MPTCP; the probe target is one TCP service chosen by
the operator, and a
target that is down for every uplink causes no change. No evidence yet from physical uplinks, a
tethered phone, a hot-plugged interface, a network manager that rewrites routes, or a soak.
Per-uplink DNS and captive portals are not considered.
