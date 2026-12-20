/**
 * Operator revert of a committed gateway: exact identifiers, only IRP-owned state, success only
 * when the host is observed clean, and a hold that survives restarts. Real interfaces and routes
 * are covered by the namespace tests.
 */
import { describe, expect, it } from 'vitest';
import { createCanonicalRuntime } from '../src/index.js';
import { committed, destination, harness, source } from './gateway-harness.js';

const established = async () => {
  const h = harness();
  await h.plane.synchronize();
  await h.plane.apply('gw');
  await h.plane.commit('gw');
  return h;
};

describe('operator revert', () => {
  it('removes the committed gateway, verifies it and holds gateway selection', async () => {
    const h = await established();
    const report = await h.plane.revertCommitted('gw');
    expect(report).toMatchObject({ outcome: 'reverted', remaining: [] });
    expect(h.host.interfacePresent).toBe(false);
    expect(h.routing.rollbackPlan).toHaveBeenCalled();
    expect(h.store.read()).toMatchObject({ state: 'held', gatewayId: 'gw' });
    const status = await h.plane.status();
    expect(status.committedGatewayId).toBeUndefined();
    expect(status.held).toMatchObject({ gatewayId: 'gw', state: 'held' });
    expect((await h.plane.probeAndEvaluate()).selectedGatewayId).toBeUndefined();
    await expect(h.plane.apply('gw')).rejects.toThrow(/held by the operator/);
    expect(h.tunnel.connect).toHaveBeenCalledTimes(1);
  });

  it('is idempotent', async () => {
    const h = await established();
    await h.plane.revertCommitted('gw');
    h.tunnel.rollback.mockClear();
    h.routing.rollbackPlan.mockClear();
    expect((await h.plane.revertCommitted('gw')).outcome).toBe('already-reverted');
    expect(h.tunnel.rollback).not.toHaveBeenCalled();
    expect(h.routing.rollbackPlan).not.toHaveBeenCalled();
  });

  it.each([
    ['an unknown id', 'other', undefined, 'gateway-mismatch'],
    ['a prefix of the id', 'g', undefined, 'gateway-mismatch'],
    ['a stale revision', 'gw', '2000-01-01T00:00:00.000Z', 'stale-revision'],
  ])('refuses %s and changes nothing', async (_name, id, revision, code) => {
    const h = await established();
    const before = h.store.read();
    expect(await h.plane.revertCommitted(id, revision)).toMatchObject({ outcome: 'refused', code });
    expect(h.store.read()).toEqual(before);
    expect(h.tunnel.rollback).not.toHaveBeenCalled();
    expect(h.routing.rollbackPlan).not.toHaveBeenCalled();
  });

  it('refuses when nothing was ever committed', async () => {
    const h = harness();
    expect(await h.plane.revertCommitted('gw')).toMatchObject({ code: 'unknown-gateway' });
  });

  it('refuses an establishment that is not committed', async () => {
    const h = harness();
    await h.plane.synchronize();
    await h.plane.apply('gw');
    expect(await h.plane.revertCommitted('gw')).toMatchObject({ code: 'not-committed' });
    expect(h.tunnel.rollback).not.toHaveBeenCalled();
  });

  it('leaves an interface IRP does not own, and every route, untouched', async () => {
    const h = await established();
    h.host.owner = 'foreign';
    expect(await h.plane.revertCommitted('gw')).toMatchObject({ code: 'foreign-interface' });
    expect(h.tunnel.rollback).not.toHaveBeenCalled();
    expect(h.routing.rollbackPlan).not.toHaveBeenCalled();
    expect(h.store.read()).toMatchObject({ state: 'committed' });
  });

  it('reports a partial failure and finishes it on retry', async () => {
    const h = await established();
    h.routing.rollbackPlan.mockResolvedValueOnce(false);
    h.routing.verifyRollback.mockResolvedValueOnce(false);
    const first = await h.plane.revertCommitted('gw');
    expect(first.outcome).toBe('incomplete');
    expect(first.remaining.join()).toMatch(/route/);
    expect(h.store.read()).toMatchObject({ state: 'reverting' });
    expect((await h.plane.status()).committedGatewayId).toBeUndefined();
    await expect(h.plane.apply('gw')).rejects.toThrow(/operator/);
    expect(await h.plane.resume('gw')).toMatchObject({ resumed: false, code: 'revert-incomplete' });

    expect((await h.plane.revertCommitted('gw')).outcome).toBe('reverted');
    expect(h.store.read()).toMatchObject({ state: 'held' });
  });

  it('does not call a held gateway already reverted when the host cannot be observed', async () => {
    const h = harness(committed({ state: 'held' }));
    h.tunnel.inspectInterface.mockImplementation(async () => 'unknown' as never);
    expect(await h.plane.checkRevert('gw')).toMatchObject({ state: 'refused', code: 'interface-unknown' });
  });

  it('does not call a held gateway already reverted while the daemon still manages its tunnel', async () => {
    const h = harness(committed({ state: 'held' }));
    await h.tunnel.connect();
    h.host.interfacePresent = false; // interface and routes are gone, the managed tunnel is not
    expect(await h.plane.checkRevert('gw')).toEqual({ state: 'revertible' });

    // A teardown that leaves the tunnel managed stays explicitly incomplete.
    h.tunnel.rollback.mockImplementationOnce(async () => true);
    const first = await h.plane.revertCommitted('gw');
    expect(first.outcome).toBe('incomplete');
    expect(first.remaining.join()).toMatch(/still managed/);
    expect(h.tunnel.rollback).toHaveBeenCalledTimes(1);

    // The retry performs the teardown and only then reports the revert complete.
    expect((await h.plane.revertCommitted('gw')).outcome).toBe('reverted');
    expect(h.tunnel.rollback).toHaveBeenCalledTimes(2);
    expect(await h.plane.checkRevert('gw')).toEqual({ state: 'already-reverted' });
  });

  it('never calls it reverted while the interface is still observed', async () => {
    const h = await established();
    h.tunnel.rollback.mockImplementation(async () => true);
    const report = await h.plane.revertCommitted('gw');
    expect(report.outcome).toBe('incomplete');
    expect(report.remaining.join()).toMatch(/irpwg0/);
  });

  it('succeeds with a warning when only the previous source cannot be restored', async () => {
    const h = harness(undefined, { trustedGatewayIds: ['gw'] });
    h.sources.push(source('old'));
    await h.connectivity.switchSource('old');
    await h.plane.synchronize();
    await h.plane.apply('gw');
    await h.plane.commit('gw');
    h.connectivity.switchSource = async () => {
      throw new Error('uplink is gone');
    };
    const report = await h.plane.revertCommitted('gw');
    expect(report.outcome).toBe('reverted');
    expect(report.warnings.join()).toMatch(/uplink is gone/);
  });

  it('can be released, after which the gateway may be established again', async () => {
    const h = await established();
    await h.plane.revertCommitted('gw');
    expect(await h.plane.resume('other')).toMatchObject({ resumed: false, code: 'gateway-mismatch' });
    expect(await h.plane.resume('gw')).toMatchObject({ resumed: true });
    expect(h.store.read()).toBeUndefined();
    expect(await h.plane.resume('gw')).toMatchObject({ resumed: false, code: 'not-held' });
    await h.plane.apply('gw');
    expect(h.tunnel.connect).toHaveBeenCalledTimes(2);
  });
});

