import { deepFreeze, nextId, nowIso } from '../domain/ids.js';
import { createRuntimeContext } from '../context/context.js';
import type { ActionPlan, ActionValidation, RuntimeContext } from '../domain/types.js';
import { RuntimePolicyArbitrator } from '../policy/policy.js';
import { intentMutates } from '../intent/arbitration.js';
import {
  RuntimeAdapterRegistry,
  createDefaultRuntimeAdapterRegistry,
} from '../adapter-registry.js';

/**
 * True when a plan's selected action performs a mutation and therefore needs a
 * mutation-capable adapter. Read/advise-class actions (noop, health_reprobe) are
 * not mutations: health re-probing is the observation phase every cycle already
 * performs, and requiring a live mutation adapter for it blocked every live
 * cycle whose only candidate was a re-probe.
 */
export const planMutates = (plan: ActionPlan): boolean => intentMutates(plan.selectedAction.intent);

export class RuntimeActionValidator {
  private readonly active = new Set<string>();
  constructor(
    private readonly policy = new RuntimePolicyArbitrator(),
    private readonly adapters: RuntimeAdapterRegistry = createDefaultRuntimeAdapterRegistry(),
  ) {}
  lock(key: string): boolean {
    if (this.active.has(key)) return false;
    this.active.add(key);
    return true;
  }
  release(key: string): void {
    this.active.delete(key);
  }
  isActive(key: string): boolean {
    return this.active.has(key);
  }
  async validate(
    plan: ActionPlan,
    context: RuntimeContext,
    activeOperation = false,
  ): Promise<ActionValidation> {
    const normalizedContext = createRuntimeContext(context);
    const reasons: string[] = [];
    const policy = await this.policy.evaluate(plan, normalizedContext);
    reasons.push(...policy.reasons);
    if (normalizedContext.cancelled) reasons.push('context is cancelled');
    const deadlineMs = Date.parse(normalizedContext.deadline);
    if (!Number.isFinite(deadlineMs)) reasons.push('context deadline is invalid');
    else if (Date.now() >= deadlineMs) reasons.push('context deadline has expired');
    if (
      planMutates(plan) &&
      normalizedContext.mode === 'safe' &&
      !normalizedContext.securityContext.trusted
    )
      reasons.push('safe mode requires trusted authorization for mutation');
    if (
      plan.selectedAction.intent !== 'noop' &&
      normalizedContext.configuration.maxActionsPerCycle < 1
    )
      reasons.push('action budget exhausted');
    if (normalizedContext.observationSnapshot?.stale)
      reasons.push('stale telemetry cannot validate mutating plan');
    if (planMutates(plan)) {
      const adapter = this.adapters.findForAction(
        plan.selectedAction.intent,
        plan.requiredCapabilities,
      );
      if (!adapter)
        reasons.push('no adapter satisfies the selected action and required capabilities');
      else {
        if (normalizedContext.mode === 'live' && !adapter.descriptor.supportsLive)
          reasons.push(`adapter ${adapter.descriptor.adapterId} does not support live execution`);
        if (normalizedContext.mode !== 'live' && !adapter.descriptor.supportsSimulation)
          reasons.push(`adapter ${adapter.descriptor.adapterId} does not support simulation`);
        if (!adapter.descriptor.verificationSupport)
          reasons.push(`adapter ${adapter.descriptor.adapterId} does not support verification`);
      }
    }
    const dependencyKeys = [...plan.dependencies, plan.selectedAction.intent];
    if (activeOperation || dependencyKeys.some((key) => this.active.has(key)))
      reasons.push('conflicting operation is active');
    return deepFreeze({
      id: nextId('validation'),
      schemaVersion: 1,
      createdAt: nowIso(),
      correlationId: normalizedContext.correlationId,
      source: 'resilience-runtime',
      metadata: {},
      valid: reasons.length === 0,
      reasons,
      policy,
    });
  }
}
