import { describe, expect, it } from 'vitest';
import type { ProvisioningSession } from '@irp/resilience-runtime';
import { summarizeCapacitySession } from './capacity-control.js';

/**
 * Security regression coverage for the operator-facing capacity projection (issue #463 G10).
 *
 * The control socket is owner-only, but the projection is the boundary where session records
 * leave the canonical service. Only the whitelisted fields below may cross it; tunnel
 * configuration, credential references, provider metadata and allocation fencing tokens must
 * never be serialized to an operator response or audit payload.
 */
const SECRET_CANARIES = [
  'CREDENTIAL-REF-CANARY',
  'TUNNEL-PRIVATE-KEY-CANARY',
  'TUNNEL-PRESHARED-KEY-CANARY',
  'ACQUISITION-CREDENTIALS-REF-CANARY',
  'PROVIDER-API-KEY-CANARY',
  'PROVIDER-METADATA-TOKEN-CANARY',
  'FENCING-TOKEN-CANARY',
];

const fullSession: ProvisioningSession = {
  sessionId: 'prov-1',
  tenantId: 'tenant-1',
  planId: 'plan-1',
  state: 'ACTIVE',
  decisionEpoch: 4,
  correlationId: 'corr-1',
  destinationPrefix: '203.0.113.0/24',
  adapterId: 'shared-infrastructure',
  tunnelId: 'tunnel-1',
  tunnelInterfaceName: 'wg-irp-1',
  usageGap: false,
  providerReleaseConfirmed: false,
  createdAt: '2026-12-20T10:00:00.000Z',
  updatedAt: '2026-12-20T10:01:00.000Z',
  offer: {
    offerId: 'offer-1',
    providerId: 'provider-1',
    region: 'eu-west',
    countryCode: 'DE',
    model: 'shared-infrastructure',
    protocols: ['wireguard'],
    throughputClassMbps: 100,
    burstThroughputMbps: 200,
    quotaBytes: 1_000_000,
    expiresAt: '2026-12-21T10:00:00.000Z',
    termsRef: 'terms://provider-1/shared/v1',
    trust: 0.9,
    failureDomain: 'fd-1',
    entitlementScope: 'bandwidth.mbps.100',
    validatedAt: '2026-12-20T09:55:00.000Z',
    providerMetadata: {
      apiKey: 'PROVIDER-API-KEY-CANARY',
      endpoint: 'https://provider.example.test',
    },
  },
  entitlement: {
    entitlementId: 'ent-1',
    tenantId: 'tenant-1',
    planId: 'plan-1',
    scope: 'bandwidth.mbps.100',
    quotaBytes: 1_000_000,
    usedBytes: 250_000,
    expiresAt: '2026-12-31T00:00:00.000Z',
    renewal: { autoRenew: true, renewalWindowDays: 3 },
    status: 'active',
  },
  allocation: {
    allocationId: 'alloc-1',
    offerId: 'offer-1',
    entitlementId: 'ent-1',
    tenantId: 'tenant-1',
    reservedThroughputMbps: 100,
    reservedBytes: 500_000,
    startAt: '2026-12-20T10:00:00.000Z',
    expiresAt: '2026-12-21T10:00:00.000Z',
    fencingToken: 'FENCING-TOKEN-CANARY',
    decisionEpoch: 4,
    status: 'active',
  },
  acquisitionResult: {
    acquisitionId: 'acq-1',
    providerResourceId: 'resource-1',
    credentialsRef: 'ACQUISITION-CREDENTIALS-REF-CANARY',
    acquiredAt: '2026-12-20T10:00:30.000Z',
    providerMetadata: { sessionToken: 'PROVIDER-METADATA-TOKEN-CANARY' },
    tunnelConfig: {
      protocol: 'wireguard',
      localEndpoint: { host: '10.0.0.2', port: 51820, family: 'ipv4' },
      remoteEndpoint: { host: '198.51.100.10', port: 51820, family: 'ipv4' },
      parameters: {
        interfaceName: 'wg-irp-1',
        credentialRef: 'CREDENTIAL-REF-CANARY',
        privateKey: 'TUNNEL-PRIVATE-KEY-CANARY',
        presharedKey: 'TUNNEL-PRESHARED-KEY-CANARY',
      },
    },
  },
  tunnelConfig: {
    protocol: 'wireguard',
    localEndpoint: { host: '10.0.0.2', port: 51820, family: 'ipv4' },
    remoteEndpoint: { host: '198.51.100.10', port: 51820, family: 'ipv4' },
    parameters: {
      interfaceName: 'wg-irp-1',
      credentialRef: 'CREDENTIAL-REF-CANARY',
      privateKey: 'TUNNEL-PRIVATE-KEY-CANARY',
    },
  },
  verificationResult: {
    verified: true,
    egressVerified: true,
    measuredThroughputMbps: 98.5,
    latencyMs: 21,
    verifiedAt: '2026-12-20T10:01:00.000Z',
  },
  rollbackResult: { success: true, failures: [] },
  operationalProof: {
    tunnelId: 'tunnel-1',
    interfaceName: 'wg-irp-1',
    destinationPrefix: '203.0.113.0/24',
    verifiedAt: '2026-12-20T10:01:00.000Z',
  },
  usageBaseline: {
    bytesIn: 100,
    bytesOut: 200,
    measuredAt: '2026-12-20T10:00:45.000Z',
    source: 'tunnel-counter',
  },
};

