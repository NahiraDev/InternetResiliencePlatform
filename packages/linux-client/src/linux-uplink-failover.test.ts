import { describe, expect, it } from 'vitest';
import type { TcpProbeResult } from './linux-destination-probe.js';
import { LinuxUplinkFailover } from './linux-uplink-failover.js';
import { readLinuxNetworkingEnvironment } from './linux-gateway-selection.js';

type Route = { dev: string; gateway: string; metric: number; protocol?: string };
const native: Route[] = [
  { dev: 'eth0', gateway: '10.0.0.1', metric: 100 },
  { dev: 'eth1', gateway: '10.1.0.1', metric: 200 },
];

function build(opts: {
  routes?: () => Route[];
  results?: Record<string, () => TcpProbeResult['outcome']>;
  threshold?: number;
}) {
  const results = opts.results ?? {};
  let clock = 1_000_000;
  const failover = new LinuxUplinkFailover({
    uplinks: ['eth0', 'eth1'],
    probeHost: '203.0.113.10',
    probePort: 443,
    ...(opts.threshold ? { failureThreshold: opts.threshold } : {}),
    now: () => clock,
    probe: async (name) => ({
      outcome: results[name]?.() ?? 'connected',
      latencyMs: 3,
      host: '203.0.113.10',
      port: 443,
    }) as unknown as TcpProbeResult,
    ipRunner: async () => ({ stdout: JSON.stringify(opts.routes?.() ?? native), exitCode: 0 }),
  });
  return { failover, tick: (ms: number) => (clock += ms) };
}

describe('LinuxUplinkFailover', () => {
  it('needs two distinct, valid uplinks and an IPv4 probe target', () => {
    const base = { probeHost: '203.0.113.10', probePort: 443 };
    expect(() => new LinuxUplinkFailover({ ...base, uplinks: ['eth0'] })).toThrow(RangeError);
    expect(() => new LinuxUplinkFailover({ ...base, uplinks: ['eth0', 'eth0'] })).toThrow(RangeError);
    expect(() => new LinuxUplinkFailover({ ...base, uplinks: ['eth0', '-x'] })).toThrow(RangeError);
    expect(() => new LinuxUplinkFailover({ ...base, probeHost: 'example.com', uplinks: ['a', 'b'] })).toThrow(RangeError);
    expect(() => new LinuxUplinkFailover({ ...base, probeHost: '2001:db8::1', uplinks: ['a', 'b'] })).toThrow(RangeError);
  });

  it('treats an uplink as down only after consecutive failures, and recovers on one success', async () => {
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

  it('offers one tagged candidate per uplink at the reserved metric, with the configured order as tie-break', async () => {
    const { failover } = build({});
    const routes = await failover.routeProvider.discoverRoutes({} as never);
    expect(routes.map((r) => r.id)).toEqual(['uplink-default:00:eth0', 'uplink-default:01:eth1']);
    for (const route of routes) {
      expect(route).toMatchObject({ prefix: 0, metric: 10, family: 'ipv4' });
      expect(route.metadata).toMatchObject({ kernelProtocol: '250' });
    }
    expect(routes.map((r) => r.gateway)).toEqual(['10.0.0.1', '10.1.0.1']);
  });

  it('marks an uplink that stopped reaching the target as unhealthy', async () => {
    const { failover } = build({ results: { eth0: () => 'timeout' } });
    await failover.measure();
    await failover.measure();
    const routes = await failover.routeProvider.discoverRoutes({} as never);
    expect(routes.find((r) => r.interfaceName === 'eth0')?.health?.status).toBe('unhealthy');
    expect(routes.find((r) => r.interfaceName === 'eth1')?.health?.status).toBe('healthy');
  });

  it('reports the kernel-preferred uplink as the current route, including its own tagged route', async () => {
    const routes: Route[] = [...native, { dev: 'eth1', gateway: '10.1.0.1', metric: 10, protocol: '250' }];
    const { failover } = build({ routes: () => routes });
    await failover.routeProvider.discoverRoutes({} as never);
    const current = await failover.routeProvider.currentRouteId!({ kind: 'default', value: 'default', family: 'dual' });
    expect(current).toBe('uplink-default:01:eth1');
    expect(failover.status().owned).toMatchObject({ interfaceName: 'eth1', metric: 10 });
  });

  it('refuses to manage the default route while a foreign route holds the reserved metric', async () => {
    const routes: Route[] = [...native, { dev: 'eth1', gateway: '10.1.0.1', metric: 10 }];
    const { failover } = build({ routes: () => routes });
    expect(await failover.routeProvider.discoverRoutes({} as never)).toEqual([]);
    expect(failover.status().blocker).toContain('metric 10');
  });

  it('asks the planner for a route change only while the uplink in use is down', async () => {
    let eth0: TcpProbeResult['outcome'] = 'connected';
    const { failover } = build({ results: { eth0: () => eth0 } });
    const ctx = { correlationId: 'c' } as never;
    await failover.routeProvider.discoverRoutes({} as never);
    const healthy = await failover.observationProvider.collect(ctx);
    expect(healthy.observations[0]).toMatchObject({ metric: 'destination_egress_reachable', value: true });
    expect(healthy.observations[0]!.metadata).not.toHaveProperty('destination');
    eth0 = 'timeout';
    await failover.observationProvider.collect(ctx);
    const down = await failover.observationProvider.collect(ctx);
    expect(down.observations[0]).toMatchObject({ value: false, metadata: { destination: '0.0.0.0/0', uplink: 'eth0' } });
  });
});

describe('uplink failover configuration', () => {
  const base = {
    IRP_UPLINK_FAILOVER_ENABLED: '1',
    IRP_UPLINK_FAILOVER_INTERFACES: 'eth0,eth1',
    IRP_UPLINK_FAILOVER_PROBE_HOST: '203.0.113.10',
    IRP_UPLINK_FAILOVER_PROBE_PORT: '443',
  };
  it('is off unless enabled, and reads every input explicitly', () => {
    expect(readLinuxNetworkingEnvironment({}).uplinkFailover).toBeUndefined();
    const env = readLinuxNetworkingEnvironment(base);
    expect(env.errors).toEqual([]);
    expect(env.uplinkFailover).toMatchObject({ uplinks: ['eth0', 'eth1'], probeHost: '203.0.113.10', probePort: 443 });
  });
  it('reports a missing or invalid input instead of silently disabling the feature', () => {
    for (const patch of [
      { IRP_UPLINK_FAILOVER_INTERFACES: 'eth0' },
      { IRP_UPLINK_FAILOVER_PROBE_HOST: '' },
      { IRP_UPLINK_FAILOVER_PROBE_HOST: 'example.com' },
      { IRP_UPLINK_FAILOVER_PROBE_PORT: '0' },
      { IRP_UPLINK_FAILOVER_RESERVED_METRIC: 'abc' },
    ]) {
      const env = readLinuxNetworkingEnvironment({ ...base, ...patch });
      expect(env.errors.length).toBeGreaterThan(0);
      expect(env.uplinkFailover).toBeUndefined();
    }
  });
  it('cannot be combined with gateway selection, which also manages routes', () => {
    const env = readLinuxNetworkingEnvironment({ ...base, IRP_GATEWAY_SELECTION_ENABLED: '1' });
    expect(env.errors.join(' ')).toContain('cannot be enabled together with gateway selection');
    expect(env.uplinkFailover).toBeUndefined();
  });
});
