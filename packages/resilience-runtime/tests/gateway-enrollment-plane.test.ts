import { describe, expect, it, vi } from 'vitest';
import {
  GatewayRegistrySelectionPlane,
  type EnrolledGatewayResolution,
  type GatewayRegistrySelectionPlaneOptions,
} from '../src/gateway/gateway-registry-plane.js';
import type { ConnectivityManager, ConnectivitySource } from '@irp/connectivity';
import type { GatewayHealthProbe } from '@irp/gateway-registry';
import { InMemoryGatewayFleetManager, InMemoryGatewayRegistry } from '@irp/gateway-registry';
import type { RoutePlan, RoutingEngine } from '@irp/routing';
import type { CanonicalTunnelControlPlane } from '../src/canonical-network-adapter.js';

const DESTINATION = { kind: 'ip' as const, value: '198.51.100.200', family: 'ipv4' as const };
const UNDERLAY = 'linux-host:eth0';

const underlaySource: ConnectivitySource = {
  sourceId: UNDERLAY,
  providerId: 'linux-host',
  id: 'eth0',
  type: 'ethernet',
  state: 'active',
  addresses: ['10.0.0.2'],
  gateway: '10.0.0.1',
  dnsServers: [],
  capabilities: [],
  health: {
    score: 90,
    status: 'healthy',
    latencyMs: 25,
    packetLoss: 0,
    checkedAt: '2026-01-01T00:00:00.000Z',
  },
  priority: 100,
  metadata: {},
  available: true,
};

const enrolled = (
  overrides: Partial<EnrolledGatewayResolution> = {},
): EnrolledGatewayResolution => ({
  gatewayId: 'gw-fast',
  enabled: true,
  host: '198.51.100.10',
  port: 51820,
  family: 'ipv4',
  underlaySourceId: UNDERLAY,
  tunnel: {
    protocol: 'wireguard',
    credentialRef: 'gw-fast-key',
    routingMode: 'splitTunnel',
    addressCidr: '10.90.0.2/32',
    allowedDestinations: ['198.51.100.200/32'],
    interfaceName: 'irpwg0',
    keepaliveSeconds: 25,
    peerPublicKey: `${'A'.repeat(43)}=`,
  },
  capabilities: { transports: ['udp'], addressFamilies: ['ipv4'] },
  providerId: 'community-1',
  ...overrides,
});

const createConnectivity = () =>
  ({
    discoverResources: vi.fn().mockResolvedValue([]),
    getAvailableSources: vi.fn().mockReturnValue([underlaySource]),
    getActiveSource: vi.fn().mockReturnValue(underlaySource),
    switchSource: vi.fn().mockResolvedValue(undefined),
    releaseSource: vi.fn().mockResolvedValue(undefined),
    registry: { get: vi.fn() },
    registerProvider: vi.fn().mockResolvedValue(undefined),
  }) as unknown as ConnectivityManager;

const createTunnelPlane = () =>
  ({
    configured: true,
    activeTunnel: undefined,
    managedTunnel: undefined,
    connect: vi.fn(async (request?: { providerId?: string }) => ({
      tunnelId: `tunnel-${request?.providerId ?? 'default'}`,
      providerId: request?.providerId ?? 'wireguard',
      connectionId: 'conn-1',
    })),
    verify: vi.fn().mockResolvedValue(true),
    rollback: vi.fn().mockResolvedValue(true),
  }) as unknown as CanonicalTunnelControlPlane & {
    connect: ReturnType<typeof vi.fn>;
    verify: ReturnType<typeof vi.fn>;
    rollback: ReturnType<typeof vi.fn>;
  };

