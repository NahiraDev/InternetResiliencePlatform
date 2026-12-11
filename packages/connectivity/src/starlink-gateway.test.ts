import { describe, expect, it } from 'vitest';
import {
  ExternalStarlinkGatewayProvider,
  createStarlinkGatewayHealthProbe,
  type StarlinkGatewayProfile,
} from './starlink-gateway.js';

const profile: StarlinkGatewayProfile = {
  id: 'starlink-egress-test',
  name: 'Test Starlink Egress',
  source: 'starlink-reverse-egress',
  protocol: 'wireguard',
  endpoint: 'gateway.example.invalid:443',
  tags: ['starlink', 'egress'],
};

describe('ExternalStarlinkGatewayProvider', () => {
  it('adapts a healthy external gateway into a connectivity resource', async () => {
    const provider = new ExternalStarlinkGatewayProvider(
      [profile],
      createStarlinkGatewayHealthProbe(async () => ({
        score: 94,
        status: 'healthy',
        latencyMs: 71,
        packetLoss: 0,
        internetReachable: true,
        gatewayReachable: true,
        checkedAt: new Date(0).toISOString(),
        source: 'provider',
      })),
    );

    const resources = await provider.discover();

    expect(resources).toHaveLength(1);
    expect(resources[0]).toMatchObject({
      providerId: 'starlink-external-gateways',
      id: profile.id,
      state: 'available',
      priority: 45,
      metadata: {
        starlink: true,
        externalGateway: true,
        observationOnly: true,
        lifecycleOwner: 'external-tunnel-runtime',
        source: 'starlink-reverse-egress',
        protocol: 'wireguard',
        endpointConfigured: true,
      },
    });
  });

  it('does not advertise or claim an active egress connection from a health probe', async () => {
    const provider = new ExternalStarlinkGatewayProvider(
      [profile],
      createStarlinkGatewayHealthProbe(async () => ({
        score: 100,
        status: 'healthy',
        internetReachable: true,
        gatewayReachable: true,
        checkedAt: new Date(0).toISOString(),
        source: 'provider',
      })),
    );

    const resource = (await provider.discover())[0];
    expect(resource?.state).toBe('available');
    expect(provider.capabilities()).toEqual(['monitor', 'health-check']);
    expect(await provider.getState(profile.id)).toBe('available');
    await expect(provider.connect(profile.id)).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining('probe-only'),
    });
    await expect(provider.activate(profile.id)).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining('probe-only'),
    });
    await expect(provider.disconnect(profile.id)).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining('owns no active connection'),
    });
  });

  it('does not expose disabled profiles as resources', async () => {
    const provider = new ExternalStarlinkGatewayProvider(
      [{ ...profile, enabled: false }],
      createStarlinkGatewayHealthProbe(async () => ({
        score: 100,
        status: 'healthy',
        checkedAt: new Date(0).toISOString(),
        source: 'provider',
      })),
    );

    await expect(provider.discover()).resolves.toEqual([]);
  });

  it('rejects duplicate profile ids', () => {
    expect(
      () =>
        new ExternalStarlinkGatewayProvider(
          [profile, { ...profile, name: 'Duplicate' }],
          createStarlinkGatewayHealthProbe(async () => ({
            score: 100,
            status: 'healthy',
            checkedAt: new Date(0).toISOString(),
            source: 'provider',
          })),
        ),
    ).toThrow('Duplicate Starlink gateway id');
  });
});
