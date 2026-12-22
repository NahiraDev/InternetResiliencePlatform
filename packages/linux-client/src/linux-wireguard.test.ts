import { chmod, chown, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { parseDestination } from '@irp/routing';
import { createLinuxNetworkControlPlane } from './linux-network-control-plane.js';
import {
  assertCredentialFilePermissions,
  createLinuxWireGuardIntegrationFromEnvironment,
  parseLinuxWireGuardConfiguration,
  SystemdWireGuardCredentialStore,
} from './linux-wireguard.js';
import type { CommandRunner } from '@irp/tunnel/wireguard';

const PRIVATE_KEY = `${'A'.repeat(43)}=`;
const PUBLIC_KEY = `${'B'.repeat(43)}=`;
const credentialDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(credentialDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true }),
  ));
});

const environment = (overrides: Record<string, string> = {}): Record<string, string> => ({
  IRP_TUNNEL_ENABLED: '1',
  IRP_WIREGUARD_ENDPOINT_HOST: '198.51.100.10',
  IRP_WIREGUARD_ENDPOINT_PORT: '51820',
  IRP_WIREGUARD_PEER_PUBLIC_KEY: PUBLIC_KEY,
  IRP_WIREGUARD_ALLOWED_IPS: '10.20.0.0/16',
  IRP_WIREGUARD_ADDRESS_CIDR: '10.20.0.2/24',
  IRP_WIREGUARD_CREDENTIAL_REF: 'irp_wireguard_private_key',
  IRP_WIREGUARD_ROUTING_MODE: 'splitTunnel',
  ...overrides,
});

class FakeWireGuardCommandRunner implements CommandRunner {
  readonly calls: Array<{ command: string; args: string[] }> = [];
  private interfaceCreated = false;
  handshakeAgeSeconds = 1;

  async run(command: string, args: string[]) {
    this.calls.push({ command, args: [...args] });
    if (command === 'ip' && args[0] === 'link' && args[1] === 'show') {
      return this.interfaceCreated
        ? { stdout: '7: irpwg0: <POINTOPOINT,UP,LOWER_UP> state UP\n', stderr: '', exitCode: 0 }
        : { stdout: '', stderr: 'Device not found', exitCode: 1 };
    }
    if (command === 'ip' && args[0] === 'link' && args[1] === 'add') this.interfaceCreated = true;
    if (command === 'ip' && args[0] === 'link' && args[1] === 'del') this.interfaceCreated = false;
    if (command === 'wg' && args[0] === 'show') {
      return { stdout: `peer ${Math.floor(Date.now() / 1000) - this.handshakeAgeSeconds}\n`, stderr: '', exitCode: 0 };
    }
    return { stdout: '', stderr: '', exitCode: 0 };
  }
}

describe('Linux WireGuard configuration', () => {
  it('is disabled unless the operator explicitly enables the tunnel', () => {
    expect(createLinuxWireGuardIntegrationFromEnvironment({})).toBeUndefined();
  });

  it('parses strict split-tunnel provider configuration', () => {
    const parsed = parseLinuxWireGuardConfiguration(environment());
    expect(parsed.interfaceName).toBe('irpwg0');
    expect(parsed.allowedIPs).toEqual(['10.20.0.0/16']);
    expect(parsed.autoConnect).toBe(false);
    expect(parsed.tunnel).toMatchObject({
      routingMode: 'splitTunnel',
      endpoint: { host: '198.51.100.10', port: 51820, protocol: 'wireguard' },
      credentialRef: 'irp_wireguard_private_key',
      authentication: { type: 'key', credentialRef: 'irp_wireguard_private_key' },
      splitTunnel: { includedDestinations: ['10.20.0.0/16'], precedence: 'include' },
    });
  });

  it('rejects incomplete or unsafe provider configuration before startup', () => {
    expect(() => parseLinuxWireGuardConfiguration(environment({
      IRP_WIREGUARD_PEER_PUBLIC_KEY: 'not-a-key',
    }))).toThrow(/public key/);
    expect(() => parseLinuxWireGuardConfiguration(environment({
      IRP_WIREGUARD_CREDENTIAL_REF: '../private-key',
    }))).toThrow(/credential name/);
    expect(() => parseLinuxWireGuardConfiguration(environment({
      IRP_WIREGUARD_ALLOWED_IPS: '0.0.0.0/0,not-a-cidr',
    }))).toThrow(/CIDR/);
    expect(() => parseLinuxWireGuardConfiguration(environment({
      IRP_WIREGUARD_ROUTING_MODE: 'fullTunnel',
    }))).toThrow(/splitTunnel only/);
    expect(parseLinuxWireGuardConfiguration(environment({ IRP_WIREGUARD_AUTOCONNECT: '1' })).autoConnect).toBe(true);
    expect(() => parseLinuxWireGuardConfiguration(environment({ IRP_WIREGUARD_AUTOCONNECT: 'true' }))).toThrow(/exactly 0 or 1/);
    expect(() => parseLinuxWireGuardConfiguration(environment({
      IRP_WIREGUARD_ALLOWED_IPS: '0.0.0.0/0',
    }))).toThrow(/Default-route AllowedIPs/);
    expect(() => createLinuxWireGuardIntegrationFromEnvironment(environment({
      IRP_TUNNEL_ENABLED: 'true',
    }))).toThrow(/exactly 0 or 1/);
  });
});

