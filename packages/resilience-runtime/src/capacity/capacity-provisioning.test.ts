import { describe, expect, it, vi } from 'vitest';
import type { AcquisitionAdapter, CapacityOffer } from '@irp/gateway-registry';
import {
  assertUsageCounterSnapshot,
  CapacityProvisioningService,
  InMemoryProvisioningSessionStore,
  InMemoryUsageLedgerStore,
  estimateProvisioningBytes,
  usageLedgerEntryFromCounterSnapshots,
  type CapacityEndCode,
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
    expect(() =>
      estimateProvisioningBytes({
        tenantId: 'tenant-1',
        planId: 'plan-1',
        targetThroughputMbps: 0,
        durationDays: 1,
      }),
    ).toThrow(/targetThroughputMbps/);
    expect(() =>
      estimateProvisioningBytes({
        tenantId: 'tenant-1',
        planId: 'plan-1',
        targetThroughputMbps: 1,
        durationDays: 0,
      }),
    ).toThrow(/durationDays/);
    expect(() =>
      estimateProvisioningBytes({
        tenantId: 'tenant-1',
        planId: 'plan-1',
        targetThroughputMbps: Number.MAX_SAFE_INTEGER,
        durationDays: 365,
      }),
    ).toThrow(/safe integer/);
  });
});

describe('assertUsageCounterSnapshot', () => {
  it('accepts non-negative safe cumulative byte counters with an explicit source and timestamp', () => {
    expect(assertUsageCounterSnapshot(previous)).toBe(previous);
  });

  it('rejects negative, fractional, unsafe or undated counters', () => {
    expect(() => assertUsageCounterSnapshot({ ...previous, bytesIn: -1 })).toThrow(/bytesIn/);
    expect(() => assertUsageCounterSnapshot({ ...previous, bytesOut: 1.5 })).toThrow(/bytesOut/);
    expect(() =>
      assertUsageCounterSnapshot({ ...previous, bytesOut: Number.MAX_SAFE_INTEGER + 1 }),
    ).toThrow(/bytesOut/);
    expect(() => assertUsageCounterSnapshot({ ...previous, measuredAt: 'not-a-date' })).toThrow(
      /measuredAt/,
    );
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
    expect(() =>
      usageLedgerEntryFromCounterSnapshots('alloc-1', previous, {
        ...previous,
        bytesIn: 999,
        measuredAt: '2026-12-07T00:01:00.000Z',
      }),
    ).toThrow(/reset or regressed/);
    expect(() =>
      usageLedgerEntryFromCounterSnapshots('alloc-1', previous, {
        ...previous,
        source: 'provider-report',
        measuredAt: '2026-12-07T00:01:00.000Z',
      }),
    ).toThrow(/source changed/);
    expect(() =>
      usageLedgerEntryFromCounterSnapshots('alloc-1', previous, {
        ...previous,
        measuredAt: previous.measuredAt,
      }),
    ).toThrow(/time did not advance/);
  });
});

