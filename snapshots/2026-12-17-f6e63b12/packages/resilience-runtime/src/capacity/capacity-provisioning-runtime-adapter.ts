/**
 * Runtime adapter that connects CapacityProvisioningService to the canonical ResilienceRuntime.
 *
 * The adapter is registered in the RuntimeAdapterRegistry so the CoordinatedActionExecutor can
 * find it for capacity-provisioning intents. The whole provisioning lifecycle runs inside the
 * PrivilegedMutationBoundary: prepare → snapshot → validate → policy → security → safety →
 * apply → verify → commit, with rollback → verifyRollback → recover on failure.
 *
 * No provider, gateway, endpoint, credential, capacity or usage is fabricated. The adapter
 * delegates to CapacityProvisioningService, which fails closed without a real entitlement,
 * real acquisition adapter and a real cumulative usage-counter reader.
 */

import {
  type ActionExecution,
  type ActionPlan,
  type ActionVerification,
  type RuntimeContext,
} from '../domain/types.js';
import {
  createAdapterExecution,
  createAdapterVerification,
  type RuntimeAdapter,
  type RuntimeAdapterDescriptor,
} from '../adapter-registry.js';
import {
  CapacityProvisioningService,
  type ProvisioningRequest,
  type ProvisioningSession,
} from './capacity-provisioning.js';
import type { PrivilegedMutationBoundary } from '../transactions/privileged-boundary.js';
import type { ActionTransactionEngine } from '../transactions/action-transaction.js';
import { deepFreeze, nextId, nowIso } from '../domain/ids.js';

/**
 * Extracts a provisioning request from a runtime action plan's metadata.
 * Returns undefined when the plan does not carry capacity-provisioning parameters.
 */
function extractProvisioningRequest(plan: ActionPlan): ProvisioningRequest | undefined {
  const meta = plan.metadata as Record<string, unknown>;
  const tenantId = meta['tenantId'];
  const planId = meta['planId'];
  const targetThroughputMbps = meta['targetThroughputMbps'];
  const durationDays = meta['durationDays'] as number | undefined;
  const region = meta['region'];
  const correlationId = meta['correlationId'] as string | undefined;
  const destinationPrefix = meta['destinationPrefix'] as string | undefined;

  if (typeof tenantId !== 'string' || typeof planId !== 'string') return undefined;
  if (typeof targetThroughputMbps !== 'number' || !Number.isFinite(targetThroughputMbps))
    return undefined;
  if (durationDays === undefined || !Number.isInteger(durationDays) || durationDays < 1)
    return undefined;

  return {
    tenantId,
    planId,
    targetThroughputMbps,
    durationDays,
    ...(region !== undefined ? { region: String(region) } : {}),
    ...(correlationId !== undefined ? { correlationId } : {}),
    ...(destinationPrefix !== undefined ? { destinationPrefix } : {}),
  };
}

function sessionIdFromRecord(record: unknown): string | undefined {
  if (!record || typeof record !== 'object') return undefined;
  const sessionId = (record as Record<string, unknown>)['sessionId'];
  return typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : undefined;
}

export interface CapacityProvisioningRuntimeAdapterConfig {
  readonly service: CapacityProvisioningService;
  readonly mutationBoundary?: PrivilegedMutationBoundary | undefined;
  readonly transactionEngine?: ActionTransactionEngine | undefined;
  readonly runtimeId: string;
}

export class CapacityProvisioningRuntimeAdapter implements RuntimeAdapter {
  readonly descriptor: RuntimeAdapterDescriptor = {
    adapterId: 'capacity-provisioning',
    subsystem: 'connectivity',
    version: '1.0.0',
    capabilities: ['tunnel.write', 'route.write', 'network.route'],
    supportedActions: ['tunnel_switch', 'route_change', 'provider_switch'],
    supportsSimulation: true,
    supportsSafe: true,
    supportsLive: true,
    requiredPermissions: [],
    requiredKernelCapabilities: [],
    verificationSupport: true,
    recoverySupport: true,
  };

  private readonly service: CapacityProvisioningService;
  private readonly mutationBoundary: PrivilegedMutationBoundary | undefined;
  private readonly transactionEngine: ActionTransactionEngine | undefined;
  private readonly runtimeId: string;

  constructor(config: CapacityProvisioningRuntimeAdapterConfig) {
    this.service = config.service;
    this.mutationBoundary = config.mutationBoundary;
    this.transactionEngine = config.transactionEngine;
    this.runtimeId = config.runtimeId;
  }

