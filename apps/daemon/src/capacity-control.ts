/**
 * Safe operator-facing projection of a capacity-provisioning session.
 *
 * The control socket is owner-only, but it is still an interface boundary: raw tunnel
 * configuration, credential references and fencing tokens stay inside the canonical service.
 * This projection carries the identity, lifecycle state, usage-gap/rollback evidence and
 * identifiers an operator needs without exposing secret-bearing records.
 */

import type { ProvisioningSession } from '@irp/resilience-runtime';

export interface CapacitySessionSummary {
  readonly sessionId: string;
  readonly tenantId: string;
  readonly planId: string;
  readonly state: ProvisioningSession['state'];
  readonly correlationId: string;
  readonly decisionEpoch: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly completedAt?: string;
  readonly failureReason?: string;
  readonly destinationPrefix: string | null;
  readonly adapterId: string | null;
  readonly usageGap: boolean;
  readonly providerReleaseConfirmed: boolean;
  readonly offer: {
    readonly offerId: string;
    readonly providerId: string;
    readonly region: string;
    readonly model: string;
    readonly protocols: readonly string[];
    readonly throughputClassMbps: number;
    readonly quotaBytes: number;
    readonly expiresAt: string;
    readonly termsRef: string;
    readonly trust: number;
    readonly failureDomain: string;
    readonly entitlementScope: string;
  } | null;
  readonly entitlement: {
    readonly entitlementId: string;
    readonly status: string;
    readonly scope: string;
    readonly quotaBytes: number;
    readonly usedBytes: number;
    readonly expiresAt: string;
  } | null;
  readonly allocation: {
    readonly allocationId: string;
    readonly offerId: string;
    readonly entitlementId: string;
    readonly status: string;
    readonly reservedThroughputMbps: number;
    readonly reservedBytes: number;
    readonly startAt: string;
    readonly expiresAt: string;
    readonly decisionEpoch: number;
  } | null;
  readonly acquisition: {
    readonly acquisitionId: string;
    readonly providerResourceId: string;
    readonly acquiredAt: string;
  } | null;
  readonly tunnel: {
    readonly tunnelId: string;
    readonly interfaceName: string | null;
  } | null;
  readonly verification: {
    readonly verified: boolean;
    readonly egressVerified: boolean;
    readonly verifiedAt: string;
    readonly measuredThroughputMbps?: number;
    readonly latencyMs?: number;
    readonly failureReason?: string;
  } | null;
  readonly rollbackResult: {
    readonly success: boolean;
    readonly failures: readonly string[];
  } | null;
}

export const summarizeCapacitySession = (session: ProvisioningSession): CapacitySessionSummary => ({
  sessionId: session.sessionId,
  tenantId: session.tenantId,
  planId: session.planId,
  state: session.state,
  correlationId: session.correlationId,
  decisionEpoch: session.decisionEpoch,
  createdAt: session.createdAt,
  updatedAt: session.updatedAt,
  ...(session.completedAt !== undefined ? { completedAt: session.completedAt } : {}),
  ...(session.failureReason !== undefined ? { failureReason: session.failureReason } : {}),
  destinationPrefix: session.destinationPrefix ?? null,
  adapterId: session.adapterId ?? null,
  usageGap: session.usageGap === true,
  providerReleaseConfirmed: session.providerReleaseConfirmed === true,
  offer: session.offer
    ? {
        offerId: session.offer.offerId,
        providerId: session.offer.providerId,
        region: session.offer.region,
        model: session.offer.model,
        protocols: [...session.offer.protocols],
        throughputClassMbps: session.offer.throughputClassMbps,
        quotaBytes: session.offer.quotaBytes,
        expiresAt: session.offer.expiresAt,
        termsRef: session.offer.termsRef,
        trust: session.offer.trust,
        failureDomain: session.offer.failureDomain,
        entitlementScope: session.offer.entitlementScope,
      }
    : null,
  entitlement: session.entitlement
    ? {
        entitlementId: session.entitlement.entitlementId,
        status: session.entitlement.status,
        scope: session.entitlement.scope,
        quotaBytes: session.entitlement.quotaBytes,
        usedBytes: session.entitlement.usedBytes,
        expiresAt: session.entitlement.expiresAt,
      }
    : null,
  allocation: session.allocation
    ? {
        allocationId: session.allocation.allocationId,
        offerId: session.allocation.offerId,
        entitlementId: session.allocation.entitlementId,
        status: session.allocation.status,
        reservedThroughputMbps: session.allocation.reservedThroughputMbps,
        reservedBytes: session.allocation.reservedBytes,
        startAt: session.allocation.startAt,
        expiresAt: session.allocation.expiresAt,
        decisionEpoch: session.allocation.decisionEpoch,
      }
    : null,
  acquisition: session.acquisitionResult
    ? {
        acquisitionId: session.acquisitionResult.acquisitionId,
        providerResourceId: session.acquisitionResult.providerResourceId,
        acquiredAt: session.acquisitionResult.acquiredAt,
      }
    : null,
  tunnel: session.tunnelId
    ? {
        tunnelId: session.tunnelId,
        interfaceName: session.tunnelInterfaceName ?? null,
      }
    : null,
  verification: session.verificationResult
    ? {
        verified: session.verificationResult.verified,
        egressVerified: session.verificationResult.egressVerified,
        verifiedAt: session.verificationResult.verifiedAt,
        ...(session.verificationResult.measuredThroughputMbps !== undefined
          ? { measuredThroughputMbps: session.verificationResult.measuredThroughputMbps }
          : {}),
        ...(session.verificationResult.latencyMs !== undefined
          ? { latencyMs: session.verificationResult.latencyMs }
          : {}),
        ...(session.verificationResult.failureReason !== undefined
          ? { failureReason: session.verificationResult.failureReason }
          : {}),
      }
    : null,
  rollbackResult: session.rollbackResult
    ? {
        success: session.rollbackResult.success,
        failures: [...session.rollbackResult.failures],
      }
    : null,
});
