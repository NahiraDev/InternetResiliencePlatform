/** The one composition every Linux host uses. No test here creates or changes anything. */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileGatewayTransactionStore } from './gateway-transaction-store.js';
import { readLinuxNetworkingEnvironment } from './linux-gateway-selection.js';
import { createLinuxNetworkControlPlane } from './linux-network-control-plane.js';
import {
  createLinuxEnrolledGatewayIntegration,
  enrollmentResolutions,
  parseLinuxGatewayEnrollment,
} from './linux-gateway-enrollment.js';

const directories: string[] = [];
const temp = () => {
  const directory = mkdtempSync(join(tmpdir(), 'irp-composition-'));
  directories.push(directory);
  return directory;
};
afterEach(() => {
  while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true });
});

const tunnelEnvironment = () => ({
  IRP_TUNNEL_ENABLED: '1',
  IRP_WIREGUARD_ENDPOINT_HOST: '192.0.2.10',
  IRP_WIREGUARD_ENDPOINT_PORT: '51820',
  IRP_WIREGUARD_PEER_PUBLIC_KEY: `${'A'.repeat(43)}=`,
  IRP_WIREGUARD_CREDENTIAL_REF: 'peer-key',
  IRP_WIREGUARD_ADDRESS_CIDR: '10.90.0.2/32',
  IRP_WIREGUARD_ALLOWED_IPS: '198.51.100.0/24',
  CREDENTIALS_DIRECTORY: temp(),
});
const selectionEnvironment = {
  IRP_GATEWAY_SELECTION_ENABLED: '1',
  IRP_GATEWAY_TRUSTED_SOURCE_IDS: 'linux-host:eth-test',
  IRP_GATEWAY_DESTINATION_HOST: '198.51.100.10',
  IRP_GATEWAY_DESTINATION_PORT: '443',
};

describe('Linux networking configuration', () => {
  it('reports why requested gateway selection is not configured', () => {
    const networking = readLinuxNetworkingEnvironment({ IRP_GATEWAY_SELECTION_ENABLED: '1' });
    expect(networking.gatewaySelection).toBeUndefined();
    expect(networking.errors.join(' ')).toMatch(/gateway selection: requires/);
  });

  it('reports an invalid tunnel configuration instead of dropping it', () => {
    const networking = readLinuxNetworkingEnvironment({ IRP_TUNNEL_ENABLED: '1' });
    expect(networking.wireGuard).toBeUndefined();
    expect(networking.errors.join(' ')).toMatch(/^tunnel: /);
  });
});

describe('Linux gateway composition', () => {
  const compose = () => {
    const networking = readLinuxNetworkingEnvironment({
      ...tunnelEnvironment(),
      ...selectionEnvironment,
    });
    expect(networking.errors).toEqual([]);
    return createLinuxNetworkControlPlane({
      registerStarlink: false,
      wireGuard: networking.wireGuard!,
      gatewaySelection: networking.gatewaySelection!,
    });
  };

  it('wires the configured tunnel, gateway selection and its destination observation once', () => {
    const composed = compose();
    expect(composed.controlPlane.gatewaySelection).toBe(composed.gatewayPlane);
    expect(composed.controlPlane.tunnel?.configured).toBe(true);
    expect(composed.observationProviders.map((p) => p.id)).toEqual([
      'linux-mptcp',
      'linux-mptcp-management',
      'linux-gateway-egress',
    ]);
    expect(composed.mptcp.id).toBe('linux-mptcp');
  });

  it('enforces capacity admission when an evidence file is configured, and says why it refuses', async () => {
    const networking = readLinuxNetworkingEnvironment({
      ...tunnelEnvironment(),
      ...selectionEnvironment,
      IRP_GATEWAY_CAPACITY_EVIDENCE_FILE: join(temp(), 'missing-capacity.json'),
    });
    expect(networking.errors).toEqual([]);
    const composed = createLinuxNetworkControlPlane({
      registerStarlink: false,
      wireGuard: networking.wireGuard!,
      gatewaySelection: networking.gatewaySelection!,
    });
    const status = await composed.gatewayPlane!.status();
    expect(status.capacityAdmission).toMatchObject({ enforced: true });
  });

  it('does not enforce capacity admission without an evidence file', async () => {
    expect((await compose().gatewayPlane!.status()).capacityAdmission).toMatchObject({
      enforced: false,
    });
  });

  it('gives no second path to connect the tunnel gateway selection owns', async () => {
    const tunnel = compose().controlPlane.tunnel!;
    await expect(tunnel.connect()).rejects.toThrow(/owned by gateway selection/);
    await expect(tunnel.reconnect!()).rejects.toThrow(/owned by gateway selection/);
  });
});

