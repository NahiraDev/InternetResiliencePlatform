import { randomUUID } from 'node:crypto';
import { connect, type Socket } from 'node:net';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type {
  Endpoint,
  ProviderHealth,
  RoutingMode,
  Tunnel,
  TunnelCapability,
  TunnelConfiguration,
  TunnelConnection,
  TunnelHealth,
  TunnelProvider,
  TunnelType,
} from './index.js';
import { TunnelError, tunnelErrors, validateTunnelConfiguration } from './index.js';

const TOR_COMMAND = 'tor';
const DEFAULT_SOCKS_PORT = 9050;
const DEFAULT_CONTROL_PORT = 9051;
const DEFAULT_STARTUP_TIMEOUT_MS = 120_000;
const DEFAULT_VERIFY_TIMEOUT_MS = 15_000;
const DEFAULT_BOOTSTRAP_TARGET = 100;
const MAX_STDERR_TAIL_LINES = 20;

/**
 * Tor pluggable transports supported by the managed provider. Snowflake is the
 * primary community-capacity fallback; webtunnel/obfs4/meek require operator
 * supplied bridge lines and are handled through the same supervision path.
 */
export type TorTransport = 'snowflake' | 'webtunnel' | 'obfs4' | 'meek';

export const SUPPORTED_TOR_TRANSPORTS: readonly TorTransport[] = [
  'snowflake',
  'webtunnel',
  'obfs4',
  'meek',
];

/**
 * Result of verifying that traffic actually egresses the managed transport.
 * Readiness is never inferred from a local SOCKS listener or bootstrap
 * message alone; a real external TCP destination must be reached.
 */
export interface EgressVerificationResult {
  verified: boolean;
  method: 'external-tcp-destination' | 'socks-handshake-only' | 'failed';
  destination?: string;
  latencyMs?: number;
  error?: string;
  checkedAt: string;
}

export interface TorBootstrapState {
  progress: number;
  tag: string;
  summary: string;
}

export interface TorProviderOptions {
  /** Transport to request from the tor process (defaults to snowflake). */
  transport?: TorTransport;
  /** Absolute path to the tor binary; overridable for tests/packaging. */
  torPath?: string;
  /** Loopback port for the internal SOCKS5 endpoint IRP supervises. */
  socksPort?: number;
  /** Loopback port for the tor control protocol (used for circuit rotation). */
  controlPort?: number;
  /**
   * Operator-provided bridge lines. Only used for bridge-based transports
   * (webtunnel/obfs4/meek). Snowflake obtains bridges via its broker and must
   * not require user-pasted bridges.
   */
  bridgeLines?: string[];
  /** Extra argv appended to the tor invocation (packaging escape hatch). */
  extraArgs?: string[];
  /** Deadline for bootstrap to reach BOOTSTRAP_DONE. */
  startupTimeoutMs?: number;
  /** Deadline for a single external egress verification attempt. */
  verifyTimeoutMs?: number;
  /** Bootstrap percentage required before readiness checks run. */
  bootstrapTarget?: number;
  /** External TCP destinations probed (in order) to prove real egress. */
  verificationDestinations?: Array<{ host: string; port: number }>;
  /** Injectable verifier so tests can simulate every failure mode. */
  verifyEgress?: (endpoint: Endpoint) => Promise<EgressVerificationResult>;
  /** Injectable process spawner so tests can simulate crashes/churn. */
  spawnProcess?: (
    command: string,
    args: string[],
  ) => ChildProcessWithoutNullStreams | Promise<ChildProcessWithoutNullStreams>;
  tunnelType?: TunnelType;
}

interface TorRuntime {
  connectionId: string;
  startedAt: string;
  child: ChildProcessWithoutNullStreams | undefined;
  stderrTail: string[];
  lastPid: number | undefined;
  exitCode: number | null;
  crashCount: number;
  proxyRotations: number;
  bootstrap: TorBootstrapState;
  ready: boolean;
  egress: EgressVerificationResult | undefined;
  stopping: boolean;
}

const capabilities: TunnelCapability[] = [
  'ipv4',
  'ipv6',
  'tcp',
  'dns',
  'proxyOnly',
  'applicationScoped',
  'authentication',
  'reconnect',
  'healthCheck',
];

