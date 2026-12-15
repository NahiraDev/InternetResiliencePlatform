import { describe, expect, it } from 'vitest';
import {
  CAPACITY_PROVISIONING_CAPABILITIES,
  createCapacityProvisioningPlan,
} from './capacity-provisioning-plan.js';
import type { RuntimeContext } from '../domain/types.js';

const context = {
  correlationId: 'ctx-correlation-1',
} as unknown as RuntimeContext;

describe('createCapacityProvisioningPlan', () => {
  it('carries the exact request and the uniquely-selecting capability triple', () => {
    const plan = createCapacityProvisioningPlan(
      {
        tenantId: 'tenant-1',
        planId: 'plan-1',
        targetThroughputMbps: 10,
        durationDays: 7,
        region: 'us',
        destinationPrefix: '198.51.100.0/24',
      },
      context,
    );
    expect(plan.selectedAction.intent).toBe('tunnel_switch');
    expect(plan.requiredCapabilities).toEqual(['tunnel.write', 'route.write', 'network.route']);
    expect([...CAPACITY_PROVISIONING_CAPABILITIES]).toEqual(plan.requiredCapabilities);
    expect(plan.metadata).toMatchObject({
      tenantId: 'tenant-1',
      planId: 'plan-1',
      targetThroughputMbps: 10,
      durationDays: 7,
      region: 'us',
      destinationPrefix: '198.51.100.0/24',
      // No operator correlation id: the context correlation pins this exact execution.
      correlationId: 'ctx-correlation-1',
    });
    expect(plan.policyResult.allowed).toBe(true);
  });

  it('preserves an explicit operator correlation id', () => {
    const plan = createCapacityProvisioningPlan(
      {
        tenantId: 'tenant-1',
        planId: 'plan-1',
        targetThroughputMbps: 10,
        durationDays: 7,
        correlationId: 'operator-corr-9',
      },
      context,
    );
    expect(plan.metadata['correlationId']).toBe('operator-corr-9');
    expect(plan.metadata['region']).toBeUndefined();
    expect(plan.metadata['destinationPrefix']).toBeUndefined();
  });
});
