/**
 * A gateway left by an earlier process is only touched once it is understood, and nothing is
 * called recovered or operational without proof. Real tunnels are covered by the namespace tests.
 */
import { describe, expect, it, vi } from 'vitest';
import type { ConnectivityManager, ConnectivitySource } from '@irp/connectivity';
import { InMemoryGatewayFleetManager, InMemoryGatewayRegistry } from '@irp/gateway-registry';
import type { RoutingEngine } from '@irp/routing';
import {
  GatewayRegistrySelectionPlane,
  type GatewayRegistrySelectionPlaneOptions,
  type GatewayTransactionRecord,
  type GatewayTransactionStore,
} from '../src/index.js';
import { FailoverRecoveryProvider } from '../src/recovery/recovery.js';

const destination = { kind: 'ip' as const, value: '198.51.100.200', family: 'ipv4' as const, port: 443 };

const source = (id: string) =>
  ({ sourceId: id, providerId: 'p', id, available: true, addresses: [], capabilities: [], metadata: {} }) as unknown as ConnectivitySource;

const harness = (
  initial?: GatewayTransactionRecord,
  overrides: Partial<GatewayRegistrySelectionPlaneOptions> = {},
) => {
  let stored = initial;
  const store: GatewayTransactionStore = {
    read: () => stored,
    write: (next) => void (stored = next),
    clear: () => void (stored = undefined),
  };
  const sources = [source('gw')];
  const host = { interfacePresent: initial !== undefined, onTunnel: true };
  let managed: string | undefined;
  const tunnel = {
    configured: true,
    get activeTunnel() {
      return managed;
    },
    get managedTunnel() {
      return managed;
    },
    connect: vi.fn(async () => {
      managed = 't';
      host.interfacePresent = true;
      return { tunnelId: 't', providerId: 'wireguard', connectionId: 'c' };
    }),
    reconnect: vi.fn(),
    verify: vi.fn(async () => managed !== undefined),
    rollback: vi.fn(async () => {
      managed = undefined;
      host.interfacePresent = false;
      return true;
    }),
  };
  const adopt = vi.fn(async () => {
    managed = 't';
    return { tunnelId: 't' };
  });
  const discardOrphan = vi.fn(async () => {
    host.interfacePresent = false;
    return true;
  });
  const routing = {
    applyPlan: vi.fn(async (plan: object) => ({ ...plan, verification: { status: 'succeeded' } })),
    rollbackPlan: vi.fn(async () => true),
    confirmPlan: vi.fn(async () => true),
    verifyRollback: vi.fn(async () => true),
  };
  let active: string | undefined;
  const connectivity = {
    discoverResources: async () => [],
    getAvailableSources: () => sources,
    getActiveSource: () => (active ? source(active) : undefined),
    switchSource: async (id: string) => void (active = id),
  } as unknown as ConnectivityManager;
  const registry = new InMemoryGatewayRegistry();
  const plane = new GatewayRegistrySelectionPlane(connectivity, {
    enabled: true,
    registry,
    fleetManager: new InMemoryGatewayFleetManager(registry),
    trustedGatewayIds: ['gw'],
    endpointResolver: () => ({
      host: '198.51.100.10',
      port: 51820,
      family: 'ipv4',
      tunnel: {
        protocol: 'wireguard',
        credentialRef: 'peer-key',
        routingMode: 'splitTunnel',
        addressCidr: '10.90.0.2/32',
        allowedDestinations: ['198.51.100.200/32'],
        interfaceName: 'irpwg0',
        keepaliveSeconds: 25,
      },
    }),
    destination,
    verifyDestination: async () => ({ status: 'reachable' }),
    routing: routing as unknown as RoutingEngine,
    tunnelControlPlane: tunnel,
    tunnelRemoved: async () => !host.interfacePresent,
    routeUsesInterface: async () => host.onTunnel,
    transactionStore: store,
    ...overrides,
  });
  const recover = (allowMutation = true) => plane.recover({ allowMutation, adopt, discardOrphan });
  return { plane, store, sources, host, tunnel, adopt, discardOrphan, routing, recover };
};

const committed = (extra: Partial<GatewayTransactionRecord> = {}): GatewayTransactionRecord => ({
  schemaVersion: 1,
  state: 'committed',
  gatewayId: 'gw',
  interfaceName: 'irpwg0',
  destination: '198.51.100.200:443',
  updatedAt: new Date().toISOString(),
  ...extra,
});

