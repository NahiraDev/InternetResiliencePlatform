/**
 * Daemon integration for CapacityProvisioningService wired to real Linux control planes.
 *
 * Connects route/DNS installation to the canonical Linux routing and DNS control planes
 * (linuxPlane, RoutingEngine, GatewayRegistrySelectionPlane) so every capacity-provisioning
 * mutation runs through the existing PrivilegedMutationBoundary transaction with real
 * snapshots, rollback and rollback verification.
 *
 * No provider, gateway, endpoint, credential, capacity or usage is fabricated. Provisioning
 * fails closed without a real entitlement, acquisition adapter, tunnel interface or
 * cumulative usage-counter reader.
 */

import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  CapacityProvisioningService,
  createCapacityProvisioningRuntimeAdapter,
  createRuntimeContext,
  type ProvisioningRequest,
  type UsageCounterReader,
  type RuntimeAdapterRegistry,
  type RuntimeContext,
  type CanonicalNetworkControlPlane,
  type CanonicalTunnelControlPlane,
  type GatewayRegistrySelectionPlane,
  type EntitlementStore,
  type CapacityProvisioningDependencies,
  type CanonicalDestinationOutcome,
  type UsageSampleRecord,
  type UsageAllocationSeed,
  type UsageCounterSnapshot,
  type GatewayUsageState,
  allocationsForGateway,
  beginUsageAllocation,
  recordUsageSample,
  closeUsageAllocation,
  InMemoryEntitlementStore,
  InMemoryAllocationStore,
  InMemoryProvisioningSessionStore,
  FileEntitlementStore,
  FileAllocationStore,
  FileProvisioningSessionStore,
} from '@irp/resilience-runtime';
import {
  GatewayFleetManager,
  GatewayRegistry,
  SharedInfrastructureAdapter,
  type AcquisitionAdapter,
  type SharedInfrastructureVerificationContext,
  type VerificationResult,
} from '@irp/gateway-registry';
import { createLinuxInterfaceCounterReader } from '@irp/linux-client/dist/linux-interface-counters.js';
import { FileGatewayUsageLedger } from '@irp/linux-client/dist/gateway-usage-ledger.js';
import {
  createFileEntitlementSource,
  createLinuxHttpsDestinationVerifier,
  type LinuxHttpsDestinationProbeOptions,
} from '@irp/linux-client';
import {
  type RoutePlan,
  type Route,
  type RoutingDestination,
  parseDestination,
  type RoutingEngine,
} from '@irp/routing';
import type { TunnelConfiguration, TunnelProtocol, TunnelCapability } from '@irp/tunnel';
import type { GatewayUsageLedger, PrivilegedMutationBoundary } from '@irp/resilience-runtime';
import { GatewayUsageLedgerStore } from '@irp/resilience-runtime';

/**
 * Maps a tunnel ID to its tunnel configuration so route installation/rollback can look up
 * the interface name and destination.
 */
interface TunnelRecord {
  tunnelId: string;
  tunnelConfig: CapacityProvisioningDependencies['establishTunnel'] extends (
    config: infer T,
  ) => unknown
    ? T
    : never;
  /**
   * The actual interface established by the tunnel provider for this tunnel, resolved from
   * the authoritative tunnel control-plane result. Never the acquisition-requested
   * interface name: that is a request, not proof of which interface exists.
   */
  interfaceName: string;
  destinationPrefix: string | undefined;
  /** Set once this tunnel has been torn down through the control plane. */
  tornDown?: boolean;
}

/**
 * Converts a capacity-provisioning TunnelConfig into a tunnel-package TunnelConfiguration
 * for the canonical tunnel control plane.
 */
function toTunnelConfiguration(
  tunnelConfig: CapacityProvisioningDependencies['establishTunnel'] extends (
    config: infer T,
  ) => unknown
    ? T
    : never,
): TunnelConfiguration {
  const protocol = tunnelConfig.protocol as TunnelProtocol;
  const family = tunnelConfig.remoteEndpoint.family === 'ipv6' ? 'ipv6' : 'ipv4';
  const addressFamily = tunnelConfig.remoteEndpoint.family === 'dual' ? 'dual' : family;
  const interfaceName =
    typeof tunnelConfig.parameters.interfaceName === 'string'
      ? tunnelConfig.parameters.interfaceName
      : undefined;

  const capabilities: TunnelCapability[] = [
    'systemWide',
    ...(addressFamily === 'ipv4' || addressFamily === 'dual' ? ['ipv4' as TunnelCapability] : []),
    ...(addressFamily === 'ipv6' || addressFamily === 'dual' ? ['ipv6' as TunnelCapability] : []),
  ];

  const configuration: TunnelConfiguration = {
    endpoint: {
      host: tunnelConfig.remoteEndpoint.host,
      port: tunnelConfig.remoteEndpoint.port,
      protocol,
      addressFamily,
      metadata: {
        source: 'capacity-daemon-integration',
        tunnelId: String(tunnelConfig.parameters.tunnelId ?? ''),
        allocationId: String(tunnelConfig.parameters.allocationId ?? ''),
      },
    },
    routingMode:
      (tunnelConfig.parameters.routingMode as 'fullTunnel' | 'splitTunnel') ?? 'splitTunnel',
    scope: 'system',
    dnsMode: 'resolverDecision',
    authentication: {
      type: 'key',
      credentialRef: String(tunnelConfig.parameters.credentialRef ?? ''),
    },
    credentialRef: String(tunnelConfig.parameters.credentialRef ?? ''),
    securityProfile: 'strict',
    capabilities,
    keepalive: {
      enabled: true,
      intervalMs: 25_000,
      timeoutMs: 5_000,
    },
    mtu: {
      validationStatus: 'unknown',
      ...(typeof tunnelConfig.parameters.mtu === 'number'
        ? { configuredMtu: tunnelConfig.parameters.mtu }
        : {}),
    },
    timeoutMs: 30_000,
    retryLimit: 1,
    metadata: {
      gatewayId: String(tunnelConfig.parameters.gatewayId ?? ''),
      offerId: String(tunnelConfig.parameters.offerId ?? ''),
      interfaceName,
    },
  };

  const allowedDestinations = tunnelConfig.parameters.allowedDestinations;
  const excludedDestinations = tunnelConfig.parameters.excludedDestinations;
  if (Array.isArray(allowedDestinations) || Array.isArray(excludedDestinations)) {
    configuration.splitTunnel = {
      includedDestinations: Array.isArray(allowedDestinations) ? [...allowedDestinations] : [],
      excludedDestinations: Array.isArray(excludedDestinations) ? [...excludedDestinations] : [],
      precedence: 'include',
    };
  }

  return configuration;
}

