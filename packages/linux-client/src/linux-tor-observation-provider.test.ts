import { describe, expect, it, vi } from 'vitest';
import { createRuntimeContext } from '@irp/resilience-runtime';
import type { Observation, RuntimeContext } from '@irp/resilience-runtime';
import type { TorProvider } from '@irp/tunnel';
import {
  LinuxTorObservationProvider,
  type LinuxTorObservationProviderOptions,
} from './linux-tor-observation-provider.js';

const context = (observations: readonly Observation[] = []): RuntimeContext => {
  const base = createRuntimeContext({ mode: 'live', correlationId: 'tor-observation-test' });
  return {
    ...base,
    observationSnapshot: {
      id: 'tor-observation-batch',
      schemaVersion: 1,
      createdAt: new Date().toISOString(),
      correlationId: base.correlationId,
      source: 'test',
      metadata: {},
      observations,
      stale: false,
      minConfidence: 0,
    },
  };
};

const observation = (metadata: Record<string, unknown>): Observation => {
  const timestamp = new Date().toISOString();
  return {
    id: 'wireguard-exhausted',
    schemaVersion: 1,
    createdAt: timestamp,
    correlationId: 'tor-observation-test',
    source: 'linux-wireguard-runtime',
    metadata,
    category: 'tunnel',
    metric: 'wireguard_handshake',
    value: 0,
    timestamp,
    freshnessMs: 0,
    confidence: 0.99,
    severity: 'critical',
    status: 'failed',
  };
};

function makeProvider(
  input: Partial<LinuxTorObservationProviderOptions> = {},
  plane: Partial<LinuxTorObservationProviderOptions['controlPlane']> = {},
  runtime: Record<string, unknown> | undefined = undefined,
) {
  const tor = {
    getRuntimeStatus: vi.fn(() => runtime),
  } as unknown as TorProvider;
  const controlPlane: LinuxTorObservationProviderOptions['controlPlane'] = {
    configured: true,
    activeTunnel: undefined,
    managedTunnel: undefined,
    providerIdForTunnel: () => undefined,
    verify: vi.fn(async () => false),
    ...plane,
  };
  const provider = new LinuxTorObservationProvider({
    provider: tor,
    controlPlane,
    autoConnect: true,
    ...input,
  });
  return { provider, tor, controlPlane };
}

describe('LinuxTorObservationProvider', () => {
  it('does not advertise Tor while an explicitly enabled primary WireGuard provider is retrying', async () => {
    const { provider } = makeProvider({
      primaryProviderId: 'wireguard',
      primaryAutoConnect: true,
    });
    await expect(provider.collect(context()).then((result) => result.observations)).resolves.toEqual([]);
  });

  it('advertises Tor only after the primary provider reports exhausted bounded recovery', async () => {
    const { provider } = makeProvider({
      primaryProviderId: 'wireguard',
      primaryAutoConnect: true,
      maxRecoveryAttempts: 1,
    });
    const result = await provider.collect(context([
      observation({ tunnelProviderId: 'wireguard', recoveryExhausted: true }),
    ]));
    expect(result.observations[0]).toMatchObject({
      category: 'tunnel',
      metric: 'tor_autoconnect',
      status: 'degraded',
      metadata: {
        tunnelProviderId: 'tor',
        reconnect: false,
        recoveryAttempt: 1,
      },
    });
  });

  it('does not pre-empt a verified primary tunnel even when fallback is enabled', async () => {
    const { provider } = makeProvider({
      primaryProviderId: 'wireguard',
      primaryAutoConnect: true,
    }, {
      managedTunnel: 'wg-1',
      activeTunnel: 'wg-1',
      providerIdForTunnel: () => 'wireguard',
      verify: vi.fn(async () => true),
    });
    await expect(provider.collect(context([
      observation({ tunnelProviderId: 'wireguard', recoveryExhausted: true }),
    ])).then((result) => result.observations)).resolves.toEqual([]);
  });

  it('recognizes verified Tor egress as healthy only when provider and tunnel ownership match', async () => {
    const { provider, tor } = makeProvider({}, {
      configured: true,
      managedTunnel: 'tor-1',
      activeTunnel: 'tor-1',
      providerIdForTunnel: () => 'tor',
      verify: vi.fn(async () => true),
    }, {
      ready: true,
      egress: { verified: true },
      restartExhausted: false,
    });
    const result = await provider.collect(context());
    expect(tor.getRuntimeStatus).toHaveBeenCalledWith('tor-1');
    expect(result.observations[0]).toMatchObject({
      metric: 'tor_egress',
      value: 1,
      status: 'healthy',
      metadata: { tunnelProviderId: 'tor', tunnelId: 'tor-1', reconnect: false },
    });
  });

  it('does not claim healthy Tor when its independent egress evidence is absent', async () => {
    const { provider } = makeProvider({}, {
      managedTunnel: 'tor-1',
      activeTunnel: 'tor-1',
      providerIdForTunnel: () => 'tor',
      verify: vi.fn(async () => true),
    }, { ready: true, egress: { verified: false }, restartExhausted: false });
    await expect(provider.collect(context()).then((result) => result.observations)).resolves.toEqual([]);
  });

  it('requests a canonical reconnect only after Tor exhausts its own process restart policy', async () => {
    const { provider } = makeProvider({}, {
      managedTunnel: 'tor-1',
      activeTunnel: 'tor-1',
      providerIdForTunnel: () => 'tor',
      verify: vi.fn(async () => false),
    }, { ready: false, egress: { verified: false }, restartExhausted: true });
    const result = await provider.collect(context());
    expect(result.observations[0]).toMatchObject({
      metric: 'tor_egress',
      value: 0,
      status: 'failed',
      metadata: { tunnelProviderId: 'tor', tunnelId: 'tor-1', reconnect: true },
    });
  });

  it('stops advertising candidates after its bounded attempt budget is exhausted', async () => {
    const { provider } = makeProvider({
      primaryAutoConnect: false,
      maxRecoveryAttempts: 1,
    });
    const first = await provider.collect(context());
    expect(first.observations[0]?.metadata).toMatchObject({ recoveryAttempt: 1 });
    const exhausted = await provider.collect(context());
    expect(exhausted.observations[0]?.metadata).toMatchObject({
      recoveryAttempt: 2,
      recoveryExhausted: true,
    });
    await expect(provider.collect(context()).then((result) => result.observations)).resolves.toEqual([]);
  });

  it('remains inert when the operator has not explicitly enabled Tor fallback', async () => {
    const { provider, tor } = makeProvider({ autoConnect: false });
    await expect(provider.collect(context()).then((result) => result.observations)).resolves.toEqual([]);
    expect(tor.getRuntimeStatus).not.toHaveBeenCalled();
  });
});
