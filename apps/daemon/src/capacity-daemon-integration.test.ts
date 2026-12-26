/**
 * Daemon-level integration tests for CapacityProvisioningRuntimeAdapter.
 *
 * Proves the real daemon composition discovers and invokes the capacity-provisioning adapter
 * through the canonical RuntimeAdapterRegistry, and that failures at tunnel, route, DNS/egress
 * verification stages trigger verified rollback. Covers idempotency, restart recovery and release.
 *
 * No provider, gateway, endpoint, credential, capacity or usage is fabricated. Tests use
 * in-memory stores and stubbed control planes; provisioning fails closed without a real
 * entitlement, adapter, tunnel or counter reader.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import {
  RuntimeAdapterRegistry,
  type RuntimeContext,
  type ActionPlan,
  type ActionExecution,
  type UsageCounterReader,
  type CanonicalDestinationOutcome,
  type GatewayUsageState,
  type GatewayUsageLedger,
  type ProvisioningSession,
  type ProvisioningSessionStore,
  type AllocationStore,
} from '@irp/resilience-runtime';
import type { RoutingDestination } from '@irp/routing';
import type { KillSwitch } from '@irp/tunnel';
import {
  createCapacityDaemonIntegration,
  type CapacityDaemonIntegration,
  type CapacityDaemonIntegrationConfig,
  LedgerStoreAdapter,
} from './capacity-daemon-integration.js';

// ── Test doubles ──────────────────────────────────────────────────────────────

interface TunnelControlPlaneStub {
  configured: boolean;
  activeTunnel: string | undefined;
  managedTunnel: string | undefined;
  connectCalls: number;
  adoptCalls: number;
  rollbackCalls: number;
  connectError: Error | undefined;
  verifyResult: boolean;
  /** The actual interface the provider established, distinct from any requested name. */
  actualInterfaceName: string;
  getKillSwitch: () => KillSwitch;
  connect: (request?: { providerId?: string; configuration?: unknown }) => Promise<{
    tunnelId: string;
    providerId: string;
    connectionId: string;
    interfaceName?: string;
  }>;
  verify: (tunnelId: string) => Promise<boolean>;
  rollback: () => Promise<boolean>;
  adopt: (configuration?: unknown) => Promise<{ tunnelId: string }>;
  inspectInterface: () => Promise<'absent' | 'owned' | 'foreign'>;
  inspectInterfaceIdentity: (
    tunnelId: string,
  ) => Promise<
    { tunnelId: string; interfaceName: string; status: 'absent' | 'owned' | 'foreign' } | undefined
  >;
}

function makeTunnelControlPlane(
  overrides: {
    connectResult?: {
      tunnelId: string;
      providerId: string;
      connectionId: string;
      interfaceName?: string;
    };
    connectError?: Error;
    verifyResult?: boolean;
    actualInterfaceName?: string;
  } = {},
): TunnelControlPlaneStub {
  const verifyResult = overrides.verifyResult ?? true;
  const stub: TunnelControlPlaneStub = {
    configured: true,
    getKillSwitch: () => ({}) as unknown as KillSwitch,
    activeTunnel: undefined,
    managedTunnel: undefined,
    connectCalls: 0,
    adoptCalls: 0,
    rollbackCalls: 0,
    connectError: overrides.connectError,
    verifyResult,
    actualInterfaceName: overrides.actualInterfaceName ?? 'wg-actual0',
    connect: async (_request?: { providerId?: string; configuration?: unknown }) => {
      if (stub.connectError) throw stub.connectError;
      stub.connectCalls += 1;
      const result = overrides.connectResult ?? {
        tunnelId: 'tunnel-test-1',
        providerId: 'provider-test-1',
        connectionId: 'conn-test-1',
        interfaceName: stub.actualInterfaceName,
      };
      stub.activeTunnel = result.tunnelId;
      stub.managedTunnel = result.tunnelId;
      return result;
    },
    verify: async (_tunnelId: string) => stub.verifyResult,
    adopt: async (_configuration?: unknown) => {
      stub.adoptCalls += 1;
      const tunnelId = 'tunnel-adopted-1';
      stub.activeTunnel = tunnelId;
      stub.managedTunnel = tunnelId;
      return { tunnelId };
    },
    rollback: async () => {
      stub.rollbackCalls += 1;
      stub.activeTunnel = undefined;
      stub.managedTunnel = undefined;
      return true;
    },
    inspectInterface: async () => 'owned',
    inspectInterfaceIdentity: async (tunnelId: string) =>
      stub.activeTunnel === tunnelId
        ? { tunnelId, interfaceName: stub.actualInterfaceName, status: 'owned' as const }
        : undefined,
  };
  return stub;
}

interface NetworkControlPlaneStub {
  verifyDestinationError: Error | undefined;
  verifyDestinationResult: {
    status: 'reachable' | 'failed' | 'unknown';
    reason?: string;
    latencyMs?: number;
  };
  verifyDestination: (
    _destination: unknown,
    _context: unknown,
  ) => Promise<{
    status: 'reachable' | 'failed' | 'unknown';
    reason?: string;
    latencyMs?: number;
  }>;
}

function makeNetworkControlPlane(
  overrides: {
    verifyDestinationResult?: {
      status: 'reachable' | 'failed' | 'unknown';
      reason?: string;
      latencyMs?: number;
    };
    verifyDestinationError?: Error;
  } = {},
): NetworkControlPlaneStub {
  const verifyDestinationResult = overrides.verifyDestinationResult ?? {
    status: 'reachable',
    latencyMs: 5,
  };
  const stub: NetworkControlPlaneStub = {
    verifyDestinationError: overrides.verifyDestinationError,
    verifyDestinationResult,
    verifyDestination: async (_destination: unknown, _context: unknown) => {
      if (stub.verifyDestinationError) throw stub.verifyDestinationError;
      return stub.verifyDestinationResult;
    },
  };
  return stub;
}

interface RoutingEngineStub {
  applyPlanError: Error | undefined;
  applyPlanResult: { verification: { status: 'succeeded' | 'failed' } };
  rollbackPlanResult: boolean;
  rollbackPlanError: Error | undefined;
  applyPlan: (plan: unknown) => Promise<{ verification: { status: 'succeeded' | 'failed' } }>;
  rollbackPlan: (plan: unknown) => Promise<boolean>;
}

function makeRoutingEngine(
  overrides: {
    applyPlanResult?: { verification: { status: 'succeeded' | 'failed' } };
    applyPlanError?: Error;
    rollbackPlanResult?: boolean;
    rollbackPlanError?: Error;
  } = {},
): RoutingEngineStub {
  const applyPlanResult = overrides.applyPlanResult ?? { verification: { status: 'succeeded' } };
  const rollbackPlanResult = overrides.rollbackPlanResult ?? true;
  const stub: RoutingEngineStub = {
    applyPlanError: overrides.applyPlanError,
    applyPlanResult,
    rollbackPlanResult,
    rollbackPlanError: overrides.rollbackPlanError,
    applyPlan: async (_plan: unknown) => {
      if (stub.applyPlanError) throw stub.applyPlanError;
      return stub.applyPlanResult;
    },
    rollbackPlan: async (_plan: unknown) => {
      if (stub.rollbackPlanError) throw stub.rollbackPlanError;
      return stub.rollbackPlanResult;
    },
  };
  return stub;
}

