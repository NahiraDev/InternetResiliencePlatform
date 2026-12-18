import { describe, expect, it, vi } from 'vitest';
import {
  WireGuardProvider,
  type CommandRunner,
  type WireGuardCredentialStore,
} from './wireguard.js';
import type { TunnelConfiguration } from './index.js';

const PRIVATE_KEY = `${'A'.repeat(43)}=`;
const PUBLIC_KEY = `${'B'.repeat(43)}=`;

function config(): TunnelConfiguration {
  return {
    endpoint: {
      host: '198.51.100.10',
      port: 51820,
      protocol: 'wireguard',
      addressFamily: 'ipv4',
      metadata: {},
    },
    routingMode: 'fullTunnel',
    scope: 'system',
    dnsMode: 'insideTunnel',
    authentication: { type: 'key', credentialRef: 'cred:client' },
    credentialRef: 'cred:client',
    securityProfile: 'strict',
    capabilities: [
      'ipv4',
      'udp',
      'fullTunnel',
      'systemWide',
      'authentication',
      'keepalive',
      'reconnect',
      'healthCheck',
    ],
    keepalive: { enabled: true, intervalMs: 25_000, timeoutMs: 5_000 },
    mtu: { validationStatus: 'valid' },
    timeoutMs: 30_000,
    retryLimit: 2,
  };
}

class FakeRunner implements CommandRunner {
  readonly calls: Array<{ command: string; args: string[]; stdin?: string }> = [];
  private readonly responses: Array<{ stdout: string; stderr: string; exitCode: number }> = [];
  queue(response: { stdout: string; stderr: string; exitCode: number }): void {
    this.responses.push(response);
  }
  async run(command: string, args: string[], options: { stdin?: string } = {}) {
    this.calls.push({
      command,
      args: [...args],
      ...(options.stdin === undefined ? {} : { stdin: options.stdin }),
    });
    return this.responses.shift() ?? { stdout: '', stderr: '', exitCode: 0 };
  }
}

const credentialStore: WireGuardCredentialStore = { getPrivateKey: vi.fn(async () => PRIVATE_KEY) };
const HEALTHY_INTERFACE = '3: irpwg0: <POINTOPOINT,UP,LOWER_UP> state UP\n';

function queueHealthyHandshake(runner: FakeRunner): void {
  const freshHandshakeSeconds = Math.floor(Date.now() / 1000) - 1;
  runner.queue({ stdout: `peerkey ${freshHandshakeSeconds}\n`, stderr: '', exitCode: 0 });
  runner.queue({ stdout: HEALTHY_INTERFACE, stderr: '', exitCode: 0 });
}

