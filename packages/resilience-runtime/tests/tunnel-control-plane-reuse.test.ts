import { describe, expect, it } from 'vitest';
import { TunnelProviderRegistry, type TunnelConfiguration, type TunnelProvider } from '@irp/tunnel';
import { TunnelRegistryControlPlane } from '../src/tunnel/tunnel-control-plane.js';

const configuration: TunnelConfiguration = {
  endpoint: { host: '203.0.113.10', port: 51820, protocol: 'wireguard', addressFamily: 'ipv4' },
  routingMode: 'fullTunnel',
  scope: 'system',
  dnsMode: 'resolverDecision',
  authentication: { type: 'key', credentialRef: 'fake-ref' },
  credentialRef: 'fake-ref',
  securityProfile: 'strict',
  mtu: {},
  keepalive: { enabled: true, intervalMs: 25_000, timeoutMs: 5_000 },
  timeoutMs: 10_000,
  retryLimit: 1,
  capabilities: ['authentication', 'reconnect', 'healthCheck', 'systemWide', 'ipv4', 'fullTunnel'],
};

function fakeProvider(failConnect: () => boolean): TunnelProvider {
  let id = 0;
  return {
    id: 'fake',
    type: 'vpn',
    protocol: 'wireguard',
    capabilities: configuration.capabilities,
    endpoints: [configuration.endpoint],
    supportedScopes: ['system'],
    supportedRoutingModes: ['fullTunnel'],
    healthCheck: async () => ({ status: 'healthy', checkedAt: new Date().toISOString() }),
    create: async (config) =>
      ({ id: `t${++id}`, providerId: 'fake', state: 'configured', configuration: config, health: {} }) as never,
    connect: async (tunnel) => {
      if (failConnect()) throw new Error('no handshake');
      return { id: `c-${tunnel.id}`, tunnelId: tunnel.id, state: 'connected' } as never;
    },
    disconnect: async () => {},
    destroy: async () => {},
  };
}

describe('tunnel control plane across repeated establishments', () => {
  it('keeps establishing after many connect and rollback cycles, including failed ones', async () => {
    let fail = false;
    const registry = new TunnelProviderRegistry();
    registry.register(fakeProvider(() => fail));
    const plane = new TunnelRegistryControlPlane(registry, { enabled: true, providerId: 'fake', configuration });
    for (let attempt = 0; attempt < 6; attempt += 1) {
      fail = attempt % 2 === 1;
      if (fail) await expect(plane.connect()).rejects.toThrow('no handshake');
      else await expect(plane.connect()).resolves.toMatchObject({ providerId: 'fake' });
      expect(await plane.rollback()).toBe(true);
      expect(plane.managedTunnel).toBeUndefined();
    }
  });
});
