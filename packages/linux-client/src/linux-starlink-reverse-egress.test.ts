import { describe, expect, it, vi } from 'vitest';
import {
  TunnelProviderRegistry,
  type Tunnel,
  type TunnelConfiguration,
  type TunnelConnection,
  type TunnelHealth,
  type TunnelProvider,
} from '@irp/tunnel';
import {
  StarlinkReverseEgressManager,
  type ReverseEgressCredentialStore,
  type ReverseEgressDestinationVerifier,
  type ReverseEgressRouteController,
  type ReverseEgressRouteInput,
  type StarlinkReverseEgressEnrollment,
} from './linux-starlink-reverse-egress.js';

const enrollment: StarlinkReverseEgressEnrollment = {
  gatewayId: 'starlink-gw-1',
  endpoint: '198.51.100.10:51820',
  credentialRef: 'irp-reverse-credential',
  peerPublicKey: 'k'.repeat(43) + '=',
  allowedIPs: ['203.0.113.0/24'],
  interfaceName: 'irpwg0',
  addressCidr: '10.90.0.2/32',
  keepaliveSeconds: 25,
  trusted: true,
  enabled: true,
};

const healthy: TunnelHealth = {
  status: 'healthy',
  connectivity: true,
  handshake: true,
  keepalive: true,
  routeReachable: true,
  dnsReachable: true,
  authenticated: true,
  checkedAt: '2026-12-18T00:00:00.000Z',
  leakProtection: 'protected',
};

class FakeWireGuardProvider implements TunnelProvider {
  readonly id = 'wireguard';
  readonly type = 'vpn' as const;
  readonly protocol = 'wireguard' as const;
  readonly capabilities = ['splitRouting' as const];
  readonly endpoints = [];
  readonly supportedScopes = ['system' as const];
  readonly supportedRoutingModes = ['splitTunnel' as const];
  createCalls: TunnelConfiguration[] = [];
  connectCalls = 0;
  disconnectCalls = 0;
  destroyCalls = 0;
  failConnectCount = 0;
  failDisconnect = false;
  failDestroy = false;
  events: string[];

  constructor(events: string[]) {
    this.events = events;
  }

  async healthCheck() {
    return { status: 'healthy' as const, checkedAt: healthy.checkedAt };
  }

  async create(config: TunnelConfiguration): Promise<Tunnel> {
    this.events.push('create');
    this.createCalls.push(config);
    return {
      id: 'tunnel-1',
      type: 'vpn',
      providerId: this.id,
      endpoint: config.endpoint,
      state: 'configured',
      capabilities: config.capabilities,
      securityProfile: config.securityProfile,
      configuration: config,
      health: healthy,
      metadata: {},
    };
  }

  async connect(tunnel: Tunnel): Promise<TunnelConnection> {
    this.events.push('connect');
    this.connectCalls += 1;
    if (this.failConnectCount > 0) {
      this.failConnectCount -= 1;
      throw new Error('handshake failed');
    }
    return {
      id: 'connection-1',
      tunnelId: tunnel.id,
      state: 'connected',
      statistics: {
        bytesSent: 0,
        bytesReceived: 0,
        packetsSent: 0,
        packetsReceived: 0,
        handshakeCount: 1,
        reconnectCount: 0,
        uptimeMs: 0,
      },
    };
  }

  async disconnect(): Promise<void> {
    this.events.push('disconnect');
    this.disconnectCalls += 1;
    if (this.failDisconnect) throw new Error('disconnect refused');
  }

  async destroy(): Promise<void> {
    this.events.push('destroy');
    this.destroyCalls += 1;
    if (this.failDestroy) throw new Error('destroy refused');
  }
}

class FakeRouteController implements ReverseEgressRouteController {
  applied: ReverseEgressRouteInput[] = [];
  removed: ReverseEgressRouteInput[] = [];
  failApply = false;
  failRemove = false;
  events: string[];

  constructor(events: string[]) {
    this.events = events;
  }

  async applySplitRoutes(input: ReverseEgressRouteInput): Promise<void> {
    this.events.push('apply-routes');
    if (this.failApply) throw new Error('route apply failed');
    this.applied.push(input);
  }

  async removeSplitRoutes(input: ReverseEgressRouteInput): Promise<void> {
    this.events.push('remove-routes');
    if (this.failRemove) throw new Error('route removal failed');
    this.removed.push(input);
  }
}

