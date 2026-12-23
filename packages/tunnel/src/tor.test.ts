import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type { Tunnel, TunnelConfiguration } from './index.js';
import { tunnelErrors } from './index.js';
import { TorProvider, socks5ConnectProbe, type EgressVerificationResult } from './tor.js';

class FakeChild extends EventEmitter {
  readonly pid = 4242;
  readonly stdout = new EventEmitter();
  readonly stderr = Object.assign(new EventEmitter(), {
    setEncoding: vi.fn(),
  });
  kill = vi.fn(() => {
    this.exitCode = 0;
    this.emit('exit', 0);
    return true;
  });
  exitCode: number | null = null;
  emitBootstrap(progress: number, tag = 'done'): void {
    this.stderr.emit('data', `Bootstrapped ${progress}% (${tag})\n`);
  }
  crash(code = 1): void {
    this.exitCode = code;
    this.emit('exit', code);
  }
}

function fakeSpawn(child: FakeChild) {
  const fn = vi.fn(
    async (_command: string, _args: string[]) => child as unknown as ChildProcessWithoutNullStreams,
  );
  return fn;
}

function config(overrides: Partial<TunnelConfiguration> = {}): TunnelConfiguration {
  return {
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
    ...overrides,
  };
}

const verified: EgressVerificationResult = {
  verified: true,
  method: 'external-tcp-destination',
  destination: 'check.torproject.org:443',
  latencyMs: 800,
  checkedAt: new Date().toISOString(),
};

async function connectedProvider(child: FakeChild, overrides = {}) {
  const provider = new TorProvider({
    spawnProcess: fakeSpawn(child),
    verifyEgress: vi.fn(async () => verified),
    startupTimeoutMs: 2_000,
    ...overrides,
  });
  const tunnel = await provider.create(config());
  const connectPromise = provider.connect(tunnel);
  // Advance bootstrap until the supervisor observes completion.
  for (let i = 0; i < 30; i++) {
    child.emitBootstrap(100);
    await new Promise((r) => setTimeout(r, 20));
    if (provider.getRuntimeStatus(tunnel.id)?.ready === true) break;
  }
  const connection = await connectPromise;
  return { provider, tunnel, connection };
}

describe('TorProvider configuration', () => {
  it('defaults to zero-touch snowflake with an internal loopback SOCKS endpoint', async () => {
    const provider = new TorProvider();
    expect(provider.id).toBe('tor');
    expect(provider.protocol).toBe('socks5');
    expect(provider.supportedRoutingModes).toEqual(['proxyOnly']);
    expect(provider.supportedScopes).toEqual(['application', 'process']);
    expect(provider.capabilities).not.toContain('udp');
    expect(provider.socksEndpoint.host).toBe('127.0.0.1');
    const info = provider.capabilitiesInfo();
    expect(info.transports).toEqual(['snowflake']);
    expect(info.supportsUdp).toBe(false);
    expect(info.zeroTouch).toBe(true);
  });

  it('rejects unknown transports', () => {
    expect(() => new TorProvider({ transport: 'shadow' as never })).toThrowError(
      /Unsupported Tor transport/,
    );
  });

  it('requires operator bridge lines for non-snowflake transports', () => {
    expect(() => new TorProvider({ transport: 'obfs4' })).toThrowError(/bridge lines/);
    expect(
      () =>
        new TorProvider({
          transport: 'obfs4',
          bridgeLines: ['obfs4 198.51.100.9:443 FINGERPRINT cert=ABC iamtnt-ck=DEF mode=on'],
        }),
    ).not.toThrow();
  });

  it('forbids user-pasted bridges for snowflake', () => {
    expect(() => new TorProvider({ bridgeLines: ['obfs4 x y'] })).toThrowError(/not permitted/);
  });

  it('validates ports and timeouts', () => {
    expect(() => new TorProvider({ socksPort: 70_000 })).toThrowError(/socksPort/);
    expect(() => new TorProvider({ startupTimeoutMs: 0 })).toThrowError(/startupTimeoutMs/);
    expect(() => new TorProvider({ bootstrapTarget: 101 })).toThrowError(/bootstrapTarget/);
  });

  it('registers a tor.js export and keeps protocol status honest until real-network evidence', () => {
    const index = readFileSync(new URL('./index.ts', import.meta.url), 'utf8');
    expect(index).toContain("export * from './tor.js'");
    // AC: CI/package evidence is separate from physical-host verification.
    expect(index).toMatch(/'Tor Snowflake': 'not implemented'/);
  });
});

describe('TorProvider create', () => {
  it('rejects non-socks5 endpoints', async () => {
    const provider = new TorProvider();
    await expect(
      provider.create(config({ endpoint: { ...config().endpoint, protocol: 'wireguard' } })),
    ).rejects.toMatchObject({ code: 'TunnelUnsupportedProtocol' });
  });

  it('rejects full/system tunnel requests (no global always-on tunnel)', async () => {
    const provider = new TorProvider();
    await expect(provider.create(config({ routingMode: 'fullTunnel' }))).rejects.toMatchObject({
      classification: 'policyFailure',
    });
  });

  it('rejects configs that claim UDP capability', async () => {
    const provider = new TorProvider();
    await expect(
      provider.create(config({ capabilities: ['tcp', 'udp', 'proxyOnly'] })),
    ).rejects.toMatchObject({ code: 'TunnelCapabilityMismatch' });
  });
});

