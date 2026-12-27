import { spawnSync } from 'node:child_process';
import { accessSync, constants, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TorProvider, type TorProviderOptions } from './tor.js';
import type { TunnelConfiguration } from './index.js';

const installed = (() => {
  try {
    accessSync('/usr/bin/snowflake-client', constants.X_OK);
    return spawnSync('tor', ['--version']).status === 0;
  } catch {
    return false;
  }
})();

const configuration: TunnelConfiguration = {
  endpoint: { host: '127.0.0.1', port: 9050, protocol: 'socks5', addressFamily: 'dual', metadata: {} },
  routingMode: 'proxyOnly',
  scope: 'application',
  dnsMode: 'resolverDecision',
  authentication: { type: 'none' },
  securityProfile: 'secure',
  capabilities: ['tcp', 'proxyOnly'],
  keepalive: { enabled: false, intervalMs: 0, timeoutMs: 0 },
  mtu: { validationStatus: 'unknown' },
  timeoutMs: 60_000,
  retryLimit: 0,
};

/** Real tor and snowflake-client; the broker is a closed loopback port, so nothing leaves the host. */
describe.skipIf(!installed)('managed Tor failure paths with real binaries', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'irp-tor-real-'));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  async function connect(options: TorProviderOptions): Promise<unknown> {
    const provider = new TorProvider({
      dataDirectoryRoot: root,
      snowflakeBrokerUrl: 'https://127.0.0.1:9/',
      snowflakeFronts: '127.0.0.1',
      snowflakeIce: 'stun:127.0.0.1:9',
      startupTimeoutMs: 3000,
      ...options,
    });
    return provider.connect(await provider.create(configuration));
  }

  it('times out when the broker is unreachable and leaves no state', async () => {
    await expect(connect({})).rejects.toMatchObject({ code: 'TorBootstrapTimeout' });
    expect(readdirSync(root)).toEqual([]);
  }, 20_000);

  it('fails fast when the transport executable is missing', async () => {
    await expect(connect({ transportExecutable: '/nonexistent/client' })).rejects.toMatchObject({
      code: 'TorTransportMissing',
    });
    expect(readdirSync(root)).toEqual([]);
  });

  it('fails fast when the configuration check fails', async () => {
    await expect(connect({ torPath: '/bin/false' })).rejects.toMatchObject({
      code: 'TorConfigurationRejected',
    });
    expect(readdirSync(root)).toEqual([]);
  });
});
