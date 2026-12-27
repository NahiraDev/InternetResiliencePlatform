import type {
  ConnectivityHealth,
  ConnectivityManager,
  ConnectivitySource,
} from '@irp/connectivity';
import {
  evaluateGatewayCapacityAdmission,
  InMemoryGatewayRegistry,
  selectGateway,
  type GatewayCapacityAdmission,
  type GatewayCapacityRefusalCode,
  type GatewayServiceCapacityProfile,
  type GatewayAddressFamily,
  type GatewayCapabilities,
  type GatewayCapacity,
  type GatewayEndpoint,
  type GatewayHealth,
  type GatewayHealthProbe,
  type GatewayHealthSample,
  type GatewayMetadata,
  type GatewayProbeEvidence,
  type GatewaySelectionPolicy,
  type GatewaySecurityVerifier,
  type GatewayIdentityAttestation,
  type GatewayArtifactAttestation,
  type GatewayTunnelDeclaration,
  type GatewayFleetManager,
  type GatewayFleetRecord,
  type GatewayRegistry,
} from '@irp/gateway-registry';
import type { RoutingDestination, RoutingEngine, RoutePlan, Route } from '@irp/routing';
import {
  ENTITLEMENT_REVOCATION_CODES,
  evaluateEntitlementAdmission,
  type Entitlement,
} from '@irp/gateway-registry';
import {
  allocationsForGateway,
  beginUsageAllocation,
  closeUsageAllocation,
  emptyUsageState,
  meteredBytesForEntitlement,
  recordUsageSample,
  type GatewayInterfaceCounterReader,
  type GatewayUsageLedger,
  type GatewayUsageState,
  type UsageSampleOutcome,
} from './gateway-usage-metering.js';
import type { TunnelCapability, TunnelConfiguration, TunnelProtocol } from '@irp/tunnel';
import { isDefined, nowIso } from '@irp/utils';
import type {
  CanonicalDestinationOutcome,
  CanonicalGatewayApplyResult,
  CanonicalGatewaySelectionCandidate,
  CanonicalGatewaySelectionDecision,
  CanonicalGatewaySelectionPlane,
  GatewayInspection,
  GatewayResumeReport,
  GatewayRevertCheck,
  GatewayRevertRefusal,
  GatewayRevertReport,
  CanonicalTunnelControlPlane,
} from '../canonical-network-adapter.js';
import type { RuntimeContext } from '../domain/types.js';

/**
 * A real, addressable tunnel endpoint for a connectivity source.
 *
 * The resolver is the only place where a gateway's host and port may come from. When it returns
 * `undefined` the source is not addressable as a gateway and is not registered at all: the
 * selection plane never invents a host, a port or an address family.
 */
export interface GatewayEndpointResolution {
  readonly host: string;
  readonly port: number;
  readonly family: GatewayAddressFamily;
  /** How traffic reaches the gateway. Required for the gateway to be tunnel-addressable. */
  readonly tunnel?: GatewayTunnelDeclaration;
  /**
   * The connectivity source whose underlay carries traffic to this gateway's endpoint.
   * Absent means "the source with the gateway's own id" (legacy composition).
   */
  readonly underlaySourceId?: string;
  readonly capabilities?: Partial<GatewayCapabilities>;
  readonly providerId?: string;
  readonly region?: string;
  readonly name?: string;
  readonly tags?: readonly string[];
}

export type GatewayEndpointResolver = (
  source: ConnectivitySource,
) => GatewayEndpointResolution | undefined;

/**
 * A gateway enrolled explicitly by the operator/gateway owner (for example from a
 * host-held enrollment file), independent of any single connectivity source.
 * `underlaySourceId` names the local uplink that reaches its endpoint; several
 * enrolled gateways may share one underlay. Enrollment is re-read on every
 * synchronize: a gateway removed from the list is revoked and disabled, never
 * silently kept.
 */
export interface EnrolledGatewayResolution extends GatewayEndpointResolution {
  readonly gatewayId: string;
  readonly underlaySourceId: string;
  /**
   * The gateway owner's current consent to serve. `false` registers the gateway
   * disabled (visible in status, never selected) without revoking its enrollment.
   * Defaults to `true`.
   */
  readonly enabled?: boolean;
}

/** The attestation material used to establish a gateway's trust. */
export interface GatewayTrustAttestation {
  readonly identity: GatewayIdentityAttestation;
  readonly artifact?: {
    readonly attestation: GatewayArtifactAttestation;
    readonly bytes: Uint8Array;
  };
}

/** How one connectivity source can reach a gateway's endpoint. */
export interface GatewayUnderlayPath {
  readonly interfaceName: string;
  /** The endpoint address the path was resolved for. */
  readonly address: string;
  readonly family: 'ipv4' | 'ipv6';
  /** The source's next hop. Absent when the endpoint is on the source's own link. */
  readonly nextHop?: string;
  /** The source's route metric: lower is preferred. */
  readonly metric: number;
}

/** Read-only view of the host's paths underneath the tunnel. */
export interface GatewayUnderlay {
  /** Undefined when the source has no route of its own to the endpoint. */
  path(sourceId: string, host: string): Promise<GatewayUnderlayPath | undefined>;
  /** The interface the host sends packets for the address out of right now. */
  routeInterface(address: string): Promise<string | undefined>;
  /** The interface of a route installed for exactly this address, if there is one. */
  hostRouteInterface(address: string): Promise<string | undefined>;
}

/**
 * What the evidence source says about one gateway right now: the profile the provider or operator
 * published, or the exact reason none can be read. It is never a default.
 */
export type GatewayCapacityEvidence =
  { readonly profile: GatewayServiceCapacityProfile } | { readonly unavailable: string };

/**
 * Where fresh service-capacity evidence comes from (a host-held feed written by the provider or
 * operator). When configured, a gateway is a candidate and may be established only while this
 * evidence is fresh and the canonical admission rule accepts it.
 */
export interface GatewayCapacityAdmissionOptions {
  evidenceFor(gatewayId: string): GatewayCapacityEvidence;
  maxEvidenceAgeMs?: number;
  now?: () => Date;
}

/** One gateway's admission verdict, as reported in status. Never contains credential material. */
export interface GatewayCapacityVerdict {
  readonly gatewayId: string;
  readonly admitted: boolean;
  readonly code?: GatewayCapacityRefusalCode;
  readonly reason?: string;
  readonly offer?: {
    readonly offerId: string;
    readonly providerId: string;
    readonly region: string;
    readonly throughputClassMbps: number;
    readonly quotaBytes: number;
    readonly validatedAt: string;
    readonly expiresAt: string;
    readonly evidenceSource: string;
    readonly termsRef: string;
  };
}

/** The plan-issued entitlement a gateway's capacity is charged to, or exactly why none can be read. */
export type GatewayEntitlementEvidence =
  { readonly entitlement: Entitlement } | { readonly unavailable: string };

/**
 * Where the tenant entitlement comes from (a host-held, plan-issued record). When configured, a
 * gateway is admitted only while its entitlement is active, in scope, unexpired and has measured
 * quota left. Requires capacity admission (for the scope) and metering (to measure the quota).
 */
export interface GatewayEntitlementOptions {
  entitlementFor(gatewayId: string): GatewayEntitlementEvidence;
}

/** Real byte counters of the tunnel interface and the durable ledger the bytes are accounted in. */
export interface GatewayMeteringOptions {
  counters: GatewayInterfaceCounterReader;
  ledger: GatewayUsageLedger;
}

export interface GatewayRegistrySelectionPlaneOptions {
  enabled?: boolean;
  /** Entitlement and quota enforcement before any reservation or network change. */
  entitlement?: GatewayEntitlementOptions;
  /** Real byte metering and durable allocation accounting of the established gateway. */
  metering?: GatewayMeteringOptions;
  /**
   * Requires fresh capacity evidence for every candidate and establishment. Without it, gateways
   * are admitted on operator trust alone and status says so; nothing is inferred.
   */
  capacityAdmission?: GatewayCapacityAdmissionOptions;
  /**
   * With an underlay, the tunnel's own packets are pinned to the selected source, so that several
   * uplinks can reach one endpoint and a failed one can be left.
   */
  underlay?: GatewayUnderlay;
  policy?: Partial<GatewaySelectionPolicy>;
  probe?: GatewayHealthProbe;
  tunnelControlPlane?: CanonicalTunnelControlPlane;
  /** The canonical routing engine used to install the route through the tunnel. */
  routing?: RoutingEngine;
  /** The canonical destination probe used to prove that traffic leaves through the tunnel. */
  verifyDestination?: (
    destination: RoutingDestination,
    context: RuntimeContext,
  ) => Promise<CanonicalDestinationOutcome>;
  /** The external destination that must be reached through the selected gateway. */
  destination?: RoutingDestination;
  /** Resolves the real endpoint of a connectivity source. */
  endpointResolver?: GatewayEndpointResolver;
  /**
   * Explicitly enrolled gateways, re-read on every synchronize. An enrolled gateway
   * removed from this list is revoked (trust `revoked`, lifecycle disabled) on the
   * next synchronize and can never be selected again in this process.
   */
  enrolledGateways?: () => readonly EnrolledGatewayResolution[];
  /**
   * Applies the current enrollment to the owners of the tunnel providers, their validated
   * configurations and their route discovery (add, replace, remove). Called only after this
   * plane released every establishment the change invalidated, so no provider is ever
   * replaced or removed while it still owns a tunnel. Absent means the host has no separate
   * provider lifecycle to reconcile.
   */
  reconcileEnrolled?: (resolutions: readonly EnrolledGatewayResolution[]) => void;
  /**
   * The tunnel provider that establishes a given gateway's tunnel, when one provider
   * instance per gateway is registered. Unset means the tunnel plane's default provider.
   */
  tunnelProviderFor?: (gatewayId: string) => string | undefined;
  /**
   * Gateways an operator explicitly trusts, by id. A function is re-evaluated wherever
   * trust is established or refreshed, so a host-held enrollment source can withdraw
   * trust without recreating the plane.
   */
  trustedGatewayIds?: readonly string[] | (() => readonly string[]);
  /** The canonical verifier used to establish trust from an attestation. */
  securityVerifier?: GatewaySecurityVerifier;
  /** Resolves the attestation material for a gateway. */
  attestations?: (gatewayId: string) => GatewayTrustAttestation | undefined;
  /** Fleet manager for real capacity evidence and reservation. */
  fleetManager?: GatewayFleetManager;
  /**
   * The registry shared with the fleet manager, so there is one list of gateways. When a registry
   * is given, discovered gateways are also enrolled in the fleet manager.
   */
  registry?: GatewayRegistry;
  /** Units of capacity of an enrolled gateway. One host tunnel is one unit. */
  capacityLimit?: number;
  /** Durable record of the in-flight or committed establishment, for restart recovery. */
  transactionStore?: GatewayTransactionStore;
  /** Observes the host to prove a tunnel interface is gone. */
  tunnelRemoved?: (interfaceName: string) => Promise<boolean>;
  /** True when the host currently routes the destination through the named interface. */
  routeUsesInterface?: (destination: RoutingDestination, interfaceName: string) => Promise<boolean>;
}

export interface GatewayTransactionRecord {
  /** `host:port` that was verified through the gateway. */
  readonly destination?: string;
  readonly schemaVersion: 1;
  /**
   * Only a `committed` establishment survives a restart. `reverting` is an operator revert that is
   * not yet proven complete; `held` is a completed one, which blocks selection until resumed.
   */
  readonly state: 'establishing' | 'committed' | 'reverting' | 'held';
  readonly gatewayId: string;
  readonly interfaceName: string;
  readonly routePlan?: RoutePlan;
  /** The route that keeps the tunnel's endpoint on the selected source, when one was needed. */
  readonly underlayPlan?: RoutePlan;
  readonly previousSourceId?: string;
  readonly updatedAt: string;
}

export interface GatewayTransactionStore {
  /** Returns undefined when there is no record; throws when the record cannot be trusted. */
  read(): GatewayTransactionRecord | undefined;
  write(record: GatewayTransactionRecord): void;
  clear(): void;
}

export interface GatewayRecoveryReport {
  readonly outcome:
    'none' | 'restored' | 'reverted' | 'discarded-stale' | 'pending' | 'failed' | 'held';
  readonly gatewayId?: string;
  /** For `restored`: whether the destination was reached through it right after adoption. */
  readonly operational?: boolean;
  readonly reason?: string;
}

export interface GatewayRecoverOptions {
  readonly allowMutation: boolean;
  /** Adopts the existing tunnel for the recorded gateway after a restart. */
  readonly adopt?: (gatewayId: string) => Promise<{ tunnelId: string }>;
  readonly discardOrphan?: () => Promise<boolean>;
}

/**
 * What is actually true about gateway selection. Each field is stronger than the one before it:
 * configured, selected, connected, operational.
 */
export interface GatewayPlaneStatus {
  readonly configured: boolean;
  readonly trustedGatewayIds: readonly string[];
  /** Chosen by the last evaluation. Says nothing about a tunnel. */
  readonly selectedGatewayId?: string;
  /** The tunnel is established and its handshake is healthy right now. */
  readonly connectedGatewayId?: string;
  /** Committed, connected, and the destination was reached through it recently. */
  readonly operationalGatewayId?: string;
  readonly committedGatewayId?: string;
  readonly lastVerification?: {
    readonly gatewayId: string;
    readonly reachable: boolean;
    readonly checkedAt: string;
    readonly reason?: string;
    readonly throughputBps?: number;
  };
  readonly unaddressableSources: Readonly<Record<string, string>>;
  /**
   * Per-gateway inventory for operator status surfaces. Read-only; endpoint is
   * `host:port` of the tunnel peer and carries no credential material.
   */
  readonly gateways?: {
    readonly gatewayId: string;
    readonly underlaySourceId: string;
    readonly endpoint: string;
    readonly protocol?: string;
    readonly trust: GatewayMetadata['trust'];
    readonly lifecycle: GatewayMetadata['lifecycle'];
    readonly selected: boolean;
    readonly connected: boolean;
    readonly operational: boolean;
    readonly committed: boolean;
  }[];
  /**
   * Whether capacity evidence gates selection and establishment, and each gateway's verdict.
   * Inventory and availability for the control surface; read-only.
   */
  readonly capacityAdmission?:
    | { readonly enforced: false; readonly note: string }
    | { readonly enforced: true; readonly gateways: readonly GatewayCapacityVerdict[] };
  /** Measured usage of the gateway allocations. Bytes come from real interface counters only. */
  readonly usage?:
    | { readonly metering: false; readonly note: string }
    | {
        readonly metering: true;
        readonly allocations: readonly {
          readonly allocationId: string;
          readonly gatewayId: string;
          readonly entitlementId?: string;
          readonly bytesIn: number;
          readonly bytesOut: number;
          readonly samples: number;
          readonly counterResets: number;
          readonly lastMeasuredAt: string;
        }[];
        readonly closedBytesByEntitlement: Readonly<Record<string, number>>;
        readonly lastError?: string;
      };
  /** The latest time capacity enforcement released a gateway, and what was observed afterwards. */
  readonly lastEnforcement?: {
    readonly gatewayId: string;
    readonly at: string;
    readonly code: string;
    readonly reason: string;
    /** The host was observed without the tunnel interface after the release. */
    readonly tunnelRemoved: boolean | undefined;
    readonly released: boolean;
  };
  /** Set by an operator revert. Nothing is established while set. */
  readonly held?: { readonly gatewayId: string; readonly state: 'reverting' | 'held' };
  /** A recorded gateway that could not be reconciled. Nothing new is established while set. */
  readonly unreconciled?: { readonly gatewayId?: string; readonly reason: string };
}

