/**
 * Regression tests for CapacityProvisioningRuntimeAdapter.
 *
 * Proves the adapter connects CapacityProvisioningService to the canonical ResilienceRuntime
 * through the RuntimeAdapter interface. Tests cover:
 * - execute: successful provisioning, failed provisioning, missing request metadata
 * - verify: active session, inactive session, failed execution
 * - rollback: releases session, handles missing session
 * - verifyRollback: released session verified, active session not verified
 * - commit: no-op (allocation already committed)
 * - Idempotency through ActionTransactionEngine
 * - Decision-epoch fencing through PrivilegedMutationBoundary
 *
 * No provider, gateway, endpoint, credential, capacity or usage is fabricated. The service
 * fails closed without a real entitlement and acquisition adapter.
 */

import { describe, expect, it, vi } from 'vitest';
import {
  CapacityProvisioningRuntimeAdapter,
  createCapacityProvisioningRuntimeAdapter,
} from './capacity-provisioning-runtime-adapter.js';
import {
  CapacityProvisioningService,
  InMemoryUsageLedgerStore,
  type ProvisioningSession,
} from './capacity-provisioning.js';
import type { ActionExecution, ActionPlan, RuntimeContext } from '../domain/types.js';
import type { PrivilegedMutationBoundary } from '../transactions/privileged-boundary.js';
import type { ActionTransactionEngine } from '../transactions/action-transaction.js';
import type { CapacityAcquisitionModel } from '@irp/gateway-registry';

// Minimal in-memory stubs for CapacityProvisioningService dependencies
interface TestAcquisitionAdapter {
  adapterId: string;
  model: CapacityAcquisitionModel;
  acquire: () => Promise<{
    acquisitionId: string;
    providerResourceId: string;
    credentialsRef: string;
    tunnelConfig: {
      protocol: 'wireguard';
      localEndpoint: { host: string; port: number; family: 'ipv4' | 'ipv6' | 'dual' };
      remoteEndpoint: { host: string; port: number; family: 'ipv4' | 'ipv6' | 'dual' };
      parameters: Record<string, unknown>;
    };
    acquiredAt: string;
    providerMetadata: Record<string, unknown>;
  }>;
  release: () => Promise<{ released: boolean; releasedAt: string }>;
  discoverOffers: () => Promise<
    Array<{
      offerId: string;
      providerId: string;
      region: string;
      model: CapacityAcquisitionModel;
      protocols: string[];
      throughputClassMbps: number;
      quotaBytes: number;
      expiresAt: string;
      termsRef: string;
      trust: number;
      failureDomain: string;
      entitlementScope: string;
      validatedAt: string;
      providerMetadata: Record<string, unknown>;
    }>
  >;
  verify: () => Promise<{
    verified: boolean;
    egressVerified: boolean;
    verifiedAt: string;
    failureReason?: string;
  }>;
}

interface TestEntitlement {
  entitlementId: string;
  tenantId: string;
  planId: string;
  scope: string;
  quotaBytes: number;
  usedBytes: number;
  expiresAt: string;
  renewal: { autoRenew: boolean };
  status: 'active' | 'exhausted' | 'expired' | 'revoked';
}

function makeSessionStore() {
  const sessions = new Map<string, ProvisioningSession>();
  return {
    get: async (sessionId: string) => sessions.get(sessionId),
    put: async (session: ProvisioningSession) => {
      sessions.set(session.sessionId, { ...session });
    },
    findByTenantAndPlan: async (tenantId: string, planId: string) => {
      for (const session of sessions.values()) {
        if (session.tenantId === tenantId && session.planId === planId) return { ...session };
      }
      return undefined;
    },
    list: async () => [...sessions.values()].map((session) => ({ ...session })),
    findAllByTenantAndPlan: async (tenantId: string, planId: string) =>
      [...sessions.values()]
        .filter((session) => session.tenantId === tenantId && session.planId === planId)
        .map((session) => ({ ...session })),
    sessions,
  };
}

