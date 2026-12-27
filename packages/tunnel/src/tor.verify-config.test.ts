import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { TorProvider } from './tor.js';

const hasTor = spawnSync('tor', ['--version']).status === 0;

/** Feeds the generated torrc to the real tor parser. Skipped where tor is not installed. */
describe.skipIf(!hasTor)('managed torrc against the real tor binary', () => {
  it('is accepted by tor --verify-config', async () => {
    const root = mkdtempSync(join(tmpdir(), 'irp-torrc-'));
    let torrc = '';
    const provider = new TorProvider({
      dataDirectoryRoot: root,
      spawnProcess: (_command, args) => {
        torrc = readFileSync(args[1]!, 'utf8');
        execFileSync('tor', ['--verify-config', '-f', args[1]!], { stdio: 'pipe' });
        throw new Error('config checked');
      },
    });
    try {
      const tunnel = await provider.create({
        endpoint: {
          host: '127.0.0.1',
          port: 9050,
          protocol: 'socks5',
          addressFamily: 'dual',
          metadata: {},
        },
        routingMode: 'proxyOnly',
        scope: 'application',
        dnsMode: 'resolverDecision',
        authentication: { type: 'none' },
        securityProfile: 'secure',
        capabilities: ['tcp', 'proxyOnly'],
        keepalive: { enabled: false, intervalMs: 0, timeoutMs: 0 },
        mtu: { validationStatus: 'unknown' },
        timeoutMs: 60_000,
        retryLimit: 3,
      });
      await expect(provider.connect(tunnel)).rejects.toThrow(/config checked/);
      expect(torrc).toContain('ClientTransportPlugin snowflake exec ');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