describe('managed Tor provider composition', () => {
  it('creates Tor as an explicitly opt-in application-only provider in one canonical plane', () => {
    const stateDirectory = temp();
    const composed = createLinuxNetworkControlPlane({
      registerStarlink: false,
      stateDirectory,
      torFallback: { socksPort: 9250, dataDirectoryRoot: join(stateDirectory, 'tor') },
    });
    expect(composed.torIntegration).toBeDefined();
    expect(composed.controlPlane.tunnel).toBe(composed.torIntegration?.controlPlane);
    expect(composed.observationProviders.map((provider) => provider.id)).toContain('linux-tor-runtime');
    expect(composed.torIntegration?.provider.id).toBe('tor');
    expect(composed.torIntegration?.controlPlane.configured).toBe(true);
  });

  it('registers Tor into the already configured WireGuard control plane instead of creating a second manager', () => {
    const stateDirectory = temp();
    const networking = readLinuxNetworkingEnvironment({
      ...tunnelEnvironment(),
      IRP_TOR_FALLBACK_ENABLED: '1',
    });
    expect(networking.errors).toEqual([]);
    const wireGuardPlane = networking.wireGuard!.controlPlane;
    const composed = createLinuxNetworkControlPlane({
      registerStarlink: false,
      stateDirectory,
      wireGuard: networking.wireGuard!,
      torFallback: { socksPort: 9250, dataDirectoryRoot: join(stateDirectory, 'tor') },
    });
    expect(composed.torIntegration?.controlPlane).toBe(wireGuardPlane);
    expect(composed.controlPlane.tunnel).toBe(wireGuardPlane);
    expect(composed.observationProviders.map((provider) => provider.id)).toContain('linux-wireguard-runtime');
    expect(composed.observationProviders.map((provider) => provider.id)).toContain('linux-tor-runtime');
  });

  it('refuses to create a parallel Tor tunnel plane beside gateway-owned routing', () => {
    const stateDirectory = temp();
    const networking = readLinuxNetworkingEnvironment({
      ...tunnelEnvironment(),
      ...selectionEnvironment,
    });
    expect(() => createLinuxNetworkControlPlane({
      registerStarlink: false,
      stateDirectory,
      wireGuard: networking.wireGuard!,
      gatewaySelection: networking.gatewaySelection!,
      torFallback: { socksPort: 9250, dataDirectoryRoot: join(stateDirectory, 'tor') },
    })).toThrow(/cannot be composed beside gateway selection/);
  });
});
describe('gateway transaction record', () => {
  const value = {
    schemaVersion: 1 as const,
    state: 'committed' as const,
    gatewayId: 'linux-host:eth0',
    interfaceName: 'irpwg0',
    updatedAt: '2026-11-29T00:00:00.000Z',
  };

  it('survives a new store instance and can be cleared', () => {
    const file = join(temp(), 'state', 'gateway.json');
    new FileGatewayTransactionStore(file).write(value);
    expect(new FileGatewayTransactionStore(file).read()).toEqual(value);
    new FileGatewayTransactionStore(file).clear();
    expect(new FileGatewayTransactionStore(file).read()).toBeUndefined();
  });

  it('refuses an unreadable or unsafe record instead of ignoring it', () => {
    const file = join(temp(), 'gateway.json');
    writeFileSync(file, '{');
    expect(() => new FileGatewayTransactionStore(file).read()).toThrow();
    writeFileSync(file, JSON.stringify({ ...value, interfaceName: '../x y' }));
    expect(() => new FileGatewayTransactionStore(file).read()).toThrow(/not valid/);
  });
});

