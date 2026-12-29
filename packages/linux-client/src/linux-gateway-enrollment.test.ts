import { afterEach, describe, expect, it } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createLinuxEnrolledGatewayIntegration,
  FileLinuxGatewayEnrollmentSource,
  enrollmentResolutions,
  parseLinuxGatewayEnrollment,
  providerIdForEnrolledGateway,
  readLinuxGatewayEnrollmentFile,
  readLinuxGatewayEnrollmentFileIfExists,
} from './linux-gateway-enrollment.js';
import { readLinuxNetworkingEnvironment } from './linux-gateway-selection.js';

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
  allowedIPs: ['198.51.100.200/32'],
  underlaySourceId: 'linux-host:eth0',
  enabled: true,
  trusted: true,
  ...overrides,
});

const enrollment = (gateways: unknown[] = [entry()]) => ({ schemaVersion: 1, gateways });

const directories: string[] = [];
const emptyDirectory = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'irp-enrollment-'));
  directories.push(dir);
  return dir;
};
const writeEnrollment = (content: unknown): string => {
  const path = join(emptyDirectory(), 'gateways.json');
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content));
  return path;
};
afterEach(() => {
  while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true });
});

describe('parseLinuxGatewayEnrollment', () => {
  it('accepts a complete entry and defaults keepaliveSeconds', () => {
    const parsed = parseLinuxGatewayEnrollment(enrollment());
    expect(parsed.gateways).toHaveLength(1);
    expect(parsed.gateways[0]).toMatchObject({
      gatewayId: 'gw-fast',
      endpointHost: '198.51.100.10',
      endpointPort: 51820,
      underlaySourceId: 'linux-host:eth0',
      enabled: true,
      trusted: true,
      keepaliveSeconds: 25,
    });
  });

  it('rejects unknown fields so a misspelled trust flag cannot slip through', () => {
    expect(() => parseLinuxGatewayEnrollment(enrollment([entry({ trustd: true })]))).toThrow(
      "unknown field 'trustd'",
    );
    expect(() =>
      parseLinuxGatewayEnrollment({ schemaVersion: 1, gateways: [entry()], extra: 1 }),
    ).toThrow("unknown field 'extra'");
  });

  it('requires explicit enabled/trusted booleans (owner consent and operator trust)', () => {
    const without = (field: string) => {
      const copy = { ...entry() };
      delete copy[field as keyof typeof copy];
      return enrollment([copy]);
    };
    expect(() => parseLinuxGatewayEnrollment(without('enabled'))).toThrow('enabled is required');
    expect(() => parseLinuxGatewayEnrollment(without('trusted'))).toThrow('trusted is required');
    expect(() => parseLinuxGatewayEnrollment(enrollment([entry({ trusted: 'yes' })]))).toThrow(
      'trusted is required and must be true or false',
    );
  });

  it('rejects duplicate ids/interfaces/addresses and default-route AllowedIPs', () => {
    expect(() =>
      parseLinuxGatewayEnrollment(
        enrollment([entry(), entry({ interfaceName: 'irpwg1', addressCidr: '10.91.0.2/32' })]),
      ),
    ).toThrow('duplicate gatewayId');
    expect(() =>
      parseLinuxGatewayEnrollment(
        enrollment([entry(), entry({ gatewayId: 'gw-other', addressCidr: '10.91.0.2/32' })]),
      ),
    ).toThrow('duplicate interfaceName');
    expect(() =>
      parseLinuxGatewayEnrollment(enrollment([entry({ allowedIPs: ['0.0.0.0/0'] })])),
    ).toThrow('split tunnel only');
  });

  it('rejects malformed keys, ports, interfaces and endpoints', () => {
    expect(() =>
      parseLinuxGatewayEnrollment(enrollment([entry({ peerPublicKey: 'short' })])),
    ).toThrow('peerPublicKey');
    expect(() => parseLinuxGatewayEnrollment(enrollment([entry({ endpointPort: 0 })]))).toThrow(
      'endpointPort',
    );
    expect(() =>
      parseLinuxGatewayEnrollment(enrollment([entry({ interfaceName: 'toolonginterfacename' })])),
    ).toThrow('interfaceName');
    expect(() =>
      parseLinuxGatewayEnrollment(enrollment([entry({ endpointHost: 'bad host/' })])),
    ).toThrow('endpointHost must be an IP literal or DNS hostname');
    expect(() => parseLinuxGatewayEnrollment({ schemaVersion: 2, gateways: [entry()] })).toThrow(
      'schemaVersion must be 1',
    );
  });
});

