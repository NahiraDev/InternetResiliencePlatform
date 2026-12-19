/**
 * Gateway capacity admission.
 *
 * The single rule for "may this gateway be offered as consumable capacity right now": it must be
 * active and trusted in the canonical registry, carry fresh, valid service-capacity evidence and a
 * real tunnel declaration with a host-held credential reference, and the canonical fleet must have
 * headroom. Nothing here synthesizes an offer, an endpoint, a credential, a latency or a
 * throughput; a missing or stale fact is a refusal with a reason.
 *
 * The rule is read-only. Reservation stays with the fleet manager, and its one caller (the
 * gateway selection plane or the shared-infrastructure adapter) is the only party that reserves.
 */
import {
  assertCapacityOffer,
  isCapacityOfferFresh,
  type CapacityAcquisitionModel,
  type CapacityOffer,
  type TunnelConfig,
} from './capacity-contracts.js';
import type { EntitlementRefusalCode } from './entitlement-admission.js';
import type { GatewayFleetManager } from './fleet.js';
import type { GatewayMetadata, GatewayServiceCapacityProfile } from './index.js';

export const SUPPORTED_CAPACITY_TUNNEL_PROTOCOLS: ReadonlySet<TunnelConfig['protocol']> = new Set([
  'wireguard',
  'openvpn',
  'ipsec',
  'custom',
]);

export const DEFAULT_MAX_CAPACITY_EVIDENCE_AGE_MS = 5 * 60 * 1000;

export type GatewayCapacityRefusalCode =
  | 'not-active'
  | 'not-trusted'
  | 'no-provider'
  | 'no-capacity-evidence'
  | 'no-tunnel-credential'
  | 'unsupported-protocol'
  | 'evidence-stale'
  | 'evidence-expired'
  | 'evidence-invalid'
  | 'not-in-fleet'
  | 'fleet-not-active'
  | 'under-maintenance'
  | 'no-headroom'
  | 'no-entitlement'
  | EntitlementRefusalCode;

export interface GatewayCapacityRefusal {
  readonly admitted: false;
  readonly gatewayId: string;
  readonly code: GatewayCapacityRefusalCode;
  readonly reason: string;
}

export interface GatewayCapacityAdmitted {
  readonly admitted: true;
  readonly gatewayId: string;
  readonly offer: CapacityOffer;
}

export type GatewayCapacityAdmission = GatewayCapacityAdmitted | GatewayCapacityRefusal;

export interface BuildGatewayCapacityOfferOptions {
  readonly now: Date;
  readonly maxEvidenceAgeMs?: number;
  readonly model?: CapacityAcquisitionModel;
  /** Evidence to use instead of `gateway.serviceCapacity` (a refreshed copy from its source). */
  readonly profile?: GatewayServiceCapacityProfile | undefined;
}

export interface EvaluateGatewayCapacityOptions extends BuildGatewayCapacityOfferOptions {
  readonly fleetManager: GatewayFleetManager;
  /** Units this caller already holds on the gateway; they do not count against headroom. */
  readonly ownReservedUnits?: number;
}

const refuse = (
  gatewayId: string,
  code: GatewayCapacityRefusalCode,
  reason: string,
): GatewayCapacityRefusal => ({ admitted: false, gatewayId, code, reason });

export function assertEvidenceAgeBounds(maxEvidenceAgeMs: number): void {
  if (
    !Number.isInteger(maxEvidenceAgeMs) ||
    maxEvidenceAgeMs < 1_000 ||
    maxEvidenceAgeMs > 24 * 60 * 60 * 1000
  ) {
    throw new RangeError('maxEvidenceAgeMs must be between 1000 and 86400000');
  }
}

