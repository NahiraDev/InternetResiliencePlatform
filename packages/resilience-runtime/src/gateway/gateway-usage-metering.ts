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
  type UsageAllocationSeed,
  type UsageCounterSnapshot,
  type UsageLedgerAllocation,
  type UsageLedgerStore,
  type UsageSampleRecord,
} from '../capacity/capacity-provisioning.js';

export type { UsageCounterSnapshot };

/** Reads cumulative byte counters of one real tunnel interface. */
export interface GatewayInterfaceCounterReader {
  read(interfaceName: string): Promise<UsageCounterSnapshot>;
}

/**
 * The control plane that owns an allocation's lifecycle.
 *
 * Gateway selection and capacity provisioning can meter traffic for the same host, and both
 * use one durable ledger. Ownership is recorded so one authority can never close, sample or
 * replace the other's allocation and silently change what the other has measured.
 */
export type GatewayUsageAllocationOwner = 'gateway-selection' | 'capacity-provisioning';

export const CAPACITY_USAGE_OWNER: GatewayUsageAllocationOwner = 'capacity-provisioning';

export interface GatewayUsageAllocation {
  readonly allocationId: string;
  readonly gatewayId: string;
  readonly interfaceName: string;
  /** The entitlement this allocation consumes, when one is enforced. */
  readonly entitlementId?: string;
  /**
   * The authority that started this allocation. Absent only for allocations written before
   * ownership was recorded; such an allocation is never adopted by a different authority.
   */
  readonly owner?: GatewayUsageAllocationOwner;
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

/**
 * Starts accounting for an allocation from a real baseline. Replaces nothing that exists.
 *
 * A gateway has at most one open allocation: beginning a second one would charge the same
 * counter window twice. An allocation owned by another authority is refused rather than
 * closed or replaced. A caller may adopt an allocation written before ownership existed only
 * by the exact allocation ID it already persisted; that annotation does not change its bytes.
 */
export function beginUsageAllocation(
  state: GatewayUsageState,
  allocation: Omit<
    GatewayUsageAllocation,
    'lastSnapshot' | 'bytesIn' | 'bytesOut' | 'samples' | 'counterResets' | 'recentEntries'
  >,
  baseline: UsageCounterSnapshot,
): GatewayUsageState {
  const existing = state.allocations[allocation.allocationId];
  if (existing) {
    if (allocation.owner === undefined) return state;
    if (existing.owner !== undefined && existing.owner !== allocation.owner)
      throw new Error(
        `usage allocation ${allocation.allocationId} is owned by ${existing.owner}; ${allocation.owner} cannot adopt or replace it`,
      );
    if (existing.owner !== undefined) return state;
    return {
      ...state,
      allocations: {
        ...state.allocations,
        [allocation.allocationId]: { ...existing, owner: allocation.owner },
      },
    };
  }
  assertUsageCounterSnapshot(baseline);
  const competing = Object.values(state.allocations).filter(
    (current) => current.gatewayId === allocation.gatewayId,
  );
  const foreign = competing.find((current) => current.owner !== allocation.owner);
  if (foreign)
    throw new Error(
      `gateway ${allocation.gatewayId} already has a usage allocation owned by ${
        foreign.owner ?? 'an unknown authority'
      } (${foreign.allocationId}); refusing to start or replace it`,
    );
  if (competing.length > 0)
    throw new Error(
      `gateway ${allocation.gatewayId} already has an open usage allocation (${competing[0]!.allocationId}); close it before beginning another`,
    );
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
  owner?: GatewayUsageAllocationOwner,
): GatewayUsageAllocation | undefined {
  return allocationsForGateway(state, gatewayId, owner)[0];
}

/**
 * Allocations for a gateway, optionally limited to one owner. Callers that mutate an
 * allocation pass their own owner so another authority's allocation is never touched.
 */
export function allocationsForGateway(
  state: GatewayUsageState,
  gatewayId: string,
  owner?: GatewayUsageAllocationOwner,
): GatewayUsageAllocation[] {
  return Object.values(state.allocations).filter(
    (allocation) =>
      allocation.gatewayId === gatewayId && (owner === undefined || allocation.owner === owner),
  );
}

/**
 * The one canonical adapter from a {@link GatewayUsageLedger} to the capacity accounting
 * port. Every operation is serialized per instance and uses the existing pure metering
 * functions, so a sample is charged exactly once against the durable cumulative baseline.
 */
export class GatewayUsageLedgerStore implements UsageLedgerStore {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly ledger: GatewayUsageLedger,
    private readonly owner?: GatewayUsageAllocationOwner,
  ) {}