describe('enrollment resolutions and integration', () => {
  it('maps entries to plane resolutions with per-gateway tunnel declarations', () => {
    const [resolution] = enrollmentResolutions(parseLinuxGatewayEnrollment(enrollment()));
    expect(resolution).toMatchObject({
      gatewayId: 'gw-fast',
      underlaySourceId: 'linux-host:eth0',
      host: '198.51.100.10',
      port: 51820,
      enabled: true,
    });
    expect(resolution?.tunnel?.peerPublicKey).toBe(PEER_KEY);
    expect(resolution?.tunnel?.credentialRef).toBe('gw-fast-key');
  });

  it('builds one authorized provider per gateway behind a single control plane', () => {
    const parsed = parseLinuxGatewayEnrollment(
      enrollment([
        entry(),
        entry({
          gatewayId: 'gw-slow',
          endpointHost: '198.51.100.11',
          credentialRef: 'gw-slow-key',
          interfaceName: 'irpwg1',
          addressCidr: '10.91.0.2/32',
          enabled: true,
          trusted: false,
        }),
      ]),
    );
    const integration = createLinuxEnrolledGatewayIntegration(parsed, {
      credentialStore: { getPrivateKey: async () => `${'B'.repeat(43)}=` },
    });

    expect(integration.providers.map((p) => p.id)).toEqual([
      providerIdForEnrolledGateway('gw-fast'),
      providerIdForEnrolledGateway('gw-slow'),
    ]);
    expect(integration.controlPlane.configured).toBe(true);
    expect(integration.tunnelProviderFor('gw-slow')).toBe('wireguard:gw-slow');
    expect(integration.tunnelProviderFor('unknown')).toBeUndefined();
    // Only trusted+enabled gateways are in the operator allow-list.
    expect(integration.trustedGatewayIds()).toEqual(['gw-fast']);
    expect(integration.adoptConfigurationFor('gw-slow')?.metadata).toEqual({
      gatewayId: 'gw-slow',
    });
    expect(integration.routeDiscoveryProviders.map((p) => p.id)).toEqual([
      'linux-wireguard-route-discovery:gw-fast',
      'linux-wireguard-route-discovery:gw-slow',
    ]);
  });
});

