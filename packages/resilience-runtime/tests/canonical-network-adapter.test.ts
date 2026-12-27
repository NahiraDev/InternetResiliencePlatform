import { describe, expect, it } from 'vitest';
import {
  ConnectivityManager,
  type ConnectivityHealth,
  type ConnectivityProvider,
  type ConnectivityResource,
} from '@irp/connectivity';
import { RoutingEngine } from '@irp/routing';
import type { ActionPlan, RuntimeContext } from '../src/domain/types.js';
import { CanonicalNetworkRuntimeAdapter } from '../src/canonical-network-adapter.js';
import type { CanonicalDestinationOutcome } from '../src/canonical-network-adapter.js';

const resource = (id: string, priority: number): ConnectivityResource => ({
  providerId: 'fake',
  id,
  type: id === 'wifi0' ? 'wifi' : 'ethernet',
  interfaceName: id,
  state: 'available',
  addresses: ['192.0.2.10'],
  dnsServers: ['1.1.1.1'],
  capabilities: [
    'connect',
    'disconnect',
    'activate',
    'deactivate',
    'monitor',
    'health-check',
    'supports-ipv4',
    'supports-default-route',
    'supports-dns',
  ],
  health: {
    score: priority,
    status: priority >= 60 ? 'healthy' : 'degraded',
    internetReachable: priority >= 60,
    gatewayReachable: true,
    checkedAt: new Date().toISOString(),
    source: 'simulation',
  },
  priority,
  metadata: {},
});

class FakeConnectivityProvider implements ConnectivityProvider {
  readonly id = 'fake';
  readonly type = 'ethernet' as const;
  readonly resources = [resource('eth0', 60), resource('wifi0', 95)];
  active = 'eth0';

  async discover() {
    return this.resources;
  }
  async getState(resourceId?: string) {
    return resourceId === this.active ? ('active' as const) : ('available' as const);
  }
  async getHealth(resourceId?: string): Promise<ConnectivityHealth> {
    const item =
      this.resources.find((candidate) => candidate.id === resourceId) ?? this.resources[0];
    return item.health!;
  }
  async connect(resourceId: string) {
    this.active = resourceId;
    return { ok: true, resourceId, state: 'connected' as const };
  }
  async disconnect(resourceId: string) {
    return { ok: true, resourceId, state: 'available' as const };
  }
  async activate(resourceId: string) {
    this.active = resourceId;
    return { ok: true, resourceId, state: 'active' as const };
  }
  async deactivate(resourceId: string) {
    return { ok: true, resourceId, state: 'available' as const };
  }
  capabilities() {
    return resource('x', 100).capabilities;
  }
}

const context = (mode: RuntimeContext['mode']): RuntimeContext => ({
  runtimeId: 'test-runtime',
  correlationId: 'test-correlation',
  mode,
  policySnapshot: {
    id: 'policy',
    schemaVersion: 1,
    createdAt: new Date().toISOString(),
    source: 'test',
    metadata: {},
    policy: {
      allowedActions: ['connectivity_failover', 'provider_switch', 'route_change'],
      deniedActions: [],
      capabilityRequirements: {},
      securityConstraints: [],
      actionBudget: 1,
      maxConcurrentActions: 1,
      confidenceThreshold: 0.5,
      telemetryFreshnessMs: 30_000,
      simulationOnly: false,
      failClosed: true,
    },
  },
  capabilitySnapshot: {
    id: 'capabilities',
    schemaVersion: 1,
    createdAt: new Date().toISOString(),
    source: 'test',
    metadata: {},
    capabilities: ['connectivity.failover', 'route.write', 'network.observe'],
    trusted: true,
  },
  deadline: new Date(Date.now() + 10_000).toISOString(),
  cancelled: false,
  securityContext: { trusted: true },
  configuration: {
    enabled: true,
    mode,
    cycleIntervalMs: 30_000,
    maxActionsPerCycle: 1,
    maxConcurrentActions: 1,
    observationFreshnessMs: 30_000,
    decisionTimeoutMs: 1_000,
    verificationTimeoutMs: 1_000,
    recoveryTimeoutMs: 5_000,
    persistenceMode: 'memory',
    replayEnabled: false,
  },
});

const actionPlan = (
  intent: ActionPlan['selectedAction']['intent'],
  destination?: string,
): ActionPlan => ({
  id: 'plan',
  schemaVersion: 1,
  createdAt: new Date().toISOString(),
  source: 'test',
  metadata: {},
  selectedAction: {
    id: 'action',
    schemaVersion: 1,
    createdAt: new Date().toISOString(),
    source: 'test',
    metadata: destination ? { destination } : {},
    intent,
    expectedBenefit: 0.9,
    risk: 0.1,
    confidence: 0.95,
    requiredCapabilities: intent === 'route_change' ? ['route.write'] : ['connectivity.failover'],
    dependencies: [],
    postconditions: ['network recovered'],
    verificationRequirements: ['health'],
    rejectionReasons: [],
  },
  alternatives: [],
  rejectionReasons: [],
  expectedBenefit: 0.9,
  risk: 0.1,
  confidence: 0.95,
  policyResult: { allowed: true, reasons: [], requiredCapabilities: [] },
  requiredCapabilities: [],
  dependencies: [],
  expectedPostconditions: ['network recovered'],
  verificationRequirements: ['health'],
});