/** Builds the offer a gateway's own evidence supports, or says exactly which fact is missing. */
export function buildGatewayCapacityOffer(
  gateway: GatewayMetadata,
  options: BuildGatewayCapacityOfferOptions,
): GatewayCapacityAdmitted | GatewayCapacityRefusal {
  const maxAge = options.maxEvidenceAgeMs ?? DEFAULT_MAX_CAPACITY_EVIDENCE_AGE_MS;
  const model = options.model ?? 'shared-infrastructure';
  const providerId = gateway.providerId?.trim();
  const profile = options.profile ?? gateway.serviceCapacity;
  const tunnel = gateway.tunnel;
  if (!providerId) return refuse(gateway.id, 'no-provider', 'the gateway has no provider id');
  if (!profile)
    return refuse(
      gateway.id,
      'no-capacity-evidence',
      'no service-capacity evidence is recorded for this gateway',
    );
  if (!tunnel?.credentialRef?.trim())
    return refuse(
      gateway.id,
      'no-tunnel-credential',
      'the gateway declares no host-held tunnel credential reference',
    );
  if (!SUPPORTED_CAPACITY_TUNNEL_PROTOCOLS.has(tunnel.protocol as TunnelConfig['protocol']))
    return refuse(
      gateway.id,
      'unsupported-protocol',
      `tunnel protocol '${tunnel.protocol}' is not supported for capacity offers`,
    );

  const nowMs = options.now.getTime();
  const validatedAt = Date.parse(profile.validatedAt);
  const expiresAt = Date.parse(profile.expiresAt);
  if (!Number.isFinite(validatedAt) || !Number.isFinite(expiresAt) || validatedAt > nowMs + 30_000)
    return refuse(gateway.id, 'evidence-invalid', 'capacity evidence timestamps are invalid');
  if (expiresAt <= nowMs)
    return refuse(
      gateway.id,
      'evidence-expired',
      `capacity evidence expired at ${profile.expiresAt}`,
    );
  if (nowMs - validatedAt > maxAge)
    return refuse(
      gateway.id,
      'evidence-stale',
      `capacity evidence was validated at ${profile.validatedAt}, older than the ${String(maxAge)} ms freshness window`,
    );

  const offer: CapacityOffer = {
    offerId: `${gateway.id}:${profile.validatedAt}`,
    providerId,
    region: profile.region,
    ...(gateway.countryCode ? { countryCode: gateway.countryCode } : {}),
    model,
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
    assertCapacityOffer(offer, options.now);
  } catch (error) {
    return refuse(
      gateway.id,
      'evidence-invalid',
      `capacity evidence does not form a valid offer: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!isCapacityOfferFresh(offer, options.now))
    return refuse(gateway.id, 'evidence-stale', 'capacity offer is not fresh');
  return { admitted: true, gatewayId: gateway.id, offer };
}

/** Evidence plus lifecycle, trust and fleet headroom: everything short of reserving. */
export function evaluateGatewayCapacityAdmission(
  gateway: GatewayMetadata,
  options: EvaluateGatewayCapacityOptions,
): GatewayCapacityAdmission {
  if (gateway.lifecycle !== 'active')
    return refuse(gateway.id, 'not-active', `gateway lifecycle is ${gateway.lifecycle}`);
  if (gateway.trust !== 'trusted')
    return refuse(gateway.id, 'not-trusted', `gateway trust is ${gateway.trust}`);

  const built = buildGatewayCapacityOffer(gateway, options);
  if (!built.admitted) return built;

  const fleet = options.fleetManager.get(gateway.id);
  if (!fleet) return refuse(gateway.id, 'not-in-fleet', 'the gateway is not enrolled in the fleet');
  if (fleet.desiredState !== 'active')
    return refuse(gateway.id, 'fleet-not-active', `fleet desired state is ${fleet.desiredState}`);
  if (options.fleetManager.isUnderMaintenance(gateway.id, options.now))
    return refuse(gateway.id, 'under-maintenance', 'the gateway is under maintenance');
  const own = Math.max(0, options.ownReservedUnits ?? 0);
  const used = Math.max(0, fleet.capacity.allocated + fleet.capacity.reserved - own);
  if (fleet.capacity.limit <= used)
    return refuse(
      gateway.id,
      'no-headroom',
      `fleet capacity is exhausted (${String(used)} of ${String(fleet.capacity.limit)} units in use)`,
    );
  return built;
}
