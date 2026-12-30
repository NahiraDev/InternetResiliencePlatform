import { spawnSync } from 'node:child_process';
import { accessSync, constants, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseDestination, RoutingEngine } from '@irp/routing';
import { TunnelRegistryControlPlane, type CanonicalTunnelControlPlane } from '@irp/resilience-runtime';
import { TorProvider, TunnelProviderRegistry, type TorProviderOptions } from '@irp/tunnel';
import { LinuxTorFallback, torTunnelConfiguration } from './linux-tor-fallback.js';
import { readLinuxNetworkingEnvironment } from './linux-gateway-selection.js';

const installed = (() => {
  try {
    accessSync('/usr/bin/snowflake-client', constants.X_OK);
    return spawnSync('tor', ['--version']).status === 0;
  } catch {
    return false;
  }
})();

describe('tor fallback environment', () => {
  const read = (env: Record<string, string>) => readLinuxNetworkingEnvironment(env);

  it('is off unless enabled', () => {
    expect(read({}).torFallback).toBeUndefined();
  });

  it('uses the default or configured loopback port', () => {
    expect(read({ IRP_TOR_FALLBACK_ENABLED: '1' }).torFallback).toEqual({ socksPort: 9250 });
    expect(
      read({ IRP_TOR_FALLBACK_ENABLED: '1', IRP_TOR_SOCKS_PORT: '9300' }).torFallback,
    ).toEqual({ socksPort: 9300 });
  });

  it.each(['0', '80', '65536', 'abc'])('rejects port %s', (port) => {
    const result = read({ IRP_TOR_FALLBACK_ENABLED: '1', IRP_TOR_SOCKS_PORT: port });
    expect(result.torFallback).toBeUndefined();
    expect(result.errors.join()).toContain('IRP_TOR_SOCKS_PORT');
  });
});

describe.skipIf(!installed)('tor fallback with real binaries and an unreachable broker', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'irp-fallback-'));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const provider = (options: TorProviderOptions = {}) =>
    new TorProvider({
      dataDirectoryRoot: root,
      socksPort: 39251,
      snowflakeBrokerUrl: 'https://127.0.0.1:9/',
      snowflakeFronts: '127.0.0.1',
      snowflakeIce: 'stun:127.0.0.1:9',
      ...options,
    });

  const canonicalPlane = (tor: TorProvider) => {
    const registry = new TunnelProviderRegistry();
    registry.register(tor);
    return new TunnelRegistryControlPlane(registry, {
      enabled: true,
      providerId: tor.id,
      configuration: torTunnelConfiguration(39251),
    });
  };

  it('requires a configured canonical tunnel plane and does not create a fallback authority', () => {
    const tor = provider();
    const registry = new TunnelProviderRegistry();
    registry.register(tor);
    const disabled = new TunnelRegistryControlPlane(registry, { enabled: false, providerId: tor.id,
      configuration: torTunnelConfiguration(39251) });
    expect(() => new LinuxTorFallback({
      socksPort: 39251,
      dataDirectoryRoot: root,
      provider: tor,
      controlPlane: disabled,
      consent: { communityEgress: true },
    })).toThrow(/enabled canonical tunnel control plane/);
  });

  it('retries with growing delay, offers no path, and cleans up', async () => {
    const statuses: Array<Record<string, unknown>> = [];
    const routing = new RoutingEngine();
    const tor = provider({ startupTimeoutMs: 1500 });
    const controlPlane = canonicalPlane(tor);
    const fallback = new LinuxTorFallback({
      socksPort: 39251,
      dataDirectoryRoot: root,
      controlPlane,
      routing,
      provider: tor,
      consent: { communityEgress: true },
      retryDelayMs: 100,
      onStatus: (_status, detail) => statuses.push(detail),
    });
    fallback.start();
    await vi.waitFor(() => expect(statuses.length).toBeGreaterThanOrEqual(2), {
      timeout: 15_000,
    });
    const decision = await routing.decide({ destination: parseDestination('203.0.114.10') });
    expect(decision.selected).toBeUndefined();
    expect(statuses.slice(0, 2).map((s) => s['delayMs'])).toEqual([100, 200]);
    await fallback.stop();
    expect(readdirSync(root)).toEqual([]);
  }, 30_000);

  it('stops promptly in the middle of a bootstrap', async () => {
    const tor = provider({ startupTimeoutMs: 120_000 });
    const fallback = new LinuxTorFallback({
      socksPort: 39251,
      dataDirectoryRoot: root,
      provider: tor,
      controlPlane: canonicalPlane(tor),
      consent: { communityEgress: true },
    });
    fallback.start();
    await vi.waitFor(() => expect(readdirSync(root).length).toBe(1), { timeout: 10_000 });
    await fallback.stop();
    expect(readdirSync(root)).toEqual([]);
  }, 30_000);
});

