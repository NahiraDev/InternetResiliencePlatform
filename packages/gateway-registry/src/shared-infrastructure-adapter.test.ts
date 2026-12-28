import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  InMemoryGatewayFleetManager,
  type GatewayMetadata,
  type GatewayProvisioningMetadata,
  InMemoryGatewayRegistry,
} from './index.js';
import {
  SharedInfrastructureAdapter,
  type SharedInfrastructureEgressVerifier,
} from './shared-infrastructure-adapter.js';
import type { AcquisitionResult, Allocation, CapacityOffer, Entitlement } from './capacity-contracts.js';

const now = () => new Date();

const capacityProfile = (overrides: Partial<NonNullable<GatewayMetadata['serviceCapacity']>> = {}) => {
  const validatedAt = now().toISOString();
  return {
    region: 'eu-central-1',
    throughputClassMbps: 75,
    burstThroughputMbps: 120,
    quotaBytes: 10 * 1024 * 1024 * 1024,
    termsRef: 'partner-terms:contract-2026-01',
    trustScore: 0.94,
    failureDomain: 'partner-fd-1',
    entitlementScope: 'bandwidth.mbps.75.region.eu-central-1',
    evidenceRef: 'provider-capacity-report:report-2026-12-04-001',
    evidenceSource: 'provider-reported' as const,
    validatedAt,
    expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    ...overrides,
  };
};

const gateway = (
  id: string,
  overrides: Partial<GatewayMetadata> = {},
): GatewayMetadata => {
  const timestamp = now().toISOString();
  return {
    id,
    name: `Gateway ${id}`,
    region: 'eu-central-1',
    countryCode: 'DE',
    providerId: 'partner-provider',
    endpoint: { host: `${id}.egress.example.test`, port: 51820, family: 'ipv4' },
    ownership: { ownerId: 'partner-operator', managedBy: 'provider' },
    capabilities: {
      tunnelProtocols: ['wireguard'],
      addressFamilies: ['ipv4'],
      transports: ['udp'],
      features: ['egress', 'health-check'],
    },
    tunnel: {
      protocol: 'wireguard',
      credentialRef: `irp-wg-${id}`,
      routingMode: 'splitTunnel',
      addressCidr: '10.99.0.2/32',
      allowedDestinations: ['198.51.100.10/32'],
      interfaceName: `irp-${id}`,
      keepaliveSeconds: 25,
    },
    serviceCapacity: capacityProfile({ failureDomain: `partner-fd-${id}` }),
    lifecycle: 'active',
    trust: 'trusted',
    tags: ['shared-infrastructure'],
    createdAt: timestamp,
    updatedAt: timestamp,
    ...overrides,
  };
};

const provisioning: GatewayProvisioningMetadata = {
  requestedBy: 'test-operator',
  source: 'provider',
  requestedAt: now().toISOString(),
  configurationVersion: '1',
};

const createHarness = (options: {
  readonly ids?: readonly string[];
  readonly authorizedGatewayIds?: readonly string[] | (() => readonly string[]);
  readonly verifier?: SharedInfrastructureEgressVerifier;
  readonly profiles?: Readonly<Record<string, Partial<NonNullable<GatewayMetadata['serviceCapacity']>>>>;
} = {}) => {
  const registry = new InMemoryGatewayRegistry();
  const fleetManager = new InMemoryGatewayFleetManager(registry);
  const ids = options.ids ?? ['gw-1', 'gw-2'];

  for (const id of ids) {
    const profileOverrides = options.profiles?.[id];
    fleetManager.register(
      gateway(id, {
        ...(profileOverrides === undefined
          ? {}
          : { serviceCapacity: capacityProfile(profileOverrides) }),
      }),
      provisioning,
    );
    fleetManager.setCapacityLimit(id, 2);
  }

  const verifier = options.verifier ?? (async () => ({
    verified: true,
    egressVerified: true,
    measuredThroughputMbps: 82,
    latencyMs: 37,
    verifiedAt: now().toISOString(),
  }));

  const adapter = new SharedInfrastructureAdapter({
    adapterId: 'test-shared-infrastructure',
    authorizedGatewayIds: options.authorizedGatewayIds ?? ids,
    registry,
    fleetManager,
    verifyEgress: verifier,
  });

  return { adapter, registry, fleetManager, verifier };
};

