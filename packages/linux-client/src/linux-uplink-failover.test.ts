import { describe, expect, it, vi } from 'vitest';
import type { TcpProbeResult } from './linux-destination-probe.js';
import {
  DEFAULT_FAILOVER_PROBE_TIMEOUT_MS,
  DEFAULT_UPLINK_PROBE_INTERVAL_MS,
  LinuxUplinkFailover,
} from './linux-uplink-failover.js';
import { readLinuxNetworkingEnvironment } from './linux-gateway-selection.js';

type Route = { dev: string; gateway: string; metric: number; protocol?: string };
const native: Route[] = [
  { dev: 'eth0', gateway: '10.0.0.1', metric: 100 },
  { dev: 'eth1', gateway: '10.1.0.1', metric: 200 },
];

function build(opts: {
  routes?: () => Route[];
  results?: Record<string, () => TcpProbeResult['outcome']>;
  /** Outcome of the unbound verification probe used by verifyDefaultRoute. */
  verification?: () => TcpProbeResult['outcome'];
  /**
   * The kernel's route decision for the probe target. Defaults to the lowest-metric current
   * route (what the kernel would pick); undefined means no usable route.
   */
  routeDecision?: () => string | undefined;
  threshold?: number;
  failback?: { successThreshold: number; minDwellMs: number };
}) {
  const results = opts.results ?? {};
  const verificationProbes: Array<{ host: string; port: number }> = [];
  let clock = 1_000_000;
  const failover = new LinuxUplinkFailover({
    uplinks: ['eth0', 'eth1'],
    probeHost: '203.0.113.10',
    probePort: 443,
    ...(opts.threshold ? { failureThreshold: opts.threshold } : {}),
    ...(opts.failback ? { failback: opts.failback } : {}),
    now: () => clock,
    probe: async (name) =>
      ({
        outcome: results[name]?.() ?? 'connected',
        latencyMs: 3,
        host: '203.0.113.10',
        port: 443,
      }) as unknown as TcpProbeResult,
    verificationProbe: async (host, port) => {
      verificationProbes.push({ host, port });
      return {
        outcome: opts.verification?.() ?? 'connected',
        latencyMs: 3,
        host,
        port,
      } as unknown as TcpProbeResult;
    },
    ipRunner: async (args) => {
      const routes = opts.routes?.() ?? native;
      if (args.includes('get')) {
        const dev = opts.routeDecision
          ? opts.routeDecision()
          : [...routes].sort((a, b) => a.metric - b.metric)[0]?.dev;
        return dev === undefined
          ? { stdout: '', exitCode: 1 }
          : { stdout: JSON.stringify([{ dev }]), exitCode: 0 };
      }
      return { stdout: JSON.stringify(routes), exitCode: 0 };
    },
  });
  return { failover, tick: (ms: number) => (clock += ms), verificationProbes };
}

