import { describe, expect, it } from 'vitest';
import type { TcpProbeResult } from './linux-destination-probe.js';
import {
  IPV6_FAILOVER_PROBE_TIMEOUT_MS,
  IPV6_UPLINK_PROBE_INTERVAL_MS,
  IPV6_UPLINK_RESERVED_METRIC,
  IPV6_UPLINK_KERNEL_PROTOCOL,
  LinuxUplinkFailoverIPv6,
} from './linux-uplink-failover-ipv6.js';

type IPv6Route = { dev: string; gateway: string; metric: number; protocol?: string };
const native: IPv6Route[] = [
  { dev: 'eth0', gateway: '2001:db8:1::1', metric: 100 },
  { dev: 'eth1', gateway: '2001:db8:2::1', metric: 200 },
];

function build(opts: {
  routes?: () => IPv6Route[];
  results?: Record<string, () => TcpProbeResult['outcome']>;
  threshold?: number;
  failback?: { successThreshold: number; minDwellMs: number };
}) {
  const results = opts.results ?? {};
  const probedInterfaces: string[] = [];
  let clock = 1_000_000;
  const failover = new LinuxUplinkFailoverIPv6({
    uplinks: ['eth0', 'eth1'],
    probeHost: '2001:db8::10',
    probePort: 443,
    ...(opts.threshold ? { failureThreshold: opts.threshold } : {}),
    ...(opts.failback ? { failback: opts.failback } : {}),
    now: () => clock,
    probe: async (name) => {
      probedInterfaces.push(name);
      return {
        outcome: results[name]?.() ?? 'connected',
        latencyMs: 3,
        host: '2001:db8::10',
        port: 443,
      } as unknown as TcpProbeResult;
    },
    ipRunner: async () => ({ stdout: JSON.stringify(opts.routes?.() ?? native), exitCode: 0 }),
  });
  return { failover, tick: (ms: number) => (clock += ms), probedInterfaces };
}

