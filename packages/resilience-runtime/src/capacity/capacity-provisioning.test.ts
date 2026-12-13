import { describe, expect, it, vi } from 'vitest';
import type { AcquisitionAdapter } from '@irp/gateway-registry';
import {
  assertUsageCounterSnapshot,
  CapacityProvisioningService,
  estimateProvisioningBytes,
  usageLedgerEntryFromCounterSnapshots,
  type CapacityProvisioningDependencies,
  type ProvisioningRequest,
  type ProvisioningSession,
  type UsageCounterSnapshot,
} from './capacity-provisioning.js';

const previous: UsageCounterSnapshot = {
  bytesIn: 1000,
  bytesOut: 2000,
  measuredAt: '2026-12-07T00:00:00.000Z',
  source: 'tunnel-counter',
};

describe('estimateProvisioningBytes', () => {
  it('reserves the requested sustained-throughput upper bound without recording it as usage', () => {
    const request: ProvisioningRequest = {
      tenantId: 'tenant-1',
      planId: 'plan-1',
      targetThroughputMbps: 1,
      durationDays: 1,
    };
    expect(estimateProvisioningBytes(request)).toBe(10_800_000_000);
  });

  it('rejects invalid or unsafe reservation estimates', () => {
    expect(() => estimateProvisioningBytes({
      tenantId: 'tenant-1', planId: 'plan-1', targetThroughputMbps: 0, durationDays: 1,
    })).toThrow(/targetThroughputMbps/);
    expect(() => estimateProvisioningBytes({
      tenantId: 'tenant-1', planId: 'plan-1', targetThroughputMbps: 1, durationDays: 0,
    })).toThrow(/durationDays/);
    expect(() => estimateProvisioningBytes({
      tenantId: 'tenant-1', planId: 'plan-1', targetThroughputMbps: Number.MAX_SAFE_INTEGER, durationDays: 365,
    })).toThrow(/safe integer/);
  });
});

describe('assertUsageCounterSnapshot', () => {
  it('accepts non-negative safe cumulative byte counters with an explicit source and timestamp', () => {
    expect(assertUsageCounterSnapshot(previous)).toBe(previous);
  });

  it('rejects negative, fractional, unsafe or undated counters', () => {
    expect(() => assertUsageCounterSnapshot({ ...previous, bytesIn: -1 })).toThrow(/bytesIn/);
    expect(() => assertUsageCounterSnapshot({ ...previous, bytesOut: 1.5 })).toThrow(/bytesOut/);
    expect(() => assertUsageCounterSnapshot({ ...previous, bytesOut: Number.MAX_SAFE_INTEGER + 1 })).toThrow(/bytesOut/);
    expect(() => assertUsageCounterSnapshot({ ...previous, measuredAt: 'not-a-date' })).toThrow(/measuredAt/);
  });
});

describe('usageLedgerEntryFromCounterSnapshots', () => {
  it('records only the delta between two real cumulative measurements', () => {
    const current: UsageCounterSnapshot = {
      bytesIn: 1600,
      bytesOut: 2750,
      measuredAt: '2026-12-07T00:01:00.000Z',
      source: 'tunnel-counter',
    };
    expect(usageLedgerEntryFromCounterSnapshots('alloc-1', previous, current)).toMatchObject({
      allocationId: 'alloc-1',
      bytesIn: 600,
      bytesOut: 750,
      windowMs: 60_000,
      timestamp: current.measuredAt,
      source: 'tunnel-counter',
    });
  });

  it('does not append a ledger entry for an unchanged counter window', () => {
    const current = { ...previous, measuredAt: '2026-12-07T00:01:00.000Z' };
    expect(usageLedgerEntryFromCounterSnapshots('alloc-1', previous, current)).toBeUndefined();
  });

  it('fails closed when counters reset, source changes or timestamps do not advance', () => {
    expect(() => usageLedgerEntryFromCounterSnapshots(
      'alloc-1', previous, { ...previous, bytesIn: 999, measuredAt: '2026-12-07T00:01:00.000Z' },
    )).toThrow(/reset or regressed/);
    expect(() => usageLedgerEntryFromCounterSnapshots(
      'alloc-1', previous, { ...previous, source: 'provider-report', measuredAt: '2026-12-07T00:01:00.000Z' },
    )).toThrow(/source changed/);
    expect(() => usageLedgerEntryFromCounterSnapshots(
      'alloc-1', previous, { ...previous, measuredAt: previous.measuredAt },
    )).toThrow(/time did not advance/);
  });
});


