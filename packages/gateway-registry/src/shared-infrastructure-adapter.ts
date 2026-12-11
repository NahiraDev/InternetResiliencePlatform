/**
 * Shared Infrastructure Acquisition Adapter
 *
 * Uses only gateways already enrolled in the canonical GatewayRegistry and GatewayFleetManager.
 * Capacity facts come from the gateway's explicitly recorded serviceCapacity profile; no offers,
 * endpoints, credentials, latency or throughput are synthesized by this adapter.
 *
 * External egress verification is mandatory and injected by the canonical host integration.
 */
import { randomUUID } from 'node:crypto';
import {
  assertAllocation,
  assertCapacityOffer,
  assertEntitlement,
  canEntitlementSatisfy,
  isCapacityOfferFresh,
  type AcquisitionAdapter,
  type AcquisitionResult,
  type Allocation,
  type CapacityAcquisitionModel,
  type CapacityOffer,
  type Entitlement,
  type ReleaseResult,
  type TunnelConfig,
  type VerificationResult,
} from './capacity-contracts.js';
import type {
  GatewayFleetManager,
  GatewayMetadata,
  GatewayRegistry,
} from './index.js';

const SUPPORTED_TUNNEL_PROTOCOLS = new Set<TunnelConfig['protocol']>([
  'wireguard',
  'openvpn',
  'ipsec',
  'custom',
]);

const DEFAULT_MAX_EVIDENCE_AGE_MS = 5 * 60 * 1000;

export interface SharedInfrastructureVerificationContext {
  readonly acquisitionId: string;
  readonly gateway: GatewayMetadata;
  readonly offer: CapacityOffer;
  readonly allocation: Allocation;
  readonly tunnelConfig: TunnelConfig;
}

export type SharedInfrastructureEgressVerifier = (
  context: SharedInfrastructureVerificationContext,
) => Promise<VerificationResult>;

export interface SharedInfrastructureConfig {
  readonly adapterId: string;
  /** Gateway IDs explicitly authorized for this adapter; discovery never expands this set. */
  readonly authorizedGatewayIds: readonly string[];
  /** The canonical gateway registry; no second inventory is maintained. */
  readonly registry: GatewayRegistry;
  /** The canonical fleet manager used for live capacity checks and reservations. */
  readonly fleetManager: GatewayFleetManager;
  /** Must prove reachability and egress through the acquired path using real traffic. */
  readonly verifyEgress: SharedInfrastructureEgressVerifier;
  /** Bounded freshness window for the provider/operator capacity evidence. */
  readonly maxEvidenceAgeMs?: number;
  readonly now?: () => Date;
}

interface ActiveAcquisition {
  readonly gatewayId: string;
  readonly offer: CapacityOffer;
  readonly allocation: Allocation;
  readonly tunnelConfig: TunnelConfig;
}

/**
 * Acquires one reserved unit from a pre-authorized gateway that is already present in the
 * canonical registry and fleet. It does not create remote infrastructure. It binds a real
 * endpoint and host-held credential reference from GatewayMetadata.tunnel.
 */
export class SharedInfrastructureAdapter implements AcquisitionAdapter {
  readonly adapterId: string;
  readonly model: CapacityAcquisitionModel = 'shared-infrastructure';

  private readonly authorizedGatewayIds: readonly string[];
  private readonly maxEvidenceAgeMs: number;
  private readonly now: () => Date;
  private readonly acquisitions = new Map<string, ActiveAcquisition>();

  constructor(private readonly config: SharedInfrastructureConfig) {
    if (!config.adapterId.trim()) throw new Error('adapterId is required');
    if (new Set(config.authorizedGatewayIds).size !== config.authorizedGatewayIds.length)
      throw new Error('authorizedGatewayIds must be unique');
    if (config.authorizedGatewayIds.some((id) => !id.trim()))
      throw new Error('authorizedGatewayIds must not contain empty values');
    this.adapterId = config.adapterId;
    this.authorizedGatewayIds = [...config.authorizedGatewayIds];
    this.maxEvidenceAgeMs = config.maxEvidenceAgeMs ?? DEFAULT_MAX_EVIDENCE_AGE_MS;
    if (
      !Number.isInteger(this.maxEvidenceAgeMs) ||
      this.maxEvidenceAgeMs < 1_000 ||
      this.maxEvidenceAgeMs > 24 * 60 * 60 * 1000
    ) {
      throw new RangeError('maxEvidenceAgeMs must be between 1000 and 86400000');
    }
    this.now = config.now ?? (() => new Date());
  }