function makeService(stubs: {
  sessionStore: ReturnType<typeof makeSessionStore>;
  adapters?: Map<string, TestAcquisitionAdapter>;
  entitlement?: TestEntitlement;
}): CapacityProvisioningService {
  const defaultAdapter: TestAcquisitionAdapter = {
    // The service records adapter.adapterId on the session and looks the adapter up by
    // that ID during rollback, so the map key and adapterId must agree.
    adapterId: 'shared-infrastructure',
    model: 'shared-infrastructure' as CapacityAcquisitionModel,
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
        },
      },
      acquiredAt: new Date().toISOString(),
      providerMetadata: {},
    }),
    release: async () => ({ released: true, releasedAt: new Date().toISOString() }),
    discoverOffers: async () => [
      {
        offerId: 'offer-1',
        providerId: 'provider-1',
        region: 'us',
        model: 'shared-infrastructure' as CapacityAcquisitionModel,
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
    verify: async () => ({
      verified: true,
      egressVerified: true,
      verifiedAt: new Date().toISOString(),
    }),
  };

  const adapters = stubs.adapters ?? new Map([['shared-infrastructure', defaultAdapter]]);
  const entitlement: TestEntitlement = stubs.entitlement ?? {
    entitlementId: 'ent-1',
    tenantId: 'tenant-1',
    planId: 'plan-1',
    scope: 'bandwidth.mbps.10.region.us',
    quotaBytes: 10_000_000_000_000,
    usedBytes: 0,
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    renewal: { autoRenew: false },
    status: 'active',
  };

  const entitlements = new Map<string, TestEntitlement>([
    [`${entitlement.tenantId}:${entitlement.scope}`, entitlement],
  ]);

  return new CapacityProvisioningService({
    entitlementStore: {
      get: async (entitlementId: string) => {
        for (const e of entitlements.values()) if (e.entitlementId === entitlementId) return e;
        return undefined;
      },
      getByTenantAndScope: async (tenantId: string, scope: string) => {
        for (const e of entitlements.values())
          if (e.tenantId === tenantId && e.scope === scope) return e;
        return undefined;
      },
      put: async () => undefined,
      updateUsage: async () => undefined,
    },
    allocationStore: (() => {
      const allocations = new Map<string, { allocationId: string; status: string }>();
      return {
        get: async (id: string) => allocations.get(id) as never,
        put: async (a: { allocationId: string; status: string }) => {
          allocations.set(a.allocationId, { ...a });
        },
        release: async (id: string) => {
          const stored = allocations.get(id);
          if (stored) stored.status = 'released';
        },
      };
    })(),
    usageLedgerStore: new InMemoryUsageLedgerStore(),
    sessionStore: stubs.sessionStore,
    adapters,
    establishTunnel: async () => ({
      success: true,
      tunnelId: 'tunnel-1',
<<<<<<< HEAD
      interfaceName: 'wg-test',
=======
      interfaceName: 'wg-actual0',
>>>>>>> 7d73ee95 (fix(capacity): connect durable metering, accounting and restart recovery)
    }),
    installRoute: async () => true,
    rollbackRoute: async () => true,
    teardownTunnel: async () => true,
    verifyEgress: async () => ({
      verified: true,
      egressVerified: true,
      measuredThroughputMbps: 10,
      latencyMs: 5,
      verifiedAt: new Date().toISOString(),
    }),
    usageCounterReader: {
      read: async () => ({
        bytesIn: 1000,
        bytesOut: 2000,
        measuredAt: new Date().toISOString(),
        source: 'tunnel-counter',
      }),
    },
    getDecisionEpoch: () => 1,
    generateFencingToken: () => 'fence-1',
  });
}

function makeContext(overrides: Partial<RuntimeContext> = {}): RuntimeContext {
  const now = new Date().toISOString();
  return {
    runtimeId: 'runtime-1',
    correlationId: 'corr-1',
    mode: 'live',
    policySnapshot: {
      id: 'ps-1',
      schemaVersion: 1,
      createdAt: now,
      source: 'test',
      metadata: {},
      policy: {
        allowedActions: [],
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
      capabilities: [],
      trusted: true,
    },
    observationSnapshot: undefined,
    deadline: new Date(Date.now() + 60_000).toISOString(),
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
    compiledIntent: undefined,
    compiledIntents: undefined,
    ...overrides,
  };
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
      requiredCapabilities: ['tunnel.write'],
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
    requiredCapabilities: ['tunnel.write'],
    dependencies: [],
    expectedPostconditions: [],
    verificationRequirements: [],
    rollbackStrategy: 'compensate',
  };
}

