/**
 * Several uplinks can reach one tunnel endpoint. The real kernel behaviour is covered by the
 * namespace tests; these pin down what the plane decides and what it refuses to touch.
 */
import { describe, expect, it, vi } from 'vitest';
import type { ConnectivityManager, ConnectivitySource } from '@irp/connectivity';
import { InMemoryGatewayFleetManager, InMemoryGatewayRegistry } from '@irp/gateway-registry';
import type { RoutePlan, RoutingEngine } from '@irp/routing';
import {
  GatewayRegistrySelectionPlane,
  type GatewayTransactionRecord,
} from '../src/index.js';

const ENDPOINT = '203.0.113.10';
const destination = { kind: 'ip' as const, value: '198.51.100.200', family: 'ipv4' as const, port: 443 };
const UPLINKS = { a: { dev: 'eth1', metric: 200 }, b: { dev: 'eth0', metric: 100 } } as const;

const source = (id: string) =>
  ({ sourceId: id, providerId: 'p', id, available: true, addresses: [], capabilities: [], metadata: {} }) as unknown as ConnectivitySource;

const harness = () => {
  const host = {
    /** Interface of an explicit route to the endpoint. */
    pinned: undefined as string | undefined,
    down: new Set<string>(),
    /** Uplinks beyond which nothing is delivered. */
    dead: new Set<string>(),
  };
  const kernelDevice = () =>
    host.pinned && !host.down.has(host.pinned)
      ? host.pinned
      : Object.values(UPLINKS)
          .filter((u) => !host.down.has(u.dev))
          .sort((x, y) => x.metric - y.metric)[0]?.dev;
  const isPin = (plan: RoutePlan) => plan.id.startsWith('gateway-underlay-plan:');
  const routing = {
    applyPlan: vi.fn(async (plan: RoutePlan) => {
      if (isPin(plan)) host.pinned = plan.selectedPath!.route.interfaceName;
      return { ...plan, verification: { ...plan.verification, status: 'succeeded' } };
    }),
    rollbackPlan: vi.fn(async (plan: RoutePlan) => {
      if (!isPin(plan)) return true;
      if (host.pinned === undefined) return false; // `ip route del` of a route that is gone
      host.pinned = undefined;
      return true;
    }),
    confirmPlan: vi.fn(async () => true),
    verifyRollback: vi.fn(async (plan: RoutePlan) => !isPin(plan) || host.pinned === undefined),
  };
  let managed: string | undefined;
  let stored: GatewayTransactionRecord | undefined;
  let active: string | undefined;
  const connectivity = {
    discoverResources: async () => [],
    getAvailableSources: () => [source('a'), source('b')],
    getActiveSource: () => (active ? source(active) : undefined),
    switchSource: async (id: string) => void (active = id),
    releaseSource: async () => void (active = undefined),
  } as unknown as ConnectivityManager;
  const registry = new InMemoryGatewayRegistry();
  const plane = new GatewayRegistrySelectionPlane(connectivity, {
    enabled: true,
    registry,
    fleetManager: new InMemoryGatewayFleetManager(registry),
    trustedGatewayIds: ['a', 'b'],
    endpointResolver: () => ({
      host: ENDPOINT,
      port: 51820,
      family: 'ipv4',
      tunnel: {
        protocol: 'wireguard',
        credentialRef: 'peer-key',
        routingMode: 'splitTunnel',
        addressCidr: '10.90.0.2/32',
        allowedDestinations: ['198.51.100.200/32'],
        interfaceName: 'irpwg0',
      },
    }),
    probe: {
      probe: async () => ({ reachable: true }),
      probeGateways: async (gateways) =>
        gateways.map(({ id }) => ({
          gatewayId: id,
          checkedAt: new Date().toISOString(),
          reachable: !host.down.has(UPLINKS[id as 'a' | 'b'].dev),
          applicable: true,
          evidence: 'transport' as const,
        })),
    },
    underlay: {
      path: async (id) => {
        const uplink = UPLINKS[id as 'a' | 'b'];
        return host.down.has(uplink.dev)
          ? undefined
          : {
              interfaceName: uplink.dev,
              address: ENDPOINT,
              family: 'ipv4',
              nextHop: `192.0.2.${uplink.metric}`,
              metric: uplink.metric,
            };
      },
      routeInterface: async () => kernelDevice(),
      hostRouteInterface: async () => host.pinned,
    },
    destination,
    verifyDestination: async () => {
      const device = kernelDevice();
      return device && !host.dead.has(device)
        ? { status: 'reachable' as const }
        : { status: 'failed' as const, reason: 'unreachable' };
    },
    routing: routing as unknown as RoutingEngine,
    tunnelControlPlane: {
      configured: true,
      get activeTunnel() {
        return managed;
      },
      get managedTunnel() {
        return managed;
      },
      connect: async () => ({ tunnelId: (managed = 't'), providerId: 'wireguard', connectionId: 'c' }),
      reconnect: vi.fn(),
      verify: async () => managed !== undefined,
      rollback: async () => {
        managed = undefined;
        return true;
      },
    },
    tunnelRemoved: async () => managed === undefined,
    routeUsesInterface: async () => true,
    transactionStore: {
      read: () => stored,
      write: (next) => void (stored = next),
      clear: () => void (stored = undefined),
    },
  });
  const select = async () => {
    await plane.synchronize();
    return (await plane.probeAndEvaluate()).selectedGatewayId;
  };
  const establish = async () => {
    const id = (await select())!;
    await plane.apply(id);
    await plane.commit(id);
    return id;
  };
  return { plane, host, routing, select, establish, record: () => stored };
};