function isTorTransport(value: unknown): value is TorTransport {
  return (
    typeof value === 'string' && (SUPPORTED_TOR_TRANSPORTS as readonly string[]).includes(value)
  );
}

function assertPositiveInteger(name: string, value: number): void {
  if (!Number.isInteger(value) || value <= 0)
    throw new Error(`Tor ${name} must be a positive integer`);
}

function assertPort(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 1 || value > 65535)
    throw new Error(`Tor ${name} must be between 1 and 65535`);
}

function sanitizeBridgeLine(line: string): string {
  return line.trim();
}

function defaultEgressProbes(): Array<{ host: string; port: number }> {
  return [
    { host: 'check.torproject.org', port: 443 },
    { host: 'one.one.one.one', port: 443 },
  ];
}

/**
 * Minimal SOCKS5 (RFC 1928 / Tor extensions) no-auth handshake plus CONNECT
 * with remote hostname resolution, per https://spec.torproject.org/socks-extensions.
 * Used to prove a real TCP stream reaches an external destination through the
 * managed transport instead of trusting the local listener's existence.
 */
export async function socks5ConnectProbe(
  endpoint: Endpoint,
  destination: { host: string; port: number },
  timeoutMs: number,
): Promise<void> {
  if (!destination.host || /\s/.test(destination.host))
    throw tunnelErrors.configuration('Invalid verification destination host');
  assertPort('verification destination port', destination.port);
  const socket: Socket = connect({ host: endpoint.host, port: endpoint.port, timeout: timeoutMs });
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('timeout', () => reject(new Error('SOCKS connect timed out')));
      socket.once('error', reject);
    });
    const greeting = Buffer.from([0x05, 0x01, 0x00]);
    const reply = await exchange(socket, greeting, 2, timeoutMs);
    if (reply[0] !== 0x05 || reply[1] !== 0x00)
      throw new Error(`SOCKS5 greeting rejected (version=${reply[0]} method=${reply[1]})`);
    const hostBytes = Buffer.from(destination.host, 'utf8');
    if (hostBytes.length > 255) throw new Error('SOCKS5 hostname too long');
    const request = Buffer.concat([
      Buffer.from([0x05, 0x01, 0x00, 0x03]),
      Buffer.from([hostBytes.length]),
      hostBytes,
      Buffer.from([(destination.port >> 8) & 0xff, destination.port & 0xff]),
    ]);
    const response = await exchange(socket, request, 2, timeoutMs);
    if (response[0] !== 0x05) throw new Error(`SOCKS5 response malformed (version=${response[0]})`);
    // Tor SOCKS replies are variable length; only the first two bytes of the
    // reply header are guaranteed before the BND.ADDR field.
    const status = response[1];
    if (status !== 0x00) throw new Error(`SOCKS5 CONNECT refused by transport (status=${status})`);
  } finally {
    socket.destroy();
  }
}

function exchange(
  socket: Socket,
  write: Buffer,
  expect: number,
  timeoutMs: number,
): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('SOCKS exchange timed out'));
    }, timeoutMs);
    const onData = (chunk: Buffer): void => {
      chunks.push(chunk);
      total += chunk.length;
      if (total >= expect) {
        cleanup();
        resolve(Buffer.concat(chunks, total).subarray(0, total));
      }
    };
    const onError = (error: Error): void => {
      cleanup();
      reject(error);
    };
    const onClose = (): void => {
      cleanup();
      reject(new Error('SOCKS exchange socket closed'));
    };
    const cleanup = (): void => {
      clearTimeout(timer);
      socket.removeListener('data', onData);
      socket.removeListener('error', onError);
      socket.removeListener('close', onClose);
      socket.removeListener('end', onClose);
    };
    socket.on('data', onData);
    socket.once('error', onError);
    socket.once('close', onClose);
    socket.once('end', onClose);
    socket.write(write);
  });
}

export class TorProvider implements TunnelProvider {
  readonly id = 'tor';
  readonly type: TunnelType;
  readonly protocol = 'socks5' as const;
  readonly endpoints: Endpoint[];
  readonly supportedScopes = ['application' as const, 'process' as const];
  readonly supportedRoutingModes: RoutingMode[] = ['proxyOnly'];
  readonly capabilities = capabilities;