  private async mutate<T>(
    operation: (state: GatewayUsageState) => { state: GatewayUsageState; result: T },
  ): Promise<T> {
    const run = this.queue.then(() => {
      const state = this.ledger.read();
      const { state: next, result } = operation(state);
      if (next !== state) this.ledger.write(next);
      return result;
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  /**
   * Enforces ownership when this store was constructed for one authority. A pre-ownership
   * allocation is adopted only by its exact persisted allocation ID (the caller already holds
   * it); an allocation owned by another authority is never sampled, closed or replaced.
   */
  private assertOwned(state: GatewayUsageState, allocationId: string): GatewayUsageState {
    if (!this.owner) return state;
    const allocation = state.allocations[allocationId];
    if (!allocation) return state;
    if (allocation.owner === undefined) {
      return {
        ...state,
        allocations: {
          ...state.allocations,
          [allocationId]: { ...allocation, owner: this.owner },
        },
      };
    }
    if (allocation.owner !== this.owner) {
      throw new Error(
        `usage allocation ${allocationId} is owned by ${allocation.owner}; ${this.owner} will not mutate it`,
      );
    }
    return state;
  }

  async beginAllocation(seed: UsageAllocationSeed, baseline: UsageCounterSnapshot): Promise<void> {
    await this.mutate((state) => {
      if (!this.owner) {
        return { state: beginUsageAllocation(state, seed, baseline), result: undefined };
      }
      let next = state;
      for (const current of allocationsForGateway(state, seed.gatewayId)) {
        if (current.allocationId === seed.allocationId) continue;
        if (current.owner !== this.owner) {
          throw new Error(
            `gateway ${seed.gatewayId} already has a usage allocation owned by ${
              current.owner ?? 'an unknown authority'
            } (${current.allocationId}); refusing to start or replace it`,
          );
        }
        // A leftover allocation from this authority on the same gateway is finished: its
        // last unobserved bytes are never guessed.
        next = closeUsageAllocation(next, current.allocationId);
      }
      return {
        state: beginUsageAllocation(next, { ...seed, owner: this.owner }, baseline),
        result: undefined,
      };
    });
  }

  async recordSample(
    allocationId: string,
    sample: UsageCounterSnapshot,
  ): Promise<UsageSampleRecord> {
    return this.mutate((state) => {
      const owned = this.assertOwned(state, allocationId);
      const result = recordUsageSample(owned, allocationId, sample);
      const allocation = result.state.allocations[allocationId];
      if (!allocation) throw new Error(`no usage allocation ${allocationId} after a sample`);
      return {
        state: result.state,
        result: {
          outcome: result.outcome,
          ...(result.entry ? { entry: result.entry } : {}),
          total: { bytesIn: allocation.bytesIn, bytesOut: allocation.bytesOut },
        },
      };
    });
  }

  async closeAllocation(allocationId: string): Promise<void> {
    await this.mutate((state) => {
      const owned = this.assertOwned(state, allocationId);
      return { state: closeUsageAllocation(owned, allocationId), result: undefined };
    });
  }

  async getAllocation(allocationId: string): Promise<UsageLedgerAllocation | undefined> {
    const allocation = this.ledger.read().allocations[allocationId];
    if (!allocation) return undefined;
    return {
      allocationId: allocation.allocationId,
      gatewayId: allocation.gatewayId,
      interfaceName: allocation.interfaceName,
      ...(allocation.entitlementId !== undefined
        ? { entitlementId: allocation.entitlementId }
        : {}),
      startedAt: allocation.startedAt,
      baseline: { ...allocation.lastSnapshot },
      total: { bytesIn: allocation.bytesIn, bytesOut: allocation.bytesOut },
    };
  }

  async append(entry: UsageLedgerEntry): Promise<void> {
    await this.mutate((state) => {
      const owned = this.assertOwned(state, entry.allocationId);
      const allocation = owned.allocations[entry.allocationId];
      if (!allocation) throw new Error(`no usage allocation ${entry.allocationId}`);
      assertUsageLedgerEntry(entry);
      if (allocation.recentEntries.some((existing) => existing.entryId === entry.entryId)) {
        return { state: owned, result: undefined };
      }
      if (!Number.isSafeInteger(entry.bytesIn) || entry.bytesIn < 0) {
        throw new Error(`invalid bytesIn for usage entry ${entry.entryId}`);
      }
      if (!Number.isSafeInteger(entry.bytesOut) || entry.bytesOut < 0) {
        throw new Error(`invalid bytesOut for usage entry ${entry.entryId}`);
      }
      if (!Number.isFinite(Date.parse(entry.timestamp)) || entry.windowMs <= 0) {
        throw new Error(`invalid window for usage entry ${entry.entryId}`);
      }
      const next: GatewayUsageAllocation = {
        ...allocation,
        lastSnapshot: {
          bytesIn: allocation.lastSnapshot.bytesIn + entry.bytesIn,
          bytesOut: allocation.lastSnapshot.bytesOut + entry.bytesOut,
          measuredAt: entry.timestamp,
          source: entry.source,
        },
        bytesIn: allocation.bytesIn + entry.bytesIn,
        bytesOut: allocation.bytesOut + entry.bytesOut,
        samples: allocation.samples + 1,
        recentEntries: [...allocation.recentEntries, entry].slice(-MAX_RECENT_USAGE_ENTRIES),
      };
      return {
        state: {
          ...owned,
          allocations: { ...owned.allocations, [entry.allocationId]: next },
        },
        result: undefined,
      };
    });
  }

  async getByAllocation(allocationId: string): Promise<UsageLedgerEntry[]> {
    return this.ledger.read().allocations[allocationId]?.recentEntries ?? [];
  }

  async getTotalUsage(allocationId: string): Promise<{ bytesIn: number; bytesOut: number }> {
    const allocation = this.ledger.read().allocations[allocationId];
    if (!allocation) throw new Error(`no usage allocation ${allocationId}`);
    return { bytesIn: allocation.bytesIn, bytesOut: allocation.bytesOut };
  }

  async getMeteredUsageForEntitlement(entitlementId: string): Promise<number> {
    return meteredBytesForEntitlement(this.ledger.read(), entitlementId);
  }
}