  /**
   * Resolves the exact session belonging to this execution, never an arbitrary tenant/plan
   * match. An explicit session ID (from the execution result or plan metadata) wins and must
   * match the request's tenant/plan; otherwise the execution correlation (plan metadata or
   * runtime context) identifies the session, including terminal sessions whose persisted
   * rollback outcome must remain visible. Returns undefined when no exact session can be
   * established, which callers must treat as failure rather than success.
   */
  private async resolveExactSession(
    plan: ActionPlan,
    request: ProvisioningRequest,
    context: RuntimeContext,
    execution?: ActionExecution,
  ): Promise<ProvisioningSession | undefined> {
    const explicitSessionId =
      sessionIdFromRecord(execution?.metadata) ??
      sessionIdFromRecord(execution?.afterState) ??
      sessionIdFromRecord(plan.metadata as Record<string, unknown>);

    if (explicitSessionId !== undefined) {
      const session = await this.service.getSession(explicitSessionId);
      if (!session) return undefined;
      if (session.tenantId !== request.tenantId || session.planId !== request.planId) {
        return undefined;
      }
      return session;
    }

    const correlationId = request.correlationId ?? context.correlationId;
    return this.service.getSessionByCorrelationId(correlationId, request.tenantId, request.planId);
  }

  async execute(plan: ActionPlan, context: RuntimeContext): Promise<ActionExecution> {
    const request = extractProvisioningRequest(plan);
    if (!request) {
      return deepFreeze({
        id: nextId('exec'),
        schemaVersion: 1,
        createdAt: nowIso(),
        correlationId: context.correlationId,
        source: 'resilience-runtime',
        metadata: {},
        status: 'failed',
        simulated: context.mode !== 'live',
        actionId: plan.selectedAction.id,
        beforeState: { mode: context.mode },
        afterState: { applied: false },
        error: 'no capacity-provisioning request in plan metadata',
      });
    }

    // Provisioning is a privileged live mutation. Simulation and safe modes are observe-and-decide
    // only: they must not acquire resources, establish tunnels, install routes, or perform any
    // live mutation. Fail closed instead of executing through a second path.
    if (context.mode !== 'live') {
      return deepFreeze({
        id: nextId('exec'),
        schemaVersion: 1,
        createdAt: nowIso(),
        correlationId: context.correlationId,
        source: 'resilience-runtime',
        metadata: {},
        status: 'failed',
        simulated: true,
        actionId: plan.selectedAction.id,
        beforeState: { mode: context.mode },
        afterState: { applied: false },
        error: `capacity provisioning is not available in ${context.mode} mode; live mutation required`,
      });
    }

    // Idempotency is handled by the service's in-flight provisioning map keyed on correlationId.
    // The adapter must not re-enter the transaction engine: this adapter is itself invoked by the
    // CoordinatedActionExecutor that the transaction engine wraps, so calling
    // transactionEngine.execute() here would recurse through the same boundary. When the plan
    // carries no explicit correlationId, the runtime context correlation identifies this exact
    // execution so later verify/rollback calls can resolve the same session.
    const effectiveRequest: ProvisioningRequest = request.correlationId
      ? request
      : { ...request, correlationId: context.correlationId };
    let session: ProvisioningSession;
    try {
      session = await this.service.provisionAndWait(effectiveRequest);
    } catch (error) {
      return deepFreeze({
        id: nextId('exec'),
        schemaVersion: 1,
        createdAt: nowIso(),
        correlationId: context.correlationId,
        source: 'resilience-runtime',
        metadata: {},
        status: 'failed',
        simulated: false,
        actionId: plan.selectedAction.id,
        beforeState: { mode: context.mode },
        afterState: { applied: false },
        error: error instanceof Error ? error.message : 'provisioning failed',
      });
    }

    if (session.state !== 'ACTIVE') {
      return deepFreeze({
        id: nextId('exec'),
        schemaVersion: 1,
        createdAt: nowIso(),
        correlationId: context.correlationId,
        source: 'resilience-runtime',
        metadata: {},
        status: 'failed',
        simulated: false,
        actionId: plan.selectedAction.id,
        beforeState: { mode: context.mode },
        afterState: { applied: false },
        error: `provisioning did not reach ACTIVE: state=${session.state}, reason=${session.failureReason ?? 'unknown'}`,
      });
    }

    return deepFreeze({
      id: nextId('exec'),
      schemaVersion: 1,
      createdAt: nowIso(),
      correlationId: context.correlationId,
      source: 'resilience-runtime',
      metadata: { sessionId: session.sessionId, allocationId: session.allocation?.allocationId },
      status: 'success',
      simulated: false,
      actionId: plan.selectedAction.id,
      beforeState: { mode: context.mode },
      afterState: {
        applied: true,
        sessionId: session.sessionId,
        allocationId: session.allocation?.allocationId,
        tunnelId: session.tunnelId,
        state: session.state,
      },
    });
  }