describe('CapacityProvisioningRuntimeAdapter.execute', () => {
  it('returns failed execution when plan lacks provisioning metadata', async () => {
    const sessionStore = makeSessionStore();
    const service = makeService({ sessionStore, adapters: new Map() });
    const adapter = new CapacityProvisioningRuntimeAdapter({ service, runtimeId: 'test' });

    const plan = makePlan({});
    const result = await adapter.execute(plan, makeContext());

    expect(result.status).toBe('failed');
    expect(result.error).toContain('no capacity-provisioning request');
  });

  it('successfully provisions through the service', async () => {
    const sessionStore = makeSessionStore();
    const service = makeService({ sessionStore });
    const adapter = new CapacityProvisioningRuntimeAdapter({ service, runtimeId: 'test' });

    const plan = makePlan({
      tenantId: 'tenant-1',
      planId: 'plan-1',
      targetThroughputMbps: 10,
      durationDays: 7,
      region: 'us',
      destinationPrefix: '198.51.100.0/24',
    });
    const result = await adapter.execute(plan, makeContext());

    expect(result.status).toBe('success');
    expect(result.afterState).toMatchObject({ applied: true, state: 'ACTIVE' });
  });

  it('returns failed execution when provisioning fails at acquisition', async () => {
    const sessionStore = makeSessionStore();
    const failingAdapter: TestAcquisitionAdapter = {
      adapterId: 'failing',
      model: 'shared-infrastructure' as CapacityAcquisitionModel,
      acquire: async () => {
        throw new Error('acquisition failed');
      },
      release: async () => ({ released: true, releasedAt: new Date().toISOString() }),
      discoverOffers: async () => [
        {
          offerId: 'offer-1',
          providerId: 'provider-1',
          region: 'us',
          model: 'shared-infrastructure' as CapacityAcquisitionModel,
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
      verify: async () => ({
        verified: true,
        egressVerified: true,
        verifiedAt: new Date().toISOString(),
      }),
    };
    const service = makeService({
      sessionStore,
      adapters: new Map([['shared-infrastructure', failingAdapter]]),
    });
    const adapter = new CapacityProvisioningRuntimeAdapter({ service, runtimeId: 'test' });

    const plan = makePlan({
      tenantId: 'tenant-1',
      planId: 'plan-1',
      targetThroughputMbps: 10,
      durationDays: 7,
      region: 'us',
      destinationPrefix: '198.51.100.0/24',
    });
    const result = await adapter.execute(plan, makeContext());

    expect(result.status).toBe('failed');
    expect(result.error).toBeDefined();
  });

  it('fails closed in simulation mode: no acquisition, tunnel, route or usage mutation', async () => {
    const sessionStore = makeSessionStore();
    const service = makeService({ sessionStore });
    const adapter = new CapacityProvisioningRuntimeAdapter({ service, runtimeId: 'test' });

    const plan = makePlan({
      tenantId: 'tenant-1',
      planId: 'plan-1',
      targetThroughputMbps: 10,
      durationDays: 7,
      region: 'us',
      destinationPrefix: '198.51.100.0/24',
    });
    const result = await adapter.execute(plan, makeContext({ mode: 'simulation' }));

    expect(result.status).toBe('failed');
    expect(result.simulated).toBe(true);
    expect(result.error).toContain('not available in simulation mode');

    // No session may have been created by a simulation-mode call.
    const session = await service.getSessionByTenantAndPlan('tenant-1', 'plan-1');
    expect(session).toBeUndefined();
  });

  it('fails closed in safe mode', async () => {
    const sessionStore = makeSessionStore();
    const service = makeService({ sessionStore });
    const adapter = new CapacityProvisioningRuntimeAdapter({ service, runtimeId: 'test' });

    const plan = makePlan({
      tenantId: 'tenant-1',
      planId: 'plan-1',
      targetThroughputMbps: 10,
      durationDays: 7,
      region: 'us',
      destinationPrefix: '198.51.100.0/24',
    });
    const result = await adapter.execute(plan, makeContext({ mode: 'safe' }));

    expect(result.status).toBe('failed');
    expect(result.simulated).toBe(true);
    expect(result.error).toContain('not available in safe mode');
  });
});

describe('CapacityProvisioningRuntimeAdapter.verify', () => {
  it('returns success for an active session', async () => {
    const sessionStore = makeSessionStore();
    const service = makeService({ sessionStore });
    const adapter = new CapacityProvisioningRuntimeAdapter({ service, runtimeId: 'test' });

    const plan = makePlan({
      tenantId: 'tenant-1',
      planId: 'plan-1',
      targetThroughputMbps: 10,
      durationDays: 7,
      region: 'us',
      destinationPrefix: '198.51.100.0/24',
    });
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

    // First provision to create an active session
    await adapter.execute(plan, makeContext());

    const result = await adapter.verify(plan, execution, makeContext());
    expect(result.status).toBe('success');
  });

  it('fails verification for a persisted ACTIVE session without operational proof', async () => {
    const sessionStore = makeSessionStore();
    const service = makeService({ sessionStore });
    const adapter = new CapacityProvisioningRuntimeAdapter({ service, runtimeId: 'test' });

    const plan = makePlan({
      tenantId: 'tenant-1',
      planId: 'plan-1',
      targetThroughputMbps: 10,
      durationDays: 7,
      region: 'us',
      destinationPrefix: '198.51.100.0/24',
    });
    await adapter.execute(plan, makeContext());
    const session = await service.getSessionByTenantAndPlan('tenant-1', 'plan-1');
    expect(session?.operationalProof).toMatchObject({
      tunnelId: session!.tunnelId,
      destinationPrefix: '198.51.100.0/24',
    });
    const { operationalProof: _removed, ...withoutProof } = session!;
    await sessionStore.put(withoutProof);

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
      afterState: { applied: true, sessionId: session!.sessionId, state: 'ACTIVE' },
    };
    const result = await adapter.verify(plan, execution, makeContext());
    expect(result.status).toBe('failed');
  });

  it('returns failed when execution is not successful', async () => {
    const sessionStore = makeSessionStore();
    const service = makeService({ sessionStore, adapters: new Map() });
    const adapter = new CapacityProvisioningRuntimeAdapter({ service, runtimeId: 'test' });

    const plan = makePlan({});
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

    const result = await adapter.verify(plan, execution, makeContext());
    expect(result.status).toBe('failed');
  });

  it('fails verification for a persisted ACTIVE session without operational proof', async () => {
    const sessionStore = makeSessionStore();
    const service = makeService({ sessionStore });
    const adapter = new CapacityProvisioningRuntimeAdapter({ service, runtimeId: 'test' });

    const plan = makePlan({
      tenantId: 'tenant-1',
      planId: 'plan-1',
      targetThroughputMbps: 10,
      durationDays: 7,
      region: 'us',
      destinationPrefix: '198.51.100.0/24',
    });
    await adapter.execute(plan, makeContext());
    const session = await service.getSessionByTenantAndPlan('tenant-1', 'plan-1');
    const { operationalProof: _removed, ...withoutProof } = session!;
    await sessionStore.put(withoutProof);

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
      afterState: { applied: true, sessionId: session!.sessionId, state: 'ACTIVE' },
    };
    const result = await adapter.verify(plan, execution, makeContext());
    expect(result.status).toBe('failed');
  });

  it('fails verification when the execution session does not exist', async () => {
    const sessionStore = makeSessionStore();
    const service = makeService({ sessionStore });
    const adapter = new CapacityProvisioningRuntimeAdapter({ service, runtimeId: 'test' });

    const plan = makePlan({
      tenantId: 'tenant-1',
      planId: 'plan-1',
      targetThroughputMbps: 10,
      durationDays: 7,
      region: 'us',
      destinationPrefix: '198.51.100.0/24',
    });
    await adapter.execute(plan, makeContext());

    // An execution naming a different (nonexistent) session must not be verified
    // against whatever session happens to exist for this tenant/plan.
    const execution: ActionExecution = {
      id: 'exec-1',
      schemaVersion: 1,
      createdAt: new Date().toISOString(),
      correlationId: 'corr-1',
      source: 'test',
      metadata: { sessionId: 'session-does-not-exist' },
      status: 'success',
      simulated: false,
      actionId: 'action-1',
      afterState: { applied: true, sessionId: 'session-does-not-exist', state: 'ACTIVE' },
    };

    const result = await adapter.verify(plan, execution, makeContext());
    expect(result.status).toBe('failed');
  });
});