  /** Build a fresh offer from registry evidence without asserting spare capacity. */
  private offerFromGateway(gateway: GatewayMetadata, now: Date): CapacityOffer | undefined {
    const providerId = gateway.providerId?.trim();
    const profile = gateway.serviceCapacity;
    const tunnel = gateway.tunnel;
    if (!providerId || !profile || !tunnel?.credentialRef?.trim())
      return undefined;
    if (!SUPPORTED_TUNNEL_PROTOCOLS.has(tunnel.protocol as TunnelConfig['protocol']))
      return undefined;

    const nowMs = now.getTime();
    const validatedAt = Date.parse(profile.validatedAt);
    const expiresAt = Date.parse(profile.expiresAt);
    if (
      !Number.isFinite(validatedAt) ||
      !Number.isFinite(expiresAt) ||
      validatedAt > nowMs + 30_000 ||
      nowMs - validatedAt > this.maxEvidenceAgeMs ||
      expiresAt <= nowMs
    ) return undefined;

    const offer: CapacityOffer = {
      offerId: `${gateway.id}:${profile.validatedAt}`,
      providerId,
      region: profile.region,
      ...(gateway.countryCode ? { countryCode: gateway.countryCode } : {}),
      model: this.model,
      protocols: [tunnel.protocol],
      throughputClassMbps: profile.throughputClassMbps,
      ...(profile.burstThroughputMbps === undefined
        ? {}
        : { burstThroughputMbps: profile.burstThroughputMbps }),
      quotaBytes: profile.quotaBytes,
      expiresAt: profile.expiresAt,
      termsRef: profile.termsRef,
      trust: profile.trustScore,
      failureDomain: profile.failureDomain,
      entitlementScope: profile.entitlementScope,
      validatedAt: profile.validatedAt,
      providerMetadata: {
        gatewayId: gateway.id,
        evidenceRef: profile.evidenceRef,
        evidenceSource: profile.evidenceSource,
      },
    };
    try {
      assertCapacityOffer(offer, now);
    } catch {
      return undefined;
    }
    return isCapacityOfferFresh(offer, now) ? offer : undefined;
  }

  /**
   * Discover only gateways with fresh capacity evidence, a real tunnel declaration, a host-held
   * credential reference, active/trusted lifecycle and available fleet capacity.
   */
  async discoverOffers(region?: string): Promise<CapacityOffer[]> {
    const now = this.now();
    const nowMs = now.getTime();
    if (!Number.isFinite(nowMs)) throw new Error('adapter clock must return a valid date');

    const offers: CapacityOffer[] = [];
    for (const gatewayId of this.authorizedGatewayIds) {
      const gateway = this.config.registry.get(gatewayId);
      if (!gateway || gateway.lifecycle !== 'active' || gateway.trust !== 'trusted') continue;

      const offer = this.offerFromGateway(gateway, now);
      if (!offer || (region !== undefined && offer.region !== region)) continue;

      const fleet = this.config.fleetManager.get(gatewayId);
      if (
        !fleet ||
        fleet.desiredState !== 'active' ||
        this.config.fleetManager.isUnderMaintenance(gatewayId, now) ||
        fleet.capacity.limit <= fleet.capacity.allocated + fleet.capacity.reserved
      ) continue;

      offers.push(offer);
    }

    return offers.sort((a, b) => a.offerId.localeCompare(b.offerId));
  }

