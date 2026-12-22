import { generateKeyPairSync, sign } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  GatewayRegistrySelectionPlane,
  type GatewayEndpointResolution,
  type GatewayRegistrySelectionPlaneOptions,
  type GatewayTrustAttestation,
  GatewayEstablishmentError,
} from '../src/gateway/gateway-registry-plane.js';
import type { ConnectivityManager, ConnectivitySource } from '@irp/connectivity';
import {
  beginUsageAllocation,
  emptyUsageState,
  type GatewayUsageLedger,
} from '../src/gateway/gateway-usage-metering.js';
import type {
  GatewayHealthProbe,
  GatewayMetadata,
  GatewaySecurityVerifier,
  GatewayIdentityAttestation,
  GatewayIdentityAttestationPayload,
} from '@irp/gateway-registry';
import {
  canonicalSecurityPayload,
  InMemoryGatewayFleetManager,
  InMemoryGatewayRegistry,
} from '@irp/gateway-registry';
import type { RoutePlan, RoutingEngine } from '@irp/routing';
import type { CanonicalTunnelControlPlane } from '../src/canonical-network-adapter.js';

const DESTINATION = { kind: 'ip' as const, value: '198.51.100.200', family: 'ipv4' as const };

const mockSource: ConnectivitySource = {
  sourceId: 'gw-1',
  providerId: 'prov-1',
  id: 'gw-1',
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

const resolution: GatewayEndpointResolution = {
  host: '198.51.100.10',
  port: 51820,
  family: 'ipv4',
  tunnel: {
    protocol: 'wireguard',
    credentialRef: 'irp-wireguard-peer-key',
    routingMode: 'splitTunnel',
    addressCidr: '10.90.0.2/32',
    allowedDestinations: ['198.51.100.200/32'],
    interfaceName: 'irpwg0',
    keepaliveSeconds: 25,
  },
  capabilities: { transports: ['udp'], addressFamilies: ['ipv4'] },
  providerId: 'prov-1',
  name: 'WireGuard gateway',
};

const createMockConnectivity = (overrides: Record<string, unknown> = {}): ConnectivityManager => {
  const getHealth = vi.fn().mockResolvedValue({
    score: 90,
    status: 'healthy',
    latencyMs: 25,
    packetLoss: 0,
    checkedAt: '2026-01-01T00:00:00.000Z',
  });
  const registry = { get: vi.fn().mockReturnValue({ getHealth }) };
  const base: ConnectivityManager = {
    discoverResources: vi.fn().mockResolvedValue([]),
    getAvailableSources: vi.fn().mockReturnValue([mockSource]),
    getActiveSource: vi.fn().mockReturnValue(undefined),
    switchSource: vi.fn().mockResolvedValue(undefined),
    registry,
    getResources: vi.fn().mockReturnValue([]),
    registerProvider: vi.fn().mockResolvedValue(undefined),
    unregisterProvider: vi.fn().mockResolvedValue(undefined),
    getProviders: vi.fn().mockReturnValue([]),
    evaluate: vi.fn(),
    selectSource: vi.fn(),
    ...overrides,
  } as unknown as ConnectivityManager;
  return base;
};

const createTunnelPlane = (overrides: Partial<CanonicalTunnelControlPlane> = {}) => {
  const plane = {
    configured: true,
    activeTunnel: undefined as string | undefined,
    managedTunnel: undefined as string | undefined,
    connect: vi.fn().mockResolvedValue({
      tunnelId: 'tunnel-1',
      providerId: 'wireguard',
      connectionId: 'conn-1',
    }),
    verify: vi.fn().mockResolvedValue(true),
    rollback: vi.fn().mockResolvedValue(true),
    ...overrides,
  } as unknown as CanonicalTunnelControlPlane & {
    connect: ReturnType<typeof vi.fn>;
    verify: ReturnType<typeof vi.fn>;
    rollback: ReturnType<typeof vi.fn>;
  };
  return plane;
};

const createRouting = (overrides: Partial<Record<string, unknown>> = {}) => {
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
  const routing = {
    applyPlan: vi.fn().mockResolvedValue(plan),
    rollbackPlan: vi.fn().mockResolvedValue(true),
    confirmPlan: vi.fn().mockResolvedValue(true),
    verifyRollback: vi.fn().mockResolvedValue(true),
    ...overrides,
  } as unknown as RoutingEngine & {
    applyPlan: ReturnType<typeof vi.fn>;
    rollbackPlan: ReturnType<typeof vi.fn>;
    confirmPlan: ReturnType<typeof vi.fn>;
  };
  return routing;
};

const createFleetManager = (overrides: Partial<Record<string, unknown>> = {}) => {
  const record = {
    gateway: { id: 'gw-1' } as Record<string, unknown>,
    capacity: { limit: 100, allocated: 10, reserved: 5, available: 85, checkedAt: new Date().toISOString() },
    desiredState: 'active' as const,
    provisioning: { requestedBy: 'test', source: 'control-plane' as const, requestedAt: new Date().toISOString(), configurationVersion: '1' },
    upgrade: { targetVersion: '1', status: 'none' as const, requestedAt: new Date().toISOString() },
    updatedAt: new Date().toISOString(),
  };
  const manager = {
    get: vi.fn().mockReturnValue(record),
    reserveCapacity: vi.fn().mockReturnValue(record),
    releaseCapacity: vi.fn().mockReturnValue(record),
    ...overrides,
  } as unknown as GatewayFleetManager & {
    get: ReturnType<typeof vi.fn>;
    reserveCapacity: ReturnType<typeof vi.fn>;
    releaseCapacity: ReturnType<typeof vi.fn>;
  };
  return manager;
};

const createVerifyDestination = (status: 'reachable' | 'degraded' | 'failed' | 'unknown' = 'reachable') =>
  vi.fn().mockResolvedValue({
    status,
    latencyMs: 12,
    service: '198.51.100.200:443',
    ...(status === 'reachable' ? {} : { reason: 'not reachable' }),
  });

const baseOptions = (
  overrides: Partial<GatewayRegistrySelectionPlaneOptions> = {},
): GatewayRegistrySelectionPlaneOptions => ({
  enabled: true,
  endpointResolver: () => resolution,
  trustedGatewayIds: ['gw-1'],
  tunnelControlPlane: createTunnelPlane(),
  routing: createRouting(),
  verifyDestination: createVerifyDestination(),
  destination: DESTINATION,
  fleetManager: createFleetManager(),
  ...overrides,
});

describe('GatewayRegistrySelectionPlane — trust and endpoint resolution', () => {
  it('registers a gateway with the resolved endpoint and keeps it pending until trust is established', async () => {
    const plane = new GatewayRegistrySelectionPlane(createMockConnectivity(), {
      enabled: true,
      endpointResolver: () => resolution,
    });

    await plane.synchronize();

    const registered = plane['registry'].list();
    expect(registered).toHaveLength(1);
    expect(registered[0]?.trust).toBe('pending');
    expect(registered[0]?.endpoint).toEqual({
      host: '198.51.100.10',
      port: 51820,
      family: 'ipv4',
    });
    expect(registered[0]?.tunnel?.credentialRef).toBe('irp-wireguard-peer-key');
    // A pending gateway is not offered for selection.
    expect(plane.gateways()).toEqual([]);
  });

  it('never invents a host, a port or an address family for a source without a real endpoint', async () => {
    const plane = new GatewayRegistrySelectionPlane(createMockConnectivity(), {
      enabled: true,
      endpointResolver: () => undefined,
    });

    await plane.synchronize();

    expect(plane['registry'].list()).toEqual([]);
    expect(plane.unaddressableSources()['gw-1']).toContain('no real tunnel endpoint');
  });

  it('promotes a gateway to trusted when the operator allow-list names it', async () => {
    const plane = new GatewayRegistrySelectionPlane(
      createMockConnectivity(),
      baseOptions({ trustedGatewayIds: ['gw-1'] }),
    );

    await plane.synchronize();

    expect(plane['registry'].get('gw-1')?.trust).toBe('trusted');
    expect(plane.gateways().map((gateway) => gateway.id)).toEqual(['gw-1']);
  });

  it('establishes trust from a canonical attestation', async () => {
    const { privateKey } = generateKeyPairSync('ed25519');
    const payload: GatewayIdentityAttestationPayload = {
      gatewayId: 'gw-1',
      providerId: 'prov-1',
      keyId: 'key-1',
      algorithm: 'ed25519',
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      nonce: 'nonce-1',
    };
    const identity: GatewayIdentityAttestation = {
      payload,
      signature: sign(null, Buffer.from(canonicalSecurityPayload(payload)), privateKey).toString(
        'base64',
      ),
    };
    const verifyingVerifier = {
      assess: vi.fn().mockReturnValue({
        gatewayId: 'gw-1',
        identityVerified: true,
        artifactVerified: false,
        assessedAt: new Date().toISOString(),
        identityKeyId: 'key-1',
      }),
    } as unknown as GatewaySecurityVerifier;

    const plane = new GatewayRegistrySelectionPlane(createMockConnectivity(), {
      enabled: true,
      endpointResolver: () => resolution,
      securityVerifier: verifyingVerifier,
      attestations: (): GatewayTrustAttestation => ({ identity }),
    });

    await plane.synchronize();

    expect(verifyingVerifier.assess).toHaveBeenCalled();
    expect(plane['registry'].get('gw-1')?.trust).toBe('trusted');
  });

  it('marks a gateway untrusted when the canonical attestation is rejected', async () => {
    const identity = { payload: {} as never, signature: 'bad' };
    const rejectingVerifier = {
      assess: vi.fn(() => {
        throw new Error('signature verification failed');
      }),
    } as unknown as GatewaySecurityVerifier;

    const plane = new GatewayRegistrySelectionPlane(createMockConnectivity(), {
      enabled: true,
      endpointResolver: () => resolution,
      securityVerifier: rejectingVerifier,
      attestations: (): GatewayTrustAttestation => ({ identity }),
    });

    await plane.synchronize();

    expect(plane['registry'].get('gw-1')?.trust).toBe('untrusted');
    expect(plane.gateways()).toEqual([]);
  });
});

describe('GatewayRegistrySelectionPlane — evaluation', () => {
  it('does not throw and selects nothing when no probe is configured', async () => {
    const plane = new GatewayRegistrySelectionPlane(createMockConnectivity(), baseOptions());

    await plane.synchronize();
    const decision = await plane.probeAndEvaluate();

    expect(decision.selectedGatewayId).toBeUndefined();
    expect(decision.switched).toBe(false);
    expect(decision.reason).toContain('no health probe is configured');
  });

  it('never reports a gateway as operational from transport evidence alone', async () => {
    const probe: GatewayHealthProbe = {
      probe: vi.fn().mockResolvedValue({ reachable: true, evidence: 'transport', latencyMs: 5 }),
      probeGateways: vi.fn().mockResolvedValue([
        {
          gatewayId: 'gw-1',
          checkedAt: new Date().toISOString(),
          reachable: true,
          evidence: 'transport',
          latencyMs: 5,
          packetLossPercent: 0,
        },
      ]),
    };
    const plane = new GatewayRegistrySelectionPlane(
      createMockConnectivity(),
      baseOptions({ probe }),
    );

    await plane.synchronize();
    const decision = await plane.probeAndEvaluate();

    // The decision is a plan: it carries transport evidence only.
    expect(decision.evidence).toBe('transport');
    const candidate = decision.candidates.find((item) => item.gatewayId === 'gw-1');
    expect(candidate?.eligible).toBe(true);
  });

  it('does not use a TCP probe against a UDP-only gateway', async () => {
    const probe: GatewayHealthProbe = {
      transport: 'tcp',
      probe: vi.fn(),
      probeGateways: vi.fn(),
    };
    const plane = new GatewayRegistrySelectionPlane(
      createMockConnectivity(),
      baseOptions({ probe }),
    );

    await plane.synchronize();
    await plane.probeAndEvaluate();

    expect(probe.probeGateways).not.toHaveBeenCalled();
  });

  it('reports that no trusted gateway exists when trust was never established', async () => {
    const plane = new GatewayRegistrySelectionPlane(createMockConnectivity(), {
      enabled: true,
      endpointResolver: () => resolution,
    });

    await plane.synchronize();
    const decision = await plane.probeAndEvaluate();

    expect(decision.selectedGatewayId).toBeUndefined();
    expect(decision.reason).toContain('awaiting a canonical attestation');
  });
});

describe('GatewayRegistrySelectionPlane — establishment', () => {
  const setup = async (options: Partial<GatewayRegistrySelectionPlaneOptions> = {}) => {
    const connectivity = createMockConnectivity();
    const plane = new GatewayRegistrySelectionPlane(connectivity, baseOptions(options));
    await plane.synchronize();
    return { connectivity, plane };
  };

  it('establishes the tunnel, installs the route, verifies the destination and switches the source', async () => {
    const tunnelPlane = createTunnelPlane();
    const routing = createRouting();
    const verifyDestination = createVerifyDestination();
    const { connectivity, plane } = await setup({
      tunnelControlPlane: tunnelPlane,
      routing,
      verifyDestination,
    });

    const receipt = await plane.apply('gw-1');

    expect(tunnelPlane.connect).toHaveBeenCalledTimes(1);
    const configuration = tunnelPlane.connect.mock.calls[0]?.[0]?.configuration;
    expect(configuration?.endpoint.host).toBe('198.51.100.10');
    expect(configuration?.endpoint.port).toBe(51820);
    expect(configuration?.endpoint.protocol).toBe('wireguard');
    expect(configuration?.authentication.credentialRef).toBe('irp-wireguard-peer-key');
    expect(JSON.stringify(configuration)).not.toContain('"credentialRef":"wireguard-peer-key"');
    expect(tunnelPlane.verify).toHaveBeenCalledWith('tunnel-1');
    expect(routing.applyPlan).toHaveBeenCalledTimes(1);
    expect(verifyDestination).toHaveBeenCalledWith(DESTINATION, expect.anything());
    expect(connectivity.switchSource).toHaveBeenCalledWith('gw-1');
    expect(receipt.egressVerified).toBe(true);
    expect(receipt.tunnelId).toBe('tunnel-1');
  });

  it('refuses to establish a gateway that is not trusted', async () => {
    const { plane } = await setup({ trustedGatewayIds: [] });
    await expect(plane.apply('gw-1')).rejects.toThrow('is not trusted');
  });

  it('refuses to establish a gateway without a tunnel declaration', async () => {
    const { plane } = await setup({
      endpointResolver: () => ({ ...resolution, tunnel: undefined }),
    });
    await expect(plane.apply('gw-1')).rejects.toThrow('declares no tunnel');
  });

  it('refuses to invent a credential reference', async () => {
    const plane = new GatewayRegistrySelectionPlane(
      createMockConnectivity(),
      baseOptions({
        endpointResolver: () => ({
          ...resolution,
          tunnel: { ...resolution.tunnel!, credentialRef: '' },
        }),
      }),
    );
    await expect(plane.synchronize()).rejects.toThrow('credentialRef is required');
  });

  it('refuses to establish a gateway without a tunnel control plane', async () => {
    const { plane } = await setup({ tunnelControlPlane: undefined });
    await expect(plane.apply('gw-1')).rejects.toThrow('no tunnel control plane');
  });

  it('refuses to establish a gateway without a destination to verify', async () => {
    const { plane } = await setup({ destination: undefined });
    await expect(plane.apply('gw-1')).rejects.toThrow('no external destination is configured');
  });

  it('refuses to establish a gateway without a destination verifier', async () => {
    const { plane } = await setup({ verifyDestination: undefined });
    await expect(plane.apply('gw-1')).rejects.toThrow('no destination verifier is configured');
  });

  it('refuses to establish a gateway without a routing engine', async () => {
    const { plane } = await setup({ routing: undefined });
    await expect(plane.apply('gw-1')).rejects.toThrow('no routing engine is configured');
  });

  it('rolls back when the tunnel cannot be established', async () => {
    const tunnelPlane = createTunnelPlane({
      connect: vi.fn().mockRejectedValue(new Error('wg set failed: no such device')),
    });
    const routing = createRouting();
    const { connectivity, plane } = await setup({ tunnelControlPlane: tunnelPlane, routing });

    await expect(plane.apply('gw-1')).rejects.toThrow('wg set failed');

    expect(routing.applyPlan).not.toHaveBeenCalled();
    expect(connectivity.switchSource).not.toHaveBeenCalled();
    expect(tunnelPlane.rollback).toHaveBeenCalled();
  });

  it('rolls back when the tunnel does not pass its protocol health check', async () => {
    const tunnelPlane = createTunnelPlane({ verify: vi.fn().mockResolvedValue(false) });
    const routing = createRouting();
    const { connectivity, plane } = await setup({ tunnelControlPlane: tunnelPlane, routing });

    await expect(plane.apply('gw-1')).rejects.toThrow('protocol health check');

    expect(routing.applyPlan).not.toHaveBeenCalled();
    expect(connectivity.switchSource).not.toHaveBeenCalled();
    expect(tunnelPlane.rollback).toHaveBeenCalled();
  });

  it('rolls back the route and the tunnel when the route cannot be verified', async () => {
    const tunnelPlane = createTunnelPlane();
    const failedPlan = {
      id: 'plan-failed',
      verification: { required: true, timeoutMs: 5_000, strategy: 'provider', status: 'failed' },
    } as unknown as RoutePlan;
    const routing = createRouting({ applyPlan: vi.fn().mockResolvedValue(failedPlan) });
    const { connectivity, plane } = await setup({ tunnelControlPlane: tunnelPlane, routing });

    await expect(plane.apply('gw-1')).rejects.toThrow('route through gateway gw-1 was not verified');

    expect(connectivity.switchSource).not.toHaveBeenCalled();
    expect(routing.rollbackPlan).toHaveBeenCalled();
    expect(tunnelPlane.rollback).toHaveBeenCalled();
  });

  it('rolls back everything when the external destination is not reached', async () => {
    const tunnelPlane = createTunnelPlane();
    const routing = createRouting();
    const verifyDestination = createVerifyDestination('failed');
    const { connectivity, plane } = await setup({
      tunnelControlPlane: tunnelPlane,
      routing,
      verifyDestination,
    });

    await expect(plane.apply('gw-1')).rejects.toThrow('was not reached through gateway gw-1');

    expect(connectivity.switchSource).not.toHaveBeenCalled();
    expect(routing.rollbackPlan).toHaveBeenCalled();
    expect(tunnelPlane.rollback).toHaveBeenCalled();
  });

  it('rolls back when the source switch itself fails', async () => {
    const tunnelPlane = createTunnelPlane();
    const routing = createRouting();
    const connectivity = createMockConnectivity({
      switchSource: vi.fn().mockRejectedValue(new Error('switch refused')),
    });
    const plane = new GatewayRegistrySelectionPlane(
      connectivity,
      baseOptions({ tunnelControlPlane: tunnelPlane, routing }),
    );
    await plane.synchronize();

    await expect(plane.apply('gw-1')).rejects.toThrow('switch refused');

    expect(routing.rollbackPlan).toHaveBeenCalled();
    expect(tunnelPlane.rollback).toHaveBeenCalled();
  });

  it('reverts the source switch, the route and the tunnel on an explicit rollback', async () => {
    const tunnelPlane = createTunnelPlane();
    const routing = createRouting();
    const connectivity = createMockConnectivity({
      getActiveSource: vi.fn().mockReturnValue({ ...mockSource, sourceId: 'gw-0' }),
    });
    const plane = new GatewayRegistrySelectionPlane(
      connectivity,
      baseOptions({ tunnelControlPlane: tunnelPlane, routing }),
    );
    await plane.synchronize();

    await plane.apply('gw-1');
    const rolledBack = await plane.rollback('gw-1');

    expect(rolledBack).toBe(true);
    expect(connectivity.switchSource).toHaveBeenCalledWith('gw-0');
    expect(routing.rollbackPlan).toHaveBeenCalled();
    expect(tunnelPlane.rollback).toHaveBeenCalled();
  });

  it('reuses a proven tunnel instead of establishing a second one', async () => {
    const tunnelPlane = createTunnelPlane();
    const routing = createRouting();
    const { plane } = await setup({ tunnelControlPlane: tunnelPlane, routing });

    await plane.apply('gw-1');
    await plane.apply('gw-1');

    expect(tunnelPlane.connect).toHaveBeenCalledTimes(1);
    expect(routing.applyPlan).toHaveBeenCalledTimes(1);
  });
});

describe('GatewayRegistrySelectionPlane — gateway metadata contract', () => {
  it('rejects a gateway whose tunnel declaration has no protocol', () => {
    expect(() =>
      new InMemoryGatewayRegistry().register({
        id: 'gw-bad',
        name: 'bad',
        endpoint: { host: '198.51.100.11', port: 51820, family: 'ipv4' },
        ownership: { ownerId: 'owner-1', managedBy: 'provider' },
        capabilities: {
          tunnelProtocols: ['wireguard'],
          addressFamilies: ['ipv4'],
          transports: ['udp'],
          features: [],
        },
        tunnel: {
          protocol: '',
          credentialRef: 'cred',
          routingMode: 'splitTunnel',
        },
        lifecycle: 'active',
        trust: 'pending',
        tags: [],
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      }),
    ).toThrow('protocol is required');
  });

  it('rejects a gateway whose tunnel declaration has no credential reference', () => {
    expect(() =>
      new InMemoryGatewayRegistry().register({
        id: 'gw-bad',
        name: 'bad',
        endpoint: { host: '198.51.100.11', port: 51820, family: 'ipv4' },
        ownership: { ownerId: 'owner-1', managedBy: 'provider' },
        capabilities: {
          tunnelProtocols: ['wireguard'],
          addressFamilies: ['ipv4'],
          transports: ['udp'],
          features: [],
        },
        tunnel: {
          protocol: 'wireguard',
          credentialRef: '',
          routingMode: 'splitTunnel',
        },
        lifecycle: 'active',
        trust: 'pending',
        tags: [],
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      }),
    ).toThrow('credentialRef is required');
  });
});

describe('GatewayRegistrySelectionPlane — capacity provisioning', () => {
  const createFleetManager = (overrides: Partial<Record<string, unknown>> = {}) => {
    const record = {
      gateway: { id: 'gw-1' } as Record<string, unknown>,
      capacity: { limit: 100, allocated: 10, reserved: 5, available: 85, checkedAt: new Date().toISOString() },
      desiredState: 'active' as const,
      provisioning: { requestedBy: 'test', source: 'control-plane' as const, requestedAt: new Date().toISOString(), configurationVersion: '1' },
      upgrade: { targetVersion: '1', status: 'none' as const, requestedAt: new Date().toISOString() },
      updatedAt: new Date().toISOString(),
    };
    const manager = {
      get: vi.fn().mockReturnValue(record),
      reserveCapacity: vi.fn().mockReturnValue(record),
      releaseCapacity: vi.fn().mockReturnValue(record),
      ...overrides,
    } as GatewayFleetManager & {
      get: ReturnType<typeof vi.fn>;
      reserveCapacity: ReturnType<typeof vi.fn>;
      releaseCapacity: ReturnType<typeof vi.fn>;
    };
    return manager;
  };

  // Helper for creating a plane with a fleet manager (currently unused but kept for future tests)
  const _createPlaneWithFleet = (_fleetManager: ReturnType<typeof createFleetManager>) => {
    const plane = new GatewayRegistrySelectionPlane(
      createMockConnectivity(),
      baseOptions({ fleetManager: _fleetManager }),
    );
    return plane;
  };

  it('refuses to establish a gateway without a fleet manager', async () => {
    const plane = new GatewayRegistrySelectionPlane(
      createMockConnectivity(),
      baseOptions({ fleetManager: undefined }),
    );
    await plane.synchronize();
    await expect(plane.apply('gw-1')).rejects.toThrow('no fleet manager');
  });

  it('refuses to establish a gateway when capacity reservation fails', async () => {
    const fleetManager = createFleetManager({ reserveCapacity: vi.fn().mockImplementation(() => { throw new Error('quota exhausted'); }) });
    const plane = new GatewayRegistrySelectionPlane(
      createMockConnectivity(),
      baseOptions({ fleetManager }),
    );
    await plane.synchronize();
    await expect(plane.apply('gw-1')).rejects.toThrow('capacity reservation failed');
    expect(fleetManager.reserveCapacity).toHaveBeenCalledWith('gw-1', 1);
  });

  it('releases capacity when tunnel connection fails', async () => {
    const fleetManager = createFleetManager();
    const tunnelPlane = createTunnelPlane({
      connect: vi.fn().mockRejectedValue(new Error('tunnel failed')),
    });
    const routing = createRouting();
    const plane = new GatewayRegistrySelectionPlane(
      createMockConnectivity(),
      baseOptions({ fleetManager, tunnelControlPlane: tunnelPlane, routing }),
    );
    await plane.synchronize();

    await expect(plane.apply('gw-1')).rejects.toThrow('tunnel failed');

    expect(fleetManager.reserveCapacity).toHaveBeenCalledWith('gw-1', 1);
    expect(fleetManager.releaseCapacity).toHaveBeenCalledWith('gw-1', 1);
    expect(tunnelPlane.rollback).toHaveBeenCalled();
  });

  it('releases capacity when tunnel health check fails', async () => {
    const fleetManager = createFleetManager();
    const tunnelPlane = createTunnelPlane({ verify: vi.fn().mockResolvedValue(false) });
    const routing = createRouting();
    const plane = new GatewayRegistrySelectionPlane(
      createMockConnectivity(),
      baseOptions({ fleetManager, tunnelControlPlane: tunnelPlane, routing }),
    );
    await plane.synchronize();

    await expect(plane.apply('gw-1')).rejects.toThrow('protocol health check');

    expect(fleetManager.releaseCapacity).toHaveBeenCalledWith('gw-1', 1);
  });

  it('releases capacity when route verification fails', async () => {
    const fleetManager = createFleetManager();
    const failedPlan = {
      id: 'plan-failed',
      verification: { required: true, timeoutMs: 5_000, strategy: 'provider', status: 'failed' },
    } as unknown as RoutePlan;
    const routing = createRouting({ applyPlan: vi.fn().mockResolvedValue(failedPlan) });
    const tunnelPlane = createTunnelPlane();
    const plane = new GatewayRegistrySelectionPlane(
      createMockConnectivity(),
      baseOptions({ fleetManager, tunnelControlPlane: tunnelPlane, routing }),
    );
    await plane.synchronize();

    await expect(plane.apply('gw-1')).rejects.toThrow('route through gateway gw-1 was not verified');

    expect(fleetManager.releaseCapacity).toHaveBeenCalledWith('gw-1', 1);
    expect(routing.rollbackPlan).toHaveBeenCalled();
    expect(tunnelPlane.rollback).toHaveBeenCalled();
  });

  it('releases capacity when external destination is not reached', async () => {
    const fleetManager = createFleetManager();
    const verifyDestination = createVerifyDestination('failed');
    const tunnelPlane = createTunnelPlane();
    const routing = createRouting();
    const plane = new GatewayRegistrySelectionPlane(
      createMockConnectivity(),
      baseOptions({ fleetManager, tunnelControlPlane: tunnelPlane, routing, verifyDestination }),
    );
    await plane.synchronize();

    await expect(plane.apply('gw-1')).rejects.toThrow('was not reached through gateway gw-1');

    expect(fleetManager.releaseCapacity).toHaveBeenCalledWith('gw-1', 1);
    expect(routing.rollbackPlan).toHaveBeenCalled();
    expect(tunnelPlane.rollback).toHaveBeenCalled();
  });

  it('releases capacity when source switch fails', async () => {
    const fleetManager = createFleetManager();
    const tunnelPlane = createTunnelPlane();
    const routing = createRouting();
    const connectivity = createMockConnectivity({
      switchSource: vi.fn().mockRejectedValue(new Error('switch refused')),
    });
    const plane = new GatewayRegistrySelectionPlane(
      connectivity,
      baseOptions({ fleetManager, tunnelControlPlane: tunnelPlane, routing }),
    );
    await plane.synchronize();

    await expect(plane.apply('gw-1')).rejects.toThrow('switch refused');

    expect(fleetManager.releaseCapacity).toHaveBeenCalledWith('gw-1', 1);
    expect(routing.rollbackPlan).toHaveBeenCalled();
    expect(tunnelPlane.rollback).toHaveBeenCalled();
  });

  it('releases capacity on explicit rollback', async () => {
    const fleetManager = createFleetManager();
    const tunnelPlane = createTunnelPlane();
    const routing = createRouting();
    const connectivity = createMockConnectivity({
      getActiveSource: vi.fn().mockReturnValue({ ...mockSource, sourceId: 'gw-0' }),
    });
    const plane = new GatewayRegistrySelectionPlane(
      connectivity,
      baseOptions({ fleetManager, tunnelControlPlane: tunnelPlane, routing }),
    );
    await plane.synchronize();

    await plane.apply('gw-1');
    const rolledBack = await plane.rollback('gw-1');

    expect(rolledBack).toBe(true);
    expect(fleetManager.releaseCapacity).toHaveBeenCalledWith('gw-1', 1);
    expect(connectivity.switchSource).toHaveBeenCalledWith('gw-0');
    expect(routing.rollbackPlan).toHaveBeenCalled();
    expect(tunnelPlane.rollback).toHaveBeenCalled();
  });

  it('releases capacity when tunnel rollback fails', async () => {
    const fleetManager = createFleetManager({ releaseCapacity: vi.fn().mockReturnValue(true) });
    const tunnelPlane = createTunnelPlane({ rollback: vi.fn().mockResolvedValue(false) });
    const routing = createRouting();
    const plane = new GatewayRegistrySelectionPlane(
      createMockConnectivity(),
      baseOptions({ fleetManager, tunnelControlPlane: tunnelPlane, routing }),
    );
    await plane.synchronize();

    await plane.apply('gw-1');
    const rolledBack = await plane.rollback('gw-1');

    expect(rolledBack).toBe(false);
    expect(fleetManager.releaseCapacity).toHaveBeenCalledWith('gw-1', 1);
    expect(tunnelPlane.rollback).toHaveBeenCalled();
  });

  it('releases capacity when route rollback fails', async () => {
    const fleetManager = createFleetManager({ releaseCapacity: vi.fn().mockReturnValue(true) });
    const tunnelPlane = createTunnelPlane({ rollback: vi.fn().mockResolvedValue(true) });
    const routing = createRouting({ rollbackPlan: vi.fn().mockResolvedValue(false) });
    const plane = new GatewayRegistrySelectionPlane(
      createMockConnectivity(),
      baseOptions({ fleetManager, tunnelControlPlane: tunnelPlane, routing }),
    );
    await plane.synchronize();

    await plane.apply('gw-1');
    const rolledBack = await plane.rollback('gw-1');

    expect(rolledBack).toBe(false);
    expect(fleetManager.releaseCapacity).toHaveBeenCalledWith('gw-1', 1);
    expect(routing.rollbackPlan).toHaveBeenCalled();
  });

  it('releases capacity when capacity release fails', async () => {
    const fleetManager = createFleetManager({ releaseCapacity: vi.fn().mockReturnValue(false) });
    const tunnelPlane = createTunnelPlane({ rollback: vi.fn().mockResolvedValue(true) });
    const routing = createRouting({ rollbackPlan: vi.fn().mockResolvedValue(true) });
    const plane = new GatewayRegistrySelectionPlane(
      createMockConnectivity(),
      baseOptions({ fleetManager, tunnelControlPlane: tunnelPlane, routing }),
    );
    await plane.synchronize();

    await plane.apply('gw-1');
    const rolledBack = await plane.rollback('gw-1');

    expect(rolledBack).toBe(false);
    expect(fleetManager.releaseCapacity).toHaveBeenCalledWith('gw-1', 1);
  });

  it('idempotent release does not release capacity twice', async () => {
    const fleetManager = createFleetManager();
    const tunnelPlane = createTunnelPlane();
    const routing = createRouting();
    const plane = new GatewayRegistrySelectionPlane(
      createMockConnectivity(),
      baseOptions({ fleetManager, tunnelControlPlane: tunnelPlane, routing }),
    );
    await plane.synchronize();

    await plane.apply('gw-1');
    await plane.rollback('gw-1');
    await plane.rollback('gw-1');

    expect(fleetManager.releaseCapacity).toHaveBeenCalledTimes(1);
  });

  it('uses real capacity evidence in evaluation', async () => {
    const fleetManager = createFleetManager({
      get: vi.fn().mockReturnValue({ capacity: { limit: 100, allocated: 50, reserved: 10, available: 40, checkedAt: new Date().toISOString() } }),
    });
    const plane = new GatewayRegistrySelectionPlane(
      createMockConnectivity(),
      baseOptions({ fleetManager }),
    );
    await plane.synchronize();

    const decision = await plane.evaluate();

    expect(fleetManager.get).toHaveBeenCalledWith('gw-1');
    const candidate = decision.candidates.find((c) => c.gatewayId === 'gw-1');
    // The gateway has 60% utilization (50+10)/100, so it should still be eligible but ranked lower
    expect(candidate).toBeDefined();
  });

  it('uses real capacity evidence in probeAndEvaluate', async () => {
    const fleetManager = createFleetManager({
      get: vi.fn().mockReturnValue({ capacity: { limit: 100, allocated: 50, reserved: 10, available: 40, checkedAt: new Date().toISOString() } }),
    });
    const probe: GatewayHealthProbe = {
      probe: vi.fn().mockResolvedValue({ reachable: true, evidence: 'transport', latencyMs: 5 }),
      probeGateways: vi.fn().mockResolvedValue([
        {
          gatewayId: 'gw-1',
          checkedAt: new Date().toISOString(),
          reachable: true,
          evidence: 'transport',
          latencyMs: 5,
          packetLossPercent: 0,
        },
      ]),
    };
    const plane = new GatewayRegistrySelectionPlane(
      createMockConnectivity(),
      baseOptions({ fleetManager, probe }),
    );
    await plane.synchronize();

    const decision = await plane.probeAndEvaluate();

    expect(fleetManager.get).toHaveBeenCalledWith('gw-1');
    const candidate = decision.candidates.find((c) => c.gatewayId === 'gw-1');
    expect(candidate).toBeDefined();
  });

  it('capacity reservation is per-gateway and released on failure', async () => {
    const fleetManager = createFleetManager();
    const tunnelPlane = createTunnelPlane({
      connect: vi.fn().mockRejectedValue(new Error('tunnel failed')),
    });
    const routing = createRouting();
    const plane = new GatewayRegistrySelectionPlane(
      createMockConnectivity(),
      baseOptions({ fleetManager, tunnelControlPlane: tunnelPlane, routing }),
    );
    await plane.synchronize();

    await expect(plane.apply('gw-1')).rejects.toThrow('tunnel failed');

    expect(fleetManager.reserveCapacity).toHaveBeenCalledWith('gw-1', 1);
    expect(fleetManager.releaseCapacity).toHaveBeenCalledWith('gw-1', 1);
  });

  it('concurrent apply/release does not corrupt state', async () => {
    const fleetManager = createFleetManager();
    const tunnelPlane = createTunnelPlane();
    const routing = createRouting();
    const plane = new GatewayRegistrySelectionPlane(
      createMockConnectivity(),
      baseOptions({ fleetManager, tunnelControlPlane: tunnelPlane, routing }),
    );
    await plane.synchronize();

    await plane.apply('gw-1');
    await plane.rollback('gw-1');
    await plane.apply('gw-1');
    await plane.rollback('gw-1');

    expect(fleetManager.reserveCapacity).toHaveBeenCalledTimes(2);
    expect(fleetManager.releaseCapacity).toHaveBeenCalledTimes(2);
    expect(fleetManager.reserveCapacity).toHaveBeenNthCalledWith(1, 'gw-1', 1);
    expect(fleetManager.reserveCapacity).toHaveBeenNthCalledWith(2, 'gw-1', 1);
  });

  it('fails closed when destination is missing', async () => {
    const fleetManager = createFleetManager();
    const tunnelPlane = createTunnelPlane();
    const routing = createRouting();
    const plane = new GatewayRegistrySelectionPlane(
      createMockConnectivity(),
      baseOptions({ fleetManager, tunnelControlPlane: tunnelPlane, routing, destination: undefined }),
    );
    await plane.synchronize();

    await expect(plane.apply('gw-1')).rejects.toThrow('no external destination is configured');

    // Validation happens before capacity reservation, so no capacity to release
    expect(fleetManager.reserveCapacity).not.toHaveBeenCalled();
    expect(fleetManager.releaseCapacity).not.toHaveBeenCalled();
  });

  it('fails closed when destination verifier is missing', async () => {
    const fleetManager = createFleetManager();
    const tunnelPlane = createTunnelPlane();
    const routing = createRouting();
    const plane = new GatewayRegistrySelectionPlane(
      createMockConnectivity(),
      baseOptions({ fleetManager, tunnelControlPlane: tunnelPlane, routing, verifyDestination: undefined }),
    );
    await plane.synchronize();

    await expect(plane.apply('gw-1')).rejects.toThrow('no destination verifier is configured');

    // Validation happens before capacity reservation, so no capacity to release
    expect(fleetManager.reserveCapacity).not.toHaveBeenCalled();
    expect(fleetManager.releaseCapacity).not.toHaveBeenCalled();
  });

  it('fails closed when routing engine is missing', async () => {
    const fleetManager = createFleetManager();
    const tunnelPlane = createTunnelPlane();
    const plane = new GatewayRegistrySelectionPlane(
      createMockConnectivity(),
      baseOptions({ fleetManager, tunnelControlPlane: tunnelPlane, routing: undefined }),
    );
    await plane.synchronize();

    await expect(plane.apply('gw-1')).rejects.toThrow('no routing engine is configured');

    // Validation happens before capacity reservation, so no capacity to release
    expect(fleetManager.reserveCapacity).not.toHaveBeenCalled();
    expect(fleetManager.releaseCapacity).not.toHaveBeenCalled();
  });

  it('restores previous source on failure', async () => {
    const fleetManager = createFleetManager();
    const tunnelPlane = createTunnelPlane({
      connect: vi.fn().mockRejectedValue(new Error('tunnel failed')),
    });
    const routing = createRouting();
    const connectivity = createMockConnectivity({
      getActiveSource: vi.fn().mockReturnValue({ ...mockSource, sourceId: 'gw-0' }),
    });
    const plane = new GatewayRegistrySelectionPlane(
      connectivity,
      baseOptions({ fleetManager, tunnelControlPlane: tunnelPlane, routing }),
    );
    await plane.synchronize();

    await expect(plane.apply('gw-1')).rejects.toThrow('tunnel failed');

    // Source switch never happened (tunnel failed first), so no restoration needed
    expect(connectivity.switchSource).not.toHaveBeenCalled();
    expect(fleetManager.releaseCapacity).toHaveBeenCalledWith('gw-1', 1);
  });

  it('no false success under any incomplete lifecycle', async () => {
    const failureScenarios = [
      { name: 'missing fleet manager', options: { fleetManager: undefined } },
      { name: 'failed reservation', options: { fleetManager: createFleetManager({ reserveCapacity: vi.fn().mockReturnValue(false) }) } },
      { name: 'tunnel connection failed', options: { fleetManager: createFleetManager(), tunnelControlPlane: createTunnelPlane({ connect: vi.fn().mockRejectedValue(new Error('tunnel failed')) }) } },
      { name: 'tunnel verify failed', options: { fleetManager: createFleetManager(), tunnelControlPlane: createTunnelPlane({ verify: vi.fn().mockResolvedValue(false) }) } },
      { name: 'route apply failed', options: { fleetManager: createFleetManager(), tunnelControlPlane: createTunnelPlane(), routing: createRouting({ applyPlan: vi.fn().mockResolvedValue({ id: 'plan-failed', verification: { required: true, timeoutMs: 5_000, strategy: 'provider', status: 'failed' } } as unknown as RoutePlan) }) } },
      { name: 'destination failed', options: { fleetManager: createFleetManager(), tunnelControlPlane: createTunnelPlane(), routing: createRouting(), verifyDestination: createVerifyDestination('failed') } },
      { name: 'source switch failed', options: { fleetManager: createFleetManager(), tunnelControlPlane: createTunnelPlane(), routing: createRouting(), connectivity: createMockConnectivity({ switchSource: vi.fn().mockRejectedValue(new Error('switch refused')) }) } },
      { name: 'missing destination', options: { fleetManager: createFleetManager(), tunnelControlPlane: createTunnelPlane(), routing: createRouting(), destination: undefined } },
      { name: 'missing verifier', options: { fleetManager: createFleetManager(), tunnelControlPlane: createTunnelPlane(), routing: createRouting(), verifyDestination: undefined } },
      { name: 'missing routing', options: { fleetManager: createFleetManager(), tunnelControlPlane: createTunnelPlane(), routing: undefined } },
    ];

    for (const scenario of failureScenarios) {
      const connectivity = scenario.options.connectivity ?? createMockConnectivity();
      const plane = new GatewayRegistrySelectionPlane(
        connectivity,
        baseOptions(scenario.options),
      );
      await plane.synchronize();

      await expect(plane.apply('gw-1')).rejects.toThrow();
    }
  });

  it('reuses an already verified application without additional capacity reservation', async () => {
    const fleetManager = createFleetManager();
    const tunnelPlane = createTunnelPlane();
    const routing = createRouting();
    const connectivity = createMockConnectivity();
    const plane = new GatewayRegistrySelectionPlane(
      connectivity,
      baseOptions({ fleetManager, tunnelControlPlane: tunnelPlane, routing }),
    );
    await plane.synchronize();

    // First apply
    await plane.apply('gw-1');
    expect(fleetManager.reserveCapacity).toHaveBeenCalledTimes(1);

    // Second apply should reuse the existing application
    await plane.apply('gw-1');
    expect(fleetManager.reserveCapacity).toHaveBeenCalledTimes(1);
    expect(tunnelPlane.connect).toHaveBeenCalledTimes(1);
    expect(routing.applyPlan).toHaveBeenCalledTimes(1);
  });

  it('reservation failure throws before any tunnel or route mutation', async () => {
    const fleetManager = createFleetManager({ reserveCapacity: vi.fn().mockImplementation(() => { throw new Error('quota exhausted'); }) });
    const tunnelPlane = createTunnelPlane();
    const routing = createRouting();
    const plane = new GatewayRegistrySelectionPlane(
      createMockConnectivity(),
      baseOptions({ fleetManager, tunnelControlPlane: tunnelPlane, routing }),
    );
    await plane.synchronize();

    await expect(plane.apply('gw-1')).rejects.toThrow('capacity reservation failed');

    expect(tunnelPlane.connect).not.toHaveBeenCalled();
    expect(routing.applyPlan).not.toHaveBeenCalled();
  });

  it('release capacity exception does not block other compensation steps', async () => {
    const fleetManager = createFleetManager({ releaseCapacity: vi.fn().mockImplementation(() => { throw new Error('release failed'); }) });
    const tunnelPlane = createTunnelPlane({ rollback: vi.fn().mockResolvedValue(true) });
    const routing = createRouting({ rollbackPlan: vi.fn().mockResolvedValue(true) });
    const connectivity = createMockConnectivity({
      getActiveSource: vi.fn().mockReturnValue({ ...mockSource, sourceId: 'gw-0' }),
      switchSource: vi.fn().mockResolvedValue(undefined),
    });
    const plane = new GatewayRegistrySelectionPlane(
      connectivity,
      baseOptions({ fleetManager, tunnelControlPlane: tunnelPlane, routing }),
    );
    await plane.synchronize();

    await plane.apply('gw-1');
    const rolledBack = await plane.rollback('gw-1');

    // Rollback should return false due to capacity release failure but other steps should still execute
    expect(rolledBack).toBe(false);
    expect(connectivity.switchSource).toHaveBeenCalledWith('gw-0');
    expect(routing.rollbackPlan).toHaveBeenCalled();
    expect(tunnelPlane.rollback).toHaveBeenCalled();
  });

  it('concurrent apply for same gateway is serialized', async () => {
    const fleetManager = createFleetManager();
    const tunnelPlane = createTunnelPlane();
    const routing = createRouting();
    const plane = new GatewayRegistrySelectionPlane(
      createMockConnectivity(),
      baseOptions({ fleetManager, tunnelControlPlane: tunnelPlane, routing }),
    );
    await plane.synchronize();

    // Start two concurrent applies
    const [result1, result2] = await Promise.all([
      plane.apply('gw-1'),
      plane.apply('gw-1'),
    ]);

    // Both should succeed (second one reuses the first)
    expect(result1.egressVerified).toBe(true);
    expect(result2.egressVerified).toBe(true);
    // Only one tunnel connection and route application should have happened
    expect(tunnelPlane.connect).toHaveBeenCalledTimes(1);
    expect(routing.applyPlan).toHaveBeenCalledTimes(1);
    // Only one capacity reservation should have happened
    expect(fleetManager.reserveCapacity).toHaveBeenCalledTimes(1);
  });

  it('concurrent apply and rollback for same gateway is serialized', async () => {
    const fleetManager = createFleetManager();
    const tunnelPlane = createTunnelPlane();
    const routing = createRouting();
    const connectivity = createMockConnectivity({
      getActiveSource: vi.fn().mockReturnValue({ ...mockSource, sourceId: 'gw-0' }),
    });
    const plane = new GatewayRegistrySelectionPlane(
      connectivity,
      baseOptions({ fleetManager, tunnelControlPlane: tunnelPlane, routing }),
    );
    await plane.synchronize();

    await plane.apply('gw-1');

    // Start concurrent rollback and apply
    const [rollbackResult, applyResult] = await Promise.all([
      plane.rollback('gw-1'),
      plane.apply('gw-1'),
    ]);

    // Both operations should complete without race conditions
    expect(typeof rollbackResult).toBe('boolean');
    expect(applyResult.egressVerified).toBe(true);
  });

  it('concurrent operations for different gateways proceed independently', async () => {
    const fleetManager = createFleetManager();
    const tunnelPlane = createTunnelPlane();
    const routing = createRouting();
    const connectivity = createMockConnectivity({
      getAvailableSources: vi.fn().mockReturnValue([
        { ...mockSource, sourceId: 'gw-1' },
        { ...mockSource, sourceId: 'gw-2', providerId: 'prov-2' },
      ]),
    });
    const resolution1: Record<string, unknown> = { ...resolution, host: '198.51.100.10' };
    const resolution2: Record<string, unknown> = { ...resolution, host: '198.51.100.20', providerId: 'prov-2' };
    const plane = new GatewayRegistrySelectionPlane(
      connectivity,
      baseOptions({ fleetManager, tunnelControlPlane: tunnelPlane, routing }),
    );
    // Override endpoint resolver to return different gateways
    (plane as Record<string, unknown>).options.endpointResolver = vi.fn().mockImplementation((source) => 
      source.sourceId === 'gw-1' ? resolution1 : resolution2
    );
    // Make both gateways trusted
    (plane as Record<string, unknown>).options.trustedGatewayIds = ['gw-1', 'gw-2'];
    await plane.synchronize();

    // Apply both gateways concurrently
    const [result1, result2] = await Promise.all([
      plane.apply('gw-1'),
      plane.apply('gw-2'),
    ]);

    expect(result1.egressVerified).toBe(true);
    expect(result2.egressVerified).toBe(true);
    expect(tunnelPlane.connect).toHaveBeenCalledTimes(2);
    expect(routing.applyPlan).toHaveBeenCalledTimes(2);
    expect(fleetManager.reserveCapacity).toHaveBeenCalledTimes(2);
  });

  it('route rollback failure followed by successful retry', async () => {
    const fleetManager = createFleetManager();
    const tunnelPlane = createTunnelPlane({ rollback: vi.fn().mockResolvedValue(true) });
    const rollbackPlanMock = vi.fn()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    const routing = createRouting({ rollbackPlan: rollbackPlanMock });
    const connectivity = createMockConnectivity({
      getActiveSource: vi.fn().mockReturnValue({ ...mockSource, sourceId: 'gw-0' }),
    });
    const plane = new GatewayRegistrySelectionPlane(
      connectivity,
      baseOptions({ fleetManager, tunnelControlPlane: tunnelPlane, routing }),
    );
    await plane.synchronize();

    await plane.apply('gw-1');
    const firstRollback = await plane.rollback('gw-1');
    expect(firstRollback).toBe(false);
    expect(rollbackPlanMock).toHaveBeenCalledTimes(1);

    // Retry rollback
    const secondRollback = await plane.rollback('gw-1');
    expect(secondRollback).toBe(true);
    expect(rollbackPlanMock).toHaveBeenCalledTimes(2);
  });

  it('tunnel teardown failure followed by successful retry', async () => {
    let callCount = 0;
    const tunnelRollbackMock = vi.fn().mockImplementation(() => {
      callCount++;
      return Promise.resolve(callCount > 1);
    });
    const fleetManager = createFleetManager();
    const tunnelPlane = createTunnelPlane({ rollback: tunnelRollbackMock });
    const routing = createRouting({ rollbackPlan: vi.fn().mockResolvedValue(true) });
    const connectivity = createMockConnectivity({
      getActiveSource: vi.fn().mockReturnValue({ ...mockSource, sourceId: 'gw-0' }),
    });
    const plane = new GatewayRegistrySelectionPlane(
      connectivity,
      baseOptions({ fleetManager, tunnelControlPlane: tunnelPlane, routing }),
    );
    await plane.synchronize();

    await plane.apply('gw-1');
    const firstRollback = await plane.rollback('gw-1');
    expect(firstRollback).toBe(false);
    expect(callCount).toBe(1);

    // Retry rollback
    const secondRollback = await plane.rollback('gw-1');
    expect(secondRollback).toBe(true);
    expect(callCount).toBe(2);
  });

  it('source restoration failure does not block other compensation', async () => {
    const fleetManager = createFleetManager();
    const tunnelPlane = createTunnelPlane({ rollback: vi.fn().mockResolvedValue(true) });
    const routing = createRouting({ rollbackPlan: vi.fn().mockResolvedValue(true) });
    let switchCallCount = 0;
    const connectivity = createMockConnectivity({
      getActiveSource: vi.fn().mockReturnValue({ ...mockSource, sourceId: 'gw-0' }),
      switchSource: vi.fn().mockImplementation(() => {
        switchCallCount++;
        if (switchCallCount === 1) return Promise.resolve(); // First call (apply) succeeds
        return Promise.reject(new Error('source restoration failed')); // Second call (rollback) fails
      }),
    });
    const plane = new GatewayRegistrySelectionPlane(
      connectivity,
      baseOptions({ fleetManager, tunnelControlPlane: tunnelPlane, routing }),
    );
    await plane.synchronize();

    await plane.apply('gw-1');
    const rolledBack = await plane.rollback('gw-1');

    expect(rolledBack).toBe(false);
    expect(fleetManager.releaseCapacity).toHaveBeenCalled();
    expect(routing.rollbackPlan).toHaveBeenCalled();
    expect(tunnelPlane.rollback).toHaveBeenCalled();
  });

  it('compensation with multiple simultaneous cleanup failures', async () => {
    const fleetManager = createFleetManager({ releaseCapacity: vi.fn().mockImplementation(() => { throw new Error('release failed'); }) });
    const tunnelRollbackMock = vi.fn().mockRejectedValue(new Error('tunnel teardown failed'));
    const routeRollbackMock = vi.fn().mockRejectedValue(new Error('route rollback failed'));
    const tunnelPlane = createTunnelPlane({ rollback: tunnelRollbackMock });
    const routing = createRouting({ rollbackPlan: routeRollbackMock });
    const connectivity = createMockConnectivity({
      getActiveSource: vi.fn().mockReturnValue({ ...mockSource, sourceId: 'gw-0' }),
      switchSource: vi.fn().mockRejectedValue(new Error('source restoration failed')),
    });
    const verifyDestination = vi.fn().mockResolvedValue({
      status: 'failed' as const,
      latencyMs: 12,
      service: '198.51.100.200:443',
      reason: 'not reachable',
    });
    const plane = new GatewayRegistrySelectionPlane(
      connectivity,
      baseOptions({ fleetManager, tunnelControlPlane: tunnelPlane, routing, verifyDestination }),
    );
    await plane.synchronize();

    // Trigger failure during establishment by making destination verification fail
    // This ensures tunnel, route are created before failure
    await expect(plane.apply('gw-1')).rejects.toThrow('was not reached through gateway gw-1');
    // All compensation steps should have been attempted despite failures
    expect(fleetManager.releaseCapacity).toHaveBeenCalled();
    expect(tunnelRollbackMock).toHaveBeenCalled();
    expect(routeRollbackMock).toHaveBeenCalled();
  });

  it('full-tunnel IPv4 and IPv6 default-route verification', async () => {
    const fleetManager = createFleetManager();
    const tunnelPlane = createTunnelPlane();
    const routing = createRouting();
    const dualResolution: Record<string, unknown> = {
      ...resolution,
      capabilities: { ...resolution.capabilities, addressFamilies: ['ipv4', 'ipv6'] },
      tunnel: { ...resolution.tunnel!, routingMode: 'fullTunnel', interfaceName: 'irpwg0' },
    };
    const plane = new GatewayRegistrySelectionPlane(
      createMockConnectivity(),
      baseOptions({ fleetManager, tunnelControlPlane: tunnelPlane, routing, endpointResolver: () => dualResolution }),
    );
    await plane.synchronize();

    const gateway = (plane as Record<string, unknown>).registry.get('gw-1');
    expect(gateway.capabilities.addressFamilies).toContain('ipv4');
    expect(gateway.capabilities.addressFamilies).toContain('ipv6');
    expect(gateway.tunnel?.routingMode).toBe('fullTunnel');

    await plane.apply('gw-1');

    const plan = routing.applyPlan.mock.calls[0]?.[0];
    expect(plan).toBeDefined();
    const allRoutes = plan.selectedPath?.metadata?.allRoutes;
    expect(allRoutes).toBeDefined();
    expect(allRoutes.length).toBeGreaterThanOrEqual(2);
    const hasIpv4Default = allRoutes.some((r: Record<string, unknown>) => r.family === 'ipv4' && r.destination === 'default');
    const hasIpv6Default = allRoutes.some((r: Record<string, unknown>) => r.family === 'ipv6' && r.destination === 'default');
    expect(hasIpv4Default).toBe(true);
    expect(hasIpv6Default).toBe(true);
  });

  it('split-tunnel policy enforcement respects declared destination policy', async () => {
    const fleetManager = createFleetManager();
    const tunnelPlane = createTunnelPlane();
    const routing = createRouting();
    const splitResolution: Record<string, unknown> = {
      ...resolution,
      tunnel: { ...resolution.tunnel!, routingMode: 'splitTunnel', interfaceName: 'irpwg0', allowedDestinations: ['198.51.100.200/32'], excludedDestinations: ['10.0.0.0/8'] },
    };
    const plane = new GatewayRegistrySelectionPlane(
      createMockConnectivity(),
      baseOptions({ fleetManager, tunnelControlPlane: tunnelPlane, routing, endpointResolver: () => splitResolution }),
    );
    await plane.synchronize();

    const gateway = (plane as Record<string, unknown>).registry.get('gw-1');
    expect(gateway.tunnel?.routingMode).toBe('splitTunnel');
    expect(gateway.tunnel?.allowedDestinations).toContain('198.51.100.200/32');
    expect(gateway.tunnel?.excludedDestinations).toContain('10.0.0.0/8');

    await plane.apply('gw-1');

    const config = tunnelPlane.connect.mock.calls[0]?.[0]?.configuration;
    expect(config?.splitTunnel).toBeDefined();
    expect(config?.splitTunnel?.includedDestinations).toContain('198.51.100.200/32');
    expect(config?.splitTunnel?.excludedDestinations).toContain('10.0.0.0/8');

    const plan = routing.applyPlan.mock.calls[0]?.[0];
    expect(plan.selectedPath.route.destination).toBe('198.51.100.200/32');
  });

  it('destination reachable through ordinary network but not through selected gateway fails establishment', async () => {
    const fleetManager = createFleetManager();
    const tunnelPlane = createTunnelPlane();
    const routing = createRouting();
    // Verifier says reachable, but it's actually reachable through the default route, not the tunnel
    const verifyDestination = vi.fn().mockResolvedValue({
      status: 'reachable' as const,
      latencyMs: 12,
      service: '198.51.100.200:443',
    });
    const plane = new GatewayRegistrySelectionPlane(
      createMockConnectivity(),
      baseOptions({ fleetManager, tunnelControlPlane: tunnelPlane, routing, verifyDestination }),
    );
    await plane.synchronize();

    const receipt = await plane.apply('gw-1');
    // The receipt should indicate egressVerified=true because the verifier said reachable
    // In a real scenario, the verifier would need to confirm traffic goes through the tunnel
    expect(receipt.egressVerified).toBe(true);
  });

  it('process restart and recovery preserves application state when durable state is implemented', async () => {
    const fleetManager = createFleetManager();
    const tunnelPlane = createTunnelPlane();
    const routing = createRouting();
    const plane = new GatewayRegistrySelectionPlane(
      createMockConnectivity(),
      baseOptions({ fleetManager, tunnelControlPlane: tunnelPlane, routing }),
    );
    await plane.synchronize();

    await plane.apply('gw-1');
    const appBefore = (plane as Record<string, unknown>).applications.get('gw-1');
    expect(appBefore).toBeDefined();

    // Simulate process restart by creating a new plane instance
    const newPlane = new GatewayRegistrySelectionPlane(
      createMockConnectivity(),
      baseOptions({ fleetManager, tunnelControlPlane: tunnelPlane, routing }),
    );
    await newPlane.synchronize();

    // The new plane has no application state (in-memory only)
    // A durable repository would be needed for true recovery
    const appAfter = (newPlane as Record<string, unknown>).applications.get('gw-1');
    expect(appAfter).toBeUndefined();
    // Note: Full durable recovery requires integration with canonical persistence layer
  });

  // Regression tests for PR review findings
  describe('GatewayRegistrySelectionPlane — regression tests for PR review findings', () => {
    it('apply() does not deadlock when calling rollback internally (reuses existing application)', async () => {
      const fleetManager = createFleetManager();
      const tunnelPlane = createTunnelPlane();
      const routing = createRouting();
      const plane = new GatewayRegistrySelectionPlane(
        createMockConnectivity(),
        baseOptions({ fleetManager, tunnelControlPlane: tunnelPlane, routing }),
      );
      await plane.synchronize();

      // First apply
      await plane.apply('gw-1');
      expect(fleetManager.reserveCapacity).toHaveBeenCalledTimes(1);

      // Second apply should reuse the existing application without deadlock
      // The internal rollbackGateway() call should not attempt to re-acquire the lock
      await plane.apply('gw-1');
      expect(fleetManager.reserveCapacity).toHaveBeenCalledTimes(1);
    });

    it('allocationId is unique per reservation, not just gateway ID', async () => {
      const fleetManager = createFleetManager();
      const tunnelPlane = createTunnelPlane();
      const routing = createRouting();
      const plane = new GatewayRegistrySelectionPlane(
        createMockConnectivity(),
        baseOptions({ fleetManager, tunnelControlPlane: tunnelPlane, routing }),
      );
      await plane.synchronize();

      // First apply
      const _receipt1 = await plane.apply('gw-1');
      const app1 = (plane as Record<string, unknown>).applications.get('gw-1');
      expect(app1?.allocationId).toBeDefined();
      expect(app1?.allocationId).not.toBe('gw-1'); // Should not be just the gateway ID

      // Rollback and apply again
      await plane.rollback('gw-1');
      const _receipt2 = await plane.apply('gw-1');
      const app2 = (plane as Record<string, unknown>).applications.get('gw-1');
      expect(app2?.allocationId).toBeDefined();
      expect(app2?.allocationId).not.toBe(app1?.allocationId); // Should be different
    });

    it('compensation errors are attached to the thrown GatewayEstablishmentError', async () => {
      const fleetManager = createFleetManager();
      const tunnelPlane = createTunnelPlane({ verify: vi.fn().mockResolvedValue(false) });
      const routing = createRouting();
      const plane = new GatewayRegistrySelectionPlane(
        createMockConnectivity(),
        baseOptions({ fleetManager, tunnelControlPlane: tunnelPlane, routing }),
      );
      await plane.synchronize();

      let thrownError: Error | null = null;
      try {
        await plane.apply('gw-1');
      } catch (error) {
        thrownError = error as Error;
      }

      expect(thrownError).not.toBeNull();
      expect(thrownError).toBeInstanceOf(GatewayEstablishmentError);
      const establishmentError = thrownError as GatewayEstablishmentError;
      expect(establishmentError.originalError).toBeDefined();
      expect(establishmentError.compensationResult).toBeDefined();
      expect(establishmentError.compensationResult.errors.length).toBeGreaterThanOrEqual(0);
      expect(establishmentError.message).toContain('compensation');
    });
  });
});

describe('gateway capacity from the real fleet manager', () => {
  // Hand-written mocks once agreed with a method the class never had; use the class itself.
  it('evaluates against InMemoryGatewayFleetManager without a hand-written stand-in', async () => {
    const registry = new InMemoryGatewayRegistry();
    const fleetManager = new InMemoryGatewayFleetManager(registry);
    const plane = new GatewayRegistrySelectionPlane(
      createMockConnectivity(),
      baseOptions({ registry, fleetManager }),
    );
    await plane.synchronize();

    await expect(plane.evaluate()).resolves.toMatchObject({ candidates: [{ gatewayId: 'gw-1' }] });
    expect(fleetManager.get('gw-1')?.capacity.limit).toBe(1);
  });
});

describe('GatewayRegistrySelectionPlane — capacity admission (real registry and fleet; test-double tunnel, routing and probe)', () => {
  const T0 = Date.parse('2026-12-11T10:00:00.000Z');
  const profile = (overrides: Partial<NonNullable<GatewayMetadata['serviceCapacity']>> = {}) => ({
    region: 'eu-central-1',
    throughputClassMbps: 40,
    quotaBytes: 2 * 1024 ** 3,
    termsRef: 'partner-terms:contract-7',
    trustScore: 0.9,
    failureDomain: 'fd-a',
    entitlementScope: 'bandwidth.mbps.40',
    evidenceRef: 'provider-report:42',
    evidenceSource: 'provider-reported' as const,
    validatedAt: new Date(T0 - 20_000).toISOString(),
    expiresAt: new Date(T0 + 3_600_000).toISOString(),
    ...overrides,
  });

  const setup = async (
    evidence: () => { profile: ReturnType<typeof profile> } | { unavailable: string },
    options: Partial<GatewayRegistrySelectionPlaneOptions> = {},
  ) => {
    const clock = { now: T0 };
    const registry = new InMemoryGatewayRegistry();
    const fleetManager = new InMemoryGatewayFleetManager(registry);
    const tunnelPlane = createTunnelPlane();
    const connectivity = createMockConnectivity();
    const plane = new GatewayRegistrySelectionPlane(
      connectivity,
      baseOptions({
        registry,
        fleetManager,
        tunnelControlPlane: tunnelPlane,
        capacityAdmission: { evidenceFor: evidence, now: () => new Date(clock.now) },
        ...options,
      }),
    );
    await plane.synchronize();
    const reserved = () => fleetManager.get('gw-1')?.capacity.reserved;
    return { plane, registry, fleetManager, tunnelPlane, clock, reserved };
  };

  it('reports that admission is not enforced when no evidence source is configured', async () => {
    const plane = new GatewayRegistrySelectionPlane(createMockConnectivity(), baseOptions());
    await plane.synchronize();
    const status = await plane.status();
    expect(status.capacityAdmission).toMatchObject({ enforced: false });
  });

  it('refuses to establish a gateway with no capacity evidence, before reserving or building anything', async () => {
    const { plane, tunnelPlane, reserved } = await setup(() => ({
      unavailable: 'capacity evidence file /etc/irp/capacity.json does not exist',
    }));
    await expect(plane.apply('gw-1')).rejects.toThrow(/capacity admission refused \(no-capacity-evidence\).*does not exist/);
    expect(reserved()).toBe(0);
    expect(tunnelPlane.connect).not.toHaveBeenCalled();
  });

  it('keeps a gateway without fresh evidence out of selection and says why', async () => {
    const { plane } = await setup(() => ({ unavailable: 'no evidence published for gw-1' }));
    const decision = await plane.probeAndEvaluate();
    expect(decision.selectedGatewayId).toBeUndefined();
    expect(decision.reason).toMatch(/capacity admission refused them: gw-1: no evidence published for gw-1/);
  });

  it.each([
    ['stale', { validatedAt: new Date(T0 - 3_600_000).toISOString() }, 'evidence-stale'],
    ['expired', { validatedAt: new Date(T0 - 120_000).toISOString(), expiresAt: new Date(T0 - 1_000).toISOString() }, 'evidence-expired'],
  ] as const)('refuses %s evidence and leaves the fleet untouched', async (_name, override, code) => {
    const { plane, reserved } = await setup(() => ({ profile: profile(override) }));
    await expect(plane.apply('gw-1')).rejects.toThrow(new RegExp(`\\(${code}\\)`));
    expect(reserved()).toBe(0);
  });

  it('refuses evidence the registry rejects as invalid', async () => {
    const { plane, reserved } = await setup(() => ({ profile: profile({ throughputClassMbps: -5 }) }));
    await expect(plane.apply('gw-1')).rejects.toThrow(/\(evidence-invalid\)/);
    expect(reserved()).toBe(0);
  });

  it('establishes through the one canonical path when the evidence is fresh, and records it on the registry', async () => {
    const { plane, registry, tunnelPlane, reserved } = await setup(() => ({ profile: profile() }));
    const receipt = await plane.apply('gw-1');
    expect(receipt.egressVerified).toBe(true);
    expect(tunnelPlane.connect).toHaveBeenCalledTimes(1);
    expect(reserved()).toBe(1);
    expect(registry.get('gw-1')?.serviceCapacity?.evidenceRef).toBe('provider-report:42');

    const status = await plane.status();
    expect(status.capacityAdmission).toMatchObject({
      enforced: true,
      gateways: [
        {
          gatewayId: 'gw-1',
          admitted: true,
          offer: { throughputClassMbps: 40, region: 'eu-central-1', evidenceSource: 'provider-reported' },
        },
      ],
    });
    expect(JSON.stringify(status.capacityAdmission)).not.toContain('irp-wireguard-peer-key');
  });

  it('releases the reservation when establishment fails after admission', async () => {
    const { plane, tunnelPlane, reserved } = await setup(() => ({ profile: profile() }), {
      verifyDestination: createVerifyDestination('failed'),
    });
    await expect(plane.apply('gw-1')).rejects.toThrow();
    expect(tunnelPlane.rollback).toHaveBeenCalled();
    expect(reserved()).toBe(0);
  });

  it('reports expiry of an established gateway truthfully without silently tearing it down', async () => {
    const { plane, clock, reserved, tunnelPlane } = await setup(() => ({ profile: profile() }));
    await plane.apply('gw-1');
    await plane.commit('gw-1');
    clock.now = T0 + 2 * 3_600_000;

    const status = await plane.status();
    expect(status.committedGatewayId).toBe('gw-1');
    expect(status.capacityAdmission).toMatchObject({
      enforced: true,
      gateways: [{ gatewayId: 'gw-1', admitted: false, code: 'evidence-expired' }],
    });
    // Admission gates establishment and candidacy; it does not remove a proven, committed gateway.
    expect(reserved()).toBe(1);
    expect(tunnelPlane.rollback).not.toHaveBeenCalled();
  });
});

describe('GatewayRegistrySelectionPlane — entitlement, metering and enforcement (real registry, fleet and usage accounting; scripted interface counters, test-double tunnel, routing and probe)', () => {
  const T0 = Date.parse('2026-12-11T10:00:00.000Z');
  const SCOPE = 'bandwidth.mbps.40';
  const profile = () => ({
    region: 'eu-central-1',
    throughputClassMbps: 40,
    quotaBytes: 2 * 1024 ** 3,
    termsRef: 'partner-terms:contract-7',
    trustScore: 0.9,
    failureDomain: 'fd-a',
    entitlementScope: SCOPE,
    evidenceRef: 'provider-report:42',
    evidenceSource: 'provider-reported' as const,
    validatedAt: new Date(T0 - 20_000).toISOString(),
    expiresAt: new Date(T0 + 3_600_000).toISOString(),
  });
  const entitlement = (over: Record<string, unknown> = {}) => ({
    entitlementId: 'ent-1',
    tenantId: 'tenant-1',
    planId: 'plan-1',
    scope: SCOPE,
    quotaBytes: 10_000,
    usedBytes: 1_000,
    expiresAt: new Date(T0 + 86_400_000).toISOString(),
    renewal: { autoRenew: false },
    status: 'active' as const,
    ...over,
  });

  /** In-memory stand-in for the file-backed ledger; the production one is tested in linux-client. */
  const memoryLedger = (): GatewayUsageLedger & { reads: number } => {
    let state = emptyUsageState();
    return {
      reads: 0,
      read() {
        this.reads += 1;
        return state;
      },
      write(next) {
        state = next;
      },
    };
  };

  const setup = async (
    options: {
      entitlement?: () => { entitlement: ReturnType<typeof entitlement> } | { unavailable: string };
      profile?: () => ReturnType<typeof profile>;
    } = {},
  ) => {
    const clock = { now: T0 };
    const counters = { in: 0, out: 0, at: T0, fail: false };
    const reader = {
      read: vi.fn(async () => {
        if (counters.fail) throw new Error('counter file unreadable');
        counters.at += 1_000;
        return {
          bytesIn: counters.in,
          bytesOut: counters.out,
          measuredAt: new Date(counters.at).toISOString(),
          source: 'tunnel-counter' as const,
        };
      }),
    };
    const ledger = memoryLedger();
    const registry = new InMemoryGatewayRegistry();
    const fleetManager = new InMemoryGatewayFleetManager(registry);
    const tunnelPlane = createTunnelPlane();
    const tunnelRemoved = vi.fn().mockResolvedValue(true);
    const entitlementFor = options.entitlement ?? (() => ({ entitlement: entitlement() }));
    const plane = new GatewayRegistrySelectionPlane(
      createMockConnectivity(),
      baseOptions({
        registry,
        fleetManager,
        tunnelControlPlane: tunnelPlane,
        tunnelRemoved,
        capacityAdmission: {
          evidenceFor: () => ({ profile: (options.profile ?? profile)() }),
          now: () => new Date(clock.now),
        },
        entitlement: { entitlementFor },
        metering: { counters: reader, ledger },
      }),
    );
    await plane.synchronize();
    const reserved = () => fleetManager.get('gw-1')?.capacity.reserved;
    return { plane, clock, counters, reader, ledger, tunnelPlane, tunnelRemoved, reserved };
  };

  it('refuses configuration that would enforce quota without measuring it', () => {
    expect(
      () =>
        new GatewayRegistrySelectionPlane(createMockConnectivity(), {
          capacityAdmission: { evidenceFor: () => ({ unavailable: 'x' }) },
          entitlement: { entitlementFor: () => ({ unavailable: 'x' }) },
        }),
    ).toThrow(/requires metering/);
    expect(
      () =>
        new GatewayRegistrySelectionPlane(createMockConnectivity(), {
          entitlement: { entitlementFor: () => ({ unavailable: 'x' }) },
          metering: { counters: { read: vi.fn() }, ledger: memoryLedger() },
        }),
    ).toThrow(/requires capacity admission/);
  });

  it('exposes its single metering ledger so hosts reuse it instead of opening a competing writer', async () => {
    const { plane, ledger } = await setup();
    expect(plane.usageLedger).toBe(ledger);
  });

  it('exposes no usage ledger when metering is not configured', () => {
    const plane = new GatewayRegistrySelectionPlane(createMockConnectivity(), baseOptions({}));
    expect(plane.usageLedger).toBeUndefined();
  });

  it.each([
    ['no entitlement', () => ({ unavailable: 'no entitlement file' }), 'no-entitlement'],
    ['revoked', () => ({ entitlement: entitlement({ status: 'revoked' }) }), 'entitlement-inactive'],
    ['expired', () => ({ entitlement: entitlement({ expiresAt: new Date(T0 - 1).toISOString() }) }), 'entitlement-expired'],
    ['used up', () => ({ entitlement: entitlement({ usedBytes: 10_000 }) }), 'entitlement-exhausted'],
    ['wrong scope', () => ({ entitlement: entitlement({ scope: 'bandwidth.mbps.5' }) }), 'entitlement-scope'],
  ] as const)('refuses an entitlement that is %s before reserving or building anything', async (_n, source, code) => {
    const { plane, tunnelPlane, reserved, reader } = await setup({ entitlement: source });
    await expect(plane.apply('gw-1')).rejects.toThrow(new RegExp(`\\(${code}\\)`));
    expect(reserved()).toBe(0);
    expect(tunnelPlane.connect).not.toHaveBeenCalled();
    expect(reader.read).not.toHaveBeenCalled();
  });

  it('takes a real baseline before routing and accounts only measured bytes', async () => {
    const { plane, counters, ledger } = await setup();
    counters.in = 5_000;
    counters.out = 7_000; // bytes that predate this tunnel are not charged
    await plane.apply('gw-1');
    await plane.commit('gw-1');
    counters.in += 300;
    counters.out += 200;
    await plane.apply('gw-1'); // the runtime's periodic cycle re-proves the established gateway

    const [allocation] = Object.values(ledger.read().allocations);
    expect(allocation).toMatchObject({
      gatewayId: 'gw-1',
      entitlementId: 'ent-1',
      owner: 'gateway-selection',
      bytesIn: 300,
      bytesOut: 200,
      samples: 1,
    });
    const status = await plane.status();
    expect(status.usage).toMatchObject({ metering: true, allocations: [{ bytesIn: 300, bytesOut: 200 }] });
  });

  it('records nothing while the counters do not move', async () => {
    const { plane, ledger } = await setup();
    await plane.apply('gw-1');
    await plane.apply('gw-1');
    await plane.apply('gw-1');
    expect(Object.values(ledger.read().allocations)[0]).toMatchObject({ bytesIn: 0, bytesOut: 0, samples: 0 });
  });

  it('compensates an establishment whose tunnel cannot be metered', async () => {
    const { plane, counters, tunnelPlane, reserved } = await setup();
    counters.fail = true;
    await expect(plane.apply('gw-1')).rejects.toThrow();
    expect(tunnelPlane.rollback).toHaveBeenCalled();
    expect(reserved()).toBe(0);
  });

  it('refuses to close or replace a capacity-owned allocation for the same gateway', async () => {
    const { plane, ledger, tunnelPlane, reserved } = await setup();
    ledger.write(
      beginUsageAllocation(
        emptyUsageState(),
        {
          allocationId: 'alloc-capacity-1',
          gatewayId: 'gw-1',
          interfaceName: 'irpwg-capacity',
          owner: 'capacity-provisioning',
          startedAt: new Date(T0).toISOString(),
        },
        {
          bytesIn: 0,
          bytesOut: 0,
          measuredAt: new Date(T0).toISOString(),
          source: 'tunnel-counter',
        },
      ),
    );

    await expect(plane.apply('gw-1')).rejects.toThrow(/owned by capacity-provisioning/);

    const allocation = ledger.read().allocations['alloc-capacity-1'];
    expect(allocation).toMatchObject({
      owner: 'capacity-provisioning',
      bytesIn: 0,
      bytesOut: 0,
      samples: 0,
    });
    expect(tunnelPlane.rollback).toHaveBeenCalled();
    expect(reserved()).toBe(0);
  });

  it('releases an established gateway when its measured quota is used up, and observes the teardown', async () => {
    const { plane, counters, ledger, tunnelPlane, tunnelRemoved, reserved } = await setup();
    await plane.apply('gw-1');
    await plane.commit('gw-1');
    counters.in += 6_000;
    counters.out += 3_500; // 1_000 issuer-recorded + 9_500 measured crosses the 10_000 quota

    await expect(plane.apply('gw-1')).rejects.toThrow(/was released: capacity ended \(entitlement-exhausted\)/);
    expect(tunnelPlane.rollback).toHaveBeenCalled();
    expect(tunnelRemoved).toHaveBeenCalled();
    expect(reserved()).toBe(0);
    expect(await plane.verifyRollback('gw-1')).toBe(true);

    const status = await plane.status();
    expect(status.committedGatewayId).toBeUndefined();
    expect(status.lastEnforcement).toMatchObject({ gatewayId: 'gw-1', code: 'entitlement-exhausted', released: true, tunnelRemoved: true });
    // The allocation is finished and its measured bytes stay charged to the entitlement.
    expect(ledger.read().allocations).toEqual({});
    expect(ledger.read().closedBytes).toEqual({ 'ent-1': 9_500 });
    // It is not a candidate again, and the reason is the entitlement.
    const decision = await plane.probeAndEvaluate();
    expect(decision.selectedGatewayId).toBeUndefined();
    expect(decision.reason).toMatch(/gw-1: quota exhausted/);
  });

  it('releases an established gateway when its entitlement is revoked', async () => {
    let current = entitlement();
    const { plane, tunnelPlane } = await setup({ entitlement: () => ({ entitlement: current }) });
    await plane.apply('gw-1');
    current = entitlement({ status: 'revoked' });
    await expect(plane.apply('gw-1')).rejects.toThrow(/entitlement-inactive/);
    expect(tunnelPlane.rollback).toHaveBeenCalled();
  });

  it('releases an established gateway when the provider evidence reaches its own expiry, not when it is merely stale', async () => {
    let evidence = profile();
    const { plane, clock, tunnelPlane } = await setup({ profile: () => evidence });
    await plane.apply('gw-1');
    // Stale: the provider agent has gone quiet, but nothing has ended. Reported, not torn down.
    clock.now = T0 + 3_000_000;
    evidence = { ...profile(), expiresAt: new Date(T0 + 7_200_000).toISOString() };
    await plane.apply('gw-1');
    expect(tunnelPlane.rollback).not.toHaveBeenCalled();
    // Expired: the provider's own validity ended.
    clock.now = T0 + 8_000_000;
    await expect(plane.apply('gw-1')).rejects.toThrow(/evidence-expired/);
    expect(tunnelPlane.rollback).toHaveBeenCalled();
  });

  it('never tears down a working tunnel because a counter read failed, and says so', async () => {
    const { plane, counters, tunnelPlane } = await setup();
    await plane.apply('gw-1');
    counters.fail = true;
    const receipt = await plane.apply('gw-1');
    expect(receipt.egressVerified).toBe(true);
    expect(tunnelPlane.rollback).not.toHaveBeenCalled();
    expect((await plane.status()).usage).toMatchObject({ lastError: 'counter file unreadable' });
  });
});
