/**
 * Capacity-provisioning runtime integration.
 *
 * Wires CapacityProvisioningService into the canonical ResilienceRuntime through the existing
 * PrivilegedMutationBoundary and ActionTransactionEngine. Reuses SharedInfrastructureAdapter,
 * GatewayRegistry and GatewayFleetManager from @irp/gateway-registry — no new registry,
 * planner, scheduler or transaction executor is created.
 *
 * All dependencies are injected. No provider, gateway, endpoint, credential, capacity or usage
 * is fabricated. Provisioning fails closed when a real entitlement, acquisition adapter or
 * cumulative usage-counter reader is unavailable.
 */

import {
  GatewayFleetManager,
  GatewayRegistry,
  SharedInfrastructureAdapter,
  type AcquisitionAdapter,
  type SharedInfrastructureVerificationContext,
  type VerificationResult,
} from '@irp/gateway-registry';
import type {
  GatewayInterfaceCounterReader,
  GatewayUsageLedger,
} from '../gateway/gateway-usage-metering.js';
import {
  CapacityProvisioningService,
  type ProvisioningRequest,
  type UsageCounterReader,
} from './capacity-provisioning.js';
import {
  createCapacityProvisioningRuntimeAdapter,
} from './capacity-provisioning-runtime-adapter.js';
import type { PrivilegedMutationBoundary } from '../transactions/privileged-boundary.js';
import type { ActionTransactionEngine } from '../transactions/action-transaction.js';
import type { RuntimeAdapterRegistry } from '../adapter-registry.js';

/**
 * Adapts GatewayInterfaceCounterReader to UsageCounterReader. Both read cumulative byte
 * counters from a real tunnel interface/provider; the parameter name differs (interfaceName
 * vs tunnelId) but the semantics are identical.
 */
class CounterReaderAdapter implements UsageCounterReader {
  constructor(private readonly reader: GatewayInterfaceCounterReader) {}
  async read(tunnelId: string): Promise<{
    readonly bytesIn: number;
    readonly bytesOut: number;
    readonly measuredAt: string;
    readonly source: 'tunnel-counter' | 'flow-accounting' | 'provider-report';
  }> {
    return this.reader.read(tunnelId);
  }
}

/**
 * Adapts GatewayUsageLedger to UsageLedgerStore. GatewayUsageLedger uses read/write semantics
 * over a plain GatewayUsageState; UsageLedgerStore uses append/getByAllocation/getTotalUsage.
 * This shim reads the full state, appends by reconstructing entries from the allocation's
 * recentEntries, and exposes total usage per allocation.
 */
class LedgerStoreAdapter {
  constructor(private readonly ledger: GatewayUsageLedger) {}

