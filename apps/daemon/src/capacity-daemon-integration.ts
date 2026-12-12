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
import {
  CapacityProvisioningService,
  createCapacityProvisioningRuntimeAdapter,
  createRuntimeContext,
  type ProvisioningRequest,
  type UsageCounterReader,
  type RuntimeAdapterRegistry,
  type CanonicalNetworkControlPlane,
  type CanonicalTunnelControlPlane,
  type GatewayRegistrySelectionPlane,
  type EntitlementStore,
  type CapacityProvisioningDependencies,
  InMemoryEntitlementStore,
  InMemoryAllocationStore,
  InMemoryUsageLedgerStore,
  InMemoryProvisioningSessionStore,
} from '@irp/resilience-runtime';
import { createLinuxInterfaceCounterReader } from '@irp/linux-client/dist/linux-interface-counters.js';
import {
  type RoutePlan,
  type Route,
  parseDestination,
  type RoutingEngine,
} from '@irp/routing';
import type { TunnelConfiguration, TunnelProtocol, TunnelCapability } from '@irp/tunnel';

/**
 * Maps a tunnel ID to its tunnel configuration so route installation/rollback can look up
 * the interface name and destination.
 */
interface TunnelRecord {
  tunnelId: string;
  tunnelConfig: CapacityProvisioningDependencies['establishTunnel'] extends (config: infer T) => unknown ? T : never;
  destinationPrefix: string;
}

/**
 * Converts a capacity-provisioning TunnelConfig into a tunnel-package TunnelConfiguration
 * for the canonical tunnel control plane.
 */