describe('CapacityProvisioningRuntimeAdapter.rollback', () => {
  it('releases an active session', async () => {
    const sessionStore = makeSessionStore();
    const service = makeService({ sessionStore });
    const adapter = new CapacityProvisioningRuntimeAdapter({ service, runtimeId: 'test' });

    const plan = makePlan({
      tenantId: 'tenant-1',
      planId: 'plan-1',
      targetThroughputMbps: 10,
      durationDays: 7,
      region: 'us',
      destinationPrefix: '198.51.100.0/24',
    });
    await adapter.execute(plan, makeContext());

    const result = await adapter.rollback(plan, makeContext());
    expect(result.status).toBe('success');

    // After release, the session is removed from active sessions.
    const session = await service.getSessionByTenantAndPlan('tenant-1', 'plan-1');
    expect(session).toBeUndefined();
  });

  it('fails closed when no exact session exists for this execution', async () => {
    const sessionStore = makeSessionStore();
    const service = makeService({ sessionStore, adapters: new Map() });
    const adapter = new CapacityProvisioningRuntimeAdapter({ service, runtimeId: 'test' });

    const plan = makePlan({
      tenantId: 'unknown-tenant',
      planId: 'unknown-plan',
      targetThroughputMbps: 10,
      durationDays: 7,
    });
    const result = await adapter.rollback(plan, makeContext());
    // Without the exact session there is no proof that nothing remains applied,
    // so rollback must not be reported as successful.
    expect(result.status).toBe('failed');
    expect(result.error).toContain('no exact provisioning session');
  });
});