describe('gateway selection across several uplinks', () => {
  it('uses the preferred uplink, pins the endpoint to it, and records both routes', async () => {
    const h = harness();
    expect(await h.establish()).toBe('b');
    expect(h.host.pinned).toBe('eth0');
    expect(h.record()?.underlayPlan?.selectedPath?.route.interfaceName).toBe('eth0');
    expect(h.plane.committedRoutePlanIds()).toHaveLength(2);
    expect(await h.plane.rollback('b')).toBe(true);
    expect(h.host.pinned).toBeUndefined();
    expect(h.record()).toBeUndefined();
  });

  it('leaves an uplink that stops delivering, and does not fail back by itself', async () => {
    const h = harness();
    await h.establish();
    h.host.dead.add('eth0');
    expect(await h.establish()).toBe('a');
    expect(h.host.pinned).toBe('eth1');
    h.host.dead.clear();
    expect(await h.select()).toBe('a');
  });

  it('tries the other uplink after a failed establishment', async () => {
    const h = harness();
    h.host.dead.add('eth0');
    await expect(h.plane.synchronize().then(() => h.plane.apply('b'))).rejects.toThrow(/not reached/);
    expect(h.host.pinned).toBeUndefined();
    expect(await h.select()).toBe('a');
  });

  it("never replaces someone else's route to the endpoint", async () => {
    const h = harness();
    h.host.pinned = 'eth1';
    await h.plane.synchronize();
    await expect(h.plane.apply('b')).rejects.toThrow(/not owned by IRP/);
    expect(h.routing.applyPlan).not.toHaveBeenCalled();
    expect(h.host.pinned).toBe('eth1');
  });

  it('does not credit a gateway with traffic the kernel moved to another uplink', async () => {
    const h = harness();
    await h.establish();
    expect((await h.plane.status()).operationalGatewayId).toBe('b');

    // The link goes down: the kernel drops the pin and the other uplink carries the tunnel.
    h.host.down.add('eth0');
    h.host.pinned = undefined;
    expect((await h.plane.status()).operationalGatewayId).toBeUndefined();
    expect(await h.plane.observeDestination({ status: 'reachable' })).toMatchObject({ status: 'failed' });
    expect(await h.establish()).toBe('a');
    expect((await h.plane.status()).operationalGatewayId).toBe('a');
  });
});
