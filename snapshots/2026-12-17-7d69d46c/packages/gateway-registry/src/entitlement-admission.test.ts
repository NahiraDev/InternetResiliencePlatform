import { describe, expect, it } from 'vitest';
import type { Entitlement } from './capacity-contracts.js';
import { evaluateEntitlementAdmission } from './entitlement-admission.js';

const NOW = new Date('2026-12-11T10:00:00.000Z');
const entitlement = (over: Partial<Entitlement> = {}): Entitlement => ({
  entitlementId: 'ent-1',
  tenantId: 't-1',
  planId: 'plan-1',
  scope: 'tenant:t-1',
  quotaBytes: 1000,
  usedBytes: 100,
  expiresAt: '2026-12-12T10:00:00.000Z',
  renewal: { autoRenew: false },
  status: 'active',
  ...over,
});
const run = (e: Entitlement, locallyMeteredBytes = 0, scope = 'tenant:t-1') =>
  evaluateEntitlementAdmission(e, { scope, now: NOW, locallyMeteredBytes });

describe('evaluateEntitlementAdmission', () => {
  it('admits and reports remaining measured bytes', () => {
    expect(run(entitlement(), 250)).toEqual({ admitted: true, entitlementId: 'ent-1', remainingBytes: 650 });
  });
  it('treats a zero quota as unlimited within scope', () => {
    expect(run(entitlement({ quotaBytes: 0, usedBytes: 0 }), 5_000)).toMatchObject({
      admitted: true,
      remainingBytes: undefined,
    });
  });
  it.each([
    ['inactive', entitlement({ status: 'revoked' }), 0, 'entitlement-inactive'],
    ['expired at the boundary', entitlement({ expiresAt: NOW.toISOString() }), 0, 'entitlement-expired'],
    ['expired', entitlement({ expiresAt: '2026-12-01T00:00:00.000Z' }), 0, 'entitlement-expired'],
    ['exhausted by the issuer count', entitlement({ usedBytes: 1000 }), 0, 'entitlement-exhausted'],
    ['exhausted by local metering', entitlement(), 900, 'entitlement-exhausted'],
    ['invalid', entitlement({ quotaBytes: -1 }), 0, 'entitlement-invalid'],
    ['negative metering', entitlement(), -1, 'entitlement-invalid'],
    ['fractional metering', entitlement(), 1.5, 'entitlement-invalid'],
  ])('refuses %s', (_n, e, metered, code) => {
    expect(run(e, metered)).toMatchObject({ admitted: false, code });
  });
  it('refuses a scope that is not exactly the gateway scope', () => {
    expect(run(entitlement(), 0, 'tenant:t-1:extra')).toMatchObject({ admitted: false, code: 'entitlement-scope' });
    expect(run(entitlement({ scope: 'tenant:t-1:extra' }), 0)).toMatchObject({ code: 'entitlement-scope' });
  });
});
