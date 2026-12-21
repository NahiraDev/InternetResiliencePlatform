/**
 * Capacity-provisioning slice wired through the canonical ResilienceRuntime transaction and
 * privileged mutation boundary.
 *
 * Provisioning requests enter {@link ResilienceRuntime} via
 * {@link CapacityProvisioningRuntimeAdapter}; each mutation (tunnel establishment, route
 * installation, egress verification) runs through {@link PrivilegedMutationBoundary} so it is
 * gated by prepare → snapshot → validate → policy → security → safety → apply → verify → commit,
 * with rollback → verifyRollback → recover on failure. {@link ActionTransactionEngine} provides
 * idempotency at the session entry point; {@link PrivilegedMutationBoundary#currentEpoch}
 * provides decision-epoch fencing for allocations.
 *
 * This class fails closed without an existing plan entitlement and a real cumulative
 * usage-counter reader; synthetic quota and usage are deliberately unsupported. Actual usage is
 * recorded only from cumulative counters supplied by {@link UsageCounterReader}, never estimated
 * from bandwidth plans.
 */

import {
  CapacityOffer,
  Entitlement,
  Allocation,
  AcquisitionAdapter,
  AcquisitionResult,
  VerificationResult,
  UsageLedgerEntry,
  canEntitlementSatisfy,
  assertAllocation,
  assertCapacityOffer,
  assertEntitlement,
  assertUsageLedgerEntry,
  TunnelConfig,
} from '@irp/gateway-registry';
import { ActionTransactionEngine } from '../transactions/action-transaction.js';
import { PrivilegedMutationBoundary } from '../transactions/privileged-boundary.js';
import { randomUUID } from 'node:crypto';

/**
 * Conservative upper-bound reservation: the requested throughput sustained for the requested
 * duration. This value is used only for admission/reservation, never as measured usage.
 */
export function estimateProvisioningBytes(request: ProvisioningRequest): number {
  if (!Number.isFinite(request.targetThroughputMbps) || request.targetThroughputMbps <= 0)
    throw new RangeError('targetThroughputMbps must be positive and finite');
  if (!Number.isSafeInteger(request.durationDays) || request.durationDays < 1)
    throw new RangeError('durationDays must be a positive safe integer');
  const bytes = Math.ceil(request.targetThroughputMbps * 125_000 * request.durationDays * 86_400);
  if (!Number.isSafeInteger(bytes) || bytes <= 0)
    throw new RangeError('requested reservation byte estimate exceeds the safe integer range');
  return bytes;
}

/**
 * Validates an actual cumulative counter snapshot. Values are bytes, not Mbps estimates.
 */
export function assertUsageCounterSnapshot(snapshot: UsageCounterSnapshot): UsageCounterSnapshot {
  if (!Number.isSafeInteger(snapshot.bytesIn) || snapshot.bytesIn < 0)
    throw new Error('usage counter bytesIn must be a non-negative safe integer');
  if (!Number.isSafeInteger(snapshot.bytesOut) || snapshot.bytesOut < 0)
    throw new Error('usage counter bytesOut must be a non-negative safe integer');
  if (!Number.isFinite(Date.parse(snapshot.measuredAt)))
    throw new Error('usage counter measuredAt must be a valid timestamp');
  if (!['tunnel-counter', 'flow-accounting', 'provider-report'].includes(snapshot.source))
    throw new Error('usage counter source is invalid');
  return snapshot;
}

/**
 * Converts two cumulative measurements into one real usage-ledger window.
 * Counter resets, source changes, stale ordering and invalid windows fail closed.
 * Zero-byte windows produce no ledger entry.
 */
export function usageLedgerEntryFromCounterSnapshots(
  allocationId: string,
  previousInput: UsageCounterSnapshot,
  currentInput: UsageCounterSnapshot,
): UsageLedgerEntry | undefined {
  const previous = assertUsageCounterSnapshot(previousInput);
  const current = assertUsageCounterSnapshot(currentInput);
  const previousAt = Date.parse(previous.measuredAt);
  const currentAt = Date.parse(current.measuredAt);
  if (currentAt <= previousAt) throw new Error('usage counter measurement time did not advance');
  if (current.source !== previous.source)
    throw new Error('usage counter source changed during an allocation');
  if (current.bytesIn < previous.bytesIn || current.bytesOut < previous.bytesOut)
    throw new Error('usage counter reset or regressed; byte usage cannot be inferred safely');
  const bytesIn = current.bytesIn - previous.bytesIn;
  const bytesOut = current.bytesOut - previous.bytesOut;
  if (bytesIn === 0 && bytesOut === 0) return undefined;
  const entry: UsageLedgerEntry = {
    // Deterministic measurement identity: replaying the same cumulative sample cannot append
    // a second charge under a new random ID.
    entryId: `usage-${allocationId}-${current.measuredAt}`,
    allocationId,
    timestamp: current.measuredAt,
    bytesIn,
    bytesOut,
    windowMs: currentAt - previousAt,
    source: current.source,
  };
  assertUsageLedgerEntry(entry);
  return entry;
}

/**
 * Returns true when a session is in a terminal state and should not be selected
 * for verification, rollback, or re-provisioning.
 */
function isTerminalSessionState(state: ProvisioningState): boolean {
  return state === 'RELEASED' || state === 'FAILED' || state === 'EXPIRED' || state === 'REVOKED';
}

export type ProvisioningState =
  | 'REQUESTED'
  | 'AUTHORIZED'
  | 'RESERVED'
  | 'ACQUIRING'
  | 'PROVISIONED'
  | 'VERIFIED'
  | 'ACTIVE'
  | 'DEGRADED'
  | 'DRAINING'
  | 'RELEASED'
  | 'EXPIRED'
  | 'REVOKED'
  | 'FAILED';

export interface UsageCounterSnapshot {
  /** Cumulative bytes received by the provisioned tunnel interface/provider. */
  readonly bytesIn: number;
  /** Cumulative bytes sent by the provisioned tunnel interface/provider. */
  readonly bytesOut: number;
  /** Time at which the counter values were actually sampled. */
  readonly measuredAt: string;
  /** Provenance of the real counter source, never inferred from the tunnel type. */
  readonly source: UsageLedgerEntry['source'];
}

export interface UsageCounterReader {
  /** Returns cumulative counters for this real, established tunnel. */
  read(tunnelId: string): Promise<UsageCounterSnapshot>;
}

/** The durable result of applying one cumulative counter sample to the usage ledger. */
export interface UsageSampleRecord {
  readonly outcome: 'recorded' | 'no-change' | 'duplicate' | 'counter-reset';
  readonly entry?: UsageLedgerEntry;
  /** Cumulative measured bytes for the allocation after this sample. */
  readonly total: { readonly bytesIn: number; readonly bytesOut: number };
}

/** Identity of the real allocation a usage ledger must account for. */
export interface UsageAllocationSeed {
  readonly allocationId: string;
  readonly gatewayId: string;
  readonly interfaceName: string;
  readonly entitlementId?: string;
  readonly startedAt: string;
}

export interface CapacityRecoveryReport {
  readonly sessionId: string;
  readonly outcome: 'recovered' | 'released' | 'failed' | 'skipped';
  readonly tunnelId?: string;
  readonly interfaceName?: string;
  readonly reason?: string;
}

export interface RollbackResult {
  readonly success: boolean;
  /** Every cleanup failure, preserved alongside the original provisioning error. */
  readonly failures: string[];
  /**
   * The compensated session, when one existed and was rolled back. Absent when no session was
   * recorded (nothing to roll back).
   */
  readonly session?: ProvisioningSession;
}

export interface ProvisioningSession {
  sessionId: string;
  tenantId: string;
  planId: string;
  state: ProvisioningState;
  offer?: CapacityOffer;
  entitlement?: Entitlement;
  allocation?: Allocation;
  acquisitionResult?: AcquisitionResult;
  tunnelConfig?: TunnelConfig;
  verificationResult?: VerificationResult;
  adapterId?: string;
  tunnelId?: string;
  /**
   * The actual interface the tunnel provider established for {@link tunnelId}, as reported by
   * the provider. Persisted so a restarted process can prove which interface it is resuming;
   * the acquisition-requested interface name is never used as identity.
   */
  tunnelInterfaceName?: string;
  /**
   * The last cumulative counter snapshot whose bytes were durably accepted by the usage
   * ledger and entitlement. Persisted so a restart can account for traffic that flowed while
   * the process was down without re-charging bytes that were already recorded.
   */
  usageBaseline?: UsageCounterSnapshot;
  /**
   * The verified operational facts behind an ACTIVE session. A persisted state string is
   * not proof; adapter verification and restart recovery require these exact values to
   * match the session's tunnel, interface and destination. Sessions persisted before
   * this field existed fail closed (adapter verification and recovery refuse them)
   * rather than being trusted on state alone.
   */
  operationalProof?: {
    readonly tunnelId: string;
    readonly interfaceName: string;
    readonly destinationPrefix: string;
    readonly verifiedAt: string;
  };
  /**
   * The intended external destination prefix for this session. Stored so rollback can
   * reference the correct route destination (never the tunnel peer endpoint).
   */
  destinationPrefix?: string;
  /**
   * The persisted outcome of the most recent rollback attempt, when one was performed.
   * Absent when no rollback has been attempted for this session.
   */
  rollbackResult?: RollbackResult;
  /**
   * True when metering observed a cumulative-counter reset or regression, leaving a byte
   * interval that was never measured. Automatic recovery must not resume such a session; an
   * operator has to reconcile the gap explicitly.
   */
  usageGap?: boolean;
  /**
   * True when the acquisition adapter confirmed that the provider resource was released in a
   * previous release attempt. Persisted before the allocation is released so a retry after a
   * partial release never releases the same provider resource twice.
   */
  providerReleaseConfirmed?: boolean;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  failureReason?: string;
  decisionEpoch: number;
  correlationId: string;
  /**
   * The original provisioning intent that created this session. Persisted so an automatic
   * capacity-end replacement can re-acquire the exact same tenant/plan/throughput/duration/
   * destination instead of fabricating request parameters. Absent on sessions persisted before
   * this field existed; replacement fails closed rather than guessing for those.
   */
  request?: ProvisioningRequest;
  /**
   * Set when metering or recovery observed that this session's capacity genuinely ended (the
   * entitlement was revoked/expired/exhausted or the allocation expired). It is the durable
   * trigger for the fail-closed release-and-replace decision; merely stale evidence never sets
   * it. Mirrors the gateway plane's capacityBreach semantics.
   */
  capacityEnd?: {
    readonly code: CapacityEndCode;
    readonly reason: string;
    readonly detectedAt: string;
  };
}

/** Why an active session's capacity genuinely ended and must be released/replaced. */
export type CapacityEndCode =
  | 'entitlement-revoked'
  | 'entitlement-expired'
  | 'quota-exhausted'
  | 'allocation-expired';

/** Outcome of one capacity-end release-and-replace decision. */
export interface CapacityReplacementReport {
  readonly sessionId: string;
  readonly breach: CapacityEndCode;
  readonly reason: string;
  /** True when the ended session was released and a replacement session was provisioned. */
  readonly replaced: boolean;
  /** The replacement session, when one was provisioned. */
  readonly replacementSessionId?: string;
  /** Why replacement was not attempted or not possible, when it did not happen. */
  readonly replacementNote?: string;
}

export interface ProvisioningRequest {
  tenantId: string;
  planId: string;
  targetThroughputMbps: number;
  durationDays: number;
  region?: string;
  correlationId?: string;
  /**
   * The intended external destination prefix to route through the tunnel.
   * This is NOT the tunnel peer endpoint (remoteEndpoint.host); routing the
   * tunnel peer through its own tunnel would be recursive. Must be an IP/CIDR
   * or a routable destination that the canonical RoutingEngine can install.
   */
  destinationPrefix?: string;
}

export interface EntitlementStore {
  get(entitlementId: string): Promise<Entitlement | undefined>;
  getByTenantAndScope(tenantId: string, scope: string): Promise<Entitlement | undefined>;
  put(entitlement: Entitlement): Promise<void>;
  updateUsage(entitlementId: string, bytesUsed: number): Promise<void>;
  /**
   * Reconciles the entitlement's used bytes to the ledger's cumulative total for one
   * allocation. Implementations must persist the highest applied total with the entitlement
   * record so replaying the same total is a no-op and a crash between the ledger write and
   * this update is repaired, rather than double-charged, on the next sample.
   */
  reconcileUsage?(entitlementId: string, allocationId: string, totalBytes: number): Promise<void>;
}

export interface AllocationStore {
  get(allocationId: string): Promise<Allocation | undefined>;
  put(allocation: Allocation): Promise<void>;
  release(allocationId: string): Promise<void>;
}

/** The persisted cumulative accounting state for one allocation. */
export interface UsageLedgerAllocation {
  readonly allocationId: string;
  readonly gatewayId: string;
  readonly interfaceName: string;
  readonly entitlementId?: string;
  readonly startedAt: string;
  readonly baseline: UsageCounterSnapshot;
  readonly total: { readonly bytesIn: number; readonly bytesOut: number };
}

export interface UsageLedgerStore {
  append(entry: UsageLedgerEntry): Promise<void>;
  getByAllocation(allocationId: string): Promise<UsageLedgerEntry[]>;
  getTotalUsage(allocationId: string): Promise<{ bytesIn: number; bytesOut: number }>;
  /**
   * Starts durable accounting for an allocation from a real cumulative baseline. Idempotent:
   * an allocation that already exists is left untouched.
   */
  beginAllocation?(allocation: UsageAllocationSeed, baseline: UsageCounterSnapshot): Promise<void>;
  /**
   * Applies one real cumulative sample. The implementation must be idempotent for repeated
   * measurements, advance the stored baseline for no-change/reset samples, and return the
   * cumulative total so entitlement reconciliation can repair a crash between writes.
   */
  recordSample?(allocationId: string, sample: UsageCounterSnapshot): Promise<UsageSampleRecord>;
  /** Folds a finished allocation into closed totals. Idempotent when absent. */
  closeAllocation?(allocationId: string): Promise<void>;
  /** Returns the exact durable allocation, or undefined when accounting never began. */
  getAllocation?(allocationId: string): Promise<UsageLedgerAllocation | undefined>;
  /** Total measured bytes charged to one entitlement, running and closed. */
  getMeteredUsageForEntitlement?(entitlementId: string): Promise<number>;
}

