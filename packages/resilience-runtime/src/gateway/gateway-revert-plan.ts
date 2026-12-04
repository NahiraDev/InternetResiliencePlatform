import { deepFreeze, nextId, nowIso } from '../domain/ids.js';
import type { ActionPlan, RuntimeContext } from '../domain/types.js';
import type { GatewayRevertReport } from '../canonical-network-adapter.js';

export const GATEWAY_REVERT_CAPABILITIES: readonly string[] = ['connectivity.failover', 'route.write'];

export interface GatewayRevertResult extends GatewayRevertReport {
  readonly gatewayId: string;
  /** Present when the revert entered the privileged boundary. */
  readonly transaction?: {
    readonly id: string;
    readonly status: string;
    /** `phase:status`, in order. */
    readonly phases: readonly string[];
  };
}

/** The one action an operator revert asks the privileged boundary to run. */
export const createGatewayRevertPlan = (
  request: { readonly gatewayId: string; readonly revision?: string | undefined },
  context: RuntimeContext,
): ActionPlan => {
  const audit = {
    schemaVersion: 1,
    createdAt: nowIso(),
    correlationId: context.correlationId,
    source: 'operator',
  } as const;
  // Unique per request: the boundary replays outcomes by action id, and a repeated revert has to
  // observe the host again.
  const selectedAction = {
    ...audit,
    id: nextId('gateway-revert'),
    metadata: { gatewayId: request.gatewayId, ...(request.revision ? { revision: request.revision } : {}) },
    intent: 'gateway_revert' as const,
    expectedBenefit: 1,
    risk: 0.5,
    confidence: 1,
    requiredCapabilities: GATEWAY_REVERT_CAPABILITIES,
    dependencies: ['gateway'],
    postconditions: ['gateway interface and routes absent'],
    verificationRequirements: ['observed host state'],
    rejectionReasons: [],
  };
  return deepFreeze({
    ...audit,
    id: nextId('plan'),
    metadata: {},
    selectedAction,
    alternatives: [],
    rejectionReasons: [],
    expectedBenefit: 1,
    risk: 0.5,
    confidence: 1,
    policyResult: { allowed: true, reasons: [], requiredCapabilities: GATEWAY_REVERT_CAPABILITIES },
    requiredCapabilities: GATEWAY_REVERT_CAPABILITIES,
    dependencies: ['gateway'],
    expectedPostconditions: ['gateway interface and routes absent'],
    verificationRequirements: ['observed host state'],
  });
};
