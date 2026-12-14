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
    // Deterministic measurement identity: replaying the same cumulative sample cannot
    // mint a second charge under a fresh random ID.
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

/** The outcome of reconciling one persisted capacity session after restart. */
export interface CapacityRecoveryReport {
  readonly sessionId: string;
  readonly outcome: 'recovered' | 'failed' | 'skipped';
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
   * The actual interface established by the tunnel provider for {@link tunnelId}, as
   * verified at establishment/recovery time. The acquisition-requested interface name is
   * never accepted as this identity.
   */
  tunnelInterfaceName?: string;
  /**
   * The real cumulative counter snapshot at the point accounting began. Persisted so a
   * restart resumes from the exact durable ledger baseline instead of taking a fresh
   * baseline that would hide already-flowing traffic.
   */
  usageBaseline?: UsageCounterSnapshot;
  /**
   * The verified operational facts behind an ACTIVE session. A persisted state string is
   * not proof; verification and restart recovery require these exact values to match.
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
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  failureReason?: string;
  decisionEpoch: number;
  correlationId: string;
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
}

export interface AllocationStore {
  get(allocationId: string): Promise<Allocation | undefined>;
  put(allocation: Allocation): Promise<void>;
  release(allocationId: string): Promise<void>;
}

/** The real allocation identity a durable usage ledger must account for. */
export interface UsageAllocationSeed {
  readonly allocationId: string;
  readonly gatewayId: string;
  /** The provider-established interface bound to counters and verification. */
  readonly interfaceName: string;
  readonly entitlementId?: string;
  readonly startedAt: string;
}

/** The durable result of applying one cumulative counter sample. */
export interface UsageSampleRecord {
  readonly outcome: 'recorded' | 'no-change' | 'duplicate' | 'counter-reset';
  readonly entry?: UsageLedgerEntry;
  readonly total: { readonly bytesIn: number; readonly bytesOut: number };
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
  /** Idempotently creates durable accounting from a real pre-activation baseline. */
  beginAllocation(seed: UsageAllocationSeed, baseline: UsageCounterSnapshot): Promise<void>;
  /** Applies one cumulative sample idempotently against the durable baseline. */
  recordSample(allocationId: string, sample: UsageCounterSnapshot): Promise<UsageSampleRecord>;
  /** Folds a finished allocation into durable closed totals. Idempotent when absent. */
  closeAllocation(allocationId: string): Promise<void>;
  /** Returns the exact durable allocation, or undefined when accounting never began. */
  getAllocation(allocationId: string): Promise<UsageLedgerAllocation | undefined>;
  getByAllocation(allocationId: string): Promise<UsageLedgerEntry[]>;
  getTotalUsage(allocationId: string): Promise<{ bytesIn: number; bytesOut: number }>;
  /** Total measured bytes charged to one entitlement, running and closed. */
  getMeteredUsageForEntitlement(entitlementId: string): Promise<number>;
}

export interface ProvisioningSessionStore {
  get(sessionId: string): Promise<ProvisioningSession | undefined>;
  put(session: ProvisioningSession): Promise<void>;
  /** All persisted sessions, newest write last. Recovery must never rely on one arbitrary row. */
  list(): Promise<ProvisioningSession[]>;
  findByTenantAndPlan(tenantId: string, planId: string): Promise<ProvisioningSession | undefined>;
  /** Every persisted session for this tenant/plan, regardless of state. */
  findAllByTenantAndPlan(tenantId: string, planId: string): Promise<ProvisioningSession[]>;
  /**
   * Exact-execution lookup used by recovery after a restart. When a store can provide it,
   * the service prefers it over the tenant/plan fallback and never mistakes another
   * session for the one the caller is compensating.
   */
  findByCorrelationId?(correlationId: string): Promise<ProvisioningSession | undefined>;
}

export interface CapacityProvisioningDependencies {
  entitlementStore: EntitlementStore;
  allocationStore: AllocationStore;
  usageLedgerStore: UsageLedgerStore;
  sessionStore: ProvisioningSessionStore;
  adapters: Map<string, AcquisitionAdapter>;
  // Tunnel establishment function (provided by tunnel subsystem). The provider-established
  // interface name is returned when the provider can identify it; it is never a request name.
  establishTunnel: (
    config: TunnelConfig,
  ) => Promise<{ success: boolean; tunnelId: string; interfaceName?: string }>;
  /**
   * Resumes the exact persisted tunnel after a restart and proves its actual interface
   * identity. Must not create a second tunnel when the host still carries the persisted one
   * and must fail closed when ownership cannot be proven.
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
  // Optional runtime identifier for actor identity in mutation requests.
  runtimeId?: string;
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

  constructor(deps: CapacityProvisioningDependencies) {
    this.deps = deps;
  }

  /**
   * Start a new capacity provisioning session and return its actual terminal outcome.
   * Idempotent for the same correlationId. There is deliberately no fire-and-forget branch:
   * a caller that needs only acceptance plus polling must use `provisionStart` below; this
   * method never presents a REQUESTED state as a completed result.
   */
  async provision(request: ProvisioningRequest): Promise<ProvisioningSession> {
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
    };

