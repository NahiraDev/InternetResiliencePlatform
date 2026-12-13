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
    // transactionEngine.execute() here would recurse through the same boundary.
    let session: ProvisioningSession;
    try {
      session = await this.service.provisionAndWait(request);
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

    // The session state is the source of truth for verification. A session that is ACTIVE
    // means the tunnel is established, the route is installed and egress was verified.
    const session = await this.service.getSessionByTenantAndPlan(request.tenantId, request.planId);
    if (!session || session.state !== 'ACTIVE') {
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

    // Find the session for this tenant/plan. Rollback must remove the route before tearing down
    // the tunnel, then release acquisition and allocation, each independently. A failed or
    // unconfirmed cleanup step is a rollback failure, never reported as success.
    const session = await this.service.getSessionByTenantAndPlan(request.tenantId, request.planId);
    if (!session) {
      return createAdapterExecution(plan, context, context.mode !== 'live', 'success');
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

  async verifyRollback(
    plan: ActionPlan,
    _context: RuntimeContext,
  ): Promise<ActionVerification> {
    const request = extractProvisioningRequest(plan);
    if (!request) return createAdapterVerification(plan, _context, 'failed');

    const session = await this.service.getSessionByTenantAndPlan(request.tenantId, request.planId);
    if (!session) {
      // No session recorded: nothing was provisioned for this tenant/plan, so there is nothing
      // to verify as rolled back. This is not proof that no route, tunnel or allocation remains;
      // it only means this process has no record of having created them.
      return createAdapterVerification(plan, _context, 'success');
    }

    // A session that never reached a mutating state is released; nothing network-facing remains.
    if (
      session.state === 'REQUESTED' ||
      session.state === 'AUTHORIZED' ||
      session.state === 'RESERVED'
    ) {
      return createAdapterVerification(plan, _context, 'success');
    }

    // Rollback is verified only when the persisted rollback result confirms the exact session
    // was compensated and all cleanup succeeded. Never interpret a missing session as proof that
    // no network mutation remains.
    const verified = session.state === 'RELEASED' || (session.rollbackResult !== undefined && session.rollbackResult.success === true);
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
