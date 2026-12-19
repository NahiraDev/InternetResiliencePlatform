/**
 * Read/advise-class actions (noop, health_reprobe) are not mutations.
 *
 * A live cycle whose only candidate was a health re-probe used to fail validation with
 * "adapter network-intelligence does not support live execution" and the runtime stayed
 * blocked every cycle, even though the observation phase had already re-collected everything
 * a re-probe would do. These tests pin the corrected behaviour and the fail-closed guarantee
 * that real mutations still require a live-capable adapter.
 */
import { describe, expect, it } from 'vitest';
import {
  CoordinatedActionExecutor,
  InMemoryEventSink,
  RuntimeActionValidator,
  RuntimeAdapterRegistry,
  createCapabilitySnapshot,
  createDefaultRuntimeAdapterRegistry,
  createPolicySnapshot,
  createRuntimeContext,
  defaultPolicy,
  type ActionPlan,
  type CandidateAction,
  type RuntimeContext,
} from '../src/index.js';
import { SafetyRollbackRecoveryKernel } from '../src/safety/safety-kernel.js';
import { createPrivilegedMutationBoundary } from '../src/transactions/privileged-boundary.js';
import { ACTION_CLASS } from '../src/intent/arbitration.js';

const liveContext = (allowedActions: readonly string[]): RuntimeContext =>
  createRuntimeContext({
    mode: 'live',
    securityContext: { trusted: true, principal: 'test' },
    capabilitySnapshot: createCapabilitySnapshot(['network.observe', 'route.write'], true),
    policySnapshot: createPolicySnapshot({
      ...defaultPolicy('live'),
      allowedActions: [...allowedActions],
      simulationOnly: false,
    }),
  });

const candidate = (
  intent: CandidateAction['intent'],
  overrides: Partial<CandidateAction> = {},
): CandidateAction => ({
  id: `candidate-${intent}-${Math.random().toString(36).slice(2, 8)}`,
  schemaVersion: 1,
  createdAt: new Date().toISOString(),
  correlationId: 'corr-advisory',
  source: 'test',
  metadata: {},
  intent,
  expectedBenefit: 0.2,
  risk: 0.05,
  confidence: 0.95,
  requiredCapabilities: [],
  dependencies: [intent],
  postconditions: [`${intent} postcondition`],
  verificationRequirements: [`${intent} verification`],
  rejectionReasons: [],
  ...overrides,
});

const planFor = (action: CandidateAction, context: RuntimeContext): ActionPlan =>
  ({
    id: `plan-${action.id}`,
    schemaVersion: 1,
    createdAt: new Date().toISOString(),
    correlationId: context.correlationId,
    source: 'test',
    metadata: {},
    selectedAction: action,
    alternatives: [],
    rejectionReasons: [],
    expectedBenefit: action.expectedBenefit,
    risk: action.risk,
    confidence: action.confidence,
    policyResult: { allowed: true, reasons: [], requiredCapabilities: action.requiredCapabilities },
    requiredCapabilities: action.requiredCapabilities,
    dependencies: action.dependencies,
    expectedPostconditions: action.postconditions,
    verificationRequirements: action.verificationRequirements,
  }) as ActionPlan;