const activeSession = (): ProvisioningSession => ({
  sessionId: 'session-metering',
  tenantId: 'tenant-1',
  planId: 'plan-1',
  state: 'ACTIVE',
  allocation: { allocationId: 'allocation-1', status: 'active' } as NonNullable<
    ProvisioningSession['allocation']
  >,
  entitlement: { entitlementId: 'entitlement-1' } as NonNullable<
    ProvisioningSession['entitlement']
  >,
  acquisitionResult: { acquisitionId: 'acquisition-1' } as NonNullable<
    ProvisioningSession['acquisitionResult']
  >,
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
  readonly usageTimers: Map<string, ReturnType<typeof setTimeout>>;
  startUsageMetering(session: ProvisioningSession): void;
  stopUsageMetering(sessionId: string): void;
};

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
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
      usageLedgerStore: {
        append: async () => {
          order.push('ledger');
        },
      },
      entitlementStore: {
        updateUsage: async () => {
          order.push('entitlement');
        },
      },
      allocationStore: {
        get: async () => session.allocation,
        release: async () => {
          order.push('allocation-release');
        },
        put: async () => {
          order.push('allocation');
        },
      },
      sessionStore: {
        get: async () => session,
        put: async () => {
          order.push('session');
        },
      },
      adapters: new Map([
        [
          'provider',
          {
            adapterId: 'provider',
            release: async () => {
              order.push('provider-release');
              return {
                released: true,
                releasedAt: '2026-12-07T00:01:00.000Z',
              };
            },
          },
        ],
      ]),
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

describe('CapacityProvisioningService crash-boundary accounting', () => {
  it('marks a counter reset as an explicit usage gap and stops metering', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-07T00:00:00.000Z'));
    const session = activeSession();
    const sessionStore = {
      get: async () => session,
      put: async (value: ProvisioningSession) => {
        Object.assign(session, value);
      },
    };
    const usageLedgerStore = new InMemoryUsageLedgerStore();
    await usageLedgerStore.beginAllocation(
      {
        allocationId: session.allocation!.allocationId,
        gatewayId: 'gateway-1',
        interfaceName: 'wg-test',
        entitlementId: session.entitlement!.entitlementId,
        startedAt: session.createdAt,
      },
      previous,
    );
    const service = new CapacityProvisioningService({
      usageCounterReader: {
        read: async () => ({
          bytesIn: 10,
          bytesOut: 20,
          measuredAt: '2026-12-07T00:01:00.000Z',
          source: 'tunnel-counter',
        }),
      },
      usageLedgerStore,
      entitlementStore: {
        updateUsage: async () => undefined,
        reconcileUsage: async () => undefined,
      },
      sessionStore,
    } as unknown as CapacityProvisioningDependencies);
    const internals = service as unknown as MeteringTestAccess;
    internals.usageBaselines.set(session.sessionId, previous);

    try {
      internals.startUsageMetering(session);
      await vi.advanceTimersByTimeAsync(60_000);

      expect(session).toMatchObject({ state: 'DEGRADED', usageGap: true });
      expect(session.failureReason).toMatch(/counter reset/);
      expect(internals.usageTimers.has(session.sessionId)).toBe(false);
    } finally {
      internals.stopUsageMetering(session.sessionId);
      vi.useRealTimers();
    }
  });

  it('leaves the session DRAINING and the ledger open when provider release fails', async () => {
    const session = activeSession();
    const allocationPut = vi.fn(async () => undefined);
    const closeAllocation = vi.fn(async () => undefined);
    const service = new CapacityProvisioningService({
      usageLedgerStore: {
        append: async () => undefined,
        getByAllocation: async () => [],
        getTotalUsage: async () => ({ bytesIn: 0, bytesOut: 0 }),
        closeAllocation,
      },
      entitlementStore: { updateUsage: async () => undefined },
      allocationStore: { put: allocationPut, get: async () => session.allocation },
      sessionStore: {
        get: async () => session,
        put: async () => undefined,
      },
      adapters: new Map([
        [
          'provider',
          {
            adapterId: 'provider',
            release: async () => {
              throw new Error('provider release unavailable');
            },
          },
        ],
      ]),
    } as unknown as CapacityProvisioningDependencies);

    await expect(service.release(session.sessionId)).rejects.toThrow(
      /provider release unavailable/,
    );

    expect(session.state).toBe('DRAINING');
    expect(allocationPut).not.toHaveBeenCalled();
    expect(closeAllocation).not.toHaveBeenCalled();
  });

  it('keeps the session DRAINING and the allocation open when the provider does not confirm release', async () => {
    const session = activeSession();
    const allocationPut = vi.fn(async () => undefined);
    const closeAllocation = vi.fn(async () => undefined);
    const service = new CapacityProvisioningService({
      usageLedgerStore: {
        append: async () => undefined,
        getByAllocation: async () => [],
        getTotalUsage: async () => ({ bytesIn: 0, bytesOut: 0 }),
        closeAllocation,
      },
      entitlementStore: { updateUsage: async () => undefined },
      allocationStore: { put: allocationPut, get: async () => session.allocation },
      sessionStore: {
        get: async () => session,
        put: async () => undefined,
      },
      adapters: new Map([
        [
          'provider',
          {
            adapterId: 'provider',
            release: async () => ({
              released: false,
              releasedAt: '2026-12-07T00:01:00.000Z',
            }),
          },
        ],
      ]),
    } as unknown as CapacityProvisioningDependencies);

    await expect(service.release(session.sessionId)).rejects.toThrow(
      /provider release was not confirmed/,
    );

    expect(session.state).toBe('DRAINING');
    expect(allocationPut).not.toHaveBeenCalled();
    expect(closeAllocation).not.toHaveBeenCalled();
  });

  it('does not release the provider twice when a retry follows an unverified allocation release', async () => {
    const session = activeSession();
    let providerReleaseCalls = 0;
    let allocationReleased = false;
    const service = new CapacityProvisioningService({
      usageLedgerStore: {
        append: async () => undefined,
        getByAllocation: async () => [],
        getTotalUsage: async () => ({ bytesIn: 0, bytesOut: 0 }),
        closeAllocation: async () => undefined,
      },
      entitlementStore: { updateUsage: async () => undefined },
      allocationStore: {
        put: async () => undefined,
        release: async () => {
          if (!allocationReleased) {
            allocationReleased = true;
            throw new Error('allocation store unavailable');
          }
        },
        get: async () => session.allocation,
      },
      sessionStore: {
        get: async () => session,
        put: async () => undefined,
      },
      adapters: new Map([
        [
          'provider',
          {
            adapterId: 'provider',
            release: async () => {
              providerReleaseCalls += 1;
              return { released: true, releasedAt: '2026-12-07T00:01:00.000Z' };
            },
          },
        ],
      ]),
    } as unknown as CapacityProvisioningDependencies);

    await expect(service.release(session.sessionId)).rejects.toThrow(
      /allocation release was not verified/,
    );
    expect(session.state).toBe('DRAINING');
    expect(session.providerReleaseConfirmed).toBe(true);
    expect(providerReleaseCalls).toBe(1);

    await service.release(session.sessionId);
    expect(providerReleaseCalls).toBe(1);
    expect(session.state).toBe('RELEASED');
  });

  it('takes a final observable sample from DEGRADED before release', async () => {
    const session = activeSession();
    session.state = 'DEGRADED';
    session.usageBaseline = {
      bytesIn: 1_000,
      bytesOut: 2_000,
      measuredAt: '2026-12-07T00:00:00.000Z',
      source: 'tunnel-counter',
    };
    const recordSample = vi.fn(async () => ({
      outcome: 'recorded' as const,
      entry: {
        allocationId: 'allocation-1',
        bytesIn: 600,
        bytesOut: 750,
        measuredAt: '2026-12-07T00:01:00.000Z',
      },
      total: { bytesIn: 1_600, bytesOut: 2_750 },
    }));
    const reconcileUsage = vi.fn(async () => undefined);
    const service = new CapacityProvisioningService({
      usageCounterReader: {
        read: async () => ({
          bytesIn: 1_600,
          bytesOut: 2_750,
          measuredAt: '2026-12-07T00:01:00.000Z',
          source: 'tunnel-counter',
        }),
      },
      usageLedgerStore: {
        append: async () => undefined,
        recordSample,
        getByAllocation: async () => [],
        getTotalUsage: async () => ({ bytesIn: 0, bytesOut: 0 }),
        closeAllocation: async () => undefined,
      },
      entitlementStore: { updateUsage: async () => undefined, reconcileUsage },
      allocationStore: {
        put: async () => undefined,
        release: async () => undefined,
        get: async () => ({ ...session.allocation!, status: 'released' as const }),
      },
      sessionStore: {
        get: async () => session,
        put: async () => undefined,
      },
      adapters: new Map([
        [
          'provider',
          {
            adapterId: 'provider',
            release: async () => ({
              released: true,
              releasedAt: '2026-12-07T00:02:00.000Z',
            }),
          },
        ],
      ]),
    } as unknown as CapacityProvisioningDependencies);

    await service.release(session.sessionId);

    expect(recordSample).toHaveBeenCalledTimes(1);
    expect(reconcileUsage).toHaveBeenCalledWith('entitlement-1', 'allocation-1', 4_350);
    expect(session.usageGap).toBeUndefined();
    expect(session.state).toBe('RELEASED');
  });

  it('surfaces a failed final DEGRADED sample as a gap without blocking release', async () => {
    const session = activeSession();
    session.state = 'DEGRADED';
    session.usageBaseline = {
      bytesIn: 1_000,
      bytesOut: 2_000,
      measuredAt: '2026-12-07T00:00:00.000Z',
      source: 'tunnel-counter',
    };
    const service = new CapacityProvisioningService({
      usageCounterReader: {
        read: async () => {
          throw new Error('counter interface disappeared');
        },
      },
      usageLedgerStore: {
        append: async () => undefined,
        getByAllocation: async () => [],
        getTotalUsage: async () => ({ bytesIn: 0, bytesOut: 0 }),
        closeAllocation: async () => undefined,
      },
      entitlementStore: { updateUsage: async () => undefined },
      allocationStore: {
        put: async () => undefined,
        release: async () => undefined,
        get: async () => ({ ...session.allocation!, status: 'released' as const }),
      },
      sessionStore: {
        get: async () => session,
        put: async () => undefined,
      },
      adapters: new Map([
        [
          'provider',
          {
            adapterId: 'provider',
            release: async () => ({
              released: true,
              releasedAt: '2026-12-07T00:02:00.000Z',
            }),
          },
        ],
      ]),
    } as unknown as CapacityProvisioningDependencies);

    await service.release(session.sessionId);

    expect(session.usageGap).toBe(true);
    expect(session.failureReason).toMatch(/unmeasured interval/);
    expect(session.state).toBe('RELEASED');
  });
});