describe('TorProvider supervised connect lifecycle', () => {
  it('connects only after bootstrap completes AND external egress is verified', async () => {
    const child = new FakeChild();
    const verifyEgress = vi.fn(async () => verified);
    const provider = new TorProvider({
      spawnProcess: fakeSpawn(child),
      verifyEgress,
      startupTimeoutMs: 2_000,
    });
    const tunnel = await provider.create(config());
    const connectPromise = provider.connect(tunnel);
    await new Promise((r) => setTimeout(r, 20));
    // Bootstrap not complete yet -> verifier must not have run.
    expect(verifyEgress).not.toHaveBeenCalled();
    child.emitBootstrap(100, 'done');
    const connection = await connectPromise;
    expect(connection.state).toBe('connected');
    expect(connection.routeContext).toMatchObject({
      transport: 'snowflake',
      egressVerified: true,
      udpSupported: false,
    });
    expect(verifyEgress).toHaveBeenCalledTimes(1);
    expect(verifyEgress).toHaveBeenCalledWith(
      expect.objectContaining({ host: '127.0.0.1', protocol: 'socks5' }),
    );
    const status = provider.getRuntimeStatus(tunnel.id);
    expect(status).toMatchObject({ ready: true, pid: 4242 });
  });

  it('passes snowflake broker bootstrap args and safe-logging flags to the managed process', async () => {
    const child = new FakeChild();
    const spawnProcess = fakeSpawn(child);
    const provider = new TorProvider({ spawnProcess, verifyEgress: async () => verified });
    const tunnel = await provider.create(config());
    const p = provider.connect(tunnel);
    await new Promise((r) => setTimeout(r, 20));
    child.emitBootstrap(100);
    await p;
    const [, args] = spawnProcess.mock.calls[0]!;
    const argv = args.join(' ');
    expect(argv).toContain('snowflake socks 127.0.0.1:44343');
    expect(argv).toContain('broker.snowflake.me');
    expect(argv).toContain('--SafeLogging');
    expect(argv).toContain('--UseBridges');
    expect(argv).toContain('--Dormant');
    // Internal-only endpoint, never a user-facing manual proxy setting.
    expect(args).toContain('127.0.0.1:9050');
  });

  it('fails with no fake ready state when egress cannot be verified', async () => {
    const child = new FakeChild();
    const provider = new TorProvider({
      spawnProcess: fakeSpawn(child),
      verifyEgress: async () => ({
        verified: false,
        method: 'failed',
        error: 'broker unreachable',
        checkedAt: new Date().toISOString(),
      }),
      startupTimeoutMs: 2_000,
    });
    const tunnel = await provider.create(config());
    const p = provider.connect(tunnel);
    await new Promise((r) => setTimeout(r, 20));
    child.emitBootstrap(100);
    await expect(p).rejects.toMatchObject({ code: 'TorEgressVerificationFailed', retryable: true });
    expect(provider.getRuntimeStatus(tunnel.id)).toBeUndefined();
    // Cleaned up the failed process.
    expect(child.kill).toHaveBeenCalled();
  });

  it('times out bootstrap without volunteers/broker rather than claiming readiness', async () => {
    const child = new FakeChild();
    const provider = new TorProvider({
      spawnProcess: fakeSpawn(child),
      verifyEgress: async () => verified,
      startupTimeoutMs: 1_000,
    });
    const tunnel = await provider.create(config());
    await expect(provider.connect(tunnel)).rejects.toMatchObject({ code: 'TorBootstrapTimeout' });
  });

  it('reports crash during bootstrap with sanitized stderr tail', async () => {
    const child = new FakeChild();
    const provider = new TorProvider({
      spawnProcess: fakeSpawn(child),
      verifyEgress: async () => verified,
      startupTimeoutMs: 2_000,
    });
    const tunnel = await provider.create(config());
    const p = provider.connect(tunnel);
    await new Promise((r) => setTimeout(r, 20));
    child.stderr.emit('data', 'Bootstrapped 5% (fetching-status)\n');
    child.stderr.emit('data', 'Connection to bridge failed\n');
    child.crash(3);
    await expect(p).rejects.toMatchObject({ code: 'TorCrashedDuringBootstrap' });
  });

  it('rejects concurrent connect on the same runtime', async () => {
    const child = new FakeChild();
    const { provider, tunnel } = await connectedProvider(child);
    await expect(provider.connect(tunnel)).rejects.toMatchObject({ code: 'TunnelStateConflict' });
  });

  it('disconnect stops the supervised process and clears runtime state', async () => {
    const child = new FakeChild();
    const { provider, tunnel, connection } = await connectedProvider(child);
    await provider.disconnect(connection, 5_000);
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    expect(provider.getRuntimeStatus(tunnel.id)).toBeUndefined();
  });

  it('healthCheck degrades when the supervised process crashes after connect', async () => {
    const child = new FakeChild();
    const { provider, tunnel } = await connectedProvider(child);
    child.crash(1);
    const health = await provider.healthCheck(tunnel);
    expect(health).toMatchObject({ status: 'degraded', connectivity: false });
  });

  it('healthCheck re-verifies egress while healthy', async () => {
    const child = new FakeChild();
    const verifyEgress = vi.fn(async () => verified);
    const { provider, tunnel } = await connectedProvider(child, { verifyEgress });
    const before = verifyEgress.mock.calls.length;
    const health = await provider.healthCheck(tunnel);
    expect(health).toMatchObject({ status: 'healthy', leakProtection: 'protected' });
    expect(verifyEgress.mock.calls.length).toBe(before + 1);
  });

  it('rotateProxy signals a different volunteer without restarting the daemon', async () => {
    const child = new FakeChild();
    const { provider, tunnel } = await connectedProvider(child);
    const result = await provider.rotateProxy(tunnel.id);
    expect(result.rotated).toBe(true);
    expect(result.rotations).toBe(1);
    expect(provider.getRuntimeStatus(tunnel.id)).toMatchObject({ proxyRotations: 1 });
  });

  it('rotateProxy fails for unknown tunnels', async () => {
    const provider = new TorProvider();
    await expect(provider.rotateProxy('missing')).rejects.toMatchObject({
      code: 'TunnelStateConflict',
    });
  });

  it('destroy is idempotent', async () => {
    const child = new FakeChild();
    const { provider, tunnel } = await connectedProvider(child);
    await provider.destroy(tunnel);
    await expect(provider.destroy(tunnel)).resolves.toBeUndefined();
  });
});