describe('a committed gateway that cannot be adopted', () => {
  it('is neither overwritten nor torn down by a later establishment', async () => {
    const h = harness(committed());
    h.adopt.mockRejectedValue(new Error('peer does not match'));
    expect((await h.recover()).outcome).toBe('failed');
    await h.plane.synchronize();
    await expect(h.plane.apply('gw')).rejects.toThrow(/unreconciled/);
    expect(h.tunnel.connect).not.toHaveBeenCalled();
    expect(h.tunnel.rollback).not.toHaveBeenCalled();
    expect(h.discardOrphan).not.toHaveBeenCalled();
    expect(h.store.read()).toEqual(expect.objectContaining({ state: 'committed' }));
    expect((await h.plane.status()).unreconciled?.gatewayId).toBe('gw');
  });

  it('is left alone until its source exists, then adopted without a restart', async () => {
    const h = harness(committed());
    const present = h.sources.splice(0);
    expect((await h.recover()).outcome).toBe('failed');
    expect(h.adopt).not.toHaveBeenCalled();
    h.sources.push(...present);
    await h.plane.reconcilePending();
    const status = await h.plane.status();
    expect(status.committedGatewayId).toBe('gw');
    expect(status.unreconciled).toBeUndefined();
    expect(h.tunnel.rollback).not.toHaveBeenCalled();
  });
});

describe('configuration changed since the commit', () => {
  it.each([
    ['trust was revoked', committed(), { trustedGatewayIds: ['other'] }],
    ['the destination changed', committed({ destination: '203.0.113.9:443' }), {}],
  ])('reverts instead of adopting when %s', async (_name, record, overrides) => {
    const h = harness(record, overrides);
    expect((await h.recover(false)).outcome).toBe('pending');
    expect(h.discardOrphan).not.toHaveBeenCalled();
    expect((await h.recover()).outcome).toBe('reverted');
    expect(h.adopt).not.toHaveBeenCalled();
    expect(h.store.read()).toBeUndefined();
  });
});

describe('the committed record', () => {
  it('names the destination it was verified against, so a change is detected', async () => {
    const h = harness();
    await h.plane.synchronize();
    await h.plane.apply('gw');
    await h.plane.commit('gw');
    expect(h.store.read()).toMatchObject({ state: 'committed', destination: '198.51.100.200:443' });
  });
});

describe('what may be claimed', () => {
  it('does not prove a rollback when an older gateway could not be reverted', async () => {
    const h = harness(undefined, { trustedGatewayIds: ['gw', 'gw2'] });
    h.sources.push(source('gw2'));
    await h.plane.synchronize();
    await h.plane.apply('gw');
    await h.plane.commit('gw');
    h.routing.rollbackPlan.mockResolvedValue(false);
    await expect(h.plane.apply('gw2')).rejects.toThrow(/could not be reverted/);
    expect(await h.plane.verifyRollback('gw2')).toBe(false);
  });

  it('is not operational once the destination stops using the tunnel', async () => {
    const h = harness();
    await h.plane.synchronize();
    await h.plane.apply('gw');
    await h.plane.commit('gw');
    expect((await h.plane.status()).operationalGatewayId).toBe('gw');
    h.host.onTunnel = false;
    expect((await h.plane.status()).operationalGatewayId).toBeUndefined();
    expect(await h.plane.verify('gw')).toBe(false);
  });

  it('distinguishes a gateway this process established from an adopted one', async () => {
    const adopted = harness(committed());
    await adopted.recover();
    expect(adopted.plane.establishedGatewayId()).toBeUndefined();
    const own = harness();
    await own.plane.synchronize();
    await own.plane.apply('gw');
    await own.plane.commit('gw');
    expect(own.plane.establishedGatewayId()).toBe('gw');
  });

  it.each(['connectivity_failover', 'provider_switch'] as const)(
    'never lets a re-probe stand in for a gateway rollback (%s)',
    async (intent) => {
      const rollback = vi.fn(async () => true);
      const provider = new FailoverRecoveryProvider(undefined, {
        gatewaySelection: { configured: true, rollback },
      } as never);
      const result = await provider.recover(
        { selectedAction: { intent }, requiredCapabilities: [] } as never,
        'verification failed',
        { correlationId: 'c' } as never,
      );
      expect(result.status).toBe('failed');
      expect(rollback).not.toHaveBeenCalled();
    },
  );
});