describe('dynamic enrollment reconciliation (no daemon restart)', () => {
  const slow = (overrides: Record<string, unknown> = {}) =>
    entry({
      gatewayId: 'gw-slow',
      ownerId: 'community-2',
      endpointHost: '198.51.100.11',
      endpointPort: 51821,
      credentialRef: 'gw-slow-key',
      interfaceName: 'irpwg1',
      addressCidr: '10.91.0.2/32',
      allowedIPs: ['198.51.100.201/32'],
      ...overrides,
    });
  const integrationFor = (gateways: unknown[], path?: string) =>
    createLinuxEnrolledGatewayIntegration(
      parseLinuxGatewayEnrollment(enrollment(gateways)),
      { credentialStore: { getPrivateKey: async () => `${'B'.repeat(43)}=` } },
      path ? new FileLinuxGatewayEnrollmentSource(path) : undefined,
    );

  it('adds, replaces and removes providers, configurations and route discovery in place', () => {
    const integration = integrationFor([entry(), slow()]);
    expect(integration.providers.map((p) => p.id)).toEqual(['wireguard:gw-fast', 'wireguard:gw-slow']);
    expect(integration.tunnelProviderFor('gw-slow')).toBe('wireguard:gw-slow');

    // add: a gateway that was not enrolled at startup becomes usable without a restart
    const added = integration.reconcile(enrollmentResolutions(parseLinuxGatewayEnrollment(enrollment([
      entry(),
      slow(),
      slow({ gatewayId: 'gw-third', endpointHost: '198.51.100.12', interfaceName: 'irpwg2', addressCidr: '10.92.0.2/32', credentialRef: 'gw-third-key' }),
    ]))));
    expect(added.added).toEqual(['gw-third']);
    expect(integration.tunnelProviderFor('gw-third')).toBe('wireguard:gw-third');
    expect(integration.routeDiscoveryProviders.map((p) => p.id)).toEqual([
      'linux-wireguard-route-discovery:gw-fast',
      'linux-wireguard-route-discovery:gw-slow',
      'linux-wireguard-route-discovery:gw-third',
    ]);
    expect(integration.controlPlane.configured).toBe(true);

    // replace: a changed declaration swaps the provider and its configuration, never duplicates
    const previous = integration.providers.find((p) => p.id === 'wireguard:gw-fast');
    const replaced = integration.reconcile(enrollmentResolutions(parseLinuxGatewayEnrollment(enrollment([
      entry({ endpointPort: 51830 }),
      slow(),
      slow({ gatewayId: 'gw-third', endpointHost: '198.51.100.12', interfaceName: 'irpwg2', addressCidr: '10.92.0.2/32', credentialRef: 'gw-third-key' }),
    ]))));
    expect(replaced.replaced).toEqual(['gw-fast']);
    expect(integration.providers.filter((p) => p.id === 'wireguard:gw-fast')).toHaveLength(1);
    expect(integration.providers.find((p) => p.id === 'wireguard:gw-fast')).not.toBe(previous);
    expect(integration.configurations.get('gw-fast')?.endpointPort).toBe(51830);
    expect(integration.routeDiscoveryProviders.map((p) => p.id)).toEqual([
      'linux-wireguard-route-discovery:gw-fast',
      'linux-wireguard-route-discovery:gw-slow',
      'linux-wireguard-route-discovery:gw-third',
    ]);

    // remove: a delisted gateway leaves no provider, configuration or route discovery behind
    const removed = integration.reconcile(enrollmentResolutions(parseLinuxGatewayEnrollment(enrollment([entry({ endpointPort: 51830 })]))));
    expect([...removed.removed].sort()).toEqual(['gw-slow', 'gw-third']);
    expect(integration.tunnelProviderFor('gw-slow')).toBeUndefined();
    expect(integration.tunnelProviderFor('gw-third')).toBeUndefined();
    expect(integration.configurations.has('gw-slow')).toBe(false);
    expect(integration.routeDiscoveryProviders.map((p) => p.id)).toEqual([
      'linux-wireguard-route-discovery:gw-fast',
    ]);
  });

  it('is a no-op when the enrollment did not change and notifies only on a change', () => {
    const integration = integrationFor([entry(), slow()]);
    const changes: unknown[] = [];
    const unsubscribe = integration.subscribe((change) => changes.push(change));
    const resolutions = enrollmentResolutions(parseLinuxGatewayEnrollment(enrollment([entry(), slow()])));

    expect(integration.reconcile(resolutions)).toMatchObject({ added: [], replaced: [], removed: [] });
    expect(changes).toEqual([]);

    integration.reconcile(enrollmentResolutions(parseLinuxGatewayEnrollment(enrollment([entry()]))));
    expect(changes).toHaveLength(1);
    unsubscribe();
    integration.reconcile(enrollmentResolutions(parseLinuxGatewayEnrollment(enrollment([entry(), slow()]))));
    expect(changes).toHaveLength(1);
  });

  it('changes nothing when a new declaration is invalid', () => {
    const integration = integrationFor([entry()]);
    const before = [...integration.providers];
    expect(() =>
      integration.reconcile([
        ...enrollmentResolutions(parseLinuxGatewayEnrollment(enrollment([entry()]))),
        {
          gatewayId: 'gw-broken',
          enabled: true,
          host: '198.51.100.99',
          port: 51822,
          family: 'ipv4' as const,
          underlaySourceId: 'linux-host:eth0',
        },
      ]),
    ).toThrow(/declares no tunnel/);
    expect(integration.providers).toEqual(before);
    expect(integration.tunnelProviderFor('gw-broken')).toBeUndefined();
  });

  it('can await a signed-feed bootstrap when the enrollment file does not exist yet', () => {
    const path = join(emptyDirectory(), 'gateways.json');
    const source = new FileLinuxGatewayEnrollmentSource(path, undefined, { allowMissing: true });
    expect(source.resolutions()).toEqual([]);
    expect(source.trustedGatewayIds()).toEqual([]);
    expect(source.lastError()).toBeUndefined();

    writeFileSync(path, JSON.stringify(enrollment([entry()])));
    expect(source.resolutions().map((resolution) => resolution.gatewayId)).toEqual(['gw-fast']);
    expect(source.trustedGatewayIds()).toEqual(['gw-fast']);
  });

  it('still fails closed on an absent file when no feed bootstrap is allowed', () => {
    const path = join(emptyDirectory(), 'gateways.json');
    const source = new FileLinuxGatewayEnrollmentSource(path);
    expect(source.resolutions()).toEqual([]);
    expect(source.lastError()).toContain('cannot be read');
  });

  it('follows the file source through the same integration object', () => {
    const path = writeEnrollment(enrollment([entry()]));
    const integration = integrationFor([entry()], path);
    expect(integration.resolutions().map((r) => r.gatewayId)).toEqual(['gw-fast']);

    writeFileSync(path, JSON.stringify(enrollment([entry(), slow()])));
    const resolutions = integration.resolutions();
    expect(resolutions.map((r) => r.gatewayId)).toEqual(['gw-fast', 'gw-slow']);
    integration.reconcile(resolutions);
    expect(integration.tunnelProviderFor('gw-slow')).toBe('wireguard:gw-slow');

    // An unreadable source fails closed: every gateway is delisted, nothing stale is served.
    writeFileSync(path, 'not json');
    const failed = integration.resolutions();
    expect(failed).toEqual([]);
    expect(integration.enrollmentError()).toContain('not valid JSON');
    integration.reconcile(failed);
    expect(integration.providers).toEqual([]);
    expect(integration.routeDiscoveryProviders).toEqual([]);
    expect(integration.controlPlane.configured).toBe(false);
  });
});