/**
 * Builds a RoutePlan for routing a destination prefix through a tunnel interface.
 */
function buildTunnelRoutePlan(
  tunnelId: string,
  interfaceName: string,
  destinationPrefix: string,
): RoutePlan {
  const destination = parseDestination(destinationPrefix);
  const family = destination.family === 'ipv6' ? 'ipv6' : 'ipv4';
  const prefix = family === 'ipv6' ? 128 : 32;
  const target = destination.kind === 'default' ? 'default' : `${destination.value}/${prefix}`;
  const routeId = `capacity-route:${tunnelId}`;
  const pathId = `capacity-path:${tunnelId}`;

  const route: Route = {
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
    capabilities: ['splitRouting'],
    metadata: { tunnelId, source: 'capacity-daemon-integration' },
  };

  return {
    id: `capacity-plan:${tunnelId}`,
    destination,
    candidatePaths: [],
    selectedPath: {
      id: pathId,
      type: 'tunnel',
      hops: [destination.value],
      route,
      capabilities: ['splitRouting'],
      state: 'active',
      metadata: { tunnelId },
    },
    reason: `install route to ${destinationPrefix} through tunnel ${tunnelId}`,
    policy: [],
    actions: [
      {
        type: 'apply-route',
        capability: 'network.route',
        input: { planId: 'pending', pathId, routeId },
        description: 'install capacity route through tunnel',
      },
    ],
    verification: {
      required: true,
      timeoutMs: 5_000,
      strategy: 'provider',
      status: 'pending',
    },
    explanation: {
      matchedRouteIds: [],
      eligibleCandidateIds: [],
      rejected: [],
      policy: [],
      scores: {},
      selectedCandidateId: pathId,
      reason: `route to ${destinationPrefix} through tunnel ${tunnelId}`,
      precedence: [],
    },
    dryRun: false,
    createdAt: new Date().toISOString(),
  };
}

/**
 * Compatibility name for the canonical gateway usage adapter. Capacity accounting uses the
 * same pure gateway metering primitives and durable allocation baseline as gateway selection;
 * it never maintains a second accounting authority.
 */
<<<<<<< HEAD
const CAPACITY_USAGE_OWNER = 'capacity-provisioning' as const;

export class LedgerStoreAdapter {
  constructor(private readonly ledger: GatewayUsageLedger) {}

  /**
   * Capacity provisioning may mutate only allocations it owns. An allocation written before
   * ownership was recorded is adopted only when the caller supplies its exact persisted
   * allocation ID; every other authority's allocation is refused, never closed or recharged.
   */
  private assertOwned(state: GatewayUsageState, allocationId: string): GatewayUsageState {
    const allocation = state.allocations[allocationId];
    if (!allocation) return state;
    if (allocation.owner === undefined)
      return {
        ...state,
        allocations: {
          ...state.allocations,
          [allocationId]: { ...allocation, owner: CAPACITY_USAGE_OWNER },
        },
      };
    if (allocation.owner !== CAPACITY_USAGE_OWNER)
      throw new Error(
        `usage allocation ${allocationId} is owned by ${allocation.owner}; capacity provisioning will not mutate it`,
      );
    return state;
  }

  async beginAllocation(
    allocation: UsageAllocationSeed,
    baseline: UsageCounterSnapshot,
  ): Promise<void> {
    const state = this.ledger.read();
    let next = state;
    for (const current of allocationsForGateway(state, allocation.gatewayId)) {
      if (current.allocationId === allocation.allocationId) continue;
      if (current.owner !== CAPACITY_USAGE_OWNER)
        throw new Error(
          `gateway ${allocation.gatewayId} already has a usage allocation owned by ${
            current.owner ?? 'an unknown authority'
          } (${current.allocationId}); refusing to begin capacity accounting for it`,
        );
      // A leftover capacity allocation for the same gateway is finished: its last bytes were
      // never observed and are not guessed.
      next = closeUsageAllocation(next, current.allocationId);
    }
    next = beginUsageAllocation(next, { ...allocation, owner: CAPACITY_USAGE_OWNER }, baseline);
    if (next !== state) this.ledger.write(next);
  }

  async recordSample(
    allocationId: string,
    sample: UsageCounterSnapshot,
  ): Promise<UsageSampleRecord> {
    let state = this.ledger.read();
    state = this.assertOwned(state, allocationId);
    const result = recordUsageSample(state, allocationId, sample);
    if (result.state !== state) this.ledger.write(result.state);
    const allocation = result.state.allocations[allocationId];
    if (!allocation) {
      throw new Error(`no usage allocation ${allocationId} after recording a sample`);
    }
    return {
      outcome: result.outcome,
      ...(result.entry ? { entry: result.entry } : {}),
      total: { bytesIn: allocation.bytesIn, bytesOut: allocation.bytesOut },
    };
  }

  async closeAllocation(allocationId: string): Promise<void> {
    const state = this.ledger.read();
    const owned = this.assertOwned(state, allocationId);
    const next = closeUsageAllocation(owned, allocationId);
    if (next !== state) this.ledger.write(next);
  }

