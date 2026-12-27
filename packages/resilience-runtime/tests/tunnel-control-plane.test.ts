import { describe, expect, it } from 'vitest';
import {
  TunnelProviderRegistry,
  type Endpoint,
  type Tunnel,
  type TunnelConfiguration,
  type TunnelConnection,
  type TunnelHealth,
  type TunnelProvider,
} from '@irp/tunnel';
import { TunnelRegistryControlPlane } from '../src/tunnel/tunnel-control-plane.js';

const endpoint: Endpoint = {
  host: 'vpn.example.com',
  port: 443,
  protocol: 'custom',
  addressFamily: 'dual',
  metadata: {},
};
const health: TunnelHealth = {
  status: 'healthy',
  connectivity: true,
  handshake: true,
  keepalive: true,
  routeReachable: true,
  dnsReachable: true,
  authenticated: true,
  checkedAt: new Date().toISOString(),
  leakProtection: 'protected',
  latencyMs: 25,
};
const config: TunnelConfiguration = {
  endpoint,
  routingMode: 'fullTunnel',
  scope: 'system',
  dnsMode: 'insideTunnel',
  authentication: { type: 'credentials', credentialRef: 'secret:vpn' },
  credentialRef: 'secret:vpn',
  securityProfile: 'strict',
  capabilities: ['ipv4', 'tcp', 'fullTunnel', 'systemWide', 'authentication', 'healthCheck'],
  keepalive: { enabled: true, intervalMs: 30000, timeoutMs: 5000 },
  mtu: { configuredMtu: 1420, validationStatus: 'valid' },
  timeoutMs: 30000,
  retryLimit: 2,
};

