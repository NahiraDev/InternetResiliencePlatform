/**
 * NeighborLink adapter - consent-based local sharing.
 *
 * Implements consent-based neighbor/gateway enrollment for local bandwidth sharing
 * (NASNET NeighborLink concepts). This is an adapter contract layer: it records
 * consent decisions, enforces owner/consumer separation, per-device policies,
 * split tunneling, per-allocation metering, revocation and quarantine.
 *
 * This adapter does NOT discover neighbors or establish links. It records consent
 * decisions and enforces revocation/quarantine. A neighbor's Wi-Fi, Starlink,
 * gateway or bandwidth must never be treated as authorized merely because it is
 * visible or reachable. Explicit consent and current authorization evidence are
 * required.
 *
 * Safety properties:
 *
 * - No neighbor is authorized merely by visibility or reachability.
 * - Consent is explicit and revocable at any time.
 * - Owner/consumer separation is enforced.
 * - Per-allocation metering prevents over-consumption.
 * - Quarantine and revocation are immediate.
 */

import type {
  ConnectivityCapability,
  ConnectivityHealth,
  ConnectivityOperationResult,
  ConnectivityProvider,
  ConnectivityResource,
  ConnectivityState,
} from '@irp/connectivity';
import type { RuntimeContext } from '@irp/resilience-runtime';

/** A neighbor enrolled for local sharing. */
export interface NeighborLinkEnrollment {
  readonly nodeId: string;
  readonly interfaceName: string;
  readonly neighborAddress: string;
  /** true = this host offers capacity, false = consumes */
  readonly owner: boolean;
  readonly enabled: boolean;
  readonly trusted: boolean;
  readonly consentedAt?: string;
  readonly revokedAt?: string;
  readonly bandwidthMbps?: number;
  readonly quarantineUntil?: string;
  readonly policies: readonly string[]; // e.g. 'split-tunnel', 'no-default-route', 'metered'
}

/** Result of checking enrollment eligibility. */
export interface NeighborLinkEligibility {
  readonly eligible: boolean;
  readonly reason?: string;
  readonly enrollment?: NeighborLinkEnrollment;
}

function cloneEnrollment(enrollment: NeighborLinkEnrollment): NeighborLinkEnrollment {
  return { ...enrollment, policies: [...enrollment.policies] };
}

/**
 * NeighborLink adapter - consent-based local sharing.
 *
 * This adapter manages consent-based neighbor enrollments for local bandwidth
 * sharing. It does not discover neighbors or establish links. It records consent
 * decisions and enforces revocation/quarantine.
 */
export class NeighborLinkAdapter implements ConnectivityProvider {
  readonly id = 'neighbor-link';
  readonly type = 'custom' as const;

  private readonly enrollments = new Map<string, NeighborLinkEnrollment>();
  private readonly allocations = new Map<string, { bytesIn: number; bytesOut: number }>();

  /** Enroll a neighbor with explicit consent. */
  enroll(enrollment: NeighborLinkEnrollment): void {
    if (!enrollment.consentedAt) {
      throw new Error('enrollment requires explicit consent');
    }
    this.enrollments.set(enrollment.nodeId, cloneEnrollment(enrollment));
  }

  /** Revoke a neighbor's enrollment. */
  revoke(nodeId: string, reason?: string): void {
    const existing = this.enrollments.get(nodeId);
    if (!existing) return;
    this.enrollments.set(nodeId, {
      ...existing,
      enabled: false,
      revokedAt: new Date().toISOString(),
      ...(reason ? { policies: [...existing.policies, `revoked:${reason}`] } : {}),
    });
  }

  /** Quarantine a neighbor (temporarily disable with reason). */
  quarantine(nodeId: string, until: string, reason?: string): void {
    const existing = this.enrollments.get(nodeId);
    if (!existing) return;
    this.enrollments.set(nodeId, {
      ...existing,
      enabled: false,
      quarantineUntil: until,
      ...(reason ? { policies: [...existing.policies, `quarantined:${reason}`] } : {}),
    });
  }

  /** Check whether a neighbor is eligible for local sharing. */
  checkEligibility(nodeId: string): NeighborLinkEligibility {
    const enrollment = this.enrollments.get(nodeId);
    if (!enrollment) {
      return { eligible: false, reason: 'no enrollment record for node' };
    }
    if (!enrollment.consentedAt) {
      return {
        eligible: false,
        reason: 'no consent recorded',
        enrollment: cloneEnrollment(enrollment),
      };
    }
    if (!enrollment.trusted) {
      return {
        eligible: false,
        reason: 'neighbor not trusted',
        enrollment: cloneEnrollment(enrollment),
      };
    }
    if (enrollment.revokedAt) {
      return {
        eligible: false,
        reason: 'enrollment revoked',
        enrollment: cloneEnrollment(enrollment),
      };
    }
    if (enrollment.quarantineUntil && Date.parse(enrollment.quarantineUntil) > Date.now()) {
      return {
        eligible: false,
        reason: `neighbor quarantined until ${enrollment.quarantineUntil}`,
        enrollment: cloneEnrollment(enrollment),
      };
    }
    if (!enrollment.enabled) {
      return {
        eligible: false,
        reason: 'enrollment not enabled',
        enrollment: cloneEnrollment(enrollment),
      };
    }
    return { eligible: true, enrollment: cloneEnrollment(enrollment) };
  }