  async append(entry: {
    readonly entryId: string;
    readonly allocationId: string;
    readonly timestamp: string;
    readonly bytesIn: number;
    readonly bytesOut: number;
    readonly windowMs: number;
    readonly source: 'tunnel-counter' | 'flow-accounting' | 'provider-report';
  }): Promise<void> {
    let state = this.ledger.read();
    state = this.assertOwned(state, entry.allocationId);
    const allocation = state.allocations[entry.allocationId];
    if (!allocation) {
      throw new Error(`no usage allocation ${entry.allocationId}; cannot append usage entry`);
    }
    if (!Number.isSafeInteger(entry.bytesIn) || entry.bytesIn < 0) {
      throw new Error(`invalid bytesIn ${entry.bytesIn} for entry ${entry.entryId}`);
    }
    if (!Number.isSafeInteger(entry.bytesOut) || entry.bytesOut < 0) {
      throw new Error(`invalid bytesOut ${entry.bytesOut} for entry ${entry.entryId}`);
    }
    if (!Number.isFinite(Date.parse(entry.timestamp))) {
      throw new Error(`invalid timestamp ${entry.timestamp} for entry ${entry.entryId}`);
    }
    if (entry.windowMs <= 0) {
      throw new Error(`invalid windowMs ${entry.windowMs} for entry ${entry.entryId}`);
    }

    // Idempotent: the same entryId is never applied twice.
    const existing = allocation.recentEntries.find((e) => e.entryId === entry.entryId);
    if (existing) return;

    const ledgerEntry = {
      entryId: entry.entryId,
      allocationId: entry.allocationId,
      timestamp: entry.timestamp,
      bytesIn: entry.bytesIn,
      bytesOut: entry.bytesOut,
      windowMs: entry.windowMs,
      source: entry.source,
    };

    const next = {
      ...state,
      allocations: {
        ...state.allocations,
        [entry.allocationId]: {
          ...allocation,
          bytesIn: allocation.bytesIn + entry.bytesIn,
          bytesOut: allocation.bytesOut + entry.bytesOut,
          samples: allocation.samples + 1,
          lastSnapshot: {
            bytesIn: allocation.lastSnapshot.bytesIn + entry.bytesIn,
            bytesOut: allocation.lastSnapshot.bytesOut + entry.bytesOut,
            measuredAt: entry.timestamp,
            source: entry.source,
          },
          recentEntries: [...allocation.recentEntries, ledgerEntry].slice(-20),
        },
      },
    };
    this.ledger.write(next);
  }

  async getByAllocation(allocationId: string): Promise<
    Array<{
      readonly entryId: string;
      readonly allocationId: string;
      readonly timestamp: string;
      readonly bytesIn: number;
      readonly bytesOut: number;
      readonly windowMs: number;
      readonly source: 'tunnel-counter' | 'flow-accounting' | 'provider-report';
    }>
  > {
    const state = this.ledger.read();
    const allocation = state.allocations[allocationId];
    if (!allocation) return [];
    return allocation.recentEntries.map((e) => ({
      entryId: e.entryId,
      allocationId: e.allocationId,
      timestamp: e.timestamp,
      bytesIn: e.bytesIn,
      bytesOut: e.bytesOut,
      windowMs: e.windowMs,
      source: e.source as 'tunnel-counter' | 'flow-accounting' | 'provider-report',
    }));
  }

