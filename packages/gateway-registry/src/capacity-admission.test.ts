import { describe, expect, it } from 'vitest';
import {
  evaluateGatewayCapacityAdmission,
  InMemoryGatewayFleetManager,
  InMemoryGatewayRegistry,
  type GatewayMetadata,
  type GatewayServiceCapacityProfile,
} from './index.js';

const NOW = new Date('2026-12-11T10:00:00.000Z');
const at = (offsetMs: number) => new Date(NOW.getTime() + offsetMs).toISOString();

const profile = (
  overrides: Partial<GatewayServiceCapacityProfile> = {},
): GatewayServiceCapacityProfile => ({
  region: 'eu-central-1',
  throughputClassMbps: 50,
  quotaBytes: 5 * 1024 ** 3,
  termsRef: 'partner-terms:contract-1',
  trustScore: 0.9,
  failureDomain: 'fd-1',
  entitlementScope: 'bandwidth.mbps.50',
  evidenceRef: 'provider-report:1',
  evidenceSource: 'provider-reported',
  validatedAt: at(-30_000),
  expiresAt: at(3_600_000),
  ...overrides,
});

const gateway = (overrides: Partial<GatewayMetadata> = {}): GatewayMetadata => ({
  id: 'gw-1',
  name: 'gw-1',
  providerId: 'partner',
  endpoint: { host: 'gw1.invalid', port: 51820, family: 'ipv4' },
  ownership: { ownerId: 'partner', managedBy: 'provider' },
  capabilities: {
    tunnelProtocols: ['wireguard'],
    addressFamilies: ['ipv4'],
    transports: ['udp'],
    features: [],
  },
  tunnel: { protocol: 'wireguard', credentialRef: 'irp-wg-gw-1', routingMode: 'splitTunnel' },
  serviceCapacity: profile(),
  lifecycle: 'active',
  trust: 'trusted',
  tags: [],
  createdAt: NOW.toISOString(),
  updatedAt: NOW.toISOString(),
  ...overrides,
});

/** Enrolls a valid gateway; a test may then evaluate an altered copy the registry would refuse. */
const fleet = (limit = 1) => {
  const registry = new InMemoryGatewayRegistry();
  const manager = new InMemoryGatewayFleetManager(registry);
  manager.register(gateway(), {
    requestedBy: 'test',
    source: 'provider',
    requestedAt: NOW.toISOString(),
    configurationVersion: '1',
  });
  manager.setCapacityLimit('gw-1', limit);
  return manager;
};

const evaluate = (g: GatewayMetadata, manager = fleet(), extra = {}) =>
  evaluateGatewayCapacityAdmission(g, { now: NOW, fleetManager: manager, ...extra });

describe('gateway capacity admission', () => {
  it('admits an active, trusted gateway with fresh evidence, a credential reference and headroom', () => {
    const result = evaluate(gateway());
    expect(result.admitted).toBe(true);
    if (result.admitted) {
      expect(result.offer).toMatchObject({
        throughputClassMbps: 50,
        providerId: 'partner',
        region: 'eu-central-1',
        providerMetadata: { gatewayId: 'gw-1' },
      });
    }
  });

  it.each([
    ['no evidence', { serviceCapacity: undefined }, 'no-capacity-evidence'],
    [
      'no credential reference',
      { tunnel: { protocol: 'wireguard', credentialRef: ' ', routingMode: 'splitTunnel' } },
      'no-tunnel-credential',
    ],
    ['no tunnel at all', { tunnel: undefined }, 'no-tunnel-credential'],
    ['no provider', { providerId: undefined }, 'no-provider'],
    ['pending trust', { trust: 'pending' }, 'not-trusted'],
    ['untrusted', { trust: 'untrusted' }, 'not-trusted'],
    ['disabled lifecycle', { lifecycle: 'disabled' }, 'not-active'],
    [
      'stale evidence',
      { serviceCapacity: profile({ validatedAt: at(-10 * 60_000) }) },
      'evidence-stale',
    ],
    [
      'expired evidence',
      { serviceCapacity: profile({ validatedAt: at(-120_000), expiresAt: at(-1_000) }) },
      'evidence-expired',
    ],
    [
      'evidence from the future',
      { serviceCapacity: profile({ validatedAt: at(120_000) }) },
      'evidence-invalid',
    ],
  ] as const)('refuses %s', (_name, overrides, code) => {
    const g = gateway(overrides as Partial<GatewayMetadata>);
    const result = evaluate(g);
    expect(result).toMatchObject({ admitted: false, code });
    if (!result.admitted) expect(result.reason.length).toBeGreaterThan(10);
  });

  it('refuses when the fleet has no headroom, and counts only units the caller does not hold', () => {
    const g = gateway();
    const manager = fleet(1);
    manager.reserveCapacity(g.id, 1);
    expect(evaluate(g, manager)).toMatchObject({ admitted: false, code: 'no-headroom' });
    // The host's own reservation must not make its own established gateway look full.
    expect(evaluate(g, manager, { ownReservedUnits: 1 }).admitted).toBe(true);
  });

  it('refuses a gateway that is not enrolled in the fleet or is under maintenance', () => {
    const g = gateway();
    const other = new InMemoryGatewayFleetManager(new InMemoryGatewayRegistry());
    expect(evaluateGatewayCapacityAdmission(g, { now: NOW, fleetManager: other })).toMatchObject({
      admitted: false,
      code: 'not-in-fleet',
    });
    const manager = fleet();
    manager.scheduleMaintenance('gw-1', {
      startsAt: at(-60_000),
      endsAt: at(60_000),
      reason: 'provider maintenance',
    });
    expect(evaluate(g, manager)).toMatchObject({ admitted: false, code: 'under-maintenance' });
  });

  it('honors the evidence the caller supplies over a stale copy recorded on the gateway', () => {
    const staleRecorded = gateway({
      serviceCapacity: profile({ validatedAt: at(-60 * 60_000), expiresAt: at(3_600_000) }),
    });
    const manager = fleet();
    expect(evaluate(staleRecorded, manager)).toMatchObject({
      admitted: false,
      code: 'evidence-stale',
    });
    const fresh = evaluateGatewayCapacityAdmission(staleRecorded, {
      now: NOW,
      fleetManager: manager,
      profile: profile(),
    });
    expect(fresh.admitted).toBe(true);
  });

  it('never invents capacity: an offer carries only what the evidence states', () => {
    const result = evaluate(
      gateway({ serviceCapacity: profile({ throughputClassMbps: 7, quotaBytes: 0 }) }),
    );
    expect(result.admitted && result.offer.throughputClassMbps).toBe(7);
    expect(result.admitted && result.offer.quotaBytes).toBe(0);
  });
});
