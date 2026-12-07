import { describe, expect, it } from 'vitest';
import {
  assertUsageCounterSnapshot,
  estimateProvisioningBytes,
  usageLedgerEntryFromCounterSnapshots,
  type ProvisioningRequest,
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