describe('operator revert across restarts', () => {
  it('keeps the hold and touches nothing', async () => {
    const h = harness(committed({ state: 'held' }));
    h.host.interfacePresent = false;
    expect(await h.recover()).toMatchObject({ outcome: 'held', gatewayId: 'gw' });
    expect(h.adopt).not.toHaveBeenCalled();
    expect(h.discardOrphan).not.toHaveBeenCalled();
    expect((await h.plane.status()).unreconciled).toBeUndefined();
    expect((await h.plane.revertCommitted('gw')).outcome).toBe('already-reverted');
  });

  it('finishes an interrupted revert instead of adopting the gateway', async () => {
    const h = harness(committed({ state: 'reverting' }));
    expect((await h.recover(false)).outcome).toBe('pending');
    expect(h.discardOrphan).not.toHaveBeenCalled();
    expect((await h.recover()).outcome).toBe('reverted');
    expect(h.adopt).not.toHaveBeenCalled();
    expect(h.store.read()).toMatchObject({ state: 'held' });
  });

  it('reverts a committed gateway that was adopted by a new process', async () => {
    const h = harness(committed());
    expect((await h.recover()).outcome).toBe('restored');
    expect((await h.plane.revertCommitted('gw', h.store.read()!.updatedAt)).outcome).toBe('reverted');
    expect(h.host.interfacePresent).toBe(false);
  });

  it('reverts from the record when adoption had failed', async () => {
    const h = harness(committed());
    h.adopt.mockRejectedValue(new Error('no handshake'));
    await h.recover();
    expect((await h.plane.revertCommitted('gw')).outcome).toBe('reverted');
    expect(h.discardOrphan).toHaveBeenCalled();
    expect((await h.plane.status()).unreconciled).toBeUndefined();
  });

  it('inspects what is recorded and what the host shows', async () => {
    const h = await established();
    expect(await h.plane.inspect()).toMatchObject({
      record: { state: 'committed', gatewayId: 'gw', interfaceName: 'irpwg0' },
      interface: 'owned',
      destinationUsesTunnel: true,
      routes: [expect.objectContaining({ role: 'tunnel' })],
    });
    expect(destination.value).toBe('198.51.100.200');
  });
});