describe('readLinuxNetworkingEnvironment with enrollment', () => {
  const baseEnv = {
    IRP_GATEWAY_SELECTION_ENABLED: '1',
    IRP_GATEWAY_DESTINATION_HOST: '198.51.100.200',
    IRP_GATEWAY_DESTINATION_PORT: '18080',
  };

  it('configures gateway selection from the enrollment file without env tunnel/trusted sources', () => {
    const path = writeEnrollment(enrollment());
    const networking = readLinuxNetworkingEnvironment({
      ...baseEnv,
      IRP_GATEWAY_ENROLLMENT_FILE: path,
    });
    expect(networking.errors).toEqual([]);
    expect(networking.gatewaySelection?.gatewayEnrollmentFile).toBe(path);
    expect(networking.gatewaySelection?.gatewayEnrollment?.gateways[0]?.gatewayId).toBe('gw-fast');
    expect(networking.wireGuard).toBeUndefined();
  });

  it('reports an invalid enrollment file as a configuration error, not silently', () => {
    const path = writeEnrollment({ schemaVersion: 1, gateways: [entry({ trusted: 'yes' })] });
    const networking = readLinuxNetworkingEnvironment({
      ...baseEnv,
      IRP_GATEWAY_ENROLLMENT_FILE: path,
    });
    expect(networking.gatewaySelection).toBeUndefined();
    expect(networking.errors.join(' ')).toContain('gateway enrollment');
  });

  it('requires an absolute enrollment path and selection to be enabled', () => {
    const relative = readLinuxNetworkingEnvironment({
      ...baseEnv,
      IRP_GATEWAY_ENROLLMENT_FILE: 'relative/gateways.json',
    });
    expect(relative.errors.join(' ')).toContain('must be an absolute path');

    const disabled = readLinuxNetworkingEnvironment({
      IRP_GATEWAY_ENROLLMENT_FILE: '/tmp/gateways.json',
    });
    expect(disabled.errors.join(' ')).toContain('IRP_GATEWAY_ENROLLMENT_FILE requires');
  });

  it('readLinuxGatewayEnrollmentFile rejects non-JSON and missing files', () => {
    expect(() => readLinuxGatewayEnrollmentFile('/nonexistent/irp-gateways.json')).toThrow(
      'cannot be read',
    );
    const path = writeEnrollment('not json');
    expect(() => readLinuxGatewayEnrollmentFile(path)).toThrow('not valid JSON');
  });

  it('distinguishes an absent file from invalid content and accepts absence only with a feed', () => {
    const path = join(emptyDirectory(), 'gateways.json');
    expect(readLinuxGatewayEnrollmentFileIfExists(path)).toBeUndefined();
    expect(readLinuxGatewayEnrollmentFileIfExists(writeEnrollment(enrollment()))?.gateways).toHaveLength(1);
    expect(() => readLinuxGatewayEnrollmentFileIfExists(writeEnrollment('not json'))).toThrow(
      'not valid JSON',
    );

    const publisher = generateKeyPairSync('ed25519').publicKey;
    const der = publisher.export({ type: 'spki', format: 'der' }).toString('base64');
    const feedEnvironment = {
      ...baseEnv,
      IRP_GATEWAY_ENROLLMENT_FILE: path,
      IRP_GATEWAY_FEED_URL: 'https://feed.example.test/gateways.json',
      IRP_GATEWAY_FEED_TRUSTED_KEYS: `publisher-1=${der}`,
      IRP_GATEWAY_FEED_UNDERLAY_SOURCE_ID: 'linux-host:eth0',
    };
    const withoutFeed = readLinuxNetworkingEnvironment({
      ...baseEnv,
      IRP_GATEWAY_ENROLLMENT_FILE: path,
    });
    expect(withoutFeed.gatewaySelection).toBeUndefined();
    expect(withoutFeed.errors.join(' ')).toContain('cannot be read');

    const withFeed = readLinuxNetworkingEnvironment(feedEnvironment);
    expect(withFeed.errors).toEqual([]);
    expect(withFeed.gatewaySelection?.gatewayEnrollment).toBeUndefined();
    expect(withFeed.gatewaySelection?.gatewayFeed?.url).toBe(
      'https://feed.example.test/gateways.json',
    );

    const corrupt = writeEnrollment('not json');
    const corruptWithFeed = readLinuxNetworkingEnvironment({
      ...feedEnvironment,
      IRP_GATEWAY_ENROLLMENT_FILE: corrupt,
    });
    expect(corruptWithFeed.gatewaySelection).toBeUndefined();
    expect(corruptWithFeed.errors.join(' ')).toContain('not valid JSON');
  });
});