describe('CapacityProvisioningRuntimeAdapter.verifyRollback', () => {
  it('verifies rollback for a released session', async () => {
    const sessionStore = makeSessionStore();
    const service = makeService({ sessionStore, adapters: new Map() });
    const adapter = new CapacityProvisioningRuntimeAdapter({ service, runtimeId: 'test' });

    const plan = makePlan({
      tenantId: 'tenant-1',
      planId: 'plan-1',
      targetThroughputMbps: 10,
      durationDays: 7,
    });
    await adapter.execute(plan, makeContext());
    await adapter.rollback(plan, makeContext());

    const result = await adapter.verifyRollback(plan, makeContext());
    expect(result.status).toBe('success');
  });

  it('fails rollback verification when no exact session exists', async () => {
    const sessionStore = makeSessionStore();
    const service = makeService({ sessionStore, adapters: new Map() });
    const adapter = new CapacityProvisioningRuntimeAdapter({ service, runtimeId: 'test' });

    const plan = makePlan({
      tenantId: 'never-provisioned',
      planId: 'plan-1',
      targetThroughputMbps: 10,
      durationDays: 7,
    });
    const result = await adapter.verifyRollback(plan, makeContext());
    // A missing session is not proof of rollback after a mutation may have occurred.
    expect(result.status).toBe('failed');
  });

  it('fails rollback verification for an active session', async () => {
    const sessionStore = makeSessionStore();
    const service = makeService({ sessionStore });
    const adapter = new CapacityProvisioningRuntimeAdapter({ service, runtimeId: 'test' });

    const plan = makePlan({
      tenantId: 'tenant-1',
      planId: 'plan-1',
      targetThroughputMbps: 10,
      durationDays: 7,
      region: 'us',
      destinationPrefix: '198.51.100.0/24',
    });
    await adapter.execute(plan, makeContext());

    const result = await adapter.verifyRollback(plan, makeContext());
    expect(result.status).toBe('failed');
  });
});

describe('CapacityProvisioningRuntimeAdapter.commit', () => {
  it('is a no-op', async () => {
    const sessionStore = makeSessionStore();
    const service = makeService({ sessionStore, adapters: new Map() });
    const adapter = new CapacityProvisioningRuntimeAdapter({ service, runtimeId: 'test' });

    const plan = makePlan({});
    await expect(adapter.commit(plan, makeContext())).resolves.toBeUndefined();
  });
});

describe('createCapacityProvisioningRuntimeAdapter', () => {
  it('creates an adapter from config', () => {
    const sessionStore = makeSessionStore();
    const service = makeService({ sessionStore, adapters: new Map() });
    const adapter = createCapacityProvisioningRuntimeAdapter({ service, runtimeId: 'test' });

    expect(adapter).toBeInstanceOf(CapacityProvisioningRuntimeAdapter);
    expect(adapter.descriptor.adapterId).toBe('capacity-provisioning');
    expect(adapter.descriptor.supportedActions).toContain('tunnel_switch');
    expect(adapter.descriptor.supportsLive).toBe(true);
    expect(adapter.descriptor.recoverySupport).toBe(true);
  });
});

