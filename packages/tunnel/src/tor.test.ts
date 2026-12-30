import { EventEmitter } from 'node:events';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import tls from 'node:tls';
import net from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type { Endpoint, Tunnel, TunnelConfiguration } from './index.js';
import { tunnelErrors } from './index.js';
import {
  DEFAULT_SNOWFLAKE_BROKER_URL,
  TorProvider,
  signalTorNewNym,
  socks5ConnectProbe,
  socks5TlsProbe,
  verifyDestinationThroughSocks5,
  type EgressVerificationResult,
  type TorProviderOptions,
} from './tor.js';

// Test-only self-signed certificate (CN=localhost, SAN DNS:localhost/IP:127.0.0.1).
const TEST_TLS_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgDPUma35T61QGXXfA
t4lXWiO5ZbzMR0YaNIhKU9Lxd8ShRANCAARdFpJroHzjMzo67T2G0BhMYj83p+S3
/d/+5k67W7wYvw5Aj8Gq87hMNB6TwiafWi7FPYX6gJjafo1wYmMrT43d
-----END PRIVATE KEY-----`;
const TEST_TLS_CERT = `-----BEGIN CERTIFICATE-----
MIIBmDCCAT+gAwIBAgIUaKS5tQ8WGEm0UL50GQ44x+7K74kwCgYIKoZIzj0EAwIw
FDESMBAGA1UEAwwJbG9jYWxob3N0MB4XDTI2MTIyMzE5NDgxOVoXDTM2MTIyMDE5
NDgxOVowFDESMBAGA1UEAwwJbG9jYWxob3N0MFkwEwYHKoZIzj0CAQYIKoZIzj0D
AQcDQgAEXRaSa6B84zM6Ou09htAYTGI/N6fkt/3f/uZOu1u8GL8OQI/BqvO4TDQe
k8Imn1ouxT2F+oCY2n6NcGJjK0+N3aNvMG0wHQYDVR0OBBYEFIJjbp9R+mINc2gg
ivzz8jxqbGzBMB8GA1UdIwQYMBaAFIJjbp9R+mINc2ggivzz8jxqbGzBMA8GA1Ud
EwEB/wQFMAMBAf8wGgYDVR0RBBMwEYIJbG9jYWxob3N0hwR/AAABMAoGCCqGSM49
BAMCA0cAMEQCIGYqcFLDyUjnMopt7otrDRDg/4Jkvk+utbyn43Y9oLepAiAgdStk
rpf+5MQ4KmMv8xIItqUuSLPnoKZtT/AJj3ACJA==
-----END CERTIFICATE-----`;

const roots: string[] = [];
const tempRoot = (): string => {
  const root = mkdtempSync(join(tmpdir(), 'irp-tor-'));
  roots.push(root);
  return root;
};

afterEach(() => {
  vi.restoreAllMocks();
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await delay(10);
  }
  throw new Error('timed out waiting for condition');
}

class FakeChild extends EventEmitter {
  readonly stdout = new EventEmitter();
  readonly stderr: EventEmitter & { setEncoding: (encoding: string) => void };
  exitCode: number | null = null;
  readonly kill = vi.fn((_signal?: string) => {
    if (this.exitCode === null) {
      this.exitCode = 0;
      this.emit('exit', 0, null);
    }
    return true;
  });

  constructor(readonly pid = 4242) {
    super();
    this.stderr = Object.assign(new EventEmitter(), { setEncoding: vi.fn() });
  }

  emitBootstrap(progress: number, tag = 'done'): void {
    this.stderr.emit('data', `Bootstrapped ${progress}% (${tag})\n`);
  }

  crash(code = 1): void {
    if (this.exitCode !== null) return;
    this.exitCode = code;
    this.emit('exit', code, null);
  }
}

function spawnReturning(...children: FakeChild[]) {
  const queue = [...children];
  return vi.fn(async (_command: string, _args: string[]) => {
    const next = queue.shift();
    if (!next) throw new Error('no fake child available');
    return next as unknown as ChildProcessWithoutNullStreams;
  });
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

const unverified: EgressVerificationResult = {
  verified: false,
  method: 'failed',
  error: 'broker unreachable',
  checkedAt: new Date().toISOString(),
};

interface ProviderHarness {
  provider: TorProvider;
  root: string;
  verifyEgress: ReturnType<typeof vi.fn>;
  spawnProcess: ReturnType<typeof spawnReturning>;
  children: FakeChild[];
}

function makeProvider(
  overrides: TorProviderOptions = {},
  children: FakeChild[] = [new FakeChild()],
): ProviderHarness {
  const root = overrides.dataDirectoryRoot ?? tempRoot();
  const verifyEgress = vi.fn(overrides.verifyEgress ?? (async () => verified));
  const spawnProcess = spawnReturning(...children);
  const provider = new TorProvider({
    ...overrides,
    dataDirectoryRoot: root,
    verifyEgress,
    spawnProcess: overrides.spawnProcess ?? spawnProcess,
    startupTimeoutMs: overrides.startupTimeoutMs ?? 2_000,
    restartBackoffMs: overrides.restartBackoffMs ?? 10,
    maxRestartBackoffMs: overrides.maxRestartBackoffMs ?? 40,
  });
  return { provider, root, verifyEgress, spawnProcess, children };
}

async function startConnect(
  provider: TorProvider,
  tunnel: Tunnel,
  child: FakeChild,
): Promise<ReturnType<TorProvider['connect']>> {
  const promise = provider.connect(tunnel);
  await waitFor(
    () =>
      provider.getRuntimeStatus(tunnel.id) !== undefined &&
      child.stderr.listenerCount('data') > 0,
  );
  child.emitBootstrap(100);
  return promise;
}

async function connectedProvider(
  overrides: TorProviderOptions = {},
  overridesConfig: Partial<TunnelConfiguration> = {},
) {
  const harness = makeProvider(overrides);
  const tunnel = await harness.provider.create(config(overridesConfig));
  const connection = await startConnect(harness.provider, tunnel, harness.children[0]!);
  return { ...harness, tunnel, connection };
}

describe('TorProvider configuration', () => {
  it('defaults to zero-touch snowflake with an internal loopback SOCKS endpoint', () => {
    const provider = new TorProvider();
    expect(provider.id).toBe('tor');
    expect(provider.type).toBe('proxy');
    expect(provider.protocol).toBe('socks5');
    expect(provider.supportedRoutingModes).toEqual(['proxyOnly']);
    expect(provider.supportedScopes).toEqual(['application', 'process']);
    expect(provider.capabilities).not.toContain('udp');
    expect(provider.capabilities).not.toContain('fullTunnel');
    expect(provider.endpoints[0]).toMatchObject({
      host: '127.0.0.1',
      protocol: 'socks5',
      metadata: { managed: true, transport: 'snowflake', dynamicPort: true },
    });
    const info = provider.capabilitiesInfo();
    expect(info).toMatchObject({
      protocols: ['socks5'],
      transports: ['snowflake'],
      supportsUdp: false,
      zeroTouch: true,
      dataDirectoryRoot: '/var/lib/irp/tor',
    });
    // Constructing a provider must not touch the filesystem (default root needs root perms).
    expect(existsSync('/var/lib/irp/tor')).toBe(false);
  });

  it('rejects unknown transports', () => {
    expect(() => new TorProvider({ transport: 'shadow' as never })).toThrowError(
      /Unsupported Tor transport/,
    );
  });

  it('requires operator bridge lines for non-snowflake transports', () => {
    expect(() => new TorProvider({ transport: 'obfs4' })).toThrowError(/bridge lines/);
    expect(() => new TorProvider({ transport: 'webtunnel', bridgeLines: [] })).toThrowError(
      /bridge lines/,
    );
    expect(
      () =>
        new TorProvider({
          transport: 'obfs4',
          bridgeLines: ['obfs4 198.51.100.9:443 FINGERPRINT cert=ABC iamtnt-ck=DEF mode=on'],
        }),
    ).not.toThrow();
    expect(
      () =>
        new TorProvider({
          transport: 'webtunnel',
          bridgeLines: ['webtunnel 192.0.2.10:443 AAAABBBBCCCC url=https://example.org/'],
        }),
    ).not.toThrow();
  });

  it('validates bridge lines and forbids user-pasted bridges for snowflake', () => {
    expect(() => new TorProvider({ bridgeLines: ['obfs4 x y'] })).toThrowError(/not permitted/);
    expect(
      () => new TorProvider({ transport: 'obfs4', bridgeLines: ['webtunnel 192.0.2.10:443 x'] }),
    ).toThrowError(/must start with 'obfs4 '/);
    expect(
      () => new TorProvider({ transport: 'obfs4', bridgeLines: ['obfs4 1.2.3.4\nInjected'] }),
    ).toThrowError(/invalid characters/);
    expect(
      () =>
        new TorProvider({
          transport: 'obfs4',
          bridgeLines: Array.from({ length: 9 }, (_, i) => `obfs4 192.0.2.${i}:443 x`),
        }),
    ).toThrowError(/at most 8 bridge lines/);
  });

  it('validates brokered snowflake parameters', () => {
    expect(() => new TorProvider({ snowflakeBrokerUrl: 'http://broker.example/' })).toThrowError(
      /https URL/,
    );
    expect(
      () => new TorProvider({ snowflakeBrokerUrl: 'https://user:pass@broker.example/' }),
    ).toThrowError(/without credentials/);
    expect(() => new TorProvider({ snowflakeFronts: 'bad host' })).toThrowError(/invalid host/);
    expect(() => new TorProvider({ snowflakeFronts: 'front.example:70000' })).toThrowError(
      /invalid port/,
    );
    expect(() => new TorProvider({ snowflakeIce: 'http://stun.example' })).toThrowError(
      /invalid STUN/,
    );
    expect(() => new TorProvider({ snowflakeIce: 'stun:stun.example:99999' })).toThrowError(
      /invalid port/,
    );
    expect(
      () =>
        new TorProvider({
          snowflakeBrokerUrl: 'https://broker.example.test/',
          snowflakeFronts: 'front-a.example:443,front-b.example',
          snowflakeIce: 'stun:stun.example:3478',
        }),
    ).not.toThrow();
  });

  it('validates executable, directory and timing options', () => {
    expect(() => new TorProvider({ socksPort: 70_000 })).toThrowError(/socksPort/);
    expect(() => new TorProvider({ controlPort: 0 })).toThrowError(/controlPort/);
    expect(() => new TorProvider({ socksPort: 9050, controlPort: 9050 })).toThrowError(/different/);
    expect(() => new TorProvider({ startupTimeoutMs: 0 })).toThrowError(/startupTimeoutMs/);
    expect(() => new TorProvider({ verifyTimeoutMs: -1 })).toThrowError(/verifyTimeoutMs/);
    expect(() => new TorProvider({ bootstrapTarget: 101 })).toThrowError(/bootstrapTarget/);
    expect(() => new TorProvider({ bootstrapTarget: 0 })).toThrowError(/bootstrapTarget/);
    expect(() => new TorProvider({ maxRestartAttempts: -1 })).toThrowError(/maxRestartAttempts/);
    expect(() => new TorProvider({ maxRestartAttempts: 51 })).toThrowError(/maxRestartAttempts/);
    expect(() => new TorProvider({ restartBackoffMs: 100, maxRestartBackoffMs: 50 })).toThrowError(
      /maxRestartBackoffMs/,
    );
    expect(() => new TorProvider({ dataDirectoryRoot: 'relative/root' })).toThrowError(
      /absolute path/,
    );
    expect(() => new TorProvider({ torPath: './tor' })).toThrowError(/command name or absolute/);
    expect(() => new TorProvider({ torPath: 'tor --flag' })).toThrowError(/without whitespace/);
    expect(() => new TorProvider({ transportExecutable: 'snowflake-client' })).toThrowError(
      /absolute path/,
    );
  });

  it('only allows external verification destinations', () => {
    for (const host of [
      '127.0.0.1',
      '10.0.0.1',
      '172.16.5.1',
      '192.168.1.9',
      '169.254.1.1',
      '100.64.0.1',
      '::1',
      'fd00::1',
      'localhost',
      'service.local',
      'router.internal',
      '0.0.0.0',
    ]) {
      expect(
        () => new TorProvider({ verificationDestinations: [{ host, port: 443 }] }),
      ).toThrowError(/external hosts/);
    }
    expect(
      () => new TorProvider({ verificationDestinations: [{ host: 'example.org', port: 0 }] }),
    ).toThrowError(/verification destination port/);
    expect(
      () => new TorProvider({ verificationDestinations: [{ host: 'example.org', port: 443 }] }),
    ).not.toThrow();
  });

  it('registers a tor.js export and keeps protocol status honest until real-network evidence', () => {
    const index = readFileSync(new URL('./index.ts', import.meta.url), 'utf8');
    expect(index).toContain("export * from './tor.js'");
    // AC: CI/package evidence is separate from physical-host verification.
    expect(index).toMatch(/'Tor Snowflake': 'implemented'/);
  });
});

describe('TorProvider create', () => {
  it('rejects non-socks5 and non-loopback endpoints', async () => {
    const provider = new TorProvider({ dataDirectoryRoot: tempRoot() });
    await expect(
      provider.create(config({ endpoint: { ...config().endpoint, protocol: 'wireguard' } })),
    ).rejects.toMatchObject({ code: 'TunnelUnsupportedProtocol' });
    await expect(
      provider.create(config({ endpoint: { ...config().endpoint, host: '198.51.100.5' } })),
    ).rejects.toMatchObject({ code: 'TunnelConfigurationError' });
  });

  it('rejects full/system tunnel requests (no global always-on tunnel)', async () => {
    const provider = new TorProvider({ dataDirectoryRoot: tempRoot() });
    await expect(provider.create(config({ routingMode: 'fullTunnel' }))).rejects.toMatchObject({
      classification: 'policyFailure',
    });
    await expect(
      provider.create(
        config({
          routingMode: 'splitTunnel',
          splitTunnel: {
            includedDestinations: ['10.0.0.0/8'],
            excludedDestinations: [],
            precedence: 'include',
          },
        }),
      ),
    ).rejects.toMatchObject({ classification: 'policyFailure' });
  });

  it('rejects configs that claim UDP capability', async () => {
    const provider = new TorProvider({ dataDirectoryRoot: tempRoot() });
    await expect(
      provider.create(config({ capabilities: ['tcp', 'udp', 'proxyOnly'] })),
    ).rejects.toMatchObject({ code: 'TunnelCapabilityMismatch' });
  });

  it('creates an honest unverified tunnel without touching the filesystem', async () => {
    const root = join(tempRoot(), 'tor-state');
    const provider = new TorProvider({ dataDirectoryRoot: root });
    const tunnel = await provider.create(config());
    expect(tunnel.state).toBe('configured');
    expect(tunnel.health).toMatchObject({ status: 'unknown', connectivity: false });
    expect(tunnel.capabilities).toContain('proxyOnly');
    expect(tunnel.capabilities).not.toContain('udp');
    expect(tunnel.metadata).toMatchObject({ transport: 'snowflake', managed: true });
    expect(existsSync(root)).toBe(false);
  });
});

describe('TorProvider managed torrc and launch', () => {
  it('launches tor against a private managed torrc with zero-touch snowflake config', async () => {
    const { provider, spawnProcess, tunnel, connection, root } = await connectedProvider();
    const [, args] = spawnProcess.mock.calls[0]!;
    expect(spawnProcess.mock.calls[0]![0]).toBe('tor');
    expect(args).toEqual(['-f', expect.stringContaining('/torrc')]);
    const torrcPath = args[1]!;
    const torrc = readFileSync(torrcPath, 'utf8');
    const status = provider.getRuntimeStatus(tunnel.id)!;
    const socksPort = (status.socksEndpoint as Endpoint).port;
    const controlPort = status.controlPort as number;
    expect(socksPort).toBeGreaterThan(0);
    expect(controlPort).toBeGreaterThan(0);
    expect(socksPort).not.toBe(controlPort);
    expect(torrc).toContain('SocksPort 127.0.0.1:' + socksPort);
    expect(torrc).toContain('ControlPort 127.0.0.1:' + controlPort);
    expect(torrc).toContain('SocksPolicy accept 127.0.0.1');
    expect(torrc).toContain('SocksPolicy reject *');
    expect(torrc).toContain('CookieAuthentication 1');
    expect(torrc).toContain('SafeLogging 1');
    expect(torrc).toContain('AvoidDiskWrites 1');
    expect(torrc).toContain('Dormant 0');
    expect(torrc).toContain('RunAsDaemon 0');
    expect(torrc).toContain('ClientOnly 1');
    expect(torrc).toContain('UseBridges 1');
    expect(torrc).toContain(
      `ClientTransportPlugin snowflake exec /usr/bin/snowflake-client -url ${DEFAULT_SNOWFLAKE_BROKER_URL}`,
    );
    expect(torrc).toContain('Bridge snowflake 192.0.2.3:1 2B280B23E1107BB62ABFC40DDCC8824814F80A72');
    expect(torrc).toContain(`url=${DEFAULT_SNOWFLAKE_BROKER_URL}`);
    expect(torrc).toContain('fronts=cdn.snowflake.www.constructor.dev');
    expect(torrc).toContain('ice=stun:stun.l.google.com:19302');
    // Legacy argv flags are gone; the managed torrc is the only configuration surface.
    expect(args.join(' ')).not.toContain('--SafeLogging');
    expect(args.join(' ')).not.toContain('broker.snowflake.me');
    expect(torrc).not.toContain('Bridge snowflake socks');
    // Directories/files are private and live under the configured root.
    expect(status.dataDirectory).toBe(join(root, tunnel.id));
    expect(statSync(root).mode & 0o777).toBe(0o700);
    expect(statSync(status.dataDirectory as string).mode & 0o777).toBe(0o700);
    expect(statSync(torrcPath).mode & 0o777).toBe(0o600);
    const runtimeStatePath = join(status.dataDirectory as string, 'runtime.json');
    expect(statSync(runtimeStatePath).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(runtimeStatePath, 'utf8'))).toMatchObject({
      pid: 4242,
      tunnelId: tunnel.id,
      socksPort,
      controlPort,
    });
    expect(provider.getRuntimeStatus(tunnel.id)).toMatchObject({
      ready: true,
      pid: 4242,
      restartAttempts: 0,
      restartExhausted: false,
      proxyRotations: 0,
    });
    expect(connection.routeContext).toMatchObject({
      transport: 'snowflake',
      socksEndpoint: { host: '127.0.0.1', port: socksPort },
      egressVerified: true,
      udpSupported: false,
      tcpOnly: true,
      applicationScoped: true,
    });
  });

  it('honors explicit loopback ports and custom snowflake parameters', async () => {
    const { provider, tunnel } = await connectedProvider({
      socksPort: 19050,
      controlPort: 19051,
      snowflakeBrokerUrl: 'https://broker.example.test/',
      snowflakeFronts: 'front-a.example:443,front-b.example',
      snowflakeIce: 'stun:stun.example:3478',
    });
    const status = provider.getRuntimeStatus(tunnel.id)!;
    expect((status.socksEndpoint as Endpoint).port).toBe(19050);
    expect(status.controlPort).toBe(19051);
    const torrc = readFileSync(join(status.dataDirectory as string, 'torrc'), 'utf8');
    expect(torrc).toContain('SocksPort 127.0.0.1:19050');
    expect(torrc).toContain('ControlPort 127.0.0.1:19051');
    expect(torrc).toContain('-url https://broker.example.test/');
    expect(torrc).toContain('-front front-a.example:443,front-b.example');
    expect(torrc).toContain('-ice stun:stun.example:3478');
    expect(torrc).toContain('fronts=front-a.example:443,front-b.example');
    expect(torrc).toContain('ice=stun:stun.example:3478');
  });

  it('configures operator bridges through the same managed torrc for non-snowflake transports', async () => {
    const { provider, tunnel } = await connectedProvider({
      transport: 'obfs4',
      bridgeLines: ['obfs4 198.51.100.9:443 FINGERPRINT cert=ABC iamtnt-ck=DEF mode=on'],
    });
    const status = provider.getRuntimeStatus(tunnel.id)!;
    const torrc = readFileSync(join(status.dataDirectory as string, 'torrc'), 'utf8');
    expect(torrc).toContain('ClientTransportPlugin obfs4 exec /usr/bin/obfs4proxy');
    expect(torrc).toContain(
      'Bridge obfs4 198.51.100.9:443 FINGERPRINT cert=ABC iamtnt-ck=DEF mode=on',
    );
    expect(torrc).not.toContain('snowflake-client');
    expect(provider.capabilitiesInfo().zeroTouch).toBe(false);
  });

  it('rejects a symlinked managed data directory and never follows it', async () => {
    const root = tempRoot();
    const target = join(root, 'target');
    mkdirSync(target, { mode: 0o700 });
    writeFileSync(join(target, 'marker'), 'keep');
    const provider = new TorProvider({
      dataDirectoryRoot: root,
      spawnProcess: spawnReturning(new FakeChild()),
      verifyEgress: async () => verified,
    });
    const tunnel = await provider.create(config());
    symlinkSync(target, join(root, tunnel.id));
    await expect(provider.connect(tunnel)).rejects.toThrow(/symbolic link/);
    expect(lstatSync(join(root, tunnel.id)).isSymbolicLink()).toBe(true);
    expect(existsSync(join(target, 'marker'))).toBe(true);
  });

  it('rejects a symlinked data root', async () => {
    const base = tempRoot();
    const real = join(base, 'real');
    mkdirSync(real, { mode: 0o700 });
    const link = join(base, 'link');
    symlinkSync(real, link);
    const provider = new TorProvider({
      dataDirectoryRoot: link,
      spawnProcess: spawnReturning(new FakeChild()),
      verifyEgress: async () => verified,
    });
    const tunnel = await provider.create(config());
    await expect(provider.connect(tunnel)).rejects.toThrow(/symbolic link/);
  });
});

describe('TorProvider supervised connect lifecycle', () => {
  it('connects only after bootstrap completes AND external egress is verified', async () => {
    const child = new FakeChild();
    const { provider, verifyEgress, root } = makeProvider({}, [child]);
    const tunnel = await provider.create(config());
    const connectPromise = provider.connect(tunnel);
    await waitFor(() => child.stderr.listenerCount('data') > 0);
    await delay(40);
    // Local process is running, but bootstrap is incomplete: never ready, no verification yet.
    expect(verifyEgress).not.toHaveBeenCalled();
    expect(provider.getRuntimeStatus(tunnel.id)).toMatchObject({
      ready: false,
      connecting: true,
      bootstrap: { progress: 0 },
    });
    child.emitBootstrap(5, 'connecting');
    await waitFor(
      () =>
        ((provider.getRuntimeStatus(tunnel.id)?.bootstrap as { progress: number }).progress ?? 0) >=
        5,
    );
    expect(provider.getRuntimeStatus(tunnel.id)?.ready).toBe(false);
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
    expect(provider.getRuntimeStatus(tunnel.id)).toMatchObject({ ready: true, pid: 4242 });
    const health = await provider.healthCheck(tunnel);
    expect(health).toMatchObject({ status: 'healthy', leakProtection: 'protected' });
    // A verified connection left private state with real files.
    expect(readdirSync(root)).toContain(tunnel.id);
  });

  it('fails with no fake ready state when egress cannot be verified', async () => {
    const child = new FakeChild();
    const { provider, root } = makeProvider(
      { verifyEgress: async () => unverified, startupTimeoutMs: 2_000 },
      [child],
    );
    const tunnel = await provider.create(config());
    const promise = provider.connect(tunnel);
    await waitFor(() => child.stderr.listenerCount('data') > 0);
    child.emitBootstrap(100);
    await expect(promise).rejects.toMatchObject({
      code: 'TorEgressVerificationFailed',
      retryable: true,
    });
    expect(provider.getRuntimeStatus(tunnel.id)).toBeUndefined();
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    expect(readdirSync(root)).toEqual([]);
  });

  it('times out bootstrap without volunteers/broker rather than claiming readiness', async () => {
    const child = new FakeChild();
    const { provider, root } = makeProvider({ startupTimeoutMs: 120 }, [child]);
    const tunnel = await provider.create(config());
    await expect(provider.connect(tunnel)).rejects.toMatchObject({ code: 'TorBootstrapTimeout' });
    expect(child.kill).toHaveBeenCalled();
    expect(readdirSync(root)).toEqual([]);
  });

  it('fails closed when egress verification itself errors (resolver/DNS failure)', async () => {
    const child = new FakeChild();
    const { provider, root } = makeProvider(
      {
        verifyEgress: async () => {
          throw Object.assign(new Error('getaddrinfo ENOTFOUND check.torproject.org'), {
            code: 'ENOTFOUND',
          });
        },
        startupTimeoutMs: 2_000,
      },
      [child],
    );
    const tunnel = await provider.create(config());
    const promise = provider.connect(tunnel);
    await waitFor(() => child.stderr.listenerCount('data') > 0);
    child.emitBootstrap(100);
    // A resolver failure during verification is an unverified egress, never a ready tunnel.
    await expect(promise).rejects.toMatchObject({
      code: 'TorEgressVerificationFailed',
      retryable: true,
    });
    expect(provider.getRuntimeStatus(tunnel.id)).toBeUndefined();
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    expect(readdirSync(root)).toEqual([]);
  });

  it('reports crash during bootstrap with sanitized, redacted stderr tail', async () => {
    const child = new FakeChild();
    const { provider } = makeProvider({ startupTimeoutMs: 2_000 }, [child]);
    const tunnel = await provider.create(config());
    const promise = provider.connect(tunnel);
    await waitFor(() => child.stderr.listenerCount('data') > 0);
    child.stderr.emit('data', 'Bootstrapped 5% (fetching-status)\n');
    child.stderr.emit(
      'data',
      'Bridge snowflake 192.0.2.3:1 SECRETBRIDGEFINGERPRINT url=https://broker.example/?token=supersecret\n',
    );
    child.stderr.emit('data', 'AUTHENTICATE "abcdef0123456789"\n');
    child.stderr.emit('data', 'Connection to bridge failed\n');
    child.crash(3);
    const error = await promise.catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'TorCrashedDuringBootstrap', retryable: true });
    const details = (error as { details: Record<string, unknown> }).details;
    expect(details.exitCode).toBe(3);
    const serialized = JSON.stringify(details);
    expect(serialized).not.toContain('SECRETBRIDGEFINGERPRINT');
    expect(serialized).not.toContain('supersecret');
    expect(serialized).not.toContain('abcdef0123456789');
    expect(serialized).toContain('[redacted');
  });

  it('reports launch failures as retryable dependency failures and cleans up state', async () => {
    const root = tempRoot();
    const provider = new TorProvider({
      dataDirectoryRoot: root,
      spawnProcess: vi.fn(async () => {
        throw new Error('spawn tor ENOENT');
      }),
      verifyEgress: async () => verified,
    });
    const tunnel = await provider.create(config());
    await expect(provider.connect(tunnel)).rejects.toMatchObject({
      code: 'TorLaunchFailed',
      classification: 'dependencyFailure',
      retryable: true,
    });
    expect(provider.getRuntimeStatus(tunnel.id)).toBeUndefined();
    expect(readdirSync(root)).toEqual([]);
  });

  it('rejects concurrent connect on the same runtime', async () => {
    const { provider, tunnel } = await connectedProvider();
    await expect(provider.connect(tunnel)).rejects.toMatchObject({
      code: 'TunnelStateConflict',
    });
  });

  it('disconnect stops the supervised process and clears runtime state', async () => {
    const { provider, tunnel, connection, children } = await connectedProvider();
    const child = children[0]!;
    await provider.disconnect(connection, 5_000);
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    expect(provider.getRuntimeStatus(tunnel.id)).toBeUndefined();
  });

  it('destroy is idempotent and removes the managed data directory', async () => {
    const { provider, tunnel, connection, children, root } = await connectedProvider();
    const dataDirectory = provider.getRuntimeStatus(tunnel.id)!.dataDirectory as string;
    await provider.disconnect(connection, 5_000);
    expect(existsSync(dataDirectory)).toBe(true);
    await provider.destroy(tunnel);
    expect(existsSync(dataDirectory)).toBe(false);
    await expect(provider.destroy(tunnel)).resolves.toBeUndefined();
    expect(readdirSync(root)).toEqual([]);
    expect(children[0]!.kill).toHaveBeenCalled();
  });

  it('keeps the data directory when cleanupDataDirectory is disabled', async () => {
    const { provider, tunnel, connection } = await connectedProvider({ cleanupDataDirectory: false });
    const dataDirectory = provider.getRuntimeStatus(tunnel.id)!.dataDirectory as string;
    await provider.disconnect(connection, 5_000);
    await provider.destroy(tunnel);
    expect(existsSync(dataDirectory)).toBe(true);
  });
});

describe('TorProvider health, supervision and rotation', () => {
  it('healthCheck degrades when the supervised process crashes and recovers after restart', async () => {
    const first = new FakeChild(1001);
    const second = new FakeChild(1002);
    const harness = makeProvider({}, [first, second]);
    const tunnel = await harness.provider.create(config());
    const connection = await startConnect(harness.provider, tunnel, first);
    const before = harness.verifyEgress.mock.calls.length;
    first.crash(1);
    const health = await harness.provider.healthCheck(tunnel);
    expect(health).toMatchObject({ status: 'degraded', connectivity: false });
    expect(harness.provider.getRuntimeStatus(tunnel.id)).toMatchObject({
      ready: false,
      crashCount: 1,
    });
    await waitFor(() => harness.provider.getRuntimeStatus(tunnel.id)?.pid === 1002);
    await waitFor(() => second.stderr.listenerCount('data') > 0);
    second.emitBootstrap(100);
    await waitFor(() => harness.provider.getRuntimeStatus(tunnel.id)?.ready === true);
    const status = harness.provider.getRuntimeStatus(tunnel.id)!;
    expect(status).toMatchObject({
      ready: true,
      pid: 1002,
      crashCount: 1,
      restartAttempts: 0,
      restartExhausted: false,
    });
    expect(typeof status.lastRecoveredAt).toBe('string');
    expect(harness.verifyEgress.mock.calls.length).toBeGreaterThan(before);
    const recoveredHealth = await harness.provider.healthCheck(tunnel);
    expect(recoveredHealth).toMatchObject({ status: 'healthy', connectivity: true });
    await harness.provider.disconnect(connection, 2_000);
  });

  it('exits degraded forever after restart budget is exhausted rather than faking readiness', async () => {
    const first = new FakeChild(2001);
    const second = new FakeChild(2002);
    let calls = 0;
    const verifyEgress = vi.fn(async () => {
      calls += 1;
      return calls === 1 ? verified : unverified;
    });
    const { provider } = makeProvider(
      { maxRestartAttempts: 1, restartBackoffMs: 10, maxRestartBackoffMs: 20, verifyEgress },
      [first, second],
    );
    const tunnel = await provider.create(config());
    const connection = await startConnect(provider, tunnel, first);
    first.crash(1);
    await waitFor(() => provider.getRuntimeStatus(tunnel.id)?.pid === 2002);
    await waitFor(() => second.stderr.listenerCount('data') > 0);
    second.emitBootstrap(100);
    await waitFor(() => provider.getRuntimeStatus(tunnel.id)?.restartExhausted === true);
    expect(provider.getRuntimeStatus(tunnel.id)).toMatchObject({
      ready: false,
      restartExhausted: true,
      restartAttempts: 1,
    });
    const health = await provider.healthCheck(tunnel);
    expect(health).toMatchObject({ status: 'degraded', connectivity: false });
    await provider.disconnect(connection, 2_000);
  });

  it('delays restart by the configured backoff', async () => {
    const first = new FakeChild(3001);
    const second = new FakeChild(3002);
    const { provider } = makeProvider(
      { restartBackoffMs: 200, maxRestartBackoffMs: 400 },
      [first, second],
    );
    const tunnel = await provider.create(config());
    const connection = await startConnect(provider, tunnel, first);
    first.crash(1);
    await delay(60);
    expect(provider.getRuntimeStatus(tunnel.id)).toMatchObject({ ready: false });
    expect(provider.getRuntimeStatus(tunnel.id)?.restartAttempts).toBe(1);
    expect(provider.getRuntimeStatus(tunnel.id)?.restartsScheduled).toBe(true);
    await waitFor(() => provider.getRuntimeStatus(tunnel.id)?.pid === 3002, 3_000);
    await waitFor(() => second.stderr.listenerCount('data') > 0);
    second.emitBootstrap(100);
    await waitFor(() => provider.getRuntimeStatus(tunnel.id)?.ready === true);
    await provider.disconnect(connection, 2_000);
  });

  it('healthCheck re-verifies egress while healthy', async () => {
    const { provider, tunnel, verifyEgress } = await connectedProvider();
    const before = verifyEgress.mock.calls.length;
    const health = await provider.healthCheck(tunnel);
    expect(health).toMatchObject({ status: 'healthy', leakProtection: 'protected' });
    expect(verifyEgress.mock.calls.length).toBe(before + 1);
  });

  it('healthCheck reports unhealthy for unknown tunnels', async () => {
    const { provider } = makeProvider();
    const health = await provider.healthCheck({ id: 'missing' } as Tunnel);
    expect(health).toMatchObject({ status: 'unhealthy', connectivity: false });
  });

  it('rotateProxy signals a new circuit over the control port and re-verifies egress', async () => {
    const sendNewNym = vi.fn(async () => undefined);
    const { provider, tunnel, verifyEgress } = await connectedProvider({ sendNewNym });
    const status = provider.getRuntimeStatus(tunnel.id)!;
    const before = verifyEgress.mock.calls.length;
    const result = await provider.rotateProxy(tunnel.id);
    expect(result).toEqual({ rotated: true, rotations: 1 });
    expect(sendNewNym).toHaveBeenCalledWith(
      status.controlPort,
      join(status.dataDirectory as string, 'control_auth_cookie'),
      5_000,
    );
    expect(verifyEgress.mock.calls.length).toBe(before + 1);
    expect(provider.getRuntimeStatus(tunnel.id)).toMatchObject({ proxyRotations: 1 });
  });

  it('rotateProxy fails for unknown tunnels', async () => {
    const provider = new TorProvider({ dataDirectoryRoot: tempRoot() });
    await expect(provider.rotateProxy('missing')).rejects.toMatchObject({
      code: 'TunnelStateConflict',
    });
  });

  it('rotateProxy reports failure without incrementing when NEWNYM fails', async () => {
    const sendNewNym = vi.fn(async () => {
      throw new Error('control command failed');
    });
    const { provider, tunnel, connection } = await connectedProvider({ sendNewNym });
    const result = await provider.rotateProxy(tunnel.id);
    expect(result).toEqual({ rotated: false, rotations: 0 });
    expect(provider.getRuntimeStatus(tunnel.id)?.lastError).toContain('control command failed');
    await provider.disconnect(connection, 1_000);
  });

  it('schedules recovery when egress fails after rotation', async () => {
    let calls = 0;
    const verifyEgress = vi.fn(async () => {
      calls += 1;
      return calls === 1 ? verified : unverified;
    });
    const sendNewNym = vi.fn(async () => undefined);
    const { provider, tunnel, connection } = await connectedProvider(
      { sendNewNym, verifyEgress, restartBackoffMs: 500, maxRestartBackoffMs: 1_000 },
      {},
    );
    const result = await provider.rotateProxy(tunnel.id);
    expect(result.rotated).toBe(true);
    await waitFor(() => provider.getRuntimeStatus(tunnel.id)?.ready === false);
    const status = provider.getRuntimeStatus(tunnel.id)!;
    expect(status.restartsScheduled).toBe(true);
    expect(status.crashCount).toBe(1);
    await provider.disconnect(connection, 1_000);
  });
});

describe('signalTorNewNym', () => {
  async function startControlServer(
    responder: (line: string, socket: net.Socket) => void,
  ): Promise<{ port: number; lines: string[]; close: () => Promise<void> }> {
    const lines: string[] = [];
    const server = net.createServer((socket) => {
      socket.setEncoding('utf8');
      let buffer = '';
      socket.on('data', (chunk: string) => {
        buffer += chunk;
        let index = buffer.indexOf('\r\n');
        while (index >= 0) {
          const line = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          lines.push(line);
          responder(line, socket);
          index = buffer.indexOf('\r\n');
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as net.AddressInfo).port;
    return {
      port,
      lines,
      close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    };
  }

  it('authenticates with the private cookie and sends SIGNAL NEWNYM', async () => {
    const cookiePath = join(tempRoot(), 'control_auth_cookie');
    const cookieBytes = Buffer.alloc(32, 0xab);
    writeFileSync(cookiePath, cookieBytes, { mode: 0o600 });
    const server = await startControlServer((_line, socket) => {
      socket.write('250 OK\r\n');
    });
    try {
      await signalTorNewNym(server.port, cookiePath, 2_000);
      expect(server.lines).toEqual([`AUTHENTICATE "${cookieBytes.toString('hex')}"`, 'SIGNAL NEWNYM']);
    } finally {
      await server.close();
    }
  });

  it('rejects control errors and missing cookies', async () => {
    const cookiePath = join(tempRoot(), 'control_auth_cookie');
    writeFileSync(cookiePath, Buffer.alloc(32, 0x01), { mode: 0o600 });
    const server = await startControlServer((_line, socket) => {
      socket.write('515 Authentication failed\r\n');
    });
    try {
      await expect(signalTorNewNym(server.port, cookiePath, 2_000)).rejects.toThrow(
        /Tor control command failed/,
      );
    } finally {
      await server.close();
    }
    await expect(
      signalTorNewNym(1, join(tempRoot(), 'missing'), 200),
    ).rejects.toThrow(/cookie is unavailable/);
  });
});

describe('SOCKS5 and TLS destination probes', () => {
  interface ParsedRequest {
    atyp: number;
    host: string;
    port: number;
  }

  function parseSocksRequest(chunk: Buffer): ParsedRequest {
    expect(chunk[0]).toBe(0x05);
    expect(chunk[1]).toBe(0x01);
    expect(chunk[2]).toBe(0x00);
    const atyp = chunk[3]!;
    if (atyp === 0x03) {
      const length = chunk[4]!;
      const host = chunk.subarray(5, 5 + length).toString('utf8');
      const port = chunk.readUInt16BE(5 + length);
      return { atyp, host, port };
    }
    if (atyp === 0x01) {
      const host = [...chunk.subarray(4, 8)].join('.');
      return { atyp, host, port: chunk.readUInt16BE(8) };
    }
    throw new Error(`unexpected atyp ${atyp}`);
  }

  interface MockSocksOptions {
    onConnect?: (
      request: ParsedRequest,
      client: net.Socket,
    ) =>
      | Promise<{ host: string; port: number } | undefined>
      | { host: string; port: number }
      | undefined;
    response?: Buffer;
    immediateSuccess?: boolean;
  }

  async function startMockSocks(options: MockSocksOptions = {}) {
    const requests: ParsedRequest[] = [];
    const sockets = new Set<net.Socket>();
    const server = net.createServer((client) => {
      sockets.add(client);
      client.on('close', () => sockets.delete(client));
      let stage = 0;
      client.on('data', async (chunk: Buffer) => {
        if (stage === 0) {
          expect(chunk[0]).toBe(0x05);
          expect(chunk[1]).toBe(0x01);
          client.write(Buffer.from([0x05, 0x00]));
          stage = 1;
          return;
        }
        if (stage !== 1) return;
        stage = 2;
        const request = parseSocksRequest(chunk);
        requests.push(request);
        if (options.response) {
          client.write(options.response);
          return;
        }
        if (options.immediateSuccess) {
          client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
          return;
        }
        const target = options.onConnect ? await options.onConnect(request, client) : undefined;
        if (!target) {
          client.write(Buffer.from([0x05, 0x02, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
          return;
        }
        const upstream = net.connect(target.port, target.host);
        sockets.add(upstream);
        upstream.on('error', () => client.destroy());
        upstream.once('connect', () => {
          client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
          client.pipe(upstream);
          upstream.pipe(client);
        });
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as net.AddressInfo).port;
    return {
      port,
      requests,
      endpoint: {
        host: '127.0.0.1',
        port,
        protocol: 'socks5',
        addressFamily: 'ipv4',
        metadata: {},
      } satisfies Endpoint,
      close: async () => {
        for (const socket of sockets) socket.destroy();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      },
    };
  }

  it('performs a full SOCKS5 handshake with remote hostname resolution', async () => {
    const socks = await startMockSocks({
      // Variable-length BND.ADDR using domain type to prove full reply parsing.
      response: Buffer.from([
        0x05, 0x00, 0x00, 0x03, 11,
        ...Buffer.from('example.org'),
        0x01, 0xbb,
      ]),
    });
    try {
      await socks5ConnectProbe(socks.endpoint, { host: 'example.org', port: 443 }, 2_000);
      expect(socks.requests).toEqual([{ atyp: 0x03, host: 'example.org', port: 443 }]);
      // Remote DNS semantics preserved: the destination is sent as a hostname, not resolved.
      expect(socks.requests[0]!.atyp).toBe(0x03);
    } finally {
      await socks.close();
    }
  });

  it('surfaces CONNECT refusals as errors', async () => {
    const socks = await startMockSocks({
      response: Buffer.from([0x05, 0x02, 0x00, 0x01, 0, 0, 0, 0, 0, 0]),
    });
    try {
      await expect(
        socks5ConnectProbe(socks.endpoint, { host: 'example.org', port: 443 }, 2_000),
      ).rejects.toThrow(/CONNECT refused/);
    } finally {
      await socks.close();
    }
  });

  it('rejects unsupported SOCKS auth methods and malformed replies', async () => {
    const socks = await startMockSocks({
      response: Buffer.from([0x04, 0x00, 0, 0, 0, 0, 0, 0, 0, 0]),
    });
    try {
      await expect(
        socks5ConnectProbe(socks.endpoint, { host: 'example.org', port: 443 }, 2_000),
      ).rejects.toThrow(/response malformed/);
    } finally {
      await socks.close();
    }
  });

  it('validates destination inputs', async () => {
    await expect(
      socks5ConnectProbe(socksEndpoint(), { host: '', port: 443 }, 1_000),
    ).rejects.toThrow(/Invalid verification destination/);
    await expect(
      socks5ConnectProbe(socksEndpoint(), { host: 'ok.example', port: 70_000 }, 1_000),
    ).rejects.toThrow(/port/);
    await expect(
      socks5TlsProbe(socksEndpoint(), { host: 'bad host', port: 443 }, 1_000),
    ).rejects.toThrow(/Invalid verification destination/);
  });

  it('verifies TLS certificates and SNI for port 443 destinations through SOCKS5', async () => {
    let seenSni: string | undefined;
    const tlsServer = tls.createServer({
      key: TEST_TLS_KEY,
      cert: TEST_TLS_CERT,
      SNICallback: (servername, callback) => {
        seenSni = servername;
        callback(null, tls.createSecureContext({ key: TEST_TLS_KEY, cert: TEST_TLS_CERT }));
      },
    });
    tlsServer.on('tlsClientError', () => undefined);
    await new Promise<void>((resolve) => tlsServer.listen(0, '127.0.0.1', resolve));
    const tlsPort = (tlsServer.address() as net.AddressInfo).port;
    const socks = await startMockSocks({
      onConnect: () => ({ host: '127.0.0.1', port: tlsPort }),
    });
    try {
      await expect(
        socks5TlsProbe(socks.endpoint, { host: 'localhost', port: 443 }, 2_000),
      ).rejects.toThrow(/self-signed|self signed|unable to verify/i);
      expect(seenSni).toBe('localhost');
      expect(socks.requests[0]).toMatchObject({ atyp: 0x03, host: 'localhost', port: 443 });
    } finally {
      await socks.close();
      await new Promise<void>((resolve) => tlsServer.close(() => resolve()));
    }
  });

  it.each([
    ['accepts an HTTP status', 'HTTP/1.1 200 OK\r\n\r\n', undefined],
    ['rejects a gateway error', 'HTTP/1.1 502 Bad Gateway\r\n\r\n', /usable HTTP response/],
    ['rejects a non-HTTP reply', 'SSH-2.0-server\r\n', /usable HTTP response/],
    ['rejects a silent destination', '', /timed out/],
  ])('over verified TLS %s', async (_name, reply, failure) => {
    const tlsServer = tls.createServer({ key: TEST_TLS_KEY, cert: TEST_TLS_CERT }, (socket) => {
      socket.on('error', () => undefined);
      socket.once('data', () => {
        if (reply) socket.end(reply);
      });
    });
    await new Promise<void>((resolve) => tlsServer.listen(0, '127.0.0.1', resolve));
    const tlsPort = (tlsServer.address() as net.AddressInfo).port;
    const socks = await startMockSocks({
      onConnect: () => ({ host: '127.0.0.1', port: tlsPort }),
    });
    try {
      const probe = socks5TlsProbe(socks.endpoint, { host: 'localhost', port: 443 }, 800, {
        ca: TEST_TLS_CERT,
      });
      if (failure) await expect(probe).rejects.toThrow(failure);
      else await expect(probe).resolves.toHaveProperty('latencyMs');
    } finally {
      await socks.close();
      tlsServer.close();
    }
  });

  it('rejects TLS hostname mismatch through SOCKS5 (cert for one host, SNI for another)', async () => {
    const tlsServer = tls.createServer({ key: TEST_TLS_KEY, cert: TEST_TLS_CERT }, (socket) => {
      socket.on('error', () => undefined);
      socket.once('data', () => {
        socket.end('HTTP/1.1 200 OK\r\n\r\n');
      });
    });
    await new Promise<void>((resolve) => tlsServer.listen(0, '127.0.0.1', resolve));
    const tlsPort = (tlsServer.address() as net.AddressInfo).port;
    const socks = await startMockSocks({
      onConnect: () => ({ host: '127.0.0.1', port: tlsPort }),
    });
    try {
      // Cert is for localhost/SAN localhost; SNI is example.org -> hostname mismatch must fail.
      await expect(
        socks5TlsProbe(socks.endpoint, { host: 'example.org', port: 443 }, 2_000, {
          ca: TEST_TLS_CERT,
        }),
      ).rejects.toThrow(/certificate|hostname|mismatch|verification/i);
    } finally {
      await socks.close();
      await new Promise<void>((resolve) => tlsServer.close(() => resolve()));
    }
  });

  it('verifyDestinationThroughSocks5 refuses private non-TLS destinations', async () => {
    await expect(
      verifyDestinationThroughSocks5(socksEndpoint(), { host: '127.0.0.1', port: 80 }, 1_000),
    ).rejects.toThrow(/external hosts/);
    const socks = await startMockSocks({ immediateSuccess: true });
    try {
      const result = await verifyDestinationThroughSocks5(
        socks.endpoint,
        { host: 'example.org', port: 80 },
        2_000,
      );
      expect(result.tls).toBe(false);
      expect(result.latencyMs).toBeGreaterThanOrEqual(0);
    } finally {
      await socks.close();
    }
  });
});

function socksEndpoint(): Endpoint {
  return {
    host: '127.0.0.1',
    port: 1,
    protocol: 'socks5',
    addressFamily: 'ipv4',
    metadata: {},
  };
}

describe('TorProvider orphan cleanup', () => {
  it('removes verified stale managed directories while ignoring symlinks', async () => {
    const root = tempRoot();
    const staleId = 'tor-stale-1';
    const staleDir = join(root, staleId);
    mkdirSync(staleDir, { mode: 0o700 });
    writeFileSync(
      join(staleDir, 'runtime.json'),
      JSON.stringify({ pid: process.pid, tunnelId: staleId, socksPort: 1, controlPort: 2 }),
      { mode: 0o600 },
    );
    writeFileSync(join(staleDir, 'torrc'), 'SocksPort 127.0.0.1:1\n', { mode: 0o600 });
    const targetDir = join(root, 'not-a-tor-dir');
    mkdirSync(targetDir, { mode: 0o700 });
    writeFileSync(join(targetDir, 'marker'), 'keep');
    symlinkSync(targetDir, join(root, 'tor-linked'));

    const provider = new TorProvider({ dataDirectoryRoot: root });
    const removed = await provider.discardOrphan();
    expect(removed).toBe(true);
    expect(existsSync(staleDir)).toBe(false);
    // Never follows or deletes through a symlink entry.
    expect(lstatSync(join(root, 'tor-linked')).isSymbolicLink()).toBe(true);
    expect(existsSync(join(targetDir, 'marker'))).toBe(true);
    await expect(provider.discardOrphan()).resolves.toBe(false);
  });

  it('returns false while a managed runtime is active and removes no active directories', async () => {
    const { provider, tunnel, connection, root } = await connectedProvider();
    await expect(provider.discardOrphan()).resolves.toBe(false);
    expect(existsSync(join(root, tunnel.id))).toBe(true);
    await provider.disconnect(connection, 1_000);
  });

  it('returns false when the managed root does not exist', async () => {
    const provider = new TorProvider({
      dataDirectoryRoot: join(tempRoot(), 'missing'),
    });
    await expect(provider.discardOrphan()).resolves.toBe(false);
  });
});

describe('provider registry integration', () => {
  it('is discoverable through the canonical TunnelProviderRegistry', async () => {
    const { TunnelProviderRegistry } = await import('./index.js');
    const registry = new TunnelProviderRegistry();
    const provider = new TorProvider({ dataDirectoryRoot: tempRoot() });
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