describe('operator revert through the canonical runtime', () => {
  const runtimeFor = async (capabilities: string[]) => {
    const h = await established();
    const { runtime } = createCanonicalRuntime({
      executionMode: 'real',
      hostTrust: {
        principal: 'test',
        capabilities,
        allowedActions: capabilities.includes('route.write')
          ? ['noop', 'recovery', 'rollback', 'gateway_revert']
          : ['noop', 'recovery', 'rollback'],
      },
      networkControlPlane: {
        connectivity: h.connectivity,
        routing: h.routing as never,
        gatewaySelection: h.plane,
      },
    });
    return { h, runtime };
  };
  const live = ['network.observe', 'route.write', 'connectivity.failover'];

  it('commits the revert as a boundary transaction', async () => {
    const { h, runtime } = await runtimeFor(live);
    const result = await runtime.revertGateway({ gatewayId: 'gw' });
    expect(result).toMatchObject({ outcome: 'reverted', transaction: { status: 'committed' } });
    expect(result.transaction?.phases).toEqual(
      expect.arrayContaining(['policy:passed', 'security:passed', 'apply:passed', 'verify:passed']),
    );
    expect(h.host.interfacePresent).toBe(false);
    expect(await runtime.revertGateway({ gatewayId: 'gw' })).toMatchObject({
      outcome: 'already-reverted',
    });
  });

  it('is refused without live authority, changing nothing', async () => {
    const { h, runtime } = await runtimeFor(['network.observe']);
    expect(await runtime.revertGateway({ gatewayId: 'gw' })).toMatchObject({
      outcome: 'refused',
      code: 'not-authorized',
    });
    expect(h.tunnel.rollback).not.toHaveBeenCalled();
    expect(h.store.read()).toMatchObject({ state: 'committed' });
  });

  it('reports an incomplete revert without claiming recovery', async () => {
    const { h, runtime } = await runtimeFor(live);
    h.tunnel.rollback.mockImplementation(async () => false);
    const result = await runtime.revertGateway({ gatewayId: 'gw' });
    expect(result.outcome).toBe('incomplete');
    expect(result.remaining.length).toBeGreaterThan(0);
    expect(result.transaction?.status).toBe('failed');
    expect(h.tunnel.connect).toHaveBeenCalledTimes(1);
  });
});
