/** A fake host for the gateway plane: records, tunnel and routes are in memory. */
import { vi } from 'vitest';
import type { ConnectivityManager, ConnectivitySource } from '@irp/connectivity';
import { InMemoryGatewayFleetManager, InMemoryGatewayRegistry } from '@irp/gateway-registry';
import type { RoutingEngine } from '@irp/routing';
import {
  GatewayRegistrySelectionPlane,
  type GatewayRegistrySelectionPlaneOptions,
  type GatewayTransactionRecord,
  type GatewayTransactionStore,
} from '../src/index.js';

export const destination = { kind: 'ip' as const, value: '198.51.100.200', family: 'ipv4' as const, port: 443 };

export const source = (id: string) =>
  ({ sourceId: id, providerId: 'p', id, available: true, addresses: [], capabilities: [], metadata: {} }) as unknown as ConnectivitySource;

export const harness = (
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
  const host = {
    interfacePresent: initial !== undefined,
    onTunnel: true,
    owner: 'owned' as 'owned' | 'foreign',
  };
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
    inspectInterface: vi.fn(async () => (host.interfacePresent ? host.owner : ('absent' as const))),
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
  return { plane, store, sources, host, tunnel, adopt, discardOrphan, routing, recover, connectivity };
};

export const committed = (extra: Partial<GatewayTransactionRecord> = {}): GatewayTransactionRecord => ({
  schemaVersion: 1,
  state: 'committed',
  gatewayId: 'gw',
  interfaceName: 'irpwg0',
  destination: '198.51.100.200:443',
  updatedAt: new Date().toISOString(),
  ...extra,
});