describe('LinuxUplinkFailover', () => {
  it('scopes its default probe timeout below the probe interval', () => {
    expect(DEFAULT_FAILOVER_PROBE_TIMEOUT_MS).toBe(900);
    expect(DEFAULT_FAILOVER_PROBE_TIMEOUT_MS).toBeLessThan(DEFAULT_UPLINK_PROBE_INTERVAL_MS);
  });

  it('needs two distinct, valid uplinks and an IPv4 probe target', () => {
    const base = { probeHost: '203.0.113.10', probePort: 443 };
    expect(() => new LinuxUplinkFailover({ ...base, uplinks: ['eth0'] })).toThrow(RangeError);
    expect(() => new LinuxUplinkFailover({ ...base, uplinks: ['eth0', 'eth0'] })).toThrow(
      RangeError,
    );
    expect(() => new LinuxUplinkFailover({ ...base, uplinks: ['eth0', '-x'] })).toThrow(RangeError);
    expect(
      () => new LinuxUplinkFailover({ ...base, probeHost: 'example.com', uplinks: ['a', 'b'] }),
    ).toThrow(RangeError);
    expect(
      () => new LinuxUplinkFailover({ ...base, probeHost: '2001:db8::1', uplinks: ['a', 'b'] }),
    ).toThrow(RangeError);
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

  it('wakes the host exactly once when the active uplink transitions to down', async () => {
    vi.useFakeTimers();
    let eth0: TcpProbeResult['outcome'] = 'connected';
    const onActiveUplinkDown = vi.fn();
    const failover = new LinuxUplinkFailover({
      uplinks: ['eth0', 'eth1'],
      probeHost: '203.0.113.10',
      probePort: 443,
      probe: async (name) =>
        ({
          outcome: name === 'eth0' ? eth0 : 'connected',
          latencyMs: 3,
          host: '203.0.113.10',
          port: 443,
        }) as unknown as TcpProbeResult,
      ipRunner: async () => ({ stdout: JSON.stringify(native), exitCode: 0 }),
      onActiveUplinkDown,
    });
    try {
      failover.startProbing(1_000);
      await vi.advanceTimersByTimeAsync(1_000); // both reachable; eth0 active+healthy
      expect(onActiveUplinkDown).not.toHaveBeenCalled();
      eth0 = 'timeout';
      await vi.advanceTimersByTimeAsync(1_000); // first failure: still reachable (threshold 2)
      expect(onActiveUplinkDown).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_000); // second failure: transition to down
      expect(onActiveUplinkDown).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(3_000); // stays down: no repeated wake
      expect(onActiveUplinkDown).toHaveBeenCalledTimes(1);
    } finally {
      failover.stopProbing();
      vi.useRealTimers();
    }
  });

  it('re-fires a down-transition whose wake was not delivered, once per tick until delivered', async () => {
    vi.useFakeTimers();
    let eth0: TcpProbeResult['outcome'] = 'connected';
    let deliver = false;
    const onActiveUplinkDown = vi.fn(() => deliver);
    const failover = new LinuxUplinkFailover({
      uplinks: ['eth0', 'eth1'],
      probeHost: '203.0.113.10',
      probePort: 443,
      probe: async (name) =>
        ({
          outcome: name === 'eth0' ? eth0 : 'connected',
          latencyMs: 3,
          host: '203.0.113.10',
          port: 443,
        }) as unknown as TcpProbeResult,
      ipRunner: async () => ({ stdout: JSON.stringify(native), exitCode: 0 }),
      onActiveUplinkDown,
    });
    try {
      failover.startProbing(1_000);
      await vi.advanceTimersByTimeAsync(1_000);
      eth0 = 'timeout';
      await vi.advanceTimersByTimeAsync(2_000); // transition fires, wake refused (no scheduler)
      expect(onActiveUplinkDown).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1_000); // still pending: re-fires
      expect(onActiveUplinkDown).toHaveBeenCalledTimes(2);
      deliver = true; // scheduler now exists
      await vi.advanceTimersByTimeAsync(1_000);
      expect(onActiveUplinkDown).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(2_000); // consumed: no more
      expect(onActiveUplinkDown).toHaveBeenCalledTimes(3);
    } finally {
      failover.stopProbing();
      vi.useRealTimers();
    }
  });

  it('distinguishes destination death from uplink death: refused resets failures, unreachable is inconclusive', async () => {
    let eth0: TcpProbeResult['outcome'] = 'timeout';
    const { failover } = build({ results: { eth0: () => eth0 } });
    await failover.measure();
    await failover.measure();
    expect(failover.measurementFor('eth0')?.reachable).toBe(false); // two timeouts: down

    // Probe endpoint now refuses (RST): the far end answered, so the path works. This is
    // destination-level evidence and must not accumulate consecutive successes.
    eth0 = 'refused';
    await failover.measure();
    expect(failover.measurementFor('eth0')).toMatchObject({
      reachable: true,
      consecutiveSuccesses: 0,
    });

    // Kernel says no route to target through here: inconclusive, never a down transition.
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
    const routes: Route[] = [
      ...native,
      { dev: 'eth1', gateway: '10.1.0.1', metric: 10, protocol: '250' },
    ];
    const { failover } = build({ routes: () => routes });
    await failover.routeProvider.discoverRoutes({} as never);
    const current = await failover.routeProvider.currentRouteId!({
      kind: 'default',
      value: 'default',
      family: 'dual',
    });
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
    expect(healthy.observations[0]).toMatchObject({
      metric: 'destination_egress_reachable',
      value: true,
    });
    expect(healthy.observations[0]!.metadata).not.toHaveProperty('destination');
    eth0 = 'timeout';
    await failover.observationProvider.collect(ctx);
    const down = await failover.observationProvider.collect(ctx);
    expect(down.observations[0]).toMatchObject({
      value: false,
      metadata: { destination: '0.0.0.0/0', uplink: 'eth0' },
    });
  });
});