/** How long a successful destination check keeps a gateway reported as operational. */
const OPERATIONAL_EVIDENCE_MAX_AGE_MS = 120_000;

interface GatewayApplication {
  readonly gatewayId: string;
  readonly tunnelId: string;
  readonly routePlan?: RoutePlan;
  readonly underlayPlan?: RoutePlan;
  readonly previousSourceId: string | undefined;
  /** The tunnel interface this establishment actually used. */
  readonly interfaceName?: string;
  /** The underlay source this establishment switched to, when it switched. */
  readonly underlaySourceId?: string;
  /** Endpoint, tunnel declaration and underlay this establishment was built from. */
  readonly signature: string;
  readonly destination: RoutingDestination | undefined;
  readonly verifiedAt: string;
  /** Allocation ID for capacity tracking - unique per reservation */
  readonly allocationId: string;
  committed?: boolean;
  /** The fleet refuses a second release, and a failed revert is retried. */
  capacityReleased?: boolean;
  /** Set only for an establishment made by this process, never for an adopted one. */
  establishedHere?: boolean;
}

interface CompensationResult {
  readonly gatewayId: string;
  readonly capacityReleased: boolean;
  readonly sourceRestored: boolean;
  readonly routeRolledBack: boolean;
  readonly tunnelTornDown: boolean;
  readonly errors: Error[];
  readonly applicationStatePreserved: boolean;
}

/** Error thrown when gateway establishment fails, including compensation details. */
export class GatewayEstablishmentError extends Error {
  readonly originalError: Error;
  readonly compensationResult: CompensationResult;

  constructor(originalError: Error, compensationResult: CompensationResult) {
    super(
      `${originalError.message}; compensation: ${compensationResult.errors.length} error(s) during cleanup`,
    );
    this.name = 'GatewayEstablishmentError';
    this.originalError = originalError;
    this.compensationResult = compensationResult;
  }
}

const LEFT_UPLINK = "the tunnel no longer leaves through the gateway's uplink";

/**
 * Everything one establishment derives from a gateway record. When any of it changes, the
 * establishment was built from a declaration that no longer exists and must be released
 * before the new one can be authorized.
 */
function gatewaySignature(gateway: GatewayMetadata): string {
  return JSON.stringify({
    endpoint: gateway.endpoint,
    tunnel: gateway.tunnel ?? null,
    providerId: gateway.providerId ?? null,
    underlaySourceId: gateway.underlaySourceId ?? null,
  });
}

const TRANSPORT_EVIDENCE: GatewayProbeEvidence = 'transport';

const TUNNEL_PROTOCOLS: readonly TunnelProtocol[] = [
  'wireguard',
  'openvpn',
  'socks5',
  'http-connect',
  'https-proxy',
  'ssh',
  'quic',
  'custom',
];

/**
 * Maps a declared gateway protocol onto the canonical tunnel protocol vocabulary.
 *
 * An unsupported protocol fails closed: the plane never guesses a protocol.
 */
function toTunnelProtocol(protocol: string): TunnelProtocol {
  const normalized = protocol.trim().toLowerCase();
  const match = TUNNEL_PROTOCOLS.find((candidate) => candidate === normalized);
  if (!match) throw new Error(`unsupported tunnel protocol '${protocol}'`);
  return match;
}

const deriveGatewayHealth = (gatewayId: string, health: ConnectivityHealth): GatewayHealth => ({
  gatewayId,
  status:
    health.status === 'unhealthy'
      ? 'unreachable'
      : health.status === 'healthy'
        ? 'degraded'
        : health.status === 'degraded'
          ? 'degraded'
          : 'unknown',
  score: Number.isFinite(health.score) ? health.score : 0,
  checkedAt: health.checkedAt,
  // Connectivity-source health is local-link evidence. Selecting a source says nothing about the
  // gateway's tunnel protocol or its egress, so it can never be more than transport evidence.
  evidence: TRANSPORT_EVIDENCE,
  ...(health.latencyMs === undefined ? {} : { latencyMs: health.latencyMs }),
  ...(health.packetLoss === undefined ? {} : { packetLossPercent: health.packetLoss }),
  reason: 'derived from connectivity source health evidence; the tunnel and egress are unproven',
});

const deriveGatewayHealthFromProbe = (
  gatewayId: string,
  sample: GatewayHealthSample,
): GatewayHealth => {
  const evidence = sample.evidence ?? TRANSPORT_EVIDENCE;
  const score = sample.reachable
    ? sample.latencyMs !== undefined
      ? Math.max(
          0,
          Math.min(100, 100 - (sample.latencyMs - 20) * 0.5 - (sample.packetLossPercent ?? 0) * 10),
        )
      : 70
    : 0;
  const status = !sample.reachable
    ? 'unreachable'
    : evidence === TRANSPORT_EVIDENCE
      ? // A reachable transport is not an operational gateway.
        'degraded'
      : score >= 80
        ? 'healthy'
        : 'degraded';
  return {
    gatewayId,
    status,
    score: evidence === TRANSPORT_EVIDENCE ? Math.min(score, 79) : score,
    checkedAt: new Date().toISOString(),
    evidence,
    ...(sample.latencyMs === undefined ? {} : { latencyMs: sample.latencyMs }),
    ...(sample.packetLossPercent === undefined
      ? {}
      : { packetLossPercent: sample.packetLossPercent }),
    reason:
      evidence === TRANSPORT_EVIDENCE
        ? 'derived from a direct transport probe; the tunnel protocol and egress are unproven'
        : `derived from a direct ${evidence} probe`,
  };
};

const familyFor = (endpoint: GatewayEndpoint): GatewayAddressFamily => endpoint.family;

/**
 * The gateway selection data plane.
 *
 * It sits behind the canonical runtime: it holds no decision authority, it only turns gateway
 * evidence into a selection and carries out the resulting data-plane transition inside the
 * runtime's transaction boundary.
 *
 * The invariants it enforces:
 *
 * - a gateway is registered only when a real host and port are known;
 * - a newly registered gateway is `pending` and becomes `trusted` only through a canonical
 *   attestation or an explicit operator allow-list;
 * - transport evidence alone never makes a gateway operational;
 * - a gateway is only reported as established after the tunnel is up, the route is installed and
 *   an external destination has actually been reached through the tunnel;
 * - any failure after the first mutation is rolled back.
 */
export class GatewayRegistrySelectionPlane implements CanonicalGatewaySelectionPlane {
  private readonly registry: GatewayRegistry;
  private readonly policy: Partial<GatewaySelectionPolicy>;
  private readonly applications = new Map<string, GatewayApplication>();
  private readonly unaddressable = new Map<string, string>();
  private selectedGatewayId: string | undefined;
  private lastVerification: GatewayPlaneStatus['lastVerification'];
  /** What the latest establishment touched, kept so its rollback can be proven. */
  private lastTransition:
    | {
        readonly gatewayId: string;
        readonly interfaceName?: string;
        routePlan?: RoutePlan;
        underlayPlan?: RoutePlan;
        readonly previousSourceId: string | undefined;
        /** An older establishment could not be reverted, so nothing is proven removed. */
        readonly revertFailed?: boolean;
      }
    | undefined;
  /** When each gateway last failed to carry the destination, until it succeeds again. */
  private readonly failedAt = new Map<string, number>();
  private recoveryOptions: GatewayRecoverOptions | undefined;
  private unreconciled: GatewayPlaneStatus['unreconciled'];
  private lastMeteringError: string | undefined;
  private lastEnforcement: GatewayPlaneStatus['lastEnforcement'];
  /** There is one managed tunnel, so every lifecycle operation is serialized. */
  private readonly operationLocks = new Map<string, Promise<void>>();
  /** Gateway ids that came from enrollment, so removal from the list can revoke them. */
  private readonly enrolledGatewayIds = new Set<string>();

  constructor(
    private readonly connectivity: ConnectivityManager,
    private readonly options: GatewayRegistrySelectionPlaneOptions = {},
  ) {
    this.policy = options.policy ?? {};
    this.registry = options.registry ?? new InMemoryGatewayRegistry();
    if (options.entitlement && !options.capacityAdmission)
      throw new Error(
        'entitlement enforcement requires capacity admission, which supplies the scope',
      );
    if (options.entitlement && !options.metering)
      throw new Error(
        'entitlement enforcement requires metering; declared quota is never enforced unmeasured',
      );
  }

  get configured(): boolean {
    return this.options.enabled === true;
  }

  get currentGatewayId(): string | undefined {
    // An established gateway is the current gateway even when its underlay is a
    // different connectivity source (enrolled gateways). Without an establishment,
    // the active source is the current gateway exactly as before.
    const [application] = [...this.applications.values()];
    return application?.gatewayId ?? this.connectivity.getActiveSource()?.sourceId;
  }

  /** The source whose underlay reaches this gateway (itself in the legacy composition). */
  private underlaySourceIdOf(gateway: GatewayMetadata): string {
    return gateway.underlaySourceId ?? gateway.id;
  }

  private trustedGatewayIdList(): readonly string[] | undefined {
    const trusted = this.options.trustedGatewayIds;
    return typeof trusted === 'function' ? trusted() : trusted;
  }

  /** The canonical gateway registry (shared with the fleet manager). */
  get gatewayRegistry(): GatewayRegistry {
    return this.registry;
  }

  /** The canonical fleet manager for live capacity checks and reservations. */
  get gatewayFleetManager(): GatewayFleetManager | undefined {
    return this.options.fleetManager;
  }

  /**
   * The plane's single durable usage ledger, when metering is configured. Hosts must reuse
   * this instance for capacity accounting instead of opening a competing writer on the same
   * local accounting state.
   */
  get usageLedger(): GatewayUsageLedger | undefined {
    return this.options.metering?.ledger;
  }

  gateways(): readonly GatewayMetadata[] {
    return this.registry.list({ lifecycle: 'active', trust: 'trusted' });
  }

