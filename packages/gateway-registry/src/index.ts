export type GatewayId = string;
export type GatewayLifecycle = 'registered' | 'active' | 'draining' | 'disabled' | 'retired';
export type GatewayTrust = 'untrusted' | 'pending' | 'trusted' | 'revoked';
export type GatewayAddressFamily = 'ipv4' | 'ipv6' | 'dual';

export interface GatewayEndpoint {
  host: string;
  port: number;
  family: GatewayAddressFamily;
}

export interface GatewayCapabilities {
  tunnelProtocols: string[];
  addressFamilies: GatewayAddressFamily[];
  transports: string[];
  features: string[];
}

/**
 * How traffic is tunnelled to a gateway.
 *
 * The declaration travels with the gateway record so that the trust decision covers the tunnel
 * parameters as well: a gateway is not usable unless its endpoint, its protocol and its
 * credential reference are all known and the record itself is trusted.
 *
 * `credentialRef` is a reference to a credential held by the host (for example a systemd
 * `LoadCredential` name), never the credential material itself and never a placeholder.
 */
export interface GatewayTunnelDeclaration {
  /** The tunnel protocol, for example `wireguard`. Must be supported by the host provider. */
  readonly protocol: string;
  /** Reference to the host-held credential that authenticates the tunnel. */
  readonly credentialRef: string;
  readonly routingMode: 'fullTunnel' | 'splitTunnel';
  /** Address assigned to the tunnel interface, in CIDR form. */
  readonly addressCidr?: string;
  /** Destinations routed through the tunnel (split tunnel). */
  readonly allowedDestinations?: readonly string[];
  /** Destinations excluded from the tunnel (split tunnel). */
  readonly excludedDestinations?: readonly string[];
  /** Host interface name of the tunnel device, when the host controls it. */
  readonly interfaceName?: string;
  readonly mtu?: number;
  readonly keepaliveSeconds?: number;
  /**
   * Public key of the gateway peer, for protocols that authenticate peers by public key
   * (WireGuard). It is part of the declaration so the trust decision covers which peer the
   * tunnel will actually talk to. Public keys are not secret; private keys never belong here.
   */
  readonly peerPublicKey?: string;
}

export interface GatewayOwnership {
  ownerId: string;
  organizationId?: string;
  managedBy: 'local' | 'control-plane' | 'provider';
}

/**
 * Provider/operator evidence describing the actual service capacity of an enrolled gateway.
 * This is not inferred from fleet reservation units. The evidence reference must identify the
 * provider report or operator authorization that supports these claims. Provider-reported values
 * are not cryptographically attested by this profile; gateway trust is enforced separately.
 */
export interface GatewayServiceCapacityProfile {
  readonly region: string;
  readonly throughputClassMbps: number;
  readonly burstThroughputMbps?: number;
  readonly quotaBytes: number;
  readonly termsRef: string;
  readonly trustScore: number;
  readonly failureDomain: string;
  readonly entitlementScope: string;
  readonly evidenceRef: string;
  readonly evidenceSource: 'provider-reported' | 'operator-authorized';
  readonly validatedAt: string;
  readonly expiresAt: string;
}