  async verify(
    plan: ActionPlan,
    execution: ActionExecution,
    context: RuntimeContext,
  ): Promise<ActionVerification> {
    const request = extractProvisioningRequest(plan);
    if (!request || execution.status !== 'success') {
      return createAdapterVerification(plan, context, 'failed');
    }

    // The exact session belonging to this execution is the source of truth for verification.
    // ACTIVE is accepted only with persisted operational proof naming this exact tunnel,
    // provider-established interface and destination; a state string alone is not proof.
<<<<<<< HEAD
    // A different session for the same tenant/plan must never satisfy this.
=======
>>>>>>> 7d73ee95 (fix(capacity): connect durable metering, accounting and restart recovery)
    const session = await this.resolveExactSession(plan, request, context, execution);
    if (
      !session ||
      session.state !== 'ACTIVE' ||
      !session.operationalProof ||
      !session.tunnelId ||
      !session.tunnelInterfaceName ||
      !session.destinationPrefix ||
      session.operationalProof.tunnelId !== session.tunnelId ||
      session.operationalProof.interfaceName !== session.tunnelInterfaceName ||
      session.operationalProof.destinationPrefix !== session.destinationPrefix
    ) {
      return createAdapterVerification(plan, context, 'failed');
    }

    return createAdapterVerification(plan, context, 'success');
  }

  async rollback(plan: ActionPlan, context: RuntimeContext): Promise<ActionExecution> {
    const request = extractProvisioningRequest(plan);
    if (!request) {
      return createAdapterExecution(plan, context, context.mode !== 'live', 'failed');
    }

    // Rollback is a privileged live mutation. Simulation and safe modes must not perform live
    // teardown of routes or tunnels. Fail closed instead.
    if (context.mode !== 'live') {
      return deepFreeze({
        id: nextId('exec'),
        schemaVersion: 1,
        createdAt: nowIso(),
        correlationId: context.correlationId,
        source: 'resilience-runtime',
        metadata: {},
        status: 'failed',
        simulated: true,
        actionId: plan.selectedAction.id,
        beforeState: { mode: context.mode },
        afterState: { applied: false },
        error: `rollback is not available in ${context.mode} mode; live mutation required`,
      });
    }

    // Find the exact session for this execution. Rollback must remove the route before tearing
    // down the tunnel, then release acquisition and allocation, each independently. A failed
    // or unconfirmed cleanup step is a rollback failure, never reported as success; and when
    // no exact session can be established, rollback cannot be claimed successful because
    // there is no proof that nothing from this execution remains applied.
    const session = await this.resolveExactSession(plan, request, context);
    if (!session) {
      return deepFreeze({
        id: nextId('exec'),
        schemaVersion: 1,
        createdAt: nowIso(),
        correlationId: context.correlationId,
        source: 'resilience-runtime',
        metadata: {},
        status: 'failed',
        simulated: false,
        actionId: plan.selectedAction.id,
        beforeState: { mode: context.mode },
        afterState: { applied: false },
        error:
          'rollback incomplete: no exact provisioning session found for this execution; cannot verify that no route, tunnel or allocation remains',
      });
    }

    let result;
    try {
      result = await this.service.rollbackProvisioning(session.sessionId);
    } catch (error) {
      return deepFreeze({
        id: nextId('exec'),
        schemaVersion: 1,
        createdAt: nowIso(),
        correlationId: context.correlationId,
        source: 'resilience-runtime',
        metadata: {},
        status: 'failed',
        simulated: false,
        actionId: plan.selectedAction.id,
        beforeState: { mode: context.mode },
        afterState: { applied: false },
        error: `rollback threw: ${error instanceof Error ? error.message : String(error)}`,
      });
    }

    if (!result.success) {
      return deepFreeze({
        id: nextId('exec'),
        schemaVersion: 1,
        createdAt: nowIso(),
        correlationId: context.correlationId,
        source: 'resilience-runtime',
        metadata: {},
        status: 'failed',
        simulated: false,
        actionId: plan.selectedAction.id,
        beforeState: { mode: context.mode },
        afterState: { applied: false },
        error: `rollback incomplete: ${result.failures.join('; ')}`,
      });
    }

    return createAdapterExecution(plan, context, context.mode !== 'live', 'success');
  }

  async commit(_plan: ActionPlan, _context: RuntimeContext): Promise<void> {
    // Allocation is already committed (status='active') when the session reaches ACTIVE.
    // Nothing additional to persist here.
    return undefined;
  }

  async verifyRollback(plan: ActionPlan, _context: RuntimeContext): Promise<ActionVerification> {
    const request = extractProvisioningRequest(plan);
    if (!request) return createAdapterVerification(plan, _context, 'failed');

    // Rollback is verified only for the exact session of this execution, and only when its
    // persisted rollback result confirms successful compensation (with any allocation
    // verifiably released). A missing session, a session in a non-mutating state without a
    // persisted result, a RELEASED state alone, or a persisted failed rollback are all
    // failures — including for terminal sessions removed from the active map.
    const session = await this.resolveExactSession(plan, request, _context);
    if (!session) {
      return createAdapterVerification(plan, _context, 'failed');
    }

    const verified = await this.service.verifyRollback(session.sessionId);
    return createAdapterVerification(plan, _context, verified ? 'success' : 'failed');
  }
}

/**
 * Convenience factory for creating the capacity-provisioning runtime adapter with a fully wired
 * CapacityProvisioningService.
 */
export function createCapacityProvisioningRuntimeAdapter(
  config: CapacityProvisioningRuntimeAdapterConfig,
): CapacityProvisioningRuntimeAdapter {
  return new CapacityProvisioningRuntimeAdapter(config);
}
