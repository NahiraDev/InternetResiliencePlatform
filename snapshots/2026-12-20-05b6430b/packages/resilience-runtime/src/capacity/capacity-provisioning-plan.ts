/**
 * The one plan an operator capacity activation asks the privileged boundary to run.
 *
 * It mirrors the gateway-revert plan: the request is operator input, not authority. The
 * plan only names the exact provisioning parameters and the capability triple that uniquely
 * selects the capacity-provisioning adapter (`tunnel.write` + `route.write` +
 * `network.route` — no other registered adapter holds all three), so activation cannot be
 * shadowed by the single-tunnel or network adapters that win first-match selection for
 * narrower capability sets. Execution, verification and rollback stay with the boundary
 * and the capacity adapter; this file builds the plan and nothing else.
 */

import { deepFreeze, nextId, nowIso } from '../domain/ids.js';
import type { ActionPlan, RuntimeContext } from '../domain/types.js';
import type { ProvisioningRequest } from './capacity-provisioning.js';

export const CAPACITY_PROVISIONING_CAPABILITIES: readonly string[] = [
  'tunnel.write',
  'route.write',
  'network.route',
];

export interface CapacityProvisionResult {
  readonly outcome: 'provisioned' | 'failed' | 'refused';
  readonly code?: string;
  readonly reason?: string;
  readonly sessionId?: string;
  readonly allocationId?: string;
  /** Present when the request entered the privileged boundary. */
  readonly transaction?: {
    readonly id: string;
    readonly status: string;
    /** `phase:status`, in order. */
    readonly phases: readonly string[];
  };
}

export const createCapacityProvisioningPlan = (
  request: ProvisioningRequest,
  context: RuntimeContext,
): ActionPlan => {
  const audit = {
    schemaVersion: 1,
    createdAt: nowIso(),
    correlationId: context.correlationId,
    source: 'operator',
  } as const;
  // The correlation id pins this exact execution: when the operator supplies none, the
  // runtime context correlation identifies the session for verify/rollback resolution.
  const metadata = {
    tenantId: request.tenantId,
    planId: request.planId,
    targetThroughputMbps: request.targetThroughputMbps,
    durationDays: request.durationDays,
    ...(request.region !== undefined ? { region: request.region } : {}),
    ...(request.destinationPrefix !== undefined
      ? { destinationPrefix: request.destinationPrefix }
      : {}),
    correlationId: request.correlationId ?? context.correlationId,
  };
  // Unique per request: the boundary replays outcomes by action id, and a repeated
  // activation must observe the host and the entitlement again.
  const selectedAction = {
    ...audit,
    id: nextId('capacity-provision'),
    metadata,
    intent: 'tunnel_switch' as const,
    expectedBenefit: 1,
    risk: 0.5,
    confidence: 1,
    requiredCapabilities: CAPACITY_PROVISIONING_CAPABILITIES,
    dependencies: ['capacity'],
    postconditions: ['capacity session ACTIVE with egress verified through its tunnel'],
    verificationRequirements: ['exact provisioning session ACTIVE'],
    rejectionReasons: [],
  };
  return deepFreeze({
    ...audit,
    id: nextId('plan'),
    metadata,
    selectedAction,
    alternatives: [],
    rejectionReasons: [],
    expectedBenefit: 1,
    risk: 0.5,
    confidence: 1,
    policyResult: {
      allowed: true,
      reasons: [],
      requiredCapabilities: CAPACITY_PROVISIONING_CAPABILITIES,
    },
    requiredCapabilities: CAPACITY_PROVISIONING_CAPABILITIES,
    dependencies: ['capacity'],
    expectedPostconditions: ['capacity session ACTIVE with egress verified through its tunnel'],
    verificationRequirements: ['exact provisioning session ACTIVE'],
  });
};
