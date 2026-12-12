/**
 * Host-held tenant entitlement.
 *
 * The plan owner issues the entitlement (tenant, plan, scope, byte quota, expiry, status); this
 * host never creates or raises one. The gateway selection plane re-reads the file for every
 * decision, so a revocation or renewal takes effect without a restart. A missing, unreadable,
 * wrongly owned or malformed file is a refusal that names the problem.
 *
 * File shape: `{ "schemaVersion": 1, "gateways": { "<gatewayId>": <Entitlement> } }`
 * `usedBytes` is the issuer's own account; the bytes this host has measured are added to it.
 */
import { isAbsolute } from 'node:path';
import type { Entitlement } from '@irp/gateway-registry';
import type { GatewayEntitlementEvidence } from '@irp/resilience-runtime';
import { readHostHeldJson, type CapacityEvidenceFileIo } from './linux-capacity-evidence.js';

export const ENTITLEMENT_SCHEMA_VERSION = 1;

function describeProblem(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return 'is not an object';
  const e = value as Record<string, unknown>;
  for (const field of ['entitlementId', 'tenantId', 'planId', 'scope', 'expiresAt'] as const)
    if (typeof e[field] !== 'string') return `${field} must be a string`;
  for (const field of ['quotaBytes', 'usedBytes'] as const)
    if (typeof e[field] !== 'number' || !Number.isSafeInteger(e[field])) return `${field} must be a safe integer`;
  if (!['active', 'exhausted', 'expired', 'revoked'].includes(e.status as string))
    return 'status must be active, exhausted, expired or revoked';
  const renewal = e.renewal as { autoRenew?: unknown } | undefined;
  if (typeof renewal !== 'object' || renewal === null || typeof renewal.autoRenew !== 'boolean')
    return 'renewal.autoRenew must be a boolean';
  return undefined;
}

export function createFileEntitlementSource(
  path: string,
  io?: CapacityEvidenceFileIo,
): (gatewayId: string) => GatewayEntitlementEvidence {
  if (!isAbsolute(path)) throw new Error('the entitlement file path must be absolute');
  return (gatewayId) => {
    const unavailable = (reason: string): GatewayEntitlementEvidence => ({
      unavailable: `entitlement file ${path}: ${reason}`,
    });
    const read = readHostHeldJson(path, io);
    if ('unavailable' in read) return { unavailable: `entitlement file ${read.unavailable}` };
    const root = read.document as { schemaVersion?: unknown; gateways?: unknown } | null;
    if (!root || root.schemaVersion !== ENTITLEMENT_SCHEMA_VERSION)
      return unavailable(`must have schemaVersion ${String(ENTITLEMENT_SCHEMA_VERSION)}`);
    const gateways = root.gateways;
    if (typeof gateways !== 'object' || gateways === null || Array.isArray(gateways))
      return unavailable('has no gateways object');
    if (!Object.prototype.hasOwnProperty.call(gateways, gatewayId))
      return unavailable(`has no entitlement for gateway ${gatewayId}`);
    const entry = (gateways as Record<string, unknown>)[gatewayId];
    const problem = describeProblem(entry);
    if (problem) return unavailable(`entitlement for gateway ${gatewayId} ${problem}`);
    return { entitlement: entry as Entitlement };
  };
}