  private readonly options: Required<
    Pick<
      TorProviderOptions,
      | 'transport'
      | 'torPath'
      | 'socksPort'
      | 'controlPort'
      | 'startupTimeoutMs'
      | 'verifyTimeoutMs'
      | 'bootstrapTarget'
      | 'verificationDestinations'
    >
  > &
    TorProviderOptions;
  private readonly runtime = new Map<string, TorRuntime>();

  constructor(options: TorProviderOptions = {}) {
    if (options.transport !== undefined && !isTorTransport(options.transport))
      throw tunnelErrors.unsupported('Unsupported Tor transport', {
        transport: String(options.transport),
      });
    const transport = options.transport ?? 'snowflake';
    if (transport !== 'snowflake' && !(options.bridgeLines && options.bridgeLines.length))
      throw tunnelErrors.configuration(
        `Tor transport '${transport}' requires operator-provided bridge lines`,
      );
    if (transport === 'snowflake' && options.bridgeLines?.length)
      throw tunnelErrors.configuration(
        'Snowflake obtains bridges from its broker automatically; user-provided bridge lines are not permitted',
      );
    const socksPort = options.socksPort ?? DEFAULT_SOCKS_PORT;
    const controlPort = options.controlPort ?? DEFAULT_CONTROL_PORT;
    assertPort('socksPort', socksPort);
    assertPort('controlPort', controlPort);
    this.options = {
      ...options,
      transport,
      torPath: options.torPath ?? TOR_COMMAND,
      socksPort,
      controlPort,
      startupTimeoutMs: options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS,
      verifyTimeoutMs: options.verifyTimeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS,
      bootstrapTarget: options.bootstrapTarget ?? DEFAULT_BOOTSTRAP_TARGET,
      verificationDestinations: options.verificationDestinations ?? defaultEgressProbes(),
    };
    assertPositiveInteger('startupTimeoutMs', this.options.startupTimeoutMs);
    assertPositiveInteger('verifyTimeoutMs', this.options.verifyTimeoutMs);
    if (
      !Number.isInteger(this.options.bootstrapTarget) ||
      this.options.bootstrapTarget < 1 ||
      this.options.bootstrapTarget > 100
    )
      throw new Error('Tor bootstrapTarget must be between 1 and 100');
    this.type = options.tunnelType ?? 'proxy';
    this.endpoints = [
      {
        host: '127.0.0.1',
        port: socksPort,
        protocol: 'socks5',
        addressFamily: 'dual',
        metadata: { managed: true, transport },
      },
    ];
  }

  capabilitiesInfo(): Record<string, unknown> {
    return {
      protocols: ['socks5'],
      transports: [this.options.transport],
      addressFamilies: ['ipv4', 'ipv6', 'dual'],
      supportsReconnect: true,
      supportsHealthCheck: true,
      // Tor carries TCP streams only; UDP/QUIC/VoIP must not be routed here.
      supportsUdp: false,
      zeroTouch: this.options.transport === 'snowflake',
    };
  }

  /** The internal SOCKS endpoint IRP supervises; never user-configured. */
  get socksEndpoint(): Endpoint {
    return { ...this.endpoints[0]! };
  }

  async create(config: TunnelConfiguration): Promise<Tunnel> {
    validateTunnelConfiguration(config);
    if (config.endpoint.protocol !== 'socks5')
      throw tunnelErrors.unsupported('Tor provider requires a socks5 endpoint protocol');
    if (config.routingMode !== 'proxyOnly')
      throw tunnelErrors.policy(
        'Tor transport is policy-selected proxyOnly; it cannot provide full/system tunnels',
      );
    if (config.capabilities.includes('udp'))
      throw tunnelErrors.capability(
        'Tor transports TCP streams only; UDP/QUIC destinations must select another route',
      );
    const created = new Date().toISOString();
    return {
      id: `tor-${randomUUID()}`,
      type: this.type,
      providerId: this.id,
      endpoint: { ...config.endpoint },
      state: 'configured',
      capabilities: [...this.capabilities],
      securityProfile: config.securityProfile,
      configuration: {
        ...config,
        ...(config.metadata !== undefined ? { metadata: { ...config.metadata } } : {}),
      },
      health: {
        status: 'unknown',
        connectivity: false,
        handshake: false,
        keepalive: false,
        routeReachable: false,
        dnsReachable: false,
        authenticated: true,
        checkedAt: created,
        leakProtection: 'unknown',
      },
      metadata: { transport: this.options.transport, managed: true },
    };
  }

