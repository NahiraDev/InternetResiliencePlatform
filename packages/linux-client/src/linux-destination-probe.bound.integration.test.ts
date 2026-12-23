/**
 * Real-kernel check of the interface-bound TCP probe. A namespace owns two veth uplinks
 * toward a peer namespace that holds the probe target; the probe must report each uplink on
 * its own, whatever the default route says. Skipped (not passed) without CAP_NET_ADMIN.
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LinuxTcpDestinationProbe } from './linux-destination-probe.js';
import {
  ExecFileProbeCommandRunner,
  LinuxHttpsDestinationProbe,
  type ProbeCommandResult,
} from './linux-https-destination-probe.js';

const run = promisify(execFile);
const LOCAL = 'irp-bp-local';
const PEER = 'irp-bp-peer';
const TARGET = '203.0.113.10';
const PORT = 18080;

const hasNetAdmin = (() => {
  try {
    const m = readFileSync('/proc/self/status', 'utf8').match(/CapEff:\s+([0-9a-f]+)/i);
    return !!m?.[1] && (BigInt(parseInt(m[1], 16)) & (1n << 12n)) !== 0n;
  } catch {
    return false;
  }
})();
const hasTools =
  ['/usr/bin/ip', '/bin/ip', '/usr/sbin/ip', '/sbin/ip'].some(existsSync) &&
  ['/usr/bin/perl', '/bin/perl'].some(existsSync);
const required = process.env.IRP_REQUIRE_NETNS_E2E === '1';
// With the requirement set, an environment that cannot run this is a failure, never a skip.
if (required && !(hasNetAdmin && hasTools)) {
  describe('interface-bound TCP probe (real namespaces)', () => {
    it('has the privileges and tools it requires', () => {
      throw new Error('IRP_REQUIRE_NETNS_E2E=1 but CAP_NET_ADMIN, ip or perl is missing');
    });
  });
}
const privileged = hasNetAdmin && hasTools ? describe : describe.skip;

const ip = (args: string[]) => run('ip', args, { timeout: 5_000 });
const nsIp = (ns: string, args: string[]) => ip(['-n', ns, ...args]);
let listener: ChildProcess | undefined;
let tlsListener: ChildProcess | undefined;

async function cleanup(): Promise<void> {
  listener?.kill('SIGKILL');
  tlsListener?.kill('SIGKILL');
  for (const ns of [LOCAL, PEER]) await ip(['netns', 'del', ns]).catch(() => undefined);
}

privileged('interface-bound TCP probe (real namespaces)', () => {
  beforeAll(async () => {
    await cleanup();
    await ip(['netns', 'add', LOCAL]);
    await ip(['netns', 'add', PEER]);
    for (const [n, a, b] of [['a', '10.1.0.1', '10.1.0.2'], ['b', '10.2.0.1', '10.2.0.2']] as const) {
      await ip(['link', 'add', `${n}0`, 'netns', LOCAL, 'type', 'veth', 'peer', 'name', `${n}1`, 'netns', PEER]);
      await nsIp(LOCAL, ['addr', 'add', `${a}/24`, 'dev', `${n}0`]);
      await nsIp(LOCAL, ['link', 'set', `${n}0`, 'up']);
      await nsIp(PEER, ['addr', 'add', `${b}/24`, 'dev', `${n}1`]);
      await nsIp(PEER, ['link', 'set', `${n}1`, 'up']);
    }
    await nsIp(PEER, ['link', 'set', 'lo', 'up']);
    await nsIp(PEER, ['addr', 'add', `${TARGET}/32`, 'dev', 'lo']);
    await nsIp(LOCAL, ['link', 'set', 'lo', 'up']);
    await nsIp(LOCAL, ['route', 'add', 'default', 'via', '10.1.0.2', 'dev', 'a0', 'metric', '100']);
    await nsIp(LOCAL, ['route', 'add', 'default', 'via', '10.2.0.2', 'dev', 'b0', 'metric', '200']);
    listener = spawn(
      'ip',
      ['netns', 'exec', PEER, process.execPath, '-e',
        `require('net').createServer(s=>s.end()).listen(${PORT},'${TARGET}')`],
      { stdio: 'ignore' },
    );
    const tlsScript = [
      "const fs=require('node:fs');const tls=require('node:tls');",
      'const [keyPath, certPath, port, host] = process.argv.slice(1);',
      "const server=tls.createServer({key:fs.readFileSync(keyPath),cert:fs.readFileSync(certPath)},s=>s.end('HTTP/1.1 200 OK\\r\\nContent-Length: 0\\r\\nConnection: close\\r\\n\\r\\n'));",
      "server.on('tlsClientError',e=>console.error('TLS_CLIENT_ERROR '+e.message));",
      "server.listen(Number(port),host,()=>console.log('TLS_LISTENER_READY'));",
    ].join('\n');
    tlsListener = spawn(
      'ip',
      ['netns', 'exec', PEER, process.execPath, '-e', tlsScript,
        new URL('../../network-intelligence/src/providers/__fixtures__/localhost-test-key.pem', import.meta.url).pathname,
        new URL('../../network-intelligence/src/providers/__fixtures__/localhost-test-cert.pem', import.meta.url).pathname,
        String(PORT + 1), '10.1.0.2'],
      { stdio: ['ignore', 'inherit', 'inherit'] },
    );
    await new Promise((r) => setTimeout(r, 700));
    if (tlsListener.exitCode !== null) {
      throw new Error(`TLS namespace listener exited during startup (${tlsListener.exitCode})`);
    }
  }, 20_000);
  afterAll(cleanup, 10_000);

  const probeVia = (dev: string) =>
    new LinuxTcpDestinationProbe({ netns: LOCAL, port: PORT, timeoutMs: 1500, interfaceName: dev }).probe(TARGET);

  it('reaches the target through each uplink independently', async () => {
    const a = await probeVia('a0'); const b = await probeVia('b0');
    expect(a, JSON.stringify(a)).toMatchObject({ outcome: 'connected' });
    expect(b, JSON.stringify(b)).toMatchObject({ outcome: 'connected' });
  }, 15_000);

  it('reports only the broken uplink as failed when the other still works', async () => {
    await nsIp(PEER, ['link', 'set', 'a1', 'down']);
    expect((await probeVia('a0')).outcome).not.toBe('connected');
    expect((await probeVia('b0')).outcome).toBe('connected');
    await nsIp(PEER, ['link', 'set', 'a1', 'up']);
  }, 15_000);

  it('does not report success for a device that does not exist', async () => {
    const r = await probeVia('nope0');
    expect(r.outcome).not.toBe('connected');
  }, 15_000);

  it('reports an administratively down uplink as not connected', async () => {
    await nsIp(LOCAL, ['link', 'set', 'b0', 'down']);
    expect((await probeVia('b0')).outcome).not.toBe('connected');
    await nsIp(LOCAL, ['link', 'set', 'b0', 'up']);
  }, 15_000);

  it('uses candidate-link DNS and performs proxy-free HTTPS verification inside the namespace', async () => {
    const tcp = await new LinuxTcpDestinationProbe({
      netns: LOCAL,
      port: PORT + 1,
      timeoutMs: 1_500,
      interfaceName: 'a0',
    }).probe('10.1.0.2');
    expect(tcp, JSON.stringify(tcp)).toMatchObject({ outcome: 'connected' });
    const realRunner = new ExecFileProbeCommandRunner();
    const runner = {
      run: async (file: string, args: readonly string[], options: { timeoutMs: number }): Promise<ProbeCommandResult> => {
        if (file === 'resolvectl') {
          return { stdout: 'localhost IN A 10.1.0.2\\n', stderr: '', exitCode: 0, timedOut: false };
        }
        const curlArgs = [...args];
        if (curlArgs.includes('curl')) curlArgs.push('--verbose');
        return realRunner.run(file, curlArgs, options);
      },
    };
    const probe = new LinuxHttpsDestinationProbe({
      netns: LOCAL,
      interfaceName: 'a0',
      port: PORT + 1,
      timeoutMs: 5_000,
      ignoreEnvironmentProxy: true,
      runner,
    });
    const result = await probe.probe('localhost', PORT + 1);
    // The test certificate is deliberately not trusted. Reaching this result proves
    // DNS supplied the private IP and a real bound TLS attempt occurred, while the
    // verifier still rejects the invalid certificate.
    expect(result, JSON.stringify(result)).toMatchObject({
      outcome: 'tls-failed',
      ip: '10.1.0.2',
      interface: 'a0',
    });
  }, 15_000);
});