  async acquire(
    offer: CapacityOffer,
    entitlement: Entitlement,
    allocation: Allocation,
  ): Promise<AcquisitionResult> {
    const now = this.now();
    assertCapacityOffer(offer, now);
    assertEntitlement(entitlement);
    assertAllocation(allocation);

    if (offer.model !== this.model)
      throw new Error(`offer model ${offer.model} not handled by this adapter`);
    if (allocation.status !== 'reserved')
      throw new Error('allocation must be reserved before acquisition');
    if (allocation.offerId !== offer.offerId)
      throw new Error('allocation offerId does not match the selected offer');
    if (allocation.entitlementId !== entitlement.entitlementId)
      throw new Error('allocation entitlementId does not match the entitlement');
    if (allocation.tenantId !== entitlement.tenantId)
      throw new Error('allocation tenantId does not match the entitlement tenant');
    if (allocation.reservedThroughputMbps !== offer.throughputClassMbps)
      throw new Error('allocation throughput must match the selected offer class');
    if (offer.quotaBytes > 0 && allocation.reservedBytes > offer.quotaBytes)
      throw new Error('allocation quota exceeds the capacity offer');
    if (Date.parse(allocation.expiresAt) > Date.parse(offer.expiresAt))
      throw new Error('allocation expires after the capacity offer');
    if (Date.parse(allocation.expiresAt) <= now.getTime())
      throw new Error('allocation has expired');

    const entitlementCheck = canEntitlementSatisfy(
      entitlement,
      offer.entitlementScope,
      allocation.reservedBytes,
    );
    if (!entitlementCheck.allowed)
      throw new Error(`entitlement check failed: ${entitlementCheck.reason}`);

    const gatewayId = this.gatewayIdFromOffer(offer);
    const currentOffer = (await this.discoverOffers(offer.region))
      .find((candidate) => candidate.offerId === offer.offerId);
    if (!currentOffer || !this.sameOffer(currentOffer, offer))
      throw new Error('capacity offer is stale, revoked, unavailable or does not match the canonical gateway record');

    const gateway = this.config.registry.get(gatewayId);
    const tunnel = gateway?.tunnel;
    if (!gateway || gateway.lifecycle !== 'active' || gateway.trust !== 'trusted' || !tunnel)
      throw new Error('gateway is no longer active, trusted or tunnel-configured');
    if (this.config.fleetManager.isUnderMaintenance(gatewayId, now))
      throw new Error('gateway is under maintenance');

    const protocol = tunnel.protocol as TunnelConfig['protocol'];
    if (!SUPPORTED_TUNNEL_PROTOCOLS.has(protocol))
      throw new Error(`unsupported tunnel protocol: ${tunnel.protocol}`);

    const family = gateway.endpoint.family;
    const tunnelConfig: TunnelConfig = {
      protocol,
      localEndpoint: {
        host: family === 'ipv6' ? '::' : '0.0.0.0',
        // Port 0 asks the local tunnel implementation to bind an ephemeral port.
        port: 0,
        family,
      },
      remoteEndpoint: { ...gateway.endpoint },
      parameters: {
        gatewayId,
        offerId: offer.offerId,
        allocationId: allocation.allocationId,
        credentialRef: tunnel.credentialRef,
        routingMode: tunnel.routingMode,
        ...(tunnel.addressCidr ? { addressCidr: tunnel.addressCidr } : {}),
        ...(tunnel.allowedDestinations
          ? { allowedDestinations: [...tunnel.allowedDestinations] }
          : {}),
        ...(tunnel.excludedDestinations
          ? { excludedDestinations: [...tunnel.excludedDestinations] }
          : {}),
        ...(tunnel.interfaceName ? { interfaceName: tunnel.interfaceName } : {}),
        ...(tunnel.mtu === undefined ? {} : { mtu: tunnel.mtu }),
        ...(tunnel.keepaliveSeconds === undefined
          ? {}
          : { keepaliveSeconds: tunnel.keepaliveSeconds }),
      },
    };

    // The fleet manager is the single capacity authority. Its synchronous reservation rechecks
    // the current allocation bound, so concurrent acquisitions cannot exceed the declared limit.
    this.config.fleetManager.reserveCapacity(gatewayId, 1);

    const acquisitionId = `acq-${randomUUID()}`;
    this.acquisitions.set(acquisitionId, {
      gatewayId,
      offer: structuredClone(offer),
      allocation: structuredClone(allocation),
      tunnelConfig: structuredClone(tunnelConfig),
    });

    return {
      acquisitionId,
      providerResourceId: gatewayId,
      // This is an opaque reference already held by the host; never synthesize credential refs.
      credentialsRef: tunnel.credentialRef,
      tunnelConfig,
      acquiredAt: now.toISOString(),
      providerMetadata: {
        gatewayId,
        adapterId: this.adapterId,
        evidenceRef: gateway.serviceCapacity?.evidenceRef ?? '',
      },
    };
  }

  async release(acquisitionId: string): Promise<ReleaseResult> {
    const acquisition = this.acquisitions.get(acquisitionId);
    if (!acquisition) {
      return { released: false, releasedAt: this.now().toISOString() };
    }

    // Keep the acquisition until the fleet release succeeds, so a failed release can be retried.
    this.config.fleetManager.releaseCapacity(acquisition.gatewayId, 1);
    this.acquisitions.delete(acquisitionId);
    return {
      released: true,
      providerConfirmation: `fleet-reservation-released:${acquisition.gatewayId}`,
      releasedAt: this.now().toISOString(),
    };
  }