function buildHarness(
  options: {
    verifyResult?: () => boolean | Promise<boolean>;
    underlayResult?: () => boolean;
  } = {},
) {
  const events: string[] = [];
  const provider = new FakeWireGuardProvider(events);
  const registry = new TunnelProviderRegistry();
  registry.register(provider);
  const routes = new FakeRouteController(events);
  const credentialStore: ReverseEgressCredentialStore = {
    getCredentials: vi.fn(async (ref: string) =>
      ref === enrollment.credentialRef
        ? { privateKey: 'private-key', publicKey: 'public-key' }
        : undefined,
    ),
  };
  const verifier: ReverseEgressDestinationVerifier = {
    verify: vi.fn(async (_input: ReverseEgressRouteInput) => {
      events.push('verify-destination');
      return (await options.verifyResult?.()) ?? true;
    }),
  };
  const manager = new StarlinkReverseEgressManager(enrollment, registry, {
    timeoutMs: 100,
    reconnectAttempts: 2,
    reconnectDelayMs: 0,
    credentialStore,
    routeController: routes,
    destinationVerifier: verifier,
    underlayProbe: async () => {
      events.push('probe-underlay');
      return options.underlayResult?.() ?? true;
    },
  });
  return { manager, provider, registry, routes, credentialStore, verifier, events };
}

describe('StarlinkReverseEgressManager validation', () => {
  it('validates enrollment endpoint, CIDRs, trust and allowed prefixes', () => {
    const registry = new TunnelProviderRegistry();
    const make = (overrides: Partial<StarlinkReverseEgressEnrollment>) =>
      new StarlinkReverseEgressManager({ ...enrollment, ...overrides }, registry);
    expect(() => make({ endpoint: 'relay.example.com:51820' })).toThrow(/literal/);
    expect(() => make({ endpoint: '198.51.100.10' })).toThrow(/host:port/);
    expect(() => make({ endpoint: '198.51.100.10:70000' })).toThrow(/port/);
    expect(() => make({ addressCidr: '10.90.0.2' })).toThrow(/prefix length/);
    expect(() => make({ allowedIPs: [] })).toThrow(/allowedIPs/);
    expect(() => make({ allowedIPs: ['not-a-cidr'] })).toThrow(/CIDR/);
    expect(() => make({ trusted: false })).toThrow(/trusted/);
    expect(() =>
      make({
        endpoint: '[2001:db8::1]:51820',
        addressCidr: 'fd00::2/128',
        allowedIPs: ['2001:db8:abcd::/48'],
      }),
    ).not.toThrow();
  });

  it('fails closed unless credentials, route controller and verifier are injected', async () => {
    const registry = new TunnelProviderRegistry();
    const provider = new FakeWireGuardProvider([]);
    registry.register(provider);
    const base = new StarlinkReverseEgressManager(enrollment, registry);
    await expect(base.establish()).rejects.toThrow(/credential store/);

    const withCredentials = new StarlinkReverseEgressManager(enrollment, registry, {
      credentialStore: {
        getCredentials: async () => ({ privateKey: 'private', publicKey: 'public' }),
      },
    });
    await expect(withCredentials.establish()).rejects.toThrow(/split-route controller/);

    const withRoutes = new StarlinkReverseEgressManager(enrollment, registry, {
      credentialStore: {
        getCredentials: async () => ({ privateKey: 'private', publicKey: 'public' }),
      },
      routeController: new FakeRouteController([]),
    });
    await expect(withRoutes.establish()).rejects.toThrow(/destination verifier/);
    expect(provider.createCalls).toEqual([]);
  });

  it('rejects when the credential reference cannot be resolved', async () => {
    const { manager, provider, routes, events } = buildHarness();
    const unavailable = new StarlinkReverseEgressManager(
      enrollment,
      manager['tunnelRegistry'] as never,
      {
        credentialStore: { getCredentials: async () => undefined },
        routeController: routes,
        destinationVerifier: { verify: async () => true },
        underlayProbe: async () => true,
      },
    );
    await expect(unavailable.establish()).rejects.toThrow(/could not be resolved/);
    expect(provider.createCalls).toEqual([]);
    expect(events).toEqual([]);
  });
});

