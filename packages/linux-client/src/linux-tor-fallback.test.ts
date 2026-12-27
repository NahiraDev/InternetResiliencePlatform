import { spawnSync } from 'node:child_process';
import { accessSync, constants, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseDestination, RoutingEngine } from '@irp/routing';
import { TunnelRegistryControlPlane } from '@irp/resilience-runtime';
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
    });
    fallback.start();
    await vi.waitFor(() => expect(readdirSync(root).length).toBe(1), { timeout: 10_000 });
    await fallback.stop();
    expect(readdirSync(root)).toEqual([]);
  }, 30_000);
});
