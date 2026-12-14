import { describe, expect, it } from 'vitest';
import {
  CapacityProvisioningService,
  InMemoryAllocationStore,
  InMemoryEntitlementStore,
  InMemoryProvisioningSessionStore,
  InMemoryUsageLedgerStore,
  type CapacityProvisioningDependencies,
  type ProvisioningSession,
  type UsageCounterSnapshot,
} from './capacity-provisioning.js';

const baseline: UsageCounterSnapshot = {
  bytesIn: 1_000,
  bytesOut: 2_000,
  measuredAt: '2026-12-07T00:00:00.000Z',
  source: 'tunnel-counter',
};

const current: UsageCounterSnapshot = {
  bytesIn: 1_500,
  bytesOut: 2_500,
  measuredAt: '2026-12-07T00:01:00.000Z',
  source: 'tunnel-counter',
};

const session = (overrides: Partial<ProvisioningSession> = {}): ProvisioningSession => ({
  sessionId: 'session-recovery',
  tenantId: 'tenant-1',
  planId: 'plan-1',
  state: 'ACTIVE',
  entitlement: {
    entitlementId: 'ent-1',
    tenantId: 'tenant-1',
    planId: 'plan-1',
    scope: 'bandwidth.mbps.10.region.us',
    quotaBytes: 10_000,
    usedBytes: 0,
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    renewal: { autoRenew: false },
    status: 'active',
  },
  allocation: {
    allocationId: 'alloc-1',
    offerId: 'offer-1',
    entitlementId: 'ent-1',
    tenantId: 'tenant-1',
    reservedThroughputMbps: 10,
    reservedBytes: 1_000,
    startAt: '2026-12-06T00:00:00.000Z',
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    fencingToken: 'fence-1',
    decisionEpoch: 1,
    status: 'active',
  },
  tunnelId: 'tunnel-old',
  tunnelInterfaceName: 'wg-test',
  tunnelConfig: {
    protocol: 'wireguard',
    localEndpoint: { host: '10.0.0.1', port: 51820, family: 'ipv4' },
    remoteEndpoint: { host: '198.51.100.10', port: 51820, family: 'ipv4' },
    parameters: { gatewayId: 'gateway-1' },
  },
  destinationPrefix: '198.51.100.0/24',
  usageBaseline: baseline,
  createdAt: '2026-12-06T00:00:00.000Z',
  updatedAt: '2026-12-06T00:00:00.000Z',
  decisionEpoch: 1,
  correlationId: 'corr-recovery',
  ...overrides,
});

async function setup(
  overrides: Partial<ProvisioningSession> = {},
  options: { omitBaseline?: boolean } = {},
) {
  const persisted = session(overrides);
  if (options.omitBaseline) delete persisted.usageBaseline;
  const sessionStore = new InMemoryProvisioningSessionStore();
  const entitlementStore = new InMemoryEntitlementStore();
  const allocationStore = new InMemoryAllocationStore();
  const usageLedgerStore = new InMemoryUsageLedgerStore();
  await sessionStore.put(persisted);
  await entitlementStore.put(persisted.entitlement!);
  await allocationStore.put(persisted.allocation!);
  const recoverTunnel = async (input: {
    tunnelId: string;
    tunnelConfig: ProvisioningSession['tunnelConfig'];
    expectedInterfaceName: string;
  }) => {
    expect(['tunnel-old', 'tunnel-new']).toContain(input.tunnelId);
    expect(input.expectedInterfaceName).toBe('wg-test');
    return { tunnelId: 'tunnel-new', interfaceName: 'wg-test' };
  };
  const deps = {
    sessionStore,
    entitlementStore,
    allocationStore,
    usageLedgerStore,
    adapters: new Map(),
    establishTunnel: async () => {
      throw new Error('recovery must not establish a second tunnel');
    },
    recoverTunnel,
    installRoute: async () => true,
    verifyEgress: async () => ({
      verified: true,
      egressVerified: true,
      verifiedAt: new Date().toISOString(),
    }),
    usageCounterReader: { read: async () => current },
    getDecisionEpoch: () => 1,
    generateFencingToken: () => 'fence-1',
  } as unknown as CapacityProvisioningDependencies;
  const service = new CapacityProvisioningService(deps);
  return { service, sessionStore, entitlementStore, usageLedgerStore, persisted };
}