const createRouting = () => {
  const plan = {
    id: 'plan-1',
    destination: DESTINATION,
    candidatePaths: [],
    selectedPath: {
      id: 'path-1',
      type: 'tunnel',
      hops: [],
      route: {
        id: 'route-1',
        destination: '198.51.100.200/32',
        prefix: 32,
        interfaceName: 'irpwg0',
        protocol: 'static',
        metric: 10,
        table: { id: 'main', kind: 'main', name: 'main' },
        family: 'ipv4',
        scope: 'global',
        state: 'active',
        priority: 10,
        capabilities: ['encrypted'],
        metadata: {},
      },
      capabilities: ['encrypted'],
      state: 'active',
      metadata: {},
    },
    reason: 'through the tunnel',
    policy: [],
    actions: [],
    verification: { required: true, timeoutMs: 5_000, strategy: 'provider', status: 'succeeded' },
    explanation: {
      matchedRouteIds: [],
      eligibleCandidateIds: [],
      rejected: [],
      policy: [],
      scores: {},
      reason: '',
      precedence: [],
    },
    dryRun: false,
    createdAt: new Date().toISOString(),
  } as unknown as RoutePlan;
  return {
    applyPlan: vi.fn().mockResolvedValue(plan),
    rollbackPlan: vi.fn().mockResolvedValue(true),
    confirmPlan: vi.fn().mockResolvedValue(true),
    verifyRollback: vi.fn().mockResolvedValue(true),
  } as unknown as RoutingEngine & {
    applyPlan: ReturnType<typeof vi.fn>;
  };
};

/** Transport probe: reachable with per-endpoint latency, like the Linux underlay probe. */
const createProbe = (latencyByHost: Record<string, number>): GatewayHealthProbe =>
  ({
    probeGateways: vi.fn(async (gateways: { id: string; endpoint: { host: string } }[]) =>
      gateways.map((gateway) => ({
        gatewayId: gateway.id,
        checkedAt: new Date().toISOString(),
        reachable: true,
        evidence: 'transport' as const,
        applicable: true,
        latencyMs: latencyByHost[gateway.endpoint.host] ?? 100,
        packetLossPercent: 0,
      })),
    ),
  }) as unknown as GatewayHealthProbe;

const setup = (overrides: Partial<GatewayRegistrySelectionPlaneOptions> = {}) => {
  const connectivity = createConnectivity();
  const registry = new InMemoryGatewayRegistry();
  const options: GatewayRegistrySelectionPlaneOptions = {
    enabled: true,
    registry,
    fleetManager: new InMemoryGatewayFleetManager(registry),
    tunnelControlPlane: createTunnelPlane(),
    routing: createRouting(),
    verifyDestination: vi.fn().mockResolvedValue({ status: 'reachable', latencyMs: 12 }),
    destination: DESTINATION,
    tunnelProviderFor: (gatewayId) => `wireguard:${gatewayId}`,
    ...overrides,
  };
  return {
    connectivity,
    registry,
    options,
    plane: new GatewayRegistrySelectionPlane(connectivity, options),
  };
};