describe('CapacityProvisioningService destination prefix recording', () => {
  const baseDeps = (overrides: Partial<CapacityProvisioningDependencies> = {}) => {
    const entitlementStore = {
      get: async () => undefined as never,
      getByTenantAndScope: async () =>
        ({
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
      findByTenantAndPlan: async (tenantId: string, planId: string) => {
        for (const s of sessionStore.sessions.values()) {
          if (s.tenantId === tenantId && s.planId === planId) return { ...s };
        }
        return undefined;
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
          verify: async () => ({
            verified: true,
            egressVerified: true,
            verifiedAt: new Date().toISOString(),
          }),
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
      verifyEgress: async () => ({
        verified: false,
        egressVerified: false,
        failureReason: 'no egress',
      }),
      usageCounterReader: {
        read: async () => ({
          bytesIn: 1000,
          bytesOut: 2000,
          measuredAt: new Date().toISOString(),
          source: 'tunnel-counter',
        }),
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
        measuredThroughputMbps: 10,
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

  it('activates only when measured egress throughput meets the selected offer class', async () => {
    const deps = baseDeps({
      verifyEgress: async () => ({
        verified: true,
        egressVerified: true,
        measuredThroughputMbps: 10,
        verifiedAt: new Date().toISOString(),
      }),
    });
    const service = new CapacityProvisioningService(deps);
    const session = await service.provisionAndWait({
      tenantId: 'tenant-1',
      planId: 'plan-1',
      targetThroughputMbps: 10,
      durationDays: 7,
      region: 'us',
      destinationPrefix: '198.51.100.0/24',
    });
    expect(session.state).toBe('ACTIVE');
    expect(session.offer?.throughputClassMbps).toBe(10);
    expect(session.verificationResult?.measuredThroughputMbps).toBe(10);
  });

  it('fails closed when measured egress throughput is below the selected offer class', async () => {
    const deps = baseDeps({
      verifyEgress: async () => ({
        verified: true,
        egressVerified: true,
        measuredThroughputMbps: 9.5,
        verifiedAt: new Date().toISOString(),
      }),
    });
    const service = new CapacityProvisioningService(deps);
    await expect(
      service.provisionAndWait({
        tenantId: 'tenant-1',
        planId: 'plan-1',
        targetThroughputMbps: 10,
        durationDays: 7,
        region: 'us',
        destinationPrefix: '198.51.100.0/24',
      }),
    ).rejects.toThrow(/below the offer throughput class of 10 Mbps/);
    const failed = [
      ...(deps.sessionStore as unknown as { sessions: Map<string, ProvisioningSession> }).sessions.values(),
    ][0];
    expect(failed).toMatchObject({ state: 'FAILED' });
    expect(failed?.failureReason).toMatch(/below the offer throughput class/);
  });

  it('fails closed when egress verification reports reachability without throughput evidence', async () => {
    const deps = baseDeps({
      verifyEgress: async () => ({
        verified: true,
        egressVerified: true,
        verifiedAt: new Date().toISOString(),
      }),
    });
    const service = new CapacityProvisioningService(deps);
    await expect(
      service.provisionAndWait({
        tenantId: 'tenant-1',
        planId: 'plan-1',
        targetThroughputMbps: 10,
        durationDays: 7,
        region: 'us',
        destinationPrefix: '198.51.100.0/24',
      }),
    ).rejects.toThrow(/did not measure throughput/);
    const failed = [
      ...(deps.sessionStore as unknown as { sessions: Map<string, ProvisioningSession> }).sessions.values(),
    ][0];
    expect(failed).toMatchObject({ state: 'FAILED' });
    expect(failed?.failureReason).toMatch(/did not measure throughput/);
  });

  it('treats an invalid negative throughput measurement as unmeasured', async () => {
    const deps = baseDeps({
      verifyEgress: async () => ({
        verified: true,
        egressVerified: true,
        measuredThroughputMbps: -5,
        verifiedAt: new Date().toISOString(),
      }),
    });
    const service = new CapacityProvisioningService(deps);
    await expect(
      service.provisionAndWait({
        tenantId: 'tenant-1',
        planId: 'plan-1',
        targetThroughputMbps: 10,
        durationDays: 7,
        region: 'us',
        destinationPrefix: '198.51.100.0/24',
      }),
    ).rejects.toThrow(/did not measure throughput/);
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
      parameters: {
        gatewayId: 'gateway-1',
        offerId: 'offer-1',
        allocationId: 'alloc-1',
        credentialRef: 'cred-1',
        interfaceName: 'wg-test',
      },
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
    const allocations = new Map<string, { allocationId: string; status: string }>();
    return {
      entitlementStore: {
        get: async () => undefined,
        getByTenantAndScope: async () => undefined,
        put: async () => undefined,
        updateUsage: async () => undefined,
      },
      allocationStore: {
        get: async (id: string) => allocations.get(id) as never,
        put: async (a: { allocationId: string; status: string }) => {
          allocations.set(a.allocationId, { ...a });
        },
        release: async (id: string) => {
          const stored = allocations.get(id);
          if (stored) stored.status = 'released';
        },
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
        findByTenantAndPlan: async (tenantId: string, planId: string) => {
          for (const s of sessions.values()) {
            if (s.tenantId === tenantId && s.planId === planId) return { ...s };
          }
          return undefined;
        },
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
        read: async () => ({
          bytesIn: 1000,
          bytesOut: 2000,
          measuredAt: new Date().toISOString(),
          source: 'tunnel-counter',
        }),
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
    const deps = baseDeps({
      rollbackRoute: async () => {
        throw new Error('ip route del failed');
      },
    });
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
      rollbackRoute: async () => {
        throw new Error('route del failed');
      },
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
            release: async () => {
              throw new Error('release failed');
            },
            discoverOffers: async () => [],
            verify: async () => ({
              verified: true,
              egressVerified: true,
              verifiedAt: new Date().toISOString(),
            }),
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
      rollbackRoute: async () => {
        order.push('route-removed');
        return true;
      },
      teardownTunnel: async () => {
        order.push('tunnel-torn-down');
        return true;
      },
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
            release: async () => {
              order.push('acquisition-released');
              return { released: true, releasedAt: new Date().toISOString() };
            },
            discoverOffers: async () => [],
            verify: async () => ({
              verified: true,
              egressVerified: true,
              verifiedAt: new Date().toISOString(),
            }),
          },
        ],
      ]),
      allocationStore: (() => {
        const allocations = new Map<string, { allocationId: string; status: string }>();
        return {
          get: async (id: string) => allocations.get(id) as never,
          put: async (a: { allocationId: string; status: string }) => {
            allocations.set(a.allocationId, { ...a });
            order.push('allocation-released');
          },
          release: async (id: string) => {
            const stored = allocations.get(id);
            if (stored) stored.status = 'released';
          },
        };
      })(),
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
    await storeSession(
      deps,
      session({ state: 'ACTIVE', destinationPrefix: '' as unknown as string }),
    );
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
    // The successful rollback outcome is persisted on the exact session, and the
    // RESERVED allocation is verifiably released before success is reported.
    expect(stored!.rollbackResult?.success).toBe(true);
    const allocation = await deps.allocationStore!.get('alloc-1');
    expect(allocation!.status).toBe('released');
  });

  it('fails RESERVED rollback when the allocation release cannot be verified', async () => {
    const deps = baseDeps({
      allocationStore: {
        // The store never reflects a release, so success must not be claimed.
        get: async () => ({ allocationId: 'alloc-1', status: 'reserved' }) as never,
        put: async () => undefined,
        release: async () => undefined,
      },
    });
    const service = new CapacityProvisioningService(deps);
    await storeSession(deps, session({ state: 'RESERVED' }));
    const result = await service.rollbackProvisioning('session-rollback');
    expect(result.success).toBe(false);
    expect(result.failures.some((f) => f.includes('allocation-release-failed'))).toBe(true);
    const stored = await deps.sessionStore!.get('session-rollback');
    expect(stored!.rollbackResult?.success).toBe(false);
  });

  it('fails closed for a missing session instead of claiming rollback succeeded', async () => {
    const deps = baseDeps();
    const service = new CapacityProvisioningService(deps);
    const result = await service.rollbackProvisioning('does-not-exist');
    expect(result.success).toBe(false);
    expect(result.failures.some((f) => f.includes('session not found'))).toBe(true);
  });

  it('makes repeated rollback of a terminal session idempotent', async () => {
    let teardownCalls = 0;
    const deps = baseDeps({
      rollbackRoute: async () => true,
      teardownTunnel: async () => {
        teardownCalls += 1;
        return true;
      },
    });
    const service = new CapacityProvisioningService(deps);
    await storeSession(deps, session({ state: 'ACTIVE' }));

    const first = await service.rollbackProvisioning('session-rollback');
    expect(first.success).toBe(true);
    const second = await service.rollbackProvisioning('session-rollback');
    expect(second.success).toBe(true);
    expect(second.failures).toEqual([]);
    // Destructive cleanup ran exactly once; the repeat returned the persisted result.
    expect(teardownCalls).toBe(1);
  });

  it('verifyRollback requires a persisted successful result for the exact session', async () => {
    const deps = baseDeps({
      rollbackRoute: async () => true,
      teardownTunnel: async () => true,
    });
    const service = new CapacityProvisioningService(deps);

    // Missing session: never verified.
    await expect(service.verifyRollback('does-not-exist')).resolves.toBe(false);

    // Active session with no rollback attempt: never verified.
    await storeSession(deps, session({ state: 'ACTIVE' }));
    await expect(service.verifyRollback('session-rollback')).resolves.toBe(false);

    // After a successful rollback the terminal session verifies.
    await service.rollbackProvisioning('session-rollback');
    await expect(service.verifyRollback('session-rollback')).resolves.toBe(true);
  });

  it('preserves a failed rollback outcome for a terminal session', async () => {
    const deps = baseDeps({
      rollbackRoute: async () => false,
      teardownTunnel: async () => true,
    });
    const service = new CapacityProvisioningService(deps);
    await storeSession(deps, session({ state: 'ACTIVE' }));

    const result = await service.rollbackProvisioning('session-rollback');
    expect(result.success).toBe(false);

    const stored = await deps.sessionStore!.get('session-rollback');
    expect(stored!.state).toBe('FAILED');
    expect(stored!.rollbackResult?.success).toBe(false);
    // The session is terminal and out of the active map, yet verification still
    // reports the preserved failure instead of defaulting to success.
    await expect(service.verifyRollback('session-rollback')).resolves.toBe(false);
    await expect(
      service.getSessionByCorrelationId('corr-1', 'tenant-1', 'plan-1'),
    ).resolves.toMatchObject({
      sessionId: 'session-rollback',
    });
  });
});

describe('CapacityProvisioningService idempotency and timeout', () => {
  type ProvisioningInternals = {
    readonly pendingProvisioning: Map<string, Promise<ProvisioningSession>>;
    readonly completedProvisioning: Map<string, ProvisioningSession>;
  };

  const flushMicrotasks = async () => {
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
  };

  function makeHarness(
    establishImpl: () => Promise<{ success: boolean; tunnelId: string }> = async () => ({
      success: true,
      tunnelId: 'tunnel-1',
    }),
  ) {
    const counts = {
      acquire: 0,
      establish: 0,
      allocationIds: new Set<string>(),
    };
    const allocations = new Map<string, { allocationId: string; status: string }>();
    const sessions = new Map<string, ProvisioningSession>();

    const adapters: Map<string, AcquisitionAdapter> = new Map([
      [
        'shared-infrastructure',
        {
          adapterId: 'shared-infrastructure',
          model: 'shared-infrastructure',
          acquire: async () => {
            counts.acquire += 1;
            return {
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
            };
          },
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
          verify: async () => ({
            verified: true,
            egressVerified: true,
            verifiedAt: new Date().toISOString(),
          }),
        },
      ],
    ]);

    const deps = {
      entitlementStore: {
        get: async () => undefined as never,
        getByTenantAndScope: async () =>
          ({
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
      },
      allocationStore: {
        get: async (id: string) => allocations.get(id) as never,
        put: async (a: { allocationId: string; status: string }) => {
          counts.allocationIds.add(a.allocationId);
          allocations.set(a.allocationId, { ...a });
        },
        release: async (id: string) => {
          const stored = allocations.get(id);
          if (stored) stored.status = 'released';
        },
      },
      usageLedgerStore: {
        append: async () => undefined,
        getByAllocation: async () => [],
        getTotalUsage: async () => ({ bytesIn: 0, bytesOut: 0 }),
      },
      sessionStore: {
        get: async (id: string) => sessions.get(id),
        put: async (s: ProvisioningSession) => {
          sessions.set(s.sessionId, { ...s });
        },
        findByTenantAndPlan: async (tenantId: string, planId: string) => {
          for (const s of sessions.values()) {
            if (s.tenantId === tenantId && s.planId === planId) return { ...s };
          }
          return undefined;
        },
      },
      adapters,
      establishTunnel: async () => {
        counts.establish += 1;
        return establishImpl();
      },
      installRoute: async () => true,
      rollbackRoute: async () => true,
      teardownTunnel: async () => true,
      verifyEgress: async () => ({
        verified: true,
        egressVerified: true,
        measuredThroughputMbps: 10,
        verifiedAt: new Date().toISOString(),
      }),
      usageCounterReader: {
        read: async () => ({
          bytesIn: 1000,
          bytesOut: 2000,
          measuredAt: new Date().toISOString(),
          source: 'tunnel-counter',
        }),
      },
      getDecisionEpoch: () => 1,
      generateFencingToken: () => 'fence-1',
    } as unknown as CapacityProvisioningDependencies;

    const service = new CapacityProvisioningService(deps);
    return { service, counts, internals: service as unknown as ProvisioningInternals };
  }

  const request = (correlationId: string): ProvisioningRequest => ({
    tenantId: 'tenant-1',
    planId: 'plan-1',
    targetThroughputMbps: 10,
    durationDays: 7,
    region: 'us',
    destinationPrefix: '198.51.100.0/24',
    correlationId,
  });

  it('returns the same completed session on sequential retry without a second allocation or tunnel', async () => {
    const { service, counts, internals } = makeHarness();

    const first = await service.provisionAndWait(request('corr-sequential'), 5_000);
    expect(first.state).toBe('ACTIVE');

    const second = await service.provisionAndWait(request('corr-sequential'), 5_000);
    expect(second.sessionId).toBe(first.sessionId);
    expect(second.tunnelId).toBe(first.tunnelId);

    // The completed result is stored under the same canonical idempotency key that
    // the lookup reads, so the retry never re-runs allocation or tunnel setup.
    expect(internals.completedProvisioning.has('prov-corr-sequential')).toBe(true);
    expect(counts.acquire).toBe(1);
    expect(counts.establish).toBe(1);
    expect(counts.allocationIds.size).toBe(1);
  });

  it('joins a single in-flight operation for concurrent retries', async () => {
    const gate = deferred<{ success: boolean; tunnelId: string }>();
    const { service, counts } = makeHarness(() => gate.promise);

    const first = service.provisionAndWait(request('corr-concurrent'), 5_000);
    const second = service.provisionAndWait(request('corr-concurrent'), 5_000);
    await flushMicrotasks();
    expect(counts.establish).toBe(1);

    gate.resolve({ success: true, tunnelId: 'tunnel-1' });
    const [a, b] = await Promise.all([first, second]);
    expect(a.sessionId).toBe(b.sessionId);
    expect(a.state).toBe('ACTIVE');
    expect(counts.acquire).toBe(1);
    expect(counts.establish).toBe(1);
    expect(counts.allocationIds.size).toBe(1);
  });

  it('releases the caller at the timeout deadline while a retry joins the same in-flight operation', async () => {
    const gate = deferred<{ success: boolean; tunnelId: string }>();
    const { service, counts, internals } = makeHarness(() => gate.promise);
    const key = 'prov-corr-timeout';

    // The caller must receive the timeout without waiting for the underlying
    // tunnel establishment to settle.
    await expect(service.provisionAndWait(request('corr-timeout'), 30)).rejects.toThrow(
      /timed out after 30ms/,
    );
    expect(internals.pendingProvisioning.has(key)).toBe(true);
    expect(counts.establish).toBe(1);

    // A retry during the still-running operation joins it instead of duplicating work.
    const retry = service.provisionAndWait(request('corr-timeout'), 5_000);
    await flushMicrotasks();
    expect(counts.acquire).toBe(1);
    expect(counts.establish).toBe(1);

    gate.resolve({ success: true, tunnelId: 'tunnel-1' });
    const session = await retry;
    expect(session.state).toBe('ACTIVE');

    // Settlement — and only settlement — removes the in-flight entry, and the late
    // success is cached under the canonical key for sequential retries.
    expect(internals.pendingProvisioning.has(key)).toBe(false);
    expect(internals.completedProvisioning.has(key)).toBe(true);
    const again = await service.provisionAndWait(request('corr-timeout'), 5_000);
    expect(again.sessionId).toBe(session.sessionId);
    expect(counts.establish).toBe(1);
  });

  it('refuses operator rollback, release and recovery while provisioning is in flight, then allows rollback after it settles', async () => {
    const gate = deferred<{ success: boolean; tunnelId: string }>();
    const { service, counts } = makeHarness(() => gate.promise);

    const pending = service.provisionAndWait(request('corr-op-race'), 5_000);
    await flushMicrotasks();
    expect(counts.establish).toBe(1);

    const inFlight = await service.getSessionByCorrelationId('corr-op-race', 'tenant-1', 'plan-1');
    expect(inFlight).toBeDefined();
    const sessionId = inFlight!.sessionId;

    // Provisioning holds the per-session operation slot from before the session is first
    // persisted, so operator operations conflict instead of racing its transitions.
    await expect(service.rollbackProvisioning(sessionId)).rejects.toThrow(
      /already has provisioning in progress/,
    );
    await expect(service.release(sessionId)).rejects.toThrow(
      /already has provisioning in progress/,
    );
    await expect(service.recoverActiveSessions()).rejects.toThrow(/another capacity operation/);

    gate.resolve({ success: true, tunnelId: 'tunnel-1' });
    const done = await pending;
    expect(done.sessionId).toBe(sessionId);
    expect(done.state).toBe('ACTIVE');

    // Once provisioning settles, the slot is free and operator rollback proceeds.
    const rollback = await service.rollbackProvisioning(sessionId);
    expect(rollback.success).toBe(true);
    expect((await service.getSession(sessionId))?.state).toBe('FAILED');
  });

  it('fails provisioning closed while recovery is in progress instead of racing it', async () => {
    const { service, counts } = makeHarness();
    const internals = service as unknown as { recoveryInProgress: boolean };
    internals.recoveryInProgress = true;
    try {
      await expect(
        service.provisionAndWait(request('corr-during-recovery'), 5_000),
      ).rejects.toThrow(/recovery is in progress/);
    } finally {
      internals.recoveryInProgress = false;
    }

    // Nothing was acquired, established or persisted for the refused attempt.
    expect(counts.acquire).toBe(0);
    expect(counts.establish).toBe(0);
    expect(
      await service.getSessionByCorrelationId('corr-during-recovery', 'tenant-1', 'plan-1'),
    ).toBeUndefined();

    // Provisioning works again once recovery finishes.
    const session = await service.provisionAndWait(request('corr-during-recovery'), 5_000);
    expect(session.state).toBe('ACTIVE');
  });

  it('cleans up after a late failure without stale entries and lets a retry start fresh', async () => {
    const gate = deferred<{ success: boolean; tunnelId: string }>();
    let establishCalls = 0;
    const { service, counts, internals } = makeHarness(() => {
      establishCalls += 1;
      return establishCalls === 1
        ? gate.promise
        : Promise.resolve({ success: true, tunnelId: 'tunnel-2' });
    });
    const key = 'prov-corr-late-failure';

    await expect(service.provisionAndWait(request('corr-late-failure'), 30)).rejects.toThrow(
      /timed out after 30ms/,
    );
    expect(internals.pendingProvisioning.has(key)).toBe(true);

    // The operation fails after its only caller already timed out. The rejection is
    // handled by settlement tracking, the entry is removed, and nothing stale is cached.
    gate.reject(new Error('tunnel establishment exploded'));
    await vi.waitFor(() => {
      expect(internals.pendingProvisioning.has(key)).toBe(false);
    });
    await flushMicrotasks();
    expect(internals.completedProvisioning.has(key)).toBe(false);

    // A retry after settlement starts a fresh provisioning operation.
    const session = await service.provisionAndWait(request('corr-late-failure'), 5_000);
    expect(session.state).toBe('ACTIVE');
    expect(counts.acquire).toBe(2);
    expect(counts.establish).toBe(2);
  });
});

describe('CapacityProvisioningService operator lifecycle', () => {
  const session = (overrides: Partial<ProvisioningSession> = {}): ProvisioningSession => ({
    sessionId: 'session-operator',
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
      parameters: {
        gatewayId: 'gateway-1',
        offerId: 'offer-1',
        allocationId: 'alloc-1',
        credentialRef: 'cred-1',
        interfaceName: 'wg-test',
      },
    } as never,
    destinationPrefix: '198.51.100.0/24',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    decisionEpoch: 1,
    correlationId: 'corr-operator',
    ...overrides,
  });

  const depsFor = (
    initial: ProvisioningSession,
    overrides: Partial<CapacityProvisioningDependencies> = {},
  ) => {
    const sessions = new Map<string, ProvisioningSession>([[initial.sessionId, initial]]);
    const allocations = new Map<string, { allocationId: string; status: string }>();
    if (initial.allocation) {
      allocations.set(initial.allocation.allocationId, {
        allocationId: initial.allocation.allocationId,
        status: initial.allocation.status,
      });
    }
    const deps = {
      entitlementStore: {
        get: async () => initial.entitlement,
        getByTenantAndScope: async () => initial.entitlement,
        put: async () => undefined,
        updateUsage: async () => undefined,
      },
      allocationStore: {
        get: async (id: string) => allocations.get(id) as never,
        put: async (allocation: { allocationId: string; status: string }) => {
          allocations.set(allocation.allocationId, { ...allocation });
        },
        release: async (id: string) => {
          const stored = allocations.get(id);
          if (stored) stored.status = 'released';
        },
      },
      usageLedgerStore: {
        append: async () => undefined,
        getByAllocation: async () => [],
        getTotalUsage: async () => ({ bytesIn: 0, bytesOut: 0 }),
        closeAllocation: async () => undefined,
      },
      sessionStore: {
        get: async (id: string) => sessions.get(id),
        put: async (value: ProvisioningSession) => sessions.set(value.sessionId, { ...value }),
        findByTenantAndPlan: async () => undefined,
        list: async () => [...sessions.values()],
      },
      adapters: new Map(),
      establishTunnel: async () => ({ success: false, tunnelId: '' }),
      installRoute: async () => false,
      verifyEgress: async () => ({
        verified: false,
        egressVerified: false,
        verifiedAt: new Date().toISOString(),
      }),
      usageCounterReader: {
        read: async () => ({
          bytesIn: 0,
          bytesOut: 0,
          measuredAt: new Date().toISOString(),
          source: 'tunnel-counter' as const,
        }),
      },
      getDecisionEpoch: () => 1,
      generateFencingToken: () => 'fence-1',
      ...overrides,
    } as unknown as CapacityProvisioningDependencies;
    return deps;
  };

  it('lists persisted sessions and fails closed when the store cannot list', async () => {
    const store = new InMemoryProvisioningSessionStore();
    await store.put(session({ sessionId: 'listed-session' }));
    const service = new CapacityProvisioningService({
      sessionStore: store,
    } as unknown as CapacityProvisioningDependencies);
    expect(await service.listSessions()).toEqual([
      expect.objectContaining({ sessionId: 'listed-session', state: 'ACTIVE' }),
    ]);

    const noList = new CapacityProvisioningService({
      sessionStore: {
        get: async () => undefined,
        put: async () => undefined,
        findByTenantAndPlan: async () => undefined,
      },
    } as unknown as CapacityProvisioningDependencies);
    await expect(noList.listSessions()).rejects.toThrow(/does not support listing/);
  });

  it('rolls back a released session by removing the route then tunnel without releasing the provider again', async () => {
    const order: string[] = [];
    let providerReleases = 0;
    const released = session({
      sessionId: 'released-session',
      state: 'RELEASED',
      providerReleaseConfirmed: true,
      allocation: { allocationId: 'alloc-1', status: 'released' } as never,
    });
    const deps = depsFor(released, {
      rollbackRoute: async () => {
        order.push('route');
        return true;
      },
      teardownTunnel: async () => {
        order.push('tunnel');
        return true;
      },
      adapters: new Map([
        [
          'shared-infrastructure',
          {
            adapterId: 'shared-infrastructure',
            model: 'shared-infrastructure',
            release: async () => {
              providerReleases += 1;
              return { released: true, releasedAt: new Date().toISOString() };
            },
            discoverOffers: async () => [],
            verify: async () => ({ verified: true, egressVerified: true }),
          },
        ],
      ]) as never,
    });
    const service = new CapacityProvisioningService(deps);

    const result = await service.rollbackProvisioning('released-session');
    expect(result).toMatchObject({ success: true, failures: [] });
    expect(order).toEqual(['route', 'tunnel']);
    expect(providerReleases).toBe(0);
    const stored = await deps.sessionStore.get('released-session');
    expect(stored).toMatchObject({
      state: 'RELEASED',
      providerReleaseConfirmed: true,
      rollbackResult: { success: true, failures: [] },
    });
    expect(await service.verifyRollback('released-session')).toBe(true);
  });

  it('does not release the provider twice when a failed rollback is retried', async () => {
    let providerReleases = 0;
    const active = session({ sessionId: 'retry-rollback' });
    const deps = depsFor(active, {
      rollbackRoute: async () => false,
      teardownTunnel: async () => true,
      adapters: new Map([
        [
          'shared-infrastructure',
          {
            adapterId: 'shared-infrastructure',
            model: 'shared-infrastructure',
            release: async () => {
              providerReleases += 1;
              return { released: true, releasedAt: new Date().toISOString() };
            },
            discoverOffers: async () => [],
            verify: async () => ({ verified: true, egressVerified: true }),
          },
        ],
      ]) as never,
    });
    const service = new CapacityProvisioningService(deps);

    const first = await service.rollbackProvisioning('retry-rollback');
    expect(first.success).toBe(false);
    expect(first.failures.some((failure) => failure.includes('route-rollback-failed'))).toBe(true);
    expect(providerReleases).toBe(1);
    expect((await deps.sessionStore.get('retry-rollback'))?.providerReleaseConfirmed).toBe(true);

    const second = await service.rollbackProvisioning('retry-rollback');
    expect(second.success).toBe(false);
    expect(providerReleases).toBe(1);
  });

  it('serializes release, rollback and recovery operations for the same service', async () => {
    let resolveProvider: (result: { released: boolean; releasedAt: string }) => void = () =>
      undefined;
    const providerGate = new Promise<{ released: boolean; releasedAt: string }>((resolve) => {
      resolveProvider = resolve;
    });
    const active = session({ sessionId: 'serialized-session' });
    const deps = depsFor(active, {
      adapters: new Map([
        [
          'shared-infrastructure',
          {
            adapterId: 'shared-infrastructure',
            model: 'shared-infrastructure',
            release: async () => providerGate,
            discoverOffers: async () => [],
            verify: async () => ({ verified: true, egressVerified: true }),
          },
        ],
      ]) as never,
    });
    const service = new CapacityProvisioningService(deps);

    const first = service.release('serialized-session');
    await expect(service.release('serialized-session')).rejects.toThrow(
      /already has release in progress/,
    );
    await expect(service.rollbackProvisioning('serialized-session')).rejects.toThrow(
      /already has release in progress/,
    );
    await expect(service.recoverActiveSessions()).rejects.toThrow(/another capacity operation/);
    resolveProvider({ released: true, releasedAt: new Date().toISOString() });
    await first;
    expect((await deps.sessionStore.get('serialized-session'))?.state).toBe('RELEASED');
  });

  it('rejects rollback after a successful rollback idempotently', async () => {
    const released = session({
      sessionId: 'idempotent-rollback',
      state: 'RELEASED',
      providerReleaseConfirmed: true,
      allocation: { allocationId: 'alloc-1', status: 'released' } as never,
      rollbackResult: { success: true, failures: [] },
    });
    const deps = depsFor(released);
    const service = new CapacityProvisioningService(deps);
    expect(await service.rollbackProvisioning('idempotent-rollback')).toMatchObject({
      success: true,
      failures: [],
    });
    expect(await service.verifyRollback('idempotent-rollback')).toBe(true);
  });
});

/**
 * Capacity-end detection and the fail-closed release-and-replace decision (issue #463, gate G7).
 *
 * These tests use in-memory doubles and a scripted counter reader; they prove the decision logic
 * and the canonical release/re-acquire path only. They are NOT real-provider or real-egress
 * evidence — no real capacity source, tunnel or external destination is involved.
 */
describe('CapacityProvisioningService capacity-end detection and automatic replacement', () => {
  const BASE_TIME = '2026-12-20T00:00:00.000Z';
  const DAY = 86_400_000;
  // 10 Mbps over 7 days is the conservative reservation estimate the admission checks reserve.
  const ESTIMATE_BYTES = estimateProvisioningBytes({
    tenantId: 'tenant-1',
    planId: 'plan-1',
    targetThroughputMbps: 10,
    durationDays: 7,
  });

  type EndInternals = {
    detectCapacityEnd(
      session: ProvisioningSession,
    ): Promise<{ code: CapacityEndCode; reason: string } | undefined>;
  };

  const freshOffer = (now: number, offerId: string) => ({
    offerId,
    providerId: 'provider-1',
    region: 'us',
    model: 'shared-infrastructure',
    protocols: ['wireguard'],
    throughputClassMbps: 10,
    quotaBytes: 0,
    expiresAt: new Date(now + DAY).toISOString(),
    termsRef: 'terms-1',
    trust: 0.9,
    failureDomain: 'domain-1',
    entitlementScope: 'bandwidth.mbps.10.region.us',
    validatedAt: new Date(now).toISOString(),
    providerMetadata: {},
  });

  function makeHarness(
    options: {
      quotaBytes?: number;
      usedBytes?: number;
      entitlementStatus?: 'active' | 'exhausted' | 'expired' | 'revoked';
      counterReads?: UsageCounterSnapshot[];
    } = {},
  ) {
    // Relative to the current clock: under fake timers (the metering test sets the system time
    // before building the harness) this is BASE_TIME; otherwise it is the real now, so offers and
    // entitlements are never born expired.
    const now = Date.now();
    // Reference-based stores so a test can drive the exact capacity-end state the service reads.
    const entitlement = {
      entitlementId: 'ent-1',
      tenantId: 'tenant-1',
      planId: 'plan-1',
      scope: 'bandwidth.mbps.10.region.us',
      quotaBytes: options.quotaBytes ?? ESTIMATE_BYTES * 10,
      usedBytes: options.usedBytes ?? 0,
      expiresAt: new Date(now + 30 * DAY).toISOString(),
      renewal: { autoRenew: false },
      status: options.entitlementStatus ?? ('active' as const),
    };
    const entitlements = new Map<string, Record<string, unknown>>([['ent-1', entitlement]]);
    const allocations = new Map<string, Record<string, unknown>>();
    const sessions = new Map<string, ProvisioningSession>();
    const counterReads = options.counterReads;
    let readIndex = 0;

    const adapters = new Map<string, AcquisitionAdapter>([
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
                credentialRef: 'cred-1',
                interfaceName: 'wg-test',
              },
            },
            acquiredAt: new Date(now).toISOString(),
            providerMetadata: {},
          }),
          release: async () => ({ released: true, releasedAt: new Date(now + 1000).toISOString() }),
          discoverOffers: async () => [freshOffer(now, 'offer-1')],
          verify: async () => ({
            verified: true,
            egressVerified: true,
            verifiedAt: new Date(now).toISOString(),
          }),
        } as unknown as AcquisitionAdapter,
      ],
    ]);

    const deps = {
      entitlementStore: {
        get: async (id: string) => entitlements.get(id),
        getByTenantAndScope: async (tenantId: string, scope: string) => {
          for (const e of entitlements.values())
            if (e.tenantId === tenantId && e.scope === scope) return e;
          return undefined;
        },
        put: async (e: Record<string, unknown>) => {
          entitlements.set(String(e.entitlementId), e);
        },
        updateUsage: async (id: string, bytes: number) => {
          const e = entitlements.get(id);
          if (!e) return;
          e.usedBytes = Number(e.usedBytes) + bytes;
          if (Number(e.quotaBytes) > 0 && Number(e.usedBytes) >= Number(e.quotaBytes))
            e.status = 'exhausted';
        },
        reconcileUsage: async (id: string, _allocationId: string, total: number) => {
          const e = entitlements.get(id);
          if (!e) return;
          e.usedBytes = total;
          if (Number(e.quotaBytes) > 0 && Number(e.usedBytes) >= Number(e.quotaBytes))
            e.status = 'exhausted';
        },
      },
      allocationStore: {
        get: async (id: string) => allocations.get(id),
        put: async (a: Record<string, unknown>) => {
          allocations.set(String(a.allocationId), a);
        },
        release: async (id: string) => {
          const a = allocations.get(id);
          if (a) a.status = 'released';
        },
      },
      usageLedgerStore: {
        append: async () => undefined,
        getByAllocation: async () => [],
        getTotalUsage: async () => ({ bytesIn: 0, bytesOut: 0 }),
      },
      sessionStore: {
        get: async (id: string) => sessions.get(id),
        put: async (s: ProvisioningSession) => {
          sessions.set(s.sessionId, s);
        },
        findByTenantAndPlan: async (tenantId: string, planId: string) => {
          for (const s of sessions.values())
            if (s.tenantId === tenantId && s.planId === planId) return s;
          return undefined;
        },
        findAllByTenantAndPlan: async (tenantId: string, planId: string) =>
          [...sessions.values()].filter((s) => s.tenantId === tenantId && s.planId === planId),
        findByCorrelationId: async (correlationId: string) => {
          for (const s of sessions.values()) if (s.correlationId === correlationId) return s;
          return undefined;
        },
        list: async () => [...sessions.values()],
      },
      adapters,
      establishTunnel: async () => ({ success: true, tunnelId: 'tunnel-1', interfaceName: 'wg-test' }),
      installRoute: async () => true,
      rollbackRoute: async () => true,
      teardownTunnel: async () => true,
      verifyEgress: async () => ({
        verified: true,
        egressVerified: true,
        measuredThroughputMbps: 10,
        verifiedAt: new Date(now + 1000).toISOString(),
      }),
      usageCounterReader: {
        read: async () => {
          if (counterReads) {
            const snapshot = counterReads[Math.min(readIndex, counterReads.length - 1)]!;
            readIndex += 1;
            return snapshot;
          }
          readIndex += 1;
          return {
            bytesIn: 1000,
            bytesOut: 2000,
            measuredAt: new Date().toISOString(),
            source: 'tunnel-counter' as const,
          };
        },
      },
      getDecisionEpoch: () => 1,
      generateFencingToken: () => 'fence-1',
    } as unknown as CapacityProvisioningDependencies;

    const service = new CapacityProvisioningService(deps);
    return {
      service,
      entitlement,
      entitlements,
      allocations,
      sessions,
      internals: service as unknown as EndInternals,
    };
  }

  const request = (correlationId: string): ProvisioningRequest => ({
    tenantId: 'tenant-1',
    planId: 'plan-1',
    targetThroughputMbps: 10,
    durationDays: 7,
    region: 'us',
    destinationPrefix: '198.51.100.0/24',
    correlationId,
  });

  it('detects each genuine capacity end and leaves a healthy session untouched', async () => {
    const h = makeHarness();
    const session = {
      sessionId: 's1',
      tenantId: 'tenant-1',
      planId: 'plan-1',
      state: 'ACTIVE',
      entitlement: { entitlementId: 'ent-1' },
      allocation: { allocationId: 'alloc-1', expiresAt: new Date(Date.now() + DAY).toISOString() },
      createdAt: BASE_TIME,
      updatedAt: BASE_TIME,
      decisionEpoch: 1,
      correlationId: 'c1',
    } as unknown as ProvisioningSession;

    expect(await h.internals.detectCapacityEnd(session)).toBeUndefined();

    h.entitlement.status = 'revoked';
    expect((await h.internals.detectCapacityEnd(session))?.code).toBe('entitlement-revoked');

    h.entitlement.status = 'expired';
    expect((await h.internals.detectCapacityEnd(session))?.code).toBe('entitlement-expired');

    h.entitlement.status = 'active';
    h.entitlement.usedBytes = h.entitlement.quotaBytes;
    expect((await h.internals.detectCapacityEnd(session))?.code).toBe('quota-exhausted');

    h.entitlement.usedBytes = 0;
    (session.allocation as { expiresAt: string }).expiresAt = new Date(
      Date.now() - 1000,
    ).toISOString();
    expect((await h.internals.detectCapacityEnd(session))?.code).toBe('allocation-expired');
  });

  it('replaceCapacity refuses to tear down a healthy session', async () => {
    const h = makeHarness();
    const session = await h.service.provisionAndWait(request('corr-healthy'), 5_000);
    expect(session.state).toBe('ACTIVE');
    await expect(h.service.replaceCapacity(session.sessionId)).rejects.toThrow(
      /no genuine capacity end/,
    );
    expect(h.sessions.get(session.sessionId)?.state).toBe('ACTIVE');
  });

  it('replaceCapacity tears down an exhausted-quota session and does not replace it', async () => {
    const h = makeHarness();
    const session = await h.service.provisionAndWait(request('corr-exhausted'), 5_000);
    // Drive the entitlement to exhaustion the way real metering would.
    h.entitlement.status = 'active';
    h.entitlement.usedBytes = h.entitlement.quotaBytes;

    const report = await h.service.replaceCapacity(session.sessionId);

    expect(report.breach).toBe('quota-exhausted');
    expect(report.replaced).toBe(false);
    expect(report.replacementNote).toMatch(/exhausted|quota/i);
    // The ended session is verified-torn-down to a terminal state with the marker preserved.
    expect(h.sessions.get(session.sessionId)?.state).toBe('FAILED');
    expect(h.sessions.get(session.sessionId)?.capacityEnd?.code).toBe('quota-exhausted');
    expect(h.sessions.get(session.sessionId)?.rollbackResult?.success).toBe(true);
  });

  it('replaceCapacity tears down a revoked-entitlement session and does not replace it', async () => {
    const h = makeHarness();
    const session = await h.service.provisionAndWait(request('corr-revoked'), 5_000);
    h.entitlement.status = 'revoked';

    const report = await h.service.replaceCapacity(session.sessionId);

    expect(report.breach).toBe('entitlement-revoked');
    expect(report.replaced).toBe(false);
    expect(h.sessions.get(session.sessionId)?.state).toBe('FAILED');
  });

  it('replaceCapacity tears down an allocation-expired session and re-acquires a replacement', async () => {
    const h = makeHarness();
    const session = await h.service.provisionAndWait(request('corr-alloc-expired'), 5_000);
    // The allocation TTL elapsed while the entitlement is still active with quota.
    const alloc = h.allocations.get(session.allocation!.allocationId)!;
    alloc.expiresAt = new Date(Date.now() - 1000).toISOString();

    const report = await h.service.replaceCapacity(session.sessionId);

    expect(report.breach).toBe('allocation-expired');
    expect(report.replaced).toBe(true);
    expect(report.replacementSessionId).toBeDefined();
    expect(h.sessions.get(session.sessionId)?.state).toBe('FAILED');
    const replacement = h.sessions.get(report.replacementSessionId!);
    expect(replacement?.state).toBe('ACTIVE');
    expect(replacement?.tenantId).toBe('tenant-1');
    expect(replacement?.planId).toBe('plan-1');
    expect(replacement?.correlationId).toMatch(/^repl-/);
    // The replacement re-used the persisted intent, not fabricated parameters.
    expect(replacement?.request?.destinationPrefix).toBe('198.51.100.0/24');
  });

  it('replaceCapacity refuses to fabricate a request for a session with no persisted intent', async () => {
    const h = makeHarness();
    const session = await h.service.provisionAndWait(request('corr-no-intent'), 5_000);
    // Simulate a legacy session persisted before the intent field existed.
    const stored = h.sessions.get(session.sessionId)!;
    delete (stored as { request?: ProvisioningRequest }).request;
    h.entitlement.status = 'active';
    h.entitlement.usedBytes = h.entitlement.quotaBytes; // quota-exhausted end

    const report = await h.service.replaceCapacity(session.sessionId);

    expect(report.replaced).toBe(false);
    expect(report.replacementNote).toMatch(/no persisted provisioning intent/i);
    expect(h.sessions.get(session.sessionId)?.state).toBe('FAILED');
  });

  it('a live metering sample that exhausts the quota fails closed and releases the session', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(BASE_TIME));
    const quota = ESTIMATE_BYTES * 2;
    const baseline: UsageCounterSnapshot = {
      bytesIn: 1000,
      bytesOut: 2000,
      measuredAt: BASE_TIME,
      source: 'tunnel-counter',
    };
    const exhaustingSample: UsageCounterSnapshot = {
      bytesIn: 1000 + quota,
      bytesOut: 2000,
      measuredAt: new Date(Date.parse(BASE_TIME) + 60_000).toISOString(),
      source: 'tunnel-counter',
    };
    const h = makeHarness({ quotaBytes: quota, counterReads: [baseline, exhaustingSample] });
    const session = await h.service.provisionAndWait(request('corr-live-exhaust'), 5_000);
    expect(session.state).toBe('ACTIVE');

    try {
      await vi.advanceTimersByTimeAsync(60_000);
      // Let the detached capacity-end chain (detect -> track -> teardown) settle.
      for (let i = 0; i < 200; i += 1) {
        await vi.advanceTimersByTimeAsync(0);
        if (h.sessions.get(session.sessionId)?.state === 'FAILED') break;
      }
      const stored = h.sessions.get(session.sessionId);
      expect(stored?.state).toBe('FAILED');
      expect(stored?.capacityEnd?.code).toBe('quota-exhausted');
      // An exhausted entitlement cannot back a replacement, so no second session exists.
      const active = [...h.sessions.values()].filter((s) => s.state === 'ACTIVE');
      expect(active).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

/**
 * Offer discovery at the provisioning-service boundary (issue #463, gate G2).
 *
 * The canonical SharedInfrastructureAdapter already enforces its bounded evidence-freshness
 * window and admission; these tests cover the service-level discovery contract: every offer
 * from every adapter is validated and malformed/expired/duplicate offers are rejected
 * fail-closed before they can reach selection or allocation. In-memory doubles only — not
 * real-provider discovery evidence.
 */
describe('CapacityProvisioningService offer discovery (issue #463 gate G2)', () => {
  type DiscoveryInternals = {
    discoverOffers(request: ProvisioningRequest): Promise<CapacityOffer[]>;
  };

  const baseOffer = (over: Record<string, unknown> = {}): CapacityOffer => {
    const now = Date.now();
    return {
      offerId: 'offer-1',
      providerId: 'provider-1',
      region: 'us',
      model: 'shared-infrastructure',
      protocols: ['wireguard'],
      throughputClassMbps: 10,
      quotaBytes: 0,
      expiresAt: new Date(now + 86_400_000).toISOString(),
      termsRef: 'terms-1',
      trust: 0.9,
      failureDomain: 'domain-1',
      entitlementScope: 'bandwidth.mbps.10.region.us',
      validatedAt: new Date(now).toISOString(),
      providerMetadata: {},
      ...over,
    } as CapacityOffer;
  };

  const serviceWith = (offers: CapacityOffer[]): CapacityProvisioningService => {
    const adapter = {
      adapterId: 'test-adapter',
      model: 'shared-infrastructure',
      discoverOffers: async () => offers,
      acquire: async () => {
        throw new Error('acquire must not be called during discovery');
      },
      release: async () => ({ released: true, releasedAt: new Date().toISOString() }),
      verify: async () => ({
        verified: true,
        egressVerified: true,
        verifiedAt: new Date().toISOString(),
      }),
    } as unknown as AcquisitionAdapter;
    return new CapacityProvisioningService({
      adapters: new Map([['test-adapter', adapter]]),
    } as unknown as CapacityProvisioningDependencies);
  };

  const discoveryRequest: ProvisioningRequest = {
    tenantId: 'tenant-1',
    planId: 'plan-1',
    targetThroughputMbps: 10,
    durationDays: 7,
    region: 'us',
  };

  it('rejects malformed, expired and duplicate offers fail-closed and keeps the valid one', async () => {
    const service = serviceWith([
      baseOffer({ offerId: 'valid-1' }),
      baseOffer({ offerId: 'expired-1', expiresAt: new Date(Date.now() - 1000).toISOString() }),
      baseOffer({ offerId: 'malformed-1', trust: 5 }), // trust outside [0,1]
      baseOffer({ offerId: 'valid-1' }), // duplicate of the first
    ]);
    const internals = service as unknown as DiscoveryInternals;

    const offers = await internals.discoverOffers(discoveryRequest);

    expect(offers.map((offer) => offer.offerId)).toEqual(['valid-1']);
  });

  it('drops an offer below the requested throughput class', async () => {
    const service = serviceWith([
      baseOffer({ offerId: 'slow-1', throughputClassMbps: 5 }),
      baseOffer({ offerId: 'fast-1', throughputClassMbps: 20 }),
    ]);
    const internals = service as unknown as DiscoveryInternals;

    const offers = await internals.discoverOffers(discoveryRequest);

    expect(offers.map((offer) => offer.offerId)).toEqual(['fast-1']);
  });
});