describe('SystemdWireGuardCredentialStore', () => {
  it('reads a private key from a private regular credential file', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'irp-wg-credentials-'));
    credentialDirectories.push(directory);
    const path = join(directory, 'irp_wireguard_private_key');
    await writeFile(path, `${PRIVATE_KEY}\n`, { mode: 0o600 });
    const store = new SystemdWireGuardCredentialStore(directory);
    await expect(store.getPrivateKey('irp_wireguard_private_key')).resolves.toBe(PRIVATE_KEY);
  });

  it('rejects path traversal, symlinks and credentials accessible by group or others', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'irp-wg-credentials-'));
    credentialDirectories.push(directory);
    const path = join(directory, 'private-key');
    const target = join(directory, 'target');
    await writeFile(target, PRIVATE_KEY, { mode: 0o600 });
    await symlink(target, path);
    const store = new SystemdWireGuardCredentialStore(directory);
    await expect(store.getPrivateKey('../target')).rejects.toThrow(/reference is invalid/);
    await expect(store.getPrivateKey('private-key')).rejects.toThrow(/unavailable or unsafe/);
    await rm(path);
    await writeFile(path, PRIVATE_KEY, { mode: 0o644 });
    await chmod(path, 0o644);
    await expect(store.getPrivateKey('private-key')).rejects.toThrow(/permissions/);
  });

  it('requires systemd credentials when an enabled provider is constructed', () => {
    expect(() => new SystemdWireGuardCredentialStore('')).toThrow(/CREDENTIALS_DIRECTORY/);
  });

  it.skipIf(process.platform === 'win32')(
    'rejects a group-readable credential file that is not root-owned',
    async () => {
      const directory = await mkdtemp(join(tmpdir(), 'irp-wg-credentials-'));
      credentialDirectories.push(directory);
      const path = join(directory, 'irp_wireguard_private_key');
      await writeFile(path, `${PRIVATE_KEY}\n`, { mode: 0o600 });
      // Group-read without root ownership is exactly the shape systemd does NOT deliver.
      // CI runs this suite as root in its Debian container, so explicitly make the fixture
      // non-root-owned rather than accidentally testing root:root (which is valid).
      if (typeof process.getuid === 'function' && process.getuid() === 0) {
        await chown(path, 1000, 1000);
      }
      await chmod(path, 0o640);
      const store = new SystemdWireGuardCredentialStore(directory);
      await expect(store.getPrivateKey('irp_wireguard_private_key')).rejects.toThrow(
        /group access unless root-owned/,
      );
    },
  );
});

