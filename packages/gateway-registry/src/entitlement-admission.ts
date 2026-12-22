/**
 * Entitlement admission for host-held, plan-issued entitlements.
 *
 * Pure and read-only. It answers one question before any capacity is reserved or the network is
 * changed: may this tenant's entitlement carry more traffic through this gateway right now? Quota
 * is measured bytes: what the issuer recorded as used plus what this host has itself metered since.
 * Nothing here creates quota or infers usage.
 */
import { assertEntitlement, canEntitlementSatisfy, type Entitlement } from './capacity-contracts.js';

export type EntitlementRefusalCode =
  | 'entitlement-invalid'
  | 'entitlement-inactive'
  | 'entitlement-expired'
  | 'entitlement-scope'
  | 'entitlement-exhausted';

export type EntitlementAdmission =
  | { readonly admitted: true; readonly entitlementId: string; readonly remainingBytes: number | undefined }
  | {
      readonly admitted: false;
      readonly code: EntitlementRefusalCode;
      readonly reason: string;
      readonly entitlementId?: string;
    };

/** Refusal codes after which a gateway already carrying traffic must be released. */
export const ENTITLEMENT_REVOCATION_CODES: readonly EntitlementRefusalCode[] = [
  'entitlement-inactive',
  'entitlement-expired',
  'entitlement-exhausted',
];

export function evaluateEntitlementAdmission(
  entitlement: Entitlement,
  options: {
    /** The scope the gateway's capacity evidence declares; it must equal the entitlement's scope. */
    readonly scope: string;
    readonly now: Date;
    /** Bytes this host has metered against the entitlement (both directions). */
    readonly locallyMeteredBytes: number;
  },
): EntitlementAdmission {
  const entitlementId = entitlement.entitlementId;
  try {
    assertEntitlement(entitlement);
  } catch (error) {
    return {
      admitted: false,
      code: 'entitlement-invalid',
      reason: error instanceof Error ? error.message : 'entitlement is invalid',
    };
  }
  if (!Number.isSafeInteger(options.locallyMeteredBytes) || options.locallyMeteredBytes < 0)
    return {
      admitted: false,
      code: 'entitlement-invalid',
      entitlementId,
      reason: 'locally metered bytes are not a non-negative safe integer',
    };
  if (entitlement.scope !== options.scope)
    return {
      admitted: false,
      code: 'entitlement-scope',
      entitlementId,
      reason: `entitlement scope '${entitlement.scope}' does not equal the gateway's scope '${options.scope}'`,
    };
  const used = entitlement.usedBytes + options.locallyMeteredBytes;
  const verdict = canEntitlementSatisfy({ ...entitlement, usedBytes: used }, options.scope, 1, options.now);
  if (!verdict.allowed) {
    const reason = verdict.reason ?? 'entitlement refused';
    const code: EntitlementRefusalCode = reason.startsWith('entitlement status')
      ? 'entitlement-inactive'
      : reason.includes('expired')
        ? 'entitlement-expired'
        : reason.startsWith('quota')
          ? 'entitlement-exhausted'
          : 'entitlement-scope';
    return { admitted: false, code, entitlementId, reason };
  }
  return {
    admitted: true,
    entitlementId,
    remainingBytes: entitlement.quotaBytes > 0 ? entitlement.quotaBytes - used : undefined,
  };
}