function assertGatewayServiceCapacityProfile(profile: GatewayServiceCapacityProfile): void {
  if (!profile.region.trim()) throw new Error('gateway service capacity region is required');
  if (!Number.isFinite(profile.throughputClassMbps) || profile.throughputClassMbps <= 0)
    throw new Error('gateway service capacity throughputClassMbps must be positive');
  if (
    profile.burstThroughputMbps !== undefined &&
    (!Number.isFinite(profile.burstThroughputMbps) ||
      profile.burstThroughputMbps < profile.throughputClassMbps)
  )
    throw new Error(
      'gateway service capacity burstThroughputMbps must be at least throughputClassMbps',
    );
  if (!Number.isSafeInteger(profile.quotaBytes) || profile.quotaBytes < 0)
    throw new Error('gateway service capacity quotaBytes must be a non-negative safe integer');
  if (!profile.termsRef.trim()) throw new Error('gateway service capacity termsRef is required');
  if (!Number.isFinite(profile.trustScore) || profile.trustScore < 0 || profile.trustScore > 1)
    throw new Error('gateway service capacity trustScore must be between 0 and 1');
  if (!profile.failureDomain.trim())
    throw new Error('gateway service capacity failureDomain is required');
  if (!profile.entitlementScope.trim())
    throw new Error('gateway service capacity entitlementScope is required');
  if (!profile.evidenceRef.trim())
    throw new Error('gateway service capacity evidenceRef is required');
  if (
    profile.evidenceSource !== 'provider-reported' &&
    profile.evidenceSource !== 'operator-authorized'
  )
    throw new Error('gateway service capacity evidenceSource is invalid');
  if (!Number.isFinite(Date.parse(profile.validatedAt)))
    throw new Error('gateway service capacity validatedAt must be a valid ISO timestamp');
  if (!Number.isFinite(Date.parse(profile.expiresAt)))
    throw new Error('gateway service capacity expiresAt must be a valid ISO timestamp');
  if (Date.parse(profile.expiresAt) <= Date.parse(profile.validatedAt))
    throw new Error('gateway service capacity expiresAt must be after validatedAt');
}

export interface GatewayMetadata {
  id: GatewayId;
  name: string;
  description?: string;
  region?: string;
  countryCode?: string;
  providerId?: string;
  endpoint: GatewayEndpoint;
  ownership: GatewayOwnership;
  capabilities: GatewayCapabilities;
  /** How traffic reaches this gateway through a tunnel, when the gateway is tunnel-addressable. */
  tunnel?: GatewayTunnelDeclaration;
  /**
   * The connectivity source whose underlay carries traffic to this gateway's endpoint.
   * Absent means the gateway is reached through the source with the gateway's own id
   * (the legacy single-gateway composition). A gateway server is not a local uplink:
   * several enrolled gateways may share one underlay source, and one underlay failure
   * must not be mistaken for gateway failure.
   */
  underlaySourceId?: string;
  /** Provider/operator evidence for externally consumable egress capacity, when enrolled. */
  serviceCapacity?: GatewayServiceCapacityProfile;
  lifecycle: GatewayLifecycle;
  trust: GatewayTrust;
  tags: string[];
  createdAt: string;
  updatedAt: string;
  lastHealthCheckAt?: string;
  retiredAt?: string;
}

export interface GatewayPatch {
  name?: string;
  description?: string;
  region?: string;
  countryCode?: string;
  providerId?: string;
  endpoint?: GatewayEndpoint;
  ownership?: GatewayOwnership;
  capabilities?: GatewayCapabilities;
  tunnel?: GatewayTunnelDeclaration;
  underlaySourceId?: string;
  serviceCapacity?: GatewayServiceCapacityProfile;
  tags?: string[];
}

export interface GatewayRegistry {
  register(gateway: GatewayMetadata): GatewayMetadata;
  get(id: GatewayId): GatewayMetadata | undefined;
  list(filter?: GatewayFilter): GatewayMetadata[];
  update(id: GatewayId, patch: GatewayPatch): GatewayMetadata;
  transition(id: GatewayId, lifecycle: GatewayLifecycle): GatewayMetadata;
  setTrust(id: GatewayId, trust: GatewayTrust): GatewayMetadata;
  remove(id: GatewayId): GatewayMetadata;
}

export interface GatewayFilter {
  lifecycle?: GatewayLifecycle | GatewayLifecycle[];
  trust?: GatewayTrust | GatewayTrust[];
  region?: string;
  countryCode?: string;
  providerId?: string;
  ownerId?: string;
  tag?: string;
}

const lifecycleTransitions: Record<GatewayLifecycle, GatewayLifecycle[]> = {
  registered: ['active', 'disabled', 'retired'],
  active: ['draining', 'disabled', 'retired'],
  draining: ['active', 'disabled', 'retired'],
  disabled: ['active', 'retired'],
  retired: [],
};

const clone = <T>(value: T): T => structuredClone(value);