  /**
   * The canonical admission verdict for a gateway, or `undefined` when no evidence source is
   * configured. Read-only apart from recording the evidence on the shared registry record.
   */
  private admission(gateway: GatewayMetadata): GatewayCapacityAdmission | undefined {
    const config = this.options.capacityAdmission;
    if (!config) return undefined;
    const fleetManager = this.options.fleetManager;
    if (!fleetManager)
      return {
        admitted: false,
        gatewayId: gateway.id,
        code: 'not-in-fleet',
        reason: 'capacity admission is configured but no fleet manager is available',
      };
    const evidence = config.evidenceFor(gateway.id);
    if ('unavailable' in evidence)
      return {
        admitted: false,
        gatewayId: gateway.id,
        code: 'no-capacity-evidence',
        reason: evidence.unavailable,
      };
    // One inventory: the evidence is recorded on the registry record, not in a second list.
    if (gateway.serviceCapacity?.validatedAt !== evidence.profile.validatedAt) {
      try {
        this.registry.update(gateway.id, { serviceCapacity: evidence.profile });
      } catch (error) {
        return {
          admitted: false,
          gatewayId: gateway.id,
          code: 'evidence-invalid',
          reason: `capacity evidence was rejected by the registry: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    }
    const now = (config.now ?? (() => new Date()))();
    const capacity = evaluateGatewayCapacityAdmission(this.registry.get(gateway.id) ?? gateway, {
      now,
      ...(config.maxEvidenceAgeMs === undefined
        ? {}
        : { maxEvidenceAgeMs: config.maxEvidenceAgeMs }),
      fleetManager,
      profile: evidence.profile,
      ownReservedUnits: this.applications.has(gateway.id) ? 1 : 0,
    });
    if (!capacity.admitted || !this.options.entitlement) return capacity;
    return (
      this.entitlementAdmission(gateway.id, evidence.profile.entitlementScope, now) ?? capacity
    );
  }

  /** A refusal when the gateway's tenant entitlement cannot carry more traffic, else undefined. */
  private entitlementAdmission(
    gatewayId: string,
    scope: string,
    now: Date,
  ): GatewayCapacityAdmission | undefined {
    const source = this.options.entitlement;
    if (!source) return undefined;
    const refuse = (
      code: GatewayCapacityRefusalCode,
      reason: string,
    ): GatewayCapacityAdmission => ({
      admitted: false,
      gatewayId,
      code,
      reason,
    });
    const entitlement = source.entitlementFor(gatewayId);
    if ('unavailable' in entitlement) return refuse('no-entitlement', entitlement.unavailable);
    let metered: number;
    try {
      metered = meteredBytesForEntitlement(this.readUsage(), entitlement.entitlement.entitlementId);
    } catch (error) {
      return refuse(
        'entitlement-invalid',
        `the usage ledger cannot be read, so quota cannot be proven: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const verdict = evaluateEntitlementAdmission(entitlement.entitlement, {
      scope,
      now,
      locallyMeteredBytes: metered,
    });
    return verdict.admitted ? undefined : refuse(verdict.code, verdict.reason);
  }

  private readUsage(): GatewayUsageState {
    const ledger = this.options.metering?.ledger;
    return ledger ? ledger.read() : emptyUsageState();
  }

  private entitlementIdFor(gatewayId: string): string | undefined {
    const evidence = this.options.entitlement?.entitlementFor(gatewayId);
    return evidence && 'entitlement' in evidence ? evidence.entitlement.entitlementId : undefined;
  }

  /**
   * Starts accounting for a new allocation from a real counter baseline. A failure is thrown, so
   * an establishment that cannot be metered is compensated instead of running unmetered.
   */
  private async beginUsage(
    gatewayId: string,
    allocationId: string,
    interfaceName: string,
  ): Promise<void> {
    const metering = this.options.metering;
    if (!metering) return;
    if (!interfaceName)
      throw new Error(
        `gateway ${gatewayId} declares no tunnel interface; its bytes cannot be metered`,
      );
    const baseline = await metering.counters.read(interfaceName);
    let state = this.readUsage();
    // An allocation left by an earlier gateway-selection process for this gateway is finished:
    // its last bytes were never observed and are not guessed. An allocation owned by any other
    // authority (or written before ownership existed) is never closed, sampled or replaced
    // here: doing so would silently change what that authority measured.
    const owned = allocationsForGateway(state, gatewayId, 'gateway-selection');
    const foreign = allocationsForGateway(state, gatewayId).filter(
      (allocation) => allocation.owner !== 'gateway-selection',
    );
    if (foreign.length > 0)
      throw new Error(
        `gateway ${gatewayId} has a usage allocation owned by ${
          foreign[0]!.owner ?? 'an unknown authority'
        } (${foreign[0]!.allocationId}); gateway selection will not close or replace it`,
      );
    for (const leftover of owned) state = closeUsageAllocation(state, leftover.allocationId);
    const entitlementId = this.entitlementIdFor(gatewayId);
    state = beginUsageAllocation(
      state,
      {
        allocationId,
        gatewayId,
        interfaceName,
        owner: 'gateway-selection',
        ...(entitlementId === undefined ? {} : { entitlementId }),
        startedAt: baseline.measuredAt,
      },
      baseline,
    );
    metering.ledger.write(state);
  }

  /** Continues the recorded allocation of an adopted gateway, or begins one from a real baseline. */
  private async resumeUsage(
    gatewayId: string,
    interfaceName: string,
    allocationId: string,
  ): Promise<void> {
    if (!this.options.metering) return;
    try {
      const own = allocationsForGateway(this.readUsage(), gatewayId, 'gateway-selection');
      if (own.length > 0) await this.sampleUsage(gatewayId);
      else await this.beginUsage(gatewayId, allocationId, interfaceName);
    } catch (error) {
      this.lastMeteringError = error instanceof Error ? error.message : String(error);
    }
  }

  /**
   * Reads the real interface counters and accounts the movement. Best effort by design: a transient
   * read failure is reported in status and never tears down a working tunnel on its own. Only a
   * gateway-selection-owned allocation is ever sampled.
   */
  private async sampleUsage(gatewayId: string): Promise<UsageSampleOutcome | undefined> {
    const metering = this.options.metering;
    if (!metering) return undefined;
    try {
      const state = this.readUsage();
      const allocation = allocationsForGateway(state, gatewayId, 'gateway-selection')[0];
      if (!allocation) return undefined;
      const sample = await metering.counters.read(allocation.interfaceName);
      const result = recordUsageSample(state, allocation.allocationId, sample);
      if (result.state !== state) metering.ledger.write(result.state);
      this.lastMeteringError = undefined;
      return result.outcome;
    } catch (error) {
      this.lastMeteringError = error instanceof Error ? error.message : String(error);
      return undefined;
    }
  }

  private closeUsage(gatewayId: string): void {
    const metering = this.options.metering;
    if (!metering) return;
    try {
      const state = this.readUsage();
      let next = state;
      for (const allocation of allocationsForGateway(state, gatewayId, 'gateway-selection'))
        next = closeUsageAllocation(next, allocation.allocationId);
      if (next !== state) metering.ledger.write(next);
    } catch (error) {
      this.lastMeteringError = error instanceof Error ? error.message : String(error);
    }
  }

  /**
   * Why an established gateway must be released now, or undefined. Only what the issuer or provider
   * has ended (entitlement revoked, expired or used up; evidence past its own expiry) releases a
   * working tunnel. Merely stale evidence, a missing file or an unreadable counter is reported.
   */
  private async capacityBreach(
    gateway: GatewayMetadata,
  ): Promise<GatewayCapacityAdmission | undefined> {
    await this.sampleUsage(gateway.id);
    const verdict = this.admission(gateway);
    if (!verdict || verdict.admitted) return undefined;
    const releases: readonly string[] = [...ENTITLEMENT_REVOCATION_CODES, 'evidence-expired'];
    return releases.includes(verdict.code) ? verdict : undefined;
  }

  /**
   * Trusted gateways that may currently be candidates. The gateway this host already holds stays
   * a candidate whatever its evidence says: expiry is reported in status, never a silent teardown.
   */
  private admittedGateways(): readonly GatewayMetadata[] {
    return this.gateways().filter((gateway) => {
      if (this.applications.has(gateway.id)) return true;
      return this.admission(gateway)?.admitted !== false;
    });
  }

  private capacityStatus(): NonNullable<GatewayPlaneStatus['capacityAdmission']> {
    if (!this.options.capacityAdmission)
      return {
        enforced: false,
        note: 'no capacity evidence source is configured; gateways are admitted on operator trust alone',
      };
    const verdicts: GatewayCapacityVerdict[] = [];
    for (const gateway of this.registry.list()) {
      const verdict = this.admission(gateway);
      if (!verdict) continue;
      if (verdict.admitted) {
        const { offer } = verdict;
        verdicts.push({
          gatewayId: gateway.id,
          admitted: true,
          offer: {
            offerId: offer.offerId,
            providerId: offer.providerId,
            region: offer.region,
            throughputClassMbps: offer.throughputClassMbps,
            quotaBytes: offer.quotaBytes,
            validatedAt: offer.validatedAt,
            expiresAt: offer.expiresAt,
            evidenceSource: String(offer.providerMetadata.evidenceSource ?? ''),
            termsRef: offer.termsRef,
          },
        });
      } else {
        verdicts.push({
          gatewayId: gateway.id,
          admitted: false,
          code: verdict.code,
          reason: verdict.reason,
        });
      }
    }
    return { enforced: true, gateways: verdicts };
  }

  /** Sources that could not be registered because no real endpoint is known for them. */
  unaddressableSources(): Readonly<Record<string, string>> {
    return Object.fromEntries(this.unaddressable);
  }

  async synchronize(): Promise<void> {
    return this.withLock(() => this.synchronizeUnlocked());
  }

  /** Callers that already hold the plane lock use this; the public entry point serializes. */
  private async synchronizeUnlocked(): Promise<void> {
    await this.connectivity.discoverResources();
    const sources = this.connectivity.getAvailableSources();
    for (const source of sources) {
      const existing = this.registry.get(source.sourceId);
      if (existing) {
        this.refreshLifecycle(existing, source);
        continue;
      }
      const resolution = this.options.endpointResolver?.(source);
      if (!resolution) {
        this.unaddressable.set(
          source.sourceId,
          'no real tunnel endpoint is known for this connectivity source',
        );
        continue;
      }
      const endpoint = this.assertResolution(resolution, source.sourceId);
      this.unaddressable.delete(source.sourceId);
      const gateway: GatewayMetadata = {
        id: source.sourceId,
        name: resolution.name ?? source.providerId,
        description: 'gateway derived from a connectivity source with a declared tunnel endpoint',
        ...((resolution.providerId ?? source.providerId)
          ? { providerId: resolution.providerId ?? source.providerId }
          : {}),
        ...(resolution.region ? { region: resolution.region } : {}),
        endpoint,
        ownership: { ownerId: source.providerId, managedBy: 'control-plane' as const },
        capabilities: {
          tunnelProtocols: resolution.tunnel ? [resolution.tunnel.protocol] : [],
          addressFamilies: resolution.capabilities?.addressFamilies ?? [familyFor(endpoint)],
          transports: resolution.capabilities?.transports ?? [],
          features: resolution.capabilities?.features ?? [],
        },
        ...(resolution.tunnel ? { tunnel: resolution.tunnel } : {}),
        lifecycle: source.available ? 'active' : 'disabled',
        // Trust is never granted by discovery. It is established by attestation or by an
        // explicit operator allow-list.
        trust: 'pending',
        tags: [...(resolution.tags ?? [source.providerId])],
        createdAt: nowIso(),
        updatedAt: nowIso(),
      };
      const fleet = this.options.registry ? this.options.fleetManager : undefined;
      if (fleet) {
        // The fleet manager writes into the shared registry; it does not keep a second list.
        fleet.register(gateway, {
          requestedBy: 'gateway-selection',
          source: 'control-plane',
          requestedAt: nowIso(),
          configurationVersion: '1',
        });
        fleet.setCapacityLimit(gateway.id, this.options.capacityLimit ?? 1);
      } else {
        this.registry.register(gateway);
      }
      this.establishTrust(gateway);
    }
    await this.synchronizeEnrolled();
  }

  /**
   * Registers, refreshes and revokes explicitly enrolled gateways. Enrollment is
   * re-read every synchronize: a gateway that disappears from the list is revoked
   * and disabled, a gateway whose operator trust was withdrawn returns to `pending`,
   * and a gateway whose underlay source is unavailable is disabled — none of them
   * can be selected while in that state.
   */
  private async synchronizeEnrolled(): Promise<void> {
    const enrolledConfigured = this.options.enrolledGateways !== undefined;
    const enrolled = this.options.enrolledGateways?.() ?? [];
    const sources = new Map(
      this.connectivity.getAvailableSources().map((source) => [source.sourceId, source]),
    );
    const currentIds = new Set<string>();
    for (const resolution of enrolled) {
      const { gatewayId } = resolution;
      currentIds.add(gatewayId);
      const endpoint = this.assertResolution(resolution, gatewayId);
      const underlay = sources.get(resolution.underlaySourceId);
      const existing = this.registry.get(gatewayId);
      if (
        existing &&
        existing.underlaySourceId === undefined &&
        gatewayId !== resolution.underlaySourceId
      ) {
        // The id was already registered from a connectivity source with a different
        // meaning. Failing closed here keeps one id meaning one gateway server.
        this.unaddressable.set(
          gatewayId,
          'enrolled gateway id collides with a connectivity-source gateway id',
        );
        continue;
      }
      this.unaddressable.delete(gatewayId);
      const lifecycle = resolution.enabled !== false && underlay?.available ? 'active' : 'disabled';
      if (existing) {
        this.registry.update(gatewayId, {
          endpoint,
          ...(resolution.tunnel ? { tunnel: resolution.tunnel } : {}),
          underlaySourceId: resolution.underlaySourceId,
          ...(resolution.providerId ? { providerId: resolution.providerId } : {}),
          ...(resolution.region ? { region: resolution.region } : {}),
          ...(resolution.name ? { name: resolution.name } : {}),
          ...(resolution.tags ? { tags: [...resolution.tags] } : {}),
          capabilities: {
            tunnelProtocols: resolution.tunnel ? [resolution.tunnel.protocol] : [],
            addressFamilies: resolution.capabilities?.addressFamilies ?? [familyFor(endpoint)],
            transports: resolution.capabilities?.transports ?? [],
            features: resolution.capabilities?.features ?? [],
          },
        });
        if (existing.lifecycle !== 'retired' && existing.lifecycle !== 'draining') {
          if (existing.lifecycle !== lifecycle) this.registry.transition(gatewayId, lifecycle);
        }
        this.refreshEnrolledTrust(gatewayId);
        continue;
      }
      const gateway: GatewayMetadata = {
        id: gatewayId,
        name: resolution.name ?? gatewayId,
        description: 'enrolled gateway with a declared tunnel endpoint',
        ...((resolution.providerId ?? underlay?.providerId)
          ? { providerId: resolution.providerId ?? underlay!.providerId }
          : {}),
        ...(resolution.region ? { region: resolution.region } : {}),
        endpoint,
        underlaySourceId: resolution.underlaySourceId,
        ownership: {
          ownerId: resolution.providerId ?? underlay?.providerId ?? gatewayId,
          managedBy: 'control-plane' as const,
        },
        capabilities: {
          tunnelProtocols: resolution.tunnel ? [resolution.tunnel.protocol] : [],
          addressFamilies: resolution.capabilities?.addressFamilies ?? [familyFor(endpoint)],
          transports: resolution.capabilities?.transports ?? [],
          features: resolution.capabilities?.features ?? [],
        },
        ...(resolution.tunnel ? { tunnel: resolution.tunnel } : {}),
        lifecycle,
        trust: 'pending',
        tags: [...(resolution.tags ?? ['enrolled'])],
        createdAt: nowIso(),
        updatedAt: nowIso(),
      };
      const fleet = this.options.registry ? this.options.fleetManager : undefined;
      if (fleet) {
        fleet.register(gateway, {
          requestedBy: 'gateway-enrollment',
          source: 'control-plane',
          requestedAt: nowIso(),
          configurationVersion: '1',
        });
        fleet.setCapacityLimit(gatewayId, this.options.capacityLimit ?? 1);
      } else {
        this.registry.register(gateway);
      }
      this.refreshEnrolledTrust(gatewayId);
    }
    // Revoked enrollment: disappeared from the list since the last synchronize.
    for (const gatewayId of [...this.enrolledGatewayIds]) {
      if (currentIds.has(gatewayId)) continue;
      this.enrolledGatewayIds.delete(gatewayId);
      const existing = this.registry.get(gatewayId);
      if (!existing || existing.lifecycle === 'retired') continue;
      if (existing.trust !== 'revoked') this.registry.setTrust(gatewayId, 'revoked');
      if (existing.lifecycle !== 'disabled') this.registry.transition(gatewayId, 'disabled');
    }
    for (const gatewayId of currentIds) this.enrolledGatewayIds.add(gatewayId);
    if (!enrolledConfigured) return;
    // An establishment that the new enrollment no longer authorizes must be gone before the
    // host's providers may change; a provider that still owns a tunnel can be neither replaced
    // nor removed.
    await this.releaseUnenrolled(enrolled);
    this.options.reconcileEnrolled?.(enrolled);
  }

  /**
   * Releases every establishment the current enrollment no longer authorizes: the gateway left
   * the list, its owner stopped sharing, operator trust was withdrawn, or its endpoint/tunnel
   * declaration changed. Fails closed: when one cannot be released nothing else is reconciled.
   */
  private async releaseUnenrolled(
    enrolled: readonly EnrolledGatewayResolution[],
  ): Promise<void> {
    const byId = new Map(enrolled.map((resolution) => [resolution.gatewayId, resolution]));
    for (const gatewayId of [...this.applications.keys()]) {
      const application = this.applications.get(gatewayId)!;
      const resolution = byId.get(gatewayId);
      const registered = this.registry.get(gatewayId);
      const reason =
        resolution === undefined
          ? 'it is no longer enrolled'
          : resolution.enabled === false
            ? 'its owner stopped sharing'
            : registered === undefined
              ? 'it is no longer registered'
              : registered.trust !== 'trusted'
                ? `it is no longer trusted (trust: ${registered.trust})`
                : application.signature !== gatewaySignature(registered)
                  ? 'its endpoint or tunnel declaration changed'
                  : undefined;
      if (reason === undefined) continue;
      this.lastTransition = {
        gatewayId,
        previousSourceId: application.previousSourceId,
        ...(application.interfaceName ? { interfaceName: application.interfaceName } : {}),
        ...(application.routePlan ? { routePlan: application.routePlan } : {}),
        ...(application.underlayPlan ? { underlayPlan: application.underlayPlan } : {}),
      };
      const result = await this._rollback(gatewayId);
      if (result.errors.length > 0) {
        throw new Error(
          `gateway ${gatewayId} changed (${reason}) and its established tunnel could not be ` +
            `released: ${result.errors.map((error) => error.message).join('; ')}`,
        );
      }
      if (this.selectedGatewayId === gatewayId) this.selectedGatewayId = undefined;
      if (this.lastVerification?.gatewayId === gatewayId) this.lastVerification = undefined;
      this.failedAt.delete(gatewayId);
    }
  }

  /** Trust for an enrolled gateway: explicit allow-list or attestation, else pending. */
  private refreshEnrolledTrust(gatewayId: string): void {
    const gateway = this.registry.get(gatewayId);
    if (!gateway || gateway.trust === 'revoked') return;
    if (this.trustedGatewayIdList()?.includes(gatewayId)) {
      if (gateway.trust !== 'trusted') this.registry.setTrust(gatewayId, 'trusted');
      return;
    }
    const verifier = this.options.securityVerifier;
    const attestation = this.options.attestations?.(gatewayId);
    if (verifier && attestation) {
      try {
        const assessment = verifier.assess(gateway, attestation.identity, attestation.artifact);
        this.registry.setTrust(gatewayId, assessment.identityVerified ? 'trusted' : 'untrusted');
        return;
      } catch {
        this.registry.setTrust(gatewayId, 'untrusted');
        return;
      }
    }
    // No allow-list and no attestation: enrollment alone never grants trust, and a
    // withdrawn allow-list de-trusts on the next synchronize.
    if (gateway.trust === 'trusted') this.registry.setTrust(gatewayId, 'pending');
  }

  private assertResolution(
    resolution: GatewayEndpointResolution,
    sourceId: string,
  ): GatewayEndpoint {
    const host = resolution.host?.trim() ?? '';
    if (!host) {
      throw new Error(`gateway endpoint resolution for ${sourceId} has no host`);
    }
    if (!Number.isInteger(resolution.port) || resolution.port < 1 || resolution.port > 65535) {
      throw new Error(
        `gateway endpoint resolution for ${sourceId} has an invalid port: ${String(resolution.port)}`,
      );
    }
    return { host, port: resolution.port, family: resolution.family };
  }

  private refreshLifecycle(gateway: GatewayMetadata, source: ConnectivitySource): void {
    const wanted = source.available ? 'active' : 'disabled';
    if (gateway.lifecycle === wanted) return;
    if (gateway.lifecycle === 'retired' || gateway.lifecycle === 'draining') return;
    this.registry.transition(gateway.id, wanted);
  }

  /**
   * Establishes a gateway's trust.
   *
   * A gateway is trusted only when the canonical verifier accepts its attestation, or when an
   * operator explicitly allow-listed it. A failed attestation marks the gateway `untrusted`.
   */
  private establishTrust(gateway: GatewayMetadata): void {
    if (this.trustedGatewayIdList()?.includes(gateway.id)) {
      this.registry.setTrust(gateway.id, 'trusted');
      return;
    }
    const verifier = this.options.securityVerifier;
    const attestation = this.options.attestations?.(gateway.id);
    if (!verifier || !attestation) return;
    try {
      const assessment = verifier.assess(gateway, attestation.identity, attestation.artifact);
      if (assessment.identityVerified) this.registry.setTrust(gateway.id, 'trusted');
    } catch {
      this.registry.setTrust(gateway.id, 'untrusted');
    }
  }

  /**
   * Probes the registered gateways and ranks them.
   *
   * The probe only produces transport evidence. That evidence is enough to reject dead endpoints
   * and to rank candidates, but it never makes a gateway operational: the operational proof is
   * the tunnel establishment, the route installation and the external destination verification
   * performed by {@link apply}.
   */
  async probeAndEvaluate(): Promise<CanonicalGatewaySelectionDecision> {
    const held = this.heldRecord();
    if (held) {
      this.selectedGatewayId = undefined;
      return {
        selectedGatewayId: undefined,
        switched: false,
        reason: this.holdReason(held),
        candidates: [],
      };
    }
    const gateways = this.admittedGateways();
    if (gateways.length === 0) {
      this.selectedGatewayId = undefined;
      return {
        selectedGatewayId: undefined,
        switched: false,
        reason: this.noGatewayReason(),
        candidates: [],
      };
    }

    const probe = this.options.probe;
    const health = new Map<string, GatewayHealth>();
    const samples: GatewayHealthSample[] = [];

    if (probe) {
      const applicable = gateways.filter((gateway) => this.probeApplies(probe, gateway));
      if (applicable.length > 0) {
        const probeGatewaysFn = probe.probeGateways;
        const collected = probeGatewaysFn
          ? await probeGatewaysFn.call(
              probe,
              applicable.map((g) => ({ id: g.id, endpoint: g.endpoint })),
            )
          : await Promise.all(
              applicable.map(async (gateway) => ({
                gatewayId: gateway.id,
                checkedAt: new Date().toISOString(),
                reachable: false,
                evidence: TRANSPORT_EVIDENCE,
                applicable: false,
              })),
            );
        samples.push(...collected);
        for (const sample of collected) {
          health.set(sample.gatewayId, deriveGatewayHealthFromProbe(sample.gatewayId, sample));
        }
      }
    }

    for (const gateway of gateways) {
      if (health.has(gateway.id)) continue;
      health.set(gateway.id, {
        gatewayId: gateway.id,
        status: 'unknown',
        score: 0,
        checkedAt: new Date().toISOString(),
        evidence: TRANSPORT_EVIDENCE,
        reason: probe
          ? 'the configured probe cannot speak this gateway transport; no transport evidence was gathered'
          : 'no health probe is configured; no gateway can be proven from source selection alone',
      });
    }

    const capacity = this.buildCapacityEvidence(gateways);
    const result = selectGateway({
      gateways: [...gateways],
      health: Object.fromEntries(health),
      capacity: Object.fromEntries(capacity),
      ...(this.currentGatewayId === undefined ? {} : { currentGatewayId: this.currentGatewayId }),
      policy: {
        ...this.policy,
        // Ranking may use degraded transport evidence; the operational gate is the establishment
        // performed by apply(), not the ranking.
        allowDegradedHealth: true,
      },
    });

    const candidates: CanonicalGatewaySelectionCandidate[] = result.candidates.map((candidate) => ({
      gatewayId: candidate.gateway.id,
      eligible: candidate.eligible,
      score: candidate.score,
      explanation: candidate.explanation,
      ...(candidate.rejectionReason === undefined
        ? {}
        : { rejectionReason: candidate.rejectionReason }),
    }));

    const selected = await this.preferWorkingPath(result.candidates, result.selected);
    this.selectedGatewayId = selected?.gateway.id;
    if (!selected) {
      return {
        selectedGatewayId: undefined,
        switched: false,
        reason: this.selectionFailureReason(result.reason, result.candidates),
        candidates,
        evidence: TRANSPORT_EVIDENCE,
      };
    }

    const reason =
      selected === result.selected
        ? result.reason
        : `Selected ${selected.gateway.id} by observed failures and uplink priority.`;
    return {
      selectedGatewayId: selected.gateway.id,
      switched:
        this.currentGatewayId !== undefined && this.currentGatewayId !== selected.gateway.id,
      reason: `${reason} The gateway still has to be established, routed and verified against an external destination before it is operational.`,
      candidates,
      evidence: TRANSPORT_EVIDENCE,
    };
  }

  /**
   * Orders the eligible candidates by what has actually happened on them:
   *
   * 1. the established gateway, while it still carries the destination (no automatic failback);
   * 2. then candidates that have not failed, then the one that failed longest ago;
   * 3. then the lower uplink metric, then the policy's own choice.
   */
  private async preferWorkingPath<T extends { eligible: boolean; gateway: GatewayMetadata }>(
    candidates: readonly T[],
    byPolicy: T | undefined,
  ): Promise<T | undefined> {
    const eligible = candidates.filter((candidate) => candidate.eligible);
    if (eligible.length < 2) return byPolicy;

    const [established] = [...this.applications.keys()];
    let working: string | undefined;
    if (established !== undefined && eligible.some((c) => c.gateway.id === established)) {
      if (await this.verify(established)) {
        working = established;
        this.failedAt.delete(established);
      } else this.failedAt.set(established, Date.now());
    }

    const metrics = new Map<string, number>();
    for (const { gateway } of eligible) {
      const path = await this.options.underlay
        ?.path(this.underlaySourceIdOf(gateway), gateway.endpoint.host)
        .catch(() => undefined);
      metrics.set(gateway.id, path?.metric ?? 0);
    }
    const rank = (candidate: T): number[] => [
      candidate.gateway.id === working ? 0 : 1,
      this.failedAt.get(candidate.gateway.id) ?? 0,
      metrics.get(candidate.gateway.id) ?? 0,
      candidate === byPolicy ? 0 : 1,
    ];
    return [...eligible].sort((a, b) => {
      const [left, right] = [rank(a), rank(b)];
      const index = left.findIndex((value, i) => value !== right[i]);
      return index === -1 ? 0 : left[index]! - right[index]!;
    })[0];
  }

  /**
   * The route that keeps the tunnel's endpoint on the gateway's own source. None is needed for an
   * on-link endpoint or when a route to it already leaves through that source; a route through
   * another interface that IRP did not install is never replaced.
   */
  private async buildUnderlayPlan(gateway: GatewayMetadata): Promise<RoutePlan | undefined> {
    const { underlay } = this.options;
    if (!underlay) return undefined;
    const path = await underlay.path(this.underlaySourceIdOf(gateway), gateway.endpoint.host);
    if (!path)
      throw new Error(
        `Gateway ${gateway.id} cannot be established: its source has no route to the endpoint`,
      );
    const existing = await underlay.hostRouteInterface(path.address);
    if (existing !== undefined) {
      if (existing === path.interfaceName) return undefined;
      throw new Error(
        `Gateway ${gateway.id} cannot be established: an existing route sends the endpoint ` +
          `through ${existing} and is not owned by IRP`,
      );
    }
    if (path.nextHop === undefined) return undefined;

    const destination: RoutingDestination = {
      kind: 'ip',
      value: path.address,
      family: path.family,
    };
    const route: Route = {
      id: `gateway-underlay:${gateway.id}`,
      destination: path.address,
      prefix: path.family === 'ipv6' ? 128 : 32,
      gateway: path.nextHop,
      interfaceName: path.interfaceName,
      protocol: 'static',
      metric: 0,
      table: { id: 'main', kind: 'main', name: 'main' },
      family: path.family,
      scope: 'global',
      state: 'active',
      priority: 10,
      capabilities: [],
      metadata: { gatewayId: gateway.id, underlay: true },
    };
    const pathId = `gateway-underlay-path:${gateway.id}`;
    const reason = `keep the tunnel endpoint ${path.address} on ${path.interfaceName}`;
    return {
      id: `gateway-underlay-plan:${gateway.id}:${Date.now()}`,
      destination,
      candidatePaths: [],
      selectedPath: {
        id: pathId,
        type: 'direct',
        hops: [path.nextHop],
        route,
        capabilities: [],
        state: 'active',
        metadata: { gatewayId: gateway.id },
      },
      reason,
      policy: [],
      actions: [
        {
          type: 'apply-route',
          capability: 'network.route',
          input: { interfaceName: path.interfaceName, target: path.address, gatewayId: gateway.id },
          description: reason,
        },
      ],
      verification: { required: true, timeoutMs: 5_000, strategy: 'provider', status: 'pending' },
      explanation: {
        matchedRouteIds: [route.id],
        eligibleCandidateIds: [pathId],
        rejected: [],
        policy: [],
        scores: {},
        selectedCandidateId: pathId,
        reason,
        precedence: [pathId],
      },
      dryRun: false,
      createdAt: nowIso(),
    };
  }

  /**
   * Removes the endpoint route. The kernel drops it by itself when its link goes down, so an
   * observed absence counts as removed.
   */
  private async removeUnderlay(plan: RoutePlan): Promise<boolean> {
    if ((await this.options.routing?.rollbackPlan(plan)) === true) return true;
    return (await this.options.routing?.verifyRollback?.(plan)) === true;
  }

  /** True when the configured probe can speak the gateway's declared transport. */
  private probeApplies(probe: GatewayHealthProbe, gateway: GatewayMetadata): boolean {
    const transport = probe.transport;
    if (!transport || transport === 'any') return true;
    const declared = gateway.capabilities.transports.map((value) => value.toLowerCase());
    if (declared.length === 0) return true;
    return declared.includes(transport);
  }

  /**
   * Builds real capacity evidence from the fleet manager for a set of gateways.
   */
  private buildCapacityEvidence(
    gateways: readonly GatewayMetadata[],
  ): Map<string, GatewayCapacity> {
    const capacity = new Map<string, GatewayCapacity>();
    if (!this.options.fleetManager) return capacity;

    for (const gateway of gateways) {
      const state = this.options.fleetManager.get(gateway.id)?.capacity;
      if (state) {
        // This host's own reservation must not make its established gateway look full.
        const own = this.applications.has(gateway.id) ? 1 : 0;
        const used = Math.max(0, state.allocated + state.reserved - own);
        capacity.set(gateway.id, {
          utilizationPercent: state.limit > 0 ? Math.round((used / state.limit) * 100) : 100,
          availableCapacityPercent:
            state.limit > 0 ? Math.round((Math.max(0, state.limit - used) / state.limit) * 100) : 0,
          // Read from the owner just now.
          checkedAt: nowIso(),
        });
      }
    }
    return capacity;
  }

  /**
   * Explains why no gateway could be selected, including the evidence that was missing.
   *
   * The explanation must name the reason, because "nothing was selected" and "something was
   * selected but could not be proven" are different operational outcomes.
   */
  private selectionFailureReason(
    reason: string,
    candidates: readonly {
      gateway: { id: string };
      rejectionReason?: string;
      explanation: readonly string[];
      health?: { reason?: string };
    }[],
  ): string {
    if (candidates.length === 0) return reason;
    const details = candidates
      .map((candidate) => {
        const why = candidate.rejectionReason ?? 'no operational evidence';
        const explanation = candidate.explanation.join(' ');
        const health = candidate.health?.reason;
        const detail = [health, explanation].filter(Boolean).join(' — ');
        return `${candidate.gateway.id}: ${why}${detail ? ` (${detail})` : ''}`;
      })
      .join('; ');
    return `${reason} ${details}`;
  }

  private noGatewayReason(): string {
    const refused = this.gateways()
      .map((gateway) => this.admission(gateway))
      .filter(
        (verdict): verdict is Extract<GatewayCapacityAdmission, { admitted: false }> =>
          verdict?.admitted === false,
      );
    if (refused.length > 0)
      return (
        `${refused.length} trusted gateway(s) exist but capacity admission refused them: ` +
        refused.map((verdict) => `${verdict.gatewayId}: ${verdict.reason}`).join('; ')
      );
    const pending = this.registry.list({ trust: 'pending' });
    const unaddressable = this.unaddressable.size;
    if (pending.length > 0) {
      return (
        `No trusted gateway is registered. ${pending.length} gateway(s) are awaiting a canonical ` +
        'attestation or an explicit operator allow-list.'
      );
    }
    if (unaddressable > 0) {
      return (
        `No trusted gateway is registered. ${unaddressable} connectivity source(s) have no real ` +
        'tunnel endpoint and were therefore not registered.'
      );
    }
    return 'No trusted gateway is registered.';
  }

  async evaluate(): Promise<CanonicalGatewaySelectionDecision> {
    const sources = this.connectivity.getAvailableSources();
    const health = new Map<string, GatewayHealth>();
    await Promise.all(
      sources.map(async (source) => {
        const sourceHealth = await this.connectivity.registry
          .get(source.providerId)
          .getHealth(source.id);
        health.set(source.sourceId, deriveGatewayHealth(source.sourceId, sourceHealth));
      }),
    );

    // Build real capacity evidence from fleet manager
    const gateways = this.registry
      .list({ lifecycle: 'active', trust: 'trusted' })
      .filter((gateway) => isDefined(health.get(gateway.id)));
    const capacity = this.buildCapacityEvidence(gateways);

    const result = selectGateway({
      gateways,
      health: Object.fromEntries(health),
      capacity: Object.fromEntries(capacity),
      ...(this.currentGatewayId === undefined ? {} : { currentGatewayId: this.currentGatewayId }),
      policy: this.policy,
    });

    const candidates: CanonicalGatewaySelectionCandidate[] = result.candidates.map((candidate) => ({
      gatewayId: candidate.gateway.id,
      eligible: candidate.eligible,
      score: candidate.score,
      explanation: candidate.explanation,
      ...(candidate.rejectionReason === undefined
        ? {}
        : { rejectionReason: candidate.rejectionReason }),
    }));

    return {
      selectedGatewayId: result.selected?.gateway.id,
      switched: result.switched,
      reason: result.reason,
      candidates,
      evidence: TRANSPORT_EVIDENCE,
    };
  }

  /**
   * Runs an operation with concurrency protection for a gateway.
   * Uses a queue-based mutex: each operation waits for the previous one to complete.
   */
  private async withLock<T>(operation: () => Promise<T>): Promise<T> {
    const gatewayId = 'managed-tunnel';
    // Get the previous operation's completion promise (or a resolved promise if none)
    const prev = this.operationLocks.get(gatewayId) || Promise.resolve();

    // Create a new promise for this operation's completion
    let resolveCurrent: () => void;
    const current = new Promise<void>((resolve) => {
      resolveCurrent = resolve;
    });
    this.operationLocks.set(gatewayId, current);

    try {
      // Wait for the previous operation to complete
      await prev;
      // Run the operation
      return await operation();
    } finally {
      // Signal that this operation has completed
      resolveCurrent!();
      // Clean up if we're still the current operation
      if (this.operationLocks.get(gatewayId) === current) {
        this.operationLocks.delete(gatewayId);
      }
    }
  }

  /**
   * Establishes the selected gateway: tunnel, route, destination verification and source switch.
   *
   * The steps run in order and are compensated in reverse order when a later step fails, so a
   * failed establishment never leaves a switched source, an installed route or a live tunnel
   * behind.
   */
  async apply(gatewayId: string, context?: RuntimeContext): Promise<CanonicalGatewayApplyResult> {
    await this.reconcilePending();
    return this.withLock(async () => {
      this.lastTransition = undefined;
      const held = this.heldRecord();
      if (held) throw new Error(this.holdReason(held));
      this.assertReconciled();
      const gateway = this.registry.get(gatewayId);
      if (!gateway) throw new Error(`Gateway ${gatewayId} not found in registry`);
      if (gateway.lifecycle !== 'active')
        throw new Error(`Gateway ${gatewayId} is not active (lifecycle: ${gateway.lifecycle})`);
      if (gateway.trust !== 'trusted')
        throw new Error(`Gateway ${gatewayId} is not trusted (trust: ${gateway.trust})`);

      // Fail closed: capacity reservation is mandatory when provisioning is enabled
      const fleetManager = this.options.fleetManager;
      if (!fleetManager) {
        throw new Error(
          `Gateway ${gatewayId} cannot be established: no fleet manager for capacity reservation`,
        );
      }

      const underlaySourceId = this.underlaySourceIdOf(gateway);
      const source = this.connectivity
        .getAvailableSources()
        .find((candidate) => candidate.sourceId === underlaySourceId);
      if (!source) {
        throw new Error(
          `Gateway ${gatewayId} cannot be established: its underlay source ${underlaySourceId} is not available`,
        );
      }

      const tunnelPlane = this.options.tunnelControlPlane;
      if (!tunnelPlane?.configured) {
        throw new Error(
          `Gateway ${gatewayId} cannot be established: no tunnel control plane is configured`,
        );
      }
      const declaration = gateway.tunnel;
      if (!declaration) {
        throw new Error(
          `Gateway ${gatewayId} cannot be established: the gateway declares no tunnel`,
        );
      }
      if (!gateway.capabilities.tunnelProtocols.includes(declaration.protocol)) {
        throw new Error(
          `Gateway ${gatewayId} declares protocol '${declaration.protocol}' that is not among its ` +
            `supported protocols (${gateway.capabilities.tunnelProtocols.join(', ') || 'none'})`,
        );
      }

      const destination = this.options.destination;
      const verifyDestination = this.options.verifyDestination;
      const routing = this.options.routing;
      if (!destination) {
        throw new Error(
          `Gateway ${gatewayId} cannot be established: no external destination is configured to verify`,
        );
      }
      if (!verifyDestination) {
        throw new Error(
          `Gateway ${gatewayId} cannot be established: no destination verifier is configured`,
        );
      }
      if (!routing) {
        throw new Error(
          `Gateway ${gatewayId} cannot be established: no routing engine is configured`,
        );
      }

      // Reuse a proven application for the same gateway without creating additional reservation
      const existing = this.applications.get(gatewayId);
      if (existing) {
        const breach = await this.capacityBreach(gateway);
        if (breach && !breach.admitted) {
          const interfaceName = this.interfaceOf(gatewayId);
          this.lastTransition = {
            gatewayId,
            previousSourceId: existing.previousSourceId,
            ...(interfaceName ? { interfaceName } : {}),
            ...(existing.routePlan ? { routePlan: existing.routePlan } : {}),
            ...(existing.underlayPlan ? { underlayPlan: existing.underlayPlan } : {}),
          };
          await this.revertOlder(gatewayId, gatewayId);
          const removed = interfaceName
            ? await this.options.tunnelRemoved?.(interfaceName).catch(() => false)
            : undefined;
          this.lastEnforcement = {
            gatewayId,
            at: nowIso(),
            code: breach.code,
            reason: breach.reason,
            tunnelRemoved: removed,
            released: true,
          };
          throw new Error(
            `Gateway ${gatewayId} was released: capacity ended (${breach.code}): ${breach.reason}`,
          );
        }
        const stillVerified =
          (await tunnelPlane.verify(existing.tunnelId).catch(() => false)) &&
          (await this.usesTunnel(gatewayId));
        if (stillVerified) {
          const outcome = await verifyDestination(destination, this.runtimeContext(context));
          if (outcome.status === 'reachable') {
            return this.receipt(gatewayId, existing, outcome);
          }
        }
        // If reuse failed, rollback the existing application (releases capacity once)
        await this.revertOlder(gatewayId, gatewayId);
      }
      // Fail closed on capacity evidence before anything is reverted, reserved or changed.
      const admission = this.admission(gateway);
      if (admission && !admission.admitted)
        throw new Error(
          `Gateway ${gatewayId} cannot be established: capacity admission refused (${admission.code}): ${admission.reason}`,
        );
      // There is one managed tunnel: another established gateway is reverted before this one
      // is built, and a failed revert stops here rather than stacking a second change on it.
      for (const otherId of [...this.applications.keys()]) {
        if (otherId === gatewayId) continue;
        await this.revertOlder(otherId, gatewayId);
      }
      // A tunnel this attempt did not create is never built over, and so never torn down by it.
      if (tunnelPlane.managedTunnel !== undefined)
        throw new Error(
          `Gateway ${gatewayId} cannot be established: another tunnel is still managed`,
        );

      // Read-only, and before anything is reserved or changed.
      let underlayPlan: RoutePlan | undefined;
      try {
        underlayPlan = await this.buildUnderlayPlan(gateway);
      } catch (error) {
        this.failedAt.set(gatewayId, Date.now());
        throw error;
      }

      // Reserve capacity via fleet manager - returns a fleet record with allocation details
      let capacityRecord: GatewayFleetRecord;
      try {
        capacityRecord = fleetManager.reserveCapacity(gatewayId, 1);
      } catch (error) {
        const cause: Error = error instanceof Error ? error : new Error(String(error));
        throw new Error(`Gateway ${gatewayId} cannot be established: capacity reservation failed`, {
          cause,
        });
      }
      if (!capacityRecord || !capacityRecord.gateway) {
        throw new Error(`Gateway ${gatewayId} cannot be established: capacity reservation failed`);
      }
      // Generate a unique allocation ID for this reservation
      const allocationId = `${gatewayId}-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;

      const previousSourceId = this.connectivity.getActiveSource()?.sourceId;
      const configuration = this.buildTunnelConfiguration(gateway, declaration);

      let tunnelId: string | undefined;
      let routePlan: RoutePlan | undefined;
      let underlayApplied: RoutePlan | undefined;
      let sourceSwitched = false;
      let connectAttempted = false;
      const interfaceName = declaration.interfaceName;
      const record: Omit<GatewayTransactionRecord, 'updatedAt' | 'routePlan'> = {
        schemaVersion: 1,
        state: 'establishing',
        gatewayId,
        interfaceName: interfaceName ?? '',
        destination: this.destinationKey(destination),
        ...(underlayPlan ? { underlayPlan } : {}),
        ...(previousSourceId === undefined ? {} : { previousSourceId }),
      };
      this.lastTransition = {
        gatewayId,
        previousSourceId,
        ...(interfaceName ? { interfaceName } : {}),
      };

      try {
        if (!destination) {
          throw new Error(
            `Gateway ${gatewayId} cannot be established: no external destination is configured to verify`,
          );
        }
        if (!verifyDestination) {
          throw new Error(
            `Gateway ${gatewayId} cannot be established: no destination verifier is configured`,
          );
        }
        if (!routing) {
          throw new Error(
            `Gateway ${gatewayId} cannot be established: no routing engine is configured`,
          );
        }

        // Recorded before the first mutation, so a crash from here on is recoverable.
        this.options.transactionStore?.write({ ...record, updatedAt: nowIso() });
        if (underlayPlan) {
          this.lastTransition.underlayPlan = underlayPlan;
          const pinned = await routing.applyPlan(underlayPlan);
          underlayApplied = pinned;
          if (pinned.verification.status !== 'succeeded')
            throw new Error(
              `the endpoint of gateway ${gatewayId} could not be routed through its source`,
            );
        }
        connectAttempted = true;
        const providerId = this.options.tunnelProviderFor?.(gatewayId);
        const connection = await tunnelPlane.connect({
          configuration,
          ...(providerId !== undefined ? { providerId } : {}),
        });
        tunnelId = connection.tunnelId;

        const tunnelHealthy = await tunnelPlane.verify(tunnelId);
        if (!tunnelHealthy)
          throw new Error(
            `tunnel ${tunnelId} did not pass its protocol health check after connecting`,
          );

        // A real counter baseline before any traffic is routed; an unmeterable tunnel is compensated.
        await this.beginUsage(gatewayId, allocationId, interfaceName ?? '');

        const plan = this.buildTunnelRoutePlan(gateway, declaration, tunnelId, destination);
        this.options.transactionStore?.write({ ...record, routePlan: plan, updatedAt: nowIso() });
        this.lastTransition.routePlan = plan;
        const applied = await routing.applyPlan(plan);
        routePlan = applied;
        if (applied.verification.status !== 'succeeded')
          throw new Error(
            `route through gateway ${gatewayId} was not verified (status: ${applied.verification.status})`,
          );

        const outcome = await verifyDestination(destination, this.runtimeContext(context));
        if (outcome.status !== 'reachable')
          throw new Error(
            `external destination ${destination.value} was not reached through gateway ${gatewayId}: ` +
              `${outcome.reason ?? outcome.status}`,
          );

        if (previousSourceId !== underlaySourceId) {
          await this.connectivity.switchSource(underlaySourceId);
          sourceSwitched = true;
        }

        const application: GatewayApplication = {
          gatewayId,
          tunnelId,
          routePlan,
          ...(underlayApplied ? { underlayPlan: underlayApplied } : {}),
          previousSourceId,
          ...(interfaceName ? { interfaceName } : {}),
          underlaySourceId,
          signature: gatewaySignature(gateway),
          destination,
          verifiedAt: nowIso(),
          allocationId,
          establishedHere: true,
        };
        this.applications.set(gatewayId, application);
        this.failedAt.delete(gatewayId);
        this.recordVerification(gatewayId, outcome);
        // Not confirmed here: the caller commits only after its own verification passed.
        return this.receipt(gatewayId, application, outcome);
      } catch (error) {
        const compensationResult = await this.compensate({
          gatewayId,
          previousSourceId,
          sourceSwitched,
          tunnelId,
          routePlan,
          underlayPlan: underlayApplied,
          allocationId,
          teardownTunnel: connectAttempted,
        });
        this.failedAt.set(gatewayId, Date.now());
        if (compensationResult.errors.length === 0) this.options.transactionStore?.clear();
        this.closeUsage(gatewayId);
        this.recordVerification(gatewayId, {
          status: 'failed',
          reason: error instanceof Error ? error.message : 'gateway establishment failed',
        });
        const originalError =
          error instanceof Error ? error : new Error('gateway establishment failed');
        throw new GatewayEstablishmentError(originalError, compensationResult);
      }
    });
  }

  private runtimeContext(context?: RuntimeContext): RuntimeContext {
    return context ?? ({ mode: 'live' } as RuntimeContext);
  }

  private receipt(
    gatewayId: string,
    application: GatewayApplication,
    outcome: CanonicalDestinationOutcome,
  ): CanonicalGatewayApplyResult {
    return {
      gatewayId,
      previousSourceId: application.previousSourceId,
      egressVerified: outcome.status === 'reachable',
      ...(application.tunnelId ? { tunnelId: application.tunnelId } : {}),
      ...(application.routePlan ? { routePlanId: application.routePlan.id } : {}),
      ...(application.destination ? { destination: application.destination.value } : {}),
      ...(outcome.latencyMs === undefined ? {} : { latencyMs: outcome.latencyMs }),
      ...(outcome.throughputBps === undefined ? {} : { throughputBps: outcome.throughputBps }),
      ...(outcome.service ? { service: outcome.service } : {}),
    };
  }

  private buildTunnelConfiguration(
    gateway: GatewayMetadata,
    declaration: GatewayTunnelDeclaration,
  ): TunnelConfiguration {
    const addressFamily = gateway.endpoint.family === 'dual' ? 'dual' : gateway.endpoint.family;
    const protocol = toTunnelProtocol(declaration.protocol);
    const capabilities: TunnelCapability[] = [
      'authentication',
      'reconnect',
      'healthCheck',
      'systemWide',
      ...(addressFamily === 'ipv4' || addressFamily === 'dual' ? (['ipv4'] as const) : []),
      ...(addressFamily === 'ipv6' || addressFamily === 'dual' ? (['ipv6'] as const) : []),
      ...(declaration.routingMode === 'fullTunnel'
        ? (['fullTunnel'] as const)
        : (['splitRouting'] as const)),
    ];
    const keepaliveSeconds = declaration.keepaliveSeconds ?? 25;
    // The canonical tunnel contract requires a keepalive interval of at least 10s and a timeout
    // below the interval. The declaration is clamped to that contract instead of producing a
    // configuration the tunnel provider would reject.
    const keepaliveIntervalMs = Math.max(10_000, keepaliveSeconds * 1_000);
    const configuration: TunnelConfiguration = {
      endpoint: {
        host: gateway.endpoint.host,
        port: gateway.endpoint.port,
        protocol,
        addressFamily,
        metadata: { source: 'gateway-selection', gatewayId: gateway.id },
      },
      routingMode: declaration.routingMode,
      scope: 'system',
      dnsMode: 'resolverDecision',
      authentication: { type: 'key', credentialRef: declaration.credentialRef },
      credentialRef: declaration.credentialRef,
      securityProfile: 'strict',
      capabilities,
      keepalive: {
        enabled: keepaliveSeconds > 0,
        intervalMs: keepaliveIntervalMs,
        timeoutMs: Math.min(5_000, keepaliveIntervalMs - 1_000),
      },
      mtu: { validationStatus: 'unknown' },
      timeoutMs: 30_000,
      retryLimit: 1,
      metadata: { gatewayId: gateway.id },
    };
    if (declaration.routingMode === 'splitTunnel') {
      return {
        ...configuration,
        splitTunnel: {
          includedDestinations: [...(declaration.allowedDestinations ?? [])],
          excludedDestinations: [...(declaration.excludedDestinations ?? [])],
          precedence: 'include',
        },
      };
    }
    return configuration;
  }

  private buildTunnelRoutePlan(
    gateway: GatewayMetadata,
    declaration: GatewayTunnelDeclaration,
    tunnelId: string,
    destination: RoutingDestination,
  ): RoutePlan {
    const interfaceName = declaration.interfaceName;
    if (!interfaceName)
      throw new Error(
        `gateway ${gateway.id} does not declare a tunnel interface; the route cannot be installed`,
      );

    // For fullTunnel, install default routes for all supported address families
    // For splitTunnel, install specific destination routes
    const routeId = `gateway-route:${gateway.id}:${tunnelId}`;
    const pathId = `gateway-path:${gateway.id}:${tunnelId}`;

    // Determine target routes based on routing mode and address families
    const addressFamilies = gateway.capabilities.addressFamilies;
    const routes: Route[] = [];

    if (declaration.routingMode === 'fullTunnel') {
      // Install default routes for each supported address family
      for (const family of addressFamilies) {
        if (family === 'ipv4' || family === 'dual') {
          routes.push({
            id: `${routeId}-ipv4`,
            destination: 'default',
            prefix: 0,
            interfaceName,
            protocol: 'static',
            metric: 10,
            table: { id: 'main', kind: 'main', name: 'main' },
            family: 'ipv4',
            scope: 'global',
            state: 'active',
            priority: 10,
            capabilities: ['encrypted'],
            metadata: { gatewayId: gateway.id, tunnelId, interfaceName },
          });
        }
        if (family === 'ipv6' || family === 'dual') {
          routes.push({
            id: `${routeId}-ipv6`,
            destination: 'default',
            prefix: 0,
            interfaceName,
            protocol: 'static',
            metric: 10,
            table: { id: 'main', kind: 'main', name: 'main' },
            family: 'ipv6',
            scope: 'global',
            state: 'active',
            priority: 10,
            capabilities: ['encrypted'],
            metadata: { gatewayId: gateway.id, tunnelId, interfaceName },
          });
        }
      }
    } else {
      // Split tunnel: use the specific destination
      const family = destination.family === 'ipv6' ? 'ipv6' : 'ipv4';
      const prefix = family === 'ipv6' ? 128 : 32;
      const target = destination.kind === 'default' ? 'default' : `${destination.value}/${prefix}`;
      routes.push({
        id: routeId,
        destination: target,
        prefix,
        interfaceName,
        protocol: 'static',
        metric: 10,
        table: { id: 'main', kind: 'main', name: 'main' },
        family,
        scope: 'global',
        state: 'active',
        priority: 10,
        capabilities: ['encrypted'],
        metadata: { gatewayId: gateway.id, tunnelId, interfaceName },
      });
    }

    return {
      id: `gateway-plan:${gateway.id}:${Date.now()}`,
      destination,
      candidatePaths: [],
      selectedPath: {
        id: pathId,
        type: 'tunnel',
        hops: [gateway.endpoint.host],
        route: routes[0] ?? {
          id: `${routeId}-default`,
          destination: 'default',
          prefix: 0,
          interfaceName,
          protocol: 'static',
          metric: 10,
          table: { id: 'main', kind: 'main', name: 'main' },
          family: 'ipv4' as const,
          scope: 'global' as const,
          state: 'active' as const,
          priority: 10,
          capabilities: ['encrypted'],
          metadata: { gatewayId: gateway.id, tunnelId, interfaceName },
        },
        capabilities: ['encrypted'],
        state: 'active',
        metadata: { gatewayId: gateway.id, tunnelId, interfaceName, allRoutes: routes },
      },
      reason:
        declaration.routingMode === 'fullTunnel'
          ? `install default routes for ${addressFamilies.join(', ')} through the tunnel of gateway ${gateway.id}`
          : `route ${destination.value} through the tunnel of gateway ${gateway.id}`,
      policy: [],
      actions: routes.map((route) => ({
        type: 'apply-route',
        capability: 'network.route',
        input: {
          interfaceName,
          target: route.destination,
          gatewayId: gateway.id,
          tunnelId,
          family: route.family,
        },
        description: `install the route to ${route.destination} through ${interfaceName} (${route.family})`,
      })),
      verification: {
        required: true,
        timeoutMs: 5_000,
        strategy: 'provider',
        status: 'pending',
      },
      explanation: {
        matchedRouteIds: routes.map((r) => r.id),
        eligibleCandidateIds: [pathId],
        rejected: [],
        policy: [],
        scores: {},
        selectedCandidateId: pathId,
        reason: `the tunnel interface ${interfaceName} of gateway ${gateway.id} carries the traffic`,
        precedence: [pathId],
      },
      dryRun: false,
      createdAt: new Date().toISOString(),
    };
  }

  /**
   * Compensates a failed establishment: the source switch is reverted, the route is rolled back
   * and the tunnel is torn down. Compensation never hides the original failure.
   * Attempts every cleanup operation even if another cleanup step fails.
   */
  private async compensate(state: {
    gatewayId: string;
    previousSourceId: string | undefined;
    sourceSwitched: boolean;
    tunnelId: string | undefined;
    routePlan: RoutePlan | undefined;
    underlayPlan: RoutePlan | undefined;
    allocationId?: string;
    teardownTunnel: boolean;
  }): Promise<CompensationResult> {
    const errors: Error[] = [];

    // Release capacity first - we reserved it at the start
    let capacityReleased = false;
    const fleetManager = this.options.fleetManager;
    if (fleetManager && state.allocationId) {
      try {
        const releaseRecord = fleetManager.releaseCapacity(state.gatewayId, 1);
        capacityReleased = releaseRecord !== undefined;
      } catch (error) {
        errors.push(error instanceof Error ? error : new Error('capacity release failed'));
      }
    }

    // Restore previous source if we switched
    let sourceRestored = false;
    if (state.sourceSwitched && state.previousSourceId !== undefined) {
      try {
        await this.connectivity.switchSource(state.previousSourceId);
        sourceRestored = true;
      } catch (error) {
        errors.push(error instanceof Error ? error : new Error('source restoration failed'));
      }
    }

    // Rollback route plan
    let routeRolledBack = false;
    if (state.routePlan) {
      try {
        const rolledBack = await this.options.routing?.rollbackPlan(state.routePlan);
        routeRolledBack = rolledBack === true;
        if (!routeRolledBack) {
          errors.push(new Error('route rollback returned false'));
        }
      } catch (error) {
        errors.push(error instanceof Error ? error : new Error('route rollback failed'));
      }
    }

    // Teardown the tunnel - always attempt rollback as the tunnel control plane may have
    // registered a tunnel before the connection failed
    let tunnelTornDown = false;
    if (state.teardownTunnel) {
      try {
        const tunnelRolledBack = await this.options.tunnelControlPlane?.rollback();
        tunnelTornDown = tunnelRolledBack === true;
        if (!tunnelTornDown) {
          errors.push(new Error('tunnel teardown returned false'));
        }
      } catch (error) {
        errors.push(error instanceof Error ? error : new Error('tunnel teardown failed'));
      }
    }

    if (state.underlayPlan) {
      try {
        if (!(await this.removeUnderlay(state.underlayPlan)))
          errors.push(new Error('endpoint route removal returned false'));
      } catch (error) {
        errors.push(error instanceof Error ? error : new Error('endpoint route removal failed'));
      }
    }

    // Preserve application state if compensation was incomplete
    const applicationStatePreserved = !(
      capacityReleased &&
      sourceRestored &&
      routeRolledBack &&
      tunnelTornDown
    );
    if (!applicationStatePreserved) {
      this.applications.delete(state.gatewayId);
    }

    return {
      gatewayId: state.gatewayId,
      capacityReleased,
      sourceRestored,
      routeRolledBack,
      tunnelTornDown,
      errors,
      applicationStatePreserved,
    };
  }

  /**
   * Internal rollback without lock acquisition - for use when the lock is already held.
   * Returns the compensation result for error handling.
   */
  private async _rollback(
    gatewayId: string,
    { keepRecord = false }: { keepRecord?: boolean } = {},
  ): Promise<CompensationResult> {
    const application = this.applications.get(gatewayId);
    if (!application) {
      return {
        gatewayId,
        capacityReleased: true,
        sourceRestored: true,
        routeRolledBack: true,
        tunnelTornDown: true,
        errors: [],
        applicationStatePreserved: false,
      };
    }

    let ok = true;
    const errors: Error[] = [];

    // The interface is about to disappear: account its last real bytes first.
    await this.sampleUsage(gatewayId);

    // Release capacity via fleet manager
    const fleetManager = this.options.fleetManager;
    if (fleetManager && application.allocationId && !application.capacityReleased) {
      try {
        const releaseRecord = fleetManager.releaseCapacity(gatewayId, 1);
        if (!releaseRecord) {
          ok = false;
          errors.push(new Error('capacity release returned false'));
        } else application.capacityReleased = true;
      } catch (error) {
        ok = false;
        errors.push(error instanceof Error ? error : new Error('capacity release failed'));
      }
    }

    // Restore previous source (or "no source selected" when there was none). The
    // establishment switched to the gateway's underlay source, which is the gateway
    // id itself in the legacy composition.
    const registered = this.registry.get(gatewayId);
    // What this establishment actually switched to, not what the registry says now: a record
    // updated since must not move the restored source.
    const underlaySourceId =
      application.underlaySourceId ??
      (registered ? this.underlaySourceIdOf(registered) : gatewayId);
    if (application.previousSourceId !== underlaySourceId) {
      try {
        if (application.previousSourceId !== undefined)
          await this.connectivity.switchSource(application.previousSourceId);
        else await this.connectivity.releaseSource?.(underlaySourceId);
      } catch (error) {
        ok = false;
        errors.push(error instanceof Error ? error : new Error('source restoration failed'));
      }
    }

    // Rollback route plan
    if (application.routePlan) {
      try {
        const rolledBack = await this.options.routing?.rollbackPlan(application.routePlan);
        if (rolledBack !== true) {
          ok = false;
          errors.push(new Error('route rollback returned false'));
        }
      } catch (error) {
        ok = false;
        errors.push(error instanceof Error ? error : new Error('route rollback failed'));
      }
    }

    // Teardown tunnel
    try {
      const tunnelRolledBack = await this.options.tunnelControlPlane?.rollback();
      if (tunnelRolledBack !== true) {
        ok = false;
        errors.push(new Error('tunnel teardown returned false'));
      }
    } catch (error) {
      ok = false;
      errors.push(error instanceof Error ? error : new Error('tunnel teardown failed'));
    }

    if (application.underlayPlan) {
      try {
        if (!(await this.removeUnderlay(application.underlayPlan))) {
          ok = false;
          errors.push(new Error('endpoint route removal returned false'));
        }
      } catch (error) {
        ok = false;
        errors.push(error instanceof Error ? error : new Error('endpoint route removal failed'));
      }
    }

    // Only delete application state if rollback was complete
    const applicationStatePreserved = !ok;
    if (!applicationStatePreserved) {
      this.applications.delete(gatewayId);
      this.closeUsage(gatewayId);
      if (!keepRecord) this.options.transactionStore?.clear();
    }

    return {
      gatewayId,
      capacityReleased: true, // We attempted release
      sourceRestored: application.previousSourceId !== undefined,
      routeRolledBack: application.routePlan !== undefined,
      tunnelTornDown: true,
      errors,
      applicationStatePreserved,
    };
  }

  /**
   * Public rollback with lock acquisition.
   */
  async rollback(gatewayId: string): Promise<boolean> {
    return this.withLock(async () => {
      const application = this.applications.get(gatewayId);
      if (application) {
        this.lastTransition = {
          gatewayId,
          previousSourceId: application.previousSourceId,
          ...(application.interfaceName ?? this.interfaceOf(gatewayId)
            ? { interfaceName: (application.interfaceName ?? this.interfaceOf(gatewayId))! }
            : {}),
          ...(application.routePlan ? { routePlan: application.routePlan } : {}),
          ...(application.underlayPlan ? { underlayPlan: application.underlayPlan } : {}),
        };
      }
      const result = await this._rollback(gatewayId);
      return result.errors.length === 0;
    });
  }

  private interfaceOf(gatewayId: string): string | undefined {
    return this.registry.get(gatewayId)?.tunnel?.interfaceName;
  }

  /**
   * Feeds a periodic observation of the configured destination into status. It only counts for a
   * committed gateway, whose route is what that observation travelled over.
   */
  recordDestinationObservation(outcome: CanonicalDestinationOutcome): void {
    const [application] = [...this.applications.values()];
    if (application?.committed) this.recordVerification(application.gatewayId, outcome);
  }

  private recordVerification(gatewayId: string, outcome: CanonicalDestinationOutcome): void {
    this.lastVerification = {
      gatewayId,
      reachable: outcome.status === 'reachable',
      checkedAt: nowIso(),
      ...(outcome.reason ? { reason: outcome.reason } : {}),
      ...(outcome.throughputBps === undefined ? {} : { throughputBps: outcome.throughputBps }),
    };
  }

  /** Re-proves an established gateway: healthy tunnel and destination reached right now. */
  async verify(gatewayId: string, context?: RuntimeContext): Promise<boolean> {
    return this.withLock(() => this.verifyUnlocked(gatewayId, context));
  }

  private async verifyUnlocked(gatewayId: string, context?: RuntimeContext): Promise<boolean> {
    const application = this.applications.get(gatewayId);
    const { tunnelControlPlane, verifyDestination, destination } = this.options;
    if (!application || !tunnelControlPlane || !verifyDestination || !destination) return false;
    const healthy = await tunnelControlPlane.verify(application.tunnelId).catch(() => false);
    let outcome: CanonicalDestinationOutcome;
    if (!healthy) outcome = { status: 'failed', reason: 'tunnel handshake is not healthy' };
    else if (!(await this.usesTunnel(gatewayId)))
      outcome = { status: 'failed', reason: 'the destination is not routed through the tunnel' };
    else if (!(await this.usesOwnUplink(gatewayId)))
      outcome = { status: 'failed', reason: LEFT_UPLINK };
    else
      outcome = await verifyDestination(destination, this.runtimeContext(context)).catch(() => ({
        status: 'failed' as const,
        reason: 'destination verifier failed',
      }));
    this.recordVerification(gatewayId, outcome);
    return outcome.status === 'reachable';
  }

  /**
   * The tunnel's own packets must leave through the gateway's source. When its link goes down the
   * kernel moves them to another uplink by itself, and the destination stays reachable.
   */
  private async usesOwnUplink(gatewayId: string): Promise<boolean> {
    const { underlay } = this.options;
    if (!underlay) return true;
    const host = this.registry.get(gatewayId)?.endpoint.host;
    if (!host) return false;
    try {
      const registered = this.registry.get(gatewayId);
      const path = await underlay.path(
        registered ? this.underlaySourceIdOf(registered) : gatewayId,
        host,
      );
      return (
        path !== undefined && (await underlay.routeInterface(path.address)) === path.interfaceName
      );
    } catch {
      return false;
    }
  }

  /**
   * A periodic observation of the destination, qualified by the path it took: for a committed
   * gateway whose tunnel has left its uplink, a reachable destination is not that gateway's.
   */
  async observeDestination(
    outcome: CanonicalDestinationOutcome,
  ): Promise<CanonicalDestinationOutcome> {
    const [application] = [...this.applications.values()];
    const qualified: CanonicalDestinationOutcome =
      application?.committed &&
      outcome.status === 'reachable' &&
      !(await this.usesOwnUplink(application.gatewayId))
        ? { status: 'failed', reason: LEFT_UPLINK }
        : outcome;
    this.recordDestinationObservation(qualified);
    return qualified;
  }

  /** A reachable destination proves nothing about a tunnel its packets do not use. */
  private async usesTunnel(gatewayId: string): Promise<boolean> {
    const { routeUsesInterface, destination } = this.options;
    if (!routeUsesInterface || !destination) return true;
    const interfaceName = this.interfaceOf(gatewayId);
    if (!interfaceName) return false;
    return routeUsesInterface(destination, interfaceName).catch(() => false);
  }

  private destinationKey(destination: RoutingDestination): string {
    return `${destination.value}:${destination.port ?? ''}`;
  }

  /** Refuses to write over a record that no in-memory establishment accounts for. */
  private assertReconciled(): void {
    const record = this.options.transactionStore?.read();
    if (record && !this.applications.has(record.gatewayId))
      throw new Error(
        `an unreconciled gateway record for ${record.gatewayId} exists; nothing was changed` +
          (this.unreconciled ? ` (${this.unreconciled.reason})` : ''),
      );
  }

  private async revertOlder(olderId: string, forId: string): Promise<void> {
    const application = this.applications.get(olderId);
    const result = await this._rollback(olderId);
    if (result.errors.length === 0) return;
    this.lastTransition = {
      gatewayId: forId,
      previousSourceId: application?.previousSourceId,
      revertFailed: true,
    };
    throw new Error(
      `Gateway ${forId} cannot be established: gateway ${olderId} could not be reverted`,
    );
  }

  /** The committed or applied gateway this process established itself, if any. */
  establishedGatewayId(): string | undefined {
    return [...this.applications.values()].find((a) => a.establishedHere)?.gatewayId;
  }

  /** Confirms a verified establishment: the route and the gateway survive a restart. */
  async commit(gatewayId: string): Promise<void> {
    return this.withLock(async () => {
      const application = this.applications.get(gatewayId);
      if (!application?.routePlan)
        throw new Error(`Gateway ${gatewayId} has no verified establishment to commit`);
      if ((await this.options.routing?.confirmPlan?.(application.routePlan)) === false)
        throw new Error(`Gateway ${gatewayId} route could not be confirmed`);
      if (
        application.underlayPlan &&
        (await this.options.routing?.confirmPlan?.(application.underlayPlan)) === false
      )
        throw new Error(`Gateway ${gatewayId} endpoint route could not be confirmed`);
      this.options.transactionStore?.write({
        schemaVersion: 1,
        state: 'committed',
        gatewayId,
        interfaceName: this.interfaceOf(gatewayId) ?? '',
        routePlan: application.routePlan,
        ...(application.underlayPlan ? { underlayPlan: application.underlayPlan } : {}),
        ...(application.destination
          ? { destination: this.destinationKey(application.destination) }
          : {}),
        ...(application.previousSourceId === undefined
          ? {}
          : { previousSourceId: application.previousSourceId }),
        updatedAt: nowIso(),
      });
      application.committed = true;
    });
  }

  /**
   * Proves from observed state that the latest establishment of a gateway left nothing behind:
   * no managed tunnel, no interface, no route through it and no switched source.
   */
  async verifyRollback(gatewayId: string): Promise<boolean> {
    if (this.applications.has(gatewayId)) return false;
    const transition = this.lastTransition;
    if (transition?.revertFailed) return false;
    // Nothing of this gateway was ever mutated.
    if (transition?.gatewayId !== gatewayId) return true;
    if (this.options.tunnelControlPlane?.managedTunnel !== undefined) return false;
    if (
      transition.interfaceName &&
      this.options.tunnelRemoved &&
      !(await this.options.tunnelRemoved(transition.interfaceName).catch(() => false))
    )
      return false;
    if (transition.routePlan) {
      const proven = await this.options.routing?.verifyRollback?.(transition.routePlan);
      if (proven !== true) return false;
    }
    if (transition.underlayPlan) {
      const proven = await this.options.routing?.verifyRollback?.(transition.underlayPlan);
      if (proven !== true) return false;
    }
    const active = this.connectivity.getActiveSource()?.sourceId;
    const registered = this.registry.get(gatewayId);
    const underlaySourceId = registered ? this.underlaySourceIdOf(registered) : gatewayId;
    return transition.previousSourceId === underlaySourceId || active !== underlaySourceId;
  }

  /** The route plans of a committed establishment, which route recovery must keep. */
  committedRoutePlanIds(): readonly string[] {
    const record = this.options.transactionStore?.read();
    // A revert still needs the route snapshots to finish.
    if (record?.state !== 'committed' && record?.state !== 'reverting') return [];
    return [record.routePlan?.id, record.underlayPlan?.id].filter(isDefined);
  }

  /**
   * Reconciles the durable record after a restart. A committed gateway that still matches the
   * configuration is adopted and kept; an unfinished or no longer authorized one is reverted.
   * Host state is only changed when `allowMutation` is set.
   */
  async recover(options: GatewayRecoverOptions): Promise<GatewayRecoveryReport> {
    this.recoveryOptions = options;
    return this.withLock(() => this.recoverUnlocked(options));
  }

  /** Retries a recovery that could not finish, for example before the uplink had an address. */
  async reconcilePending(): Promise<void> {
    const options = this.recoveryOptions;
    if (!options) return;
    await this.withLock(async () => {
      if (!this.unreconciled) return;
      await this.recoverUnlocked(options);
    });
  }

  private async recoverUnlocked(options: GatewayRecoverOptions): Promise<GatewayRecoveryReport> {
    const report = await this.reconcileRecord(options);
    this.unreconciled =
      report.outcome === 'failed' || report.outcome === 'pending'
        ? {
            ...(report.gatewayId ? { gatewayId: report.gatewayId } : {}),
            reason: report.reason ?? report.outcome,
          }
        : undefined;
    return report;
  }

  /** Why a committed record must not be adopted under the current configuration. */
  private configurationMismatch(record: GatewayTransactionRecord): string | undefined {
    const registered = this.registry.get(record.gatewayId);
    const allowed = this.trustedGatewayIdList();
    if (
      registered
        ? registered.trust !== 'trusted'
        : allowed && !this.options.attestations && !allowed.includes(record.gatewayId)
    )
      return 'the gateway is no longer trusted';
    const { destination } = this.options;
    if (
      record.destination &&
      destination &&
      record.destination !== this.destinationKey(destination)
    )
      return 'the verified destination changed';
    const interfaceName = registered?.tunnel?.interfaceName;
    if (interfaceName && interfaceName !== record.interfaceName)
      return 'the tunnel interface changed';
    return undefined;
  }

  private async reconcileRecord(options: GatewayRecoverOptions): Promise<GatewayRecoveryReport> {
    let record: GatewayTransactionRecord | undefined;
    try {
      record = this.options.transactionStore?.read();
    } catch (error) {
      return {
        outcome: 'failed',
        reason: error instanceof Error ? error.message : 'gateway record is unreadable',
      };
    }
    if (!record) return { outcome: 'none' };
    const { gatewayId, routePlan, underlayPlan, previousSourceId } = record;
    const gone = async () =>
      (await this.options.tunnelRemoved?.(record.interfaceName).catch(() => false)) === true;
    const removeRoute = async (): Promise<boolean> => {
      if (!routePlan) return true;
      if ((await this.options.routing?.rollbackPlan(routePlan)) === true) return true;
      return (await this.options.routing?.verifyRollback?.(routePlan)) === true;
    };
    const revert = async (
      outcome: 'reverted' | 'discarded-stale',
      why?: string,
    ): Promise<GatewayRecoveryReport> => {
      if (!options.allowMutation)
        return {
          outcome: 'pending',
          gatewayId,
          reason: `${why ? `${why}; ` : ''}reverting requires live mutation authority; nothing was changed`,
        };
      const routeRemoved = await removeRoute();
      if (!(await gone())) await options.discardOrphan?.();
      const underlayRemoved = !underlayPlan || (await this.removeUnderlay(underlayPlan));
      if (!(await gone()) || !routeRemoved || !underlayRemoved)
        return { outcome: 'failed', gatewayId, reason: 'leftover state could not be removed' };
      this.options.transactionStore?.clear();
      return { outcome, gatewayId, ...(why ? { reason: why } : {}) };
    };
    try {
      if (record.state === 'establishing') return await revert('reverted');
      if (record.state === 'held')
        return { outcome: 'held', gatewayId, reason: this.holdReason(record) };
      if (record.state === 'reverting') {
        // The operator asked for this; it is finished, never adopted.
        if (!options.allowMutation)
          return {
            outcome: 'pending',
            gatewayId,
            reason:
              'finishing the operator revert requires live mutation authority; nothing was changed',
          };
        const { remaining } = await this.revertRecorded(record);
        return remaining.length
          ? {
              outcome: 'failed',
              gatewayId,
              reason: `operator revert incomplete: ${remaining.join('; ')}`,
            }
          : { outcome: 'reverted', gatewayId, reason: 'completed an interrupted operator revert' };
      }
      if (await gone()) return await revert('discarded-stale');
      await this.synchronizeUnlocked();
      const mismatch = this.configurationMismatch(record);
      if (mismatch) return await revert('reverted', mismatch);
      if (!options.adopt)
        return { outcome: 'pending', gatewayId, reason: 'the tunnel cannot be adopted' };
      // Everything that can fail without the tunnel is done before the tunnel is adopted.
      if (!this.registry.get(gatewayId))
        return {
          outcome: 'failed',
          gatewayId,
          reason: 'no registered gateway for the committed record; nothing was changed',
        };
      this.options.fleetManager?.reserveCapacity(gatewayId, 1);
      let tunnelId: string;
      try {
        ({ tunnelId } = await options.adopt(gatewayId));
      } catch (error) {
        this.options.fleetManager?.releaseCapacity(gatewayId, 1);
        throw error;
      }
      const adopted = this.registry.get(gatewayId)!;
      this.applications.set(gatewayId, {
        gatewayId,
        tunnelId,
        ...(routePlan ? { routePlan } : {}),
        ...(underlayPlan ? { underlayPlan } : {}),
        previousSourceId,
        ...(record.interfaceName ? { interfaceName: record.interfaceName } : {}),
        underlaySourceId: this.underlaySourceIdOf(adopted),
        signature: gatewaySignature(adopted),
        destination: this.options.destination,
        verifiedAt: record.updatedAt,
        allocationId: `${gatewayId}-recovered`,
        committed: true,
      });
      await this.resumeUsage(
        gatewayId,
        record.interfaceName,
        `${gatewayId}-recovered-${Date.now()}`,
      );
      this.selectedGatewayId = gatewayId;
      const recovered = this.registry.get(gatewayId);
      await this.connectivity
        .switchSource(recovered ? this.underlaySourceIdOf(recovered) : gatewayId)
        .catch(() => undefined);
      const operational = await this.verifyUnlocked(gatewayId);
      return { outcome: 'restored', gatewayId, operational };
    } catch (error) {
      return {
        outcome: 'failed',
        gatewayId,
        reason: error instanceof Error ? error.message : 'gateway recovery failed',
      };
    }
  }

  private heldRecord(): GatewayTransactionRecord | undefined {
    try {
      const record = this.options.transactionStore?.read();
      return record?.state === 'held' || record?.state === 'reverting' ? record : undefined;
    } catch {
      // An unreadable record is refused by assertReconciled.
      return undefined;
    }
  }

  private holdReason(record: GatewayTransactionRecord): string {
    return record.state === 'held'
      ? `gateway selection is held by the operator after reverting ${record.gatewayId}; resume it to establish a gateway again`
      : `an operator revert of ${record.gatewayId} is not complete; repeat the revert`;
  }

  private async inspectInterface(): Promise<'absent' | 'owned' | 'foreign' | 'unknown'> {
    try {
      return (await this.options.tunnelControlPlane?.inspectInterface?.()) ?? 'unknown';
    } catch {
      return 'unknown';
    }
  }

  private routePlansOf(record: GatewayTransactionRecord) {
    return [
      ...(record.routePlan ? [{ role: 'tunnel' as const, plan: record.routePlan }] : []),
      ...(record.underlayPlan ? [{ role: 'endpoint' as const, plan: record.underlayPlan }] : []),
    ];
  }

  private async routeRemoved(plan: RoutePlan): Promise<boolean> {
    return (await this.options.routing?.verifyRollback?.(plan).catch(() => false)) === true;
  }

  /** What of a recorded gateway is still observed, or cannot be proven absent. */
  private async remainingOf(record: GatewayTransactionRecord): Promise<string[]> {
    const remaining: string[] = [];
    if (this.options.tunnelControlPlane?.managedTunnel !== undefined)
      remaining.push('the tunnel is still managed by the daemon');
    const gone = await this.options.tunnelRemoved?.(record.interfaceName).catch(() => false);
    if (gone !== true)
      remaining.push(`interface ${record.interfaceName} still exists or could not be observed`);
    for (const { role, plan } of this.routePlansOf(record))
      if (!(await this.routeRemoved(plan)))
        remaining.push(`${role} route to ${plan.destination.value} is still present or unproven`);
    return remaining;
  }

  async checkRevert(gatewayId: string, revision?: string): Promise<GatewayRevertCheck> {
    const refused = (code: GatewayRevertRefusal, reason: string): GatewayRevertCheck => ({
      state: 'refused',
      code,
      reason,
    });
    const store = this.options.transactionStore;
    if (!this.configured || !store)
      return refused('not-configured', 'gateway selection with durable state is not configured');
    let record: GatewayTransactionRecord | undefined;
    try {
      record = store.read();
    } catch (error) {
      return refused(
        'record-unreadable',
        error instanceof Error ? error.message : 'gateway record is unreadable',
      );
    }
    if (!record) return refused('unknown-gateway', 'no gateway is committed');
    if (record.gatewayId !== gatewayId)
      return refused(
        'gateway-mismatch',
        `the recorded gateway is ${record.gatewayId}, not ${gatewayId}`,
      );
    if (revision !== undefined && revision !== record.updatedAt)
      return refused('stale-revision', `the recorded revision is ${record.updatedAt}`);
    if (record.state === 'establishing')
      return refused('not-committed', 'the gateway is being established and is not committed');
    const observed = await this.inspectInterface();
    if (record.state === 'held') {
      // "Already reverted" is a claim about the host, so it needs an observation: an interface we
      // cannot inspect, or a recorded route still present, is not a clean host.
      if (observed === 'unknown')
        return refused(
          'interface-unknown',
          `ownership of interface ${record.interfaceName} could not be observed; nothing was changed`,
        );
      if (observed === 'owned') return { state: 'revertible' };
      const routesLeft = [];
      for (const { plan } of this.routePlansOf(record))
        if (!(await this.routeRemoved(plan))) routesLeft.push(plan);
      // A tunnel the daemon still manages is not "reverted", even when its interface and routes
      // are already gone: the managed state is released only by the teardown.
      const stillManaged = this.options.tunnelControlPlane?.managedTunnel !== undefined;
      if (routesLeft.length === 0 && !stillManaged) return { state: 'already-reverted' };
      if (observed === 'foreign')
        return refused(
          'foreign-interface',
          `interface ${record.interfaceName} does not carry IRP's configuration; nothing was changed`,
        );
      return { state: 'revertible' };
    }
    if (observed === 'foreign')
      return refused(
        'foreign-interface',
        `interface ${record.interfaceName} does not carry IRP's configuration; nothing was changed`,
      );
    if (observed === 'unknown')
      return refused(
        'interface-unknown',
        `ownership of interface ${record.interfaceName} could not be observed; nothing was changed`,
      );
    return { state: 'revertible' };
  }

  /**
   * Removes what the record says IRP installed, through the same rollback as every other revert,
   * and records the hold only once the host is observed clean. Callers hold the lock.
   */
  private async revertRecorded(
    record: GatewayTransactionRecord,
  ): Promise<{ remaining: string[]; warnings: string[] }> {
    const store = this.options.transactionStore!;
    const { gatewayId } = record;
    const warnings: string[] = [];
    const observed = await this.inspectInterface();
    if (observed === 'foreign' || observed === 'unknown')
      return {
        remaining: [
          `ownership of interface ${record.interfaceName} is ${observed}; nothing was changed`,
        ],
        warnings,
      };
    // Persisted before the first mutation: a restart finishes the revert instead of adopting.
    // `updatedAt` is kept so the revision the operator named stays valid for a retry.
    if (record.state !== 'held') store.write({ ...record, state: 'reverting' });
    const attempt = async (what: string, step: () => Promise<unknown>) => {
      try {
        if ((await step()) === false) warnings.push(`${what} reported failure`);
      } catch (error) {
        warnings.push(`${what}: ${error instanceof Error ? error.message : 'failed'}`);
      }
    };
    const application = this.applications.get(gatewayId);
    if (application) {
      application.committed = false;
      const result = await this._rollback(gatewayId, { keepRecord: true });
      warnings.push(...result.errors.map((error) => error.message));
    } else {
      // Nothing in memory: adoption failed, or an earlier process was interrupted.
      const { routePlan, underlayPlan } = record;
      if (routePlan)
        await attempt('route rollback', async () => this.options.routing?.rollbackPlan(routePlan));
      const tunnel = this.options.tunnelControlPlane;
      if (tunnel?.managedTunnel !== undefined)
        await attempt('tunnel teardown', () => tunnel.rollback());
      else if (observed === 'owned' && this.recoveryOptions?.discardOrphan)
        await attempt('interface removal', this.recoveryOptions.discardOrphan);
      if (underlayPlan)
        await attempt('endpoint route removal', () => this.removeUnderlay(underlayPlan));
    }
    const remaining = await this.remainingOf(record);
    if (remaining.length) return { remaining, warnings };
    this.applications.delete(gatewayId);
    store.write({
      schemaVersion: 1,
      state: 'held',
      gatewayId,
      interfaceName: record.interfaceName,
      updatedAt: record.updatedAt,
    });
    this.selectedGatewayId = undefined;
    this.lastTransition = undefined;
    this.lastVerification = undefined;
    this.unreconciled = undefined;
    this.failedAt.delete(gatewayId);
    return { remaining, warnings };
  }

  async revertCommitted(gatewayId: string, revision?: string): Promise<GatewayRevertReport> {
    return this.withLock(async () => {
      const check = await this.checkRevert(gatewayId, revision);
      if (check.state !== 'revertible')
        return {
          outcome: check.state === 'already-reverted' ? 'already-reverted' : 'refused',
          ...(check.code ? { code: check.code } : {}),
          ...(check.reason ? { reason: check.reason } : {}),
          remaining: [],
          warnings: [],
        };
      const { remaining, warnings } = await this.revertRecorded(
        this.options.transactionStore!.read()!,
      );
      return { outcome: remaining.length ? 'incomplete' : 'reverted', remaining, warnings };
    });
  }

  async verifyReverted(gatewayId: string): Promise<boolean> {
    return this.withLock(async () => {
      const record = this.options.transactionStore?.read();
      if (record?.state !== 'held' || record.gatewayId !== gatewayId) return false;
      return (await this.remainingOf(record)).length === 0;
    });
  }

  async resume(gatewayId: string): Promise<GatewayResumeReport> {
    return this.withLock(async () => {
      const store = this.options.transactionStore;
      if (!this.configured || !store) return { resumed: false, code: 'not-configured' as const };
      let record: GatewayTransactionRecord | undefined;
      try {
        record = store.read();
      } catch {
        return { resumed: false, code: 'record-unreadable' as const };
      }
      if (record?.state === 'reverting')
        return {
          resumed: false,
          code: 'revert-incomplete' as const,
          reason: this.holdReason(record),
        };
      if (record?.state !== 'held') return { resumed: false, code: 'not-held' as const };
      if (record.gatewayId !== gatewayId)
        return {
          resumed: false,
          code: 'gateway-mismatch' as const,
          reason: `the held gateway is ${record.gatewayId}`,
        };
      store.clear();
      return { resumed: true };
    });
  }

  /** The record next to what the host shows now. Read-only. */
  async inspect(): Promise<GatewayInspection> {
    const selection = await this.status();
    let record: GatewayTransactionRecord | undefined;
    try {
      record = this.options.transactionStore?.read();
    } catch (error) {
      return {
        recordError: error instanceof Error ? error.message : 'gateway record is unreadable',
        routes: [],
        selection,
      };
    }
    if (!record) return { routes: [], selection };
    const routes: GatewayInspection['routes'][number][] = [];
    for (const { role, plan } of this.routePlansOf(record))
      routes.push({
        role,
        destination: plan.destination.value,
        state: (await this.routeRemoved(plan)) ? 'removed' : 'present-or-unproven',
      });
    const { routeUsesInterface, destination } = this.options;
    const uses =
      routeUsesInterface && destination
        ? await routeUsesInterface(destination, record.interfaceName).catch(() => undefined)
        : undefined;
    return {
      record: {
        state: record.state,
        gatewayId: record.gatewayId,
        interfaceName: record.interfaceName,
        ...(record.destination ? { destination: record.destination } : {}),
        revision: record.updatedAt,
      },
      interface: await this.inspectInterface(),
      routes,
      ...(uses === undefined ? {} : { destinationUsesTunnel: uses }),
      selection,
    };
  }

  async status(now: number = Date.now()): Promise<GatewayPlaneStatus> {
    const [application] = [...this.applications.values()];
    const connected =
      application !== undefined &&
      (await this.options.tunnelControlPlane?.verify(application.tunnelId).catch(() => false)) ===
        true;
    const evidence = this.lastVerification;
    const operational =
      connected &&
      application?.committed === true &&
      evidence?.gatewayId === application.gatewayId &&
      evidence.reachable &&
      now - Date.parse(evidence.checkedAt) <= OPERATIONAL_EVIDENCE_MAX_AGE_MS &&
      (await this.usesTunnel(application.gatewayId)) &&
      (await this.usesOwnUplink(application.gatewayId));
    const gatewayInventory: NonNullable<GatewayPlaneStatus['gateways']> = [];
    for (const gateway of this.registry.list()) {
      const app = this.applications.get(gateway.id);
      const isConnected =
        app !== undefined &&
        (await this.options.tunnelControlPlane?.verify(app.tunnelId).catch(() => false)) === true;
      const isOperational =
        isConnected &&
        app?.committed === true &&
        evidence?.gatewayId === gateway.id &&
        evidence.reachable &&
        now - Date.parse(evidence.checkedAt) <= OPERATIONAL_EVIDENCE_MAX_AGE_MS &&
        (await this.usesTunnel(gateway.id)) &&
        (await this.usesOwnUplink(gateway.id));
      gatewayInventory.push({
        gatewayId: gateway.id,
        underlaySourceId: this.underlaySourceIdOf(gateway),
        endpoint: `${gateway.endpoint.host}:${gateway.endpoint.port}`,
        ...(gateway.tunnel ? { protocol: gateway.tunnel.protocol } : {}),
        trust: gateway.trust,
        lifecycle: gateway.lifecycle,
        selected: this.selectedGatewayId === gateway.id,
        connected: isConnected,
        operational: isOperational,
        committed: app?.committed === true,
      });
    }
    return {
      configured: this.configured,
      trustedGatewayIds: this.gateways().map((gateway) => gateway.id),
      ...(gatewayInventory.length > 0 ? { gateways: gatewayInventory } : {}),
      ...(this.selectedGatewayId ? { selectedGatewayId: this.selectedGatewayId } : {}),
      ...(connected ? { connectedGatewayId: application.gatewayId } : {}),
      ...(operational ? { operationalGatewayId: application.gatewayId } : {}),
      ...(application?.committed ? { committedGatewayId: application.gatewayId } : {}),
      ...(evidence ? { lastVerification: evidence } : {}),
      unaddressableSources: this.unaddressableSources(),
      capacityAdmission: this.capacityStatus(),
      usage: this.usageStatus(),
      ...(this.lastEnforcement ? { lastEnforcement: this.lastEnforcement } : {}),
      ...(this.unreconciled ? { unreconciled: this.unreconciled } : {}),
      ...this.holdStatus(),
    };
  }

  private usageStatus(): NonNullable<GatewayPlaneStatus['usage']> {
    if (!this.options.metering)
      return {
        metering: false,
        note: 'no interface counter reader or usage ledger is configured; no usage is recorded',
      };
    let state: GatewayUsageState;
    try {
      state = this.readUsage();
    } catch (error) {
      return {
        metering: true,
        allocations: [],
        closedBytesByEntitlement: {},
        lastError: `usage ledger unreadable: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    return {
      metering: true,
      allocations: Object.values(state.allocations).map((allocation) => ({
        allocationId: allocation.allocationId,
        gatewayId: allocation.gatewayId,
        ...(allocation.entitlementId === undefined
          ? {}
          : { entitlementId: allocation.entitlementId }),
        bytesIn: allocation.bytesIn,
        bytesOut: allocation.bytesOut,
        samples: allocation.samples,
        counterResets: allocation.counterResets,
        lastMeasuredAt: allocation.lastSnapshot.measuredAt,
      })),
      closedBytesByEntitlement: state.closedBytes,
      ...(this.lastMeteringError ? { lastError: this.lastMeteringError } : {}),
    };
  }

  private holdStatus(): Pick<GatewayPlaneStatus, 'held'> {
    const record = this.heldRecord();
    return record
      ? { held: { gatewayId: record.gatewayId, state: record.state as 'reverting' | 'held' } }
      : {};
  }
}