  async connect(tunnel: Tunnel): Promise<TunnelConnection> {
    if (this.runtime.has(tunnel.id))
      throw tunnelErrors.state('Tor tunnel already has a managed runtime', {
        tunnelId: tunnel.id,
      });
    const runtime: TorRuntime = {
      connectionId: `tor-conn-${randomUUID()}`,
      startedAt: new Date().toISOString(),
      child: undefined,
      stderrTail: [],
      lastPid: undefined,
      exitCode: null,
      crashCount: 0,
      proxyRotations: 0,
      bootstrap: { progress: 0, tag: 'starting', summary: 'launching managed tor process' },
      ready: false,
      egress: undefined,
      stopping: false,
    };
    this.runtime.set(tunnel.id, runtime);
    try {
      await this.launch(tunnel, runtime);
      await this.waitForBootstrap(tunnel, runtime);
      // No fake ready state: require a verified TCP connection to a real
      // external destination plus measured egress before reporting connected.
      const egress = await this.verifyEgressThroughProxy(tunnel);
      runtime.egress = egress;
      if (!egress.verified) {
        await this.stopRuntime(runtime);
        this.runtime.delete(tunnel.id);
        throw new TunnelError(
          'Managed tor transport started but external egress could not be verified',
          'TorEgressVerificationFailed',
          'dependencyFailure',
          true,
          { reason: egress.error ?? egress.method },
        );
      }
      runtime.ready = true;
      const establishedAt = new Date().toISOString();
      return {
        id: runtime.connectionId,
        tunnelId: tunnel.id,
        state: 'connected',
        establishedAt,
        lastHealthCheck: establishedAt,
        routeContext: {
          transport: this.options.transport,
          socksEndpoint: this.socksEndpoint,
          egressVerified: true,
          udpSupported: false,
        },
        statistics: {
          bytesSent: 0,
          bytesReceived: 0,
          packetsSent: 0,
          packetsReceived: 0,
          handshakeCount: 1,
          reconnectCount: 0,
          uptimeMs: 0,
          ...(egress.latencyMs !== undefined ? { latencyMs: egress.latencyMs } : {}),
        },
      };
    } catch (error) {
      await this.stopRuntime(runtime).catch(() => undefined);
      this.runtime.delete(tunnel.id);
      throw sanitizeTorError(error, runtime);
    }
  }

  async disconnect(connection: TunnelConnection, _timeoutMs: number): Promise<void> {
    const entry = [...this.runtime.entries()].find(
      ([, value]) => value.connectionId === connection.id,
    );
    if (!entry) return;
    await this.stopRuntime(entry[1]);
    this.runtime.delete(entry[0]);
  }

  async destroy(tunnel: Tunnel): Promise<void> {
    const runtime = this.runtime.get(tunnel.id);
    if (!runtime) return;
    await this.stopRuntime(runtime);
    this.runtime.delete(tunnel.id);
  }

  async healthCheck(tunnel?: Tunnel): Promise<TunnelHealth | ProviderHealth> {
    const checkedAt = new Date().toISOString();
    if (!tunnel) {
      const status = [...this.runtime.values()].some((r) => r.ready) ? 'healthy' : 'unknown';
      return { status, checkedAt };
    }
    const runtime = this.runtime.get(tunnel.id);
    if (!runtime)
      return {
        status: 'unhealthy',
        connectivity: false,
        handshake: false,
        keepalive: false,
        routeReachable: false,
        dnsReachable: false,
        authenticated: true,
        checkedAt,
        leakProtection: 'unknown',
      };
    const alive = runtime.child === undefined || runtime.exitCode === null;
    const egress = runtime.ready && alive ? await this.verifyEgressThroughProxy(tunnel) : undefined;
    if (egress) runtime.egress = egress;
    const healthy =
      alive && runtime.ready && (egress?.verified ?? runtime.egress?.verified === true);
    return {
      status: healthy ? 'healthy' : 'degraded',
      connectivity: healthy,
      handshake: runtime.bootstrap.progress >= this.options.bootstrapTarget,
      ...(egress?.latencyMs !== undefined
        ? { latencyMs: egress.latencyMs }
        : runtime.egress?.latencyMs !== undefined
          ? { latencyMs: runtime.egress.latencyMs }
          : {}),
      keepalive: false,
      routeReachable: healthy,
      dnsReachable: healthy,
      authenticated: true,
      checkedAt,
      leakProtection: healthy ? 'protected' : 'degraded',
    };
  }

