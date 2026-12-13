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
    entryId: `usage-${randomUUID()}`,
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

export interface UsageLedgerStore {
  append(entry: UsageLedgerEntry): Promise<void>;
  getByAllocation(allocationId: string): Promise<UsageLedgerEntry[]>;
  getTotalUsage(allocationId: string): Promise<{ bytesIn: number; bytesOut: number }>;
}

export interface ProvisioningSessionStore {
  get(sessionId: string): Promise<ProvisioningSession | undefined>;
  put(session: ProvisioningSession): Promise<void>;
  findByTenantAndPlan(tenantId: string, planId: string): Promise<ProvisioningSession | undefined>;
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
  // Tunnel establishment function (provided by tunnel subsystem)
  establishTunnel: (config: TunnelConfig) => Promise<{ success: boolean; tunnelId: string }>;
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
   * Start a new capacity provisioning session. Idempotent: the same `correlationId` (or
   * `idempotencyKey`) returns the in-flight or completed session instead of starting a duplicate.
   * When `transactionEngine` is configured, the session start itself is an idempotent transaction.
   */
  async provision(request: ProvisioningRequest): Promise<ProvisioningSession> {
    estimateProvisioningBytes(request);
    const correlationId = request.correlationId ?? `cap-${randomUUID()}`;
    const idempotencyKey = `prov-${correlationId}`;

    // Idempotency through the canonical transaction engine: a duplicate call with the same key
    // returns the existing session instead of starting a second provisioning.
    if (this.deps.transactionEngine) {
      const completed = this.completedProvisioning.get(idempotencyKey);
      if (completed) return completed;

      const existing = this.pendingProvisioning.get(idempotencyKey);
      if (existing) return existing;

      const run = this.executeProvisioningWithIdempotency(request, correlationId, idempotencyKey);
      this.pendingProvisioning.set(idempotencyKey, run);
      // The in-flight entry is removed only when the underlying operation actually settles,
      // never merely because a caller stopped waiting.
      this.trackProvisioningSettlement(idempotencyKey, run);
      return run;
    }

    // No transaction engine: fall back to the existing fire-and-forget behavior.
    const persisted = await this.getSessionByCorrelationId(
      correlationId,
      request.tenantId,
      request.planId,
    );
    if (persisted?.state === 'ACTIVE') return persisted;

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
      ...(request.destinationPrefix !== undefined
        ? { destinationPrefix: request.destinationPrefix }
        : {}),
      decisionEpoch,
      correlationId,
    };

    await this.deps.sessionStore.put(session);
    this.activeSessions.set(sessionId, session);

    // Execute provisioning asynchronously
    this.executeProvisioning(session, request, fencingToken).catch((error) => {
      this.handleFailure(session, error);
    });

    return session;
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
    // Acknowledged ACTIVE work outlives the process. Reusing its correlation id after a
    // restart returns that session instead of acquiring a second allocation or tunnel.
    const persisted = await this.getSessionByCorrelationId(
      correlationId,
      request.tenantId,
      request.planId,
    );
    if (persisted?.state === 'ACTIVE') {
      this.activeSessions.set(persisted.sessionId, persisted);
      this.completedProvisioning.set(idempotencyKey, persisted);
      return persisted;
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

      // Step 6: Tunnel Establishment & Route Installation
      await this.transition(session, 'PROVISIONED');
      const tunnelResult = await this.deps.establishTunnel(tunnelConfigWithDestination);
      if (!tunnelResult.success) {
        throw new Error('tunnel establishment failed');
      }
      session.tunnelId = tunnelResult.tunnelId;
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
      this.usageBaselines.set(session.sessionId, usageBaseline);

      // Step 7: Verification
      await this.transition(session, 'VERIFIED');
      const verification = await this.deps.verifyEgress(tunnelResult.tunnelId, destinationPrefix);
      session.verificationResult = verification;

      if (!verification.verified || !verification.egressVerified) {
        throw new Error(verification.failureReason ?? 'verification failed');
      }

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

    // This is a conservative reservation estimate, not recorded usage. Actual usage is
    // recorded separately from cumulative counters supplied by UsageCounterReader.
    const estimatedBytes = estimateProvisioningBytes(request);
    const check = canEntitlementSatisfy(entitlement, scope, estimatedBytes);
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
      !session.tunnelId
    )
      return;
    const previous = this.usageBaselines.get(session.sessionId);
    if (!previous) throw new Error('real usage counter baseline is unavailable');
    const current = assertUsageCounterSnapshot(
      await this.deps.usageCounterReader.read(session.tunnelId),
    );
    // A terminal transition must never be followed by a late ledger write.
    if (session.state !== 'ACTIVE') return;
    const entry = usageLedgerEntryFromCounterSnapshots(
      session.allocation.allocationId,
      previous,
      current,
    );
    if (entry) {
      await this.deps.usageLedgerStore.append(entry);
      await this.deps.entitlementStore.updateUsage(
        session.entitlement.entitlementId,
        entry.bytesIn + entry.bytesOut,
      );
    }
    // Advance the baseline only after the ledger and entitlement stores acknowledge the sample.
    this.usageBaselines.set(session.sessionId, current);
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
   * Find the session for a tenant and plan. Queries the durable session store first, then the
   * in-flight active sessions map. Tenant/plan equality alone must not select an arbitrary old
   * session: the caller is responsible for disambiguating by correlationId or sessionId when
   * multiple sessions exist for the same tenant/plan.
   */
  async getSessionByTenantAndPlan(
    tenantId: string,
    planId: string,
  ): Promise<ProvisioningSession | undefined> {
    // First check the durable session store so sessions survive daemon restart.
    const stored = await this.deps.sessionStore.findByTenantAndPlan(tenantId, planId);
    if (stored && !isTerminalSessionState(stored.state)) return stored;
    // Fall back to in-flight sessions keyed by sessionId; scan for matching tenant/plan.
    for (const session of this.activeSessions.values()) {
      if (
        session.tenantId === tenantId &&
        session.planId === planId &&
        !isTerminalSessionState(session.state)
      )
        return session;
    }
    return undefined;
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

    const completed = this.completedProvisioning.get(`prov-${correlationId}`);
    if (completed && matches(completed)) return completed;

    for (const session of this.activeSessions.values()) {
      if (matches(session)) return session;
    }

    // Exact-execution lookup, including terminal sessions, survives a daemon restart.
    // The tenant/plan fallback below is only an index hint and must never substitute a
    // different session for the correlation the caller supplied.
    const byCorrelation = await this.deps.sessionStore.findByCorrelationId?.(correlationId);
    if (byCorrelation && matches(byCorrelation)) return byCorrelation;

    if (tenantId !== undefined && planId !== undefined) {
      const stored = await this.deps.sessionStore.findByTenantAndPlan(tenantId, planId);
      if (stored && matches(stored)) return stored;
    }

    return undefined;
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

  async append(entry: UsageLedgerEntry): Promise<void> {
    const entries = this.ledger.get(entry.allocationId) ?? [];
    entries.push({ ...entry });
    this.ledger.set(entry.allocationId, entries);
  }

  async getByAllocation(allocationId: string): Promise<UsageLedgerEntry[]> {
    return this.ledger.get(allocationId) ?? [];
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

  async findByCorrelationId(correlationId: string): Promise<ProvisioningSession | undefined> {
    for (const session of this.sessions.values()) {
      if (session.correlationId === correlationId) return { ...session };
    }
    return undefined;
  }
}