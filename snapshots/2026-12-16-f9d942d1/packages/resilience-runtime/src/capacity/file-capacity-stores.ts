/**
 * Durable, file-backed implementations of the capacity-provisioning ports.
 *
 * The in-memory entitlement, allocation and session stores lose every reservation on
 * restart, so a daemon could not prove what capacity it holds after a crash. These stores
 * reuse the runtime's keyed JSON-lines log: one line per acknowledged put, fsync before the
 * write resolves, torn tails and corrupt lines dropped on load, bounded compaction.
 *
 * They add no authority: they implement the same ports as the in-memory stores. A malformed
 * record is never guessed into a usable one; an unknown entitlement or allocation release is
 * an explicit failure, never a silent no-op that a caller could mistake for success.
 */

import {
  assertAllocation,
  assertEntitlement,
  type Allocation,
  type Entitlement,
} from '@irp/gateway-registry';
import {
  KeyedJsonlLog,
  type DurableLogOptions,
  type DurableLogStatus,
} from '../persistence/file-stores.js';
import type {
  AllocationStore,
  EntitlementStore,
  ProvisioningSession,
  ProvisioningSessionStore,
} from './capacity-provisioning.js';

const clone = <T>(value: T): T => structuredClone(value);

const isEntitlement = (value: unknown): value is Entitlement =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as { entitlementId?: unknown }).entitlementId === 'string' &&
  typeof (value as { tenantId?: unknown }).tenantId === 'string' &&
  typeof (value as { scope?: unknown }).scope === 'string';

const isAllocation = (value: unknown): value is Allocation =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as { allocationId?: unknown }).allocationId === 'string' &&
  typeof (value as { status?: unknown }).status === 'string';

const isProvisioningSession = (value: unknown): value is ProvisioningSession =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as { sessionId?: unknown }).sessionId === 'string' &&
  typeof (value as { tenantId?: unknown }).tenantId === 'string' &&
  typeof (value as { planId?: unknown }).planId === 'string' &&
  typeof (value as { state?: unknown }).state === 'string';

/**
 * Entitlement plus the highest measured ledger total already applied per allocation. The
 * sidecar is persisted with the entitlement so replaying a cumulative total is a no-op and a
 * crash between the ledger write and this write is repaired, not double-charged. It is never
 * part of the public Entitlement returned by the store.
 */
type StoredEntitlement = Entitlement & {
  appliedUsageByAllocation?: Record<string, number>;
};

const publicEntitlement = (stored: StoredEntitlement): Entitlement => {
  const { appliedUsageByAllocation: _applied, ...entitlement } = stored;
  return entitlement;
};

export class FileEntitlementStore implements EntitlementStore {
  private readonly log: KeyedJsonlLog<StoredEntitlement>;

  constructor(path: string, options: DurableLogOptions = {}) {
    this.log = new KeyedJsonlLog(
      path,
      (entitlement) => entitlement.entitlementId,
      isEntitlement,
      { ...options, strict: options.strict ?? true },
    );
  }

  async get(entitlementId: string): Promise<Entitlement | undefined> {
    const entitlement = this.log.get(entitlementId);
    return entitlement === undefined ? undefined : publicEntitlement(clone(entitlement));
  }

  async getByTenantAndScope(tenantId: string, scope: string): Promise<Entitlement | undefined> {
    for (const entitlement of this.log.list()) {
      if (entitlement.tenantId === tenantId && entitlement.scope === scope) {
        return publicEntitlement(clone(entitlement));
      }
    }
    return undefined;
  }

  async put(entitlement: Entitlement): Promise<void> {
    assertEntitlement(entitlement);
    const existing = this.log.get(entitlement.entitlementId);
    const next: StoredEntitlement = clone(entitlement);
    // A renewal/reset that lowers usedBytes starts a new accounting period; keeping the old
    // per-allocation applied totals would make the next reconciliation refuse or skip usage.
    if (
      existing?.appliedUsageByAllocation &&
      entitlement.usedBytes >= existing.usedBytes
    ) {
      next.appliedUsageByAllocation = clone(existing.appliedUsageByAllocation);
    }
    this.log.put(next);
  }

  /**
   * Adds measured usage to the issuer-recorded balance and marks the entitlement exhausted
   * at its quota. An unknown entitlement is a failure: silently dropping measured usage
   * would break the quota guarantee.
   */
  async updateUsage(entitlementId: string, bytesUsed: number): Promise<void> {
    if (!Number.isSafeInteger(bytesUsed) || bytesUsed < 0) {
      throw new RangeError('usage bytes must be a non-negative safe integer');
    }
    const entitlement = this.log.get(entitlementId);
    if (!entitlement) {
      throw new Error(`no entitlement ${entitlementId}; cannot record measured usage`);
    }
    const next: StoredEntitlement = {
      ...entitlement,
      usedBytes: entitlement.usedBytes + bytesUsed,
      status:
        entitlement.quotaBytes > 0 &&
        entitlement.usedBytes + bytesUsed >= entitlement.quotaBytes &&
        entitlement.status === 'active'
          ? 'exhausted'
          : entitlement.status,
    };
    assertEntitlement(next);
    this.log.put(next);
  }