function stopMetering(service: CapacityProvisioningService, sessionId: string): void {
  (
    service as unknown as { stopUsageMetering(id: string): void }
  ).stopUsageMetering(sessionId);
}

describe('CapacityProvisioningService restart recovery', () => {
  it('re-adopts the persisted tunnel, replays the counter gap and reconciles usage once', async () => {
    const { service, sessionStore, entitlementStore, usageLedgerStore, persisted } = await setup();

    const reports = await service.recoverActiveSessions();
    stopMetering(service, persisted.sessionId);

    expect(reports).toEqual([
      expect.objectContaining({
        sessionId: persisted.sessionId,
        outcome: 'recovered',
        tunnelId: 'tunnel-new',
        interfaceName: 'wg-test',
      }),
    ]);
    const recovered = await sessionStore.get(persisted.sessionId);
    expect(recovered).toMatchObject({
      state: 'ACTIVE',
      tunnelId: 'tunnel-new',
      usageBaseline: current,
    });
    expect(await usageLedgerStore.getTotalUsage('alloc-1')).toEqual({
      bytesIn: 500,
      bytesOut: 500,
    });
    expect(await entitlementStore.get('ent-1')).toMatchObject({ usedBytes: 1_000 });

    // Replaying recovery with the same measurement must not charge the same bytes twice.
    const replay = await service.recoverActiveSessions();
    stopMetering(service, persisted.sessionId);
    expect(replay[0]).toMatchObject({ outcome: 'recovered' });
    expect(await entitlementStore.get('ent-1')).toMatchObject({ usedBytes: 1_000 });
  });

  it('fails closed and marks DEGRADED when no real usage baseline was persisted', async () => {
    const { service, sessionStore, persisted } = await setup({}, { omitBaseline: true });

    const reports = await service.recoverActiveSessions();

    expect(reports[0]).toMatchObject({ sessionId: persisted.sessionId, outcome: 'failed' });
    expect(reports[0]!.reason).toMatch(/usage baseline/);
    expect(await sessionStore.get(persisted.sessionId)).toMatchObject({ state: 'DEGRADED' });
  });

  it('fails closed when the recovered interface identity does not match the persisted one', async () => {
    const persisted = session();
    const sessionStore = new InMemoryProvisioningSessionStore();
    const entitlementStore = new InMemoryEntitlementStore();
    const allocationStore = new InMemoryAllocationStore();
    await sessionStore.put(persisted);
    await entitlementStore.put(persisted.entitlement!);
    await allocationStore.put(persisted.allocation!);
    const service = new CapacityProvisioningService({
      sessionStore,
      entitlementStore,
      allocationStore,
      usageLedgerStore: new InMemoryUsageLedgerStore(),
      adapters: new Map(),
      establishTunnel: async () => {
        throw new Error('unused');
      },
      recoverTunnel: async () => ({ tunnelId: 'tunnel-new', interfaceName: 'wg-other' }),
      installRoute: async () => true,
      verifyEgress: async () => ({ verified: true, egressVerified: true }),
      usageCounterReader: { read: async () => current },
      getDecisionEpoch: () => 1,
      generateFencingToken: () => 'fence-1',
    } as unknown as CapacityProvisioningDependencies);

    const reports = await service.recoverActiveSessions();

    expect(reports[0]).toMatchObject({ outcome: 'failed' });
    expect(reports[0]!.reason).toMatch(/identity mismatch/);
    expect(await sessionStore.get(persisted.sessionId)).toMatchObject({ state: 'DEGRADED' });
  });
});