function makeContext(overrides: Partial<RuntimeContext> = {}): RuntimeContext {
  const now = new Date().toISOString();
  return {
    runtimeId: 'runtime-1',
    correlationId: 'corr-1',
    mode: 'live',
    deadline: new Date(Date.now() + 60_000).toISOString(),
    policySnapshot: {
      id: 'ps-1',
      schemaVersion: 1,
      createdAt: now,
      source: 'test',
      metadata: {},
      policy: {
        allowedActions: ['tunnel_switch', 'route_change', 'provider_switch'],
        deniedActions: [],
        capabilityRequirements: {},
        securityConstraints: [],
        actionBudget: 10,
        maxConcurrentActions: 1,
        confidenceThreshold: 0.5,
        telemetryFreshnessMs: 5000,
        simulationOnly: false,
        failClosed: true,
      },
    },
    capabilitySnapshot: {
      id: 'cs-1',
      schemaVersion: 1,
      createdAt: now,
      source: 'test',
      metadata: {},
      capabilities: ['tunnel.write', 'route.write', 'network.route'],
      trusted: true,
    },
    observationSnapshot: undefined,
    cancelled: false,
    securityContext: { trusted: true, principal: 'test' },
    configuration: {
      enabled: true,
      mode: 'live',
      cycleIntervalMs: 30_000,
      maxActionsPerCycle: 1,
      maxConcurrentActions: 1,
      observationFreshnessMs: 5000,
      decisionTimeoutMs: 30_000,
      verificationTimeoutMs: 30_000,
      recoveryTimeoutMs: 30_000,
      persistenceMode: 'memory',
      replayEnabled: false,
    },
    ...overrides,
  } as unknown as RuntimeContext;
}

function makePlan(metadata?: Record<string, unknown>, destinationPrefix?: string): ActionPlan {
  return {
    id: 'plan-1',
    schemaVersion: 1,
    createdAt: new Date().toISOString(),
    correlationId: 'corr-1',
    source: 'test',
    metadata: {
      ...(metadata ?? {}),
      ...(destinationPrefix !== undefined ? { destinationPrefix } : {}),
    },
    selectedAction: {
      id: 'action-1',
      schemaVersion: 1,
      createdAt: new Date().toISOString(),
      correlationId: 'corr-1',
      source: 'test',
      metadata: {},
      intent: 'tunnel_switch',
      expectedBenefit: 1,
      risk: 0.2,
      confidence: 1,
      requiredCapabilities: ['tunnel.write', 'route.write'],
      dependencies: [],
      postconditions: [],
      verificationRequirements: [],
      rollbackStrategy: 'compensate',
      rejectionReasons: [],
    },
    alternatives: [],
    rejectionReasons: [],
    expectedBenefit: 1,
    risk: 0.2,
    confidence: 1,
    policyResult: { allowed: true, reasons: [], requiredCapabilities: [] },
    requiredCapabilities: ['tunnel.write', 'route.write'],
    dependencies: [],
    expectedPostconditions: [],
    verificationRequirements: [],
    rollbackStrategy: 'compensate',
  } as unknown as ActionPlan;
}

function setupProvisioning(integration: CapacityDaemonIntegration): void {
  insertEntitlement(integration);
  insertTestAdapter(integration);
}

function insertEntitlement(integration: CapacityDaemonIntegration): void {
  integration.entitlementStore.put({
    entitlementId: 'ent-1',
    tenantId: 'tenant-1',
    planId: 'plan-1',
    scope: 'bandwidth.mbps.10.region.us',
    quotaBytes: 10_000_000_000_000,
    usedBytes: 0,
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    renewal: { autoRenew: false },
    status: 'active',
  } as never);
}

function insertTestAdapter(integration: CapacityDaemonIntegration): void {
  integration.adapters.set('shared-infrastructure', {
    // Must match the map key: the service records adapter.adapterId on the session
    // and looks the adapter up by that ID when releasing an acquisition.
    adapterId: 'shared-infrastructure',
    model: 'shared-infrastructure',
    discoverOffers: async () => [
      {
        offerId: 'offer-1',
        providerId: 'provider-1',
        region: 'us',
        model: 'shared-infrastructure',
        protocols: ['wireguard'],
        throughputClassMbps: 10,
        quotaBytes: 0,
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        termsRef: 'terms-1',
        trust: 0.9,
        failureDomain: 'domain-1',
        entitlementScope: 'bandwidth.mbps.10.region.us',
        validatedAt: new Date().toISOString(),
        providerMetadata: {
          gatewayId: 'gateway-1',
          evidenceRef: 'ev-1',
          evidenceSource: 'operator-authorized',
        },
      },
    ],
    acquire: async () => ({
      acquisitionId: 'acq-1',
      providerResourceId: 'gateway-1',
      credentialsRef: 'cred-ref-1',
      tunnelConfig: {
        protocol: 'wireguard',
        localEndpoint: { host: '0.0.0.0', port: 0, family: 'ipv4' },
        remoteEndpoint: { host: '198.51.100.10', port: 51820, family: 'ipv4' },
        parameters: {
          gatewayId: 'gateway-1',
          offerId: 'offer-1',
          allocationId: 'alloc-1',
          credentialRef: 'cred-ref-1',
          interfaceName: 'wg-test',
        },
      },
      acquiredAt: new Date().toISOString(),
      providerMetadata: {},
    }),
    release: async () => ({ released: true }),
    verify: async () => ({
      verified: true,
      egressVerified: true,
      verifiedAt: new Date().toISOString(),
    }),
  } as never);
}