const sortedKeys = (value: object): string[] => Object.keys(value).sort();

describe('summarizeCapacitySession credential isolation', () => {
  it('keeps sensitive session fields out of the operator projection', () => {
    const summary = summarizeCapacitySession(fullSession);
    const serialized = JSON.stringify(summary);
    for (const canary of SECRET_CANARIES) {
      expect(serialized).not.toContain(canary);
    }
    expect(summary).not.toHaveProperty('tunnelConfig');
    expect(summary).not.toHaveProperty('acquisitionResult');
    expect(summary).not.toHaveProperty('verificationResult');
    expect(summary).not.toHaveProperty('operationalProof');
    expect(summary).not.toHaveProperty('usageBaseline');
    expect(summary.adapterId).toBe('shared-infrastructure');
  });

  it('exposes only whitelisted keys at every level', () => {
    const summary = summarizeCapacitySession(fullSession);
    expect(sortedKeys(summary)).toEqual(
      [
        'acquisition',
        'adapterId',
        'allocation',
        'correlationId',
        'createdAt',
        'decisionEpoch',
        'destinationPrefix',
        'entitlement',
        'offer',
        'planId',
        'providerReleaseConfirmed',
        'rollbackResult',
        'sessionId',
        'state',
        'tenantId',
        'tunnel',
        'updatedAt',
        'usageGap',
        'verification',
      ].sort(),
    );
    expect(sortedKeys(summary.offer!)).toEqual(
      [
        'entitlementScope',
        'expiresAt',
        'failureDomain',
        'model',
        'offerId',
        'protocols',
        'providerId',
        'quotaBytes',
        'region',
        'termsRef',
        'throughputClassMbps',
        'trust',
      ].sort(),
    );
    expect(sortedKeys(summary.entitlement!)).toEqual(
      ['entitlementId', 'expiresAt', 'quotaBytes', 'scope', 'status', 'usedBytes'].sort(),
    );
    expect(sortedKeys(summary.allocation!)).toEqual(
      [
        'allocationId',
        'decisionEpoch',
        'entitlementId',
        'expiresAt',
        'offerId',
        'reservedBytes',
        'reservedThroughputMbps',
        'startAt',
        'status',
      ].sort(),
    );
    expect(sortedKeys(summary.acquisition!)).toEqual(
      ['acquiredAt', 'acquisitionId', 'providerResourceId'].sort(),
    );
    expect(sortedKeys(summary.tunnel!)).toEqual(['interfaceName', 'tunnelId'].sort());
    expect(sortedKeys(summary.verification!)).toEqual(
      ['egressVerified', 'latencyMs', 'measuredThroughputMbps', 'verified', 'verifiedAt'].sort(),
    );
    expect(sortedKeys(summary.rollbackResult!)).toEqual(['failures', 'success'].sort());
  });
});