describe('CanonicalNetworkRuntimeAdapter', () => {
  it('executes and verifies connectivity failover through ConnectivityManager', async () => {
    const connectivity = new ConnectivityManager();
    const provider = new FakeConnectivityProvider();
    await connectivity.registerProvider(provider);
    const adapter = new CanonicalNetworkRuntimeAdapter({
      connectivity,
      routing: new RoutingEngine(),
      verifyDestination: async () => ({ status: 'reachable' }) as CanonicalDestinationOutcome,
    });

    const execution = await adapter.execute(actionPlan('connectivity_failover'), context('live'));
    const verification = await adapter.verify(
      actionPlan('connectivity_failover'),
      execution,
      context('live'),
    );

    expect(execution.status).toBe('success');
    expect(verification.status).toBe('success');
    expect(connectivity.getActiveSource()?.sourceId).toBe('fake:wifi0');
  });

  it('never mutates connectivity in safe mode', async () => {
    const connectivity = new ConnectivityManager();
    const provider = new FakeConnectivityProvider();
    await connectivity.registerProvider(provider);
    await connectivity.discoverResources();
    await connectivity.activateSource('fake:eth0');
    const adapter = new CanonicalNetworkRuntimeAdapter({
      connectivity,
      routing: new RoutingEngine(),
    });

    const execution = await adapter.execute(actionPlan('connectivity_failover'), context('safe'));

    expect(execution.simulated).toBe(true);
    expect(connectivity.getActiveSource()?.sourceId).toBe('fake:eth0');
  });

  it('verifies dns_switch by resolver readback, not by the HTTP destination outcome', async () => {
    const provider = {
      id: 'p1',
      name: 'P1',
      health: async () => ({ healthy: true }),
    };
    const score = { provider, score: 1, rank: 0, prediction: {} };
    const dnsPlane = (verifyActiveServers?: (providerId: string) => Promise<boolean>) => ({
      engine: {
        evaluate: async () => [score],
        status: () => ({ activeProviderId: 'p1', providers: [score] }),
      },
      applyProvider: async () => undefined,
      getActiveProviderId: () => 'p1',
      ...(verifyActiveServers ? { verifyActiveServers } : {}),
    });
    const adapterFor = (verifyActiveServers?: (providerId: string) => Promise<boolean>) =>
      new CanonicalNetworkRuntimeAdapter({
        connectivity: new ConnectivityManager(),
        routing: new RoutingEngine(),
        dns: dnsPlane(verifyActiveServers),
        // Default-install reality: no destination probe configured.
        verifyDestination: async () =>
          ({
            status: 'unknown',
            reason: 'IRP_DESTINATION_URL is not configured',
          }) as CanonicalDestinationOutcome,
      });

    // Readback matches: the switch verifies despite the unknown HTTP outcome.
    const matching = adapterFor(async (providerId) => providerId === 'p1');
    const matchingExecution = await matching.execute(actionPlan('dns_switch'), context('live'));
    expect(matchingExecution.status).toBe('success');
    expect(
      (await matching.verify(actionPlan('dns_switch'), matchingExecution, context('live'))).status,
    ).toBe('success');

    // Readback mismatch: a healthy provider whose servers never landed is a failure.
    const mismatched = adapterFor(async () => false);
    const mismatchedExecution = await mismatched.execute(actionPlan('dns_switch'), context('live'));
    expect(
      (await mismatched.verify(actionPlan('dns_switch'), mismatchedExecution, context('live')))
        .status,
    ).toBe('failed');

    // No readback contract: destination-outcome verification still fails closed.
    const legacy = adapterFor(undefined);
    const legacyExecution = await legacy.execute(actionPlan('dns_switch'), context('live'));
    expect(
      (await legacy.verify(actionPlan('dns_switch'), legacyExecution, context('live'))).status,
    ).toBe('failed');
  });

  it('restores and verifies the previous persistent resolver after a failed DNS switch', async () => {
    const previous = { id: 'previous', name: 'Previous', health: async () => ({ healthy: true }) };
    const next = { id: 'next', name: 'Next', health: async () => ({ healthy: true }) };
    const providers = [previous, next].map((provider, rank) => ({
      provider, score: 2 - rank, rank, prediction: {},
    }));
    let activeProviderId = previous.id;
    const applied: string[] = [];
    const adapter = new CanonicalNetworkRuntimeAdapter({
      connectivity: new ConnectivityManager(),
      routing: new RoutingEngine(),
      dns: {
        engine: {
          evaluate: async () => [providers[1]!],
          status: () => ({ activeProviderId, providers }),
        },
        getActiveProviderId: () => activeProviderId,
        applyProvider: async (provider) => {
          activeProviderId = provider.id;
          applied.push(provider.id);
        },
        verifyActiveServers: async (providerId) => activeProviderId === providerId,
      },
    });
    const plan = actionPlan('dns_switch');

    const execution = await adapter.execute(plan, context('live'));
    expect(execution.status).toBe('success');
    expect(activeProviderId).toBe('next');
    const rollback = await adapter.rollback(plan, context('live'));
    expect(rollback.status).toBe('success');
    expect(applied).toEqual(['next', 'previous']);
    expect((await adapter.verifyRollback(plan, context('live'))).status).toBe('success');
  });

  it('requires destination outcome verification when the canonical port is configured', async () => {
    const connectivity = new ConnectivityManager();
    const provider = new FakeConnectivityProvider();
    await connectivity.registerProvider(provider);
    const adapter = new CanonicalNetworkRuntimeAdapter({
      connectivity,
      routing: new RoutingEngine(),
      verifyDestination: async (destination) => ({
        status: destination.value === 'github.com' ? 'failed' : 'reachable',
        reason: 'deterministic destination test',
      }),
    });

    const plan = actionPlan('connectivity_failover', 'github.com');
    const execution = await adapter.execute(plan, context('live'));
    const verification = await adapter.verify(plan, execution, context('live'));

    expect(execution.status).toBe('success');
    expect(verification.status).toBe('failed');
    expect(verification.failedPostconditions).toEqual(plan.expectedPostconditions);
  });
});