describe('default route verification', () => {
  const destination = { kind: 'default', value: 'default', family: 'dual' } as const;

  it('verifies the new default route through ordinary routing after failover', async () => {
    const routes: Route[] = [
      { dev: 'eth0', gateway: '10.0.0.1', metric: 100 },
      { dev: 'eth1', gateway: '10.1.0.1', metric: 10, protocol: '250' },
    ];
    const { failover, verificationProbes } = build({ routes: () => routes });
    await failover.routeProvider.discoverRoutes({} as never);
    expect(failover.activeUplink()).toBe('eth1');
    const outcome = await failover.verifyDefaultRoute(destination);
    expect(outcome?.status).toBe('reachable');
    // One unbound probe to the target: the changed default route itself is what gets proved.
    expect(verificationProbes).toEqual([{ host: '203.0.113.10', port: 443 }]);
  });

  it('fails verification when the kernel routes the target through another uplink than the active one', async () => {
    // eth0 is the active default route, but the kernel's own route decision for the probe
    // target leaves through eth1: the change is not carrying ordinary traffic, and no probe
    // that could succeed through eth1 may verify it.
    const { failover, verificationProbes } = build({ routeDecision: () => 'eth1' });
    const outcome = await failover.verifyDefaultRoute(destination);
    expect(outcome?.status).toBe('failed');
    expect(outcome?.reason).toContain('eth1');
    expect(verificationProbes).toEqual([]);
  });

  it('fails verification when ordinary routing has no usable route to the target', async () => {
    const { failover, verificationProbes } = build({ routeDecision: () => undefined });
    const outcome = await failover.verifyDefaultRoute(destination);
    expect(outcome?.status).toBe('failed');
    expect(outcome?.reason).toContain('no usable route');
    expect(verificationProbes).toEqual([]);
  });

  it('fails verification when the unbound probe cannot reach the target', async () => {
    const { failover } = build({ verification: () => 'error', });
    const outcome = await failover.verifyDefaultRoute(destination);
    expect(outcome?.status).toBe('failed');
  });

  it('reports unknown when the verification probe cannot run', async () => {
    const { failover } = build({ verification: () => 'unavailable' });
    const outcome = await failover.verifyDefaultRoute(destination);
    expect(outcome?.status).toBe('unknown');
  });

  it('does not verify a destination it does not manage', async () => {
    const { failover } = build({});
    expect(
      await failover.verifyDefaultRoute({ kind: 'cidr', value: '10.9.0.0/16', family: 'ipv4' }),
    ).toBeUndefined();
  });
});