function assertGateway(gateway: GatewayMetadata): void {
  if (!gateway.id.trim()) throw new Error('gateway id is required');
  if (!gateway.name.trim()) throw new Error('gateway name is required');
  if (!gateway.ownership.ownerId.trim()) throw new Error('gateway ownership ownerId is required');
  if (
    !Number.isInteger(gateway.endpoint.port) ||
    gateway.endpoint.port < 1 ||
    gateway.endpoint.port > 65535
  )
    throw new Error('gateway endpoint port must be an integer between 1 and 65535');
  if (gateway.endpoint.host.trim().length === 0)
    throw new Error('gateway endpoint host is required');
  if (gateway.tags.some((tag) => !tag.trim())) throw new Error('gateway tags must not be empty');
  if (new Set(gateway.tags).size !== gateway.tags.length)
    throw new Error('gateway tags must be unique');
  if (gateway.capabilities.addressFamilies.length === 0)
    throw new Error('gateway must declare address families');
  if (gateway.underlaySourceId !== undefined && !gateway.underlaySourceId.trim())
    throw new Error('gateway underlaySourceId must not be empty when declared');
  if (gateway.tunnel !== undefined) assertTunnelDeclaration(gateway.tunnel);
  if (gateway.serviceCapacity !== undefined)
    assertGatewayServiceCapacityProfile(gateway.serviceCapacity);
}

/**
 * Validates a tunnel declaration.
 *
 * A declaration without a protocol or without a credential reference is rejected: the gateway
 * plane must fail closed rather than invent a protocol or fall back to a placeholder credential.
 */
export function assertTunnelDeclaration(declaration: GatewayTunnelDeclaration): void {
  if (!declaration.protocol.trim()) throw new Error('gateway tunnel protocol is required');
  if (!declaration.credentialRef.trim())
    throw new Error('gateway tunnel credentialRef is required');
  if (declaration.routingMode !== 'fullTunnel' && declaration.routingMode !== 'splitTunnel')
    throw new Error('gateway tunnel routingMode must be fullTunnel or splitTunnel');
  if (
    declaration.addressCidr !== undefined &&
    !/^[0-9.]+\/[0-9]+$|^[0-9a-fA-F:]+\/[0-9]+$/.test(declaration.addressCidr)
  )
    throw new Error('gateway tunnel addressCidr must be a CIDR');
  const destinations = [
    ...(declaration.allowedDestinations ?? []),
    ...(declaration.excludedDestinations ?? []),
  ];
  if (destinations.some((value) => !value.trim()))
    throw new Error('gateway tunnel destinations must not be empty');
  if (
    declaration.mtu !== undefined &&
    (!Number.isInteger(declaration.mtu) || declaration.mtu < 576)
  )
    throw new Error('gateway tunnel mtu must be an integer of at least 576');
  if (
    declaration.keepaliveSeconds !== undefined &&
    (!Number.isInteger(declaration.keepaliveSeconds) ||
      declaration.keepaliveSeconds < 0 ||
      declaration.keepaliveSeconds > 65535)
  )
    throw new Error('gateway tunnel keepaliveSeconds must be an integer between 0 and 65535');
  if (
    declaration.peerPublicKey !== undefined &&
    !/^[A-Za-z0-9+/]{43}=$/.test(declaration.peerPublicKey)
  )
    throw new Error('gateway tunnel peerPublicKey must be a valid WireGuard public key');
}

export class InMemoryGatewayRegistry implements GatewayRegistry {
  private readonly gateways = new Map<GatewayId, GatewayMetadata>();

  register(input: GatewayMetadata): GatewayMetadata {
    assertGateway(input);
    if (this.gateways.has(input.id)) throw new Error(`gateway ${input.id} already exists`);
    const gateway = clone(input);
    this.gateways.set(gateway.id, gateway);
    return clone(gateway);
  }

  get(id: GatewayId): GatewayMetadata | undefined {
    const gateway = this.gateways.get(id);
    return gateway ? clone(gateway) : undefined;
  }

