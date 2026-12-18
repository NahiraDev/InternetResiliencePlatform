import { describe, expect, it } from 'vitest';
import { NeighborLinkAdapter, type NeighborLinkEnrollment } from './linux-neighbor-link.js';

const enrollment: NeighborLinkEnrollment = {
  nodeId: 'neighbor-1',
  interfaceName: 'wlan0',
  neighborAddress: '192.168.50.20',
  owner: true,
  enabled: true,
  trusted: true,
  consentedAt: '2026-01-01T00:00:00.000Z',
  policies: ['no-default-route', 'metered'],
};

describe('NeighborLinkAdapter', () => {
  it('requires explicit consent at enrollment time', () => {
    const adapter = new NeighborLinkAdapter();
    const { consentedAt: _consentedAt, ...withoutConsent } = enrollment;
    expect(() => adapter.enroll(withoutConsent)).toThrow(/consent/);
    expect(adapter.listEnrollments()).toEqual([]);
  });

  it('reports only eligible enrollments as available and healthy', async () => {
    const adapter = new NeighborLinkAdapter();
    adapter.enroll(enrollment);
    expect(adapter.checkEligibility('neighbor-1')).toMatchObject({ eligible: true });
    expect(await adapter.getState('neighbor-1')).toBe('available');
    expect(await adapter.getHealth('neighbor-1')).toMatchObject({ status: 'healthy', score: 100 });
    const discovered = await adapter.discover();
    expect(discovered).toHaveLength(1);
    expect(discovered[0]).toMatchObject({
      id: 'neighbor-1',
      state: 'available',
      health: { status: 'healthy', score: 100 },
    });
  });

  it('makes revoked and quarantined neighbors unavailable in every surface', async () => {
    const adapter = new NeighborLinkAdapter();
    adapter.enroll(enrollment);
    adapter.revoke('neighbor-1', 'operator opt-out');
    expect(await adapter.getState('neighbor-1')).toBe('unavailable');
    expect(await adapter.getHealth('neighbor-1')).toMatchObject({
      status: 'unhealthy',
      score: 0,
    });
    const revoked = await adapter.discover();
    expect(revoked[0]).toMatchObject({ state: 'unavailable', health: { status: 'unhealthy' } });
    const collectedRevoked = await adapter.observationProvider.collect({
      correlationId: 'revoked-check',
    } as never);
    expect(collectedRevoked.observations[0]).toMatchObject({
      id: 'neighbor-link-neighbor-1-revoked-check',
      correlationId: 'revoked-check',
      value: 0,
      status: 'degraded',
      severity: 'warning',
    });

    const other = new NeighborLinkAdapter();
    other.enroll(enrollment);
    other.quarantine('neighbor-1', '2099-01-01T00:00:00.000Z', 'suspicious');
    expect(await other.getState('neighbor-1')).toBe('unavailable');
    expect(await other.getHealth('neighbor-1')).toMatchObject({ status: 'unhealthy' });
  });

  it('keeps untrusted enrollments ineligible', async () => {
    const adapter = new NeighborLinkAdapter();
    adapter.enroll({ ...enrollment, nodeId: 'untrusted-1', trusted: false });
    expect(adapter.checkEligibility('untrusted-1').eligible).toBe(false);
    expect(await adapter.getState('untrusted-1')).toBe('unavailable');
  });

  it('observation provider carries correlation id and measured eligibility only', async () => {
    const adapter = new NeighborLinkAdapter();
    adapter.enroll(enrollment);
    const collected = await adapter.observationProvider.collect({
      correlationId: 'corr-1',
    } as never);
    expect(collected.providerId).toBe('neighbor-link');
    expect(collected.observations[0]).toMatchObject({
      id: 'neighbor-link-neighbor-1-corr-1',
      correlationId: 'corr-1',
      value: 1,
      status: 'healthy',
      severity: 'info',
    });
  });

  it('never pretends to establish connections directly', async () => {
    const adapter = new NeighborLinkAdapter();
    adapter.enroll(enrollment);
    for (const result of [
      await adapter.connect('neighbor-1'),
      await adapter.disconnect('neighbor-1'),
      await adapter.activate('neighbor-1'),
      await adapter.deactivate('neighbor-1'),
    ]) {
      expect(result.ok).toBe(false);
      expect(result.error).toBeTruthy();
    }
    expect(await adapter.getState('neighbor-1')).toBe('available');
  });

  it('returns copies from enrollment and usage reads', () => {
    const adapter = new NeighborLinkAdapter();
    adapter.enroll(enrollment);
    const copy = adapter.getEnrollment('neighbor-1')!;
    (copy.policies as string[]).push('mutated');
    expect(adapter.getEnrollment('neighbor-1')!.policies).toEqual(['no-default-route', 'metered']);
    adapter.recordUsage('allocation-1', 10, 20);
    const usage = adapter.getUsage('allocation-1');
    usage.bytesIn = 999;
    expect(adapter.getUsage('allocation-1')).toEqual({ bytesIn: 10, bytesOut: 20 });
  });
});
