/**
 * Operator capacity activation through the canonical runtime: the request enters only as
 * a boundary plan whose capability triple uniquely selects the capacity adapter, live
 * trust is the runtime's own host trust, and `provisioned` requires a committed boundary
 * transaction verified against the exact ACTIVE session.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  CapacityProvisioningRuntimeAdapter,
  createCanonicalRuntime,
  CAPACITY_PROVISIONING_CAPABILITIES,
  RuntimeAdapterRegistry,
  type CapacityProvisioningService,
  type ProvisioningSession,
} from '../src/index.js';

const activeSession: ProvisioningSession = {
  sessionId: 'prov-1',
  tenantId: 'tenant-1',
  planId: 'plan-1',
  state: 'ACTIVE',
  tunnelId: 'tunnel-1',
  tunnelInterfaceName: 'wg-test',
  destinationPrefix: '198.51.100.0/24',
  operationalProof: {
    tunnelId: 'tunnel-1',
    interfaceName: 'wg-test',
    destinationPrefix: '198.51.100.0/24',
    verifiedAt: '2026-12-15T00:00:00.000Z',
  },
  correlationId: 'corr-1',
  decisionEpoch: 1,
  createdAt: '2026-12-15T00:00:00.000Z',
  updatedAt: '2026-12-15T00:00:00.000Z',
} as ProvisioningSession;

const request = {
  tenantId: 'tenant-1',
  planId: 'plan-1',
  targetThroughputMbps: 10,
  durationDays: 7,
  region: 'us',
  destinationPrefix: '198.51.100.0/24',
};

const runtimeFor = (capabilities: string[], service: CapacityProvisioningService) => {
  const registry = new RuntimeAdapterRegistry();
  registry.register(
    new CapacityProvisioningRuntimeAdapter({ service, runtimeId: 'daemon-capacity' }),
  );
  const { runtime } = createCanonicalRuntime({
    executionMode: 'real',
    adapters: registry,
    hostTrust: {
      principal: 'test-operator',
      capabilities,
      allowedActions: capabilities.includes('tunnel.write')
        ? ['noop', 'recovery', 'rollback', 'tunnel_switch']
        : ['noop', 'recovery', 'rollback'],
    },
  });
  return runtime;
};

const fakeService = (overrides: Record<string, unknown> = {}) =>
  ({
    provisionAndWait: vi.fn(async () => activeSession),
    getSession: vi.fn(async (sessionId: string) =>
      sessionId === activeSession.sessionId ? activeSession : undefined,
    ),
    getSessionByCorrelationId: vi.fn(async () => activeSession),
    rollbackProvisioning: vi.fn(async () => ({
      success: true,
      failures: [] as string[],
      session: activeSession,
    })),
    verifyRollback: vi.fn(async () => true),
    ...overrides,
  }) as unknown as CapacityProvisioningService;

const liveCapabilities = ['network.observe', ...CAPACITY_PROVISIONING_CAPABILITIES];

describe('operator capacity provision through the canonical runtime', () => {
  it('provisions exact ACTIVE capacity as a committed boundary transaction', async () => {
    const service = fakeService();
    const runtime = runtimeFor(liveCapabilities, service);

    const result = await runtime.provisionCapacity(request);

    expect(result).toMatchObject({
      outcome: 'provisioned',
      sessionId: 'prov-1',
      transaction: { status: 'committed' },
    });
    expect(result.transaction?.phases).toEqual(
      expect.arrayContaining(['policy:passed', 'security:passed', 'apply:passed', 'verify:passed']),
    );
    expect(service.provisionAndWait).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'tenant-1',
        planId: 'plan-1',
        targetThroughputMbps: 10,
        durationDays: 7,
        region: 'us',
        destinationPrefix: '198.51.100.0/24',
        correlationId: expect.any(String),
      }),
    );
  });

  it('is refused without live authority and never reaches the service', async () => {
    const service = fakeService();
    const runtime = runtimeFor(['network.observe'], service);

    const result = await runtime.provisionCapacity(request);

    expect(result).toMatchObject({ outcome: 'refused', code: 'not-authorized' });
    expect(service.provisionAndWait).not.toHaveBeenCalled();
  });

  it('reports failure without claiming provisioning when the service fails closed', async () => {
    const service = fakeService({
      provisionAndWait: vi.fn(async () => {
        throw new Error('no plan-issued entitlement exists for this tenant and scope');
      }),
      getSessionByCorrelationId: vi.fn(async () => undefined),
      getSession: vi.fn(async () => undefined),
    });
    const runtime = runtimeFor(liveCapabilities, service);

    const result = await runtime.provisionCapacity(request);

    expect(result.outcome).toBe('failed');
    expect(result.transaction?.status).not.toBe('committed');
    expect(service.provisionAndWait).toHaveBeenCalledTimes(1);
  });
});