  async getTotalUsage(allocationId: string): Promise<{ bytesIn: number; bytesOut: number }> {
    const state = this.ledger.read();
    const allocation = state.allocations[allocationId];
    if (!allocation) {
      throw new Error(`no usage allocation ${allocationId}; cannot report totals`);
    }
    return { bytesIn: allocation.bytesIn, bytesOut: allocation.bytesOut };
=======
export class LedgerStoreAdapter extends GatewayUsageLedgerStore {
  constructor(ledger: GatewayUsageLedger) {
    super(ledger);
>>>>>>> 7d73ee95 (fix(capacity): connect durable metering, accounting and restart recovery)
  }
}

/**
 * The explicit fail-closed accounting port when no durable ledger exists. Every operation
 * throws, so provisioning can never report ACTIVE with unaccounted capacity.
 */
const missingUsageLedgerStore: CapacityProvisioningDependencies['usageLedgerStore'] = {
  append: async () => {
    throw new Error('no durable usage ledger available; cannot append usage');
  },
  beginAllocation: async () => {
    throw new Error('no durable usage ledger available; cannot begin accounting');
  },
  recordSample: async () => {
    throw new Error('no durable usage ledger available; cannot record usage');
  },
  closeAllocation: async () => {
    throw new Error('no durable usage ledger available; cannot close accounting');
  },
  getAllocation: async () => {
    throw new Error('no durable usage ledger available; cannot read accounting');
  },
  getByAllocation: async () => {
    throw new Error('no durable usage ledger available; cannot read per-allocation usage');
  },
  getTotalUsage: async () => {
    throw new Error('no durable usage ledger available; cannot report usage');
  },
  getMeteredUsageForEntitlement: async () => {
    throw new Error('no durable usage ledger available; cannot prove metered usage');
  },
};

/**
 * Reads cumulative byte counters from the actual kernel tunnel interface.
 *
 * Maintains the validated `tunnelId -> actual tunnel interface name` mapping obtained from the
 * tunnel control-plane result (authoritative tunnel record). The interface name is never inferred
 * from a tunnel ID. A missing mapping fails closed: byte counters are never read from an
 * unspecified host interface.
 */
class TunnelBoundCounterReader implements UsageCounterReader {
  constructor(
    private readonly reader: ReturnType<typeof createLinuxInterfaceCounterReader>,
    private readonly resolveInterfaceName: (tunnelId: string) => string | undefined,
  ) {}
  async read(tunnelId: string): Promise<{
    readonly bytesIn: number;
    readonly bytesOut: number;
    readonly measuredAt: string;
    readonly source: 'tunnel-counter' | 'flow-accounting' | 'provider-report';
  }> {
    const interfaceName = this.resolveInterfaceName(tunnelId);
    if (!interfaceName) {
      throw new Error(
        `no interface name recorded for tunnel ${tunnelId}; byte counters cannot be read from an unspecified interface`,
      );
    }
    return this.reader.read(interfaceName);
  }
}

/**
 * Configuration for the daemon capacity-provisioning integration.
 */
export interface CapacityDaemonIntegrationConfig {
  /** The canonical tunnel control plane (from linuxPlane.wireGuard.controlPlane). Optional. */
  readonly tunnelPlane: CanonicalTunnelControlPlane | undefined;
  /** The canonical routing engine (from linuxPlane.routing). */
  readonly routing: RoutingEngine;
  /** The canonical network control plane (for verifyDestination). */
  readonly networkControlPlane: CanonicalNetworkControlPlane;
  /** The canonical gateway selection plane (for gateway lifecycle). */
  readonly gatewaySelection: GatewayRegistrySelectionPlane | undefined;
  /** Durable state directory for usage ledger and session persistence. */
  readonly stateDirectory: string | undefined;
  /** Runtime identifier for actor identity. */
  readonly runtimeId?: string;
  /** Network namespace for interface counter reads. */
  readonly netns: string | undefined;
  /** Authorized gateway IDs for shared-infrastructure acquisition. */
  readonly authorizedGatewayIds: readonly string[];
  /** Optional custom usage counter reader (for testing). Defaults to Linux interface counters. */
  readonly usageCounterReader?: UsageCounterReader;
  /**
   * Optional custom destination probe (for testing). Defaults to a tunnel-interface-bound
   * `createLinuxDestinationVerifier` that proves the requested destination was reached through
   * the provisioned tunnel interface, not merely some host route.
   */
  readonly customDestinationProbe?: (
    destination: RoutingDestination,
    context: RuntimeContext,
  ) => Promise<CanonicalDestinationOutcome>;
  /** The canonical gateway registry (no second inventory is maintained). */
  readonly registry?: GatewayRegistry;
  /** The canonical fleet manager used for live capacity checks and reservations. */
  readonly fleetManager?: GatewayFleetManager;
  /** The canonical privileged mutation boundary for decision-epoch fencing. */
  readonly mutationBoundary?: PrivilegedMutationBoundary | undefined;
  /**
   * When true, provisioning requires durable session, allocation, and entitlement stores.
   * Fails closed in the constructor if no durable implementations are available. Production
   * live mode should set this to true; simulation/safe mode may use in-memory stores.
   */
  readonly requireDurableStores?: boolean;
}

/**
 * Result of creating the daemon capacity-provisioning integration.
 */
export interface CapacityDaemonIntegration {
  /** The provisioning service (can be used directly by hosts). */
  readonly service: CapacityProvisioningService;
  /** The entitlement store (for test/setup: insert plan-issued entitlements). */
  readonly entitlementStore: EntitlementStore;
  /** The acquisition adapters map (for test/setup: register acquisition adapters). */
  readonly adapters: Map<string, AcquisitionAdapter>;
  /** The shared-infrastructure acquisition adapter, if registry/fleetManager were provided. */
  readonly sharedInfrastructureAdapter: SharedInfrastructureAdapter | undefined;
  /** The runtime adapter (register this in RuntimeAdapterRegistry). */
  readonly adapter: ReturnType<typeof createCapacityProvisioningRuntimeAdapter>;
  /** Register the adapter in an existing RuntimeAdapterRegistry. */
  registerIn(registry: RuntimeAdapterRegistry): void;
  /**
   * Replicates issuer-written gateway entitlement records from the host-held entitlement
   * file into the capacity entitlement store. Mints nothing; per-gateway refusals reported.
   */
  importGatewayEntitlements(
    entitlementFile: string,
  ): Promise<{ imported: number; unavailable: readonly string[] }>;
  /** Create a provisioning session request from a tenant plan. */
  provisioningRequest(input: {
    tenantId: string;
    planId: string;
    targetThroughputMbps: number;
    durationDays: number;
    region?: string;
    correlationId?: string;
    destinationPrefix?: string;
  }): ProvisioningRequest;
}

/**
 * Creates a fully wired capacity-provisioning integration for the daemon.
 *
 * All route/DNS mutations go through the canonical Linux control planes. The route
 * installation uses RoutingEngine.applyPlan(); route rollback uses RoutingEngine.rollbackPlan();
 * tunnel teardown uses CanonicalTunnelControlPlane.rollback(); egress verification uses
 * CanonicalNetworkControlPlane.verifyDestination().
 *
 * When registry and fleetManager are provided alongside authorizedGatewayIds, a
 * SharedInfrastructureAdapter is registered for acquisition. Without them, no acquisition
 * adapter exists and provisioning fails closed at the acquisition step.
 *
 * When stateDirectory is provided, the usage ledger and the capacity-specific session,
 * allocation and entitlement stores are all file-backed, so a reservation acknowledged
 * before a crash is still visible after restart. Without a state directory the stores are
 * in-memory; when requireDurableStores is true the constructor throws instead of silently
 * substituting volatile state for durable state.
 */
export function createCapacityDaemonIntegration(
  config: CapacityDaemonIntegrationConfig,
): CapacityDaemonIntegration {
  const {
    tunnelPlane,
    routing,
    networkControlPlane,
    stateDirectory,
    runtimeId = 'capacity-daemon',
    netns,
    authorizedGatewayIds = [],
    usageCounterReader: customCounterReader,
    customDestinationProbe,
    registry,
    fleetManager,
    mutationBoundary,
    requireDurableStores = false,
    // gatewaySelection is accepted for future gateway lifecycle integration but is not
    // yet wired into the capacity service flow. Acquisition uses authorizedGatewayIds
    // via SharedInfrastructureAdapter when registry/fleetManager are provided.
    gatewaySelection: _gatewaySelection,
  } = config;

  // Persistence boundary: with a state directory, capacity state is durable and survives a
  // restart. Without one, state is in-memory; requireDurableStores makes that volatile
  // substitution an explicit startup failure instead of a production surprise.
  if (requireDurableStores && !stateDirectory) {
    throw new Error(
      'durable session, allocation and entitlement stores are required but no state directory ' +
        'is configured; provisioning cannot safely use in-memory state in production mode',
    );
  }

  const tunnelRecords = new Map<string, TunnelRecord>();
  const entitlementStore = stateDirectory
    ? new FileEntitlementStore(join(stateDirectory, 'capacity-entitlements.jsonl'))
    : new InMemoryEntitlementStore();
  const allocationStore = stateDirectory
    ? new FileAllocationStore(join(stateDirectory, 'capacity-allocations.jsonl'))
    : new InMemoryAllocationStore();
  const adapters = new Map<string, AcquisitionAdapter>();
  let sharedInfrastructureAdapter: SharedInfrastructureAdapter | undefined;

  // Gap 5: Wire SharedInfrastructureAdapter when registry and fleetManager are provided.
  // Without them, no acquisition adapter exists and provisioning fails closed at acquisition.
  if (registry && fleetManager) {
    sharedInfrastructureAdapter = new SharedInfrastructureAdapter({
      adapterId: 'shared-infrastructure',
      authorizedGatewayIds,
      registry,
      fleetManager,
      verifyEgress: async (
        _context: SharedInfrastructureVerificationContext,
      ): Promise<VerificationResult> => {
        // The SharedInfrastructureAdapter's verifyEgress receives a verification context with the
        // tunnel config, gateway, offer and allocation. The external destination is the
        // requested destinationPrefix, NOT the tunnel peer endpoint (remoteEndpoint.host).
        // Tunnel-peer reachability is checked at tunnel establishment; external egress
        // verification must prove the requested destination is reachable through the tunnel.
        const destinationPrefix = _context.tunnelConfig.parameters.destinationPrefix as
          string | undefined;
        if (!destinationPrefix) {
          return {
            verified: false,
            egressVerified: false,
            verifiedAt: new Date().toISOString(),
            failureReason: 'no destinationPrefix in tunnel config; cannot verify external egress',
          };
        }
        if (!networkControlPlane.verifyDestination) {
          return {
            verified: false,
            egressVerified: false,
            verifiedAt: new Date().toISOString(),
            failureReason: 'no destination verifier configured',
          };
        }
        const outcome = await networkControlPlane.verifyDestination(
          parseDestination(destinationPrefix),
          createRuntimeContext({
            runtimeId,
            correlationId: _context.acquisitionId,
            mode: 'live',
            deadline: new Date(Date.now() + 30_000).toISOString(),
            securityContext: { trusted: true, principal: runtimeId },
          }),
        );
        return {
          verified: outcome.status === 'reachable',
          egressVerified: outcome.status === 'reachable',
          verifiedAt: new Date().toISOString(),
          ...(outcome.latencyMs !== undefined ? { latencyMs: outcome.latencyMs } : {}),
          ...(outcome.status !== 'reachable' ? { failureReason: outcome.reason } : {}),
        };
      },
    });
    adapters.set(sharedInfrastructureAdapter.adapterId, sharedInfrastructureAdapter);
  }

  // Wire stateDirectory to the single canonical durable usage ledger. Construction and the
  // initial read are pre-activation failures, not deferred metering errors: a corrupt or
  // unreadable ledger can never be traded for in-memory accounting.
  let usageLedger: GatewayUsageLedger | undefined;
  if (stateDirectory) {
<<<<<<< HEAD
    try {
      usageLedger = new FileGatewayUsageLedger(join(stateDirectory, 'gateway-usage.json'));
    } catch (error) {
      if (requireDurableStores) {
        throw new Error(
          `durable capacity accounting is required but the usage ledger could not be opened in ${stateDirectory}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      // Non-production integration may start without a ledger; provisioning still fails closed
      // when metering is attempted because the adapter below throws.
    }
  }
  if (requireDurableStores) {
    if (!usageLedger) {
      throw new Error(
        'durable capacity accounting is required but no state directory-backed usage ledger exists',
      );
    }
    try {
      // Validate readability now, before the daemon accepts provisioning work. A corrupt or
      // unreadable ledger must fail startup rather than surface only after a session is ACTIVE.
      usageLedger.read();
    } catch (error) {
      throw new Error(
        `durable capacity accounting is required but the usage ledger is unreadable: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
=======
    // Reuse the gateway-selection plane's ledger when one is configured so there is never
    // a competing writer for the same local accounting state.
    usageLedger =
      _gatewaySelection?.usageLedger ??
      new FileGatewayUsageLedger(join(stateDirectory, 'gateway-usage.json'));
    usageLedger.read();
>>>>>>> 7d73ee95 (fix(capacity): connect durable metering, accounting and restart recovery)
  }

  const usageLedgerStore: CapacityProvisioningDependencies['usageLedgerStore'] = usageLedger
    ? new GatewayUsageLedgerStore(usageLedger)
    : missingUsageLedgerStore;

  const sessionStore = stateDirectory
    ? new FileProvisioningSessionStore(join(stateDirectory, 'capacity-sessions.jsonl'))
    : new InMemoryProvisioningSessionStore();

  const counterReader = customCounterReader ?? createLinuxInterfaceCounterReader(netns);
  const resolveInterfaceName = (tunnelId: string): string | undefined => {
    // Only the interface the tunnel provider actually established for this exact tunnel,
    // recorded at establishment time from the control-plane result. The acquisition
    // config's requested interface name is deliberately not consulted here.
    return tunnelRecords.get(tunnelId)?.interfaceName;
  };
  const usageCounterReader: UsageCounterReader = customCounterReader
    ? {
        // Even an injected reader may only sample counters for a tunnel whose actual
        // interface identity was established at provisioning time.
        read: async (tunnelId: string) => {
          if (!resolveInterfaceName(tunnelId)) {
            throw new Error(
              `no established interface identity recorded for tunnel ${tunnelId}; refusing to read byte counters for an unverified tunnel`,
            );
          }
          return (customCounterReader as UsageCounterReader).read(tunnelId);
        },
      }
    : new TunnelBoundCounterReader(counterReader, resolveInterfaceName);

  const service = new CapacityProvisioningService({
    entitlementStore,
    allocationStore,
    usageLedgerStore,
    sessionStore,
    adapters,
    // Gap 1: Tunnel teardown on rollback. The canonical tunnel control plane manages one
    // tunnel at a time; rollback() disconnects and destroys the managed tunnel.
    teardownTunnel: async (tunnelId: string): Promise<boolean> => {
      if (!tunnelPlane) return false;
      const record = tunnelRecords.get(tunnelId);
      // Never tear down a tunnel this integration did not establish and identify: the
      // control plane manages a single tunnel, and rolling it back for an unknown or
      // already-torn-down ID could destroy a different session's tunnel.
      if (!record) return false;
      if (record.tornDown) return true;
      const currentTunnelId = tunnelPlane.activeTunnel ?? tunnelPlane.managedTunnel;
      if (currentTunnelId !== tunnelId) return false;
      try {
        // CanonicalTunnelControlPlane.rollback() takes no tunnelId; it tears down the
        // single managed tunnel, which was just verified to be this exact tunnel.
        const rolledBack = await tunnelPlane.rollback();
        if (rolledBack) record.tornDown = true;
        return rolledBack;
      } catch {
        return false;
      }
    },
    recoverTunnel: async ({ tunnelId, tunnelConfig, expectedInterfaceName }) => {
      if (!tunnelPlane) {
        throw new Error('tunnel control plane is not configured; cannot recover capacity tunnel');
      }
<<<<<<< HEAD
      // A gateway-selection-owned tunnel is a different authority. Never adopt or share it for
      // capacity metering just because it happens to use the same interface.
      if (_gatewaySelection?.currentGatewayId) {
        let gatewayInterface: string | undefined;
        try {
          const inspection = await _gatewaySelection.inspect?.();
          gatewayInterface = inspection?.record?.interfaceName;
        } catch {
          gatewayInterface = undefined;
        }
        if (gatewayInterface === undefined || gatewayInterface === expectedInterfaceName) {
          throw new Error(
            `capacity tunnel recovery conflicts with gateway selection ownership (gateway ${_gatewaySelection.currentGatewayId}, interface ${gatewayInterface ?? 'unknown'})`,
          );
        }
      }

      const managed = tunnelPlane.activeTunnel ?? tunnelPlane.managedTunnel;
      let recoveredTunnelId: string;
      if (managed) {
        recoveredTunnelId = managed;
=======
      // Gateway selection owns the single managed tunnel when active. Capacity recovery must
      // never adopt or share that tunnel merely because it uses the same interface.
      if (_gatewaySelection?.currentGatewayId) {
        throw new Error(
          `capacity tunnel recovery conflicts with gateway-selection ownership (gateway ${_gatewaySelection.currentGatewayId})`,
        );
      }
      const managed = tunnelPlane.activeTunnel ?? tunnelPlane.managedTunnel;
      let recoveredTunnelId: string;
      if (managed !== undefined) {
        if (managed !== tunnelId) {
          throw new Error(
            `the tunnel control plane manages ${managed}, not persisted capacity tunnel ${tunnelId}; refusing to adopt a different tunnel`,
          );
        }
        recoveredTunnelId = tunnelId;
>>>>>>> 7d73ee95 (fix(capacity): connect durable metering, accounting and restart recovery)
      } else {
        if (typeof tunnelPlane.adopt !== 'function') {
          throw new Error(
            'tunnel control plane cannot adopt the persisted tunnel; refusing to create a second tunnel',
          );
        }
        const adopted = await tunnelPlane.adopt(toTunnelConfiguration(tunnelConfig));
<<<<<<< HEAD
        recoveredTunnelId = adopted.tunnelId;
      }

      let actualInterfaceName: string | undefined;
      if (typeof tunnelPlane.inspectInterfaceIdentity === 'function') {
        const identity = await tunnelPlane.inspectInterfaceIdentity(recoveredTunnelId);
        if (!identity || identity.tunnelId !== recoveredTunnelId || !identity.interfaceName) {
          throw new Error(
            `tunnel control plane could not establish the actual interface identity for recovered tunnel ${recoveredTunnelId}`,
          );
        }
        if (identity.status !== 'owned') {
          throw new Error(
            `recovered tunnel ${recoveredTunnelId} interface ${identity.interfaceName} is not owned (status: ${identity.status})`,
          );
        }
        actualInterfaceName = identity.interfaceName;
      }
      if (actualInterfaceName === undefined) {
        throw new Error(
          `tunnel control plane did not return an actual interface identity for recovered tunnel ${recoveredTunnelId}`,
        );
      }
      if (actualInterfaceName !== expectedInterfaceName) {
        throw new Error(
          `recovered tunnel identity mismatch: expected ${expectedInterfaceName}, observed ${actualInterfaceName}`,
        );
      }
      if (typeof tunnelPlane.inspectInterface === 'function') {
        const status = await tunnelPlane.inspectInterface();
        if (status !== 'owned') {
          throw new Error(`recovered tunnel interface is not owned (status: ${status})`);
        }
      }
      const verified = await tunnelPlane.verify(recoveredTunnelId);
      if (!verified) {
        throw new Error(`recovered tunnel ${recoveredTunnelId} failed provider verification`);
      }

      // Rebind the in-memory tunnel record to the adopted tunnel id. The persisted session is
      // updated by the service with the returned id; stale records for the old id are removed
      // so route/counter lookups cannot resolve an identity the plane no longer manages.
=======
        if (!adopted.tunnelId) {
          throw new Error('tunnel adoption returned no tunnel identity');
        }
        recoveredTunnelId = adopted.tunnelId;
      }

      if (typeof tunnelPlane.inspectInterfaceIdentity !== 'function') {
        throw new Error(
          `tunnel control plane cannot prove per-tunnel interface identity for recovered tunnel ${recoveredTunnelId}`,
        );
      }
      const identity = await tunnelPlane.inspectInterfaceIdentity(recoveredTunnelId);
      if (
        !identity ||
        identity.tunnelId !== recoveredTunnelId ||
        !identity.interfaceName ||
        identity.status !== 'owned'
      ) {
        throw new Error(
          `recovered tunnel ${recoveredTunnelId} does not prove ownership of interface ${expectedInterfaceName}`,
        );
      }
      if (identity.interfaceName !== expectedInterfaceName) {
        throw new Error(
          `recovered tunnel identity mismatch: expected ${expectedInterfaceName}, observed ${identity.interfaceName}`,
        );
      }
      if (
        typeof tunnelPlane.inspectInterface === 'function' &&
        (await tunnelPlane.inspectInterface()) !== 'owned'
      ) {
        throw new Error(`recovered tunnel interface ${identity.interfaceName} is not owned`);
      }
      if (!(await tunnelPlane.verify(recoveredTunnelId))) {
        throw new Error(`recovered tunnel ${recoveredTunnelId} failed provider verification`);
      }

>>>>>>> 7d73ee95 (fix(capacity): connect durable metering, accounting and restart recovery)
      if (recoveredTunnelId !== tunnelId) tunnelRecords.delete(tunnelId);
      tunnelRecords.set(recoveredTunnelId, {
        tunnelId: recoveredTunnelId,
        tunnelConfig,
<<<<<<< HEAD
        interfaceName: actualInterfaceName,
=======
        interfaceName: identity.interfaceName,
>>>>>>> 7d73ee95 (fix(capacity): connect durable metering, accounting and restart recovery)
        destinationPrefix:
          typeof tunnelConfig.parameters.destinationPrefix === 'string'
            ? tunnelConfig.parameters.destinationPrefix
            : undefined,
      });
<<<<<<< HEAD
      return { tunnelId: recoveredTunnelId, interfaceName: actualInterfaceName };
=======
      return { tunnelId: recoveredTunnelId, interfaceName: identity.interfaceName };
>>>>>>> 7d73ee95 (fix(capacity): connect durable metering, accounting and restart recovery)
    },
    establishTunnel: async (tunnelConfig) => {
      if (!tunnelPlane) {
        throw new Error(
          'tunnel control plane is not configured; capacity provisioning requires a tunnel',
        );
      }
      const configuration = toTunnelConfiguration(tunnelConfig);
      const connection = await tunnelPlane.connect({ configuration });

      try {
        if (!connection.tunnelId) {
          throw new Error(
            'tunnel control plane returned no tunnelId; cannot establish tunnel interface identity',
          );
        }

        // Resolve the actual interface identity from the authoritative tunnel control-plane
        // result. The acquisition-supplied interfaceName is a request, not proof, and a
        // generic `owned` status does not identify which interface was inspected. Identity
        // must come from the provider's per-tunnel record and/or the connect result, must
        // name this exact tunnel, must agree wherever both are present, and the inspected
        // interface must be owned. Otherwise fail closed: byte counters, routes and HTTPS
        // probing must never be bound to an unverified interface.
        let actualInterfaceName: string | undefined;
        if (typeof tunnelPlane.inspectInterfaceIdentity === 'function') {
          const identity = await tunnelPlane.inspectInterfaceIdentity(connection.tunnelId);
          if (!identity || identity.tunnelId !== connection.tunnelId || !identity.interfaceName) {
            throw new Error(
              `tunnel control plane could not establish the actual interface identity for tunnel ${connection.tunnelId}; refusing to bind counters or verification to an unverified interface`,
            );
          }
          if (identity.status !== 'owned') {
            throw new Error(
              `tunnel ${connection.tunnelId} interface ${identity.interfaceName} is not owned by this tunnel (status: ${identity.status}); refusing to bind counters or verification to an unowned interface`,
            );
          }
          actualInterfaceName = identity.interfaceName;
        }
        if (typeof connection.interfaceName === 'string' && connection.interfaceName.length > 0) {
          if (
            actualInterfaceName !== undefined &&
            connection.interfaceName !== actualInterfaceName
          ) {
            throw new Error(
              `tunnel control plane identity mismatch for tunnel ${connection.tunnelId}: connect result names ${connection.interfaceName} but provider identity names ${actualInterfaceName}; refusing to bind counters or verification`,
            );
          }
          actualInterfaceName = connection.interfaceName;
        }
        if (actualInterfaceName === undefined) {
          throw new Error(
            `tunnel control plane did not return an actual interface identity for tunnel ${connection.tunnelId}; refusing to bind counters or verification to an unverified interface`,
          );
        }
        if (typeof tunnelPlane.inspectInterface === 'function') {
          const interfaceStatus = await tunnelPlane.inspectInterface();
          if (interfaceStatus !== 'owned') {
            throw new Error(
              `tunnel ${connection.tunnelId} interface is not owned by this tunnel (status: ${interfaceStatus}); refusing to bind counters or verification to an unowned interface`,
            );
          }
        }

        // Store the destinationPrefix from tunnel config parameters only. Do not fall back to
        // remoteEndpoint.host (the tunnel peer) — routing the peer through its own tunnel
        // would be recursive. If no destinationPrefix is configured, provisioning fails closed.
        tunnelRecords.set(connection.tunnelId, {
          tunnelId: connection.tunnelId,
          tunnelConfig,
          interfaceName: actualInterfaceName,
          destinationPrefix:
            typeof tunnelConfig.parameters.destinationPrefix === 'string'
              ? tunnelConfig.parameters.destinationPrefix
              : undefined,
        });
        return {
          success: true,
          tunnelId: connection.tunnelId,
          interfaceName: actualInterfaceName,
        };
      } catch (error) {
        // Identity validation failed after connect: tear down this exact just-connected
        // tunnel (still the plane's managed tunnel) so it is not leaked unaccounted for.
        // A different tunnel now managed by the plane is never touched.
        const current = tunnelPlane.activeTunnel ?? tunnelPlane.managedTunnel;
        if (current === connection.tunnelId) {
          await tunnelPlane.rollback().catch(() => false);
        }
        throw error;
      }
    },
    installRoute: async (tunnelId: string, destinationPrefix: string) => {
      const record = tunnelRecords.get(tunnelId);
      if (!record) {
        throw new Error(`no tunnel record for tunnelId: ${tunnelId}`);
      }
      const interfaceName = resolveInterfaceName(tunnelId) ?? '';
      if (!interfaceName) {
        throw new Error(
          `tunnel ${tunnelId} has no established interface identity; cannot install route`,
        );
      }
      const plan = buildTunnelRoutePlan(tunnelId, interfaceName, destinationPrefix);
      const applied = await routing.applyPlan(plan);
      return applied.verification.status === 'succeeded';
    },
    rollbackRoute: async (tunnelId: string, destinationPrefix: string) => {
      const record = tunnelRecords.get(tunnelId);
      if (!record) return false;
      const interfaceName = resolveInterfaceName(tunnelId) ?? '';
      if (!interfaceName) return false;
      const plan = buildTunnelRoutePlan(tunnelId, interfaceName, destinationPrefix);
      return await routing.rollbackPlan(plan);
    },
    verifyEgress: async (tunnelId, destination) => {
      const parsedDestination = parseDestination(destination);
      const context = createRuntimeContext({
        runtimeId,
        correlationId: '',
        mode: 'live',
        deadline: new Date(Date.now() + 30_000).toISOString(),
        securityContext: { trusted: true, principal: runtimeId },
      });

      // Use an injected probe when available (testing), otherwise bind verification to the
      // actual provisioned tunnel interface so the result proves the requested destination was
      // reached through the intended path, not merely some host route. Tunnel-peer reachability
      // is checked at tunnel establishment and must not gate external destination verification.
      if (customDestinationProbe) {
        // Even with an injected probe, verification is only meaningful for a tunnel whose
        // actual interface identity was established from the control plane at connect time.
        if (!resolveInterfaceName(tunnelId)) {
          return {
            verified: false,
            egressVerified: false,
            verifiedAt: new Date().toISOString(),
            failureReason: `no established interface identity recorded for tunnel ${tunnelId}; cannot bind destination verification to the provisioned path`,
          };
        }
        const outcome = await customDestinationProbe(parsedDestination, context);
        return {
          verified: outcome.status === 'reachable',
          egressVerified: outcome.status === 'reachable',
          verifiedAt: new Date().toISOString(),
          ...(outcome.latencyMs !== undefined ? { latencyMs: outcome.latencyMs } : {}),
          ...(outcome.status !== 'reachable' ? { failureReason: outcome.reason } : {}),
        };
      }

      // Tunnel-interface-bound production verification. The interface name is resolved from the
      // authoritative tunnel record, never inferred from a tunnel ID.
      const interfaceName = resolveInterfaceName(tunnelId);
      if (!interfaceName) {
        return {
          verified: false,
          egressVerified: false,
          verifiedAt: new Date().toISOString(),
          failureReason: `no interface name recorded for tunnel ${tunnelId}; cannot bind destination verification to the provisioned path`,
        };
      }

      // HTTPS destination verification bound to the actual tunnel interface via SO_BINDTODEVICE.
      // The probe resolves hostnames through the system DNS resolver, passes the resolved IP to
      // curl via --resolve (preserving the original hostname for SNI and the Host header), and
      // binds the socket to the named interface. CIDRs are probed at a usable host address within
      // the prefix. Certificate validation, SNI and an HTTP response are all required; only
      // `reachable` counts as verified egress. There is no silent fallback to an unbound
      // connection.
      const probeOptions: LinuxHttpsDestinationProbeOptions = {
        port: parsedDestination.port ?? 443,
        interfaceName,
        path: '/',
        ...(netns !== undefined ? { netns } : {}),
      };
      const httpsVerify = createLinuxHttpsDestinationVerifier(probeOptions);
      const outcome = await httpsVerify(parsedDestination, context);

      // Fail closed: only a proven `reachable` result through the bound interface counts as
      // verified egress. `degraded` (non-2xx), `failed` (TLS/connection), `unknown` (probe
      // could not run) all mean egress is not proven through the intended path.
      return {
        verified: outcome.status === 'reachable',
        egressVerified: outcome.status === 'reachable',
        verifiedAt: new Date().toISOString(),
        ...(outcome.latencyMs !== undefined ? { latencyMs: outcome.latencyMs } : {}),
        ...(outcome.status !== 'reachable'
          ? {
              failureReason:
                outcome.reason ??
                `destination ${destination} not reachable through tunnel interface ${interfaceName}`,
            }
          : {}),
      };
    },
    usageCounterReader,
    // Use the real decision epoch from the PrivilegedMutationBoundary, not a constant.
    getDecisionEpoch: mutationBoundary ? () => mutationBoundary.currentEpoch() : () => 1,
    mutationBoundary,
    generateFencingToken: () => randomUUID(),
    runtimeId,
    requireDurableAccounting: requireDurableStores,
  });

  const adapter = createCapacityProvisioningRuntimeAdapter({
    service,
    runtimeId,
  });

  return {
    service,
    entitlementStore,
    adapters,
    sharedInfrastructureAdapter,
    adapter,
    registerIn(registryParam: RuntimeAdapterRegistry): void {
      registryParam.register(adapter);
    },
    /**
     * Replicates the plan owner's entitlement records for the authorized gateways from the
     * host-held gateway-selection entitlement file into the capacity entitlement store.
     * This mints nothing: records are copied verbatim (validated by the store on `put`)
     * from the issuer-written file the gateway selection plane already enforces, so the
     * same issuer record governs both planes. Per-gateway refusals are reported, never
     * hidden behind a count.
     */
    async importGatewayEntitlements(
      entitlementFile: string,
    ): Promise<{ imported: number; unavailable: readonly string[] }> {
      const source = createFileEntitlementSource(entitlementFile);
      const unavailable: string[] = [];
      let imported = 0;
      for (const gatewayId of authorizedGatewayIds) {
        const evidence = source(gatewayId);
        if ('unavailable' in evidence) {
          unavailable.push(evidence.unavailable);
          continue;
        }
        try {
          await entitlementStore.put(evidence.entitlement);
          imported += 1;
        } catch (error) {
          unavailable.push(
            `entitlement for gateway ${gatewayId} was rejected: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
      return { imported, unavailable };
    },
    provisioningRequest(input: {
      tenantId: string;
      planId: string;
      targetThroughputMbps: number;
      durationDays: number;
      region?: string;
      correlationId?: string;
      destinationPrefix?: string;
    }): ProvisioningRequest {
      return {
        tenantId: input.tenantId,
        planId: input.planId,
        targetThroughputMbps: input.targetThroughputMbps,
        durationDays: input.durationDays,
        ...(input.region !== undefined ? { region: input.region } : {}),
        ...(input.correlationId !== undefined ? { correlationId: input.correlationId } : {}),
        ...(input.destinationPrefix !== undefined
          ? { destinationPrefix: input.destinationPrefix }
          : {}),
      };
    },
  };
}