class HealthyProvider implements TunnelProvider {
  readonly id = 'provider-a';
  readonly type = 'vpn' as const;
  readonly protocol = 'custom' as const;
  readonly capabilities = config.capabilities;
  readonly endpoints = [endpoint];
  readonly supportedScopes = ['system' as const];
  readonly supportedRoutingModes = ['fullTunnel' as const];
  async healthCheck(): Promise<TunnelHealth> {
    return health;
  }
  async create(c: TunnelConfiguration): Promise<Tunnel> {
    return {
      id: 'tun-a',
      type: 'vpn',
      providerId: this.id,
      endpoint: c.endpoint,
      state: 'configured',
      capabilities: c.capabilities,
      securityProfile: c.securityProfile,
      configuration: c,
      health,
      metadata: {},
    };
  }
  async connect(t: Tunnel): Promise<TunnelConnection> {
    return {
      id: 'conn-a',
      tunnelId: t.id,
      state: 'connected',
      establishedAt: new Date().toISOString(),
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
  async disconnect(): Promise<void> {}
  async destroy(): Promise<void> {}
  async inspectInterfaceIdentity(tunnelId: string) {
    return { tunnelId, interfaceName: 'wg-a', status: 'owned' as const };
  }
}

class HealthyProviderB extends HealthyProvider {
  override readonly id = 'provider-b';
  readonly createdConfigurations: TunnelConfiguration[] = [];
  override async create(c: TunnelConfiguration): Promise<Tunnel> {
    this.createdConfigurations.push(c);
    const tunnel = await super.create(c);
    return { ...tunnel, id: 'tun-b', providerId: this.id };
  }
  override async connect(t: Tunnel): Promise<TunnelConnection> {
    const connection = await super.connect(t);
    return { ...connection, tunnelId: t.id };
  }
  override async inspectInterfaceIdentity(tunnelId: string) {
    return { tunnelId, interfaceName: 'wg-b', status: 'owned' as const };
  }
}

class FailingConnectProviderB extends HealthyProviderB {
  override async connect(_tunnel: Tunnel): Promise<TunnelConnection> {
    throw new Error('simulated provider connect failure');
  }
}

class FailingCreateProviderB extends HealthyProviderB {
  override async create(_configuration: TunnelConfiguration): Promise<Tunnel> {
    throw new Error('simulated provider configure failure');
  }
}
const buildPlane = (options?: {
  enabled?: boolean;
  providerId?: string;
  configuration?: TunnelConfiguration;
}) => {
  const registry = new TunnelProviderRegistry();
  registry.register(new HealthyProvider());
  const plane = new TunnelRegistryControlPlane(registry, {
    enabled: true,
    providerId: 'provider-a',
    configuration: config,
    ...options,
  });
  return plane;
};

describe('TunnelRegistryControlPlane', () => {
  it('is configured only when enabled with a provider and configuration', () => {
    expect(
      new TunnelRegistryControlPlane(new TunnelProviderRegistry(), { enabled: false }).configured,
    ).toBe(false);
    expect(
      new TunnelRegistryControlPlane(new TunnelProviderRegistry(), {
        enabled: true,
        providerId: 'missing',
        configuration: config,
      }).configured,
    ).toBe(false);
    expect(buildPlane().configured).toBe(true);
  });

  it('connects through the registry-managed provider and verifies health', async () => {
    const plane = buildPlane();
    const connection = await plane.connect();
    expect(connection).toMatchObject({
      tunnelId: 'tun-a',
      providerId: 'provider-a',
      connectionId: 'conn-a',
    });
    expect(plane.activeTunnel).toBe('tun-a');
    await expect(plane.verify('tun-a')).resolves.toBe(true);
  });

  it('returns the actual provider-established interface identity for the managed tunnel', async () => {
    const plane = buildPlane();
    // Before connect there is no managed tunnel, so no identity can be established.
    await expect(plane.inspectInterfaceIdentity('tun-a')).resolves.toBeUndefined();

    const connection = await plane.connect();
    expect(connection.interfaceName).toBe('wg-a');
    await expect(plane.inspectInterfaceIdentity('tun-a')).resolves.toEqual({
      tunnelId: 'tun-a',
      interfaceName: 'wg-a',
      status: 'owned',
    });
    // Identity is only ever reported for the exact managed tunnel.
    await expect(plane.inspectInterfaceIdentity('some-other-tunnel')).resolves.toBeUndefined();
  });

  it('fails closed when not configured', async () => {
    const plane = buildPlane({ enabled: false });
    await expect(plane.connect()).rejects.toThrow(/not configured/);
    await expect(plane.verify('tun-a')).resolves.toBe(false);
  });

  it('rolls back by disconnecting the active tunnel', async () => {
    const plane = buildPlane();
    await plane.connect();
    await expect(plane.rollback()).resolves.toBe(true);
    expect(plane.activeTunnel).toBeUndefined();
    await expect(plane.rollback()).resolves.toBe(true);
  });

  it('does not throw on non-existent tunnels for verification', async () => {
    const plane = buildPlane();
    await expect(plane.verify('missing')).resolves.toBe(false);
  });

  it('connects and verifies through an authorized non-primary provider (enrolled gateways)', async () => {
    const registry = new TunnelProviderRegistry();
    registry.register(new HealthyProvider());
    registry.register(new HealthyProviderB());
    const plane = new TunnelRegistryControlPlane(registry, {
      enabled: true,
      providerId: 'provider-a',
      providerIds: ['provider-a', 'provider-b'],
      providerIdForGateway: (gatewayId) => (gatewayId === 'gw-b' ? 'provider-b' : 'provider-a'),
      configuration: config,
    });

    const connection = await plane.connect({ providerId: 'provider-b', configuration: config });
    expect(connection.providerId).toBe('provider-b');
    expect(connection.interfaceName).toBe('wg-b');
    // Verification goes to the tunnel's own provider, not the primary.
    await expect(plane.verify('tun-b')).resolves.toBe(true);

    const adopted = new TunnelRegistryControlPlane(registry, {
      enabled: true,
      providerId: 'provider-a',
      providerIds: ['provider-a', 'provider-b'],
      providerIdForGateway: (gatewayId) => (gatewayId === 'gw-b' ? 'provider-b' : 'provider-a'),
      configuration: config,
    });
    await expect(adopted.connect({ providerId: 'provider-c' })).rejects.toThrow(/not authorized/);
  });

  it('registers additional providers with per-provider configuration and reconnects only the managed provider', async () => {
    const registry = new TunnelProviderRegistry();
    registry.register(new HealthyProvider());
    const plane = new TunnelRegistryControlPlane(registry, {
      enabled: true,
      providerId: 'provider-a',
      configuration: config,
    });
    const secondary = new HealthyProviderB();
    const secondaryConfiguration: TunnelConfiguration = {
      ...config,
      endpoint: { ...endpoint, host: 'tor-bootstrap.example.net', port: 9250 },
      routingMode: 'fullTunnel',
      scope: 'system',
      capabilities: [...config.capabilities],
    };

    plane.registerProvider(secondary, secondaryConfiguration);
    const connection = await plane.connect({ providerId: 'provider-b' });

    expect(connection).toMatchObject({ tunnelId: 'tun-b', providerId: 'provider-b' });
    expect(secondary.createdConfigurations).toEqual([secondaryConfiguration]);
    await expect(plane.verify('tun-b')).resolves.toBe(true);
    await plane.commit();
    await expect(plane.reconnect({ providerId: 'provider-b', tunnelId: 'tun-b' })).resolves.toMatchObject({
      tunnelId: 'tun-b',
      providerId: 'provider-b',
    });
    await expect(plane.reconnect({ providerId: 'provider-a' })).rejects.toThrow(/does not own/);
  });

  it('keeps the previous tunnel after candidate connect failure and duplicate runtime compensation', async () => {
    const plane = buildPlane();
    await plane.connect();
    plane.registerProvider(new FailingConnectProviderB(), config);
    await expect(plane.connect({ providerId: 'provider-b' })).rejects.toThrow(/simulated provider connect failure/);
    expect(plane.managedTunnel).toBe('tun-a');
    expect(plane.activeTunnel).toBe('tun-a');
    // The adapter/runtime compensation invokes rollback after the control plane has already
    // compensated the failed candidate internally. A second call must be a no-op.
    await expect(plane.rollback()).resolves.toBe(true);
    expect(plane.managedTunnel).toBe('tun-a');
    expect(plane.activeTunnel).toBe('tun-a');
    await expect(plane.verifyRollback()).resolves.toBe(true);
    await expect(plane.verify('tun-a')).resolves.toBe(true);
  });

  it('does not release the active tunnel when candidate configuration fails before staging', async () => {
    const plane = buildPlane();
    await plane.connect();
    plane.registerProvider(new FailingCreateProviderB(), config);
    await expect(plane.connect({ providerId: 'provider-b' })).rejects.toThrow(/simulated provider configure failure/);
    expect(plane.managedTunnel).toBe('tun-a');
    await expect(plane.rollback()).resolves.toBe(true);
    expect(plane.managedTunnel).toBe('tun-a');
    await expect(plane.verifyRollback()).resolves.toBe(true);
  });
  it('rolls back a failed cross-provider switch to the still-connected previous provider', async () => {
    const registry = new TunnelProviderRegistry();
    registry.register(new HealthyProvider());
    const plane = new TunnelRegistryControlPlane(registry, { enabled: true, providerId: 'provider-a', configuration: config });
    const secondary = new HealthyProviderB();
    plane.registerProvider(secondary, { ...config, endpoint: { ...endpoint, host: 'tor-bootstrap.example.net', port: 9250 } });
    await plane.connect();
    const switched = await plane.connect({ providerId: 'provider-b' });
    expect(switched.tunnelId).toBe('tun-b');
    expect(plane.managedTunnel).toBe('tun-b');
    await expect(plane.rollback()).resolves.toBe(true);
    expect(plane.managedTunnel).toBe('tun-a');
    expect(plane.activeTunnel).toBe('tun-a');
    await expect(plane.verifyRollback()).resolves.toBe(true);
    await expect(plane.verify('tun-a')).resolves.toBe(true);
    expect(plane.providerIdForTunnel('tun-b')).toBeUndefined();
  });

  it('keeps the candidate and releases the previous provider only in the verified commit phase', async () => {
    const registry = new TunnelProviderRegistry();
    registry.register(new HealthyProvider());
    const plane = new TunnelRegistryControlPlane(registry, { enabled: true, providerId: 'provider-a', configuration: config });
    const secondary = new HealthyProviderB();
    plane.registerProvider(secondary, { ...config, endpoint: { ...endpoint, host: 'tor-bootstrap.example.net', port: 9250 } });
    await plane.connect();
    await plane.connect({ providerId: 'provider-b' });
    await expect(plane.verify('tun-b')).resolves.toBe(true);
    await plane.commit();
    expect(plane.managedTunnel).toBe('tun-b');
    expect(plane.providerIdForTunnel('tun-a')).toBeUndefined();
    await expect(plane.verify('tun-b')).resolves.toBe(true);
  });
  it('adds, replaces and removes authorized providers without a second manager', async () => {
    const registry = new TunnelProviderRegistry();
    registry.register(new HealthyProvider());
    const plane = new TunnelRegistryControlPlane(registry, {
      enabled: true,
      providerId: 'provider-a',
      configuration: config,
    });

    const secondary = new HealthyProviderB();
    plane.registerProvider(secondary, { ...config, endpoint: { ...endpoint, port: 9250 } });
    const replacedB = new HealthyProviderB();
    plane.replaceProvider(replacedB, { ...config, endpoint: { ...endpoint, port: 9251 } });
    const connection = await plane.connect({ providerId: 'provider-b' });
    expect(connection.providerId).toBe('provider-b');
    // The replaced instance is gone: the connection was created by the new one.
    expect(replacedB.createdConfigurations).toHaveLength(1);
    expect(secondary.createdConfigurations).toHaveLength(0);
    await plane.commit();

    // A provider is removed only once it owns nothing; the tunnel is released first.
    await expect(plane.rollback()).resolves.toBe(true);
    plane.unregisterProvider('provider-b');
    await expect(plane.connect({ providerId: 'provider-b' })).rejects.toThrow(/not authorized/);
    // The primary is untouched, so the plane is still usable.
    expect(plane.configured).toBe(true);
  });

  it('refuses to replace or remove a provider that owns the managed tunnel', async () => {
    const plane = buildPlane();
    await plane.connect();
    expect(() => plane.replaceProvider(new HealthyProvider(), config)).toThrow(/cannot change/);
    expect(() => plane.unregisterProvider('provider-a')).toThrow(/cannot change/);
    // The managed tunnel survives the refusal.
    await expect(plane.verify('tun-a')).resolves.toBe(true);
    await plane.rollback();
    plane.unregisterProvider('provider-a');
    expect(plane.configured).toBe(false);
  });

  it('refuses to remove the previous provider a pending switch still protects', async () => {
    const registry = new TunnelProviderRegistry();
    registry.register(new HealthyProvider());
    const plane = new TunnelRegistryControlPlane(registry, {
      enabled: true,
      providerId: 'provider-a',
      configuration: config,
    });
    plane.registerProvider(new HealthyProviderB(), config);
    await plane.connect();
    await plane.connect({ providerId: 'provider-b' });

    // The candidate is the managed tunnel and the previous tunnel is still protected until
    // commit, so neither provider may change.
    expect(() => plane.unregisterProvider('provider-a')).toThrow(/cannot change/);
    expect(() => plane.unregisterProvider('provider-b')).toThrow(/cannot change/);
    await plane.commit();
    expect(plane.providerIdForTunnel('tun-a')).toBeUndefined();
    plane.unregisterProvider('provider-a');
    await expect(plane.verify('tun-b')).resolves.toBe(true);
  });

  it('never lets a remaining provider inherit a removed provider configuration', async () => {
    const registry = new TunnelProviderRegistry();
    registry.register(new HealthyProvider());
    registry.register(new HealthyProviderB());
    const plane = new TunnelRegistryControlPlane(registry, {
      enabled: true,
      providerId: 'provider-a',
      providerIds: ['provider-a', 'provider-b'],
      // Only the primary has a configuration; provider-b has none of its own.
      configuration: config,
    });
    plane.unregisterProvider('provider-a');

    expect(plane.configured).toBe(false);
    await expect(plane.connect()).rejects.toThrow(/not configured/);
    await expect(plane.connect({ providerId: 'provider-b' })).rejects.toThrow(/not configured/);
    // The plane becomes usable again only when the remaining provider is given its own
    // validated configuration through the canonical registration path.
    plane.replaceProvider(new HealthyProviderB(), { ...config, endpoint: { ...endpoint, port: 9250 } });
    expect(plane.configured).toBe(true);
    await expect(plane.connect({ providerId: 'provider-b' })).resolves.toMatchObject({
      providerId: 'provider-b',
    });
  });

  it('refuses an invalid provider id and an unauthorized replacement', () => {
    const plane = buildPlane();
    expect(() => plane.registerProvider(new HealthyProvider(), config)).toThrow(/already registered/);
    expect(() => plane.replaceProvider(new HealthyProviderB(), config)).toThrow(/not authorized/);
  });

  it('keeps the kill-switch policy of the provider that owns the tunnel', async () => {
    const registry = new TunnelProviderRegistry();
    registry.register(new HealthyProvider());
    registry.register(new HealthyProviderB());
    const plane = new TunnelRegistryControlPlane(registry, {
      enabled: true,
      providerId: 'provider-a',
      providerIds: ['provider-a', 'provider-b'],
      providerConfigurations: new Map([
        ['provider-a', config],
        ['provider-b', { ...config, endpoint: { ...endpoint, port: 9250 } }],
      ]),
      providerKillSwitchOptions: new Map([
        ['provider-a', { tunnelInterface: 'wg-a', allowedUdpPorts: [51820] }],
        ['provider-b', { tunnelInterface: 'wg-b', allowedUdpPorts: [51821] }],
      ]),
    });
    await plane.connect({ providerId: 'provider-b' });
    await plane.commit();
    expect(plane.providerIdForTunnel('tun-b')).toBe('provider-b');
  });

  it('rejects an invalid kill-switch policy at composition instead of at the firewall', () => {
    const registry = new TunnelProviderRegistry();
    registry.register(new HealthyProvider());
    expect(
      () =>
        new TunnelRegistryControlPlane(registry, {
          enabled: true,
          providerId: 'provider-a',
          configuration: config,
          killSwitchOptions: { tunnelInterface: 'invalid interface name that is too long' },
        }),
    ).toThrow(/tunnel interface name is invalid/);
  });

  it('refuses duplicate provider registration instead of silently replacing the registry owner', () => {
    const plane = buildPlane();
    expect(() => plane.registerProvider(new HealthyProvider(), config)).toThrow(/already registered/);
  });
  it('is not configured while an authorized provider is missing from the registry', () => {
    const registry = new TunnelProviderRegistry();
    registry.register(new HealthyProvider());
    const plane = new TunnelRegistryControlPlane(registry, {
      enabled: true,
      providerId: 'provider-a',
      providerIds: ['provider-a', 'provider-missing'],
      configuration: config,
    });
    expect(plane.configured).toBe(false);
  });
});