describe('socks5ConnectProbe', () => {
  it('performs a full SOCKS5 handshake with remote hostname resolution', async () => {
    const net = await import('node:net');
    const received: Buffer[] = [];
    const server = net.createServer((socket) => {
      socket.on('data', (chunk) => {
        received.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        if (received.length === 1) socket.write(Buffer.from([0x05, 0x00]));
        else socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    try {
      await socks5ConnectProbe(
        { host: '127.0.0.1', port, protocol: 'socks5', addressFamily: 'ipv4', metadata: {} },
        { host: 'example.org', port: 443 },
        2_000,
      );
      const request = received[1]!;
      // ATYP=0x03 domain name => Tor remote DNS semantics preserved.
      expect(request[3]).toBe(0x03);
      expect(request.toString('latin1')).toContain('example.org');
    } finally {
      server.close();
    }
  });

  it('surfaces CONNECT refusals as errors', async () => {
    const net = await import('node:net');
    let seen = 0;
    const server = net.createServer((socket) => {
      socket.on('data', () => {
        seen += 1;
        if (seen === 1) socket.write(Buffer.from([0x05, 0x00]));
        else socket.write(Buffer.from([0x05, 0x02, 0, 0, 0, 0, 0, 0]));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    try {
      await expect(
        socks5ConnectProbe(
          { host: '127.0.0.1', port, protocol: 'socks5', addressFamily: 'ipv4', metadata: {} },
          { host: 'example.org', port: 443 },
          2_000,
        ),
      ).rejects.toThrow(/CONNECT refused/);
    } finally {
      server.close();
    }
  });

  it('validates destination inputs', async () => {
    await expect(
      socks5ConnectProbe(
        { host: '127.0.0.1', port: 1, protocol: 'socks5', addressFamily: 'ipv4', metadata: {} },
        { host: '', port: 443 },
        1_000,
      ),
    ).rejects.toThrow(/Invalid verification destination/);
    await expect(
      socks5ConnectProbe(
        { host: '127.0.0.1', port: 1, protocol: 'socks5', addressFamily: 'ipv4', metadata: {} },
        { host: 'ok.example', port: 70_000 },
        1_000,
      ),
    ).rejects.toThrow(/port/);
  });
});

describe('provider registry integration', () => {
  it('is discoverable through the canonical TunnelProviderRegistry', async () => {
    const { TunnelProviderRegistry } = await import('./index.js');
    const registry = new TunnelProviderRegistry();
    const provider = new TorProvider();
    registry.register(provider);
    expect(registry.get('tor')).toBe(provider);
    expect(registry.findByCapabilities(['tcp', 'proxyOnly']).map((p) => p.id)).toContain('tor');
    expect(registry.findByCapabilities(['udp']).map((p) => p.id)).not.toContain('tor');
  });

  it('preserves tunnelErrors contract codes used by rollback/recovery', () => {
    expect(tunnelErrors.policy('x').classification).toBe('policyFailure');
    expect(tunnelErrors.dependency('x').retryable).toBe(true);
  });
});

// Silence unused-type lint for Tunnel in some TS versions.
export type _TunnelRef = Tunnel;