describe('LinuxUplinkFailoverIPv6', () => {
  it('scopes its default probe timeout below the probe interval', () => {
    expect(IPV6_FAILOVER_PROBE_TIMEOUT_MS).toBe(900);
    expect(IPV6_FAILOVER_PROBE_TIMEOUT_MS).toBeLessThan(IPV6_UPLINK_PROBE_INTERVAL_MS);
  });

  it('needs two distinct, valid uplinks and an IPv6 probe target', () => {
    const base = { probeHost: '2001:db8::10', probePort: 443 };
    expect(() => new LinuxUplinkFailoverIPv6({ ...base, uplinks: ['eth0'] })).toThrow(RangeError);
    expect(() => new LinuxUplinkFailoverIPv6({ ...base, uplinks: ['eth0', 'eth0'] })).toThrow(
      RangeError,
    );
    expect(() => new LinuxUplinkFailoverIPv6({ ...base, uplinks: ['eth0', '-x'] })).toThrow(
      RangeError,
    );
    expect(
      () => new LinuxUplinkFailoverIPv6({ ...base, probeHost: 'example.com', uplinks: ['a', 'b'] }),
    ).toThrow(RangeError);
    expect(
      () =>
        new LinuxUplinkFailoverIPv6({ ...base, probeHost: '203.0.113.10', uplinks: ['a', 'b'] }),
    ).toThrow(RangeError);
    expect(
      () => new LinuxUplinkFailoverIPv6({ ...base, probeHost: '2001:db8::1', uplinks: ['a', 'b'] }),
    ).not.toThrow();
  });

  it('treats an IPv6 uplink as down only after consecutive failures, and recovers on one success', async () => {
    let eth0: TcpProbeResult['outcome'] = 'connected';
    const { failover } = build({ results: { eth0: () => eth0 } });
    await failover.measure();
    expect(failover.measurementFor('eth0')?.reachable).toBe(true);
    eth0 = 'timeout';
    await failover.measure();
    expect(failover.measurementFor('eth0')?.reachable).toBe(true); // one failure is not enough
    await failover.measure();
    expect(failover.measurementFor('eth0')?.reachable).toBe(false);
    eth0 = 'connected';
    await failover.measure();
    expect(failover.measurementFor('eth0')?.reachable).toBe(true);
  });

  it('distinguishes destination death from uplink death: refused resets failures, unreachable is inconclusive', async () => {
    let eth0: TcpProbeResult['outcome'] = 'timeout';
    const { failover } = build({ results: { eth0: () => eth0 } });
    await failover.measure();
    await failover.measure();
    expect(failover.measurementFor('eth0')?.reachable).toBe(false); // two timeouts: down

    eth0 = 'refused';
    await failover.measure();
    expect(failover.measurementFor('eth0')).toMatchObject({
      reachable: true,
      consecutiveSuccesses: 0,
    });

    eth0 = 'unreachable';
    await failover.measure();
    await failover.measure();
    await failover.measure();
    expect(failover.measurementFor('eth0')?.reachable).toBe(true);
  });

  it('never concludes anything from a probe that could not run', async () => {
    const { failover } = build({ results: { eth0: () => 'unavailable' } });
    await failover.measure();
    await failover.measure();
    await failover.measure();
    expect(failover.measurementFor('eth0')?.reachable).toBeUndefined();
  });

  it('does not offer an uplink whose probe becomes unavailable after a prior success', async () => {
    let eth0: TcpProbeResult['outcome'] = 'connected';
    const { failover, tick } = build({ results: { eth0: () => eth0 } });
    await failover.measure();
    expect(failover.measurementFor('eth0')?.reachable).toBe(true);

    eth0 = 'unavailable';
    tick(5_001);
    await failover.measure();

    expect(failover.measurementFor('eth0')?.reachable).toBeUndefined();
    const routes = await failover.routeProvider.discoverRoutes({} as never);
    expect(routes.some((route) => route.interfaceName === 'eth0')).toBe(false);
    expect(routes.some((route) => route.interfaceName === 'eth1')).toBe(true);
  });

  it('offers one tagged candidate per IPv6 uplink at the reserved metric, with the configured order as tie-break', async () => {
    const { failover } = build({});
    const routes = await failover.routeProvider.discoverRoutes({} as never);
    expect(routes.map((r) => r.id)).toEqual([
      'ipv6-uplink-default:00:eth0',
      'ipv6-uplink-default:01:eth1',
    ]);
    for (const route of routes) {
      expect(route).toMatchObject({
        prefix: 0,
        metric: IPV6_UPLINK_RESERVED_METRIC,
        family: 'ipv6',
      });
      expect(route.metadata).toMatchObject({ kernelProtocol: String(IPV6_UPLINK_KERNEL_PROTOCOL) });
    }
    expect(routes.map((r) => r.gateway)).toEqual(['2001:db8:1::1', '2001:db8:2::1']);
  });

  it('marks an IPv6 uplink that stopped reaching the target as unhealthy', async () => {
    const { failover } = build({ results: { eth0: () => 'timeout' } });
    await failover.measure();
    await failover.measure();
    const routes = await failover.routeProvider.discoverRoutes({} as never);
    expect(routes.find((r) => r.interfaceName === 'eth0')?.health?.status).toBe('unhealthy');
    expect(routes.find((r) => r.interfaceName === 'eth1')?.health?.status).toBe('healthy');
  });

  it('reports the kernel-preferred IPv6 uplink as the current route', async () => {
    const routes: IPv6Route[] = [
      ...native,
      {
        dev: 'eth1',
        gateway: '2001:db8:2::1',
        metric: IPV6_UPLINK_RESERVED_METRIC,
        protocol: '251',
      },
    ];
    const { failover } = build({ routes: () => routes });
    await failover.routeProvider.discoverRoutes({} as never);
    const current = await failover.routeProvider.currentRouteId!({
      kind: 'default',
      value: 'default',
      family: 'ipv6',
    });
    expect(current).toBe('ipv6-uplink-default:01:eth1');
    expect(failover.status().owned).toMatchObject({
      interfaceName: 'eth1',
      metric: IPV6_UPLINK_RESERVED_METRIC,
    });
  });

  it('refuses to manage the IPv6 default route while a foreign route holds the reserved metric', async () => {
    const routes: IPv6Route[] = [...native, { dev: 'eth1', gateway: '2001:db8:2::1', metric: 10 }];
    const { failover } = build({ routes: () => routes });
    expect(await failover.routeProvider.discoverRoutes({} as never)).toEqual([]);
    expect(failover.status().blocker).toContain('metric 60');
  });

  it('asks the planner for a route change only while the IPv6 uplink in use is down', async () => {
    let eth0: TcpProbeResult['outcome'] = 'connected';
    const { failover } = build({ results: { eth0: () => eth0 } });
    const ctx = { correlationId: 'c' } as never;
    await failover.routeProvider.discoverRoutes({} as never);
    const healthy = await failover.observationProvider.collect(ctx);
    expect(healthy.observations[0]).toMatchObject({
      metric: 'destination_egress_reachable_ipv6',
      value: true,
    });
    expect(healthy.observations[0]!.metadata).not.toHaveProperty('destination');
    eth0 = 'timeout';
    await failover.observationProvider.collect(ctx);
    const down = await failover.observationProvider.collect(ctx);
    expect(down.observations[0]).toMatchObject({
      value: false,
      metadata: { destination: '::/0', uplink: 'eth0' },
    });
  });

  it('binds default-route verification to the selected uplink instead of trusting another path', async () => {
    // eth0 is the active IPv6 default route but cannot reach the target. eth1 can, but a probe
    // left to the kernel's own route selection could pick the wrong path and falsely succeed.
    const { failover, probedInterfaces } = build({
      results: { eth0: () => 'timeout', eth1: () => 'connected' },
    });
    const outcome = await failover.verifyDefaultRoute({
      kind: 'default',
      value: 'default',
      family: 'ipv6',
    });
    expect(outcome?.status).toBe('failed');
    expect(probedInterfaces).toEqual(['eth0']);
  });

  it('verifies the new IPv6 uplink path after failover changes the default route', async () => {
    const eth0: TcpProbeResult['outcome'] = 'connected';
    let eth1: TcpProbeResult['outcome'] = 'connected';
    const routes: IPv6Route[] = [
      { dev: 'eth0', gateway: '2001:db8:1::1', metric: 100 },
      {
        dev: 'eth1',
        gateway: '2001:db8:2::1',
        metric: IPV6_UPLINK_RESERVED_METRIC,
        protocol: '251',
      },
    ];
    const currentRoutes = () => routes;
    const { failover, probedInterfaces } = build({
      routes: currentRoutes,
      results: { eth0: () => eth0, eth1: () => eth1 },
    });
    await failover.routeProvider.discoverRoutes({} as never);
    expect(failover.activeUplink()).toBe('eth1');
    probedInterfaces.length = 0;
    const outcome = await failover.verifyDefaultRoute({
      kind: 'default',
      value: 'default',
      family: 'ipv6',
    });
    expect(outcome?.status).toBe('reachable');
    expect(probedInterfaces).toEqual(['eth1']);

    eth1 = 'timeout';
    probedInterfaces.length = 0;
    const failed = await failover.verifyDefaultRoute({
      kind: 'default',
      value: 'default',
      family: 'ipv6',
    });
    expect(failed?.status).toBe('failed');
    expect(probedInterfaces).toEqual(['eth1']);
  });

  it('reports unknown when the selected uplink probe cannot run or route discovery fails', async () => {
    const { failover } = build({ results: { eth0: () => 'unavailable' } });
    const unavailable = await failover.verifyDefaultRoute({
      kind: 'default',
      value: 'default',
      family: 'ipv6',
    });
    expect(unavailable?.status).toBe('unknown');

    const failing = new LinuxUplinkFailoverIPv6({
      uplinks: ['eth0', 'eth1'],
      probeHost: '2001:db8::10',
      probePort: 443,
      ipRunner: async () => ({ stdout: '', exitCode: 1 }),
      probe: async () => ({ outcome: 'connected', latencyMs: 1, host: '2001:db8::10', port: 443 }),
    });
    const discoveryFailed = await failing.verifyDefaultRoute({
      kind: 'default',
      value: 'default',
      family: 'ipv6',
    });
    expect(discoveryFailed?.status).toBe('unknown');
  });

  it('does not verify through an unmanaged or non-IPv6 path', async () => {
    const { failover } = build({});
    expect(
      await failover.verifyDefaultRoute({ kind: 'default', value: 'default', family: 'ipv4' }),
    ).toBeUndefined();
    const routes: IPv6Route[] = [
      { dev: 'other0', gateway: '2001:db8:9::1', metric: 10 },
      { dev: 'eth1', gateway: '2001:db8:2::1', metric: 200 },
    ];
    const unmanaged = build({ routes: () => routes });
    const outcome = await unmanaged.failover.verifyDefaultRoute({
      kind: 'cidr',
      value: '::/0',
      family: 'ipv6',
    });
    expect(outcome?.status).toBe('failed');
  });

  it('excludes IPv6 default routes from general route discovery', async () => {
    const { failover } = build({});
    const ipv6Route = {
      id: 'foreign',
      destination: 'default',
      prefix: 0,
      gateway: '::',
      interfaceName: 'eth0',
      protocol: 'static' as const,
      metric: 50,
      table: { id: 'main', kind: 'main' as const, name: 'main' },
      family: 'ipv6' as const,
      scope: 'global' as const,
      state: 'active' as const,
      priority: 0,
      capabilities: ['ipv6'],
      metadata: {},
    };
    expect(failover.excludesFromGeneralDiscovery(ipv6Route)).toBe(true);
    const ipv4Route = {
      id: 'foreign4',
      destination: 'default',
      prefix: 0,
      gateway: '10.0.0.1',
      interfaceName: 'eth0',
      protocol: 'static' as const,
      metric: 50,
      table: { id: 'main', kind: 'main' as const, name: 'main' },
      family: 'ipv4' as const,
      scope: 'global' as const,
      state: 'active' as const,
      priority: 0,
      capabilities: ['ipv4'],
      metadata: {},
    };
    expect(failover.excludesFromGeneralDiscovery(ipv4Route)).toBe(false);
  });
});