  /**
   * Reconciles to the ledger's cumulative total for one allocation. The applied total is
   * persisted beside the entitlement, so the same total replayed after a crash is a no-op.
   */
  async reconcileUsage(
    entitlementId: string,
    allocationId: string,
    totalBytes: number,
  ): Promise<void> {
    if (!Number.isSafeInteger(totalBytes) || totalBytes < 0) {
      throw new RangeError('reconciled usage total must be a non-negative safe integer');
    }
    const entitlement = this.log.get(entitlementId);
    if (!entitlement) {
      throw new Error(`no entitlement ${entitlementId}; cannot reconcile measured usage`);
    }
    const applied = entitlement.appliedUsageByAllocation?.[allocationId] ?? 0;
    if (!Number.isSafeInteger(applied) || applied < 0) {
      throw new Error(`invalid applied usage for allocation ${allocationId}`);
    }
    if (totalBytes < applied) {
      throw new Error(
        `ledger total ${totalBytes} is below the already applied total ${applied} for allocation ${allocationId}`,
      );
    }
    if (totalBytes === applied) return;
    const delta = totalBytes - applied;
    const usedBytes = entitlement.usedBytes + delta;
    if (!Number.isSafeInteger(usedBytes)) {
      throw new Error('entitlement usage exceeds the safe integer range');
    }
    const next: StoredEntitlement = {
      ...entitlement,
      usedBytes,
      status:
        entitlement.quotaBytes > 0 && usedBytes >= entitlement.quotaBytes && entitlement.status === 'active'
          ? 'exhausted'
          : entitlement.status,
      appliedUsageByAllocation: {
        ...(entitlement.appliedUsageByAllocation ?? {}),
        [allocationId]: totalBytes,
      },
    };
    assertEntitlement(next);
    this.log.put(next);
  }

  status(): DurableLogStatus {
    return this.log.status();
  }

  close(): void {
    this.log.close();
  }
}

export class FileAllocationStore implements AllocationStore {
  private readonly log: KeyedJsonlLog<Allocation>;

  constructor(path: string, options: DurableLogOptions = {}) {
    this.log = new KeyedJsonlLog(
      path,
      (allocation) => allocation.allocationId,
      isAllocation,
      { ...options, strict: options.strict ?? true },
    );
  }

  async get(allocationId: string): Promise<Allocation | undefined> {
    const allocation = this.log.get(allocationId);
    return allocation === undefined ? undefined : clone(allocation);
  }

  async put(allocation: Allocation): Promise<void> {
    assertAllocation(allocation);
    this.log.put(clone(allocation));
  }

  async release(allocationId: string): Promise<void> {
    const allocation = this.log.get(allocationId);
    if (!allocation) {
      throw new Error(`no allocation ${allocationId}; cannot release`);
    }
    this.log.put({ ...allocation, status: 'released' });
  }

  status(): DurableLogStatus {
    return this.log.status();
  }

  close(): void {
    this.log.close();
  }
}

export class FileProvisioningSessionStore implements ProvisioningSessionStore {
  private readonly log: KeyedJsonlLog<ProvisioningSession>;

  constructor(path: string, options: DurableLogOptions = {}) {
    this.log = new KeyedJsonlLog(
      path,
      (session) => session.sessionId,
      isProvisioningSession,
      { ...options, strict: options.strict ?? true },
    );
  }

  async get(sessionId: string): Promise<ProvisioningSession | undefined> {
    const session = this.log.get(sessionId);
    return session === undefined ? undefined : clone(session);
  }

  async put(session: ProvisioningSession): Promise<void> {
    this.log.put(clone(session));
  }

  /** Every persisted session, including terminal history and all rows per sessionId. */
  async list(): Promise<ProvisioningSession[]> {
    return this.log.list().map((session) => clone(session));
  }

  /**
   * Returns the most recently written session for this tenant/plan. The service uses
   * {@link findAllByTenantAndPlan} and never treats this convenience row as authority.
   */
  async findByTenantAndPlan(
    tenantId: string,
    planId: string,
  ): Promise<ProvisioningSession | undefined> {
    return (await this.findAllByTenantAndPlan(tenantId, planId)).at(-1);
    }

  /** Every persisted session for the tenant/plan, regardless of state or write order. */
  async findAllByTenantAndPlan(tenantId: string, planId: string): Promise<ProvisioningSession[]> {
    return this.log
      .list()
      .filter((session) => session.tenantId === tenantId && session.planId === planId)
      .map((session) => clone(session));
  }

  /** Every persisted session for this tenant/plan, oldest first. */
  async findAllByTenantAndPlan(
    tenantId: string,
    planId: string,
  ): Promise<ProvisioningSession[]> {
    return this.log
      .list()
      .filter((session) => session.tenantId === tenantId && session.planId === planId)
      .map((session) => clone(session));
  }

  /**
   * Finds the exact execution that a correlation id identifies. Unlike tenant/plan lookup this
   * never returns an arbitrary session, so recovery after a restart can resolve the right one.
   */
  async findByCorrelationId(correlationId: string): Promise<ProvisioningSession | undefined> {
    const rows = this.log.list();
    for (let index = rows.length - 1; index >= 0; index -= 1) {
      const session = rows[index]!;
      if (session.correlationId === correlationId) return clone(session);
    }
    return undefined;
  }

  async list(): Promise<ProvisioningSession[]> {
    return this.log.list().map((session) => clone(session));
  }

  status(): DurableLogStatus {
    return this.log.status();
  }

  close(): void {
    this.log.close();
  }
}
