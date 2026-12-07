import { describe, expect, it, vi } from 'vitest';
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