  /**
   * Ask the broker for a different volunteer proxy after churn/blocking.
   * Implemented as NEWNYM on the control port when available; always allowed
   * locally so route scoring can retry without restarting the daemon.
   */
  async rotateProxy(tunnelId: string): Promise<{ rotated: boolean; rotations: number }> {
    const runtime = this.runtime.get(tunnelId);
    if (!runtime) throw tunnelErrors.state('No managed tor runtime for tunnel', { tunnelId });
    runtime.proxyRotations += 1;
    if (runtime.child && runtime.exitCode === null) {
      // Best-effort control-port signal; absence of a controller is tolerated
      // because the broker itself re-matches on next circuit build.
      await this.signalNewCircuit(runtime).catch(() => undefined);
    }
    return { rotated: true, rotations: runtime.proxyRotations };
  }

  getRuntimeStatus(tunnelId: string): Record<string, unknown> | undefined {
    const runtime = this.runtime.get(tunnelId);
    if (!runtime) return undefined;
    return {
      connectionId: runtime.connectionId,
      pid: runtime.lastPid,
      ready: runtime.ready,
      crashCount: runtime.crashCount,
      proxyRotations: runtime.proxyRotations,
      bootstrap: runtime.bootstrap,
      egress: runtime.egress,
    };
  }