const entitlementFor = (offer: CapacityOffer): Entitlement => ({
  entitlementId: 'ent-1',
  tenantId: 'tenant-1',
  planId: 'plan-1',
  scope: offer.entitlementScope,
  quotaBytes: 5 * 1024 * 1024 * 1024,
  usedBytes: 0,
  expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
  renewal: { autoRenew: false },
  status: 'active',
});

const allocationFor = (offer: CapacityOffer, entitlement: Entitlement): Allocation => ({
  allocationId: 'alloc-1',
  offerId: offer.offerId,
  entitlementId: entitlement.entitlementId,
  tenantId: entitlement.tenantId,
  reservedThroughputMbps: offer.throughputClassMbps,
  reservedBytes: 1024 * 1024 * 1024,
  startAt: now().toISOString(),
  expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
  fencingToken: 'fence-1',
  decisionEpoch: 1,
  status: 'reserved',
});

const firstOffer = (offers: CapacityOffer[]): CapacityOffer => {
  const offer = offers[0];
  if (!offer) throw new Error('no real capacity offer found');
  return offer;
};

describe('SharedInfrastructureAdapter', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('discovers offers only from authorized, active, trusted gateways with fresh evidence and fleet headroom', async () => {
    const { adapter, fleetManager, registry } = createHarness({ ids: ['gw-1', 'gw-2', 'gw-3'] });
    registry.setTrust('gw-2', 'revoked');
    fleetManager.setAllocatedCapacity('gw-3', 2);

    const offers = await adapter.discoverOffers('eu-central-1');

    expect(offers).toHaveLength(1);
    expect(offers[0]!.offerId).toMatch(/^gw-1:/);
    expect(offers[0]).toMatchObject({
      providerId: 'partner-provider',
      region: 'eu-central-1',
      countryCode: 'DE',
      model: 'shared-infrastructure',
      protocols: ['wireguard'],
      throughputClassMbps: 75,
      burstThroughputMbps: 120,
      quotaBytes: 10 * 1024 * 1024 * 1024,
      termsRef: 'partner-terms:contract-2026-01',
      trust: 0.94,
      failureDomain: 'partner-fd-gw-1',
      entitlementScope: 'bandwidth.mbps.75.region.eu-central-1',
      providerMetadata: {
        gatewayId: 'gw-1',
        evidenceRef: 'provider-capacity-report:report-2026-12-04-001',
        evidenceSource: 'provider-reported',
      },
    });
  });

  it('does not invent a provider identity when a gateway has no provider ID', async () => {
    const registry = new InMemoryGatewayRegistry();
    const fleetManager = new InMemoryGatewayFleetManager(registry);
    const gatewayWithoutProvider = gateway('gw-no-provider');
    delete gatewayWithoutProvider.providerId;
    fleetManager.register(gatewayWithoutProvider, provisioning);
    fleetManager.setCapacityLimit('gw-no-provider', 2);
    const adapter = new SharedInfrastructureAdapter({
      adapterId: 'test-shared-infrastructure',
      authorizedGatewayIds: ['gw-no-provider'],
      registry,
      fleetManager,
      verifyEgress: async () => ({
        verified: false,
        egressVerified: false,
        verifiedAt: now().toISOString(),
      }),
    });

    expect(await adapter.discoverOffers()).toEqual([]);
  });

  it('filters by region and never manufactures offers when inventory is empty', async () => {
    const { adapter } = createHarness({ ids: [] });
    expect(await adapter.discoverOffers()).toEqual([]);
    expect(await adapter.discoverOffers('us-east')).toEqual([]);
  });

  it('rejects stale provider capacity evidence', async () => {
    const { adapter } = createHarness({
      ids: ['gw-old'],
      profiles: {
        'gw-old': { validatedAt: new Date(Date.now() - 10 * 60 * 1000).toISOString() },
      },
    });

    expect(await adapter.discoverOffers()).toEqual([]);
  });

  it('rejects capacity evidence that does not contain its terms and provenance', () => {
    const registry = new InMemoryGatewayRegistry();
    expect(() => registry.register(gateway('invalid', {
      serviceCapacity: capacityProfile({ evidenceRef: ' ' }),
    }))).toThrow('gateway service capacity evidenceRef is required');
  });

  it('acquires only the current canonical offer and uses its real endpoint and host-held credential reference', async () => {
    const { adapter, fleetManager } = createHarness({ ids: ['gw-1'] });
    const offer = firstOffer(await adapter.discoverOffers());
    const entitlement = entitlementFor(offer);
    const allocation = allocationFor(offer, entitlement);

    const result: AcquisitionResult = await adapter.acquire(offer, entitlement, allocation);

    expect(result.providerResourceId).toBe('gw-1');
    expect(result.credentialsRef).toBe('irp-wg-gw-1');
    expect(result.tunnelConfig).toMatchObject({
      protocol: 'wireguard',
      localEndpoint: { host: '0.0.0.0', port: 0, family: 'ipv4' },
      remoteEndpoint: { host: 'gw-1.egress.example.test', port: 51820, family: 'ipv4' },
      parameters: {
        gatewayId: 'gw-1',
        credentialRef: 'irp-wg-gw-1',
        routingMode: 'splitTunnel',
        addressCidr: '10.99.0.2/32',
        interfaceName: 'irp-gw-1',
        keepaliveSeconds: 25,
      },
    });
    expect(fleetManager.get('gw-1')?.capacity.reserved).toBe(1);
    expect(result.credentialsRef).not.toContain('fence-1');
  });

  it('rejects a tampered offer gateway ID', async () => {
    const { adapter } = createHarness({ ids: ['gw-1'] });
    const offer = firstOffer(await adapter.discoverOffers());
    const tampered = {
      ...offer,
      providerMetadata: { ...offer.providerMetadata, gatewayId: 'unauthorized-gw' },
    };
    const entitlement = entitlementFor(offer);
    const allocation = allocationFor(tampered, entitlement);

    await expect(adapter.acquire(tampered, entitlement, allocation)).rejects.toThrow(
      'gateway unauthorized-gw is not authorized for this adapter',
    );
  });

  it('releases the fleet reservation exactly once', async () => {
    const { adapter, fleetManager } = createHarness({ ids: ['gw-1'] });
    const offer = firstOffer(await adapter.discoverOffers());
    const entitlement = entitlementFor(offer);
    const allocation = allocationFor(offer, entitlement);
    const result = await adapter.acquire(offer, entitlement, allocation);

    const released = await adapter.release(result.acquisitionId);
    expect(released.released).toBe(true);
    expect(fleetManager.get('gw-1')?.capacity.reserved).toBe(0);
    expect(await adapter.release(result.acquisitionId)).toMatchObject({ released: false });
  });

  it('can verify an acquisition that consumed the last available fleet slot', async () => {
    const { adapter, fleetManager } = createHarness({ ids: ['gw-only'] });
    fleetManager.setCapacityLimit('gw-only', 1);
    const offer = firstOffer(await adapter.discoverOffers());
    const entitlement = entitlementFor(offer);
    const allocation = allocationFor(offer, entitlement);
    const result = await adapter.acquire(offer, entitlement, allocation);

    expect(fleetManager.get('gw-only')?.capacity.reserved).toBe(1);
    await expect(adapter.verify(result.acquisitionId)).resolves.toMatchObject({
      verified: true,
      egressVerified: true,
      measuredThroughputMbps: 82,
    });
  });

  it('returns measured verifier evidence without substituting advertised capacity for measured throughput', async () => {
    const verifier: SharedInfrastructureEgressVerifier = vi.fn(async () => ({
      verified: true,
      egressVerified: true,
      measuredThroughputMbps: 82,
      latencyMs: 37,
      verifiedAt: now().toISOString(),
    }));
    const { adapter } = createHarness({ ids: ['gw-1'], verifier });
    const offer = firstOffer(await adapter.discoverOffers());
    const entitlement = entitlementFor(offer);
    const allocation = allocationFor(offer, entitlement);
    const result = await adapter.acquire(offer, entitlement, allocation);

    const verification = await adapter.verify(result.acquisitionId);

    expect(verifier).toHaveBeenCalledWith(expect.objectContaining({
      acquisitionId: result.acquisitionId,
      gateway: expect.objectContaining({ id: 'gw-1' }),
      offer,
      allocation,
      tunnelConfig: result.tunnelConfig,
    }));
    expect(verification).toEqual({
      verified: true,
      egressVerified: true,
      measuredThroughputMbps: 82,
      latencyMs: 37,
      verifiedAt: expect.any(String),
    });
  });

  it('preserves a failed real egress verification instead of reporting success', async () => {
    const verifier: SharedInfrastructureEgressVerifier = vi.fn(async () => ({
      verified: false,
      egressVerified: false,
      verifiedAt: now().toISOString(),
      failureReason: 'destination unreachable through the acquired gateway',
    }));
    const { adapter } = createHarness({ ids: ['gw-1'], verifier });
    const offer = firstOffer(await adapter.discoverOffers());
    const entitlement = entitlementFor(offer);
    const allocation = allocationFor(offer, entitlement);
    const result = await adapter.acquire(offer, entitlement, allocation);

    await expect(adapter.verify(result.acquisitionId)).resolves.toMatchObject({
      verified: false,
      egressVerified: false,
      failureReason: 'destination unreachable through the acquired gateway',
    });
  });

  it('rejects measured throughput below the advertised capacity class', async () => {
    const verifier: SharedInfrastructureEgressVerifier = vi.fn(async () => ({
      verified: true,
      egressVerified: true,
      measuredThroughputMbps: 40,
      latencyMs: 42,
      verifiedAt: now().toISOString(),
    }));
    const { adapter } = createHarness({ ids: ['gw-1'], verifier });
    const offer = firstOffer(await adapter.discoverOffers());
    const entitlement = entitlementFor(offer);
    const allocation = allocationFor(offer, entitlement);
    const result = await adapter.acquire(offer, entitlement, allocation);

    await expect(adapter.verify(result.acquisitionId)).resolves.toMatchObject({
      verified: false,
      egressVerified: true,
      measuredThroughputMbps: 40,
      failureReason: 'measured throughput did not meet the capacity offer minimum',
    });
  });

  it('re-reads its authorization source so newly trusted gateways become acquirable without rebuilding the adapter', async () => {
    let authorized: readonly string[] = ['gw-1'];
    const { adapter } = createHarness({
      ids: ['gw-1', 'gw-2'],
      authorizedGatewayIds: () => authorized,
    });

    const before = await adapter.discoverOffers();
    expect(before.map((offer) => offer.providerMetadata.gatewayId)).toEqual(['gw-1']);

    authorized = ['gw-1', 'gw-2'];
    const after = await adapter.discoverOffers();
    expect(after.map((offer) => offer.providerMetadata.gatewayId).sort()).toEqual(['gw-1', 'gw-2']);

    authorized = ['gw-1'];
    const offer = firstOffer(await adapter.discoverOffers());
    const entitlement = entitlementFor(offer);
    const allocation = allocationFor(offer, entitlement);
    const acquisition = await adapter.acquire(offer, entitlement, allocation);
    authorized = [];
    await expect(adapter.verify(acquisition.acquisitionId)).resolves.toMatchObject({
      verified: false,
      failureReason: 'gateway authorization, trust or capacity evidence is no longer valid',
    });
  });

  it('fails closed on discovery, acquisition and verification when the authorization source throws or is invalid', async () => {
    let authorized: readonly string[] = ['gw-1'];
    let fail = false;
    const { adapter } = createHarness({
      ids: ['gw-1'],
      authorizedGatewayIds: () => {
        if (fail) throw new Error('enrollment source unreadable');
        return authorized;
      },
    });
    const offer = firstOffer(await adapter.discoverOffers());
    const entitlement = entitlementFor(offer);
    const allocation = allocationFor(offer, entitlement);
    const acquisition = await adapter.acquire(offer, entitlement, allocation);

    fail = true;
    expect(await adapter.discoverOffers()).toEqual([]);
    await expect(adapter.acquire(offer, entitlement, allocation)).rejects.toThrow(
      'gateway gw-1 is not authorized for this adapter',
    );
    await expect(adapter.verify(acquisition.acquisitionId)).resolves.toMatchObject({
      verified: false,
      failureReason: 'gateway authorization, trust or capacity evidence is no longer valid',
    });

    fail = false;
    authorized = ['gw-1', 'gw-1'];
    expect(await adapter.discoverOffers()).toEqual([]);
    await expect(adapter.acquire(offer, entitlement, allocation)).rejects.toThrow(
      'gateway gw-1 is not authorized for this adapter',
    );
    await expect(adapter.verify(acquisition.acquisitionId)).resolves.toMatchObject({
      verified: false,
      failureReason: 'gateway authorization, trust or capacity evidence is no longer valid',
    });
  });

  it('returns a failed verification for an unknown acquisition', async () => {
    const { adapter } = createHarness({ ids: ['gw-1'] });
    await expect(adapter.verify('unknown-acq')).resolves.toMatchObject({
      verified: false,
      egressVerified: false,
      failureReason: 'acquisition not found',
    });
  });
});