const activeSession = (): ProvisioningSession => ({
  sessionId: 'session-metering',
  tenantId: 'tenant-1',
  planId: 'plan-1',
  state: 'ACTIVE',
  allocation: { allocationId: 'allocation-1', status: 'active' } as NonNullable<ProvisioningSession['allocation']>,
  entitlement: { entitlementId: 'entitlement-1' } as NonNullable<ProvisioningSession['entitlement']>,
  acquisitionResult: { acquisitionId: 'acquisition-1' } as NonNullable<ProvisioningSession['acquisitionResult']>,
  adapterId: 'provider',
  tunnelId: 'tunnel-1',
  createdAt: '2026-12-07T00:00:00.000Z',
  updatedAt: '2026-12-07T00:00:00.000Z',
  decisionEpoch: 1,
  correlationId: 'metering-test',
});

type MeteringTestAccess = {
  readonly usageBaselines: Map<string, UsageCounterSnapshot>;
  readonly usageInFlight: Map<string, Promise<void>>;
  startUsageMetering(session: ProvisioningSession): void;
  stopUsageMetering(sessionId: string): void;
};

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

describe('CapacityProvisioningService usage metering lifecycle', () => {
  it('schedules the next counter sample after a slow sample settles instead of skipping its window', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-07T00:00:00.000Z'));
    const firstRead = deferred<UsageCounterSnapshot>();
    let reads = 0;
    const session = activeSession();
    const service = new CapacityProvisioningService({
      usageCounterReader: {
        read: async () => {
          reads += 1;
          if (reads === 1) return firstRead.promise;
          return {
            bytesIn: 2_000 + reads,
            bytesOut: 3_000 + reads,
            measuredAt: new Date().toISOString(),
            source: 'tunnel-counter',
          };
        },
      },
      usageLedgerStore: { append: async () => undefined },
      entitlementStore: { updateUsage: async () => undefined },
    } as unknown as CapacityProvisioningDependencies);
    const internals = service as unknown as MeteringTestAccess;
    internals.usageBaselines.set(session.sessionId, previous);

    try {
      internals.startUsageMetering(session);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(reads).toBe(1);

      // Multiple nominal periods pass while the first sample is still pending.
      await vi.advanceTimersByTimeAsync(120_000);
      expect(reads).toBe(1);

      firstRead.resolve({
        bytesIn: 1_600,
        bytesOut: 2_750,
        measuredAt: new Date().toISOString(),
        source: 'tunnel-counter',
      });
      await vi.advanceTimersByTimeAsync(59_999);
      expect(reads).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(reads).toBe(2);
    } finally {
      internals.stopUsageMetering(session.sessionId);
      vi.useRealTimers();
    }
  });

  it('waits for an in-flight usage sample to finish before releasing the provider allocation', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-07T00:00:00.000Z'));
    const pendingRead = deferred<UsageCounterSnapshot>();
    const order: string[] = [];
    const session = activeSession();
    const service = new CapacityProvisioningService({
      usageCounterReader: { read: async () => pendingRead.promise },
      usageLedgerStore: { append: async () => { order.push('ledger'); } },
      entitlementStore: { updateUsage: async () => { order.push('entitlement'); } },
      allocationStore: { put: async () => { order.push('allocation'); } },
      sessionStore: {
        get: async () => session,
        put: async () => { order.push('session'); },
      },
      adapters: new Map([[
        'provider',
        {
          adapterId: 'provider',
          release: async () => { order.push('provider-release'); },
        },
      ]]),
    } as unknown as CapacityProvisioningDependencies);
    const internals = service as unknown as MeteringTestAccess;
    internals.usageBaselines.set(session.sessionId, previous);

    try {
      internals.startUsageMetering(session);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(internals.usageInFlight.has(session.sessionId)).toBe(true);

      const release = service.release(session.sessionId);
      await Promise.resolve();
      expect(order).toEqual([]);

      pendingRead.resolve({
        bytesIn: 1_600,
        bytesOut: 2_750,
        measuredAt: '2026-12-07T00:01:00.000Z',
        source: 'tunnel-counter',
      });
      await release;

      expect(order.indexOf('ledger')).toBeGreaterThanOrEqual(0);
      expect(order.indexOf('entitlement')).toBeGreaterThan(order.indexOf('ledger'));
      expect(order.indexOf('provider-release')).toBeGreaterThan(order.indexOf('entitlement'));
      expect(session.state).toBe('RELEASED');
      expect(internals.usageInFlight.has(session.sessionId)).toBe(false);
      expect(internals.usageBaselines.has(session.sessionId)).toBe(false);
    } finally {
      internals.stopUsageMetering(session.sessionId);
      vi.useRealTimers();
    }
  });
});