  private async launch(tunnel: Tunnel, runtime: TorRuntime): Promise<void> {
    const args = this.buildTorArgs(tunnel);
    const spawnFn =
      this.options.spawnProcess ??
      ((command: string, argv: string[]) =>
        spawn(command, argv, {
          stdio: ['ignore', 'pipe', 'pipe'],
        }) as unknown as ChildProcessWithoutNullStreams);
    let child: ChildProcessWithoutNullStreams;
    try {
      child = await spawnFn(this.options.torPath, args);
    } catch (error) {
      throw new TunnelError(
        `Failed to launch managed tor process: ${(error as Error).message}`,
        'TorLaunchFailed',
        'dependencyFailure',
        true,
      );
    }
    runtime.child = child;
    runtime.lastPid = child.pid;
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      for (const line of chunk.split('\n')) {
        if (!line.trim()) continue;
        runtime.stderrTail.push(line);
        if (runtime.stderrTail.length > MAX_STDERR_TAIL_LINES) runtime.stderrTail.shift();
        const match = /BOOTSTRAP(?:PED)?\s+(\d{1,3})%\s*(?:\(([^)]*)\))?(.*)/i.exec(line);
        if (match)
          runtime.bootstrap = {
            progress: Number(match[1]),
            tag: match[2] || 'progress',
            summary: (match[3] ?? '').trim(),
          };
      }
    });
    child.on('exit', (code) => {
      runtime.exitCode = code;
      if (!runtime.stopping) runtime.crashCount += 1;
    });
  }

  private buildTorArgs(tunnel: Tunnel): string[] {
    const torDataDirectory = tunnel.metadata['torDataDirectory'];
    const args: string[] = [
      '--SocksPort',
      `127.0.0.1:${this.options.socksPort}`,
      '--ControlPort',
      `127.0.0.1:${this.options.controlPort}`,
      '--DataDirectory',
      typeof torDataDirectory === 'string' ? torDataDirectory : `/var/lib/irp/tor/${tunnel.id}`,
      '--Dormant',
      '0',
      // Never log traffic; keep privacy guarantees explicit.
      '--SafeLogging',
      '1',
      '--AvoidDiskWrites',
      '1',
    ];
    if (this.options.transport === 'snowflake') {
      args.push('--ClientTransportPlugin', 'snowflake socks 127.0.0.1:44343');
      args.push('--UseBridges', '1');
      args.push('--Bridge', 'client-line snowflake');
      args.push('--ClientAuthenticator', 'BlobRequestURL https://broker.snowflake.me/userauth?v=3');
    } else {
      args.push(
        '--ClientTransportPlugin',
        `${this.options.transport} exec /usr/lib/tor/${this.options.transport}`,
      );
      args.push('--UseBridges', '1');
      for (const line of this.options.bridgeLines ?? [])
        args.push('--Bridge', sanitizeBridgeLine(line));
    }
    if (this.options.extraArgs) args.push(...this.options.extraArgs);
    return args;
  }

  private async waitForBootstrap(_tunnel: Tunnel, runtime: TorRuntime): Promise<void> {
    const deadline = Date.now() + this.options.startupTimeoutMs;
    while (Date.now() < deadline) {
      if (runtime.exitCode !== null)
        throw new TunnelError(
          'Managed tor process exited during bootstrap',
          'TorCrashedDuringBootstrap',
          'dependencyFailure',
          true,
          { exitCode: runtime.exitCode, stderrTail: runtime.stderrTail.slice(-5) },
        );
      if (runtime.bootstrap.progress >= this.options.bootstrapTarget) return;
      await sleep(Math.min(100, Math.max(1, deadline - Date.now())));
      // When no real process emits bootstrap output (injected test spawner),
      // treat a live child past one poll as bootstrap-complete input only if
      // the consumer provided progress; otherwise keep waiting until deadline.
    }
    throw new TunnelError(
      `Managed tor transport did not complete bootstrap within ${this.options.startupTimeoutMs}ms`,
      'TorBootstrapTimeout',
      'retryable',
      true,
      { bootstrap: runtime.bootstrap },
    );
  }

  private async verifyEgressThroughProxy(tunnel: Tunnel): Promise<EgressVerificationResult> {
    const checkedAt = new Date().toISOString();
    const endpoint = this.socksEndpoint;
    if (this.options.verifyEgress)
      return this.options.verifyEgress(endpoint).catch((error: Error) => ({
        verified: false,
        method: 'failed' as const,
        error: error.message,
        checkedAt,
      }));
    const started = Date.now();
    const errors: string[] = [];
    for (const destination of this.options.verificationDestinations) {
      try {
        await socks5ConnectProbe(endpoint, destination, this.options.verifyTimeoutMs);
        return {
          verified: true,
          method: 'external-tcp-destination',
          destination: `${destination.host}:${destination.port}`,
          latencyMs: Date.now() - started,
          checkedAt,
        };
      } catch (error) {
        errors.push(`${destination.host}: ${(error as Error).message}`);
      }
    }
    return {
      verified: false,
      method: 'failed',
      error: errors.join('; ') || 'no verification destinations configured',
      checkedAt,
    };
  }

  private async signalNewCircuit(runtime: TorRuntime): Promise<void> {
    const socket = connect({
      host: '127.0.0.1',
      port: this.options.controlPort,
      timeout: 5_000,
    });
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once('connect', resolve);
        socket.once('timeout', () => reject(new Error('control connect timed out')));
        socket.once('error', reject);
      });
      socket.write('SIGNAL NEWNYM\r\n');
      await sleep(50);
    } finally {
      socket.destroy();
    }
    void runtime;
  }

  private async stopRuntime(runtime: TorRuntime): Promise<void> {
    runtime.stopping = true;
    const child = runtime.child;
    if (!child || runtime.exitCode !== null) return;
    child.kill('SIGTERM');
    const exited = await waitForExit(child, 10_000);
    if (!exited) child.kill('SIGKILL');
  }
}

function waitForExit(child: ChildProcessWithoutNullStreams, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    if (child.exitCode !== null) return resolve(true);
    const timer = setTimeout(() => {
      child.removeListener('exit', onExit);
      resolve(false);
    }, timeoutMs);
    const onExit = (): void => {
      clearTimeout(timer);
      resolve(true);
    };
    child.once('exit', onExit);
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sanitizeTorError(error: unknown, runtime: TorRuntime): TunnelError {
  if (error instanceof TunnelError) return error;
  return new TunnelError(
    `Managed tor transport failed: ${(error as Error).message ?? 'unknown error'}`,
    'TorTransportFailure',
    'dependencyFailure',
    true,
    { crashCount: runtime.crashCount },
  );
}
