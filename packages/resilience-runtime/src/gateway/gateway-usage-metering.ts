/**
 * Byte metering and durable allocation accounting for an established gateway.
 *
 * Everything here is derived from cumulative counters the host (or provider) actually reports.
 * Declared throughput or quota is never turned into usage: a window with no counter movement
 * records nothing, and a counter that went backwards (interface recreated) starts a new epoch
 * whose unobserved bytes are reported as a gap, not guessed.
 *
 * The functions are pure over a plain state value. A {@link GatewayUsageLedger} persists that
 * value; sampling the same measurement twice changes nothing (idempotent).
 */
import { assertUsageLedgerEntry, type UsageLedgerEntry } from '@irp/gateway-registry';
import {
  assertUsageCounterSnapshot,
  type UsageCounterSnapshot,
} from '../capacity/capacity-provisioning.js';

export type { UsageCounterSnapshot };

/** Reads cumulative byte counters of one real tunnel interface. */
export interface GatewayInterfaceCounterReader {
  read(interfaceName: string): Promise<UsageCounterSnapshot>;
}

export interface GatewayUsageAllocation {
  readonly allocationId: string;
  readonly gatewayId: string;
  readonly interfaceName: string;
  /** The entitlement this allocation consumes, when one is enforced. */
  readonly entitlementId?: string;
  readonly startedAt: string;
  /** Cumulative counters at the last accepted sample. */
  lastSnapshot: UsageCounterSnapshot;
  /** Measured bytes received and sent since this allocation began. */
  bytesIn: number;
  bytesOut: number;
  samples: number;
  /** Counter regressions; bytes between the last sample and a reset were not observed. */
  counterResets: number;
  /** The most recent ledger entries, newest last. */
  recentEntries: UsageLedgerEntry[];
}

export interface GatewayUsageState {
  readonly schemaVersion: 1;
  allocations: Record<string, GatewayUsageAllocation>;
  /** Measured bytes (in + out) of finished allocations, by entitlement. */
  closedBytes: Record<string, number>;
}

/** Durable storage for the usage state. Local and file-backed on hosts; never a database. */
export interface GatewayUsageLedger {
  read(): GatewayUsageState;
  write(state: GatewayUsageState): void;
}

export const MAX_RECENT_USAGE_ENTRIES = 20;

export const emptyUsageState = (): GatewayUsageState => ({
  schemaVersion: 1,
  allocations: {},
  closedBytes: {},
});

export type UsageSampleOutcome = 'recorded' | 'no-change' | 'duplicate' | 'counter-reset';

/** Starts accounting for an allocation from a real baseline. Replaces nothing that exists. */
export function beginUsageAllocation(
  state: GatewayUsageState,
  allocation: Omit<
    GatewayUsageAllocation,
    'lastSnapshot' | 'bytesIn' | 'bytesOut' | 'samples' | 'counterResets' | 'recentEntries'
  >,
  baseline: UsageCounterSnapshot,
): GatewayUsageState {
  if (state.allocations[allocation.allocationId]) return state;
  assertUsageCounterSnapshot(baseline);
  return {
    ...state,
    allocations: {
      ...state.allocations,
      [allocation.allocationId]: {
        ...allocation,
        lastSnapshot: baseline,
        bytesIn: 0,
        bytesOut: 0,
        samples: 0,
        counterResets: 0,
        recentEntries: [],
      },
    },
  };
}

/** Applies one real counter sample to an allocation. */
export function recordUsageSample(
  state: GatewayUsageState,
  allocationId: string,
  sample: UsageCounterSnapshot,
): { state: GatewayUsageState; outcome: UsageSampleOutcome; entry?: UsageLedgerEntry } {
  const current = state.allocations[allocationId];
  if (!current) throw new Error(`no usage allocation ${allocationId}`);
  assertUsageCounterSnapshot(sample);
  const previous = current.lastSnapshot;
  const previousAt = Date.parse(previous.measuredAt);
  const sampleAt = Date.parse(sample.measuredAt);
  if (sampleAt <= previousAt) return { state, outcome: 'duplicate' };
  if (sample.source !== previous.source)
    throw new Error('usage counter source changed during an allocation');
  const put = (next: GatewayUsageAllocation): GatewayUsageState => ({
    ...state,
    allocations: { ...state.allocations, [allocationId]: next },
  });
  if (sample.bytesIn < previous.bytesIn || sample.bytesOut < previous.bytesOut)
    return {
      state: put({ ...current, lastSnapshot: sample, counterResets: current.counterResets + 1 }),
      outcome: 'counter-reset',
    };
  const bytesIn = sample.bytesIn - previous.bytesIn;
  const bytesOut = sample.bytesOut - previous.bytesOut;
  if (bytesIn === 0 && bytesOut === 0)
    return { state: put({ ...current, lastSnapshot: sample }), outcome: 'no-change' };
  const entry: UsageLedgerEntry = {
    entryId: `usage-${allocationId}-${sample.measuredAt}`,
    allocationId,
    timestamp: sample.measuredAt,
    bytesIn,
    bytesOut,
    windowMs: sampleAt - previousAt,
    source: sample.source,
  };
  assertUsageLedgerEntry(entry);
  const next: GatewayUsageAllocation = {
    ...current,
    lastSnapshot: sample,
    bytesIn: current.bytesIn + bytesIn,
    bytesOut: current.bytesOut + bytesOut,
    samples: current.samples + 1,
    recentEntries: [...current.recentEntries, entry].slice(-MAX_RECENT_USAGE_ENTRIES),
  };
  if (!Number.isSafeInteger(next.bytesIn + next.bytesOut))
    throw new Error('metered byte total exceeds the safe integer range');
  return { state: put(next), outcome: 'recorded', entry };
}

/** Folds a finished allocation's measured bytes into its entitlement's closed total. */
export function closeUsageAllocation(state: GatewayUsageState, allocationId: string): GatewayUsageState {
  const current = state.allocations[allocationId];
  if (!current) return state;
  const { [allocationId]: _closed, ...rest } = state.allocations;
  const closedBytes = { ...state.closedBytes };
  if (current.entitlementId !== undefined)
    closedBytes[current.entitlementId] =
      (closedBytes[current.entitlementId] ?? 0) + current.bytesIn + current.bytesOut;
  return { ...state, allocations: rest, closedBytes };
}

/** Measured bytes (in + out) charged to an entitlement, finished and running. */
export function meteredBytesForEntitlement(state: GatewayUsageState, entitlementId: string): number {
  let total = state.closedBytes[entitlementId] ?? 0;
  for (const allocation of Object.values(state.allocations))
    if (allocation.entitlementId === entitlementId) total += allocation.bytesIn + allocation.bytesOut;
  return total;
}

export function allocationForGateway(
  state: GatewayUsageState,
  gatewayId: string,
): GatewayUsageAllocation | undefined {
  return Object.values(state.allocations).find((allocation) => allocation.gatewayId === gatewayId);
}