describe('StarlinkReverseEgressManager lifecycle', () => {
  it('establishes through WireGuard, applies split routes, verifies, and tears down', async () => {
    const { manager, provider, routes, verifier, events } = buildHarness();
    const established = await manager.establish();
    expect(established).toMatchObject({
      tunnelId: 'connection-1',
      interfaceName: 'irpwg0',
      underlayReachable: true,
      destinationVerified: true,
    });
    expect(provider.createCalls).toHaveLength(1);
    expect(provider.createCalls[0]).toMatchObject({
      routingMode: 'splitTunnel',
      splitTunnel: {
        includedDestinations: ['203.0.113.0/24'],
        excludedDestinations: [],
        precedence: 'include',
      },
      endpoint: {
        host: '198.51.100.10',
        port: 51820,
        protocol: 'wireguard',
        addressFamily: 'ipv4',
      },
    });
    expect(routes.applied).toEqual([
      { gatewayId: 'starlink-gw-1', interfaceName: 'irpwg0', allowedIPs: ['203.0.113.0/24'] },
    ]);
    expect(verifier.verify).toHaveBeenCalledTimes(1);
    expect(events).toEqual([
      'create',
      'connect',
      'probe-underlay',
      'apply-routes',
      'verify-destination',
    ]);
    expect(manager.getState()).toMatchObject({
      configured: true,
      activeTunnel: 'connection-1',
      interfaceName: 'irpwg0',
      underlayReachable: true,
      destinationVerified: true,
      revoked: false,
      enabled: true,
    });

    await expect(manager.verify()).resolves.toBe(true);
    await expect(manager.teardown()).resolves.toBe(true);
    expect(provider.disconnectCalls).toBe(1);
    expect(provider.destroyCalls).toBe(1);
    expect(routes.removed).toHaveLength(1);
    expect(manager.getState()).toMatchObject({
      configured: true,
      activeTunnel: undefined,
      interfaceName: undefined,
      underlayReachable: false,
      destinationVerified: false,
    });
  });

  it('rolls back tunnel and split routes when destination verification fails', async () => {
    let verified = false;
    const { manager, provider, routes, events } = buildHarness({
      verifyResult: () => verified,
    });
    await expect(manager.establish()).rejects.toThrow(/destination verification failed/);
    expect(provider.disconnectCalls).toBe(1);
    expect(provider.destroyCalls).toBe(1);
    expect(routes.removed).toHaveLength(1);
    expect(events).toContain('remove-routes');
    expect(manager.getState().activeTunnel).toBeUndefined();
    expect(manager.getState().destinationVerified).toBe(false);
    verified = true;
  });

  it('rolls back when route application fails and reports cleanup failures', async () => {
    const { manager, provider, routes } = buildHarness();
    routes.failApply = true;
    routes.failRemove = true;
    await expect(manager.establish()).rejects.toThrow(/split destination route application failed/);
    expect(provider.disconnectCalls).toBe(1);
    expect(provider.destroyCalls).toBe(1);
    expect(manager.getLastError()).toContain('route removal failed');
    expect(manager.getState().activeTunnel).toBeUndefined();
  });

  it('retries WireGuard connect up to the configured limit', async () => {
    const { manager, provider } = buildHarness();
    provider.failConnectCount = 1;
    await expect(manager.establish()).resolves.toMatchObject({ tunnelId: 'connection-1' });
    expect(provider.connectCalls).toBe(2);
  });

  it('destroys the tunnel when every connect attempt fails', async () => {
    const { manager, provider } = buildHarness();
    provider.failConnectCount = 2;
    await expect(manager.establish()).rejects.toThrow(/failed to establish WireGuard tunnel/);
    expect(provider.connectCalls).toBe(2);
    expect(provider.destroyCalls).toBe(1);
    expect(provider.disconnectCalls).toBe(0);
    expect(manager.getState().activeTunnel).toBeUndefined();
  });

  it('surfaces teardown failures instead of reporting success', async () => {
    const { manager, provider } = buildHarness();
    await manager.establish();
    provider.failDisconnect = true;
    await expect(manager.teardown()).resolves.toBe(false);
    expect(manager.getLastError()).toContain('disconnect failed');
    expect(manager.getState().activeTunnel).toBe('connection-1');
    provider.failDisconnect = false;
    await expect(manager.teardown()).resolves.toBe(true);
    expect(manager.getLastError()).toBeUndefined();
    expect(manager.getState().activeTunnel).toBeUndefined();
  });

  it('honors revocation immediately and refuses re-establishment', async () => {
    const { manager, provider, routes } = buildHarness();
    await manager.establish();
    await expect(manager.revoke()).resolves.toBe(true);
    expect(provider.disconnectCalls).toBe(1);
    expect(provider.destroyCalls).toBe(1);
    expect(routes.removed).toHaveLength(1);
    expect(manager.getState()).toMatchObject({
      configured: false,
      activeTunnel: undefined,
      revoked: true,
      enabled: false,
    });
    await expect(manager.establish()).rejects.toThrow(/not valid/);
  });

  it('re-arms the reconnect timer until stopped or revoked', async () => {
    vi.useFakeTimers();
    try {
      const { manager } = buildHarness();
      manager.startReconnectTimer();
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(1);
      await manager.revoke();
      expect(vi.getTimerCount()).toBe(0);
      manager.startReconnectTimer();
      expect(vi.getTimerCount()).toBe(1);
      manager.stopReconnectTimer();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