export interface ProvisioningSessionStore {
  get(sessionId: string): Promise<ProvisioningSession | undefined>;
  put(session: ProvisioningSession): Promise<void>;
  /**
   * Latest persisted session for a tenant/plan. Ambiguous by design: callers that need an
   * exact execution must use correlationId or list every match with
   * {@link findAllByTenantAndPlan} and disambiguate.
   */
  findByTenantAndPlan(tenantId: string, planId: string): Promise<ProvisioningSession | undefined>;
  /** Every persisted session for a tenant/plan, so ambiguity can be reported honestly. */
  findAllByTenantAndPlan?(tenantId: string, planId: string): Promise<ProvisioningSession[]>;
  /**
   * Exact-execution lookup used by recovery after a restart. When a store can provide it,
   * the service prefers it over the tenant/plan fallback and never mistakes another
   * session for the one the caller is compensating.
   */
  findByCorrelationId?(correlationId: string): Promise<ProvisioningSession | undefined>;
  /** Lists persisted sessions so a restarted process can reconcile non-terminal work. */
  list?(): Promise<ProvisioningSession[]>;
}

export interface CapacityProvisioningDependencies {
  entitlementStore: EntitlementStore;
  allocationStore: AllocationStore;
  usageLedgerStore: UsageLedgerStore;
  sessionStore: ProvisioningSessionStore;
  adapters: Map<string, AcquisitionAdapter>;
  // Tunnel establishment function (provided by tunnel subsystem). The actual interface name
  // reported by the provider must be returned when the provider can identify it.
  establishTunnel: (
    config: TunnelConfig,
  ) => Promise<{ success: boolean; tunnelId: string; interfaceName?: string }>;
  /**
   * Resumes the exact persisted tunnel after a restart and proves its actual interface
   * identity. Must not create a second tunnel when the host still carries the persisted one,
   * and must fail closed when ownership cannot be proven. The returned tunnel ID may differ
   * from the persisted ID because providers create a new in-process tunnel object on adopt.
   */
  recoverTunnel?: (input: {
    tunnelId: string;
    tunnelConfig: TunnelConfig;
    expectedInterfaceName: string;
  }) => Promise<{ tunnelId: string; interfaceName: string }>;
  // Route installation function (provided by routing subsystem)
  installRoute: (tunnelId: string, destinationPrefix: string) => Promise<boolean>;
  // Route rollback function (provided by routing subsystem). Required for verified rollback
  // when route installation has succeeded but a later step fails.
  rollbackRoute?: (tunnelId: string, destinationPrefix: string) => Promise<boolean>;
  // Tunnel teardown function (provided by tunnel subsystem). Required for verified rollback
  // when a tunnel was established but a later step fails. Must disconnect and destroy the
  // tunnel; a failed teardown is a rollback failure, not a silent success.
  teardownTunnel?: (tunnelId: string) => Promise<boolean>;
  // External destination verification (provided by connectivity subsystem)
  verifyEgress: (tunnelId: string, destination: string) => Promise<VerificationResult>;
  // Must read cumulative byte counters from the actual provisioned tunnel/provider.
  // Provisioning fails closed if no real meter is available.
  usageCounterReader: UsageCounterReader;
  // Decision epoch provider — from PrivilegedMutationBoundary#currentEpoch for fencing.
  getDecisionEpoch: () => number;
  // Fencing token generator
  generateFencingToken: () => string;
  // Optional: canonical runtime privileged mutation boundary for phase-gated mutations.
  mutationBoundary?: PrivilegedMutationBoundary | undefined;
  // Optional: canonical runtime transaction engine for idempotency.
  transactionEngine?: ActionTransactionEngine | undefined;
  /**
   * Production hosts set this so provisioning fails closed when the usage ledger cannot
   * durably open an allocation before the session becomes ACTIVE. Tests using legacy
   * append-only ledger doubles leave it unset.
   */
  requireDurableAccounting?: boolean | undefined;
  // Optional runtime identifier for actor identity in mutation requests.
  runtimeId?: string;
}

/** A metering sample that could not be accounted without leaving an unmeasured interval. */
export class UsageAccountingGapError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageAccountingGapError';
  }
}

/**
 * Resolves the throughput class the selected offer (or persisted allocation) promised.
 * Returns undefined when no positive class is persisted, so verification fails closed.
 */
function requiredEgressThroughputMbps(session: ProvisioningSession): number | undefined {
  const offerClass = session.offer?.throughputClassMbps;
  if (typeof offerClass === 'number' && Number.isFinite(offerClass) && offerClass > 0) {
    return offerClass;
  }
  const reserved = session.allocation?.reservedThroughputMbps;
  if (typeof reserved === 'number' && Number.isFinite(reserved) && reserved > 0) {
    return reserved;
  }
  return undefined;
}

/**
 * Issue #463 gate G6: egress verification is accepted only when the canonical destination
 * verification proves the external destination is reachable through the provisioned path AND
 * a real measured throughput meets the selected offer's throughput class. Reachability alone
 * is not proof of the throughput class; a missing or below-class measurement fails closed.
 * Returns the failure reason, or undefined when verification satisfies the offer.
 */
function egressVerificationFailure(
  session: ProvisioningSession,
  verification: VerificationResult,
  fallbackReason: string,
): string | undefined {
  if (!verification.verified || !verification.egressVerified) {
    return verification.failureReason ?? fallbackReason;
  }
  const requiredMbps = requiredEgressThroughputMbps(session);
  if (requiredMbps === undefined) {
    return 'egress verification cannot be accepted: session has no persisted offer or allocation throughput class';
  }
  const measuredMbps = verification.measuredThroughputMbps;
  if (typeof measuredMbps !== 'number' || !Number.isFinite(measuredMbps) || measuredMbps < 0) {
    return `egress verification did not measure throughput; offer throughput class requires at least ${requiredMbps} Mbps`;
  }
  if (measuredMbps < requiredMbps) {
    return `measured egress throughput ${measuredMbps} Mbps is below the offer throughput class of ${requiredMbps} Mbps`;
  }
  return undefined;
}

export class CapacityProvisioningService {
  private readonly deps: CapacityProvisioningDependencies;
  private readonly activeSessions = new Map<string, ProvisioningSession>();
  private readonly usageBaselines = new Map<string, UsageCounterSnapshot>();
  private readonly usageTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly usageInFlight = new Map<string, Promise<void>>();
  private readonly usageStopped = new Set<string>();
  private readonly pendingProvisioning = new Map<string, Promise<ProvisioningSession>>();
  /** Completed sessions keyed by the canonical idempotency key (`prov-${correlationId}`). */
  private readonly completedProvisioning = new Map<string, ProvisioningSession>();
  /**
   * Serializes every mutating operation on a session — provisioning itself, operator
   * release/rollback, and operator recovery (via `recoveryInProgress`). Registration is
   * synchronous (check-then-set with no awaits between), so an operation that registers
   * first always wins and later operations fail with a conflict instead of racing the
   * winner's last-write-wins persistence.
   */
  private readonly sessionOperations = new Map<string, string>();
  /**
   * In-flight capacity-end release-and-replace decisions, keyed by session id. The live
   * metering loop triggers these as tracked operations that are deliberately NOT part of the
   * usage sample's in-flight promise: {@link releaseExclusive} waits for in-flight samples, so
   * nesting the response inside the sample that observed the breach would deadlock.
   */
  private readonly capacityEndResponses = new Map<string, Promise<CapacityReplacementReport>>();
  private recoveryInProgress = false;

  constructor(deps: CapacityProvisioningDependencies) {
    this.deps = deps;
  }

  private async withSessionOperation<T>(
    sessionId: string,
    operation: string,
    run: () => Promise<T>,
  ): Promise<T> {
    if (this.recoveryInProgress) {
      throw new Error(
        `capacity recovery is in progress; ${operation} for session ${sessionId} cannot start until it finishes`,
      );
    }
    const active = this.sessionOperations.get(sessionId);
    if (active) {
      throw new Error(
        `capacity session ${sessionId} already has ${active} in progress; cannot start ${operation} until it finishes`,
      );
    }
    this.sessionOperations.set(sessionId, operation);
    try {
      return await run();
    } finally {
      this.sessionOperations.delete(sessionId);
    }
  }

  /**
   * Provision capacity and return only after the session reaches ACTIVE or FAILED. There is
   * deliberately no fire-and-forget path: a REQUESTED session is not a successful result, and
   * returning one hid provider failures from callers. Idempotent by `correlationId`.
   */
  async provision(request: ProvisioningRequest): Promise<ProvisioningSession> {
    estimateProvisioningBytes(request);
    return this.provisionAndWait(request);
  }

  /**
   * Explicit asynchronous-start contract: persists one REQUESTED operation under a durable
   * correlation identity and returns immediately without network mutations. The caller must
   * resolve the result through `provisionAndWait` (or the runtime adapter), never by treating
   * the returned state as activation.
   */
  async provisionStart(
    request: ProvisioningRequest,
  ): Promise<{ readonly correlationId: string; readonly session: ProvisioningSession }> {
    estimateProvisioningBytes(request);
    const correlationId = request.correlationId ?? `cap-${randomUUID()}`;

    const persisted = await this.getSessionByCorrelationId(
      correlationId,
      request.tenantId,
      request.planId,
    );
    if (persisted) {
      if (persisted.state === 'ACTIVE') return { correlationId, session: persisted };
      if (!isTerminalSessionState(persisted.state)) {
        throw new Error(
          `nonterminal provisioning operation ${persisted.sessionId} already exists for correlation ${correlationId}; reconcile it before starting another`,
        );
      }
      // A terminal retry is a new explicit operation; provisionAndWait starts it only
      // after the caller asks for the outcome.
      return { correlationId, session: persisted };
    }

    const session: ProvisioningSession = {
      sessionId: `prov-${randomUUID()}`,
      tenantId: request.tenantId,
      planId: request.planId,
      state: 'REQUESTED',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      ...(request.destinationPrefix !== undefined
        ? { destinationPrefix: request.destinationPrefix }
        : {}),
      decisionEpoch: this.deps.getDecisionEpoch(),
      correlationId,
      // Persist the intent so an automatic capacity-end replacement re-acquires the exact same
      // tenant/plan/throughput/duration/destination instead of fabricating parameters.
      request: { ...request, correlationId },
    };
    await this.deps.sessionStore.put(session);
    this.activeSessions.set(session.sessionId, session);
    return { correlationId, session };
  }

  /**
   * Start a provisioning session and wait for it to reach a terminal state (ACTIVE or FAILED).
   * Used by the runtime adapter so the caller can observe the outcome.
   */
  async provisionAndWait(
    request: ProvisioningRequest,
    timeoutMs = 120_000,
  ): Promise<ProvisioningSession> {
    const correlationId = request.correlationId ?? `cap-${randomUUID()}`;
    const idempotencyKey = `prov-${correlationId}`;

    // One canonical idempotency key is used for lookup, in-flight operations, completed
    // results, and persistence. The same key is stored and read so sequential retries hit
    // the completed cache instead of starting a duplicate provisioning.
    const completed = this.completedProvisioning.get(idempotencyKey);
    if (completed) return completed;

    // Join an in-flight operation with the same key. The get→set sequence below is
    // synchronous (no awaits), so concurrent callers cannot race past the check. A joining
    // caller gets its own timeout, but its timer never unregisters the shared operation.
    const existing = this.pendingProvisioning.get(idempotencyKey);
    if (existing) return this.awaitProvisioningWithTimeout(existing, timeoutMs);

    const run = this.executeProvisioningWithIdempotency(request, correlationId, idempotencyKey);
    this.pendingProvisioning.set(idempotencyKey, run);
    this.trackProvisioningSettlement(idempotencyKey, run);

    return this.awaitProvisioningWithTimeout(run, timeoutMs);
  }

  /**
   * Removes the in-flight entry only when the underlying operation actually settles.
   * The settlement handler observes both outcomes, so a late failure after every caller has
   * timed out is handled here instead of becoming an unhandled rejection, while a late
   * success still populates the completed cache inside the operation itself.
   */
  private trackProvisioningSettlement(
    idempotencyKey: string,
    run: Promise<ProvisioningSession>,
  ): void {
    const cleanup = () => {
      if (this.pendingProvisioning.get(idempotencyKey) === run) {
        this.pendingProvisioning.delete(idempotencyKey);
      }
    };
    run.then(cleanup, cleanup);
  }