describe('WireGuardProvider', () => {
  it('creates a configured tunnel without persisting private key material', async () => {
    const provider = new WireGuardProvider({
      credentialStore,
      peer: { publicKey: PUBLIC_KEY, allowedIPs: ['0.0.0.0/0'] },
    });
    const tunnel = await provider.create(config());
    expect(tunnel.providerId).toBe('wireguard');
    expect(tunnel.configuration.credentialRef).toBe('cred:client');
    expect(JSON.stringify(tunnel)).not.toContain(PRIVATE_KEY);
  });

  it('clones all mutable tunnel configuration fields without sharing references', async () => {
    const provider = new WireGuardProvider({
      credentialStore,
      peer: { publicKey: PUBLIC_KEY, allowedIPs: ['0.0.0.0/0'] },
    });
    const input = config();
    input.endpoint.metadata = { source: 'test' };
    input.capabilities.push('killSwitch');
    input.mtu = {
      configuredMtu: 1420,
      effectiveMtu: 1400,
      validationStatus: 'valid',
    };
    input.routingMode = 'splitTunnel';
    input.splitTunnel = {
      includedDestinations: ['203.0.113.0/24'],
      excludedDestinations: ['10.0.0.0/8'],
      precedence: 'include',
      policyRef: 'policy:test',
    };
    input.metadata = { owner: 'test' };

    const tunnel = await provider.create(input);

    expect(tunnel.configuration.capabilities).toEqual(input.capabilities);
    expect(tunnel.configuration.capabilities).not.toBe(input.capabilities);
    expect(tunnel.configuration.mtu).toEqual(input.mtu);
    expect(tunnel.configuration.mtu).not.toBe(input.mtu);
    expect(tunnel.configuration.splitTunnel).toEqual(input.splitTunnel);
    expect(tunnel.configuration.splitTunnel?.includedDestinations).not.toBe(
      input.splitTunnel.includedDestinations,
    );
    expect(tunnel.configuration.endpoint.metadata).toEqual(input.endpoint.metadata);
    expect(tunnel.configuration.endpoint.metadata).not.toBe(input.endpoint.metadata);
    expect(tunnel.configuration.metadata).toEqual(input.metadata);
    expect(tunnel.configuration.metadata).not.toBe(input.metadata);

    input.capabilities.push('ipv6');
    input.mtu.configuredMtu = 1300;
    input.splitTunnel.includedDestinations.push('192.0.2.0/24');
    input.endpoint.metadata.source = 'mutated';
    input.metadata.owner = 'mutated';

    expect(tunnel.configuration.capabilities).not.toContain('ipv6');
    expect(tunnel.configuration.mtu.configuredMtu).toBe(1420);
    expect(tunnel.configuration.splitTunnel?.includedDestinations).toEqual(['203.0.113.0/24']);
    expect(tunnel.configuration.endpoint.metadata.source).toBe('test');
    expect(tunnel.configuration.metadata?.owner).toBe('test');
  });

  it('formats IPv6 WireGuard endpoints with brackets', async () => {
    const runner = new FakeRunner();
    runner.queue({ stdout: '', stderr: 'not found', exitCode: 1 });
    runner.queue({ stdout: '', stderr: '', exitCode: 0 });
    runner.queue({ stdout: '', stderr: '', exitCode: 0 });
    runner.queue({ stdout: '', stderr: '', exitCode: 0 });
    runner.queue({ stdout: '', stderr: '', exitCode: 0 });
    queueHealthyHandshake(runner);
    const input = config();
    input.endpoint = {
      ...input.endpoint,
      host: '2001:db8::10',
      addressFamily: 'ipv6',
    };
    const provider = new WireGuardProvider({
      commandRunner: runner,
      credentialStore,
      peer: { publicKey: PUBLIC_KEY, allowedIPs: ['::/0'] },
      addressCidr: 'fd00::2/64',
    });

    const tunnel = await provider.create(input);
    await provider.connect(tunnel);

    const wgSet = runner.calls.find((call) => call.command === 'sh');
    const endpointIndex = wgSet?.args.indexOf('endpoint') ?? -1;
    expect(endpointIndex).toBeGreaterThanOrEqual(0);
    expect(wgSet?.args[endpointIndex + 1]).toBe('[2001:db8::10]:51820');
  });

  it('rejects non-key authentication', async () => {
    const provider = new WireGuardProvider({
      credentialStore,
      peer: { publicKey: PUBLIC_KEY, allowedIPs: ['0.0.0.0/0'] },
    });
    await expect(
      provider.create({ ...config(), authentication: { type: 'token' } }),
    ).rejects.toThrow(/key-based authentication/);
  });

  it('rejects key authentication without a credential reference', async () => {
    const provider = new WireGuardProvider({
      credentialStore,
      peer: { publicKey: PUBLIC_KEY, allowedIPs: ['0.0.0.0/0'] },
    });
    const { credentialRef: _credentialRef, ...withoutCredential } = config();
    await expect(provider.create(withoutCredential)).rejects.toThrow(/credential reference/);
  });

  it('generates and derives key material without exposing the private key in arguments', async () => {
    const runner = new FakeRunner();
    runner.queue({ stdout: `${PRIVATE_KEY}\n`, stderr: '', exitCode: 0 });
    runner.queue({ stdout: `${PUBLIC_KEY}\n`, stderr: '', exitCode: 0 });
    const keys = await WireGuardProvider.generateKeyPair(runner);
    expect(keys).toEqual({ privateKey: PRIVATE_KEY, publicKey: PUBLIC_KEY });
    expect(runner.calls[0]?.args).toEqual(['genkey']);
    expect(runner.calls[1]?.args).toEqual(['pubkey']);
    expect(runner.calls[1]?.stdin).toContain(PRIVATE_KEY);
    expect(runner.calls[1]?.args).not.toContain(PRIVATE_KEY);
  });

  it('connects only after a verified fresh handshake and interface state', async () => {
    const runner = new FakeRunner();
    runner.queue({ stdout: '', stderr: 'not found', exitCode: 1 });
    runner.queue({ stdout: '', stderr: '', exitCode: 0 });
    runner.queue({ stdout: '', stderr: '', exitCode: 0 });
    runner.queue({ stdout: '', stderr: '', exitCode: 0 });
    runner.queue({ stdout: '', stderr: '', exitCode: 0 });
    queueHealthyHandshake(runner);
    const provider = new WireGuardProvider({
      commandRunner: runner,
      credentialStore,
      peer: { publicKey: PUBLIC_KEY, allowedIPs: ['0.0.0.0/0'], endpoint: '198.51.100.10:51820' },
      addressCidr: '10.99.0.2/24',
    });
    const tunnel = await provider.create(config());
    const connection = await provider.connect(tunnel);
    expect(connection.state).toBe('connected');
    expect(runner.calls.map((call) => call.command)).toEqual([
      'ip',
      'ip',
      'sh',
      'ip',
      'ip',
      'wg',
      'ip',
    ]);
    const setCall = runner.calls.find((call) => call.command === 'sh');
    // The key reaches `wg` on stdin: not in argv, and never in a file for a confined `wg` to refuse.
    expect(setCall?.args.slice(2, 4)).toEqual(['sh', 'set']);
    expect(setCall?.args).toContain('private-key');
    expect(setCall?.args[setCall.args.indexOf('private-key') + 1]).toBe('/dev/stdin');
    expect(setCall?.args.join(' ')).not.toContain(PRIVATE_KEY);
    expect(setCall?.stdin).toBe(`${PRIVATE_KEY}\n`);
  });

  it('identifies the actual interface established for a connected tunnel', async () => {
    const runner = new FakeRunner();
    runner.queue({ stdout: '', stderr: 'not found', exitCode: 1 });
    runner.queue({ stdout: '', stderr: '', exitCode: 0 });
    runner.queue({ stdout: '', stderr: '', exitCode: 0 });
    runner.queue({ stdout: '', stderr: '', exitCode: 0 });
    runner.queue({ stdout: '', stderr: '', exitCode: 0 });
    queueHealthyHandshake(runner);
    const provider = new WireGuardProvider({
      commandRunner: runner,
      credentialStore,
      peer: { publicKey: PUBLIC_KEY, allowedIPs: ['0.0.0.0/0'], endpoint: '198.51.100.10:51820' },
      addressCidr: '10.99.0.2/24',
    });
    const tunnel = await provider.create(config());
    await provider.connect(tunnel);

    // Inspecting identity names the exact interface this provider bound to the tunnel,
    // with the ownership status of that interface.
    runner.queue({ stdout: HEALTHY_INTERFACE, stderr: '', exitCode: 0 });
    runner.queue({ stdout: `${PUBLIC_KEY}\n`, stderr: '', exitCode: 0 });
    await expect(provider.inspectInterfaceIdentity(tunnel.id)).resolves.toEqual({
      tunnelId: tunnel.id,
      interfaceName: 'irpwg0',
      status: 'owned',
    });

    // An unknown tunnel has no established identity.
    await expect(provider.inspectInterfaceIdentity('wg-unknown')).resolves.toBeUndefined();
  });

  it('classifies a fresh WireGuard handshake and interface as healthy', async () => {
    const runner = new FakeRunner();
    const provider = new WireGuardProvider({
      commandRunner: runner,
      credentialStore,
      peer: { publicKey: PUBLIC_KEY, allowedIPs: ['0.0.0.0/0'] },
    });
    const tunnel = await provider.create(config());
    const runtime = (
      provider as unknown as {
        runtime: Map<string, { interfaceName: string; connectionId: string; connectedAt: string }>;
      }
    ).runtime;
    runtime.set(tunnel.id, {
      interfaceName: 'irpwg0',
      connectionId: 'test-connection',
      connectedAt: new Date().toISOString(),
    });
    queueHealthyHandshake(runner);
    const health = await provider.healthCheck(tunnel);
    expect(health.status).toBe('healthy');
    expect(health.handshake).toBe(true);
  });

  it('reads cumulative RX/TX counters only for the configured active WireGuard peer', async () => {
    const runner = new FakeRunner();
    const provider = new WireGuardProvider({
      commandRunner: runner,
      credentialStore,
      peer: { publicKey: PUBLIC_KEY, allowedIPs: ['10.0.0.0/8'] },
    });
    const tunnel = await provider.create(config());
    const runtime = (
      provider as unknown as {
        runtime: Map<string, { interfaceName: string; connectionId: string; connectedAt: string }>;
      }
    ).runtime;
    runtime.set(tunnel.id, {
      interfaceName: 'irpwg0',
      connectionId: 'test-connection',
      connectedAt: new Date().toISOString(),
    });

    runner.queue({ stdout: `${PUBLIC_KEY}\t123456\t654321\n`, stderr: '', exitCode: 0 });
    await expect(provider.readTransferCounters(tunnel.id)).resolves.toEqual({
      bytesReceived: 123456,
      bytesSent: 654321,
    });
    expect(runner.calls.at(-1)).toMatchObject({
      command: 'wg',
      args: ['show', 'irpwg0', 'transfer'],
    });
  });

  it('rejects unknown tunnels, unexpected peers, malformed and unsafe transfer counters', async () => {
    const runner = new FakeRunner();
    const provider = new WireGuardProvider({
      commandRunner: runner,
      credentialStore,
      peer: { publicKey: PUBLIC_KEY, allowedIPs: ['10.0.0.0/8'] },
    });
    await expect(provider.readTransferCounters('unknown-tunnel')).rejects.toThrow(/not active/);

    const tunnel = await provider.create(config());
    const runtime = (
      provider as unknown as {
        runtime: Map<string, { interfaceName: string; connectionId: string; connectedAt: string }>;
      }
    ).runtime;
    runtime.set(tunnel.id, {
      interfaceName: 'irpwg0',
      connectionId: 'test-connection',
      connectedAt: new Date().toISOString(),
    });

    runner.queue({ stdout: `${'C'.repeat(43)}= 10 20\n`, stderr: '', exitCode: 0 });
    await expect(provider.readTransferCounters(tunnel.id)).rejects.toThrow(/configured peer/);
    runner.queue({ stdout: `${PUBLIC_KEY} nope 20\n`, stderr: '', exitCode: 0 });
    await expect(provider.readTransferCounters(tunnel.id)).rejects.toThrow(/malformed/);
    runner.queue({ stdout: `${PUBLIC_KEY} 9007199254740992 20\n`, stderr: '', exitCode: 0 });
    await expect(provider.readTransferCounters(tunnel.id)).rejects.toThrow(/safe integer/);
    runner.queue({ stdout: '', stderr: 'permission denied', exitCode: 1 });
    await expect(provider.readTransferCounters(tunnel.id)).rejects.toThrow(/permission denied/);
  });

  it('cleans up a newly created interface when connect fails', async () => {
    const runner = new FakeRunner();
    runner.queue({ stdout: '', stderr: 'not found', exitCode: 1 });
    runner.queue({ stdout: '', stderr: '', exitCode: 0 });
    runner.queue({ stdout: '', stderr: 'permission denied', exitCode: 1 });
    runner.queue({ stdout: '', stderr: '', exitCode: 0 });
    const provider = new WireGuardProvider({
      commandRunner: runner,
      credentialStore,
      peer: { publicKey: PUBLIC_KEY, allowedIPs: ['0.0.0.0/0'] },
    });
    const tunnel = await provider.create(config());
    await expect(provider.connect(tunnel)).rejects.toThrow(
      /permission denied|WireGuard operation failed/,
    );
    expect(runner.calls.at(-1)?.args).toEqual(['link', 'del', 'dev', 'irpwg0']);
    // The key is only ever handed to `wg` on stdin, never in a command line.
    expect(
      runner.calls.some((call) => `${call.command} ${call.args.join(' ')}`.includes(PRIVATE_KEY)),
    ).toBe(false);
    expect(runner.calls.filter((call) => call.stdin?.includes(PRIVATE_KEY))).toHaveLength(1);
  });
});