describe('assertCredentialFilePermissions', () => {
  it('accepts owner-only credentials for any owner', () => {
    expect(() => assertCredentialFilePermissions(0o600, 1000, 1000)).not.toThrow();
    expect(() => assertCredentialFilePermissions(0o400, 0, 0)).not.toThrow();
    expect(() => assertCredentialFilePermissions(0o400, 999, 989)).not.toThrow();
  });

  it('accepts the root:root group-read shape systemd delivers with ImportCredential=', () => {
    // Debian 13 / systemd 257 delivers credential files as root:root 0440 plus a POSIX
    // ACL for the service user; group-read there is the root group, never unprivileged.
    expect(() => assertCredentialFilePermissions(0o440, 0, 0)).not.toThrow();
    expect(() => assertCredentialFilePermissions(0o640, 0, 0)).not.toThrow();
  });

  it('rejects other access, group write/execute and non-root group access', () => {
    expect(() => assertCredentialFilePermissions(0o644, 1000, 1000)).toThrow(/deny other access/);
    expect(() => assertCredentialFilePermissions(0o606, 0, 0)).toThrow(/deny other access/);
    expect(() => assertCredentialFilePermissions(0o620, 0, 0)).toThrow(/group write and execute/);
    expect(() => assertCredentialFilePermissions(0o660, 1000, 1000)).toThrow(/group write and execute/);
    expect(() => assertCredentialFilePermissions(0o440, 1000, 1000)).toThrow(/group access unless root-owned/);
    expect(() => assertCredentialFilePermissions(0o440, 0, 989)).toThrow(/group access unless root-owned/);
    expect(() => assertCredentialFilePermissions(0o640, 999, 0)).toThrow(/group access unless root-owned/);
  });
});

describe('Linux WireGuard canonical control-plane integration', () => {
  it('advertises its AllowedIPs as VPN routes only while the canonical tunnel handshake is healthy', async () => {
    const commandRunner = new FakeWireGuardCommandRunner();
    const integration = createLinuxWireGuardIntegrationFromEnvironment(environment(), {
      credentialStore: { getPrivateKey: async () => PRIVATE_KEY },
      commandRunner,
    });
    expect(integration).toBeDefined();
    expect(await integration!.routeDiscoveryProvider.discoverRoutes({} as never)).toEqual([]);

    const connection = await integration!.controlPlane.connect();
    expect(connection.providerId).toBe('wireguard');

    const network = createLinuxNetworkControlPlane({
      enableLiveRouteMutation: false,
      registerHostConnectivity: false,
      registerStarlink: false,
      routeDiscoveryProvider: { id: 'empty-linux-routes', discoverRoutes: async () => [] },
      routeDiscoveryProviders: [integration!.routeDiscoveryProvider],
    });
    const decision = await network.routing.decide({
      destination: parseDestination('10.20.0.42'),
      connectivitySources: [],
    });
    expect(decision.selected?.path.type).toBe('vpn');
    expect(decision.selected?.route.interfaceName).toBe('irpwg0');
    expect(decision.selected?.route.destination).toBe('10.20.0.0');
    expect(decision.selected?.route.prefix).toBe(16);

    commandRunner.handshakeAgeSeconds = 3_600;
    expect(await integration!.routeDiscoveryProvider.discoverRoutes({} as never)).toEqual([]);
    expect(await integration!.controlPlane.rollback()).toBe(true);
  });

  it('registers the real provider and verifies its handshake through TunnelRegistryControlPlane', async () => {
    const commandRunner = new FakeWireGuardCommandRunner();
    const integration = createLinuxWireGuardIntegrationFromEnvironment(environment(), {
      credentialStore: { getPrivateKey: async () => PRIVATE_KEY },
      commandRunner,
    });
    expect(integration?.controlPlane.configured).toBe(true);
    expect(integration?.registry.get('wireguard')).toBe(integration?.provider);

    const connection = await integration!.controlPlane.connect();
    expect(connection.providerId).toBe('wireguard');
    expect(integration!.controlPlane.managedTunnel).toBe(connection.tunnelId);
    await expect(integration!.controlPlane.verify(connection.tunnelId)).resolves.toBe(true);

    const reconnected = await integration!.controlPlane.reconnect({
      providerId: 'wireguard',
      tunnelId: connection.tunnelId,
    });
    expect(reconnected.tunnelId).toBe(connection.tunnelId);
    expect(integration!.controlPlane.activeTunnel).toBe(connection.tunnelId);
    await expect(integration!.controlPlane.verify(connection.tunnelId)).resolves.toBe(true);

    await expect(integration!.controlPlane.rollback()).resolves.toBe(true);
    expect(integration!.controlPlane.managedTunnel).toBeUndefined();
    // `wg set` runs through a shell pipe that carries the key on stdin (never in argv).
    const setCall = commandRunner.calls.find((call) => call.command === 'sh' && call.args[3] === 'set');
    expect(setCall?.args).toContain('/dev/stdin');
    expect(setCall?.args.join(' ')).not.toContain(PRIVATE_KEY);
    expect(commandRunner.calls.some((call) => call.command === 'ip' && call.args[0] === 'address')).toBe(true);
  });
});
