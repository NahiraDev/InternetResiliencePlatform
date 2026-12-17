import { describe, expect, it } from 'vitest';
import {
  allocationForGateway,
  allocationsForGateway,
  beginUsageAllocation,
  closeUsageAllocation,
  emptyUsageState,
  MAX_RECENT_USAGE_ENTRIES,
  meteredBytesForEntitlement,
  recordUsageSample,
  type UsageCounterSnapshot,
} from '../src/gateway/gateway-usage-metering.js';

const snap = (bytesIn: number, bytesOut: number, second: number): UsageCounterSnapshot => ({
  bytesIn,
  bytesOut,
  measuredAt: new Date(Date.UTC(2026, 11, 11, 10, 0, second)).toISOString(),
  source: 'tunnel-counter',
});
const base = { allocationId: 'a-1', gatewayId: 'gw', interfaceName: 'irpwg0', entitlementId: 'e-1', startedAt: snap(0, 0, 0).measuredAt };
const started = () => beginUsageAllocation(emptyUsageState(), base, snap(1000, 2000, 0));

describe('gateway usage metering', () => {
  it('records only measured counter movement', () => {
    const { state, outcome, entry } = recordUsageSample(started(), 'a-1', snap(1500, 2300, 10));
    expect(outcome).toBe('recorded');
    expect(entry).toMatchObject({ bytesIn: 500, bytesOut: 300, windowMs: 10_000, source: 'tunnel-counter' });
    expect(state.allocations['a-1']).toMatchObject({ bytesIn: 500, bytesOut: 300, samples: 1 });
    expect(meteredBytesForEntitlement(state, 'e-1')).toBe(800);
  });
  it('records nothing for an idle window and never invents usage', () => {
    const { state, outcome, entry } = recordUsageSample(started(), 'a-1', snap(1000, 2000, 10));
    expect(outcome).toBe('no-change');
    expect(entry).toBeUndefined();
    expect(meteredBytesForEntitlement(state, 'e-1')).toBe(0);
  });
  it('is idempotent for a repeated or older measurement', () => {
    const first = recordUsageSample(started(), 'a-1', snap(1500, 2300, 10)).state;
    const again = recordUsageSample(first, 'a-1', snap(1500, 2300, 10));
    expect(again.outcome).toBe('duplicate');
    expect(again.state).toBe(first);
    expect(recordUsageSample(first, 'a-1', snap(9999, 9999, 5)).outcome).toBe('duplicate');
  });
  it('treats a counter regression as a reset, not as usage', () => {
    const first = recordUsageSample(started(), 'a-1', snap(1500, 2300, 10)).state;
    const reset = recordUsageSample(first, 'a-1', snap(10, 20, 20));
    expect(reset.outcome).toBe('counter-reset');
    expect(reset.state.allocations['a-1']).toMatchObject({ bytesIn: 500, bytesOut: 300, counterResets: 1 });
    const after = recordUsageSample(reset.state, 'a-1', snap(110, 70, 30));
    expect(after.state.allocations['a-1']).toMatchObject({ bytesIn: 600, bytesOut: 350 });
  });
  it('refuses a source change and an unknown allocation', () => {
    expect(() => recordUsageSample(started(), 'a-1', { ...snap(1, 1, 10), source: 'provider-report' })).toThrow(/source changed/);
    expect(() => recordUsageSample(started(), 'nope', snap(1, 1, 10))).toThrow(/no usage allocation/);
  });
  it('rejects invalid counters', () => {
    expect(() => recordUsageSample(started(), 'a-1', snap(-1, 0, 10))).toThrow();
    expect(() => recordUsageSample(started(), 'a-1', snap(1.5, 0, 10))).toThrow();
  });
  it('does not replace an allocation that already exists', () => {
    const s = recordUsageSample(started(), 'a-1', snap(1500, 2300, 10)).state;
    expect(beginUsageAllocation(s, base, snap(0, 0, 50))).toBe(s);
  });
  it('records the owner and refuses to replace another authority allocation', () => {
    const owned = beginUsageAllocation(
      emptyUsageState(),
      { ...base, owner: 'gateway-selection' },
      snap(0, 0, 0),
    );
    expect(owned.allocations['a-1']?.owner).toBe('gateway-selection');
    expect(() =>
      beginUsageAllocation(
        owned,
        {
          allocationId: 'a-2',
          gatewayId: 'gw',
          interfaceName: 'irpwg0',
          owner: 'capacity-provisioning',
          startedAt: snap(0, 0, 0).measuredAt,
        },
        snap(0, 0, 1),
      ),
    ).toThrow(/owned by gateway-selection/);
    expect(() =>
      beginUsageAllocation(
        owned,
        { ...base, allocationId: 'a-3', owner: 'gateway-selection' },
        snap(0, 0, 1),
      ),
    ).toThrow(/already has an open usage allocation/);
    expect(() =>
      beginUsageAllocation(
        owned,
        { ...base, owner: 'capacity-provisioning' },
        snap(0, 0, 1),
      ),
    ).toThrow(/cannot adopt or replace it/);
  });
  it('adopts a legacy allocation only by its exact persisted ID', () => {
    const legacy = started();
    const adopted = beginUsageAllocation(
      legacy,
      { ...base, owner: 'capacity-provisioning' },
      snap(0, 0, 5),
    );
    expect(adopted).not.toBe(legacy);
    expect(adopted.allocations['a-1']).toMatchObject({
      owner: 'capacity-provisioning',
      bytesIn: 0,
      bytesOut: 0,
    });
    expect(() =>
      beginUsageAllocation(
        legacy,
        { ...base, allocationId: 'a-2', owner: 'capacity-provisioning' },
        snap(0, 0, 5),
      ),
    ).toThrow(/owned by an unknown authority/);
  });
  it('filters allocations by their owner', () => {
    const state = beginUsageAllocation(
      emptyUsageState(),
      { ...base, owner: 'gateway-selection' },
      snap(0, 0, 0),
    );
    expect(allocationsForGateway(state, 'gw', 'gateway-selection')).toHaveLength(1);
    expect(allocationsForGateway(state, 'gw', 'capacity-provisioning')).toHaveLength(0);
    expect(allocationForGateway(state, 'gw', 'capacity-provisioning')).toBeUndefined();
  });
  it('keeps a bounded entry history', () => {
    let state = started();
    for (let i = 1; i <= MAX_RECENT_USAGE_ENTRIES + 5; i++)
      state = recordUsageSample(state, 'a-1', snap(1000 + i, 2000, i)).state;
    expect(state.allocations['a-1']!.recentEntries).toHaveLength(MAX_RECENT_USAGE_ENTRIES);
    expect(state.allocations['a-1']!.bytesIn).toBe(MAX_RECENT_USAGE_ENTRIES + 5);
  });
  it('folds a closed allocation into the entitlement total', () => {
    const s = recordUsageSample(started(), 'a-1', snap(1500, 2300, 10)).state;
    const closed = closeUsageAllocation(s, 'a-1');
    expect(closed.allocations['a-1']).toBeUndefined();
    expect(meteredBytesForEntitlement(closed, 'e-1')).toBe(800);
    expect(closeUsageAllocation(closed, 'a-1')).toBe(closed);
    expect(allocationForGateway(s, 'gw')?.allocationId).toBe('a-1');
  });
});