describe('CapacityProvisioningService destination prefix recording', () => {
  const baseDeps = (overrides: Partial<CapacityProvisioningDependencies> = {}) => {
    const entitlementStore = {
      get: async () => undefined as never,
      getByTenantAndScope: async () => ({
        entitlementId: 'ent-1',
        tenantId: 'tenant-1',
        planId: 'plan-1',
        scope: 'bandwidth.mbps.10.region.us',
        quotaBytes: 10_000_000_000_000,
        usedBytes: 0,
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        renewal: { autoRenew: false },
        status: 'active',
      }) as never,
      put: async () => undefined,
      updateUsage: async () => undefined,
    };
    const allocationStore = {
      get: async () => undefined,
      put: async () => undefined,
      release: async () => undefined,
    };
    const usageLedgerStore = {
      append: async () => undefined,
      getByAllocation: async () => [],
      getTotalUsage: async () => ({ bytesIn: 0, bytesOut: 0 }),
    };
    const sessionStore = {
      sessions: new Map<string, ProvisioningSession>(),
      get: async (id: string) => sessionStore.sessions.get(id),
      put: async (s: ProvisioningSession) => {
        sessionStore.sessions.set(s.sessionId, { ...s });
      },
    };
    const adapters: Map<string, AcquisitionAdapter> = new Map([
      [
        'shared-infrastructure',
        {
          adapterId: 'shared-infrastructure',
          model: 'shared-infrastructure',
          acquire: async () => ({
            acquisitionId: 'acq-1',
            providerResourceId: 'gateway-1',
            credentialsRef: 'cred-1',
            tunnelConfig: {
              protocol: 'wireguard',
              localEndpoint: { host: '10.0.0.1', port: 51820, family: 'ipv4' },
              remoteEndpoint: { host: '198.51.100.10', port: 51820, family: 'ipv4' },
              parameters: {
                gatewayId: 'gateway-1',
                offerId: 'offer-1',
                allocationId: 'alloc-1',
                credentialRef: 'cred-1',
                interfaceName: 'wg-test',
              },
            },
            acquiredAt: new Date().toISOString(),
            providerMetadata: {},
          }),
          release: async () => ({ released: true, releasedAt: new Date().toISOString() }),
          discoverOffers: async () => [
            {
              offerId: 'offer-1',
              providerId: 'provider-1',
              region: 'us',
              model: 'shared-infrastructure',
              protocols: ['wireguard'],
              throughputClassMbps: 10,
              quotaBytes: 0,
              expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
              termsRef: 'terms-1',
              trust: 0.9,
              failureDomain: 'domain-1',
              entitlementScope: 'bandwidth.mbps.10.region.us',
              validatedAt: new Date().toISOString(),
              providerMetadata: {},
            },
          ],
          verify: async () => ({ verified: true, egressVerified: true, verifiedAt: new Date().toISOString() }),
        },
      ],
    ]);
    return {
      entitlementStore,
      allocationStore,
      usageLedgerStore,
      sessionStore,
      adapters,
      establishTunnel: async () => ({ success: true, tunnelId: 'tunnel-1' }),
      installRoute: async () => true,
      verifyEgress: async () => ({ verified: false, egressVerified: false, failureReason: 'no egress' }),
      usageCounterReader: {
        read: async () => ({ bytesIn: 1000, bytesOut: 2000, measuredAt: new Date().toISOString(), source: 'tunnel-counter' }),
      },
      getDecisionEpoch: () => 1,
      generateFencingToken: () => 'fence-1',
      ...overrides,
    } as CapacityProvisioningDependencies;
  };

  it('records destinationPrefix on the session in every provisioning path', async () => {
    const deps = baseDeps({
      verifyEgress: async () => ({
        verified: true,
        egressVerified: true,
        verifiedAt: new Date().toISOString(),
      }),
    });
    const service = new CapacityProvisioningService(deps);
    await service.provisionAndWait({
      tenantId: 'tenant-1',
      planId: 'plan-1',
      targetThroughputMbps: 10,
      durationDays: 7,
      region: 'us',
      destinationPrefix: '198.51.100.0/24',
    });
    const byPlan = await service.getSessionByTenantAndPlan('tenant-1', 'plan-1');
    expect(byPlan).toBeDefined();
    const session = await deps.sessionStore.get(byPlan!.sessionId);
    expect(session!.destinationPrefix).toBe('198.51.100.0/24');
    // Rollback must reference destinationPrefix, never the tunnel peer endpoint
    expect(session!.destinationPrefix).not.toBe('198.51.100.10');
  });

  it('records destinationPrefix when no destinationPrefix is provided it stays undefined', async () => {
    const deps = baseDeps({
      verifyEgress: async () => ({
        verified: true,
        egressVerified: true,
        verifiedAt: new Date().toISOString(),
      }),
    });
    const service = new CapacityProvisioningService(deps);
    // Without destinationPrefix the request fails closed at route installation.
    let error: string | undefined;
    try {
      await service.provisionAndWait({
        tenantId: 'tenant-1',
        planId: 'plan-1',
        targetThroughputMbps: 10,
        durationDays: 7,
      });
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    expect(error).toBeDefined();
  });
});

describe('CapacityProvisioningService truthful rollback', () => {
  const session = (overrides: Partial<ProvisioningSession> = {}): ProvisioningSession => ({
    sessionId: 'session-rollback',
    tenantId: 'tenant-1',
    planId: 'plan-1',
    state: 'ACTIVE',
    entitlement: {
      entitlementId: 'ent-1',
      tenantId: 'tenant-1',
      planId: 'plan-1',
      scope: 'bandwidth.mbps.10.region.us',
      quotaBytes: 10_000_000_000_000,
      usedBytes: 0,
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      renewal: { autoRenew: false },
      status: 'active',
    },
    allocation: { allocationId: 'alloc-1', status: 'active' } as never,
    acquisitionResult: { acquisitionId: 'acq-1' } as never,
    adapterId: 'shared-infrastructure',
    tunnelId: 'tunnel-1',
    tunnelConfig: {
      protocol: 'wireguard',
      localEndpoint: { host: '10.0.0.1', port: 51820, family: 'ipv4' },
      remoteEndpoint: { host: '198.51.100.10', port: 51820, family: 'ipv4' },
      parameters: { gatewayId: 'gateway-1', offerId: 'offer-1', allocationId: 'alloc-1', credentialRef: 'cred-1', interfaceName: 'wg-test' },
    } as never,
    destinationPrefix: '198.51.100.0/24',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    decisionEpoch: 1,
    correlationId: 'corr-1',
    ...overrides,
  });

  const baseDeps = (overrides: Partial<CapacityProvisioningDependencies> = {}) => {
    const sessions = new Map<string, ProvisioningSession>();
    return {
      entitlementStore: {
        get: async () => undefined,
        getByTenantAndScope: async () => undefined,
        put: async () => undefined,
        updateUsage: async () => undefined,
      },
      allocationStore: {
        get: async () => undefined,
        put: async () => undefined,
        release: async () => undefined,
      },
      usageLedgerStore: {
        append: async () => undefined,
        getByAllocation: async () => [],
        getTotalUsage: async () => ({ bytesIn: 0, bytesOut: 0 }),
      },
      sessionStore: {
        sessions,
        get: async (id: string) => sessions.get(id),
        put: async (s: ProvisioningSession) => sessions.set(s.sessionId, { ...s }),
      },
    adapters: new Map([
      [
        'shared-infrastructure',
        {
          adapterId: 'shared-infrastructure',
          model: 'shared-infrastructure',
          release: async () => ({ released: true }),
          discoverOffers: async () => [],
          verify: async () => ({ verified: true, egressVerified: true }),
        },
      ],
    ]),
    establishTunnel: async () => ({ success: true, tunnelId: 'tunnel-1' }),
    installRoute: async () => true,
    verifyEgress: async () => ({ verified: false, egressVerified: false }),
    usageCounterReader: {
      read: async () => ({ bytesIn: 1000, bytesOut: 2000, measuredAt: new Date().toISOString(), source: 'tunnel-counter' }),
    },
    getDecisionEpoch: () => 1,
    generateFencingToken: () => 'fence-1',
    ...overrides,
  } as CapacityProvisioningDependencies;
  };

  async function storeSession(deps: CapacityProvisioningDependencies, s: ProvisioningSession) {
    await deps.sessionStore!.put(s);
  }

  it('treats missing rollbackRoute as a rollback failure after route/tunnel were established', async () => {
    // The default baseDeps intentionally omits rollbackRoute and teardownTunnel so the
    // mandatory-dependency-missing path is exercised without passing explicit `undefined`.
    const deps = baseDeps({});
    const service = new CapacityProvisioningService(deps);
    await storeSession(deps, session({ state: 'ACTIVE' }));
    const result = await service.rollbackProvisioning('session-rollback');
    expect(result.success).toBe(false);
    expect(result.failures.some((f) => f.includes('no rollbackRoute configured'))).toBe(true);
  });

  it('treats rollbackRoute returning false as a rollback failure', async () => {
    const deps = baseDeps({ rollbackRoute: async () => false });
    const service = new CapacityProvisioningService(deps);
    await storeSession(deps, session({ state: 'ACTIVE' }));
    const result = await service.rollbackProvisioning('session-rollback');
    expect(result.success).toBe(false);
    expect(result.failures.some((f) => f.includes('route-rollback-failed'))).toBe(true);
  });

  it('treats rollbackRoute throwing as a rollback failure', async () => {
    const deps = baseDeps({ rollbackRoute: async () => { throw new Error('ip route del failed'); } });
    const service = new CapacityProvisioningService(deps);
    await storeSession(deps, session({ state: 'ACTIVE' }));
    const result = await service.rollbackProvisioning('session-rollback');
    expect(result.success).toBe(false);
    expect(result.failures.some((f) => f.includes('route-rollback-threw'))).toBe(true);
  });

  it('treats missing teardownTunnel as a rollback failure after tunnel was established', async () => {
    // Provide a working rollbackRoute so only the teardownTunnel dependency is missing.
    const deps = baseDeps({ rollbackRoute: async () => true });
    const service = new CapacityProvisioningService(deps);
    await storeSession(deps, session({ state: 'ACTIVE' }));
    const result = await service.rollbackProvisioning('session-rollback');
    expect(result.success).toBe(false);
    expect(result.failures.some((f) => f.includes('no teardownTunnel configured'))).toBe(true);
  });

  it('preserves the original provisioning error and all cleanup failures', async () => {
    const deps = baseDeps({
      rollbackRoute: async () => { throw new Error('route del failed'); },
      teardownTunnel: async () => false,
      adapters: new Map([
        [
          'shared-infrastructure',
          {
            adapterId: 'shared-infrastructure',
            model: 'shared-infrastructure',
            acquire: async () => ({
              acquisitionId: 'acq-1',
              providerResourceId: 'gateway-1',
              credentialsRef: 'cred-1',
              tunnelConfig: {
                protocol: 'wireguard',
                localEndpoint: { host: '10.0.0.1', port: 51820, family: 'ipv4' },
                remoteEndpoint: { host: '198.51.100.10', port: 51820, family: 'ipv4' },
                parameters: { gatewayId: 'gateway-1', offerId: 'offer-1', allocationId: 'alloc-1', credentialRef: 'cred-1', interfaceName: 'wg-test' },
              },
              acquiredAt: new Date().toISOString(),
              providerMetadata: {},
            }),
            release: async () => { throw new Error('release failed'); },
            discoverOffers: async () => [],
            verify: async () => ({ verified: true, egressVerified: true, verifiedAt: new Date().toISOString() }),
          },
        ],
      ]),
    });
    const service = new CapacityProvisioningService(deps);
    await storeSession(deps, session({ state: 'ACTIVE' }));
    const result = await service.rollbackProvisioning('session-rollback');
    expect(result.success).toBe(false);
    expect(result.failures.length).toBeGreaterThanOrEqual(3);
    expect(result.failures.some((f) => f.includes('route-rollback-threw'))).toBe(true);
    expect(result.failures.some((f) => f.includes('tunnel-teardown-failed'))).toBe(true);
    expect(result.failures.some((f) => f.includes('acquisition-release-failed'))).toBe(true);
    const stored = await deps.sessionStore!.get('session-rollback');
    expect(stored!.failureReason).toContain('rollback requested');
  });

  it('rolls back route before tunnel and releases acquisition/allocation independently', async () => {
    const order: string[] = [];
    const deps = baseDeps({
      rollbackRoute: async () => { order.push('route-removed'); return true; },
      teardownTunnel: async () => { order.push('tunnel-torn-down'); return true; },
      adapters: new Map([
        [
          'shared-infrastructure',
          {
            adapterId: 'shared-infrastructure',
            model: 'shared-infrastructure',
            acquire: async () => ({
              acquisitionId: 'acq-1',
              providerResourceId: 'gateway-1',
              credentialsRef: 'cred-1',
              tunnelConfig: {
                protocol: 'wireguard',
                localEndpoint: { host: '10.0.0.1', port: 51820, family: 'ipv4' },
                remoteEndpoint: { host: '198.51.100.10', port: 51820, family: 'ipv4' },
                parameters: { gatewayId: 'gateway-1', offerId: 'offer-1', allocationId: 'alloc-1', credentialRef: 'cred-1', interfaceName: 'wg-test' },
              },
              acquiredAt: new Date().toISOString(),
              providerMetadata: {},
            }),
            release: async () => { order.push('acquisition-released'); return { released: true, releasedAt: new Date().toISOString() }; },
            discoverOffers: async () => [],
            verify: async () => ({ verified: true, egressVerified: true, verifiedAt: new Date().toISOString() }),
          },
        ],
      ]),
      allocationStore: {
        get: async () => undefined,
        put: async () => { order.push('allocation-released'); },
        release: async () => undefined,
      },
    });
    const service = new CapacityProvisioningService(deps);
    await storeSession(deps, session({ state: 'ACTIVE' }));
    const result = await service.rollbackProvisioning('session-rollback');
    expect(result.success).toBe(true);
    expect(order.indexOf('route-removed')).toBeLessThan(order.indexOf('tunnel-torn-down'));
    expect(order).toContain('acquisition-released');
    expect(order).toContain('allocation-released');
  });

  it('never falls back to remoteEndpoint.host when destinationPrefix is missing', async () => {
    const deps = baseDeps({ rollbackRoute: async () => true, teardownTunnel: async () => true });
    const service = new CapacityProvisioningService(deps);
    await storeSession(deps, session({ state: 'ACTIVE', destinationPrefix: '' as unknown as string }));
    const result = await service.rollbackProvisioning('session-rollback');
    expect(result.success).toBe(false);
    expect(result.failures.some((f) => f.includes('missing destinationPrefix'))).toBe(true);
    // The tunnel peer 198.51.100.10 must never be used as the route destination.
    expect(result.failures.some((f) => f.includes('198.51.100.10'))).toBe(false);
  });

  it('succeeds rollback for a session that never reached a mutating state', async () => {
    const deps = baseDeps();
    const service = new CapacityProvisioningService(deps);
    await storeSession(deps, session({ state: 'RESERVED' }));
    const result = await service.rollbackProvisioning('session-rollback');
    expect(result.success).toBe(true);
    expect(result.failures).toEqual([]);
    const stored = await deps.sessionStore!.get('session-rollback');
    expect(stored!.state).toBe('RELEASED');
  });

  it('treats a missing session as success (nothing to roll back)', async () => {
    const deps = baseDeps();
    const service = new CapacityProvisioningService(deps);
    const result = await service.rollbackProvisioning('does-not-exist');
    expect(result.success).toBe(true);
    expect(result.failures).toEqual([]);
  });
});