describe('a gateway record without gateway configuration', () => {
  it('is reported and left alone', async () => {
    const stateDirectory = temp();
    new FileGatewayTransactionStore(join(stateDirectory, 'gateway-transaction.json')).write({
      schemaVersion: 1,
      state: 'committed',
      gatewayId: 'linux-host:eth0',
      interfaceName: 'irpwg0',
      updatedAt: '2026-11-30T00:00:00.000Z',
    });
    const composed = createLinuxNetworkControlPlane({ registerStarlink: false, stateDirectory });
    const report = await composed.recover({ recoverRoutes: false, allowGatewayMutation: true });
    expect(report.gateway).toMatchObject({ outcome: 'pending', gatewayId: 'linux-host:eth0' });
    expect(
      new FileGatewayTransactionStore(join(stateDirectory, 'gateway-transaction.json')).read(),
    ).toBeDefined();
  });
});

describe('enrolled gateway composition follows enrollment without a restart', () => {
  const PEER_KEY = `${'A'.repeat(43)}=`;
  const entry = (overrides: Record<string, unknown> = {}) => ({
    gatewayId: 'gw-fast',
    ownerId: 'community-1',
    endpointHost: '198.51.100.10',
    endpointPort: 51820,
    peerPublicKey: PEER_KEY,
    credentialRef: 'gw-fast-key',
    interfaceName: 'irpwg0',
    addressCidr: '10.90.0.2/32',
    allowedIPs: ['198.51.100.10/32'],
    underlaySourceId: 'linux-host:eth-test',
    enabled: true,
    trusted: true,
    ...overrides,
  });
  const resolutions = (gateways: unknown[]) =>
    enrollmentResolutions(parseLinuxGatewayEnrollment({ schemaVersion: 1, gateways }));

  it('registers and removes route discovery owners with the enrollment', () => {
    const integration = createLinuxEnrolledGatewayIntegration(
      parseLinuxGatewayEnrollment({ schemaVersion: 1, gateways: [entry()] }),
      { credentialStore: { getPrivateKey: async () => `${'B'.repeat(43)}=` } },
    );
    const composed = createLinuxNetworkControlPlane({
      registerStarlink: false,
      registerHostConnectivity: false,
      gatewaySelection: {
        enrolled: integration,
        destination: { kind: 'ip', value: '198.51.100.10', family: 'ipv4', port: 443 },
      },
    });
    const registered = () => composed.routing.registeredProviderIds();
    expect(registered()).toContain('linux-wireguard-route-discovery:gw-fast');

    integration.reconcile(
      resolutions([
        entry(),
        entry({
          gatewayId: 'gw-slow',
          endpointHost: '198.51.100.11',
          endpointPort: 51821,
          credentialRef: 'gw-slow-key',
          interfaceName: 'irpwg1',
          addressCidr: '10.91.0.2/32',
        }),
      ]),
    );
    expect(composed.enrolledGateways?.routeDiscoveryProviders.map((p) => p.id)).toEqual([
      'linux-wireguard-route-discovery:gw-fast',
      'linux-wireguard-route-discovery:gw-slow',
    ]);
    expect(registered()).toContain('linux-wireguard-route-discovery:gw-slow');

    // A replaced gateway keeps exactly one route-discovery owner, and a delisted one leaves none.
    integration.reconcile(resolutions([entry({ endpointPort: 51830 })]));
    expect(registered().filter((id) => id === 'linux-wireguard-route-discovery:gw-fast')).toHaveLength(1);
    expect(registered()).not.toContain('linux-wireguard-route-discovery:gw-slow');
    expect(composed.enrolledGateways?.routeDiscoveryProviders.map((p) => p.id)).toEqual([
      'linux-wireguard-route-discovery:gw-fast',
    ]);
    expect(composed.enrolledGateways?.controlPlane.configured).toBe(true);
  });
});