describe('controlled uplink failback', () => {
  const ownedSecondary: Route[] = [
    ...native,
    { dev: 'eth1', gateway: '10.1.0.1', metric: 10, protocol: '250' },
  ];

  it('waits for repeated preferred-uplink success and active-route dwell, then emits a canonical routing signal', async () => {
    const { failover, tick } = build({
      routes: () => ownedSecondary,
      failback: { successThreshold: 3, minDwellMs: 60_000 },
    });
    const runtimeContext = { correlationId: 'controlled-failback' } as never;

    await failover.routeProvider.discoverRoutes({} as never);
    expect(failover.status().failback).toMatchObject({
      enabled: true,
      preferredUplink: 'eth0',
      activeUplink: 'eth1',
      eligible: false,
      consecutiveSuccesses: 1,
      reason: 'waiting for 3 consecutive successful probes',
    });

    tick(30_000);
    await failover.routeProvider.discoverRoutes({} as never);
    expect(failover.status().failback).toMatchObject({
      eligible: false,
      consecutiveSuccesses: 2,
      remainingDwellMs: 30_000,
    });

    tick(30_000);
    await failover.measure();
    await failover.routeProvider.discoverRoutes({} as never);
    expect(failover.status().failback).toMatchObject({
      eligible: true,
      consecutiveSuccesses: 3,
      remainingDwellMs: 0,
    });

    const collected = await failover.observationProvider.collect(runtimeContext);
    expect(collected.observations).toContainEqual(
      expect.objectContaining({
        metric: 'uplink_failback_available',
        value: true,
        metadata: {
          destination: '0.0.0.0/0',
          activeUplink: 'eth1',
          preferredUplink: 'eth0',
        },
      }),
    );

    const destination = { kind: 'default', value: 'default', family: 'dual' };
    const preferred = await failover.failbackPolicyProvider.evaluate({
      destination,
      route: { interfaceName: 'eth0', metadata: { uplinkFailover: true } },
    } as never);
    const current = await failover.failbackPolicyProvider.evaluate({
      destination,
      route: { interfaceName: 'eth1', metadata: { uplinkFailover: true } },
    } as never);
    const unrelated = await failover.failbackPolicyProvider.evaluate({
      destination,
      route: { interfaceName: 'irpwg0', metadata: { pathType: 'vpn' } },
    } as never);
    expect(preferred.allowed).toBe(true);
    expect(current).toMatchObject({ allowed: false });
    expect(unrelated.allowed).toBe(true);

    const operatorOverride = await failover.failbackPolicyProvider.evaluate({
      destination,
      route: { interfaceName: 'eth1', metadata: { uplinkFailover: true } },
      manualOverride: {
        mode: 'require-path',
        target: 'path:uplink-default:01:eth1',
        reason: 'operator-selected path',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
    } as never);
    expect(operatorOverride.allowed).toBe(true);
  });

  it('does not request failback for an unavailable preferred uplink or a route IRP does not own', async () => {
    const unavailable = build({
      routes: () => ownedSecondary,
      results: { eth0: () => 'unavailable' },
      failback: { successThreshold: 2, minDwellMs: 0 },
    });
    await unavailable.failover.routeProvider.discoverRoutes({} as never);
    await unavailable.failover.measure();
    expect(unavailable.failover.status().failback).toMatchObject({ eligible: false });
    expect(
      (
        await unavailable.failover.observationProvider.collect({
          correlationId: 'no-probe',
        } as never)
      ).observations,
    ).not.toContainEqual(expect.objectContaining({ metric: 'uplink_failback_available' }));

    const foreign = build({
      routes: () => native,
      failback: { successThreshold: 2, minDwellMs: 0 },
    });
    await foreign.failover.routeProvider.discoverRoutes({} as never);
    expect(foreign.failover.status().failback).toMatchObject({
      enabled: true,
      eligible: false,
      reason: 'the active default route is not an IRP-owned route',
    });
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
    expect(env.uplinkFailover).toMatchObject({
      uplinks: ['eth0', 'eth1'],
      probeHost: '203.0.113.10',
      probePort: 443,
    });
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

describe('uplink failback environment configuration', () => {
  const base = {
    IRP_UPLINK_FAILOVER_ENABLED: '1',
    IRP_UPLINK_FAILOVER_INTERFACES: 'eth0,eth1',
    IRP_UPLINK_FAILOVER_PROBE_HOST: '203.0.113.10',
    IRP_UPLINK_FAILOVER_PROBE_PORT: '443',
  };

  it('is disabled by default and reads bounded opt-in settings', () => {
    expect(readLinuxNetworkingEnvironment(base).uplinkFailover?.failback).toBeUndefined();
    const enabled = readLinuxNetworkingEnvironment({
      ...base,
      IRP_UPLINK_FAILBACK_ENABLED: '1',
      IRP_UPLINK_FAILBACK_SUCCESS_THRESHOLD: '4',
      IRP_UPLINK_FAILBACK_MIN_DWELL_MS: '0',
    });
    expect(enabled.errors).toEqual([]);
    expect(enabled.uplinkFailover?.failback).toEqual({ successThreshold: 4, minDwellMs: 0 });
  });

  it('rejects invalid stability thresholds and an orphan failback flag', () => {
    const invalid = readLinuxNetworkingEnvironment({
      ...base,
      IRP_UPLINK_FAILBACK_ENABLED: '1',
      IRP_UPLINK_FAILBACK_SUCCESS_THRESHOLD: '1',
    });
    expect(invalid.uplinkFailover).toBeUndefined();
    expect(invalid.errors.join('; ')).toContain('failback successThreshold');

    const orphan = readLinuxNetworkingEnvironment({ IRP_UPLINK_FAILBACK_ENABLED: '1' });
    expect(orphan.errors.join('; ')).toContain('requires IRP_UPLINK_FAILOVER_ENABLED=1');
  });
});

describe('IPv6 uplink failover environment configuration', () => {
  const base = {
    IRP_UPLINK_FAILOVER_IPV6_ENABLED: '1',
    IRP_UPLINK_FAILOVER_IPV6_INTERFACES: 'eth0,eth1',
    IRP_UPLINK_FAILOVER_IPV6_PROBE_HOST: '2001:db8::10',
    IRP_UPLINK_FAILOVER_IPV6_PROBE_PORT: '443',
  };

  it('is off unless explicitly enabled and parses bounded IPv6 inputs', () => {
    expect(readLinuxNetworkingEnvironment({}).uplinkFailoverIPv6).toBeUndefined();
    const env = readLinuxNetworkingEnvironment({
      ...base,
      IRP_UPLINK_FAILOVER_IPV6_PROBE_TIMEOUT_MS: '700',
      IRP_UPLINK_FAILOVER_IPV6_RESERVED_METRIC: '61',
      IRP_UPLINK_FAILOVER_IPV6_FAILURE_THRESHOLD: '3',
    });
    expect(env.errors).toEqual([]);
    expect(env.uplinkFailoverIPv6).toEqual({
      uplinks: ['eth0', 'eth1'],
      probeHost: '2001:db8::10',
      probePort: 443,
      probeTimeoutMs: 700,
      reservedMetric: 61,
      failureThreshold: 3,
    });
    expect(env.uplinkFailoverIPv6Requested).toBe(true);
  });

  it('reports every missing, malformed or out-of-range IPv6 input', () => {
    for (const patch of [
      { IRP_UPLINK_FAILOVER_IPV6_INTERFACES: 'eth0' },
      { IRP_UPLINK_FAILOVER_IPV6_INTERFACES: 'eth0,eth0' },
      { IRP_UPLINK_FAILOVER_IPV6_PROBE_HOST: '' },
      { IRP_UPLINK_FAILOVER_IPV6_PROBE_HOST: 'example.com' },
      { IRP_UPLINK_FAILOVER_IPV6_PROBE_HOST: '203.0.113.10' },
      { IRP_UPLINK_FAILOVER_IPV6_PROBE_PORT: '0' },
      { IRP_UPLINK_FAILOVER_IPV6_PROBE_PORT: '70000' },
      { IRP_UPLINK_FAILOVER_IPV6_PROBE_TIMEOUT_MS: '30001' },
      { IRP_UPLINK_FAILOVER_IPV6_RESERVED_METRIC: '0' },
      { IRP_UPLINK_FAILOVER_IPV6_FAILURE_THRESHOLD: '11' },
    ]) {
      const env = readLinuxNetworkingEnvironment({ ...base, ...patch });
      expect(env.errors.length).toBeGreaterThan(0);
      expect(env.uplinkFailoverIPv6).toBeUndefined();
    }
  });

  it('cannot be combined with gateway selection or violate failback prerequisites', () => {
    const combined = readLinuxNetworkingEnvironment({
      ...base,
      IRP_GATEWAY_SELECTION_ENABLED: '1',
    });
    expect(combined.uplinkFailoverIPv6).toBeUndefined();
    expect(combined.errors.join(' ')).toContain(
      'cannot be enabled together with gateway selection',
    );

    const orphanFailback = readLinuxNetworkingEnvironment({
      IRP_UPLINK_FAILBACK_IPV6_ENABLED: '1',
    });
    expect(orphanFailback.uplinkFailoverIPv6).toBeUndefined();
    expect(orphanFailback.errors.join(' ')).toContain(
      'IPv6 uplink failback: requires IRP_UPLINK_FAILOVER_IPV6_ENABLED=1',
    );

    const invalidSuccess = readLinuxNetworkingEnvironment({
      ...base,
      IRP_UPLINK_FAILBACK_IPV6_ENABLED: '1',
      IRP_UPLINK_FAILBACK_IPV6_SUCCESS_THRESHOLD: '1',
    });
    expect(invalidSuccess.uplinkFailoverIPv6).toBeUndefined();
    expect(invalidSuccess.errors.join(' ')).toContain('IPv6 failback successThreshold');

    const invalidDwell = readLinuxNetworkingEnvironment({
      ...base,
      IRP_UPLINK_FAILBACK_IPV6_ENABLED: '1',
      IRP_UPLINK_FAILBACK_IPV6_MIN_DWELL_MS: '86400001',
    });
    expect(invalidDwell.uplinkFailoverIPv6).toBeUndefined();
    expect(invalidDwell.errors.join(' ')).toContain('IRP_UPLINK_FAILBACK_IPV6_MIN_DWELL_MS');
  });

  it('parses IPv6 failback and allows IPv4 and IPv6 failover together', () => {
    const env = readLinuxNetworkingEnvironment({
      IRP_UPLINK_FAILOVER_ENABLED: '1',
      IRP_UPLINK_FAILOVER_INTERFACES: 'eth0,eth1',
      IRP_UPLINK_FAILOVER_PROBE_HOST: '203.0.113.10',
      IRP_UPLINK_FAILOVER_PROBE_PORT: '443',
      ...base,
      IRP_UPLINK_FAILBACK_IPV6_ENABLED: '1',
      IRP_UPLINK_FAILBACK_IPV6_SUCCESS_THRESHOLD: '4',
      IRP_UPLINK_FAILBACK_IPV6_MIN_DWELL_MS: '0',
    });
    expect(env.errors).toEqual([]);
    expect(env.uplinkFailover).toMatchObject({ uplinks: ['eth0', 'eth1'] });
    expect(env.uplinkFailoverIPv6).toMatchObject({
      uplinks: ['eth0', 'eth1'],
      probeHost: '2001:db8::10',
      failback: { successThreshold: 4, minDwellMs: 0 },
    });
  });
});