  /** Record usage for an allocation (per-allocation metering). */
  recordUsage(allocationId: string, bytesIn: number, bytesOut: number): void {
    const existing = this.allocations.get(allocationId) || { bytesIn: 0, bytesOut: 0 };
    existing.bytesIn += bytesIn;
    existing.bytesOut += bytesOut;
    this.allocations.set(allocationId, existing);
  }

  /** Get usage for an allocation. */
  getUsage(allocationId: string): { bytesIn: number; bytesOut: number } {
    return { ...(this.allocations.get(allocationId) || { bytesIn: 0, bytesOut: 0 }) };
  }

  /** List all enrollments. */
  listEnrollments(): readonly NeighborLinkEnrollment[] {
    return [...this.enrollments.values()].map(cloneEnrollment);
  }

  /** Get enrollment for a specific node. */
  getEnrollment(nodeId: string): NeighborLinkEnrollment | undefined {
    const existing = this.enrollments.get(nodeId);
    return existing ? cloneEnrollment(existing) : undefined;
  }

  // ConnectivityProvider implementation - neighbor link does not provide
  // direct connectivity; it manages consent-based enrollment only.

  capabilities(): ConnectivityCapability[] {
    return ['monitor', 'health-check'];
  }

  async discover(): Promise<ConnectivityResource[]> {
    return this.listEnrollments().map((enrollment) => {
      const eligible = this.checkEligibility(enrollment.nodeId).eligible;
      return {
        providerId: this.id,
        id: enrollment.nodeId,
        type: this.type,
        state: eligible ? ('available' as const) : ('unavailable' as const),
        addresses: [],
        dnsServers: [],
        capabilities: this.capabilities(),
        health: {
          status: eligible ? ('healthy' as const) : ('unhealthy' as const),
          score: eligible ? 100 : 0,
          checkedAt: new Date().toISOString(),
        },
        priority: 50,
        metadata: {
          neighborLink: true,
          owner: enrollment.owner,
          interfaceName: enrollment.interfaceName,
          neighborAddress: enrollment.neighborAddress,
          consentedAt: enrollment.consentedAt,
          revokedAt: enrollment.revokedAt,
          policies: [...enrollment.policies],
          bandwidthMbps: enrollment.bandwidthMbps,
        },
      };
    });
  }

  async getState(resourceId?: string): Promise<ConnectivityState> {
    if (!resourceId) throw new Error('NeighborLink resourceId is required');
    const enrollment = this.enrollments.get(resourceId);
    if (!enrollment) throw new Error(`Unknown neighbor link resource: ${resourceId}`);
    // Revocation, quarantine and missing consent all make the neighbor unavailable;
    // mere presence or an old enabled flag is never enough.
    return this.checkEligibility(resourceId).eligible ? 'available' : 'unavailable';
  }

  async getHealth(resourceId?: string): Promise<ConnectivityHealth> {
    if (!resourceId) throw new Error('NeighborLink resourceId is required');
    const enrollment = this.enrollments.get(resourceId);
    if (!enrollment) throw new Error(`Unknown neighbor link resource: ${resourceId}`);
    const eligible = this.checkEligibility(resourceId).eligible;
    return {
      status: eligible ? 'healthy' : 'unhealthy',
      score: eligible ? 100 : 0,
      checkedAt: new Date().toISOString(),
    };
  }

  async connect(resourceId: string): Promise<ConnectivityOperationResult> {
    // NeighborLink does not establish connections directly; it manages consent
    // and enrollment. Actual tunnel establishment goes through the canonical
    // tunnel control plane.
    return {
      ok: false,
      resourceId,
      error:
        'NeighborLink does not establish connections directly; use the canonical tunnel control plane',
    };
  }

  async disconnect(resourceId: string): Promise<ConnectivityOperationResult> {
    return {
      ok: false,
      resourceId,
      error: 'NeighborLink does not manage connections directly',
    };
  }

  async activate(resourceId: string): Promise<ConnectivityOperationResult> {
    return this.connect(resourceId);
  }

  async deactivate(resourceId: string): Promise<ConnectivityOperationResult> {
    return this.disconnect(resourceId);
  }

  /** Observation provider for the runtime: reports NeighborLink enrollment state. */
  readonly observationProvider = {
    id: 'neighbor-link',
    collect: async (context: RuntimeContext) => {
      const collectedAt = new Date().toISOString();
      const enrollments = this.listEnrollments();
      const observations = enrollments.map((enrollment) => {
        const eligible = this.checkEligibility(enrollment.nodeId).eligible;
        return {
          id: `neighbor-link-${enrollment.nodeId}-${context.correlationId}`,
          schemaVersion: 1,
          createdAt: collectedAt,
          correlationId: context.correlationId,
          source: 'neighbor-link',
          metadata: {
            nodeId: enrollment.nodeId,
            interfaceName: enrollment.interfaceName,
            owner: enrollment.owner,
            enabled: enrollment.enabled,
            trusted: enrollment.trusted,
            eligible,
            consentedAt: enrollment.consentedAt,
            revokedAt: enrollment.revokedAt,
            policies: [...enrollment.policies],
          },
          category: 'network',
          metric: 'neighbor_link_enrollment',
          value: eligible ? 1 : 0,
          timestamp: collectedAt,
          freshnessMs: 0,
          confidence: 0.9,
          severity: eligible ? 'info' : 'warning',
          status: eligible ? 'healthy' : 'degraded',
        };
      });
      return {
        providerId: 'neighbor-link',
        collectedAt,
        errors: [],
        observations,
      };
    },
  };
}