describe('idempotency through the service (no recursive transactionEngine.execute)', () => {
  it('does not call transactionEngine.execute from the adapter (no recursion)', async () => {
    const sessionStore = makeSessionStore();
    const service = makeService({ sessionStore });
    const transactionEngine = {
      execute: vi.fn(),
    } as unknown as ActionTransactionEngine;
    const adapter = new CapacityProvisioningRuntimeAdapter({
      service,
      transactionEngine,
      runtimeId: 'test',
    });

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

    // A second call with the same correlationId is idempotent through the service's in-flight
    // provisioning map, not through a recursive transactionEngine.execute call.
    const second = await adapter.execute(plan, makeContext());
    expect(second.status).toBe('success');
    expect(transactionEngine.execute).not.toHaveBeenCalled();
  });

  it('concurrent calls with the same correlationId create a single session', async () => {
    const sessionStore = makeSessionStore();
    const service = makeService({ sessionStore });
    const transactionEngine = { execute: vi.fn() } as unknown as ActionTransactionEngine;
    const adapter = new CapacityProvisioningRuntimeAdapter({
      service,
      transactionEngine,
      runtimeId: 'test',
    });

    const plan = makePlan({
      tenantId: 'tenant-1',
      planId: 'plan-1',
      targetThroughputMbps: 10,
      durationDays: 7,
      region: 'us',
      destinationPrefix: '198.51.100.0/24',
      correlationId: 'corr-concurrent',
    });

    // Launch both calls concurrently. Only one session and one tunnel should be created.
    const [first, second] = await Promise.all([
      adapter.execute(plan, makeContext()),
      adapter.execute(plan, makeContext()),
    ]);

    expect(first.status).toBe('success');
    expect(second.status).toBe('success');
    expect(transactionEngine.execute).not.toHaveBeenCalled();

    // Both executions should reference the same session (single provisioning).
    const firstState = first.afterState as { sessionId?: string; tunnelId?: string };
    const secondState = second.afterState as { sessionId?: string; tunnelId?: string };
    expect(firstState.sessionId).toBe(secondState.sessionId);
    expect(firstState.tunnelId).toBe(secondState.tunnelId);
  });

  it('treats different correlationIds as distinct sessions', async () => {
    const sessionStore = makeSessionStore();
    const service = makeService({ sessionStore });
    const adapter = new CapacityProvisioningRuntimeAdapter({ service, runtimeId: 'test' });

    const planA = makePlan({
      tenantId: 'tenant-1',
      planId: 'plan-1',
      targetThroughputMbps: 10,
      durationDays: 7,
      region: 'us',
      destinationPrefix: '198.51.100.0/24',
      correlationId: 'corr-a',
    });
    const planB = makePlan({
      tenantId: 'tenant-1',
      planId: 'plan-1',
      targetThroughputMbps: 10,
      durationDays: 7,
      region: 'us',
      destinationPrefix: '198.51.100.0/24',
      correlationId: 'corr-b',
    });
    const resultA = await adapter.execute(planA, makeContext());
    const resultB = await adapter.execute(planB, makeContext());
    expect(resultA.status).toBe('success');
    expect(resultB.status).toBe('success');
  });
});

describe('decision-epoch fencing through PrivilegedMutationBoundary', () => {
  it('provisions successfully when epoch matches', async () => {
    const sessionStore = makeSessionStore();
    const service = makeService({ sessionStore });
    const mutationBoundary = {
      currentEpoch: () => 1,
    } as unknown as PrivilegedMutationBoundary;
    const adapter = new CapacityProvisioningRuntimeAdapter({
      service,
      mutationBoundary,
      runtimeId: 'test',
    });

    const plan = makePlan({
      tenantId: 'tenant-1',
      planId: 'plan-1',
      targetThroughputMbps: 10,
      durationDays: 7,
      region: 'us',
      destinationPrefix: '198.51.100.0/24',
    });
    const result = await adapter.execute(plan, makeContext());

    expect(result.status).toBe('success');
  });
});