describe('controlled IPv6 uplink failback', () => {
  const ownedPrimary: IPv6Route[] = [
    ...native,
    { dev: 'eth0', gateway: '2001:db8:1::1', metric: IPV6_UPLINK_RESERVED_METRIC, protocol: '251' },
    { dev: 'eth1', gateway: '2001:db8:2::1', metric: 200 },
  ];

  it('waits for repeated preferred-uplink success and active-route dwell, then emits a canonical routing signal', async () => {
    const { failover } = build({
      routes: () => ownedPrimary,
      failback: { successThreshold: 3, minDwellMs: 60_000 },
    });

    await failover.routeProvider.discoverRoutes({} as never);
    expect(failover.status().failback).toMatchObject({
      enabled: true,
      preferredUplink: 'eth0',
      activeUplink: 'eth0',
      eligible: false,
    });

    // eth0 is preferred and active: nothing to fail back.
    expect(failover.failbackTarget()).toBeUndefined();
  });

  it('emits failback signal when preferred uplink recovers while secondary is active', async () => {
    // Secondary uplink eth1 is active (lower metric), eth0 is preferred but degraded.
    const routes: IPv6Route[] = [
      { dev: 'eth0', gateway: '2001:db8:1::1', metric: 100 },
      {
        dev: 'eth1',
        gateway: '2001:db8:2::1',
        metric: IPV6_UPLINK_RESERVED_METRIC,
        protocol: '251',
      },
    ];
    let eth0: TcpProbeResult['outcome'] = 'timeout';
    const eth1: TcpProbeResult['outcome'] = 'connected';
    const { failover, probedInterfaces } = build({
      routes: () => routes,
      failback: { successThreshold: 2, minDwellMs: 0 },
      results: { eth0: () => eth0, eth1: () => eth1 },
    });

    // Load route state so activeUplink reflects the kernel table.
    await failover.routeProvider.discoverRoutes({} as never);
    // eth0 is down, eth1 is active.
    await failover.measure();
    await failover.measure();
    expect(failover.measurementFor('eth0')?.reachable).toBe(false);
    expect(failover.activeUplink()).toBe('eth1');

    // eth0 recovers: after successThreshold consecutive successes and minDwell, failback eligible.
    eth0 = 'connected';
    probedInterfaces.length = 0;
    await failover.measure(); // 1st success
    await failover.measure(); // 2nd success -> threshold met
    expect(probedInterfaces).toEqual(['eth0', 'eth1', 'eth0', 'eth1']);
    expect(failover.failbackTarget()).toBe('eth0');

    // The claimed preferred path must still pass a bound probe before any switch.
    const outcome = await failover.verifyDefaultRoute({
      kind: 'default',
      value: 'default',
      family: 'ipv6',
    });
    // The kernel still selects eth1 until the canonical routing edit runs, so verification
    // probes eth1 (the active path), never the kernel-unrelated eth0 path.
    expect(outcome?.status).toBe('reachable');
    expect(probedInterfaces.at(-1)).toBe('eth1');
  });

  it('requires a fresh preferred-uplink measurement for failback', async () => {
    const routes: IPv6Route[] = [
      { dev: 'eth0', gateway: '2001:db8:1::1', metric: 100 },
      {
        dev: 'eth1',
        gateway: '2001:db8:2::1',
        metric: IPV6_UPLINK_RESERVED_METRIC,
        protocol: '251',
      },
    ];
    let eth0: TcpProbeResult['outcome'] = 'timeout';
    const { failover, tick } = build({
      routes: () => routes,
      failback: { successThreshold: 2, minDwellMs: 0 },
      results: { eth0: () => eth0, eth1: () => 'connected' },
    });
    await failover.routeProvider.discoverRoutes({} as never);
    await failover.measure();
    await failover.measure();
    eth0 = 'connected';
    await failover.measure();
    await failover.measure();
    expect(failover.failbackTarget()).toBe('eth0');
    tick(5_001);
    expect(failover.failbackTarget()).toBeUndefined();
  });
});
