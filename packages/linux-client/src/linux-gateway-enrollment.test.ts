import { describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createLinuxEnrolledGatewayIntegration,
  enrollmentResolutions,
  parseLinuxGatewayEnrollment,
  providerIdForEnrolledGateway,
  readLinuxGatewayEnrollmentFile,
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

const writeEnrollment = (content: unknown): string => {
  const dir = mkdtempSync(join(tmpdir(), 'irp-enrollment-'));
  const path = join(dir, 'gateways.json');
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content));
  return path;
};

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
});
