/**
 * What the privileged boundary owes an applied mutation: the verifier sees what was really
 * applied, only a verified mutation is committed, and nothing applied is ever abandoned.
 */
import { describe, expect, it } from 'vitest';
import {
  CoordinatedActionExecutor,
  InMemoryEventSink,
  RuntimeActionValidator,
  RuntimeAdapterRegistry,
  createAdapterExecution,
  createAdapterVerification,
  createCanonicalRuntime,
  createCapabilitySnapshot,
  createPolicySnapshot,
  createRuntimeContext,
  defaultPolicy,
  type ActionExecution,
  type ActionPlan,
  type RuntimeAdapter,
  type RuntimeContext,
} from '../src/index.js';
import { SafetyRollbackRecoveryKernel } from '../src/safety/safety-kernel.js';
import { createPrivilegedMutationBoundary } from '../src/transactions/privileged-boundary.js';
import { ConnectivityManager } from '@irp/connectivity';
import { RoutingEngine } from '@irp/routing';

const liveContext = (): RuntimeContext =>
  createRuntimeContext({
    mode: 'live',
    securityContext: { trusted: true, principal: 'test' },
    capabilitySnapshot: createCapabilitySnapshot(['route.write'], true),
    policySnapshot: createPolicySnapshot({
      ...defaultPolicy('live'),
      allowedActions: ['route_change'],
      simulationOnly: false,
    }),
  });

const routePlan = (): ActionPlan =>
  ({
    id: 'plan-route',
    schemaVersion: 1,
    createdAt: new Date().toISOString(),
    correlationId: 'corr',
    source: 'test',
    metadata: {},
    selectedAction: {
      id: 'act-route',
      schemaVersion: 1,
      createdAt: new Date().toISOString(),
      correlationId: 'corr',
      source: 'test',
      metadata: {},
      intent: 'route_change',
      expectedBenefit: 0.9,
      risk: 0.1,
      confidence: 0.9,
      requiredCapabilities: ['route.write'],
      dependencies: ['route_change'],
      postconditions: ['route_change verified'],
      verificationRequirements: ['destination outcome'],
      rejectionReasons: [],
    },
    alternatives: [],
    rejectionReasons: [],
    expectedBenefit: 0.9,
    risk: 0.1,
    confidence: 0.9,
    policyResult: { allowed: true, reasons: [], requiredCapabilities: ['route.write'] },
    requiredCapabilities: ['route.write'],
    dependencies: ['route_change'],
    expectedPostconditions: ['route_change verified'],
    verificationRequirements: ['destination outcome'],
  }) as ActionPlan;

const build = (script: { commitFails?: boolean; afterApply?: () => void }) => {
  const calls: string[] = [];
  let verified: ActionExecution | undefined;
  const adapter: RuntimeAdapter = {
    descriptor: {
      adapterId: 'scripted',
      subsystem: 'routing',
      version: '1',
      capabilities: ['route.write'],
      supportedActions: ['route_change'],
      supportsSimulation: true,
      supportsSafe: true,
      supportsLive: true,
      requiredPermissions: [],
      requiredKernelCapabilities: [],
      verificationSupport: true,
      recoverySupport: true,
    },
    execute: async (plan, context) => {
      calls.push('execute');
      script.afterApply?.();
      return { ...createAdapterExecution(plan, context, false), metadata: { marker: 'applied' } };
    },
    verify: async (plan, execution, context) => {
      calls.push('verify');
      verified = execution;
      return createAdapterVerification(plan, context, 'success');
    },
    commit: async () => {
      calls.push('commit');
      if (script.commitFails) throw new Error('record could not be written');
    },
    rollback: async (plan, context) => {
      calls.push('rollback');
      return createAdapterExecution(plan, context, false);
    },
    verifyRollback: async (plan, context) => createAdapterVerification(plan, context, 'success'),
  };
  const adapters = new RuntimeAdapterRegistry();
  adapters.register(adapter);
  const events = new InMemoryEventSink();
  const boundary = createPrivilegedMutationBoundary({
    executor: new CoordinatedActionExecutor(adapters),
    events,
    safetyKernel: new SafetyRollbackRecoveryKernel(events, {
      recover: async () => {
        throw new Error('not expected');
      },
    }),
    validator: new RuntimeActionValidator(undefined, adapters),
    adapters,
  });
  const mutate = (context: RuntimeContext = liveContext()) =>
    boundary.mutate({
      plan: routePlan(),
      context,
      actor: { actorId: 'rt', boundary: 'canonical-runtime', grantedCapabilities: ['route.write'], verified: true },
      mutationId: 'mut',
      idempotencyKey: `idem-${Math.random()}`,
      resourceId: 'route_change',
    });
  return { mutate, calls, events, verified: () => verified };
};

describe('privileged boundary commit', () => {
  it('verifies the real execution and commits only afterwards', async () => {
    const { mutate, calls, verified } = build({});
    expect((await mutate()).status).toBe('committed');
    expect(calls).toEqual(['execute', 'verify', 'commit']);
    expect(verified()?.metadata.marker).toBe('applied');
  });

  it('compensates when the verified mutation cannot be made durable', async () => {
    const { mutate, calls, events } = build({ commitFails: true });
    expect((await mutate()).status).toBe('recovered');
    expect(calls).toContain('rollback');
    expect(events.events.map((e) => e.event)).not.toContain('runtime.mutation.committed');
  });

  it('compensates, rather than abandons, a mutation cancelled while it was applying', async () => {
    let cancelled = false;
    const { mutate, calls } = build({ afterApply: () => (cancelled = true) });
    const context = Object.defineProperty({ ...liveContext() }, 'cancelled', {
      get: () => cancelled,
      enumerable: true,
    });
    const outcome = await mutate(context);
    expect(calls).toEqual(['execute', 'rollback']);
    expect(outcome.status).toBe('recovered');
  });
});

describe('runtime after a recovered cycle', () => {
  it('runs the next cycle instead of failing on its own state', async () => {
    const { runtime } = createCanonicalRuntime({
      executionMode: 'real',
      networkControlPlane: { connectivity: new ConnectivityManager(), routing: new RoutingEngine() },
    });
    (runtime as unknown as { mutationBoundary: { mutate: unknown } }).mutationBoundary.mutate = async () => ({
      status: 'recovered',
      transactionId: 'tx',
      reasons: ['verification-failed'],
    });
    const input = {
      mode: 'safe' as const,
      securityContext: { trusted: true, principal: 'test' },
      capabilitySnapshot: createCapabilitySnapshot(['network.observe'], true),
    };
    expect((await runtime.cycle(input)).outcome).toBe('recovered');
    await expect(runtime.cycle(input)).resolves.toMatchObject({ outcome: 'recovered' });
  });
});