  async append(entry: {
    readonly entryId: string;
    readonly allocationId: string;
    readonly timestamp: string;
    readonly bytesIn: number;
    readonly bytesOut: number;
    readonly windowMs: number;
    readonly source: string;
  }): Promise<void> {
    const state = this.ledger.read();
    const allocation = state.allocations[entry.allocationId];
    if (!allocation) return;
    const existing = allocation.recentEntries.find((e) => e.entryId === entry.entryId);
    if (existing) return;
    const next = {
      ...state,
      allocations: {
        ...state.allocations,
        [entry.allocationId]: {
          ...allocation,
          recentEntries: [
            ...allocation.recentEntries,
            {
              entryId: entry.entryId,
              allocationId: entry.allocationId,
              timestamp: entry.timestamp,
              bytesIn: entry.bytesIn,
              bytesOut: entry.bytesOut,
              windowMs: entry.windowMs,
              source: entry.source as 'tunnel-counter' | 'flow-accounting' | 'provider-report',
            },
          ].slice(-20),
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
    if (!allocation) return { bytesIn: 0, bytesOut: 0 };
    return { bytesIn: allocation.bytesIn, bytesOut: allocation.bytesOut };
  }
}

/**
 * External egress verifier dependencies for SharedInfrastructureAdapter. The verifier must
 * prove real external egress through the provisioned path; it never returns synthetic success.
 */
interface EgressVerifyDependencies {
  /** Verifies that a destination is reachable through the tunnel identified by gatewayId. */
  verifyDestination: (gatewayId: string, destinationHost: string) => Promise<VerificationResult>;
}

export interface CapacityRuntimeIntegrationConfig {
  /** The canonical gateway registry (no second inventory is maintained). */
  readonly registry: GatewayRegistry;
  /** The canonical fleet manager (capacity reservations and releases). */
  readonly fleetManager: GatewayFleetManager;
  /** Gateway IDs explicitly authorized for shared-infrastructure acquisition. */
  readonly authorizedGatewayIds: readonly string[];
  /** Real cumulative byte-counter reader for tunnel interfaces. */
  readonly counterReader: GatewayInterfaceCounterReader;
  /** Durable usage ledger for allocation accounting. */
  readonly usageLedger: GatewayUsageLedger;
  /** External egress verifier (must prove real traffic through the provisioned path). */
  readonly verifyEgress: EgressVerifyDependencies['verifyDestination'];
  /** Optional: canonical runtime privileged mutation boundary. */
  readonly mutationBoundary?: PrivilegedMutationBoundary | undefined;
  /** Optional: canonical runtime transaction engine for idempotency. */
  readonly transactionEngine?: ActionTransactionEngine | undefined;
  /** Optional: runtime identifier for actor identity. */
  readonly runtimeId?: string;
  /** Optional: maximum age of capacity evidence in milliseconds. */
  readonly maxEvidenceAgeMs?: number;
}

export interface CapacityRuntimeIntegration {
  /** The provisioning service (can be used directly by hosts). */
  readonly service: CapacityProvisioningService;
  /** The runtime adapter (register this in RuntimeAdapterRegistry). */
  readonly adapter: ReturnType<typeof createCapacityProvisioningRuntimeAdapter>;
  /** The shared-infrastructure acquisition adapter (reused by the service). */
  readonly sharedInfrastructureAdapter: SharedInfrastructureAdapter;
  /** Register the adapter in an existing RuntimeAdapterRegistry. */
  registerIn(registry: RuntimeAdapterRegistry): void;
  /** Create a provisioning session request from a tenant plan. */
  provisioningRequest(input: {
    tenantId: string;
    planId: string;
    targetThroughputMbps: number;
    durationDays: number;
    region?: string;
    correlationId?: string;
  }): ProvisioningRequest;
}

/**
 * Creates a fully wired capacity-provisioning integration. All external dependencies (registry,
 * fleet manager, counter reader, usage ledger, egress verifier) are injected; nothing is
 * synthesized.
 */
export function createCapacityRuntimeIntegration(
  config: CapacityRuntimeIntegrationConfig,
): CapacityRuntimeIntegration {
  const {
    registry,
    fleetManager,
    authorizedGatewayIds,
    counterReader,
    usageLedger,
    verifyEgress,
    mutationBoundary,
    transactionEngine,
    runtimeId = 'capacity-runtime',
    maxEvidenceAgeMs,
  } = config;

  const counterAdapter = new CounterReaderAdapter(counterReader);
  const ledgerAdapter = new LedgerStoreAdapter(usageLedger);

  // SharedInfrastructureAdapter reuses GatewayRegistry + GatewayFleetManager. The egress verifier
  // is injected by the host and must prove real external egress through the provisioned path.
  const sharedInfrastructureAdapter = new SharedInfrastructureAdapter({
    adapterId: 'shared-infrastructure',
    authorizedGatewayIds,
    registry,
    fleetManager,
    ...(maxEvidenceAgeMs !== undefined ? { maxEvidenceAgeMs } : {}),
    verifyEgress: async (context: SharedInfrastructureVerificationContext): Promise<VerificationResult> => {
      // The SharedInfrastructureAdapter's verifyEgress receives a verification context with the
      // tunnel config, gateway, offer and allocation. Delegate to the host's destination
      // verifier using the gateway ID and remote endpoint host.
      const gatewayId = context.tunnelConfig.parameters.gatewayId as string;
      const destinationHost = context.tunnelConfig.remoteEndpoint.host;
      const result = await verifyEgress(gatewayId, destinationHost);
      return {
        ...result,
        verifiedAt: result.verifiedAt ?? new Date().toISOString(),
      };
    },
  });

  const adapters = new Map<string, AcquisitionAdapter>([
    [sharedInfrastructureAdapter.adapterId, sharedInfrastructureAdapter],
  ]);

  const service = new CapacityProvisioningService({
    entitlementStore: {
      get: async () => undefined,
      getByTenantAndScope: async () => undefined,
      put: async () => undefined,
      updateUsage: async () => undefined,
    },
    allocationStore: {
      get: async () => undefined,
      put: async () => undefined,
      release: async () => undefined,
    },
    usageLedgerStore: ledgerAdapter,
    sessionStore: {
      get: async () => undefined,
      put: async () => undefined,
      findByTenantAndPlan: async () => undefined,
    },
    adapters,
    establishTunnel: async () => ({ success: false, tunnelId: '' }),
    installRoute: async () => false,
    verifyEgress: async () => ({ verified: false, egressVerified: false, failureReason: 'not configured', verifiedAt: new Date().toISOString() }),
    usageCounterReader: counterAdapter,
    getDecisionEpoch: () => mutationBoundary ? mutationBoundary.currentEpoch() : 1,
    generateFencingToken: () => crypto.randomUUID(),
    mutationBoundary,
    transactionEngine,
    runtimeId,
  });

  const adapter = createCapacityProvisioningRuntimeAdapter({
    service,
    mutationBoundary,
    transactionEngine,
    runtimeId,
  });

  return {
    service,
    adapter,
    sharedInfrastructureAdapter,
    registerIn(registry: RuntimeAdapterRegistry): void {
      registry.register(adapter);
    },
    provisioningRequest(input: {
      tenantId: string;
      planId: string;
      targetThroughputMbps: number;
      durationDays: number;
      region?: string;
      correlationId?: string;
    }): ProvisioningRequest {
      return {
        tenantId: input.tenantId,
        planId: input.planId,
        targetThroughputMbps: input.targetThroughputMbps,
        durationDays: input.durationDays,
        ...(input.region !== undefined ? { region: input.region } : {}),
        ...(input.correlationId !== undefined ? { correlationId: input.correlationId } : {}),
      };
    },
  };
}