  async verify(acquisitionId: string): Promise<VerificationResult> {
    const acquisition = this.acquisitions.get(acquisitionId);
    const verifiedAt = this.now().toISOString();
    if (!acquisition) {
      return {
        verified: false,
        egressVerified: false,
        verifiedAt,
        failureReason: 'acquisition not found',
      };
    }

    const gateway = this.config.registry.get(acquisition.gatewayId);
    const fleet = this.config.fleetManager.get(acquisition.gatewayId);
    const now = this.now();
    const currentOffer = gateway ? this.offerFromGateway(gateway, now) : undefined;
    if (
      !gateway ||
      gateway.lifecycle !== 'active' ||
      gateway.trust !== 'trusted' ||
      !fleet ||
      fleet.desiredState !== 'active' ||
      fleet.capacity.reserved < 1 ||
      !currentOffer ||
      !this.sameOffer(currentOffer, acquisition.offer) ||
      this.config.fleetManager.isUnderMaintenance(acquisition.gatewayId, now)
    ) {
      return {
        verified: false,
        egressVerified: false,
        verifiedAt,
        failureReason: 'gateway trust or capacity evidence is no longer valid',
      };
    }

    try {
      // Only the injected host verifier can prove egress. This adapter has no synthetic success
      // fallback; the verifier must send real traffic through the provisioned path.
      const result = await this.config.verifyEgress({
        acquisitionId,
        gateway,
        offer: structuredClone(acquisition.offer),
        allocation: structuredClone(acquisition.allocation),
        tunnelConfig: structuredClone(acquisition.tunnelConfig),
      });
      const measuredAt = Date.parse(result.verifiedAt);
      const completedAt = this.now().getTime();
      if (
        !Number.isFinite(measuredAt) ||
        measuredAt > completedAt + 30_000 ||
        completedAt - measuredAt > this.maxEvidenceAgeMs
      ) {
        return {
          verified: false,
          egressVerified: false,
          verifiedAt,
          failureReason: 'egress verifier returned stale or invalid verification evidence',
        };
      }
      if (
        (result.measuredThroughputMbps !== undefined &&
          (!Number.isFinite(result.measuredThroughputMbps) || result.measuredThroughputMbps < 0)) ||
        (result.latencyMs !== undefined &&
          (!Number.isFinite(result.latencyMs) || result.latencyMs < 0))
      ) {
        return {
          verified: false,
          egressVerified: false,
          verifiedAt,
          failureReason: 'egress verifier returned invalid measurement values',
        };
      }
      if (result.verified && !result.egressVerified) {
        return {
          ...result,
          verified: false,
          failureReason: result.failureReason ?? 'external destination egress was not verified',
        };
      }
      if (
        result.verified &&
        (result.measuredThroughputMbps === undefined ||
          result.measuredThroughputMbps < acquisition.offer.throughputClassMbps)
      ) {
        return {
          ...result,
          verified: false,
          failureReason:
            result.failureReason ??
            'measured throughput did not meet the capacity offer minimum',
        };
      }
      return result;
    } catch {
      return {
        verified: false,
        egressVerified: false,
        verifiedAt,
        failureReason: 'external egress verification failed',
      };
    }
  }

  private gatewayIdFromOffer(offer: CapacityOffer): string {
    const gatewayId = offer.providerMetadata.gatewayId;
    if (typeof gatewayId !== 'string' || gatewayId.trim() === '')
      throw new Error('capacity offer is missing its canonical gateway ID');
    if (!this.authorizedGatewayIds.includes(gatewayId))
      throw new Error(`gateway ${gatewayId} is not authorized for this adapter`);
    return gatewayId;
  }

  private sameOffer(left: CapacityOffer, right: CapacityOffer): boolean {
    return left.offerId === right.offerId &&
      left.providerId === right.providerId &&
      left.region === right.region &&
      left.countryCode === right.countryCode &&
      left.model === right.model &&
      left.throughputClassMbps === right.throughputClassMbps &&
      left.burstThroughputMbps === right.burstThroughputMbps &&
      left.quotaBytes === right.quotaBytes &&
      left.expiresAt === right.expiresAt &&
      left.termsRef === right.termsRef &&
      left.trust === right.trust &&
      left.failureDomain === right.failureDomain &&
      left.entitlementScope === right.entitlementScope &&
      left.validatedAt === right.validatedAt &&
      left.protocols.length === right.protocols.length &&
      left.protocols.every((protocol, index) => protocol === right.protocols[index]) &&
      left.providerMetadata.gatewayId === right.providerMetadata.gatewayId &&
      left.providerMetadata.evidenceRef === right.providerMetadata.evidenceRef &&
      left.providerMetadata.evidenceSource === right.providerMetadata.evidenceSource;
  }
}

/**
 * Creates the adapter from an explicitly enrolled canonical registry/fleet and a real verifier.
 * No defaults are supplied because they could imply capacity or trust that was never configured.
 */
export function createSharedInfrastructureAdapter(
  config: SharedInfrastructureConfig,
): SharedInfrastructureAdapter {
  return new SharedInfrastructureAdapter(config);
}