/**
 * Hermetic supervisor tests against stub canonical-plane/provider doubles. These cover the
 * lifecycle contracts — strict provider binding, the idle-plane guard, the consent gate,
 * ownership-scoped rollback and restart-exhaustion recovery — without Tor/Snowflake binaries,
 * so every failure path below runs in ordinary CI. Real-binary behaviour stays with the
 * suites above.
 */
describe('tor fallback supervisor (hermetic canonical-plane binding)', () => {
  const consent = { communityEgress: true } as const;
  const dataDirectoryRoot = '/tmp/irp-hermetic-tor';

  interface PlaneState {
    configured: boolean;
    managedTunnel: string | undefined;
    owners: Map<string, string>;
    connectImpl: (request?: {
      providerId?: string;
    }) => Promise<{ tunnelId: string; providerId: string; connectionId: string }>;
  }

  // The stub plane's state, assigned by stubPlane(); tests mutate it to simulate the canonical
  // plane's lifecycle (a successful connect leaves the tunnel managed and attributed to the
  // provider that answered the request, exactly as TunnelRegistryControlPlane does).
  let state: PlaneState;
  const stubPlane = (initial?: Partial<PlaneState>) => {
    state = {
      configured: true,
      managedTunnel: undefined,
      owners: new Map(),
      connectImpl: async (request) => {
        const providerId = request?.providerId ?? 'tor';
        state.managedTunnel = 't1';
        state.owners.set('t1', providerId);
        return { tunnelId: 't1', providerId, connectionId: 'c1' };
      },
      ...initial,
    };
    const rollback = vi.fn(async () => {
      state.managedTunnel = undefined;
      return true;
    });
    const connect = vi.fn((request?: { providerId?: string }) => state.connectImpl(request));
    const plane: CanonicalTunnelControlPlane = {
      get configured() {
        return state.configured;
      },
      get managedTunnel() {
        return state.managedTunnel;
      },
      providerIdForTunnel: (tunnelId: string) => state.owners.get(tunnelId),
      connect,
      verify: async () => true,
      rollback,
      getKillSwitch: () => ({
        enable: async () => {},
        disable: async () => {},
        status: async () => 'unsupported' as const,
      }),
    };
    return { plane, rollback, connect };
  };

  const stubProvider = (input: { restartExhausted?: boolean } = {}) => {
    const discardOrphan = vi.fn(async () => false);
    const shutdown = vi.fn(async () => {});
    const getRuntimeStatus = vi.fn(() => ({
      ready: true,
      restartExhausted: input.restartExhausted === true,
      egress: { verified: true },
      socksEndpoint: { host: '127.0.0.1', port: 9250 },
    }));
    const provider = {
      id: 'tor',
      discardOrphan,
      shutdown,
      getRuntimeStatus,
      healthCheck: vi.fn(async () => ({ status: 'healthy' as const })),
    };
    return {
      provider: provider as unknown as TorProvider,
      discardOrphan,
      shutdown,
      getRuntimeStatus,
    };
  };

  it('refuses to construct without explicit community-egress consent', () => {
    const { plane } = stubPlane();
    const { provider } = stubProvider();
    const base = {
      socksPort: 9250,
      dataDirectoryRoot,
      controlPlane: plane,
      provider,
    };
    expect(() => new LinuxTorFallback(base)).toThrow(/explicit community-egress consent/);
    expect(() => new LinuxTorFallback({ ...base, consent: { communityEgress: false } })).toThrow(
      /explicit community-egress consent/,
    );
  });

  it('refuses to construct while the canonical plane already manages a tunnel', () => {
    const { plane } = stubPlane({ managedTunnel: 't-existing' });
    const { provider } = stubProvider();
    expect(
      () =>
        new LinuxTorFallback({
          socksPort: 9250,
          dataDirectoryRoot,
          controlPlane: plane,
          provider,
          consent,
        }),
    ).toThrow(/idle canonical tunnel control plane/);
  });

  it('refuses a plane that is not configured', () => {
    const { plane } = stubPlane({ configured: false });
    const { provider } = stubProvider();
    expect(
      () =>
        new LinuxTorFallback({
          socksPort: 9250,
          dataDirectoryRoot,
          controlPlane: plane,
          provider,
          consent,
        }),
    ).toThrow(/enabled canonical tunnel control plane/);
  });

  it('binds connect() to the registered provider and releases only its own tunnel on stop', async () => {
    const { plane, rollback, connect } = stubPlane();
    const { provider, shutdown } = stubProvider();
    const statuses: Array<[string, Record<string, unknown>]> = [];
    const fallback = new LinuxTorFallback({
      socksPort: 9250,
      dataDirectoryRoot,
      controlPlane: plane,
      provider,
      consent,
      onStatus: (status, detail) => statuses.push([status, detail]),
    });
    fallback.start();
    await vi.waitFor(() => expect(statuses.some(([status]) => status === 'ready')).toBe(true), {
      timeout: 5_000,
    });
    expect(connect).toHaveBeenCalledWith({ providerId: 'tor' });
    await fallback.stop();
    expect(shutdown).toHaveBeenCalled();
    expect(rollback).toHaveBeenCalledTimes(1);
  }, 10_000);

  it('fails closed when the plane connects a different provider and never releases its tunnel', async () => {
    const { plane, rollback } = stubPlane({
      connectImpl: async () => {
        state.managedTunnel = 't9';
        state.owners.set('t9', 'wireguard');
        return { tunnelId: 't9', providerId: 'wireguard', connectionId: 'c9' };
      },
    });
    const { provider } = stubProvider();
    const statuses: Array<[string, Record<string, unknown>]> = [];
    const fallback = new LinuxTorFallback({
      socksPort: 9250,
      dataDirectoryRoot,
      controlPlane: plane,
      provider,
      consent,
      retryDelayMs: 50,
      onStatus: (status, detail) => statuses.push([status, detail]),
    });
    fallback.start();
    await vi.waitFor(
      () =>
        expect(
          statuses.some(
            ([status, detail]) =>
              status === 'retrying' && /unexpected provider/.test(String(detail['error'])),
          ),
        ).toBe(true),
      { timeout: 5_000 },
    );
    await fallback.stop();
    // The foreign provider's tunnel must survive: this supervisor never rolls it back.
    expect(rollback).not.toHaveBeenCalled();
    expect(state.managedTunnel).toBe('t9');
  }, 10_000);

  it('never releases a tunnel the plane attributes to another provider', async () => {
    const { plane, rollback } = stubPlane();
    const { provider } = stubProvider();
    const fallback = new LinuxTorFallback({
      socksPort: 9250,
      dataDirectoryRoot,
      controlPlane: plane,
      provider,
      consent,
    });
    fallback.start();
    await vi.waitFor(
      () => expect(plane.managedTunnel === 't1' && state.owners.get('t1') === 'tor').toBe(true),
      { timeout: 5_000 },
    );
    // Simulate another lifecycle taking over ownership of the managed tunnel.
    state.owners.set('t1', 'wireguard');
    await fallback.stop();
    expect(rollback).not.toHaveBeenCalled();
  }, 10_000);

  it('rebuilds the tunnel after the provider exhausts its restart budget', async () => {
    const { plane, rollback } = stubPlane();
    const { provider } = stubProvider({ restartExhausted: true });
    const statuses: Array<[string, Record<string, unknown>]> = [];
    const fallback = new LinuxTorFallback({
      socksPort: 9250,
      dataDirectoryRoot,
      controlPlane: plane,
      provider,
      consent,
      retryDelayMs: 50,
      monitorIntervalMs: 50,
      onStatus: (status, detail) => statuses.push([status, detail]),
    });
    fallback.start();
    await vi.waitFor(
      () =>
        expect(
          statuses.some(
            ([status, detail]) =>
              status === 'retrying' && /restarts exhausted/.test(String(detail['error'])),
          ),
        ).toBe(true),
      { timeout: 5_000 },
    );
    // The exhausted tor-owned tunnel is released before the rebuild attempt.
    expect(rollback).toHaveBeenCalled();
    await fallback.stop();
  }, 10_000);

  it('offers the TCP-only proxy route only while the plane attributes the tunnel to tor', async () => {
    const routing = new RoutingEngine();
    const { plane } = stubPlane();
    const { provider } = stubProvider();
    const fallback = new LinuxTorFallback({
      socksPort: 9250,
      dataDirectoryRoot,
      controlPlane: plane,
      provider,
      consent,
      routing,
    });
    const destination = {
      kind: 'ip' as const,
      value: '203.0.114.10',
      family: 'ipv4' as const,
      protocol: 'tcp',
    };
    fallback.start();
    // Wait until the tunnel is connected and attributed, then require a selected path.
    await vi.waitFor(
      async () => {
        expect(state.managedTunnel).toBe('t1');
        const decision = await routing.decide({ destination });
        expect(decision.selected).toBeDefined();
      },
      { timeout: 5_000 },
    );
    // Ownership moves away: the proxy path must disappear, leaving no selection.
    state.owners.set('t1', 'wireguard');
    const after = await routing.decide({ destination });
    expect(after.selected).toBeUndefined();
    await fallback.stop();
  }, 10_000);
});