describe('GatewayRegistrySelectionPlane — enrolled gateways', () => {
  it('registers an enrolled gateway under its own id through the declared underlay', async () => {
    const { plane, registry } = setup({
      enrolledGateways: () => [enrolled()],
      trustedGatewayIds: () => ['gw-fast'],
    });

    await plane.synchronize();

    const gateway = registry.get('gw-fast');
    expect(gateway?.underlaySourceId).toBe(UNDERLAY);
    expect(gateway?.trust).toBe('trusted');
    expect(gateway?.lifecycle).toBe('active');
    expect(gateway?.tunnel?.peerPublicKey).toBe(`${'A'.repeat(43)}=`);
    expect(plane.gateways().map((g) => g.id)).toEqual(['gw-fast']);
  });

  it('never trusts enrollment alone: no allow-list entry stays pending', async () => {
    const { plane, registry } = setup({ enrolledGateways: () => [enrolled()] });

    await plane.synchronize();

    expect(registry.get('gw-fast')?.trust).toBe('pending');
    expect(plane.gateways()).toEqual([]);
  });

  it('registers a gateway whose owner stopped sharing (enabled:false) disabled', async () => {
    const { plane, registry } = setup({
      enrolledGateways: () => [enrolled({ enabled: false })],
      trustedGatewayIds: () => ['gw-fast'],
      probe: createProbe({}),
    });

    await plane.synchronize();
    const decision = await plane.probeAndEvaluate();

    expect(registry.get('gw-fast')?.lifecycle).toBe('disabled');
    expect(decision.selectedGatewayId).toBeUndefined();
  });

  it('revokes a gateway removed from the enrollment list and never selects it again', async () => {
    let current = [enrolled()];
    const { plane, registry } = setup({
      enrolledGateways: () => current,
      trustedGatewayIds: () => ['gw-fast', 'gw-other'],
      probe: createProbe({ '198.51.100.10': 20, '198.51.100.11': 30 }),
    });
    await plane.synchronize();
    expect(registry.get('gw-fast')?.trust).toBe('trusted');

    current = [
      enrolled({
        gatewayId: 'gw-other',
        host: '198.51.100.11',
        tunnel: {
          protocol: 'wireguard',
          credentialRef: 'gw-other-key',
          routingMode: 'splitTunnel',
          addressCidr: '10.91.0.2/32',
          allowedDestinations: ['198.51.100.200/32'],
          interfaceName: 'irpwg1',
          keepaliveSeconds: 25,
        },
      }),
    ];
    await plane.synchronize();
    const decision = await plane.probeAndEvaluate();

    expect(registry.get('gw-fast')?.trust).toBe('revoked');
    expect(registry.get('gw-fast')?.lifecycle).toBe('disabled');
    expect(decision.selectedGatewayId).toBe('gw-other');
  });

  it('withdraws trust when the allow-list stops naming the gateway', async () => {
    let trusted = ['gw-fast'];
    const { plane, registry } = setup({
      enrolledGateways: () => [enrolled()],
      trustedGatewayIds: () => trusted,
    });
    await plane.synchronize();
    expect(registry.get('gw-fast')?.trust).toBe('trusted');

    trusted = [];
    await plane.synchronize();

    expect(registry.get('gw-fast')?.trust).toBe('pending');
    expect(plane.gateways()).toEqual([]);
  });

  it('releases an established gateway that is delisted, then reconciles the host providers', async () => {
    const events: string[] = [];
    let current = [enrolled()];
    const tunnelPlane = createTunnelPlane();
    const { plane, registry } = setup({
      enrolledGateways: () => current,
      trustedGatewayIds: () => ['gw-fast'],
      tunnelControlPlane: tunnelPlane,
      reconcileEnrolled: (resolutions) =>
        events.push(`reconcile:${resolutions.map((r) => r.gatewayId).join(',')}`),
      probe: createProbe({ '198.51.100.10': 10 }),
    });
    await plane.synchronize();
    await plane.apply('gw-fast');
    events.push('applied');
    expect(tunnelPlane.connect).toHaveBeenCalledTimes(1);
    // The host providers are reconciled on every synchronize, and a reconcile that changes
    // nothing is a no-op in the host.
    expect(events).toEqual(['reconcile:gw-fast', 'applied']);

    current = [];
    await plane.synchronize();

    // Released before the host providers change, never after.
    expect(events).toEqual(['reconcile:gw-fast', 'applied', 'reconcile:']);
    expect(tunnelPlane.rollback).toHaveBeenCalledTimes(1);
    expect(registry.get('gw-fast')?.trust).toBe('revoked');
    expect(registry.get('gw-fast')?.lifecycle).toBe('disabled');
    const status = await plane.status();
    expect(status.connectedGatewayId).toBeUndefined();
    expect(status.gateways?.find((g) => g.gatewayId === 'gw-fast')?.connected).toBe(false);
  });

  it('releases an established gateway whose owner stopped sharing or whose trust was withdrawn', async () => {
    for (const change of [
      { enabled: false },
      {},
    ] as const) {
      let current = [enrolled()];
      let trusted = ['gw-fast'];
      const tunnelPlane = createTunnelPlane();
      const { plane } = setup({
        enrolledGateways: () => current,
        trustedGatewayIds: () => trusted,
        tunnelControlPlane: tunnelPlane,
        probe: createProbe({ '198.51.100.10': 10 }),
      });
      await plane.synchronize();
      await plane.apply('gw-fast');

      current = [enrolled(change)];
      if (change.enabled === undefined) trusted = [];
      await plane.synchronize();

      expect(tunnelPlane.rollback).toHaveBeenCalledTimes(1);
      const status = await plane.status();
      expect(status.connectedGatewayId).toBeUndefined();
      if (change.enabled === false) {
        await expect(plane.apply('gw-fast')).rejects.toThrow(/not active/);
      } else {
        await expect(plane.apply('gw-fast')).rejects.toThrow(/not trusted/);
      }
    }
  });

  it('releases an established gateway whose tunnel declaration changed, then keeps it usable', async () => {
    let current = [enrolled()];
    const tunnelPlane = createTunnelPlane();
    const { plane, registry } = setup({
      enrolledGateways: () => current,
      trustedGatewayIds: () => ['gw-fast'],
      tunnelControlPlane: tunnelPlane,
      probe: createProbe({ '198.51.100.10': 10 }),
    });
    await plane.synchronize();
    await plane.apply('gw-fast');

    current = [enrolled({ port: 51821, tunnel: { ...enrolled().tunnel!, interfaceName: 'irpwg9' } })];
    await plane.synchronize();

    expect(tunnelPlane.rollback).toHaveBeenCalledTimes(1);
    expect(registry.get('gw-fast')?.tunnel?.interfaceName).toBe('irpwg9');
    const status = await plane.status();
    expect(status.connectedGatewayId).toBeUndefined();
  });

  it('fails closed and reconciles nothing when an invalidated establishment cannot be released', async () => {
    let current = [enrolled()];
    const tunnelPlane = createTunnelPlane();
    tunnelPlane.rollback.mockResolvedValue(false);
    const reconciled: string[] = [];
    const { plane } = setup({
      enrolledGateways: () => current,
      trustedGatewayIds: () => ['gw-fast'],
      tunnelControlPlane: tunnelPlane,
      reconcileEnrolled: () => reconciled.push('reconcile'),
      probe: createProbe({ '198.51.100.10': 10 }),
    });
    await plane.synchronize();
    await plane.apply('gw-fast');
    reconciled.length = 0;

    current = [];
    await expect(plane.synchronize()).rejects.toThrow(/could not be released/);
    expect(reconciled).toEqual([]);
  });

  it('selects between two enrolled gateways on one underlay and connects via its own provider', async () => {
    const slow = enrolled({
      gatewayId: 'gw-slow',
      host: '198.51.100.11',
      tunnel: {
        protocol: 'wireguard',
        credentialRef: 'gw-slow-key',
        routingMode: 'splitTunnel',
        addressCidr: '10.91.0.2/32',
        allowedDestinations: ['198.51.100.200/32'],
        interfaceName: 'irpwg1',
        keepaliveSeconds: 25,
      },
    });
    const tunnelPlane = createTunnelPlane();
    const connectivity = createConnectivity();
    const registry = new InMemoryGatewayRegistry();
    const plane = new GatewayRegistrySelectionPlane(connectivity, {
      enabled: true,
      registry,
      fleetManager: new InMemoryGatewayFleetManager(registry),
      tunnelControlPlane: tunnelPlane,
      routing: createRouting(),
      verifyDestination: vi.fn().mockResolvedValue({ status: 'reachable', latencyMs: 12 }),
      destination: DESTINATION,
      enrolledGateways: () => [slow, enrolled()],
      trustedGatewayIds: () => ['gw-fast', 'gw-slow'],
      tunnelProviderFor: (gatewayId) => `wireguard:${gatewayId}`,
      probe: createProbe({ '198.51.100.10': 10, '198.51.100.11': 240 }),
    });

    await plane.synchronize();
    const decision = await plane.probeAndEvaluate();
    expect(decision.selectedGatewayId).toBe('gw-fast');

    const applied = await plane.apply('gw-fast');
    expect(applied.egressVerified).toBe(true);
    expect(tunnelPlane.connect).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: 'wireguard:gw-fast' }),
    );
    // The active source stays the physical underlay; the gateway is not a source.
    expect(connectivity.switchSource).not.toHaveBeenCalledWith('gw-fast');

    const status = await plane.status();
    expect(status.gateways).toHaveLength(2);
    const fast = status.gateways?.find((g) => g.gatewayId === 'gw-fast');
    expect(fast).toMatchObject({
      underlaySourceId: UNDERLAY,
      endpoint: '198.51.100.10:51820',
      protocol: 'wireguard',
      trust: 'trusted',
      lifecycle: 'active',
      selected: true,
      connected: true,
    });
    expect(status.gateways?.find((g) => g.gatewayId === 'gw-slow')?.connected).toBe(false);
  });
});