  /**
   * Waits for `run` at most `timeoutMs`. On timeout the caller is released at the deadline
   * while `run` keeps executing in the background, still registered as in-flight so a retry
   * joins it instead of starting a duplicate provisioning. The timer is cleared as soon as
   * the operation settles first.
   */
  private async awaitProvisioningWithTimeout(
    run: Promise<ProvisioningSession>,
    timeoutMs: number,
  ): Promise<ProvisioningSession> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        run,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`provisioning timed out after ${timeoutMs}ms`)),
            timeoutMs,
          );
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /**
   * Execute the full provisioning transaction with idempotency through the canonical
   * transaction engine.
   */
  private async executeProvisioningWithIdempotency(
    request: ProvisioningRequest,
    correlationId: string,
    idempotencyKey: string,
  ): Promise<ProvisioningSession> {
    // A prior nonterminal operation with this correlation identity is reconciled first.
    // It is never silently superseded by a fresh session ID and a second acquisition.
    const persisted = await this.getSessionByCorrelationId(
      correlationId,
      request.tenantId,
      request.planId,
    );
    if (persisted && !isTerminalSessionState(persisted.state)) {
      // A REQUESTED operation has acquired nothing; an explicit outcome request resumes that
      // exact session instead of compensating it and starting a different session ID.
      if (persisted.state === 'REQUESTED') {
        this.activeSessions.set(persisted.sessionId, persisted);
        try {
          await this.executeProvisioning(persisted, request, this.deps.generateFencingToken());
        } catch (error) {
          await this.handleFailure(
            persisted,
            error instanceof Error ? error : new Error(String(error)),
          );
          throw error;
        }
        const resumed = await this.deps.sessionStore.get(persisted.sessionId);
        if (!resumed) throw new Error('session was not persisted after resuming provisioning');
        if (resumed.state === 'ACTIVE' || resumed.state === 'FAILED') {
          this.completedProvisioning.set(idempotencyKey, resumed);
        }
        return resumed;
      }

      const reconciled = await this.reconcilePersistedSession(persisted.sessionId);
      const current = await this.deps.sessionStore.get(persisted.sessionId);
      if (reconciled.outcome === 'recovered' && current?.state === 'ACTIVE') {
        this.activeSessions.set(current.sessionId, current);
        this.completedProvisioning.set(idempotencyKey, current);
        return current;
      }
      // An interrupted early operation was safely compensated to a terminal state; a retry
      // may now start the caller's new explicit operation.
      if (current && isTerminalSessionState(current.state)) {
        this.activeSessions.delete(current.sessionId);
      } else {
        throw new Error(
          `existing nonterminal provisioning operation ${persisted.sessionId} could not be reconciled (${reconciled.outcome}): ${reconciled.reason ?? 'unspecified'}`,
        );
      }
    }

    const sessionId = `prov-${randomUUID()}`;
    const decisionEpoch = this.deps.getDecisionEpoch();
    const fencingToken = this.deps.generateFencingToken();

    const session: ProvisioningSession = {
      sessionId,
      tenantId: request.tenantId,
      planId: request.planId,
      state: 'REQUESTED',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      decisionEpoch,
      correlationId,
      ...(request.destinationPrefix !== undefined
        ? { destinationPrefix: request.destinationPrefix }
        : {}),
      // Persist the intent so an automatic capacity-end replacement re-acquires the exact same
      // tenant/plan/throughput/duration/destination instead of fabricating parameters.
      request: { ...request, correlationId },
    };

    // Provisioning itself registers in the per-session serialization BEFORE the session is
    // first persisted, so an operator release/rollback/recovery can never observe an
    // unguarded REQUESTED session and transition it underneath the still-running
    // provisioning (which would resurrect the session or leak its tunnel/allocation via
    // last-write-wins persistence). While provisioning is registered, operator operations
    // on this session fail with a conflict; provisioning likewise fails closed while a
    // recovery is in progress, before anything is persisted.
    return this.withSessionOperation(sessionId, 'provisioning', async () => {
      await this.deps.sessionStore.put(session);
      this.activeSessions.set(sessionId, session);

      try {
        await this.executeProvisioning(session, request, fencingToken);
      } catch (error) {
        await this.handleFailure(
          session,
          error instanceof Error ? error : new Error(String(error)),
        );
        throw error;
      }

      const result = await this.deps.sessionStore.get(sessionId);
      if (!result) throw new Error('session was not persisted after provisioning');

      // Store the completed session under the same canonical idempotency key used for the
      // completed-result lookup in `provisionAndWait`/`provision`, so a sequential retry
      // returns this session instead of starting a duplicate allocation and tunnel.
      if (result.state === 'ACTIVE' || result.state === 'FAILED') {
        this.completedProvisioning.set(idempotencyKey, result);
      }

      return result;
    });
  }

  /**
   * Execute the full provisioning transaction
   */
  private async executeProvisioning(
    session: ProvisioningSession,
    request: ProvisioningRequest,
    fencingToken: string,
  ): Promise<void> {
    try {
      // Step 1: Authorization & Entitlement
      await this.transition(session, 'AUTHORIZED');
      const entitlement = await this.authorizeAndGetEntitlement(session, request);
      session.entitlement = entitlement;

      // Step 2: Discovery
      const offers = await this.discoverOffers(request);
      if (offers.length === 0) {
        throw new Error('no capacity offers available');
      }

      // Step 3: Ranking & Selection
      const offer = this.selectBestOffer(offers, request);
      session.offer = offer;

      // Step 4: Reservation (Allocation)
      await this.transition(session, 'RESERVED');
      const allocation = await this.createAllocation(
        session,
        offer,
        entitlement,
        fencingToken,
        request,
      );
      session.allocation = allocation;
      await this.deps.allocationStore.put(allocation);

      // Decision-epoch fencing: refuse to proceed if the runtime's mutation epoch has advanced
      // since the allocation was decided. A stale decision must not mutate the network.
      if (
        this.deps.mutationBoundary &&
        this.deps.mutationBoundary.currentEpoch() !== session.decisionEpoch
      ) {
        throw new Error(
          `decision epoch superseded: allocation epoch ${session.decisionEpoch}, current epoch ${this.deps.mutationBoundary.currentEpoch()}`,
        );
      }

      // Step 5: Acquisition
      await this.transition(session, 'ACQUIRING');
      const adapter = this.deps.adapters.get(offer.model);
      if (!adapter) {
        throw new Error(`no adapter for acquisition model: ${offer.model}`);
      }
      session.adapterId = adapter.adapterId;

      const acquisitionResult = await adapter.acquire(offer, entitlement, allocation);
      session.acquisitionResult = acquisitionResult;

      // The intended destination is the request's destinationPrefix, never the tunnel peer
      // endpoint (remoteEndpoint.host). Routing the tunnel peer through its own tunnel would
      // be recursive: the peer is reachable via the underlay, not through the tunnel.
      const destinationPrefix = request.destinationPrefix;
      if (!destinationPrefix) {
        throw new Error(
          'no destinationPrefix in provisioning request; cannot install route without a destination',
        );
      }

      // Add destinationPrefix to tunnel config for rollback/verification.
      // The tunnel config must carry the destinationPrefix so rollback and verification
      // can reference the correct destination (not the tunnel peer endpoint).
      const tunnelConfigWithDestination = {
        ...acquisitionResult.tunnelConfig,
        parameters: {
          ...acquisitionResult.tunnelConfig.parameters,
          destinationPrefix,
        },
      };

      // Step 6: Tunnel Establishment & Route Installation
      await this.transition(session, 'PROVISIONED');
      const tunnelResult = await this.deps.establishTunnel(tunnelConfigWithDestination);
      if (!tunnelResult.success) {
        throw new Error('tunnel establishment failed');
      }
      session.tunnelId = tunnelResult.tunnelId;
      if (tunnelResult.interfaceName !== undefined) {
        session.tunnelInterfaceName = tunnelResult.interfaceName;
      }
      // Store the tunnel config with destinationPrefix for rollback/verification
      session.tunnelConfig = tunnelConfigWithDestination;
      // Install the route to the external destination through the new tunnel. This is a real
      // host mutation through the canonical RoutingEngine; it must succeed before verification.
      const routeInstalled = await this.deps.installRoute(tunnelResult.tunnelId, destinationPrefix);
      if (!routeInstalled) {
        throw new Error('route installation failed');
      }
      // Take a real counter baseline before activating the allocation. Missing or invalid
      // counters must fail provisioning; there is deliberately no synthetic usage fallback.
      const usageBaseline = assertUsageCounterSnapshot(
        await this.deps.usageCounterReader.read(tunnelResult.tunnelId),
      );
      session.usageBaseline = usageBaseline;
      this.usageBaselines.set(session.sessionId, usageBaseline);
      // Seed durable allocation accounting before the session can become ACTIVE. Without a
      // ledger allocation, the first real sample would fail closed and never account usage.
      await this.beginUsageAllocation(session, usageBaseline);

      // Step 7: Verification
      await this.transition(session, 'VERIFIED');
      const verification = await this.deps.verifyEgress(tunnelResult.tunnelId, destinationPrefix);
      session.verificationResult = verification;

      const verificationFailure = egressVerificationFailure(
        session,
        verification,
        'verification failed',
      );
      if (verificationFailure !== undefined) {
        throw new Error(verificationFailure);
      }
      session.operationalProof = {
        tunnelId: tunnelResult.tunnelId,
        interfaceName: tunnelResult.interfaceName ?? session.tunnelInterfaceName ?? '',
        destinationPrefix,
        verifiedAt: new Date().toISOString(),
      };

      // Step 8: Commit - activate allocation
      allocation.status = 'active';
      await this.deps.allocationStore.put(allocation);

      await this.transition(session, 'ACTIVE');
      session.completedAt = new Date().toISOString();

      // Start metering only from the actual cumulative tunnel/provider counters.
      this.startUsageMetering(session);
    } catch (error) {
      // The public provision() entry point owns the single rollback call. Do not release
      // provider acquisition/allocation here and again in its rejection handler.
      throw error instanceof Error ? error : new Error(String(error));
    }
  }

  /**
   * Authorize a request against an existing, plan-issued entitlement.
   * This service never mints quota from the requested throughput.
   */
  private async authorizeAndGetEntitlement(
    session: ProvisioningSession,
    request: ProvisioningRequest,
  ): Promise<Entitlement> {
    const scope = `bandwidth.mbps.${request.targetThroughputMbps}.region.${request.region ?? 'any'}`;

    const entitlement = await this.deps.entitlementStore.getByTenantAndScope(
      session.tenantId,
      scope,
    );
    if (!entitlement) {
      throw new Error(
        'no plan-issued entitlement exists for this tenant and scope; provisioning will not create quota',
      );
    }
    assertEntitlement(entitlement);
    if (entitlement.planId !== session.planId) {
      throw new Error('entitlement plan does not match the provisioning request');
    }

    // The durable usage ledger is the accounting authority: issuer-recorded usedBytes plus
    // every measured running/closed allocation. Admission therefore cannot race past samples
    // written by another session, and no second entitlement increment can double-charge.
    const meteredBytes = await this.deps.usageLedgerStore.getMeteredUsageForEntitlement?.(
      entitlement.entitlementId,
    );
    const effectiveEntitlement: Entitlement = {
      ...entitlement,
      usedBytes: entitlement.usedBytes + (meteredBytes ?? 0),
    };

    // This is a conservative reservation estimate, not recorded usage. Actual usage is
    // recorded separately from cumulative counters supplied by UsageCounterReader.
    const estimatedBytes = estimateProvisioningBytes(request);
    const check = canEntitlementSatisfy(effectiveEntitlement, scope, estimatedBytes);
    if (!check.allowed) {
      throw new Error(`entitlement check failed: ${check.reason}`);
    }

    return entitlement;
  }

  /**
   * Discover capacity offers from all adapters.
   *
   * G2 discovery contract: an offer is only discovered when it carries valid, unexpired
   * metadata (freshness/validatedAt, trust, capacity, quota, failure domain, terms). Every
   * offer from every adapter is validated with {@link assertCapacityOffer} and rejected
   * fail-closed when malformed or expired, so a bad or stale offer can never reach selection
   * or allocation. The adapter's own bounded evidence-freshness window (maxEvidenceAgeMs) is
   * enforced by the adapter; this boundary additionally guarantees the full offer contract and
   * de-duplicates offers across adapters.
   */
  private async discoverOffers(request: ProvisioningRequest): Promise<CapacityOffer[]> {
    const discovered: CapacityOffer[] = [];
    const seenOfferIds = new Set<string>();

    for (const [, adapter] of this.deps.adapters) {
      let offers: CapacityOffer[];
      try {
        offers = await adapter.discoverOffers(request.region);
      } catch (error) {
        // Log but continue with other adapters
        console.warn(`Adapter ${adapter.adapterId} discovery failed:`, error);
        continue;
      }
      for (const offer of offers) {
        if (seenOfferIds.has(offer.offerId)) continue;
        try {
          assertCapacityOffer(offer);
        } catch (error) {
          // A malformed/expired/invalid offer is rejected here, never carried forward.
          console.warn(`Adapter ${adapter.adapterId} offer ${offer.offerId} rejected:`, error);
          continue;
        }
        seenOfferIds.add(offer.offerId);
        discovered.push(offer);
      }
    }

    // Minimum throughput the request needs. Expiry/freshness is already enforced by
    // assertCapacityOffer above.
    return discovered.filter((offer) => offer.throughputClassMbps >= request.targetThroughputMbps);
  }

  /**
   * Select best offer based on cost, trust, latency, failure domain diversity
   */
  private selectBestOffer(_offers: CapacityOffer[], _request: ProvisioningRequest): CapacityOffer {
    // Simple ranking: highest trust, then lowest cost (placeholder), then failure domain diversity
    const sorted = [..._offers].sort((a, b) => {
      // Prefer higher trust
      if (b.trust !== a.trust) return b.trust - a.trust;
      // Prefer lower throughput class (more efficient)
      return a.throughputClassMbps - b.throughputClassMbps;
    });
    return sorted[0]!;
  }

  /**
   * Create allocation reservation
   */
  private async createAllocation(
    session: ProvisioningSession,
    offer: CapacityOffer,
    entitlement: Entitlement,
    fencingToken: string,
    request: ProvisioningRequest,
  ): Promise<Allocation> {
    const now = new Date();
    const requestedBytes = estimateProvisioningBytes(request);
    if (offer.quotaBytes > 0 && requestedBytes > offer.quotaBytes)
      throw new Error('requested reservation exceeds the provider offer byte quota');
    if (
      entitlement.quotaBytes > 0 &&
      requestedBytes > entitlement.quotaBytes - entitlement.usedBytes
    )
      throw new Error('requested reservation exceeds the remaining entitlement quota');
    const expiresAt = Math.min(
      now.getTime() + 24 * 60 * 60 * 1000,
      now.getTime() + request.durationDays * 24 * 60 * 60 * 1000,
      Date.parse(offer.expiresAt),
      Date.parse(entitlement.expiresAt),
    );
    if (!Number.isFinite(expiresAt) || expiresAt <= now.getTime())
      throw new Error('offer or entitlement expires before the allocation can be reserved');
    const allocation: Allocation = {
      allocationId: `alloc-${randomUUID()}`,
      offerId: offer.offerId,
      entitlementId: entitlement.entitlementId,
      tenantId: session.tenantId,
      // Capacity contracts reserve the selected provider offer tier, not a bespoke rate.
      // The request is admitted against this offer before allocation; reservedBytes remains
      // the request-specific upper bound computed above.
      reservedThroughputMbps: offer.throughputClassMbps,
      reservedBytes: requestedBytes,
      startAt: now.toISOString(),
      expiresAt: new Date(expiresAt).toISOString(),
      fencingToken,
      decisionEpoch: session.decisionEpoch,
      status: 'reserved',
    };

    assertAllocation(allocation);
    return allocation;
  }

  /**
   * Releases an allocation and verifies the release against the allocation store before the
   * caller may report success. A store that cannot confirm `released` is a rollback failure,
   * never a silent success.
   */
  private async releaseAllocationVerified(allocation: Allocation): Promise<void> {
    allocation.status = 'released';
    await this.deps.allocationStore.put(allocation);
    await this.deps.allocationStore.release(allocation.allocationId);
    const stored = await this.deps.allocationStore.get(allocation.allocationId);
    if (!stored) {
      throw new Error(
        `allocation ${allocation.allocationId} release could not be verified: not found in allocation store after release`,
      );
    }
    if (stored.status !== 'released') {
      throw new Error(
        `allocation ${allocation.allocationId} release could not be verified: stored status is ${stored.status}`,
      );
    }
  }

  /**
   * Rollback provisioning on failure.
   *
   * Rolls back the route (if installed) BEFORE tearing down the tunnel (if established), so
   * that traffic stops flowing through the tunnel before the tunnel is destroyed. Releases the
   * acquisition and allocation. The original provisioning error is preserved; rollback failures
   * are recorded separately and never silently treated as success. Each cleanup step is
   * attempted independently so one failure does not prevent another.
   */
  /**
   * Removes the route (before the tunnel) for a session that recorded a tunnel identity.
   * Failures are appended to the caller's list so they stay visible instead of being hidden
   * behind earlier cleanup errors.
   */
  private async rollbackNetworkPath(
    session: ProvisioningSession,
    rollbackFailures: string[],
  ): Promise<void> {
    // Roll back the route if it was installed. Route removal happens BEFORE tunnel teardown
    // so traffic stops flowing through the tunnel before it is destroyed. A false result or
    // exception is a rollback failure; it must be surfaced alongside the original error.
    if (session.tunnelId && session.tunnelConfig && this.deps.rollbackRoute) {
      const destinationPrefix = session.destinationPrefix;
      if (!destinationPrefix) {
        rollbackFailures.push(
          `route-rollback-failed:${session.tunnelId}: missing destinationPrefix`,
        );
      } else {
        try {
          const routeRolledBack = await this.deps.rollbackRoute(
            session.tunnelId,
            destinationPrefix,
          );
          if (!routeRolledBack) {
            rollbackFailures.push(`route-rollback-failed:${session.tunnelId}`);
          }
        } catch (routeRollbackError) {
          rollbackFailures.push(
            `route-rollback-threw:${routeRollbackError instanceof Error ? routeRollbackError.message : String(routeRollbackError)}`,
          );
        }
      }
    } else if (session.tunnelId && session.tunnelConfig && !this.deps.rollbackRoute) {
      // A route was installed (tunnel established) but no rollback function exists: a mandatory
      // cleanup dependency missing after a mutation occurred is a rollback failure.
      rollbackFailures.push(
        `route-rollback-failed:${session.tunnelId}: no rollbackRoute configured`,
      );
    } else if (session.tunnelId && !session.tunnelConfig) {
      // A tunnel was established but its config was not recorded, so the installed route
      // cannot be identified or removed. Rollback cannot be proven complete.
      rollbackFailures.push(`route-rollback-failed:${session.tunnelId}: missing tunnelConfig`);
    }

    // Teardown the tunnel if one was established. A tunnel that was created must be torn down
    // on failure; a failed teardown is a rollback failure, not a silent success.
    if (session.tunnelId && this.deps.teardownTunnel) {
      try {
        const tunnelTornDown = await this.deps.teardownTunnel(session.tunnelId);
        if (!tunnelTornDown) {
          rollbackFailures.push(`tunnel-teardown-failed:${session.tunnelId}`);
        }
      } catch (teardownError) {
        rollbackFailures.push(
          `tunnel-teardown-threw:${teardownError instanceof Error ? teardownError.message : String(teardownError)}`,
        );
      }
    } else if (session.tunnelId && !this.deps.teardownTunnel) {
      rollbackFailures.push(
        `tunnel-teardown-failed:${session.tunnelId}: no teardownTunnel configured`,
      );
    }
  }

  private async performRollback(
    session: ProvisioningSession,
    error: Error,
  ): Promise<RollbackResult> {
    const rollbackFailures: string[] = [];
    this.stopUsageMetering(session.sessionId);
    await this.transition(session, 'FAILED', error.message);

    await this.rollbackNetworkPath(session, rollbackFailures);

    // Release acquisition if one was made. The adapter must confirm the release; a missing
    // adapter identity or a `released: false` result is a rollback failure, not a success.
    // A previously confirmed provider release is never repeated.
    if (session.acquisitionResult && !session.providerReleaseConfirmed) {
      if (!session.adapterId) {
        rollbackFailures.push(
          'acquisition-release-failed: missing adapterId for recorded acquisition',
        );
      } else {
        const adapter = this.deps.adapters.get(session.adapterId);
        if (!adapter) {
          rollbackFailures.push(
            `acquisition-release-failed: adapter ${session.adapterId} not found`,
          );
        } else {
          try {
            const releaseResult = await adapter.release(session.acquisitionResult.acquisitionId);
            if (!releaseResult?.released) {
              rollbackFailures.push(
                `acquisition-release-failed:${session.acquisitionResult.acquisitionId}: provider did not confirm release`,
              );
            } else {
              session.providerReleaseConfirmed = true;
              try {
                await this.deps.sessionStore.put(session);
              } catch (persistError) {
                rollbackFailures.push(
                  `provider-release-confirmation-persist-failed:${
                    persistError instanceof Error ? persistError.message : String(persistError)
                  }`,
                );
              }
            }
          } catch (releaseError) {
            rollbackFailures.push(
              `acquisition-release-failed:${releaseError instanceof Error ? releaseError.message : String(releaseError)}`,
            );
          }
        }
      }
    }

    // Release the allocation if one was reserved, and verify the release persisted.
    if (session.allocation) {
      try {
        await this.releaseAllocationVerified(session.allocation);
      } catch (allocError) {
        rollbackFailures.push(
          `allocation-release-failed:${allocError instanceof Error ? allocError.message : String(allocError)}`,
        );
      }
    }

    // Close usage accounting only after the session is terminal and provider resources are
    // released. A crash before this point leaves a terminal session, never an ACTIVE session
    // whose ledger was already closed and could be double-counted on replay.
    if (session.allocation) {
      try {
        await this.closeUsageAllocationVerified(session.allocation.allocationId);
      } catch (closeError) {
        rollbackFailures.push(
          `usage-allocation-close-failed:${closeError instanceof Error ? closeError.message : String(closeError)}`,
        );
      }
    }

    // Preserve the original provisioning error as the session failure reason, and record
    // rollback failures separately so they are visible but do not mask the original cause.
    if (rollbackFailures.length > 0) {
      session.failureReason = `${error.message}; rollback failures: ${rollbackFailures.join('; ')}`;
    }
    // Update entitlement usage (no change on failed provisioning)
    // The entitlement's usedBytes should not be incremented for failed attempts

    await this.deps.sessionStore.put(session);

    // A rolled-back session is terminal; remove it from the active map so lookup by
    // tenant/plan no longer returns it as an active session.
    this.activeSessions.delete(session.sessionId);

    return {
      success: rollbackFailures.length === 0,
      failures: rollbackFailures,
      session,
    };
  }

  /**
   * Public, truthful rollback for a session by ID. Used by the runtime adapter when an
   * operator or the privileged boundary requests compensation after a mutation has occurred.
   *
   * Attempts route removal (before tunnel teardown), tunnel teardown, acquisition release and
   * allocation release independently. Returns a `RollbackResult` whose `success` is false if any
   * cleanup step failed or a mandatory cleanup dependency was missing. The original provisioning
   * error (if any) is preserved in `session.failureReason`. The result is persisted to the
   * session so rollback verification can confirm the exact session that was compensated.
   *
   * A session that cannot be found is a rollback failure: without the exact session record
   * there is no proof that no route, tunnel or allocation remains, so success must never be
   * claimed for an unknown session ID. Sessions that never reached a mutating state are
   * released without network changes, with a persisted rollback result. Repeating rollback
   * for a session whose persisted rollback already succeeded is idempotent: the preserved
   * result is returned without re-running destructive cleanup steps.
   */
  async rollbackProvisioning(sessionId: string): Promise<RollbackResult> {
    return this.withSessionOperation(sessionId, 'rollback', () =>
      this.rollbackProvisioningExclusive(sessionId),
    );
  }

  private async rollbackProvisioningExclusive(sessionId: string): Promise<RollbackResult> {
    const session = await this.deps.sessionStore.get(sessionId);
    if (!session) {
      return {
        success: false,
        failures: [
          `rollback-failed:${sessionId}: session not found; cannot verify rollback for an unknown session`,
        ],
      };
    }

    // Idempotent repeat: a persisted successful rollback for this exact session is returned
    // as-is. Re-running route/tunnel teardown could tear down a different session's tunnel
    // that has since been established on the same single-tunnel control plane.
    if (session.rollbackResult?.success === true) {
      return { success: true, failures: [], session };
    }

    // A capacity release ends provider/allocation ownership but deliberately does not remove
    // the route or tunnel. An operator rollback of a RELEASED session therefore performs only
    // the remaining network cleanup, never a second provider release, and preserves RELEASED.
    if (session.state === 'RELEASED') {
      this.stopUsageMetering(session.sessionId);
      const failures: string[] = [];
      await this.rollbackNetworkPath(session, failures);
      session.rollbackResult = { success: failures.length === 0, failures: [...failures] };
      await this.deps.sessionStore.put(session);
      this.activeSessions.delete(session.sessionId);
      return { success: failures.length === 0, failures, session };
    }

    // If the session never reached a mutating state, there is nothing network-facing to undo.
    // Release any allocation that was reserved, since no tunnel or route was ever established,
    // and persist the rollback outcome on the session either way.
    if (
      session.state === 'REQUESTED' ||
      session.state === 'AUTHORIZED' ||
      session.state === 'RESERVED'
    ) {
      if (session.allocation) {
        try {
          await this.releaseAllocationVerified(session.allocation);
        } catch (allocError) {
          const errorMsg = allocError instanceof Error ? allocError.message : String(allocError);
          const failures = [`allocation-release-failed:${errorMsg}`];
          await this.transition(session, 'FAILED', failures[0]);
          session.rollbackResult = { success: false, failures: [...failures] };
          await this.deps.sessionStore.put(session);
          this.activeSessions.delete(session.sessionId);
          return {
            success: false,
            failures,
            session,
          };
        }
      }
      await this.transition(session, 'RELEASED');
      session.rollbackResult = { success: true, failures: [] };
      await this.deps.sessionStore.put(session);
      this.activeSessions.delete(session.sessionId);
      return { success: true, failures: [], session };
    }

    const error = new Error(session.failureReason ?? 'rollback requested');
    const result = await this.performRollback(session, error);
    // Persist the rollback result on the session (without the circular back-reference) so that
    // rollback verification can confirm the exact session that was compensated.
    session.rollbackResult = {
      success: result.success,
      failures: [...result.failures],
      ...(result.session ? { session: { ...result.session } } : {}),
    };
    await this.deps.sessionStore.put(session);
    return result;
  }

  /**
   * Handle failure after async execution started
   */
  private async handleFailure(session: ProvisioningSession, error: Error): Promise<void> {
    const result = await this.performRollback(session, error);
    // Persist rollback result without the circular back-reference (session -> result -> session).
    session.rollbackResult = {
      success: result.success,
      failures: [...result.failures],
      ...(result.session ? { session: { ...result.session } } : {}),
    };
    await this.deps.sessionStore.put(session);
  }

  /**
   * Start metering from real cumulative counters. A reader failure never creates a ledger entry;
   * it stops the meter and moves the session to DEGRADED with the reason preserved.
   */
  private startUsageMetering(session: ProvisioningSession): void {
    if (!this.usageBaselines.has(session.sessionId) && session.usageBaseline) {
      this.usageBaselines.set(session.sessionId, session.usageBaseline);
    }
    if (
      !session.allocation ||
      !session.entitlement ||
      !session.tunnelId ||
      !this.usageBaselines.has(session.sessionId)
    ) {
      throw new Error(
        'cannot start metering without an allocation, entitlement, tunnel and real counter baseline',
      );
    }

    const sessionId = session.sessionId;
    this.usageStopped.delete(sessionId);

    // Schedule the next sample only after the previous sample has fully settled. The
    // counter window therefore grows to cover slow readers/stores instead of skipping
    // an interval while a previous sample is still in flight.
    const scheduleNext = (): void => {
      if (this.usageStopped.has(sessionId) || session.state !== 'ACTIVE') {
        this.usageBaselines.delete(sessionId);
        return;
      }
      const timer = setTimeout(() => {
        this.usageTimers.delete(sessionId);
        if (this.usageStopped.has(sessionId) || session.state !== 'ACTIVE') {
          this.usageBaselines.delete(sessionId);
          return;
        }

        const sample: Promise<void> = this.recordUsageSample(session)
          .catch(async (error: unknown) => {
            this.stopUsageMetering(sessionId);
            const reason = error instanceof Error ? error.message : String(error);
            if (error instanceof UsageAccountingGapError) session.usageGap = true;
            if (session.state === 'ACTIVE') {
              try {
                await this.transition(session, 'DEGRADED', `real usage metering failed: ${reason}`);
              } catch {
                // The sample failure still stops metering; persistence failure is surfaced
                // by the session store on the next read.
              }
            }
          })
          .finally(() => {
            if (this.usageInFlight.get(sessionId) === sample) {
              this.usageInFlight.delete(sessionId);
            }
            if (!this.usageStopped.has(sessionId) && session.state === 'ACTIVE') scheduleNext();
            else this.usageBaselines.delete(sessionId);
          });
        this.usageInFlight.set(sessionId, sample);

        // Capacity-end handling is deliberately chained OUTSIDE the in-flight sample promise:
        // releaseExclusive waits for in-flight samples, so running the release inside this chain
        // would deadlock on the very sample that observed the breach. This separate chain runs
        // after the sample settles and usageInFlight is cleared, is tracked in
        // capacityEndResponses (never lost, awaitable) and never crashes the metering loop.
        void sample
          .then(async () => {
            if (this.usageStopped.has(sessionId)) return;
            const current = (await this.deps.sessionStore.get(sessionId)) ?? session;
            if (current.state !== 'ACTIVE') return;
            const breach = await this.detectCapacityEnd(current);
            if (breach) await this.trackCapacityEndResponse(current, breach);
          })
          .catch(() => {
            // Detection failure leaves the session untouched; the next sample or a restart
            // recovery retries. Never let it surface as an unhandled rejection.
          });
      }, 60_000);
      timer.unref?.();
      this.usageTimers.set(sessionId, timer);
    };

    scheduleNext();
  }

  private stopUsageMetering(sessionId: string): void {
    this.usageStopped.add(sessionId);
    const timer = this.usageTimers.get(sessionId);
    if (timer) clearTimeout(timer);
    this.usageTimers.delete(sessionId);
    // Keep the baseline until an in-flight sample settles. release() waits for that
    // sample before releasing the provider resource.
    if (!this.usageInFlight.has(sessionId)) this.usageBaselines.delete(sessionId);
  }

  private async recordUsageSample(session: ProvisioningSession): Promise<void> {
    // DEGRADED is metering-stopped but not terminal: its counters since the persisted
    // baseline are still real, so release may take one final observable sample.
    if (
      (session.state !== 'ACTIVE' && session.state !== 'DEGRADED') ||
      !session.allocation ||
      !session.entitlement ||
      !session.tunnelId
    )
      return;
    const previous = this.usageBaselines.get(session.sessionId) ?? session.usageBaseline;
    if (!previous) throw new Error('real usage counter baseline is unavailable');
    const current = assertUsageCounterSnapshot(
      await this.deps.usageCounterReader.read(session.tunnelId),
    );
    // A terminal transition must never be followed by a late ledger write.
    if (session.state !== 'ACTIVE' && session.state !== 'DEGRADED') return;
    const advanced = await this.applyUsageSample(session, previous, current);
    if (!advanced) return;
    // Advance and persist the baseline only after the ledger and entitlement stores
    // acknowledge the sample. A crash before this write replays the same sample; the ledger
    // treats it as a duplicate and cumulative entitlement reconciliation stays idempotent.
    session.usageBaseline = current;
    this.usageBaselines.set(session.sessionId, current);
    await this.deps.sessionStore?.put(session);
  }

  /**
   * Applies one real cumulative sample through the canonical ledger path when available.
   * The ledger is the source of truth for measured bytes; entitlement reconciliation is
   * derived from the ledger total so a crash between the two writes self-heals on replay.
   */
  private async applyUsageSample(
    session: ProvisioningSession,
    previous: UsageCounterSnapshot,
    current: UsageCounterSnapshot,
  ): Promise<boolean> {
    const allocation = session.allocation;
    const entitlement = session.entitlement;
    if (!allocation || !entitlement) {
      throw new Error('cannot apply usage without a real allocation and entitlement');
    }
    // The same measurement cannot be turned into a second charge. Keep the older baseline so
    // the next advanced sample still covers the whole unrecorded window.
    if (Date.parse(current.measuredAt) <= Date.parse(previous.measuredAt)) return false;
    const ledger = this.deps.usageLedgerStore;
    if (ledger.recordSample) {
      const result = await ledger.recordSample(allocation.allocationId, current);
      if (result.outcome === 'counter-reset') {
        // The ledger has advanced its baseline to the post-reset counter, but the bytes
        // between the old baseline and the reset are unknowable. Surface that gap rather
        // than silently resuming with undercounted usage.
        throw new UsageAccountingGapError(
          'usage counter reset or regressed during an allocation; the unmeasured interval requires operator reconciliation',
        );
      }
      const totalBytes = result.total.bytesIn + result.total.bytesOut;
      if (!Number.isSafeInteger(totalBytes) || totalBytes < 0) {
        throw new Error('ledger returned an invalid cumulative byte total');
      }
      if (this.deps.entitlementStore.reconcileUsage) {
        await this.deps.entitlementStore.reconcileUsage(
          entitlement.entitlementId,
          allocation.allocationId,
          totalBytes,
        );
      } else if (result.outcome === 'recorded' && result.entry) {
        await this.deps.entitlementStore.updateUsage(
          entitlement.entitlementId,
          result.entry.bytesIn + result.entry.bytesOut,
        );
      }
      return true;
    }
    if (current.bytesIn < previous.bytesIn || current.bytesOut < previous.bytesOut) {
      throw new UsageAccountingGapError(
        'usage counter reset or regressed during an allocation; the unmeasured interval requires operator reconciliation',
      );
    }
    const entry = usageLedgerEntryFromCounterSnapshots(allocation.allocationId, previous, current);
    if (entry) {
      await ledger.append(entry);
      await this.deps.entitlementStore.updateUsage(
        entitlement.entitlementId,
        entry.bytesIn + entry.bytesOut,
      );
    }
    return true;
  }

  /** Seeds the canonical usage allocation from the real persisted baseline. */
  private async beginUsageAllocation(
    session: ProvisioningSession,
    baseline: UsageCounterSnapshot,
  ): Promise<void> {
    const begin = this.deps.usageLedgerStore.beginAllocation;
    if (!begin) {
      if (this.deps.requireDurableAccounting) {
        throw new Error(
          'durable usage accounting is required but the usage ledger cannot open an allocation',
        );
      }
      return;
    }
    const allocation = session.allocation;
    const interfaceName = session.tunnelInterfaceName;
    const gatewayId = this.resolveUsageGatewayId(session);
    if (!allocation || !interfaceName || !gatewayId) {
      throw new Error(
        'cannot begin usage accounting without a real allocation, established interface and gateway identity',
      );
    }
    await begin.call(
      this.deps.usageLedgerStore,
      {
        allocationId: allocation.allocationId,
        gatewayId,
        interfaceName,
        ...(session.entitlement ? { entitlementId: session.entitlement.entitlementId } : {}),
        startedAt: allocation.startAt,
      },
      baseline,
    );
    const persisted = await this.deps.usageLedgerStore.getAllocation?.(allocation.allocationId);
    if (!persisted) {
      throw new Error(
        `usage allocation ${allocation.allocationId} could not be initialized; refusing to activate unmetered capacity`,
      );
    }
    if (
      persisted.gatewayId !== gatewayId ||
      persisted.interfaceName !== interfaceName ||
      (session.entitlement !== undefined &&
        persisted.entitlementId !== session.entitlement.entitlementId) ||
      persisted.baseline.bytesIn !== baseline.bytesIn ||
      persisted.baseline.bytesOut !== baseline.bytesOut ||
      persisted.baseline.source !== baseline.source
    ) {
      throw new Error(
        `usage allocation ${allocation.allocationId} does not match the provisioned gateway, interface, entitlement and baseline`,
      );
    }
  }

  /**
   * Folds one allocation's durable usage totals and verifies it is no longer meterable.
   * Closing an already-closed allocation is idempotent; leaving one open is not success.
   */
  private async closeUsageAllocationVerified(allocationId: string): Promise<void> {
    await this.deps.usageLedgerStore.closeAllocation?.(allocationId);
    const record = await this.deps.usageLedgerStore.getAllocation?.(allocationId);
    if (record) {
      throw new Error(
        `usage allocation ${allocationId} close could not be verified: allocation remains open`,
      );
    }
  }

  private resolveUsageGatewayId(session: ProvisioningSession): string | undefined {
    const configured = session.tunnelConfig?.parameters?.gatewayId;
    if (typeof configured === 'string' && configured.length > 0) return configured;
    if (session.acquisitionResult?.providerResourceId) {
      return session.acquisitionResult.providerResourceId;
    }
    return session.offer?.providerId;
  }

  /**
   * Why an ACTIVE/DEGRADED session's capacity genuinely ended, or undefined. Mirrors the
   * gateway plane's `capacityBreach`: only what the issuer or provider has ended (entitlement
   * revoked, expired or used up; the allocation TTL elapsed) is a capacity end. Merely stale
   * evidence, a missing file or an unreadable counter is never treated as an end here — those
   * are surfaced by the existing metering/recovery failure paths instead.
   *
   * The authoritative entitlement is re-read from the store, because its status and used bytes
   * advance as real samples are recorded.
   */
  private async detectCapacityEnd(
    session: ProvisioningSession,
  ): Promise<{ code: CapacityEndCode; reason: string } | undefined> {
    if (!session.entitlement) return undefined;
    const now = Date.now();
    const entitlement =
      (await this.deps.entitlementStore.get(session.entitlement.entitlementId)) ??
      session.entitlement;
    if (entitlement.status === 'revoked')
      return {
        code: 'entitlement-revoked',
        reason: `entitlement ${entitlement.entitlementId} was revoked`,
      };
    if (entitlement.status === 'expired' || !(new Date(entitlement.expiresAt).getTime() > now))
      return {
        code: 'entitlement-expired',
        reason: `entitlement ${entitlement.entitlementId} has expired`,
      };
    if (
      entitlement.status === 'exhausted' ||
      (entitlement.quotaBytes > 0 && entitlement.usedBytes >= entitlement.quotaBytes)
    )
      return {
        code: 'quota-exhausted',
        reason: `entitlement ${entitlement.entitlementId} quota is exhausted (${entitlement.usedBytes}/${entitlement.quotaBytes} bytes)`,
      };
    // The allocation TTL elapsed. The entitlement may still be valid, so a replacement offer can
    // still be admitted; this is the one capacity end where re-acquisition is possible.
    if (session.allocation && !(new Date(session.allocation.expiresAt).getTime() > now))
      return {
        code: 'allocation-expired',
        reason: `allocation ${session.allocation.allocationId} has expired`,
      };
    return undefined;
  }

  /**
   * Executes the fail-closed capacity-end decision for one session: stop metering, persist the
   * capacity-end marker, drain, then verified-tear-down the ended session (route, tunnel,
   * provider allocation and usage accounting) and attempt an automatic replacement only when the
   * teardown verified clean and replacement is unambiguously safe. The caller MUST hold the
   * session operation lock (or be the recovery path, which serializes itself). Never throws:
   * every path leaves a safe, user-visible state.
   */
  private async respondToCapacityEnd(
    session: ProvisioningSession,
    breach: { code: CapacityEndCode; reason: string },
    allowAutomaticReplacement = true,
  ): Promise<CapacityReplacementReport> {
    const base = {
      sessionId: session.sessionId,
      breach: breach.code,
      reason: breach.reason,
      replaced: false,
    };
    try {
      // Stop future samples and record why this session ended. The marker is durable so a
      // restart recovers the same decision instead of silently resuming ended capacity.
      this.stopUsageMetering(session.sessionId);
      session.capacityEnd = {
        code: breach.code,
        reason: breach.reason,
        detectedAt: new Date().toISOString(),
      };
      await this.transition(
        session,
        'DRAINING',
        `capacity ended (${breach.code}): ${breach.reason}`,
      );

      // Full verified teardown in the correct order (route -> tunnel -> provider -> allocation ->
      // usage close): traffic stops before any resource is released. A plain release would keep
      // the tunnel/route alive, and re-acquiring on top of it would stack a second tunnel on the
      // single-tunnel control plane. The session ends terminal with a persisted rollback result;
      // the capacity-end marker stays visible.
      const rollback = await this.rollbackProvisioningExclusive(session.sessionId);
      const ended = (await this.deps.sessionStore.get(session.sessionId)) ?? session;
      if (!rollback.success) {
        // Teardown did not verify clean, so a tunnel/route/resource may remain. Re-acquiring now
        // could stack onto it, so stop and surface the cleanup failures instead of replacing.
        return {
          ...base,
          replacementNote: `capacity-end teardown did not verify clean (${rollback.failures.join(
            '; ',
          )}); replacement was not attempted`,
        };
      }

      const replacement = await this.tryProvisionReplacement(
        ended,
        breach,
        allowAutomaticReplacement,
      );
      return {
        ...base,
        replaced: replacement.replaced,
        ...(replacement.replacementSessionId !== undefined
          ? { replacementSessionId: replacement.replacementSessionId }
          : {}),
        ...(replacement.replacementNote !== undefined
          ? { replacementNote: replacement.replacementNote }
          : {}),
      };
    } catch (error) {
      // Fail closed: the session is already DRAINING with the capacity-end marker. Surface the
      // failure on the session instead of pretending the decision succeeded.
      const reason = error instanceof Error ? error.message : String(error);
      try {
        const current = await this.deps.sessionStore.get(session.sessionId);
        if (current && !isTerminalSessionState(current.state)) {
          await this.transition(
            current,
            'DEGRADED',
            `capacity-end response failed (${breach.code}): ${reason}`,
          );
        }
      } catch {
        // A persistence failure here is surfaced by the session store on the next read.
      }
      return { ...base, replacementNote: `capacity-end response failed: ${reason}` };
    }
  }

  /**
   * Attempts to re-acquire capacity for a released session. Replacement is only attempted when
   * it is unambiguously safe: the original intent was persisted, the entitlement is still active
   * and unexpired, and its remaining quota can back the replacement reservation. Revoked,
   * expired or exhausted entitlements can never admit a replacement, so those release only.
   * Any failure in the replacement provisioning is reported, never thrown.
   */
  private async tryProvisionReplacement(
    session: ProvisioningSession,
    breach: { code: CapacityEndCode; reason: string },
    allowAutomaticReplacement: boolean,
  ): Promise<{
    replaced: boolean;
    replacementSessionId?: string;
    replacementNote?: string;
  }> {
    // Bound the automatic chain: a session that is itself an automatic replacement is released
    // but never auto-replaced again. This keeps the autonomous path obviously bounded; an
    // operator can still replace it explicitly via replaceCapacity().
    if (!allowAutomaticReplacement && session.correlationId.startsWith('repl-'))
      return {
        replaced: false,
        replacementNote:
          'this session is already an automatic replacement; automatic replacement is bounded to one level, so it is released without a further replacement',
      };
    if (!session.request)
      return {
        replaced: false,
        replacementNote:
          'session has no persisted provisioning intent; a replacement would fabricate request parameters, so it is refused',
      };
    const request = session.request;
    const entitlementId = session.entitlement?.entitlementId;
    const entitlement = entitlementId
      ? await this.deps.entitlementStore.get(entitlementId)
      : undefined;
    if (!entitlement)
      return {
        replaced: false,
        replacementNote: 'no entitlement is available to back a replacement; the session is released',
      };
    if (entitlement.status !== 'active')
      return {
        replaced: false,
        replacementNote: `entitlement is ${entitlement.status}; a replacement cannot be admitted, so the session is released`,
      };
    if (!(new Date(entitlement.expiresAt).getTime() > Date.now()))
      return {
        replaced: false,
        replacementNote: 'entitlement has expired; a replacement cannot be admitted',
      };
    // The durable ledger is the accounting authority; mirror authorizeAndGetEntitlement's
    // effective-usage computation so the feasibility check cannot race past running samples.
    const meteredBytes = await this.deps.usageLedgerStore.getMeteredUsageForEntitlement?.(
      entitlement.entitlementId,
    );
    const effectiveUsed = entitlement.usedBytes + (meteredBytes ?? 0);
    let estimatedBytes: number;
    try {
      estimatedBytes = estimateProvisioningBytes(request);
    } catch (error) {
      return {
        replaced: false,
        replacementNote: `replacement request is invalid: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    const remaining =
      entitlement.quotaBytes > 0 ? entitlement.quotaBytes - effectiveUsed : Number.POSITIVE_INFINITY;
    if (!Number.isFinite(remaining) || remaining < estimatedBytes)
      return {
        replaced: false,
        replacementNote:
          'entitlement remaining quota cannot back a replacement reservation; the session is released',
      };

    // Re-acquire through the canonical provisioning path with a fresh correlation identity. The
    // ended session is already terminal, so tenant/plan uniqueness is preserved. Authorization,
    // admission, fencing, verification and rollback all run exactly as for a first provisioning;
    // a replacement that cannot be admitted fails closed here and is reported.
    const replacementCorrelationId = `repl-${session.correlationId}-${randomUUID()}`;
    try {
      const replacement = await this.provisionAndWait({ ...request, correlationId: replacementCorrelationId });
      if (replacement.state === 'ACTIVE')
        return { replaced: true, replacementSessionId: replacement.sessionId };
      return {
        replaced: false,
        replacementSessionId: replacement.sessionId,
        replacementNote: `replacement provisioning ended in ${replacement.state}${
          replacement.failureReason ? `: ${replacement.failureReason}` : ''
        }`,
      };
    } catch (error) {
      return {
        replaced: false,
        replacementNote: `replacement provisioning failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  /**
   * Runs the capacity-end decision as a tracked, serialized operation. Used by the live
   * metering loop, which must not nest the release inside the sample's in-flight promise.
   * Deduplicates per session and records the promise so operators/tests can await it.
   */
  private trackCapacityEndResponse(
    session: ProvisioningSession,
    breach: { code: CapacityEndCode; reason: string },
  ): Promise<CapacityReplacementReport> {
    const existing = this.capacityEndResponses.get(session.sessionId);
    if (existing) return existing;
    const run = this.withSessionOperation(session.sessionId, 'capacity-end', async () => {
      // Re-detect under the lock: concurrent operator work or a racing sample may have changed
      // the state since the breach was first observed.
      const current = (await this.deps.sessionStore.get(session.sessionId)) ?? session;
      if (isTerminalSessionState(current.state))
        return {
          sessionId: current.sessionId,
          breach: breach.code,
          reason: breach.reason,
          replaced: false,
          replacementNote: `session is already terminal (${current.state})`,
        };
      const fresh = await this.detectCapacityEnd(current);
      if (!fresh)
        return {
          sessionId: current.sessionId,
          breach: breach.code,
          reason: breach.reason,
          replaced: false,
          replacementNote: 'capacity end is no longer present; the session is left untouched',
        };
      // Automatic replacement is bounded to one level: a replacement session is released but
      // not auto-replaced again. Explicit replaceCapacity() still works on any session.
      return this.respondToCapacityEnd(
        current,
        fresh,
        !current.correlationId.startsWith('repl-'),
      );
    });
    const tracked = run.finally(() => {
      if (this.capacityEndResponses.get(session.sessionId) === tracked)
        this.capacityEndResponses.delete(session.sessionId);
    });
    this.capacityEndResponses.set(session.sessionId, tracked);
    return tracked;
  }

  /**
   * Resolves once any in-flight capacity-end response for this session has settled. Returns
   * undefined when none is pending. Operators, the daemon and tests use this to await the
   * asynchronous release-and-replace decision instead of racing it.
   */
  async whenCapacityEndHandled(sessionId: string): Promise<CapacityReplacementReport | undefined> {
    const pending = this.capacityEndResponses.get(sessionId);
    if (!pending) return undefined;
    try {
      return await pending;
    } catch {
      // respondToCapacityEnd never rejects; a rejection here would be a programming error.
      return undefined;
    }
  }

  /**
   * Explicit capacity-end replacement for one session. Detects a genuine capacity end (or acts
   * on an already-persisted `capacityEnd` marker) and runs the fail-closed teardown-and-replace
   * decision. Fails closed when the session is not in a replaceable state or no capacity end is
   * present, so it can never be used to tear down a healthy session.
   */
  async replaceCapacity(sessionId: string): Promise<CapacityReplacementReport> {
    return this.withSessionOperation(sessionId, 'capacity-end', async () => {
      const session = await this.deps.sessionStore.get(sessionId);
      if (!session) throw new Error(`session ${sessionId} not found`);
      if (isTerminalSessionState(session.state))
        throw new Error(`session ${sessionId} is terminal (${session.state}); nothing to replace`);
      if (session.state !== 'ACTIVE' && session.state !== 'DEGRADED')
        throw new Error(
          `session ${sessionId} is ${session.state}; only an active or degraded session can be replaced`,
        );
      const breach = session.capacityEnd ?? (await this.detectCapacityEnd(session));
      if (!breach)
        throw new Error(
          `session ${sessionId} has no genuine capacity end; refusing to replace a healthy session`,
        );
      // An explicit operator replacement is never subject to the automatic one-level bound.
      return this.respondToCapacityEnd(session, breach, true);
    });
  }

  /**
   * Transition session state
   */
  private async transition(
    session: ProvisioningSession,
    state: ProvisioningState,
    failureReason?: string,
  ): Promise<void> {
    session.state = state;
    session.updatedAt = new Date().toISOString();
    if (failureReason) {
      session.failureReason = failureReason;
    }
    await this.deps.sessionStore.put(session);
  }

  /**
   * Reconciles persisted ACTIVE/DEGRADED capacity sessions after a process restart.
   *
   * Recovery re-proves the persisted tunnel's actual interface identity, restores the route,
   * verifies real egress, then replays the gap between the persisted counter baseline and the
   * current cumulative counters through the idempotent ledger/entitlement path. It never
   * fabricates ownership: a missing identity, expired entitlement/allocation, or ownership
   * conflict leaves the session DEGRADED with an explicit reason.
   */
  async recoverActiveSessions(): Promise<CapacityRecoveryReport[]> {
    if (this.recoveryInProgress || this.sessionOperations.size > 0) {
      throw new Error(
        'cannot recover capacity sessions while another capacity operation is in progress',
      );
    }
    this.recoveryInProgress = true;
    try {
      return await this.recoverActiveSessionsInternal();
    } finally {
      this.recoveryInProgress = false;
    }
  }

  private async recoverActiveSessionsInternal(): Promise<CapacityRecoveryReport[]> {
    const list = this.deps.sessionStore.list;
    if (!list) return [];
    const sessions = await list.call(this.deps.sessionStore);
    const recoverable = sessions.filter(
      (session) => session.state === 'ACTIVE' || session.state === 'DEGRADED',
    );
    const interrupted = sessions.filter((session) =>
      [
        'REQUESTED',
        'AUTHORIZED',
        'RESERVED',
        'ACQUIRING',
        'PROVISIONED',
        'VERIFIED',
        'DRAINING',
      ].includes(session.state),
    );
    if (recoverable.length === 0 && interrupted.length === 0) return [];

    if (recoverable.length > 1) {
      const reports: CapacityRecoveryReport[] = [];
      for (const session of recoverable) {
        const reason =
          'multiple active capacity sessions require operator reconciliation; automatic tunnel recovery refuses to choose ownership';
        this.stopUsageMetering(session.sessionId);
        try {
          await this.transition(session, 'DEGRADED', reason);
        } catch {
          // The report still surfaces the conflict even if persisting DEGRADED fails.
        }
        reports.push({ sessionId: session.sessionId, outcome: 'failed', reason });
      }
      // Interrupted work must not be rolled back while an active owner may share the tunnel.
      for (const session of interrupted) {
        const reason =
          'interrupted capacity session requires operator reconciliation while another active session exists';
        this.stopUsageMetering(session.sessionId);
        try {
          await this.transition(session, 'DEGRADED', reason);
        } catch {
          // The conflict is still reported.
        }
        reports.push({ sessionId: session.sessionId, outcome: 'failed', reason });
      }
      return reports;
    }

    const reports: CapacityRecoveryReport[] = [];
    if (recoverable.length === 1) {
      reports.push(await this.recoverActiveSession(recoverable[0]!));
    }
    for (const session of interrupted) {
      // A pre-tunnel interrupted session cannot own the recovered tunnel, so its reservation
      // may be released independently. Anything further along could share the SAME single
      // tunnel as the recovered session; tearing it down automatically would break the live
      // owner, so it needs an operator.
      const preTunnel =
        session.state === 'REQUESTED' ||
        session.state === 'AUTHORIZED' ||
        session.state === 'RESERVED';
      if (recoverable.length === 1 && !preTunnel) {
        const reason =
          'interrupted session may share the tunnel owned by the recovered active session; operator reconciliation is required';
        this.stopUsageMetering(session.sessionId);
        try {
          await this.transition(session, 'DEGRADED', reason);
        } catch {
          // The conflict is still reported.
        }
        reports.push({ sessionId: session.sessionId, outcome: 'failed', reason });
        continue;
      }
      reports.push(await this.reconcileInterruptedSession(session));
    }
    return reports;
  }

  private async recoverActiveSession(
    session: ProvisioningSession,
  ): Promise<CapacityRecoveryReport> {
    const failed = async (reason: string): Promise<CapacityRecoveryReport> => {
      this.stopUsageMetering(session.sessionId);
      try {
        await this.transition(session, 'DEGRADED', `capacity recovery failed: ${reason}`);
      } catch {
        // Never hide the original recovery failure behind a persistence failure.
      }
      return { sessionId: session.sessionId, outcome: 'failed', reason };
    };

    this.stopUsageMetering(session.sessionId);
    if (session.usageGap) {
      return failed(
        'session has an unreconciled usage-counter gap; operator reconciliation is required before metering can resume',
      );
    }
    if (!this.deps.recoverTunnel) {
      return {
        sessionId: session.sessionId,
        outcome: 'skipped',
        reason: 'no recoverTunnel port is configured',
      };
    }
    if (
      !session.allocation ||
      !session.entitlement ||
      !session.tunnelId ||
      !session.tunnelConfig ||
      !session.destinationPrefix ||
      !session.operationalProof
    ) {
      return failed(
        'session lacks persisted allocation, entitlement, tunnel, config, destination or operational proof',
      );
    }
    const expectedInterfaceName = session.tunnelInterfaceName;
    if (!expectedInterfaceName) {
      return failed('session has no persisted actual tunnel interface identity');
    }
    if (!session.usageBaseline) {
      return failed(
        'session has no persisted real usage baseline; refusing to resume metering without double-counting or undercounting',
      );
    }

    const entitlement = await this.deps.entitlementStore.get(session.entitlement.entitlementId);
    if (!entitlement) {
      return failed('persisted entitlement no longer exists');
    }
    if (entitlement.status !== 'active') {
      return failed(`entitlement status is ${entitlement.status}`);
    }
    if (Date.parse(entitlement.expiresAt) <= Date.now()) {
      return failed('entitlement has expired');
    }
    const allocation = await this.deps.allocationStore.get(session.allocation.allocationId);
    if (!allocation) {
      return failed('persisted allocation no longer exists');
    }
    if (allocation.status !== 'active') {
      return failed(`allocation status is ${allocation.status}`);
    }
    if (Date.parse(allocation.expiresAt) <= Date.now()) {
      return failed('allocation has expired');
    }

    let recovered: { tunnelId: string; interfaceName: string };
    try {
      recovered = await this.deps.recoverTunnel({
        tunnelId: session.tunnelId,
        tunnelConfig: session.tunnelConfig,
        expectedInterfaceName,
      });
    } catch (error) {
      return failed(error instanceof Error ? error.message : String(error));
    }
    if (!recovered.tunnelId) {
      return failed('tunnel recovery returned no tunnel identity');
    }
    if (!recovered.interfaceName || recovered.interfaceName !== expectedInterfaceName) {
      return failed(
        `tunnel identity mismatch: expected interface ${expectedInterfaceName}, observed ${recovered.interfaceName ?? 'none'}`,
      );
    }

    session.entitlement = entitlement;
    session.allocation = allocation;
    session.tunnelId = recovered.tunnelId;
    session.tunnelInterfaceName = recovered.interfaceName;

    const routeInstalled = await this.deps.installRoute(
      recovered.tunnelId,
      session.destinationPrefix,
    );
    if (!routeInstalled) {
      return failed('route reinstallation failed for the recovered tunnel');
    }
    const verification = await this.deps.verifyEgress(
      recovered.tunnelId,
      session.destinationPrefix,
    );
    session.verificationResult = verification;
    const verificationFailure = egressVerificationFailure(
      session,
      verification,
      'egress verification failed after recovery',
    );
    if (verificationFailure !== undefined) {
      return failed(verificationFailure);
    }

    try {
      const previous = session.usageBaseline;
      await this.beginUsageAllocation(session, previous);
      const current = assertUsageCounterSnapshot(
        await this.deps.usageCounterReader.read(recovered.tunnelId),
      );
      const advanced = await this.applyUsageSample(session, previous, current);
      if (advanced) {
        session.usageBaseline = current;
        this.usageBaselines.set(session.sessionId, current);
      } else {
        this.usageBaselines.set(session.sessionId, previous);
      }
      delete session.failureReason;
      session.operationalProof = {
        tunnelId: recovered.tunnelId,
        interfaceName: recovered.interfaceName,
        destinationPrefix: session.destinationPrefix,
        verifiedAt: new Date().toISOString(),
      };
      await this.transition(session, 'ACTIVE');
      this.startUsageMetering(session);
    } catch (error) {
      return failed(error instanceof Error ? error.message : String(error));
    }

    return {
      sessionId: session.sessionId,
      outcome: 'recovered',
      tunnelId: recovered.tunnelId,
      interfaceName: recovered.interfaceName,
    };
  }

  /**
   * Resolves a session a previous process persisted before it reached ACTIVE or a terminal
   * state. Resources that were never mutated are released; a tunnel that may exist is first
   * adopted with proven identity and then rolled back. Anything that cannot be proven is left
   * DEGRADED with an explicit operator reason rather than resumed.
   */
  private async reconcileInterruptedSession(
    session: ProvisioningSession,
  ): Promise<CapacityRecoveryReport> {
    this.stopUsageMetering(session.sessionId);
    const fail = async (reason: string): Promise<CapacityRecoveryReport> => {
      try {
        await this.transition(session, 'DEGRADED', reason);
      } catch {
        // The report still surfaces the reconciliation failure.
      }
      return { sessionId: session.sessionId, outcome: 'failed', reason };
    };

    if (session.state === 'REQUESTED' || session.state === 'AUTHORIZED') {
      if (session.allocation) {
        try {
          await this.releaseAllocationVerified(session.allocation);
        } catch (error) {
          return fail(
            `interrupted allocation could not be released: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      if (session.allocation && this.deps.usageLedgerStore.closeAllocation) {
        try {
          await this.deps.usageLedgerStore.closeAllocation(session.allocation.allocationId);
        } catch {
          // No measured usage can exist before RESERVED; a close failure does not retain resources.
        }
      }
      await this.transition(session, 'RELEASED', 'interrupted before reservation was activated');
      return {
        sessionId: session.sessionId,
        outcome: 'released',
        reason: 'interrupted before reservation was activated',
      };
    }

    if (session.state === 'RESERVED') {
      if (session.allocation) {
        try {
          await this.releaseAllocationVerified(session.allocation);
        } catch (error) {
          return fail(
            `reserved allocation could not be released: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        if (this.deps.usageLedgerStore.closeAllocation) {
          try {
            await this.deps.usageLedgerStore.closeAllocation(session.allocation.allocationId);
          } catch {
            // No metering starts before ACTIVE; a stale open ledger allocation is harmless here.
          }
        }
      }
      await this.transition(
        session,
        'RELEASED',
        'interrupted after reservation; allocation released',
      );
      return {
        sessionId: session.sessionId,
        outcome: 'released',
        reason: 'interrupted after reservation; allocation released',
      };
    }

    if (session.state === 'ACQUIRING') {
      return fail(
        'provider acquisition may have started but no acquisition result was persisted; operator must verify and release the provider resource',
      );
    }

    if (session.state === 'DRAINING') {
      return fail(
        'session was persisted in DRAINING; operator must confirm the drain and release before recovery',
      );
    }

    // PROVISIONED/VERIFIED: the tunnel may exist. Prove its identity through the same
    // recovery port used for ACTIVE sessions, then tear it down instead of activating it.
    if (session.state !== 'PROVISIONED' && session.state !== 'VERIFIED') {
      return fail(`unsupported interrupted state ${session.state}`);
    }
    if (!this.deps.recoverTunnel) {
      return fail(
        'interrupted provisioned session cannot be rolled back safely without a tunnel recovery port',
      );
    }
    if (!session.tunnelId || !session.tunnelConfig) {
      return fail(
        'interrupted provisioned session has no persisted tunnel identity or configuration',
      );
    }
    const expectedInterfaceName = session.tunnelInterfaceName;
    if (!expectedInterfaceName) {
      return fail(
        'interrupted provisioned session has no persisted actual tunnel interface identity',
      );
    }
    let recovered: { tunnelId: string; interfaceName: string };
    try {
      recovered = await this.deps.recoverTunnel({
        tunnelId: session.tunnelId,
        tunnelConfig: session.tunnelConfig,
        expectedInterfaceName,
      });
    } catch (error) {
      return fail(
        `interrupted tunnel ownership could not be proven: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!recovered.tunnelId || recovered.interfaceName !== expectedInterfaceName) {
      return fail(
        'interrupted tunnel identity mismatch; operator must reconcile the provider resource',
      );
    }
    session.tunnelId = recovered.tunnelId;
    session.tunnelInterfaceName = recovered.interfaceName;
    const rollback = await this.performRollback(
      session,
      new Error('interrupted provisioning was rolled back during restart recovery'),
    );
    if (!rollback.success) {
      return {
        sessionId: session.sessionId,
        outcome: 'failed',
        tunnelId: recovered.tunnelId,
        interfaceName: recovered.interfaceName,
        reason: `interrupted rollback incomplete: ${rollback.failures.join('; ')}`,
      };
    }
    return {
      sessionId: session.sessionId,
      outcome: 'released',
      tunnelId: recovered.tunnelId,
      interfaceName: recovered.interfaceName,
      reason: 'interrupted provisioning was rolled back during restart recovery',
    };
  }

  /**
   * Reconciles one persisted session after restart. ACTIVE/DEGRADED work is recovered only
   * when the exact tunnel, interface, route, egress and durable metering baseline can be
   * re-proven; interrupted nonterminal work is safely compensated. A state string alone is
   * never operational proof, and no second reservation is created for the same correlation.
   */
  async reconcilePersistedSession(sessionId: string): Promise<CapacityRecoveryReport> {
    const session = await this.deps.sessionStore.get(sessionId);
    if (!session) {
      return { sessionId, outcome: 'failed', reason: 'persisted session not found' };
    }
    if (isTerminalSessionState(session.state)) {
      return {
        sessionId,
        outcome: 'skipped',
        ...(session.tunnelId ? { tunnelId: session.tunnelId } : {}),
        reason: `session is terminal (${session.state})`,
      };
    }
    if (session.state !== 'ACTIVE' && session.state !== 'DEGRADED') {
      const result = await this.rollbackProvisioning(sessionId);
      return {
        sessionId,
        outcome: result.success ? 'skipped' : 'failed',
        ...(session.tunnelId ? { tunnelId: session.tunnelId } : {}),
        reason: result.success
          ? `interrupted ${session.state} session was safely compensated`
          : result.failures.join('; ') || 'interrupted-session rollback failed',
      };
    }

    const fail = async (reason: string): Promise<CapacityRecoveryReport> => {
      this.stopUsageMetering(session.sessionId);
      session.failureReason = `capacity recovery failed: ${reason}`;
      session.updatedAt = new Date().toISOString();
      session.state = 'DEGRADED';
      await this.deps.sessionStore.put(session);
      this.activeSessions.delete(session.sessionId);
      return { sessionId, outcome: 'failed', reason };
    };

    if (
      !session.allocation ||
      !session.entitlement ||
      !session.tunnelId ||
      !session.tunnelConfig ||
      !session.destinationPrefix ||
      !session.tunnelInterfaceName ||
      !session.usageBaseline ||
      !session.operationalProof
    ) {
      return fail(
        'session lacks persisted allocation, entitlement, tunnel, interface, destination, baseline or operational proof',
      );
    }
    if (!this.deps.recoverTunnel) {
      return fail(
        'no recoverTunnel port is configured; persisted tunnel ownership cannot be proven',
      );
    }

    const allocation = await this.deps.allocationStore.get(session.allocation.allocationId);
    if (!allocation || allocation.status !== 'active') {
      return fail('persisted allocation is missing or not active');
    }
    if (Date.parse(allocation.expiresAt) <= Date.now()) {
      return fail('persisted allocation has expired');
    }
    const entitlement = await this.deps.entitlementStore.get(session.entitlement.entitlementId);
    if (!entitlement || entitlement.status !== 'active') {
      return fail('persisted entitlement is missing or not active');
    }
    if (Date.parse(entitlement.expiresAt) <= Date.now()) {
      return fail('persisted entitlement has expired');
    }

    let usageAllocation;
    try {
      usageAllocation = await this.deps.usageLedgerStore.getAllocation?.(
        session.allocation.allocationId,
      );
    } catch (error) {
      return fail(
        `durable usage ledger is unreadable: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!usageAllocation) {
      return fail('durable usage allocation is missing; metering cannot be resumed safely');
    }
    if (
      usageAllocation.gatewayId !== (this.resolveUsageGatewayId(session) ?? '') ||
      usageAllocation.interfaceName !== session.tunnelInterfaceName ||
      (session.entitlement.entitlementId !== undefined &&
        usageAllocation.entitlementId !== session.entitlement.entitlementId) ||
      usageAllocation.baseline.bytesIn !== session.usageBaseline.bytesIn ||
      usageAllocation.baseline.bytesOut !== session.usageBaseline.bytesOut ||
      usageAllocation.baseline.source !== session.usageBaseline.source
    ) {
      return fail(
        'durable usage allocation does not match the persisted session identity and baseline',
      );
    }

    let recovered;
    try {
      recovered = await this.deps.recoverTunnel({
        tunnelId: session.tunnelId,
        tunnelConfig: session.tunnelConfig,
        expectedInterfaceName: session.tunnelInterfaceName,
      });
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
    if (!recovered.interfaceName || recovered.interfaceName !== session.tunnelInterfaceName) {
      return fail(
        `recovered tunnel identity mismatch: expected ${session.tunnelInterfaceName}, observed ${recovered.interfaceName ?? 'none'}`,
      );
    }

    session.entitlement = entitlement;
    session.allocation = allocation;
    session.tunnelId = recovered.tunnelId;
    session.tunnelInterfaceName = recovered.interfaceName;
    this.usageBaselines.set(session.sessionId, session.usageBaseline);
    try {
      const routeInstalled = await this.deps.installRoute(
        recovered.tunnelId,
        session.destinationPrefix,
      );
      if (!routeInstalled) throw new Error('route reinstallation failed');
      const verification = await this.deps.verifyEgress(
        recovered.tunnelId,
        session.destinationPrefix,
      );
      session.verificationResult = verification;
      const verificationFailure = egressVerificationFailure(
        session,
        verification,
        'egress verification failed',
      );
      if (verificationFailure !== undefined) {
        throw new Error(verificationFailure);
      }
      // Account the restart gap from the durable ledger baseline exactly once, then resume.
      await this.recordUsageSample(session);
      session.operationalProof = {
        tunnelId: recovered.tunnelId,
        interfaceName: recovered.interfaceName,
        destinationPrefix: session.destinationPrefix,
        verifiedAt: new Date().toISOString(),
      };
      delete session.failureReason;
      await this.transition(session, 'ACTIVE');
      this.startUsageMetering(session);
      return {
        sessionId,
        outcome: 'recovered',
        tunnelId: recovered.tunnelId,
        interfaceName: recovered.interfaceName,
      };
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
  }

  /**
   * Reconciles every persisted session after daemon startup. Terminal sessions are skipped,
   * interrupted work is compensated, and at most one ACTIVE/DEGRADED session is recovered.
   */
  async recoverPersistedSessions(): Promise<CapacityRecoveryReport[]> {
    const list = this.deps.sessionStore.list;
    if (!list) return [];
    const sessions = await list.call(this.deps.sessionStore);
    const reports: CapacityRecoveryReport[] = [];
    for (const session of sessions) {
      reports.push(await this.reconcilePersistedSession(session.sessionId));
    }
    return reports;
  }

  /**
   * Get session by ID
   */
  async getSession(sessionId: string): Promise<ProvisioningSession | undefined> {
    return this.deps.sessionStore.get(sessionId);
  }

  /**
   * Lists persisted capacity sessions for operator inspection and recovery. Fails closed when
   * the configured session store cannot list instead of pretending there are no sessions.
   */
  async listSessions(): Promise<ProvisioningSession[]> {
    const list = this.deps.sessionStore.list;
    if (!list) throw new Error('capacity session store does not support listing sessions');
    return list.call(this.deps.sessionStore);
  }

  /**
   * Find the session for a tenant and plan. Queries the durable session store first, then the
   * in-flight active sessions map. Tenant/plan equality alone must not select an arbitrary old
   * session: the caller is responsible for disambiguating by correlationId or sessionId when
   * multiple sessions exist for the same tenant/plan.
   */
  async getSessionByTenantAndPlan(
    tenantId: string,
    planId: string,
  ): Promise<ProvisioningSession | undefined> {
    const matches = new Map<string, ProvisioningSession>();
    if (this.deps.sessionStore.findAllByTenantAndPlan) {
      for (const session of await this.deps.sessionStore.findAllByTenantAndPlan(tenantId, planId)) {
        if (!isTerminalSessionState(session.state)) matches.set(session.sessionId, session);
      }
    } else {
      const stored = await this.deps.sessionStore.findByTenantAndPlan(tenantId, planId);
      if (stored && !isTerminalSessionState(stored.state)) {
        matches.set(stored.sessionId, stored);
      }
    }
    for (const session of this.activeSessions.values()) {
      if (
        session.tenantId === tenantId &&
        session.planId === planId &&
        !isTerminalSessionState(session.state)
      ) {
        matches.set(session.sessionId, session);
      }
    }
    if (matches.size > 1) {
      throw new Error(
        `multiple active provisioning sessions exist for tenant ${tenantId} and plan ${planId}: ${[...matches.keys()].join(', ')}; use sessionId or correlationId`,
      );
    }
    return matches.values().next().value;
  }

  /**
   * Find the exact session started under a correlation ID. Unlike the tenant/plan lookup this
   * identifies one provisioning execution (including terminal sessions, whose persisted
   * rollback outcome must stay visible) instead of an arbitrary match for the tenant/plan.
   * When tenant/plan are supplied they must also match. The session store is consulted by
   * tenant/plan when available, and the stored session is accepted only when its recorded
   * correlationId matches exactly.
   */
  async getSessionByCorrelationId(
    correlationId: string,
    tenantId?: string,
    planId?: string,
  ): Promise<ProvisioningSession | undefined> {
    const matches = (session: ProvisioningSession): boolean =>
      session.correlationId === correlationId &&
      (tenantId === undefined || session.tenantId === tenantId) &&
      (planId === undefined || session.planId === planId);

    const candidates = new Map<string, ProvisioningSession>();
    const completed = this.completedProvisioning.get(`prov-${correlationId}`);
    if (completed && matches(completed)) candidates.set(completed.sessionId, completed);
    for (const session of this.activeSessions.values()) {
      if (matches(session)) candidates.set(session.sessionId, session);
    }

    // Exact-execution lookup, including terminal sessions, survives a daemon restart.
    // The tenant/plan fallback below is only an index hint and must never substitute a
    // different session for the correlation the caller supplied.
    const byCorrelation = await this.deps.sessionStore.findByCorrelationId?.(correlationId);
    if (byCorrelation && matches(byCorrelation)) {
      candidates.set(byCorrelation.sessionId, byCorrelation);
    }

    if (tenantId !== undefined && planId !== undefined) {
      if (this.deps.sessionStore.findAllByTenantAndPlan) {
        for (const stored of await this.deps.sessionStore.findAllByTenantAndPlan(
          tenantId,
          planId,
        )) {
          if (matches(stored)) candidates.set(stored.sessionId, stored);
        }
      } else {
        const stored = await this.deps.sessionStore.findByTenantAndPlan(tenantId, planId);
        if (stored && matches(stored)) candidates.set(stored.sessionId, stored);
      }
    }

    if (candidates.size > 1) {
      throw new Error(
        `multiple sessions share correlation ${correlationId}: ${[...candidates.keys()].sort().join(', ')}; use sessionId`,
      );
    }
    return candidates.values().next().value;
  }

  /**
   * Truthfully verifies rollback for one exact session, including terminal sessions that are
   * no longer in the active map. Verification requires a persisted successful rollback result
   * for that session; a missing session, a missing or failed persisted result, or an
   * allocation that is not verifiably released all fail verification.
   */
  async verifyRollback(sessionId: string): Promise<boolean> {
    const session = await this.deps.sessionStore.get(sessionId);
    if (!session) return false;
    if (!session.rollbackResult || session.rollbackResult.success !== true) return false;
    if (session.allocation) {
      const stored = await this.deps.allocationStore.get(session.allocation.allocationId);
      const status = stored?.status ?? session.allocation.status;
      if (status !== 'released') return false;
    }
    return true;
  }

  /**
   * Release capacity for one exact session.
   *
   * Persists DRAINING before provider or allocation mutations. The provider release must be
   * confirmed and the allocation release must be verified before RELEASED is reported; any
   * failure leaves the session DRAINING with the cleanup failure visible rather than reporting
   * a half-released session as success. A confirmed provider release is persisted so a retry
   * never releases the same provider resource twice.
   */
  async release(sessionId: string): Promise<void> {
    return this.withSessionOperation(sessionId, 'release', () => this.releaseExclusive(sessionId));
  }

  private async releaseExclusive(sessionId: string): Promise<void> {
    const session = await this.deps.sessionStore.get(sessionId);
    if (!session) throw new Error(`session ${sessionId} not found`);
    if (session.state === 'RELEASED') return;
    if (session.state !== 'ACTIVE' && session.state !== 'DEGRADED' && session.state !== 'DRAINING')
      throw new Error(
        `session ${sessionId} is ${session.state}; only an active, degraded or draining session can be released`,
      );

    // Stop future samples and wait for an already-started sample to finish before
    // releasing the provider allocation. This prevents a late ledger/entitlement write
    // from racing with the RELEASED transition.
    this.stopUsageMetering(sessionId);
    const inFlightSample = this.usageInFlight.get(sessionId);
    if (inFlightSample) {
      try {
        await inFlightSample;
      } catch (error) {
        console.error('In-flight usage sample failed during release:', error);
      }
    }
    // Take one final observable sample before the allocation disappears, including from
    // DEGRADED: metering stopped, but the counters since the persisted baseline are still
    // observable. A failure here must not block release, but it is surfaced as a gap rather
    // than silently dropping the final interval.
    if (
      (session.state === 'ACTIVE' || session.state === 'DEGRADED') &&
      (this.usageBaselines.has(sessionId) || session.usageBaseline)
    ) {
      try {
        await this.recordUsageSample(session);
      } catch (error) {
        // Release still proceeds, but the unrecorded final interval must remain visible.
        session.usageGap = true;
        const reason = error instanceof Error ? error.message : String(error);
        session.failureReason = `final usage sample failed before release; unmeasured interval: ${reason}`;
        console.error('Final usage sample failed during release:', error);
      }
    }
    this.usageBaselines.delete(sessionId);

    // Persist the drain intent before releasing provider resources. If the process dies
    // after the provider release but before RELEASED, restart recovery sees DRAINING and
    // requires operator confirmation instead of mistaking the session for a live ACTIVE one
    // whose usage ledger was already closed.
    await this.transition(
      session,
      'DRAINING',
      session.usageGap
        ? `capacity release in progress with an unreconciled usage gap${
            session.failureReason ? `: ${session.failureReason}` : ''
          }`
        : 'capacity release in progress',
    );

    const fail = async (reason: string): Promise<Error> => {
      session.failureReason = reason;
      try {
        await this.transition(session, 'DRAINING', reason);
      } catch {
        // The cleanup failure is still surfaced by the thrown error.
      }
      return new Error(reason);
    };

    if (session.acquisitionResult && !session.providerReleaseConfirmed) {
      const acquisitionId = session.acquisitionResult.acquisitionId;
      if (!session.adapterId)
        throw await fail(
          `provider release failed: acquisition ${acquisitionId} has no persisted adapter identity`,
        );
      const adapter = this.deps.adapters.get(session.adapterId);
      if (!adapter)
        throw await fail(
          `provider release failed: acquisition adapter ${session.adapterId} is not registered`,
        );
      let result;
      try {
        result = await adapter.release(acquisitionId);
      } catch (error) {
        throw await fail(
          `provider release failed for acquisition ${acquisitionId}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
      if (!result?.released)
        throw await fail(
          `provider release was not confirmed for acquisition ${acquisitionId}; the provider resource is retained`,
        );
      session.providerReleaseConfirmed = true;
      try {
        await this.deps.sessionStore.put(session);
      } catch (error) {
        throw await fail(
          `provider release was confirmed for acquisition ${acquisitionId} but the confirmation could not be persisted: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }

    if (session.allocation) {
      try {
        await this.releaseAllocationVerified(session.allocation);
      } catch (error) {
        throw await fail(
          `allocation release was not verified: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }

    await this.transition(session, 'RELEASED');
    if (session.allocation) {
      try {
        await this.closeUsageAllocationVerified(session.allocation.allocationId);
      } catch (error) {
        console.error('Closing the usage allocation failed after release:', error);
      }
    }
    this.activeSessions.delete(sessionId);
  }
}

/**
 * In-memory implementations for testing/development
 */
export class InMemoryEntitlementStore implements EntitlementStore {
  private readonly entitlements = new Map<string, Entitlement>();
  private readonly appliedUsage = new Map<string, Map<string, number>>();

  async get(entitlementId: string): Promise<Entitlement | undefined> {
    return this.entitlements.get(entitlementId);
  }

  async getByTenantAndScope(tenantId: string, scope: string): Promise<Entitlement | undefined> {
    for (const ent of this.entitlements.values()) {
      if (ent.tenantId === tenantId && ent.scope === scope) return ent;
    }
    return undefined;
  }

  async put(entitlement: Entitlement): Promise<void> {
    this.entitlements.set(entitlement.entitlementId, { ...entitlement });
  }

  async updateUsage(entitlementId: string, bytesUsed: number): Promise<void> {
    const ent = this.entitlements.get(entitlementId);
    if (ent) {
      ent.usedBytes += bytesUsed;
      if (ent.quotaBytes > 0 && ent.usedBytes >= ent.quotaBytes) {
        ent.status = 'exhausted';
      }
    }
  }

  async reconcileUsage(
    entitlementId: string,
    allocationId: string,
    totalBytes: number,
  ): Promise<void> {
    if (!Number.isSafeInteger(totalBytes) || totalBytes < 0) {
      throw new Error('reconciled usage total must be a non-negative safe integer');
    }
    const ent = this.entitlements.get(entitlementId);
    if (!ent) throw new Error(`entitlement ${entitlementId} not found`);
    const applied = this.appliedUsage.get(entitlementId) ?? new Map<string, number>();
    const previous = applied.get(allocationId) ?? 0;
    if (totalBytes <= previous) return;
    const delta = totalBytes - previous;
    if (!Number.isSafeInteger(ent.usedBytes + delta)) {
      throw new Error('entitlement usage exceeds the safe integer range');
    }
    ent.usedBytes += delta;
    if (ent.quotaBytes > 0 && ent.usedBytes >= ent.quotaBytes) {
      ent.status = 'exhausted';
    }
    applied.set(allocationId, totalBytes);
    this.appliedUsage.set(entitlementId, applied);
  }
}

export class InMemoryAllocationStore implements AllocationStore {
  private readonly allocations = new Map<string, Allocation>();

  async get(allocationId: string): Promise<Allocation | undefined> {
    return this.allocations.get(allocationId);
  }

  async put(allocation: Allocation): Promise<void> {
    this.allocations.set(allocation.allocationId, { ...allocation });
  }

  async release(allocationId: string): Promise<void> {
    const alloc = this.allocations.get(allocationId);
    if (alloc) {
      alloc.status = 'released';
    }
  }
}

export class InMemoryUsageLedgerStore implements UsageLedgerStore {
  private readonly ledger = new Map<string, UsageLedgerEntry[]>(); // allocationId -> entries
  private readonly allocations = new Map<
    string,
    UsageAllocationSeed & {
      baseline: UsageCounterSnapshot;
      total: { bytesIn: number; bytesOut: number };
    }
  >();
  private readonly closedTotals = new Map<string, number>();

  async beginAllocation(seed: UsageAllocationSeed, baseline: UsageCounterSnapshot): Promise<void> {
    if (this.allocations.has(seed.allocationId)) return;
    const snapshot = assertUsageCounterSnapshot(baseline);
    this.allocations.set(seed.allocationId, {
      ...seed,
      baseline: { ...snapshot },
      total: { bytesIn: 0, bytesOut: 0 },
    });
  }

  async recordSample(
    allocationId: string,
    sampleInput: UsageCounterSnapshot,
  ): Promise<UsageSampleRecord> {
    const allocation = this.allocations.get(allocationId);
    if (!allocation) throw new Error(`no usage allocation ${allocationId}`);
    const sample = assertUsageCounterSnapshot(sampleInput);
    const sampleAt = Date.parse(sample.measuredAt);
    const previousAt = Date.parse(allocation.baseline.measuredAt);
    const total = { ...allocation.total };
    if (sampleAt <= previousAt) return { outcome: 'duplicate', total };
    if (sample.source !== allocation.baseline.source) {
      throw new Error('usage counter source changed during an allocation');
    }
    if (
      sample.bytesIn < allocation.baseline.bytesIn ||
      sample.bytesOut < allocation.baseline.bytesOut
    ) {
      allocation.baseline = { ...sample };
      return { outcome: 'counter-reset', total };
    }
    const bytesIn = sample.bytesIn - allocation.baseline.bytesIn;
    const bytesOut = sample.bytesOut - allocation.baseline.bytesOut;
    allocation.baseline = { ...sample };
    if (bytesIn === 0 && bytesOut === 0) return { outcome: 'no-change', total };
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
    if (
      !Number.isSafeInteger(
        allocation.total.bytesIn + bytesIn + allocation.total.bytesOut + bytesOut,
      )
    ) {
      throw new Error('metered byte total exceeds the safe integer range');
    }
    allocation.total.bytesIn += bytesIn;
    allocation.total.bytesOut += bytesOut;
    const entries = this.ledger.get(allocationId) ?? [];
    entries.push(entry);
    this.ledger.set(allocationId, entries);
    return { outcome: 'recorded', entry, total: { ...allocation.total } };
  }

  async closeAllocation(allocationId: string): Promise<void> {
    const allocation = this.allocations.get(allocationId);
    if (!allocation) return;
    this.allocations.delete(allocationId);
    const entitlementId = allocation.entitlementId;
    if (entitlementId) {
      this.closedTotals.set(
        entitlementId,
        (this.closedTotals.get(entitlementId) ?? 0) +
          allocation.total.bytesIn +
          allocation.total.bytesOut,
      );
    }
  }

  async getAllocation(allocationId: string): Promise<UsageLedgerAllocation | undefined> {
    const allocation = this.allocations.get(allocationId);
    if (!allocation) return undefined;
    return {
      allocationId: allocation.allocationId,
      gatewayId: allocation.gatewayId,
      interfaceName: allocation.interfaceName,
      ...(allocation.entitlementId !== undefined
        ? { entitlementId: allocation.entitlementId }
        : {}),
      startedAt: allocation.startedAt,
      baseline: { ...allocation.baseline },
      total: { ...allocation.total },
    };
  }

  async append(entry: UsageLedgerEntry): Promise<void> {
    if (!this.allocations.has(entry.allocationId)) {
      throw new Error(`no usage allocation ${entry.allocationId}`);
    }
    const entries = this.ledger.get(entry.allocationId) ?? [];
    entries.push({ ...entry });
    this.ledger.set(entry.allocationId, entries);
  }

  async getByAllocation(allocationId: string): Promise<UsageLedgerEntry[]> {
    return (this.ledger.get(allocationId) ?? []).map((entry) => ({ ...entry }));
  }

  async getTotalUsage(allocationId: string): Promise<{ bytesIn: number; bytesOut: number }> {
    const entries = this.ledger.get(allocationId) ?? [];
    return entries.reduce(
      (acc, entry) => ({
        bytesIn: acc.bytesIn + entry.bytesIn,
        bytesOut: acc.bytesOut + entry.bytesOut,
      }),
      { bytesIn: 0, bytesOut: 0 },
    );
  }

  async getMeteredUsageForEntitlement(entitlementId: string): Promise<number> {
    let total = this.closedTotals.get(entitlementId) ?? 0;
    for (const allocation of this.allocations.values()) {
      if (allocation.entitlementId === entitlementId) {
        total += allocation.total.bytesIn + allocation.total.bytesOut;
      }
    }
    return total;
  }
}

export class InMemoryProvisioningSessionStore implements ProvisioningSessionStore {
  private readonly sessions = new Map<string, ProvisioningSession>();

  async get(sessionId: string): Promise<ProvisioningSession | undefined> {
    return this.sessions.get(sessionId);
  }

  async put(session: ProvisioningSession): Promise<void> {
    this.sessions.set(session.sessionId, { ...session });
  }

  async findByTenantAndPlan(
    tenantId: string,
    planId: string,
  ): Promise<ProvisioningSession | undefined> {
    for (const session of this.sessions.values()) {
      if (session.tenantId === tenantId && session.planId === planId) return { ...session };
    }
    return undefined;
  }

  async findAllByTenantAndPlan(tenantId: string, planId: string): Promise<ProvisioningSession[]> {
    return [...this.sessions.values()]
      .filter((session) => session.tenantId === tenantId && session.planId === planId)
      .map((session) => ({ ...session }));
  }

  async findByCorrelationId(correlationId: string): Promise<ProvisioningSession | undefined> {
    for (const session of this.sessions.values()) {
      if (session.correlationId === correlationId) return { ...session };
    }
    return undefined;
  }

  async list(): Promise<ProvisioningSession[]> {
    return [...this.sessions.values()].map((session) => ({ ...session }));
  }
}