  list(filter: GatewayFilter = {}): GatewayMetadata[] {
    const matches = (value: GatewayLifecycle | GatewayTrust, expected?: string | string[]) =>
      expected === undefined ||
      (Array.isArray(expected) ? expected.includes(value) : value === expected);
    return [...this.gateways.values()]
      .filter((gateway) => matches(gateway.lifecycle, filter.lifecycle))
      .filter((gateway) => matches(gateway.trust, filter.trust))
      .filter((gateway) => filter.region === undefined || gateway.region === filter.region)
      .filter(
        (gateway) => filter.countryCode === undefined || gateway.countryCode === filter.countryCode,
      )
      .filter(
        (gateway) => filter.providerId === undefined || gateway.providerId === filter.providerId,
      )
      .filter(
        (gateway) => filter.ownerId === undefined || gateway.ownership.ownerId === filter.ownerId,
      )
      .filter((gateway) => filter.tag === undefined || gateway.tags.includes(filter.tag))
      .map(clone);
  }

  update(id: GatewayId, patch: GatewayPatch): GatewayMetadata {
    const current = this.require(id);
    const updated: GatewayMetadata = {
      ...current,
      ...patch,
      endpoint: patch.endpoint ? { ...patch.endpoint } : current.endpoint,
      ownership: patch.ownership ? { ...patch.ownership } : current.ownership,
      capabilities: patch.capabilities ? { ...patch.capabilities } : current.capabilities,
      ...(patch.tunnel === undefined
        ? {}
        : { tunnel: { ...patch.tunnel } as GatewayTunnelDeclaration }),
      ...(patch.underlaySourceId === undefined ? {} : { underlaySourceId: patch.underlaySourceId }),
      ...(patch.serviceCapacity === undefined
        ? {}
        : { serviceCapacity: { ...patch.serviceCapacity } }),
      tags: patch.tags ? [...patch.tags] : [...current.tags],
      updatedAt: new Date().toISOString(),
    };
    assertGateway(updated);
    this.gateways.set(id, updated);
    return clone(updated);
  }

  transition(id: GatewayId, lifecycle: GatewayLifecycle): GatewayMetadata {
    const current = this.require(id);
    if (current.lifecycle === lifecycle) return clone(current);
    if (!lifecycleTransitions[current.lifecycle].includes(lifecycle))
      throw new Error(`invalid gateway lifecycle transition: ${current.lifecycle} -> ${lifecycle}`);
    const now = new Date().toISOString();
    const updated: GatewayMetadata =
      lifecycle === 'retired'
        ? { ...current, lifecycle, updatedAt: now, retiredAt: now }
        : (() => {
            const { retiredAt: _retiredAt, ...activeMetadata } = current;
            return { ...activeMetadata, lifecycle, updatedAt: now };
          })();
    this.gateways.set(id, updated);
    return clone(updated);
  }

  setTrust(id: GatewayId, trust: GatewayTrust): GatewayMetadata {
    const current = this.require(id);
    if (current.trust === 'revoked' && trust !== 'revoked')
      throw new Error('revoked gateways require explicit re-registration');
    const updated = { ...current, trust, updatedAt: new Date().toISOString() };
    this.gateways.set(id, updated);
    return clone(updated);
  }

  remove(id: GatewayId): GatewayMetadata {
    const current = this.require(id);
    if (current.lifecycle !== 'retired') throw new Error('only retired gateways can be removed');
    this.gateways.delete(id);
    return clone(current);
  }

  private require(id: GatewayId): GatewayMetadata {
    const gateway = this.gateways.get(id);
    if (!gateway) throw new Error(`gateway ${id} not found`);
    return gateway;
  }
}

export * from './health.js';
export * from './discovery.js';
export * from './selection.js';
export * from './failover.js';
export * from './fleet.js';
export * from './security.js';
export * from './publisher.js';
export * from './starlink-resources.js';
export * from './probe.js';
export * from './capacity-contracts.js';
export * from './capacity-admission.js';
export * from './shared-infrastructure-adapter.js';
export type { GatewayProbeResult } from './health.js';
export * from './entitlement-admission.js';