describe('advisory actions in live mode', () => {
  it('classifies health_reprobe as advise and noop as read, mutations otherwise', () => {
    expect(ACTION_CLASS.health_reprobe).toBe('advise');
    expect(ACTION_CLASS.noop).toBe('read');
    expect(ACTION_CLASS.route_change).toBe('autonomous');
  });

  it('validates a health_reprobe plan in live mode without a mutation adapter', async () => {
    const context = liveContext(['health_reprobe']);
    const plan = planFor(candidate('health_reprobe'), context);
    const validation = await new RuntimeActionValidator(
      undefined,
      createDefaultRuntimeAdapterRegistry(),
    ).validate(plan, context);
    expect(validation.valid).toBe(true);
    expect(validation.reasons).toEqual([]);
  });

  it('still refuses a live mutation whose only adapter cannot execute live', async () => {
    // Fail-closed is unchanged for real mutations: an intent with no live-capable adapter
    // must stay blocked rather than being waved through as "advisory".
    const context = liveContext(['provider_switch']);
    const plan = planFor(
      candidate('provider_switch', { requiredCapabilities: ['plugin.action'] }),
      context,
    );
    const validation = await new RuntimeActionValidator(
      undefined,
      createDefaultRuntimeAdapterRegistry(),
    ).validate(plan, context);
    expect(validation.valid).toBe(false);
    expect(validation.reasons.join(' ')).toContain('does not support live execution');
  });

  it('executes a health_reprobe plan as an advisory no-op instead of failing the adapter check', async () => {
    const context = liveContext(['health_reprobe']);
    const plan = planFor(candidate('health_reprobe'), context);
    const execution = await new CoordinatedActionExecutor(
      createDefaultRuntimeAdapterRegistry(),
    ).execute(plan, context);
    expect(execution.status).toBe('skipped');
    expect(execution.simulated).toBe(true);
    expect(execution.metadata).toMatchObject({ advisory: true });
    expect(execution.afterState).toMatchObject({ reobserved: true });
  });

  it('does not hold an advisory action to mutation safety requirements', () => {
    const events = new InMemoryEventSink();
    const kernel = new SafetyRollbackRecoveryKernel(events, {
      recover: async () => {
        throw new Error('not expected');
      },
    });
    const untrustedLive = createRuntimeContext({
      mode: 'live',
      securityContext: { trusted: false },
      capabilitySnapshot: createCapabilitySnapshot([], true),
      policySnapshot: createPolicySnapshot({ ...defaultPolicy('live'), allowedActions: [] }),
    });
    const reprobe = kernel.assess(
      planFor(candidate('health_reprobe'), untrustedLive),
      untrustedLive,
    );
    expect(reprobe.allowed).toBe(true);
    // A real mutation is still held to the trusted-authorization requirement.
    const mutation = kernel.assess(
      planFor(candidate('route_change', { requiredCapabilities: ['route.write'] }), untrustedLive),
      untrustedLive,
    );
    expect(mutation.allowed).toBe(false);
    expect(mutation.reasons).toContain('trusted authorization is required for mutation');
  });

  it('commits a health_reprobe plan through the privileged boundary without mutating', async () => {
    const events = new InMemoryEventSink();
    const adapters = createDefaultRuntimeAdapterRegistry();
    const boundary = createPrivilegedMutationBoundary({
      executor: new CoordinatedActionExecutor(adapters),
      events,
      safetyKernel: new SafetyRollbackRecoveryKernel(events, {
        recover: async () => {
          throw new Error('recovery must not be needed for an advisory action');
        },
      }),
      validator: new RuntimeActionValidator(undefined, adapters),
      adapters,
    });
    const context = liveContext(['health_reprobe']);
    const outcome = await boundary.mutate({
      plan: planFor(candidate('health_reprobe'), context),
      context,
      actor: {
        actorId: 'rt',
        boundary: 'canonical-runtime',
        grantedCapabilities: [],
        verified: true,
      },
      mutationId: 'mut-advisory',
      idempotencyKey: 'idem-advisory-1',
      resourceId: 'health_reprobe',
    });
    expect(outcome.status).toBe('committed');
    expect(outcome.partialFailure).toBe(false);
  });

  it('still fails closed when a mutation execution is skipped in live mode', async () => {
    // The advisory verification exemption must not leak to mutations: a skipped execution
    // for a mutating intent is not a verified mutation.
    const events = new InMemoryEventSink();
    const adapters = new RuntimeAdapterRegistry();
    const boundary = createPrivilegedMutationBoundary({
      executor: new CoordinatedActionExecutor(adapters),
      events,
      safetyKernel: new SafetyRollbackRecoveryKernel(events, {
        recover: async () => ({ status: 'success', reasons: [] }) as never,
      }),
      validator: new RuntimeActionValidator(undefined, adapters),
      adapters,
    });
    const context = liveContext(['route_change']);
    const mutationPlan = planFor(
      candidate('route_change', { requiredCapabilities: ['route.write'] }),
      context,
    );
    // No adapter registered for route_change: the executor reports "no adapter" as a failed
    // execution, and the boundary must compensate rather than commit.
    const outcome = await boundary.mutate({
      plan: mutationPlan,
      context,
      actor: {
        actorId: 'rt',
        boundary: 'canonical-runtime',
        grantedCapabilities: ['route.write'],
        verified: true,
      },
      mutationId: 'mut-mutation',
      idempotencyKey: 'idem-mutation-1',
      resourceId: 'route_change',
    });
    expect(outcome.status).not.toBe('committed');
  });
});