function makeUsageCounterReader() {
  let bytesIn = 1000;
  let bytesOut = 2000;
  return {
    read: async () => ({
      bytesIn,
      bytesOut,
      measuredAt: new Date().toISOString(),
      source: 'tunnel-counter' as const,
    }),
    // Allow tests to advance the counter
    setBytes: (inB: number, outB: number) => {
      bytesIn = inB;
      bytesOut = outB;
    },
  } as unknown as UsageCounterReader;
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('daemon capacity-provisioning adapter registration', () => {
  it('registers the adapter in the daemon RuntimeAdapterRegistry', () => {
    const integration = createCapacityDaemonIntegration({
      tunnelPlane: makeTunnelControlPlane(),
      routing: makeRoutingEngine() as never,
      networkControlPlane: makeNetworkControlPlane() as never,
      gatewaySelection: undefined,
      stateDirectory: undefined,
      runtimeId: 'daemon-capacity',
      netns: undefined,
      authorizedGatewayIds: [],
      usageCounterReader: makeUsageCounterReader(),
      customDestinationProbe: async () => ({
        status: 'reachable' as const,
        latencyMs: 5,
        // Measured 10 Mbps matches the offer's 10 Mbps throughput class (gate G6).
        throughputBps: 10_000_000,
      }),
    });

    const registry = new RuntimeAdapterRegistry();
    integration.registerIn(registry);

    const adapters = registry.list();
    expect(adapters.some((a) => a.adapterId === 'capacity-provisioning')).toBe(true);
    const capacityAdapter = adapters.find((a) => a.adapterId === 'capacity-provisioning');
    expect(capacityAdapter).toBeDefined();
    expect(capacityAdapter!.supportedActions).toContain('tunnel_switch');
    expect(capacityAdapter!.supportedActions).toContain('route_change');
    expect(capacityAdapter!.supportedActions).toContain('provider_switch');
    expect(capacityAdapter!.capabilities).toContain('tunnel.write');
    expect(capacityAdapter!.capabilities).toContain('route.write');
    expect(capacityAdapter!.supportsLive).toBe(true);
    expect(capacityAdapter!.recoverySupport).toBe(true);
  });

  it('discovers the adapter for tunnel_switch action with route.write capability', () => {
    const integration = createCapacityDaemonIntegration({
      tunnelPlane: makeTunnelControlPlane(),
      routing: makeRoutingEngine() as never,
      networkControlPlane: makeNetworkControlPlane() as never,
      gatewaySelection: undefined,
      stateDirectory: undefined,
      runtimeId: 'daemon-capacity',
      netns: undefined,
      authorizedGatewayIds: [],
      usageCounterReader: makeUsageCounterReader(),
    });

    const registry = new RuntimeAdapterRegistry();
    integration.registerIn(registry);

    const adapter = registry.findForAction('tunnel_switch', ['tunnel.write', 'route.write']);
    expect(adapter).toBeDefined();
    expect(adapter!.descriptor.adapterId).toBe('capacity-provisioning');
  });

  it('does not discover the adapter for unsupported actions', () => {
    const integration = createCapacityDaemonIntegration({
      tunnelPlane: makeTunnelControlPlane(),
      routing: makeRoutingEngine() as never,
      networkControlPlane: makeNetworkControlPlane() as never,
      gatewaySelection: undefined,
      stateDirectory: undefined,
      runtimeId: 'daemon-capacity',
      netns: undefined,
      authorizedGatewayIds: [],
      usageCounterReader: makeUsageCounterReader(),
    });

    const registry = new RuntimeAdapterRegistry();
    integration.registerIn(registry);

    const adapter = registry.findForAction('dns_switch', ['dns.write']);
    expect(adapter).toBeUndefined();
  });
});

describe('daemon capacity-provisioning lifecycle', () => {
  let integration!: CapacityDaemonIntegration;
  let registry!: RuntimeAdapterRegistry;
  let tunnelPlane!: TunnelControlPlaneStub;
  let networkControlPlane!: NetworkControlPlaneStub;
  let routing!: RoutingEngineStub;
  // Mutable probe impl so individual lifecycle tests can make egress verification fail or be absent.
  let customDestinationProbeImpl: (
    destination: RoutingDestination,
    context: RuntimeContext,
  ) => Promise<CanonicalDestinationOutcome> = async () => ({
    status: 'reachable' as const,
    latencyMs: 5,
    throughputBps: 10_000_000,
  });

  beforeEach(() => {
    customDestinationProbeImpl = async () => ({
      status: 'reachable' as const,
      latencyMs: 5,
      throughputBps: 10_000_000,
    });
    tunnelPlane = makeTunnelControlPlane();
    networkControlPlane = makeNetworkControlPlane();
    routing = makeRoutingEngine();
    integration = createCapacityDaemonIntegration({
      tunnelPlane,
      routing: routing as never,
      networkControlPlane: networkControlPlane as never,
      gatewaySelection: undefined,
      stateDirectory: undefined,
      runtimeId: 'daemon-capacity',
      netns: undefined,
      authorizedGatewayIds: [],
      usageCounterReader: makeUsageCounterReader(),
      customDestinationProbe: async (destination, context) =>
        customDestinationProbeImpl(destination, context),
    });
    registry = new RuntimeAdapterRegistry();
    integration.registerIn(registry);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('successfully provisions through the real daemon composition', async () => {
    setupProvisioning(integration);

    const adapter = registry.findForAction('tunnel_switch', ['tunnel.write', 'route.write'])!;

    const result = await adapter.execute(
      makePlan({
        tenantId: 'tenant-1',
        planId: 'plan-1',
        targetThroughputMbps: 10,
        durationDays: 7,
        region: 'us',
        destinationPrefix: '198.51.100.0/24',
      }),
      makeContext(),
    );

    expect(result.status).toBe('success');
    expect(result.afterState).toMatchObject({ applied: true, state: 'ACTIVE' });
    // The measured throughputBps from the canonical destination outcome is mapped to Mbps
    // and persisted as verification evidence (issue #463 gate G6).
    const session = await integration.service.getSessionByTenantAndPlan('tenant-1', 'plan-1');
    expect(session?.verificationResult?.measuredThroughputMbps).toBe(10);
    expect(session?.verificationResult?.egressVerified).toBe(true);
  });

  it('refuses activation when measured egress throughput is below the offer throughput class', async () => {
    setupProvisioning(integration);
    customDestinationProbeImpl = async () => ({
      status: 'reachable' as const,
      latencyMs: 5,
      throughputBps: 5_000_000,
    });

    const adapter = registry.findForAction('tunnel_switch', ['tunnel.write', 'route.write'])!;
    const result = await adapter.execute(
      makePlan({
        tenantId: 'tenant-1',
        planId: 'plan-1',
        targetThroughputMbps: 10,
        durationDays: 7,
        region: 'us',
        destinationPrefix: '198.51.100.0/24',
      }),
      makeContext(),
    );

    expect(result.status).toBe('failed');
    expect(result.error).toMatch(/below the offer throughput class/);
  });

  it('refuses activation when reachability is reported without measured throughput', async () => {
    setupProvisioning(integration);
    customDestinationProbeImpl = async () => ({
      status: 'reachable' as const,
      latencyMs: 5,
    });

    const adapter = registry.findForAction('tunnel_switch', ['tunnel.write', 'route.write'])!;
    const result = await adapter.execute(
      makePlan({
        tenantId: 'tenant-1',
        planId: 'plan-1',
        targetThroughputMbps: 10,
        durationDays: 7,
        region: 'us',
        destinationPrefix: '198.51.100.0/24',
      }),
      makeContext(),
    );

    expect(result.status).toBe('failed');
    expect(result.error).toMatch(/did not measure throughput/);
  });

  it('fails closed when tunnel establishment fails', async () => {
    setupProvisioning(integration);
    tunnelPlane.connectError = new Error('WireGuard handshake failed');

    const adapter = registry.findForAction('tunnel_switch', ['tunnel.write', 'route.write'])!;
    const result = await adapter.execute(
      makePlan({
        tenantId: 'tenant-1',
        planId: 'plan-1',
        targetThroughputMbps: 10,
        durationDays: 7,
        region: 'us',
      }),
      makeContext(),
    );

    expect(result.status).toBe('failed');
    expect(result.error).toBeDefined();
  });

  it('fails closed when route installation fails and triggers rollback', async () => {
    setupProvisioning(integration);
    routing.applyPlanError = new Error('ip route replace failed');

    const adapter = registry.findForAction('tunnel_switch', ['tunnel.write', 'route.write'])!;
    const result = await adapter.execute(
      makePlan({
        tenantId: 'tenant-1',
        planId: 'plan-1',
        targetThroughputMbps: 10,
        durationDays: 7,
        region: 'us',
      }),
      makeContext(),
    );

    expect(result.status).toBe('failed');
    expect(result.error).toContain('route');
  });

  it('fails closed when route installation returns unsuccessful verification', async () => {
    setupProvisioning(integration);
    routing.applyPlanResult = { verification: { status: 'failed' } };

    const adapter = registry.findForAction('tunnel_switch', ['tunnel.write', 'route.write'])!;
    const result = await adapter.execute(
      makePlan({
        tenantId: 'tenant-1',
        planId: 'plan-1',
        targetThroughputMbps: 10,
        durationDays: 7,
        region: 'us',
      }),
      makeContext(),
    );

    expect(result.status).toBe('failed');
    expect(result.error).toContain('route');
  });

  it('fails closed when egress verification fails', async () => {
    setupProvisioning(integration);
    customDestinationProbeImpl = async () => ({
      status: 'failed' as const,
      reason: 'destination unreachable',
    });

    const adapter = registry.findForAction('tunnel_switch', ['tunnel.write', 'route.write'])!;
    const result = await adapter.execute(
      makePlan({
        tenantId: 'tenant-1',
        planId: 'plan-1',
        targetThroughputMbps: 10,
        durationDays: 7,
        region: 'us',
        destinationPrefix: '198.51.100.0/24',
      }),
      makeContext(),
    );

    expect(result.status).toBe('failed');
    expect(result.error).toContain('unreachable');
  });

  it('fails closed when no external destination verifier is configured', async () => {
    setupProvisioning(integration);
    customDestinationProbeImpl = async () => ({
      status: 'unknown' as const,
      reason: 'no destination verifier configured',
    });

    const adapter = registry.findForAction('tunnel_switch', ['tunnel.write', 'route.write'])!;
    const result = await adapter.execute(
      makePlan({
        tenantId: 'tenant-1',
        planId: 'plan-1',
        targetThroughputMbps: 10,
        durationDays: 7,
        region: 'us',
        destinationPrefix: '198.51.100.0/24',
      }),
      makeContext(),
    );

    expect(result.status).toBe('failed');
    expect(result.error).toContain('no destination verifier configured');
  });

  it('fails closed when no entitlement exists', async () => {
    // The service uses InMemoryEntitlementStore which starts empty.
    // No entitlement is inserted, so provisioning must fail closed.
    const adapter = registry.findForAction('tunnel_switch', ['tunnel.write', 'route.write'])!;
    const result = await adapter.execute(
      makePlan({
        tenantId: 'tenant-1',
        planId: 'plan-1',
        targetThroughputMbps: 10,
        durationDays: 7,
        region: 'us',
      }),
      makeContext(),
    );

    expect(result.status).toBe('failed');
    expect(result.error).toContain('entitlement');
  });

  it('verifies a successful provisioning session', async () => {
    setupProvisioning(integration);

    const adapter = registry.findForAction('tunnel_switch', ['tunnel.write', 'route.write'])!;
    const execResult = await adapter.execute(
      makePlan({
        tenantId: 'tenant-1',
        planId: 'plan-1',
        targetThroughputMbps: 10,
        durationDays: 7,
        region: 'us',
        destinationPrefix: '198.51.100.0/24',
      }),
      makeContext(),
    );
    expect(execResult.status).toBe('success');

    const execution: ActionExecution = {
      id: 'exec-1',
      schemaVersion: 1,
      createdAt: new Date().toISOString(),
      correlationId: 'corr-1',
      source: 'test',
      metadata: {},
      status: 'success',
      simulated: false,
      actionId: 'action-1',
      afterState: { applied: true, state: 'ACTIVE' },
    };

    const result = await adapter.verify(
      makePlan({
        tenantId: 'tenant-1',
        planId: 'plan-1',
        targetThroughputMbps: 10,
        durationDays: 7,
        region: 'us',
        destinationPrefix: '198.51.100.0/24',
      }),
      execution,
      makeContext(),
    );
    expect(result.status).toBe('success');
  });

  it('verifies rollback after release', async () => {
    setupProvisioning(integration);

    const adapter = registry.findForAction('tunnel_switch', ['tunnel.write', 'route.write'])!;
    const execResult = await adapter.execute(
      makePlan({
        tenantId: 'tenant-1',
        planId: 'plan-1',
        targetThroughputMbps: 10,
        durationDays: 7,
        region: 'us',
        destinationPrefix: '198.51.100.0/24',
      }),
      makeContext(),
    );
    expect(execResult.status).toBe('success');

    const rollbackResult = await adapter.rollback!(
      makePlan({
        tenantId: 'tenant-1',
        planId: 'plan-1',
        targetThroughputMbps: 10,
        durationDays: 7,
        region: 'us',
        destinationPrefix: '198.51.100.0/24',
      }),
      makeContext(),
    );
    expect(rollbackResult.status).toBe('success');

    const verifyResult = await adapter.verifyRollback!(
      makePlan({
        tenantId: 'tenant-1',
        planId: 'plan-1',
        targetThroughputMbps: 10,
        durationDays: 7,
        region: 'us',
      }),
      makeContext(),
    );
    expect(verifyResult.status).toBe('success');
  });

  it('fails rollback verification for an active (unreleased) session', async () => {
    setupProvisioning(integration);

    const adapter = registry.findForAction('tunnel_switch', ['tunnel.write', 'route.write'])!;
    await adapter.execute(
      makePlan({
        tenantId: 'tenant-1',
        planId: 'plan-1',
        targetThroughputMbps: 10,
        durationDays: 7,
        region: 'us',
      }),
      makeContext(),
    );

    const result = await adapter.verifyRollback!(makePlan(), makeContext());
    expect(result.status).toBe('failed');
  });

  it('is idempotent: same correlationId returns existing session', async () => {
    setupProvisioning(integration);

    const adapter = registry.findForAction('tunnel_switch', ['tunnel.write', 'route.write'])!;

    const plan = makePlan({
      tenantId: 'tenant-1',
      planId: 'plan-1',
      targetThroughputMbps: 10,
      durationDays: 7,
      region: 'us',
      destinationPrefix: '198.51.100.0/24',
      correlationId: 'corr-idempotent',
    });

    const first = await adapter.execute(plan, makeContext());
    expect(first.status).toBe('success');

    const second = await adapter.execute(plan, makeContext());
    expect(second.status).toBe('success');
  });

  it('releases provider allocation without removing network path, then rollback cleans it without double provider release', async () => {
    setupProvisioning(integration);
    const provider = integration.adapters.get('shared-infrastructure')!;
    const providerRelease = vi.spyOn(provider, 'release');
    const adapter = registry.findForAction('tunnel_switch', ['tunnel.write', 'route.write'])!;
    const execution = await adapter.execute(
      makePlan({
        tenantId: 'tenant-1',
        planId: 'plan-1',
        targetThroughputMbps: 10,
        durationDays: 7,
        region: 'us',
        destinationPrefix: '198.51.100.0/24',
      }),
      makeContext(),
    );
    expect(execution.status).toBe('success');
    const sessionId = (execution.afterState as { sessionId: string }).sessionId;
    expect(tunnelPlane.activeTunnel).toBeDefined();

    await integration.service.release(sessionId);
    expect(providerRelease).toHaveBeenCalledTimes(1);
    expect(tunnelPlane.rollbackCalls).toBe(0);
    expect(tunnelPlane.activeTunnel).toBeDefined();
    const released = await integration.service.getSession(sessionId);
    expect(released).toMatchObject({
      state: 'RELEASED',
      providerReleaseConfirmed: true,
      allocation: { status: 'released' },
    });
    await expect(integration.service.verifyRollback(sessionId)).resolves.toBe(false);

    const rollbackPlan = vi.spyOn(routing, 'rollbackPlan');
    const rollback = await integration.service.rollbackProvisioning(sessionId);
    expect(rollback.success).toBe(true);
    expect(providerRelease).toHaveBeenCalledTimes(1);
    expect(rollbackPlan).toHaveBeenCalled();
    expect(tunnelPlane.rollbackCalls).toBe(1);
    expect(tunnelPlane.activeTunnel).toBeUndefined();
    await expect(integration.service.verifyRollback(sessionId)).resolves.toBe(true);
    expect(await integration.service.getSession(sessionId)).toMatchObject({
      state: 'RELEASED',
      providerReleaseConfirmed: true,
      rollbackResult: { success: true, failures: [] },
    });
    const listed = (await integration.service.listSessions()).map((session) => session.sessionId);
    expect(listed).toContain(sessionId);
  });

  it('keeps a failed provider release draining and retries it without double provider release on success', async () => {
    setupProvisioning(integration);
    const provider = integration.adapters.get('shared-infrastructure')!;
    const providerRelease = vi
      .spyOn(provider, 'release')
      .mockResolvedValueOnce({ released: false, releasedAt: new Date().toISOString() })
      .mockResolvedValue({ released: true, releasedAt: new Date().toISOString() });
    const adapter = registry.findForAction('tunnel_switch', ['tunnel.write', 'route.write'])!;
    const execution = await adapter.execute(
      makePlan({
        tenantId: 'tenant-1',
        planId: 'plan-1',
        targetThroughputMbps: 10,
        durationDays: 7,
        region: 'us',
        destinationPrefix: '198.51.100.0/24',
      }),
      makeContext(),
    );
    expect(execution.status).toBe('success');
    const sessionId = (execution.afterState as { sessionId: string }).sessionId;

    await expect(integration.service.release(sessionId)).rejects.toThrow(
      /provider release was not confirmed/,
    );
    const draining = await integration.service.getSession(sessionId);
    expect(draining).toMatchObject({ state: 'DRAINING' });
    expect(draining?.allocation?.status).toBe('active');
    expect(draining?.providerReleaseConfirmed).not.toBe(true);

    await integration.service.release(sessionId);
    expect(providerRelease).toHaveBeenCalledTimes(2);
    expect(await integration.service.getSession(sessionId)).toMatchObject({
      state: 'RELEASED',
      providerReleaseConfirmed: true,
      allocation: { status: 'released' },
    });
  });
});

describe('daemon capacity-provisioning adapter verification and rollback', () => {
  it('verify fails when execution is not successful', async () => {
    const integration = createCapacityDaemonIntegration({
      tunnelPlane: makeTunnelControlPlane(),
      routing: makeRoutingEngine() as never,
      networkControlPlane: makeNetworkControlPlane() as never,
      gatewaySelection: undefined,
      stateDirectory: undefined,
      runtimeId: 'daemon-capacity',
      netns: undefined,
      authorizedGatewayIds: [],
      usageCounterReader: makeUsageCounterReader(),
    });
    const registry = new RuntimeAdapterRegistry();
    integration.registerIn(registry);

    const adapter = registry.findForAction('tunnel_switch', ['tunnel.write', 'route.write'])!;
    const execution: ActionExecution = {
      id: 'exec-1',
      schemaVersion: 1,
      createdAt: new Date().toISOString(),
      correlationId: 'corr-1',
      source: 'test',
      metadata: {},
      status: 'failed',
      simulated: false,
      actionId: 'action-1',
      afterState: { applied: false },
    };

    const result = await adapter.verify(makePlan({}), execution, makeContext());
    expect(result.status).toBe('failed');
  });

  it('rollback fails closed when no exact session exists', async () => {
    const integration = createCapacityDaemonIntegration({
      tunnelPlane: makeTunnelControlPlane(),
      routing: makeRoutingEngine() as never,
      networkControlPlane: makeNetworkControlPlane() as never,
      gatewaySelection: undefined,
      stateDirectory: undefined,
      runtimeId: 'daemon-capacity',
      netns: undefined,
      authorizedGatewayIds: [],
      usageCounterReader: makeUsageCounterReader(),
    });
    const registry = new RuntimeAdapterRegistry();
    integration.registerIn(registry);

    const adapter = registry.findForAction('tunnel_switch', ['tunnel.write', 'route.write'])!;
    const result = await adapter.rollback!(
      makePlan({
        tenantId: 'unknown-tenant',
        planId: 'unknown-plan',
        targetThroughputMbps: 10,
        durationDays: 7,
      }),
      makeContext(),
    );
    // No exact session means rollback cannot be proven; a missing session must
    // never be reported as a successful rollback.
    expect(result.status).toBe('failed');
  });

  it('commit is a no-op', async () => {
    const integration = createCapacityDaemonIntegration({
      tunnelPlane: makeTunnelControlPlane(),
      routing: makeRoutingEngine() as never,
      networkControlPlane: makeNetworkControlPlane() as never,
      gatewaySelection: undefined,
      stateDirectory: undefined,
      runtimeId: 'daemon-capacity',
      netns: undefined,
      authorizedGatewayIds: [],
      usageCounterReader: makeUsageCounterReader(),
    });
    const registry = new RuntimeAdapterRegistry();
    integration.registerIn(registry);

    const adapter = registry.findForAction('tunnel_switch', ['tunnel.write', 'route.write'])!;
    await expect(adapter.commit!(makePlan({}), makeContext())).resolves.toBeUndefined();
  });
});

describe('LedgerStoreAdapter usage accounting', () => {
  // An in-memory GatewayUsageLedger for testing without touching the filesystem.
  class TestLedger implements GatewayUsageLedger {
    public state: GatewayUsageState;
    constructor() {
      this.state = { schemaVersion: 1, allocations: {}, closedBytes: {} };
    }
    read(): GatewayUsageState {
      return this.state;
    }
    write(state: GatewayUsageState): void {
      this.state = state;
    }
  }

  function makeLedgerAdapter(ledger: TestLedger) {
    return new LedgerStoreAdapter(ledger);
  }

  it('accumulates cumulative bytesIn and bytesOut across entries', async () => {
    const ledger = new TestLedger();
    ledger.state.allocations['alloc-1'] = {
      allocationId: 'alloc-1',
      bytesIn: 0,
      bytesOut: 0,
      samples: 0,
      recentEntries: [],
      lastSnapshot: {
        bytesIn: 0,
        bytesOut: 0,
        measuredAt: '2026-01-01T00:00:00.000Z',
        source: 'tunnel-counter',
      },
      gatewayId: 'gw-1',
      interfaceName: 'wg0',
      startedAt: '2026-01-01T00:00:00.000Z',
      counterResets: 0,
      entitlementId: 'ent-1',
    };

    const adapter = makeLedgerAdapter(ledger);

    await adapter.append({
      entryId: 'e-1',
      allocationId: 'alloc-1',
      timestamp: '2026-01-01T00:01:00.000Z',
      bytesIn: 100,
      bytesOut: 200,
      windowMs: 60_000,
      source: 'tunnel-counter',
    });
    await adapter.append({
      entryId: 'e-2',
      allocationId: 'alloc-1',
      timestamp: '2026-01-01T00:02:00.000Z',
      bytesIn: 300,
      bytesOut: 400,
      windowMs: 60_000,
      source: 'tunnel-counter',
    });

    const total = await adapter.getTotalUsage('alloc-1');
    expect(total).toEqual({ bytesIn: 400, bytesOut: 600 });

    const entries = await adapter.getByAllocation('alloc-1');
    expect(entries).toHaveLength(2);
  });

  it('is idempotent: same entryId is not applied twice', async () => {
    const ledger = new TestLedger();
    ledger.state.allocations['alloc-1'] = {
      allocationId: 'alloc-1',
      bytesIn: 0,
      bytesOut: 0,
      samples: 0,
      recentEntries: [],
      lastSnapshot: {
        bytesIn: 0,
        bytesOut: 0,
        measuredAt: '2026-01-01T00:00:00.000Z',
        source: 'tunnel-counter',
      },
      gatewayId: 'gw-1',
      interfaceName: 'wg0',
      startedAt: '2026-01-01T00:00:00.000Z',
      counterResets: 0,
      entitlementId: 'ent-1',
    };

    const adapter = makeLedgerAdapter(ledger);

    await adapter.append({
      entryId: 'e-1',
      allocationId: 'alloc-1',
      timestamp: '2026-01-01T00:01:00.000Z',
      bytesIn: 100,
      bytesOut: 200,
      windowMs: 60_000,
      source: 'tunnel-counter',
    });
    // Same entryId again: must be ignored.
    await adapter.append({
      entryId: 'e-1',
      allocationId: 'alloc-1',
      timestamp: '2026-01-01T00:01:00.000Z',
      bytesIn: 100,
      bytesOut: 200,
      windowMs: 60_000,
      source: 'tunnel-counter',
    });

    const total = await adapter.getTotalUsage('alloc-1');
    expect(total).toEqual({ bytesIn: 100, bytesOut: 200 });
    const entries = await adapter.getByAllocation('alloc-1');
    expect(entries).toHaveLength(1);
  });

  it('rejects missing allocation', async () => {
    const ledger = new TestLedger();
    const adapter = makeLedgerAdapter(ledger);

    await expect(
      adapter.append({
        entryId: 'e-1',
        allocationId: 'missing-alloc',
        timestamp: '2026-01-01T00:01:00.000Z',
        bytesIn: 100,
        bytesOut: 200,
        windowMs: 60_000,
        source: 'tunnel-counter',
      }),
    ).rejects.toThrow(/no usage allocation/);
  });

  it('rejects invalid counter snapshot (negative bytes)', async () => {
    const ledger = new TestLedger();
    ledger.state.allocations['alloc-1'] = {
      allocationId: 'alloc-1',
      bytesIn: 0,
      bytesOut: 0,
      samples: 0,
      recentEntries: [],
      lastSnapshot: {
        bytesIn: 0,
        bytesOut: 0,
        measuredAt: '2026-01-01T00:00:00.000Z',
        source: 'tunnel-counter',
      },
      gatewayId: 'gw-1',
      interfaceName: 'wg0',
      startedAt: '2026-01-01T00:00:00.000Z',
      counterResets: 0,
      entitlementId: 'ent-1',
    };

    const adapter = makeLedgerAdapter(ledger);

    await expect(
      adapter.append({
        entryId: 'e-1',
        allocationId: 'alloc-1',
        timestamp: '2026-01-01T00:01:00.000Z',
        bytesIn: -1,
        bytesOut: 200,
        windowMs: 60_000,
        source: 'tunnel-counter',
      }),
    ).rejects.toThrow(/bytesIn/);
  });

  it('rejects invalid counter snapshot (unsafe bytes)', async () => {
    const ledger = new TestLedger();
    ledger.state.allocations['alloc-1'] = {
      allocationId: 'alloc-1',
      bytesIn: 0,
      bytesOut: 0,
      samples: 0,
      recentEntries: [],
      lastSnapshot: {
        bytesIn: 0,
        bytesOut: 0,
        measuredAt: '2026-01-01T00:00:00.000Z',
        source: 'tunnel-counter',
      },
      gatewayId: 'gw-1',
      interfaceName: 'wg0',
      startedAt: '2026-01-01T00:00:00.000Z',
      counterResets: 0,
      entitlementId: 'ent-1',
    };

    const adapter = makeLedgerAdapter(ledger);

    await expect(
      adapter.append({
        entryId: 'e-1',
        allocationId: 'alloc-1',
        timestamp: '2026-01-01T00:01:00.000Z',
        bytesIn: Number.MAX_SAFE_INTEGER + 1,
        bytesOut: 200,
        windowMs: 60_000,
        source: 'tunnel-counter',
      }),
    ).rejects.toThrow(/bytesIn/);
  });

  it('owns allocations it begins and refuses an allocation another authority owns', async () => {
    const ledger = new TestLedger();
    const adapter = makeLedgerAdapter(ledger);
    const baseline = {
      bytesIn: 0,
      bytesOut: 0,
      measuredAt: '2026-01-01T00:00:00.000Z',
      source: 'tunnel-counter' as const,
    };

    await adapter.beginAllocation(
      {
        allocationId: 'alloc-capacity',
        gatewayId: 'gw-shared',
        interfaceName: 'wg-capacity',
        startedAt: baseline.measuredAt,
      },
      baseline,
    );
    expect(ledger.state.allocations['alloc-capacity']?.owner).toBe('capacity-provisioning');

    await adapter.closeAllocation('alloc-capacity');
    ledger.state.allocations['alloc-selection'] = {
      allocationId: 'alloc-selection',
      gatewayId: 'gw-shared',
      interfaceName: 'wg-selection',
      owner: 'gateway-selection',
      bytesIn: 0,
      bytesOut: 0,
      samples: 0,
      recentEntries: [],
      lastSnapshot: baseline,
      startedAt: baseline.measuredAt,
      counterResets: 0,
    };

    await expect(
      adapter.beginAllocation(
        {
          allocationId: 'alloc-capacity-2',
          gatewayId: 'gw-shared',
          interfaceName: 'wg-capacity',
          startedAt: baseline.measuredAt,
        },
        baseline,
      ),
    ).rejects.toThrow(/owned by gateway-selection/);
    await expect(adapter.recordSample('alloc-selection', baseline)).rejects.toThrow(
      /owned by gateway-selection/,
    );
    await expect(adapter.closeAllocation('alloc-selection')).rejects.toThrow(
      /owned by gateway-selection/,
    );
    expect(ledger.state.allocations['alloc-selection']).toMatchObject({
      bytesIn: 0,
      bytesOut: 0,
      samples: 0,
    });
  });

  it('adopts a pre-ownership allocation only by its exact ID', async () => {
    const ledger = new TestLedger();
    const baseline = {
      bytesIn: 0,
      bytesOut: 0,
      measuredAt: '2026-01-01T00:00:00.000Z',
      source: 'tunnel-counter' as const,
    };
    ledger.state.allocations['alloc-legacy'] = {
      allocationId: 'alloc-legacy',
      gatewayId: 'gw-legacy',
      interfaceName: 'wg-legacy',
      bytesIn: 0,
      bytesOut: 0,
      samples: 0,
      recentEntries: [],
      lastSnapshot: baseline,
      startedAt: baseline.measuredAt,
      counterResets: 0,
    };
    const adapter = makeLedgerAdapter(ledger);

    await adapter.beginAllocation(
      {
        allocationId: 'alloc-legacy',
        gatewayId: 'gw-legacy',
        interfaceName: 'wg-legacy',
        startedAt: baseline.measuredAt,
      },
      baseline,
    );
    expect(ledger.state.allocations['alloc-legacy']?.owner).toBe('capacity-provisioning');

    const adoptedLegacy = { ...ledger.state.allocations['alloc-legacy']! };
    delete adoptedLegacy.owner;
    ledger.state.allocations['alloc-legacy-other'] = {
      ...adoptedLegacy,
      allocationId: 'alloc-legacy-other',
      gatewayId: 'gw-legacy-2',
    };
    await expect(
      adapter.beginAllocation(
        {
          allocationId: 'alloc-new',
          gatewayId: 'gw-legacy-2',
          interfaceName: 'wg-legacy-2',
          startedAt: baseline.measuredAt,
        },
        baseline,
      ),
    ).rejects.toThrow(/owned by an unknown authority/);
  });
});

describe('rollback RESERVED session releases allocation', () => {
  it('releases a reserved allocation on rollbackProvisioning', async () => {
    const integration = createCapacityDaemonIntegration({
      tunnelPlane: makeTunnelControlPlane(),
      routing: makeRoutingEngine() as never,
      networkControlPlane: makeNetworkControlPlane() as never,
      gatewaySelection: undefined,
      stateDirectory: undefined,
      runtimeId: 'daemon-capacity',
      netns: undefined,
      authorizedGatewayIds: [],
      usageCounterReader: makeUsageCounterReader(),
    });
    const registry = new RuntimeAdapterRegistry();
    integration.registerIn(registry);

    setupProvisioning(integration);

    // Insert a RESERVED session directly into the session store with an allocation.
    const session: ProvisioningSession = {
      sessionId: 'sess-reserved',
      tenantId: 'tenant-1',
      planId: 'plan-1',
      state: 'RESERVED',
      allocation: {
        allocationId: 'alloc-reserved',
        status: 'reserved',
      } as NonNullable<ProvisioningSession['allocation']>,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      correlationId: 'corr-reserved',
      decisionEpoch: 1,
    };
    await integration.service.getSession('sess-reserved'); // ensure store exists
    const svc = integration.service as unknown as {
      deps: {
        sessionStore: ProvisioningSessionStore;
        allocationStore: AllocationStore;
      };
    };
    await svc.deps.sessionStore.put(session);

    // Also put the allocation in the allocation store.
    await svc.deps.allocationStore.put(session.allocation!);

    const result = await integration.service.rollbackProvisioning('sess-reserved');
    expect(result.success).toBe(true);

    // The allocation should now be released, the rollback outcome persisted on the
    // exact session, and rollback verification should confirm it.
    const alloc = await svc.deps.allocationStore.get('alloc-reserved');
    expect(alloc!.status).toBe('released');
    const stored = await integration.service.getSession('sess-reserved');
    expect(stored!.rollbackResult?.success).toBe(true);
    await expect(integration.service.verifyRollback('sess-reserved')).resolves.toBe(true);
  });
});

describe('capacity tunnel interface identity', () => {
  function setupIdentityIntegration(
    tunnelPlane: TunnelControlPlaneStub,
    routing = makeRoutingEngine(),
  ) {
    const integration = createCapacityDaemonIntegration({
      tunnelPlane,
      routing: routing as never,
      networkControlPlane: makeNetworkControlPlane() as never,
      gatewaySelection: undefined,
      stateDirectory: undefined,
      runtimeId: 'daemon-capacity',
      netns: undefined,
      authorizedGatewayIds: [],
      usageCounterReader: makeUsageCounterReader(),
      customDestinationProbe: async () => ({
        status: 'reachable' as const,
        latencyMs: 5,
        throughputBps: 10_000_000,
      }),
    });
    setupProvisioning(integration);
    const registry = new RuntimeAdapterRegistry();
    integration.registerIn(registry);
    const adapter = registry.findForAction('tunnel_switch', ['tunnel.write', 'route.write'])!;
    return { integration, adapter, routing };
  }

  const plan = () =>
    makePlan({
      tenantId: 'tenant-1',
      planId: 'plan-1',
      targetThroughputMbps: 10,
      durationDays: 7,
      region: 'us',
      destinationPrefix: '198.51.100.0/24',
    });

  it('uses the provider-established interface, not the acquisition-requested name', async () => {
    const tunnelPlane = makeTunnelControlPlane();
    const routing = makeRoutingEngine();
    const appliedInterfaces: string[] = [];
    routing.applyPlan = async (routePlan: unknown) => {
      const selected = routePlan as { selectedPath?: { route?: { interfaceName?: string } } };
      appliedInterfaces.push(selected.selectedPath?.route?.interfaceName ?? '');
      return { verification: { status: 'succeeded' as const } };
    };
    const { adapter } = setupIdentityIntegration(tunnelPlane, routing);

    const result = await adapter.execute(plan(), makeContext());
    expect(result.status).toBe('success');
    // The acquisition requested 'wg-test'; the provider actually established
    // 'wg-actual0', and only the actual interface may be used for routing.
    expect(appliedInterfaces).toEqual(['wg-actual0']);
  });

  it('fails closed when the control plane cannot establish interface identity', async () => {
    const tunnelPlane = makeTunnelControlPlane();
    tunnelPlane.inspectInterfaceIdentity = async () => undefined;
    // Even the connect result carries no interface name in this scenario.
    const baseConnect = tunnelPlane.connect;
    tunnelPlane.connect = async (request) => {
      const { interfaceName: _dropped, ...rest } = await baseConnect(request);
      return rest;
    };
    const { adapter } = setupIdentityIntegration(tunnelPlane);

    const result = await adapter.execute(plan(), makeContext());
    expect(result.status).toBe('failed');
    expect(result.error).toContain('interface identity');
    // The just-connected but unverified tunnel was torn down again, not leaked.
    expect(tunnelPlane.rollbackCalls).toBe(1);
    expect(tunnelPlane.activeTunnel).toBeUndefined();
  });

  it('fails closed when the connect result and provider identity disagree', async () => {
    const tunnelPlane = makeTunnelControlPlane({
      connectResult: {
        tunnelId: 'tunnel-test-1',
        providerId: 'provider-test-1',
        connectionId: 'conn-test-1',
        interfaceName: 'wg-someone-elses-interface',
      },
    });
    const { adapter } = setupIdentityIntegration(tunnelPlane);

    const result = await adapter.execute(plan(), makeContext());
    expect(result.status).toBe('failed');
    expect(result.error).toContain('identity mismatch');
    expect(tunnelPlane.rollbackCalls).toBe(1);
  });

  it('never tears down a different session tunnel during rollback', async () => {
    const tunnelPlane = makeTunnelControlPlane();
    const { integration, adapter } = setupIdentityIntegration(tunnelPlane);

    const exec = await adapter.execute(plan(), makeContext());
    expect(exec.status).toBe('success');
    const sessionId = (exec.afterState as { sessionId: string }).sessionId;

    // The single-tunnel control plane now manages a different session's tunnel.
    tunnelPlane.activeTunnel = 'tunnel-other-session';
    tunnelPlane.managedTunnel = 'tunnel-other-session';

    const result = await integration.service.rollbackProvisioning(sessionId);
    expect(result.success).toBe(false);
    expect(result.failures.some((f) => f.includes('tunnel-teardown-failed'))).toBe(true);
    // The plane must not have been rolled back for the other session's tunnel.
    expect(tunnelPlane.rollbackCalls).toBe(0);
    await expect(integration.service.verifyRollback(sessionId)).resolves.toBe(false);
  });

  it('rejects an out-of-range destinationTransferBytes for the HTTPS throughput probe', () => {
    const base = {
      tunnelPlane: makeTunnelControlPlane(),
      routing: makeRoutingEngine() as never,
      networkControlPlane: makeNetworkControlPlane() as never,
      gatewaySelection: undefined,
      stateDirectory: undefined,
      runtimeId: 'daemon-capacity',
      netns: undefined,
      authorizedGatewayIds: [],
      usageCounterReader: makeUsageCounterReader(),
    };
    for (const destinationTransferBytes of [-1, 1.5, 16 * 1024 * 1024 + 1]) {
      expect(() =>
        createCapacityDaemonIntegration({ ...base, destinationTransferBytes }),
      ).toThrow(RangeError);
    }
    expect(() =>
      createCapacityDaemonIntegration({ ...base, destinationTransferBytes: 0 }),
    ).not.toThrow();
  });

  it('does not tear the plane down twice when rollback is retried after a route failure', async () => {
    const tunnelPlane = makeTunnelControlPlane();
    const routing = makeRoutingEngine();
    const { integration, adapter } = setupIdentityIntegration(tunnelPlane, routing);

    const exec = await adapter.execute(plan(), makeContext());
    expect(exec.status).toBe('success');
    const sessionId = (exec.afterState as { sessionId: string }).sessionId;

    // First rollback attempt: route removal fails, but the tunnel teardown succeeds.
    routing.rollbackPlanResult = false;
    const first = await integration.service.rollbackProvisioning(sessionId);
    expect(first.success).toBe(false);
    expect(tunnelPlane.rollbackCalls).toBe(1);

    // Retry now that route removal works: the already-torn-down tunnel is reported
    // torn down from the record, without rolling back whatever the plane manages now.
    routing.rollbackPlanResult = true;
    const second = await integration.service.rollbackProvisioning(sessionId);
    expect(second.success).toBe(true);
    expect(tunnelPlane.rollbackCalls).toBe(1);
    await expect(integration.service.verifyRollback(sessionId)).resolves.toBe(true);
  });
});

describe('daemon capacity-provisioning durable state', () => {
  const config = (stateDirectory: string | undefined) => ({
    tunnelPlane: makeTunnelControlPlane(),
    routing: makeRoutingEngine() as never,
    networkControlPlane: makeNetworkControlPlane() as never,
    gatewaySelection: undefined,
    stateDirectory,
    runtimeId: 'daemon-capacity',
    netns: undefined,
    authorizedGatewayIds: [],
    usageCounterReader: makeUsageCounterReader(),
    customDestinationProbe: async () => ({
      status: 'reachable' as const,
      latencyMs: 5,
      throughputBps: 10_000_000,
    }),
  });

  it('fails closed when durable stores are required but no state directory is configured', () => {
    expect(() =>
      createCapacityDaemonIntegration({ ...config(undefined), requireDurableStores: true }),
    ).toThrow(/state directory/);
  });

  it('fails startup when the durable usage ledger is unreadable', () => {
    const dir = mkdtempSync(join(tmpdir(), 'irp-daemon-capacity-corrupt-'));
    try {
      writeFileSync(join(dir, 'gateway-usage.json'), '{ not valid ledger json');
      expect(() =>
        createCapacityDaemonIntegration({ ...config(dir), requireDurableStores: true }),
      ).toThrow(/usage ledger is unreadable/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reuses the gateway selection plane metering ledger instead of opening a competing writer', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'irp-daemon-capacity-plane-ledger-'));
    try {
      let state: GatewayUsageState = { schemaVersion: 1, allocations: {}, closedBytes: {} };
      const planeLedger: GatewayUsageLedger = {
        read: () => state,
        write: (next) => {
          state = next;
        },
      };
      const gatewaySelection = {
        currentGatewayId: undefined,
        usageLedger: planeLedger,
      } as unknown as CapacityDaemonIntegrationConfig['gatewaySelection'];
      const integration = createCapacityDaemonIntegration({
        ...config(dir),
        gatewaySelection,
        requireDurableStores: true,
      });
      // The integration must adopt the plane's single ledger instance, not a second writer.
      expect(integration.usageLedger).toBe(planeLedger);

      setupProvisioning(integration);
      const plan = makePlan({
        tenantId: 'tenant-1',
        planId: 'plan-1',
        targetThroughputMbps: 10,
        durationDays: 7,
        region: 'us',
        destinationPrefix: '198.51.100.0/24',
        correlationId: 'corr-plane-ledger',
      });
      const result = await integration.adapter.execute(plan, makeContext());
      expect(result.status).toBe('success');

      const session = await integration.service.getSessionByTenantAndPlan('tenant-1', 'plan-1');
      expect(session?.allocation?.allocationId).toBeDefined();
      // Activation seeded the allocation through the plane's ledger instance...
      expect(state.allocations[session!.allocation!.allocationId]).toMatchObject({
        gatewayId: 'gateway-1',
        interfaceName: 'wg-actual0',
      });
      // ...and no competing writer touched the state directory's ledger file.
      expect(existsSync(join(dir, 'gateway-usage.json'))).toBe(false);
      (integration.service as unknown as { stopUsageMetering(id: string): void }).stopUsageMetering(
        session?.sessionId ?? '',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('opens its own file-backed ledger when the plane has no metering ledger', () => {
    const dir = mkdtempSync(join(tmpdir(), 'irp-daemon-capacity-fallback-ledger-'));
    try {
      const integration = createCapacityDaemonIntegration({ ...config(dir) });
      // No plane ledger configured: the integration falls back to a file-backed ledger on the
      // state directory and validates it for durable mode.
      expect(integration.usageLedger).toBeDefined();
      expect(integration.usageLedger!.read()).toMatchObject({ schemaVersion: 1 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps the acknowledged session and entitlement across a daemon restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'irp-daemon-capacity-'));
    try {
      const first = createCapacityDaemonIntegration({ ...config(dir), requireDurableStores: true });
      setupProvisioning(first);
      const plan = makePlan({
        tenantId: 'tenant-1',
        planId: 'plan-1',
        targetThroughputMbps: 10,
        durationDays: 7,
        region: 'us',
        destinationPrefix: '198.51.100.0/24',
        correlationId: 'corr-durable-restart',
      });
      const firstResult = await first.adapter.execute(plan, makeContext());
      expect(firstResult.status).toBe('success');

      // Activation must seed the durable usage allocation before it reports ACTIVE; otherwise
      // the first real sample would fail closed for the whole session lifetime.
      const stored = await first.service.getSessionByTenantAndPlan('tenant-1', 'plan-1');
      expect(stored?.allocation?.allocationId).toBeDefined();
      const ledgerState = JSON.parse(
        readFileSync(join(dir, 'gateway-usage.json'), 'utf8'),
      ) as GatewayUsageState;
      expect(ledgerState.allocations[stored!.allocation!.allocationId]).toMatchObject({
        gatewayId: 'gateway-1',
        interfaceName: 'wg-actual0',
      });

      // A new process on the same state directory must resolve the persisted session
      // without a second acquisition (no adapter or tunnel plane state is carried over).
      const restartedTunnelPlane = makeTunnelControlPlane();
      const second = createCapacityDaemonIntegration({
        ...config(dir),
        tunnelPlane: restartedTunnelPlane,
        requireDurableStores: true,
      });
      const secondResult = await second.adapter.execute(plan, makeContext());
      expect(secondResult.status, secondResult.error).toBe('success');
      expect(restartedTunnelPlane.connectCalls).toBe(0);

      const reports = await second.service.recoverActiveSessions();
      (second.service as unknown as { stopUsageMetering(id: string): void }).stopUsageMetering(
        reports[0]?.sessionId ?? '',
      );
      expect(reports[0]).toMatchObject({
        outcome: 'recovered',
        tunnelId: 'tunnel-adopted-1',
        interfaceName: 'wg-actual0',
      });
      expect(restartedTunnelPlane.adoptCalls).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