function toTunnelConfiguration(
  tunnelConfig: CapacityProvisioningDependencies['establishTunnel'] extends (config: infer T) => unknown ? T : never,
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
    ...((addressFamily === 'ipv4' || addressFamily === 'dual') ? ['ipv4' as TunnelCapability] : []),
    ...((addressFamily === 'ipv6' || addressFamily === 'dual') ? ['ipv6' as TunnelCapability] : []),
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
    routingMode: ((tunnelConfig.parameters.routingMode as
      | 'fullTunnel'
      | 'splitTunnel') ?? 'splitTunnel'),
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
  readonly adapters: Map<string, unknown>;
  /** The runtime adapter (register this in RuntimeAdapterRegistry). */
  readonly adapter: ReturnType<typeof createCapacityProvisioningRuntimeAdapter>;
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
 * Adapts GatewayInterfaceCounterReader to UsageCounterReader. Both read cumulative byte
 * counters from a real tunnel interface/provider; the parameter name differs (interfaceName
 * vs tunnelId) but the semantics are identical.
 */
class CounterReaderAdapter implements UsageCounterReader {
  constructor(private readonly reader: ReturnType<typeof createLinuxInterfaceCounterReader>) {}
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
 * Creates a fully wired capacity-provisioning integration for the daemon.
 *
 * All route/DNS mutations go through the canonical Linux control planes. The route
 * installation uses RoutingEngine.applyPlan(); route rollback uses RoutingEngine.rollbackPlan();
 * egress verification uses CanonicalNetworkControlPlane.verifyDestination().
 */
export function createCapacityDaemonIntegration(
  config: CapacityDaemonIntegrationConfig,
): CapacityDaemonIntegration {
  const {
    tunnelPlane,
    routing,
    networkControlPlane,
    runtimeId = 'capacity-daemon',
    netns,
    // gatewaySelection, stateDirectory, authorizedGatewayIds are accepted for future
    // gateway/plumbing integration but are not yet wired into the capacity service flow.
    gatewaySelection: _gatewaySelection,
    stateDirectory: _stateDirectory,
    authorizedGatewayIds: _authorizedGatewayIds,
  } = config;

  const tunnelRecords = new Map<string, TunnelRecord>();
  const entitlementStore = new InMemoryEntitlementStore();
  const allocationStore = new InMemoryAllocationStore();
  const usageLedgerStore = new InMemoryUsageLedgerStore();
  const sessionStore = new InMemoryProvisioningSessionStore();
  const adapters = new Map<string, unknown>();

  const counterReader = config.usageCounterReader ?? createLinuxInterfaceCounterReader(netns);
  const usageCounterReader: UsageCounterReader = config.usageCounterReader
    ? (config.usageCounterReader as UsageCounterReader)
    : new CounterReaderAdapter(counterReader);

  const service = new CapacityProvisioningService({
    entitlementStore,
    allocationStore,
    usageLedgerStore,
    sessionStore,
    adapters: adapters as unknown as CapacityProvisioningDependencies['adapters'],
    establishTunnel: async (tunnelConfig) => {
      if (!tunnelPlane) {
        throw new Error('tunnel control plane is not configured; capacity provisioning requires a tunnel');
      }
      const configuration = toTunnelConfiguration(tunnelConfig);
      const connection = await tunnelPlane.connect({ configuration });
      tunnelRecords.set(connection.tunnelId, {
        tunnelId: connection.tunnelId,
        tunnelConfig,
        destinationPrefix: tunnelConfig.remoteEndpoint.host,
      });
      return { success: true, tunnelId: connection.tunnelId };
    },
    installRoute: async (tunnelId: string, destinationPrefix: string) => {
      const record = tunnelRecords.get(tunnelId);
      if (!record) {
        throw new Error(`no tunnel record for tunnelId: ${tunnelId}`);
      }
      const interfaceName =
        typeof record.tunnelConfig.parameters.interfaceName === 'string'
          ? record.tunnelConfig.parameters.interfaceName
          : '';
      if (!interfaceName) {
        throw new Error(`tunnel ${tunnelId} has no interface name; cannot install route`);
      }
      const plan = buildTunnelRoutePlan(tunnelId, interfaceName, destinationPrefix);
      const applied = await routing.applyPlan(plan);
      return applied.verification.status === 'succeeded';
    },
    rollbackRoute: async (tunnelId: string, destinationPrefix: string) => {
      const record = tunnelRecords.get(tunnelId);
      if (!record) return false;
      const interfaceName =
        typeof record.tunnelConfig.parameters.interfaceName === 'string'
          ? record.tunnelConfig.parameters.interfaceName
          : '';
      if (!interfaceName) return false;
      const plan = buildTunnelRoutePlan(tunnelId, interfaceName, destinationPrefix);
      return await routing.rollbackPlan(plan);
    },
    verifyEgress: async (tunnelId, destination) => {
      if (!tunnelPlane) {
        return {
          verified: false,
          egressVerified: false,
          verifiedAt: new Date().toISOString(),
          failureReason: 'tunnel control plane is not configured',
        };
      }
      // Verify the tunnel is healthy first.
      const tunnelHealthy = await tunnelPlane.verify(tunnelId).catch(() => false);
      if (!tunnelHealthy) {
        return {
          verified: false,
          egressVerified: false,
          verifiedAt: new Date().toISOString(),
          failureReason: `tunnel ${tunnelId} is not healthy`,
        };
      }
      // Verify the external destination is reachable through the canonical verifier.
      if (networkControlPlane.verifyDestination) {
        const parsedDestination = parseDestination(destination);
        const context = createRuntimeContext({
          runtimeId,
          correlationId: '',
          mode: 'live',
          deadline: new Date(Date.now() + 30_000).toISOString(),
          securityContext: { trusted: true, principal: runtimeId },
        });
        const outcome = await networkControlPlane.verifyDestination(parsedDestination, context);
        return {
          verified: outcome.status === 'reachable',
          egressVerified: outcome.status === 'reachable',
          verifiedAt: new Date().toISOString(),
          ...(outcome.latencyMs !== undefined ? { latencyMs: outcome.latencyMs } : {}),
          ...(outcome.status !== 'reachable' ? { failureReason: outcome.reason } : {}),
        };
      }
      return {
        verified: false,
        egressVerified: false,
        verifiedAt: new Date().toISOString(),
        failureReason: 'no destination verifier configured',
      };
    },
    usageCounterReader,
    getDecisionEpoch: () => 1,
    generateFencingToken: () => randomUUID(),
    runtimeId,
  });

  const adapter = createCapacityProvisioningRuntimeAdapter({
    service,
    runtimeId,
  });

  return {
    service,
    entitlementStore,
    adapters,
    adapter,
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