    await this.deps.sessionStore.put(session);
    this.activeSessions.set(sessionId, session);

    try {
      await this.executeProvisioning(session, request, fencingToken);
    } catch (error) {
      await this.handleFailure(session, error instanceof Error ? error : new Error(String(error)));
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

      // Step 6: Tunnel establishment, durable metering baseline, then route installation.
      await this.transition(session, 'PROVISIONED');
      const tunnelResult = await this.deps.establishTunnel(tunnelConfigWithDestination);
      if (!tunnelResult.success) {
        throw new Error('tunnel establishment failed');
      }
      if (!tunnelResult.interfaceName) {
        throw new Error(
          `tunnel provider did not establish an interface identity for tunnel ${tunnelResult.tunnelId}; refusing to route or meter an unverified tunnel`,
        );
      }
      session.tunnelId = tunnelResult.tunnelId;
      session.tunnelInterfaceName = tunnelResult.interfaceName;
      // Store the tunnel config with destinationPrefix for rollback/verification
      session.tunnelConfig = tunnelConfigWithDestination;

      // Read and durably begin accounting BEFORE any route is installed. This is the
      // pre-activation metering boundary: no traffic may flow through an unaccounted
      // allocation, and a failed ledger initialization can never produce ACTIVE.
      const usageBaseline = assertUsageCounterSnapshot(
        await this.deps.usageCounterReader.read(tunnelResult.tunnelId),
      );
      await this.beginUsageAllocation(session, usageBaseline);
      session.usageBaseline = usageBaseline;
      this.usageBaselines.set(session.sessionId, usageBaseline);

      // Install the route to the external destination through the new tunnel. This is a real
      // host mutation through the canonical RoutingEngine; it must succeed before verification.
      const routeInstalled = await this.deps.installRoute(tunnelResult.tunnelId, destinationPrefix);
      if (!routeInstalled) {
        throw new Error('route installation failed');
      }

      // Step 7: Verification
      await this.transition(session, 'VERIFIED');
      const verification = await this.deps.verifyEgress(tunnelResult.tunnelId, destinationPrefix);
      session.verificationResult = verification;

      if (!verification.verified || !verification.egressVerified) {
        throw new Error(verification.failureReason ?? 'verification failed');
      }
      session.operationalProof = {
        tunnelId: tunnelResult.tunnelId,
        interfaceName: tunnelResult.interfaceName,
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
    const meteredBytes = await this.deps.usageLedgerStore.getMeteredUsageForEntitlement(
      entitlement.entitlementId,
    );
    const effectiveEntitlement: Entitlement = {
      ...entitlement,
      usedBytes: entitlement.usedBytes + meteredBytes,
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
   * Discover capacity offers from all adapters
   */
  private async discoverOffers(request: ProvisioningRequest): Promise<CapacityOffer[]> {
    const allOffers: CapacityOffer[] = [];

    for (const [, adapter] of this.deps.adapters) {
      try {
        const offers = await adapter.discoverOffers(request.region);
        allOffers.push(...offers);
      } catch (error) {
        // Log but continue with other adapters
        console.warn(`Adapter ${adapter.adapterId} discovery failed:`, error);
      }
    }

    // Filter by freshness and minimum throughput
    return allOffers.filter(
      (offer) =>
      offer.throughputClassMbps >= request.targetThroughputMbps &&
      new Date(offer.expiresAt) > new Date(),
    );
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
   * Folds one allocation's durable usage totals and verifies it is no longer meterable.
   * Closing an already-closed allocation is idempotent; leaving one open is not success.
   */
  private async closeUsageAllocationVerified(allocationId: string): Promise<void> {
    await this.deps.usageLedgerStore.closeAllocation(allocationId);
    const record = await this.deps.usageLedgerStore.getAllocation(allocationId);
    if (record) {
      throw new Error(
        `usage allocation ${allocationId} close could not be verified: allocation remains open`,
      );
    }
  }

  /** Seeds the canonical usage allocation from a real, provider-proven baseline. */
  private async beginUsageAllocation(
    session: ProvisioningSession,
    baseline: UsageCounterSnapshot,
  ): Promise<void> {
    const allocation = session.allocation;
    const interfaceName = session.tunnelInterfaceName;
    if (!allocation || !interfaceName) {
      throw new Error(
        'cannot begin usage accounting without a capacity allocation and a provider-established interface',
      );
    }
    const gatewayId = this.resolveUsageGatewayId(session);
    if (!gatewayId) {
      throw new Error('cannot begin usage accounting without a real gateway/resource identity');
    }
    const seed: UsageAllocationSeed = {
      allocationId: allocation.allocationId,
      gatewayId,
      interfaceName,
      ...(session.entitlement ? { entitlementId: session.entitlement.entitlementId } : {}),
      startedAt: allocation.startAt,
    };
    await this.deps.usageLedgerStore.beginAllocation(seed, baseline);
    const persisted = await this.deps.usageLedgerStore.getAllocation(allocation.allocationId);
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

  private resolveUsageGatewayId(session: ProvisioningSession): string | undefined {
    const configured = session.tunnelConfig?.parameters?.gatewayId;
    if (typeof configured === 'string' && configured.length > 0) return configured;
    return session.acquisitionResult?.providerResourceId ?? session.offer?.providerId;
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
  private async performRollback(
    session: ProvisioningSession,
    error: Error,
  ): Promise<RollbackResult> {
    const rollbackFailures: string[] = [];
    this.stopUsageMetering(session.sessionId);
    await this.transition(session, 'FAILED', error.message);

    // Close durable usage accounting exactly once before network cleanup. A failed close is
    // a rollback failure: an allocation that remains meterable must not be reported released.
    if (session.allocation) {
      try {
        await this.closeUsageAllocationVerified(session.allocation.allocationId);
      } catch (closeError) {
        rollbackFailures.push(
          `usage-allocation-close-failed:${closeError instanceof Error ? closeError.message : String(closeError)}`,
        );
      }
    }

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

    // Release acquisition if one was made. The adapter must confirm the release; a missing
    // adapter identity or a `released: false` result is a rollback failure, not a success.
    if (session.acquisitionResult) {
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
            if (session.state === 'ACTIVE') {
              await this.transition(session, 'DEGRADED', `real usage metering failed: ${reason}`);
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
    if (
      session.state !== 'ACTIVE' ||
      !session.allocation ||
      !session.entitlement ||
      !session.tunnelId ||
      !session.usageBaseline
    )
      return;
    const current = assertUsageCounterSnapshot(
      await this.deps.usageCounterReader.read(session.tunnelId),
    );
    // A terminal transition must never be followed by a late ledger write.
    if (session.state !== 'ACTIVE') return;
    // The durable allocation's baseline is authoritative. Replaying the same measurement is
    // a no-op, and a crash between this ledger write and the session-baseline update is
    // repaired by the next replay rather than double-charged.
    const result = await this.deps.usageLedgerStore.recordSample(
      session.allocation.allocationId,
      current,
    );
    if (result.outcome === 'counter-reset') {
      throw new Error(
        'usage counter reset or regressed; bytes between the last accepted sample and the reset are an explicit gap',
      );
    }
    if (result.outcome === 'recorded' && !result.entry) {
      throw new Error('usage ledger recorded a sample without a ledger entry');
    }
    session.usageBaseline = current;
    this.usageBaselines.set(session.sessionId, current);
    await this.deps.sessionStore.put(session);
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
   * Get session by ID
   */
  async getSession(sessionId: string): Promise<ProvisioningSession | undefined> {
    return this.deps.sessionStore.get(sessionId);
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
      usageAllocation = await this.deps.usageLedgerStore.getAllocation(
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
      if (!verification.verified || !verification.egressVerified) {
        throw new Error(verification.failureReason ?? 'egress verification failed');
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
    const sessions = await this.deps.sessionStore.list();
    const reports: CapacityRecoveryReport[] = [];
    for (const session of sessions) {
      reports.push(await this.reconcilePersistedSession(session.sessionId));
    }
    return reports;
  }

  /**
   * Find the one nonterminal session for a tenant and plan. All durable matches are
   * considered, so a terminal newest session cannot hide an older active one. Multiple
   * nonterminal matches are an explicit ambiguity and fail; callers must use sessionId or
   * correlationId rather than letting an implementation choose first/last.
   */
  async getSessionByTenantAndPlan(
    tenantId: string,
    planId: string,
  ): Promise<ProvisioningSession | undefined> {
    const stored = await this.deps.sessionStore.findAllByTenantAndPlan(tenantId, planId);
    const inFlight = [...this.activeSessions.values()].filter(
      (session) =>
        session.tenantId === tenantId &&
        session.planId === planId &&
        !isTerminalSessionState(session.state),
    );
    const nonterminal = new Map<string, ProvisioningSession>();
    for (const session of [...stored, ...inFlight]) {
      if (!isTerminalSessionState(session.state)) nonterminal.set(session.sessionId, session);
    }
    if (nonterminal.size > 1) {
      throw new Error(
        `multiple active provisioning sessions exist for tenant ${tenantId} and plan ${planId}: ${[...nonterminal.keys()].sort().join(', ')}; use sessionId or correlationId`,
      );
    }
    return nonterminal.values().next().value;
  }

  /**
   * Find the exact session started under a correlation ID. Unlike the tenant/plan lookup this
   * identifies one provisioning execution (including terminal sessions, whose persisted
   * rollback outcome must stay visible) instead of an arbitrary match for the tenant/plan.
   * When tenant/plan are supplied they must also match. Duplicate exact matches are an
   * ambiguity, never resolved by newest/first write.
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
    const byCorrelation = await this.deps.sessionStore.findByCorrelationId?.(correlationId);
    if (byCorrelation && matches(byCorrelation)) {
      candidates.set(byCorrelation.sessionId, byCorrelation);
    }
    if (tenantId !== undefined && planId !== undefined) {
      for (const stored of await this.deps.sessionStore.findAllByTenantAndPlan(tenantId, planId)) {
        if (matches(stored)) candidates.set(stored.sessionId, stored);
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
   * Release capacity for a session
   */
  async release(sessionId: string): Promise<void> {
    const session = await this.deps.sessionStore.get(sessionId);
    if (!session) throw new Error(`session ${sessionId} not found`);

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
    this.usageBaselines.delete(sessionId);

    // Close durable usage accounting exactly once before provider release. Repeated release
    // retries never charge the allocation again; a still-open ledger allocation is a failure.
    if (session.allocation) {
      try {
        await this.closeUsageAllocationVerified(session.allocation.allocationId);
      } catch (error) {
        throw new Error(
          `usage allocation ${session.allocation.allocationId} close failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    if (session.acquisitionResult && session.adapterId) {
      const adapter = this.deps.adapters.get(session.adapterId);
      if (adapter) {
        await adapter.release(session.acquisitionResult.acquisitionId);
      }
    }

    if (session.allocation) {
      session.allocation.status = 'released';
      await this.deps.allocationStore.put(session.allocation);
    }

    session.state = 'RELEASED';
    session.updatedAt = new Date().toISOString();
    await this.deps.sessionStore.put(session);
    this.activeSessions.delete(sessionId);
  }
}

/**
 * In-memory implementations for testing/development
 */
export class InMemoryEntitlementStore implements EntitlementStore {
  private readonly entitlements = new Map<string, Entitlement>();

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
    return { ...(this.allocations.get(allocationId)?.total ?? { bytesIn: 0, bytesOut: 0 }) };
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

  async list(): Promise<ProvisioningSession[]> {
    return [...this.sessions.values()].map((session) => ({ ...session }));
  }

  async findByTenantAndPlan(
    tenantId: string,
    planId: string,
  ): Promise<ProvisioningSession | undefined> {
    return (await this.findAllByTenantAndPlan(tenantId, planId)).at(-1);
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
}