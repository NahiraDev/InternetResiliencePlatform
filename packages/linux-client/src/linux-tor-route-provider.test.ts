import { describe, expect, it } from 'vitest';
import { parseDestination, RoutingEngine, type RoutingDestination } from '@irp/routing';
import type { Tunnel } from '@irp/tunnel';
import { LinuxTorRouteProvider } from './linux-tor-route-provider.js';

const tunnel = { id: 'tor-1' } as Tunnel;

function setup(state: { ready: boolean; healthy: boolean }) {
  const provider = new LinuxTorRouteProvider(
    {
      getRuntimeStatus: () => ({
        ready: state.ready,
        egress: { verified: state.ready },
        socksEndpoint: { host: '127.0.0.1', port: 41000 },
      }),
      healthCheck: async () => ({
        status: state.healthy ? 'healthy' : 'degraded',
        checkedAt: new Date().toISOString(),
      }),
    },
    tunnel,
  );
  const engine = new RoutingEngine();
  engine.registerProvider(provider);
  return { engine, provider };
}

const decide = (engine: RoutingEngine, destination: RoutingDestination) =>
  engine.decide({ destination });

describe('managed Tor path in the canonical RoutingEngine', () => {
  const external = parseDestination('203.0.114.10');

  it('is selected and committed without a kernel once egress re-verifies', async () => {
    const { engine } = setup({ ready: true, healthy: true });
    const decision = await decide(engine, external);
    expect(decision.selected?.path.type).toBe('proxy');
    const applied = await engine.applyPlan(decision.plan);
    expect(applied.verification.status).toBe('succeeded');
  });

  it('is not committed when the egress check fails', async () => {
    const { engine } = setup({ ready: true, healthy: false });
    const decision = await decide(engine, external);
    const applied = await engine.applyPlan(decision.plan);
    expect(applied.verification.status).toBe('failed');
  });

  it('is absent while Tor is not ready', async () => {
    const { engine } = setup({ ready: false, healthy: false });
    expect((await decide(engine, external)).selected).toBeUndefined();
  });

  it.each([
    ['private address', parseDestination('192.168.1.10')],
    ['UDP', { ...external, protocol: 'udp' }],
    ['QUIC', { ...external, protocol: 'quic' }],
  ])('is never offered for %s', async (_name, destination) => {
    const { engine } = setup({ ready: true, healthy: true });
    expect((await decide(engine, destination)).selected).toBeUndefined();
  });
});
