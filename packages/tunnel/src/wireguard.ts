import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type {
  Endpoint,
  Tunnel,
  TunnelCapability,
  TunnelConfiguration,
  TunnelConnection,
  TunnelHealth,
  TunnelInterfaceIdentity,
  TunnelProvider,
  TunnelType,
  RoutingMode,
} from './index.js';
import { TunnelError, tunnelErrors, validateTunnelConfiguration } from './index.js';

const execFileAsync = promisify(execFile);
const WG_COMMAND = 'wg';
const IP_COMMAND = 'ip';
const KEY_PATTERN = /^[A-Za-z0-9+/]{43}=$/;
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_HANDSHAKE_MAX_AGE_MS = 180_000;
const DEFAULT_STARTUP_TIMEOUT_MS = 15_000;
const DEFAULT_POLL_INTERVAL_MS = 100;
const WG_SET_FROM_STDIN = 'IFS= read -r key; printf "%s\\n" "$key" | exec wg "$@"';

export interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}
export interface CommandRunner {
  run(
    command: string,
    args: string[],
    options?: { stdin?: string; timeoutMs?: number },
  ): Promise<CommandResult>;
}
export class NodeCommandRunner implements CommandRunner {
  async run(
    command: string,
    args: string[],
    options: { stdin?: string; timeoutMs?: number } = {},
  ): Promise<CommandResult> {
    try {
      const child = execFileAsync(command, args, {
        timeout: options.timeoutMs,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
      });
      if (options.stdin !== undefined && child.child.stdin) child.child.stdin.end(options.stdin);
      const result = await child;
      return { stdout: result.stdout, stderr: result.stderr, exitCode: 0 };
    } catch (error) {
      const failure = error as NodeJS.ErrnoException & {
        stdout?: string;
        stderr?: string;
        code?: number | string;
      };
      return {
        stdout: failure.stdout ?? '',
        stderr: failure.stderr ?? failure.message ?? 'command failed',
        exitCode: typeof failure.code === 'number' ? failure.code : 1,
      };
    }
  }
}
export interface WireGuardCredentialStore {
  getPrivateKey(credentialRef: string): Promise<string>;
}
export interface WireGuardKeyPair {
  privateKey: string;
  publicKey: string;
}
export interface WireGuardPeerConfig {
  publicKey: string;
  allowedIPs: string[];
  endpoint?: string;
  persistentKeepalive?: number;
}
export interface WireGuardProviderOptions {
  /**
   * Registry identity of this provider instance. Defaults to `wireguard`. A host that
   * enrols several WireGuard gateways registers one provider instance per gateway (each
   * with its own peer, interface and address) under a distinct id such as
   * `wireguard:<gateway-id>`; the id is routing identity only and carries no secret.
   */
  id?: string;
  commandRunner?: CommandRunner;
  credentialStore: WireGuardCredentialStore;
  interfaceName?: string;
  commandTimeoutMs?: number;
  handshakeMaxAgeMs?: number;
  startupTimeoutMs?: number;
  pollIntervalMs?: number;
  addressCidr?: string;
  peer: WireGuardPeerConfig;
  tunnelType?: TunnelType;
}
interface WireGuardRuntime {
  interfaceName: string;
  connectionId: string;
  connectedAt: string;
}
const capabilities: TunnelCapability[] = [
  'ipv4',
  'ipv6',
  'udp',
  'fullTunnel',
  'systemWide',
  'authentication',
  'keepalive',
  'reconnect',
  'healthCheck',
  'killSwitch',
];

export class WireGuardProvider implements TunnelProvider {
  readonly id: string;
  readonly type: TunnelType = 'vpn';
  readonly protocol = 'wireguard' as const;
  readonly endpoints: Endpoint[] = [];
  readonly supportedScopes = ['system' as const];
  readonly supportedRoutingModes: RoutingMode[] = ['fullTunnel', 'splitTunnel'];
  readonly capabilities = capabilities;
  private readonly commandRunner: CommandRunner;
  private readonly credentialStore: WireGuardCredentialStore;
  private readonly interfaceName: string;
  private readonly commandTimeoutMs: number;
  private readonly handshakeMaxAgeMs: number;
  private readonly startupTimeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly addressCidr: string | undefined;
  private readonly peer: WireGuardPeerConfig;
  private readonly tunnelType: TunnelType;
  private readonly runtime = new Map<string, WireGuardRuntime>();
  constructor(options: WireGuardProviderOptions) {
    if (options.id !== undefined && !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(options.id))
      throw tunnelErrors.configuration('WireGuard provider id is invalid');
    this.id = options.id ?? 'wireguard';
    this.commandRunner = options.commandRunner ?? new NodeCommandRunner();
    this.credentialStore = options.credentialStore;
    this.interfaceName = options.interfaceName ?? 'irpwg0';
    this.commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.handshakeMaxAgeMs = options.handshakeMaxAgeMs ?? DEFAULT_HANDSHAKE_MAX_AGE_MS;
    this.startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.addressCidr = options.addressCidr;
    this.peer = { ...options.peer, allowedIPs: [...options.peer.allowedIPs] };
    this.tunnelType = options.tunnelType ?? 'vpn';
    assertInterfaceName(this.interfaceName);
    assertPeer(this.peer);
    if (!Number.isInteger(this.commandTimeoutMs) || this.commandTimeoutMs <= 0)
      throw new Error('WireGuard commandTimeoutMs must be a positive integer');
    if (!Number.isInteger(this.handshakeMaxAgeMs) || this.handshakeMaxAgeMs <= 0)
      throw new Error('WireGuard handshakeMaxAgeMs must be a positive integer');
    if (!Number.isInteger(this.startupTimeoutMs) || this.startupTimeoutMs <= 0)
      throw new Error('WireGuard startupTimeoutMs must be a positive integer');
    if (!Number.isInteger(this.pollIntervalMs) || this.pollIntervalMs <= 0)
      throw new Error('WireGuard pollIntervalMs must be a positive integer');
  }
  capabilitiesInfo() {
    return {
      protocols: ['wireguard'],
      transports: ['udp'],
      addressFamilies: ['ipv4', 'ipv6', 'dual'],
      supportsReconnect: true,
      supportsHealthCheck: true,
    };
  }
  async create(config: TunnelConfiguration): Promise<Tunnel> {
    validateTunnelConfiguration(config);
    if (config.endpoint.protocol !== 'wireguard')
      throw tunnelErrors.unsupported('WireGuard provider requires a wireguard endpoint protocol');
    if (config.authentication.type !== 'key')
      throw tunnelErrors.auth('WireGuard requires key-based authentication');
    if (!config.credentialRef)
      throw tunnelErrors.configuration(
        'WireGuard requires a credential reference for the private key',
      );
    const created = new Date().toISOString();
    return {
      id: `wg-${randomUUID()}`,
      type: this.tunnelType,
      providerId: this.id,
      endpoint: cloneEndpoint(config.endpoint),
      state: 'configured',
      capabilities: [...this.capabilities],
      securityProfile: config.securityProfile,
      configuration: cloneConfig(config),
      health: {
        status: 'unknown',
        connectivity: false,
        handshake: false,
        keepalive: config.keepalive.enabled,
        routeReachable: false,
        dnsReachable: false,
        authenticated: true,
        checkedAt: created,
        leakProtection: 'unknown',
      },
      metadata: { interfaceName: this.interfaceName },
    };
  }
  async connect(tunnel: Tunnel): Promise<TunnelConnection> {
    this.assertTunnel(tunnel);
    const privateKey = await this.loadPrivateKey(tunnel.configuration.credentialRef);
    let createdInterface = false;
    try {
      createdInterface = await this.ensureInterface();
      await this.runWgSet(privateKey, tunnel.configuration.keepalive.intervalMs, tunnel.endpoint);
      if (this.addressCidr)
        await this.runIp(['address', 'replace', this.addressCidr, 'dev', this.interfaceName]);
      await this.runIp(['link', 'set', 'up', 'dev', this.interfaceName]);
      const connectedAt = new Date().toISOString();
      const connectionId = `wg-conn-${randomUUID()}`;
      this.runtime.set(tunnel.id, { interfaceName: this.interfaceName, connectionId, connectedAt });
      const health = await this.waitForHealthy(tunnel);
      if (health.status !== 'healthy') {
        await this.disconnect(
          {
            id: connectionId,
            tunnelId: tunnel.id,
            state: 'connected',
            statistics: {
              bytesSent: 0,
              bytesReceived: 0,
              packetsSent: 0,
              packetsReceived: 0,
              handshakeCount: 0,
              reconnectCount: 0,
              uptimeMs: 0,
            },
          },
          this.commandTimeoutMs,
        );
        throw new TunnelError(
          'WireGuard interface started but did not provide a fresh handshake before the startup deadline',
          'WireGuardHealthCheckFailed',
          'dependencyFailure',
          true,
          { healthStatus: health.status },
        );
      }
      return {
        id: connectionId,
        tunnelId: tunnel.id,
        state: 'connected',
        establishedAt: connectedAt,
        statistics: {
          bytesSent: 0,
          bytesReceived: 0,
          packetsSent: 0,
          packetsReceived: 0,
          handshakeCount: 1,
          reconnectCount: 0,
          uptimeMs: 0,
          lastHandshake: new Date().toISOString(),
        },
      };
    } catch (error) {
      this.runtime.delete(tunnel.id);
      if (createdInterface) {
        try {
          await this.runIp(['link', 'del', 'dev', this.interfaceName]);
        } catch {
          /* preserve original failure */
        }
      }
      throw sanitizeWireGuardError(error);
    }
  }
  async adopt(tunnel: Tunnel): Promise<TunnelConnection> {
    this.assertTunnel(tunnel);
    const peers = await this.existingPeers();
    if (peers === undefined)
      throw tunnelErrors.state(`WireGuard interface ${this.interfaceName} does not exist`);
    if (peers.length !== 1 || peers[0] !== this.peer.publicKey)
      throw tunnelErrors.configuration(
        `WireGuard interface ${this.interfaceName} is not configured with the expected peer`,
      );
    const connectedAt = new Date().toISOString();
    const connectionId = `wg-conn-${randomUUID()}`;
    this.runtime.set(tunnel.id, { interfaceName: this.interfaceName, connectionId, connectedAt });
    return {
      id: connectionId,
      tunnelId: tunnel.id,
      state: 'connected',
      establishedAt: connectedAt,
      statistics: {
        bytesSent: 0,
        bytesReceived: 0,
        packetsSent: 0,
        packetsReceived: 0,
        handshakeCount: 0,
        reconnectCount: 0,
        uptimeMs: 0,
      },
    };
  }
  async inspectInterface(): Promise<'absent' | 'owned' | 'foreign'> {
    let peers: string[] | undefined;
    try {
      peers = await this.existingPeers();
    } catch (error) {
      // A link with this name that is not WireGuard belongs to somebody else.
      if (error instanceof TunnelError) return 'foreign';
      throw error;
    }
    if (peers === undefined) return 'absent';
    // The same ownership rule discardOrphan removes by.
    return peers.every((key) => key === this.peer.publicKey) ? 'owned' : 'foreign';
  }
  /**
   * The actual interface this provider bound to `tunnelId` at connect time, taken from the
   * provider's own runtime record rather than from any caller-supplied configuration.
   * Undefined when this provider has no live tunnel under that ID.
   */
  async inspectInterfaceIdentity(tunnelId: string): Promise<TunnelInterfaceIdentity | undefined> {
    const runtime = this.runtime.get(tunnelId);
    if (!runtime) return undefined;
    return {
      tunnelId,
      interfaceName: runtime.interfaceName,
      status: await this.inspectInterface(),
    };
  }
  async discardOrphan(): Promise<boolean> {
    const peers = await this.existingPeers();
    if (peers === undefined) return false;
    // No peer at all means the process died between creating and configuring the interface.
    if (peers.some((key) => key !== this.peer.publicKey))
      throw tunnelErrors.configuration(
        `WireGuard interface ${this.interfaceName} has a foreign peer; it is left untouched`,
      );
    await this.runIp(['link', 'del', 'dev', this.interfaceName]);
    return true;
  }
  /** Peers of the managed interface name; undefined when no such interface exists. */
  private async existingPeers(): Promise<string[] | undefined> {
    const link = await this.commandRunner.run(
      IP_COMMAND,
      ['link', 'show', 'dev', this.interfaceName],
      { timeoutMs: this.commandTimeoutMs },
    );
    if (link.exitCode !== 0) {
      if (/does not exist|cannot find device/i.test(link.stderr)) return undefined;
      throw new Error(link.stderr || 'WireGuard interface lookup failed');
    }
    const show = await this.commandRunner.run(WG_COMMAND, ['show', this.interfaceName, 'peers'], {
      timeoutMs: this.commandTimeoutMs,
    });
    if (show.exitCode !== 0)
      throw tunnelErrors.configuration(`${this.interfaceName} is not a WireGuard interface`);
    return show.stdout.split(/\s+/).filter(Boolean);
  }
  async disconnect(connection: TunnelConnection, _timeoutMs: number): Promise<void> {
    const entry = [...this.runtime.entries()].find(
      ([, value]) => value.connectionId === connection.id,
    );
    if (!entry) return;
    try {
      await this.runIp(['link', 'del', 'dev', entry[1].interfaceName]);
    } finally {
      this.runtime.delete(entry[0]);
    }
  }
  async destroy(tunnel: Tunnel): Promise<void> {
    const runtime = this.runtime.get(tunnel.id);
    if (runtime)
      await this.disconnect(
        {
          id: runtime.connectionId,
          tunnelId: tunnel.id,
          state: 'connected',
          statistics: {
            bytesSent: 0,
            bytesReceived: 0,
            packetsSent: 0,
            packetsReceived: 0,
            handshakeCount: 0,
            reconnectCount: 0,
            uptimeMs: 0,
          },
        },
        this.commandTimeoutMs,
      );
  }
  async healthCheck(tunnel?: Tunnel): Promise<TunnelHealth> {
    const checkedAt = new Date().toISOString();
    if (!tunnel) return unknownHealth(checkedAt);
    const runtime = this.runtime.get(tunnel.id);
    if (!runtime) return { ...unknownHealth(checkedAt), status: 'unhealthy', authenticated: true };
    try {
      const show = await this.commandRunner.run(
        WG_COMMAND,
        ['show', runtime.interfaceName, 'latest-handshakes'],
        { timeoutMs: this.commandTimeoutMs },
      );
      if (show.exitCode !== 0)
        throw new Error(show.stderr || 'WireGuard latest-handshakes query failed');
      const latestHandshake = parseLatestHandshake(show.stdout);
      const handshakeAgeMs =
        latestHandshake === undefined
          ? Number.POSITIVE_INFINITY
          : Math.max(0, Date.now() - latestHandshake * 1000);
      const handshake = handshakeAgeMs <= this.handshakeMaxAgeMs;
      const state = await this.commandRunner.run(
        IP_COMMAND,
        ['link', 'show', 'dev', runtime.interfaceName],
        { timeoutMs: this.commandTimeoutMs },
      );
      const up = state.exitCode === 0 && /\bstate UP\b|<[^>]*UP[^>]*>/.test(state.stdout);
      return {
        status: up && handshake ? 'healthy' : up ? 'degraded' : 'unhealthy',
        connectivity: up,
        handshake,
        keepalive: tunnel.configuration.keepalive.enabled,
        routeReachable: up,
        dnsReachable: false,
        authenticated: true,
        checkedAt,
        leakProtection: 'unknown',
      };
    } catch {
      return { ...unknownHealth(checkedAt), status: 'unhealthy', authenticated: true };
    }
  }
  /**
   * Reads cumulative transfer counters for the one peer this provider owns.
   * Counters are read from `wg show <interface> transfer`; unknown peers,
   * malformed rows, command failures and values outside the safe integer
   * range fail closed rather than fabricating zero usage. The provider-native
   * RX/TX result must be adapted by the integration layer to the runtime's
   * UsageCounterSnapshot (bytesIn/bytesOut, measuredAt and source) contract;
   * this package does not claim that a production metering adapter is registered.
   */
  async readTransferCounters(tunnelId: string): Promise<{
    readonly bytesReceived: number;
    readonly bytesSent: number;
  }> {
    const runtime = this.runtime.get(tunnelId);
    if (!runtime) {
      throw tunnelErrors.state('WireGuard tunnel is not active in this provider process');
    }
    const result = await this.commandRunner.run(
      WG_COMMAND,
      ['show', runtime.interfaceName, 'transfer'],
      { timeoutMs: this.commandTimeoutMs },
    );
    if (result.exitCode !== 0) {
      throw new Error(result.stderr || 'WireGuard transfer-counter query failed');
    }

    const rows = result.stdout.trim().split(/\r?\n/).filter(Boolean);
    if (rows.length !== 1) {
      throw new Error(
        'WireGuard transfer-counter response must contain exactly the configured peer',
      );
    }
    const fields = rows[0]!.trim().split(/\s+/);
    if (fields.length !== 3 || fields[0] !== this.peer.publicKey) {
      throw new Error('WireGuard transfer-counter response does not match the configured peer');
    }
    const parseBytes = (value: string, label: string): number => {
      if (!/^\d+$/.test(value)) throw new Error(`WireGuard ${label} counter is malformed`);
      const bytes = Number(value);
      if (!Number.isSafeInteger(bytes) || bytes < 0) {
        throw new Error(`WireGuard ${label} counter exceeds the safe integer range`);
      }
      return bytes;
    };
    return {
      bytesReceived: parseBytes(fields[1]!, 'received'),
      bytesSent: parseBytes(fields[2]!, 'sent'),
    };
  }

  static async generateKeyPair(
    commandRunner: CommandRunner = new NodeCommandRunner(),
  ): Promise<WireGuardKeyPair> {
    const privateResult = await commandRunner.run(WG_COMMAND, ['genkey']);
    if (privateResult.exitCode !== 0)
      throw new Error(privateResult.stderr || 'WireGuard private key generation failed');
    const privateKey = privateResult.stdout.trim();
    assertKey(privateKey, 'private key');
    const publicResult = await commandRunner.run(WG_COMMAND, ['pubkey'], {
      stdin: `${privateKey}\n`,
    });
    if (publicResult.exitCode !== 0)
      throw new Error(publicResult.stderr || 'WireGuard public key derivation failed');
    const publicKey = publicResult.stdout.trim();
    assertKey(publicKey, 'public key');
    return { privateKey, publicKey };
  }
  private async loadPrivateKey(credentialRef: string | undefined): Promise<string> {
    if (!credentialRef)
      throw tunnelErrors.auth('WireGuard private key credential reference is required');
    const key = (await this.credentialStore.getPrivateKey(credentialRef)).trim();
    assertKey(key, 'private key');
    return key;
  }
  private async ensureInterface(): Promise<boolean> {
    const result = await this.commandRunner.run(
      IP_COMMAND,
      ['link', 'show', 'dev', this.interfaceName],
      { timeoutMs: this.commandTimeoutMs },
    );
    if (result.exitCode === 0)
      throw tunnelErrors.configuration(
        `WireGuard interface ${this.interfaceName} already exists and is not owned by this provider`,
      );
    await this.runIp(['link', 'add', 'dev', this.interfaceName, 'type', 'wireguard']);
    return true;
  }
  private async runWgSet(
    privateKey: string,
    keepaliveMs: number,
    endpoint: Endpoint,
  ): Promise<void> {
    const peerEndpoint = this.peer.endpoint ?? formatEndpoint(endpoint);
    const keepaliveSeconds =
      this.peer.persistentKeepalive ??
      (keepaliveMs > 0 ? Math.max(1, Math.min(65535, Math.round(keepaliveMs / 1000))) : 0);
    const args = [
      'set',
      this.interfaceName,
      'private-key',
      // The key is never written to disk or put in argv: it reaches `wg` on a pipe. A key file in
      // a temporary directory is refused by confined `wg` builds (Ubuntu's AppArmor profile).
      '/dev/stdin',
      'peer',
      this.peer.publicKey,
      'allowed-ips',
      this.peer.allowedIPs.join(','),
      'endpoint',
      peerEndpoint,
    ];
    if (keepaliveSeconds > 0) args.push('persistent-keepalive', String(keepaliveSeconds));
    // Node hands a child a socket as stdin, and `wg` cannot open a socket as a key file (ENXIO),
    // so a real pipe is made by the shell: `read` and the `printf` builtin keep the key out of argv.
    const result = await this.commandRunner.run('sh', ['-c', WG_SET_FROM_STDIN, 'sh', ...args], {
      stdin: `${privateKey}\n`,
      timeoutMs: this.commandTimeoutMs,
    });
    if (result.exitCode !== 0) throw new Error(result.stderr || 'WireGuard configuration failed');
  }
  private async runIp(args: string[]): Promise<void> {
    const result = await this.commandRunner.run(IP_COMMAND, args, {
      timeoutMs: this.commandTimeoutMs,
    });
    if (result.exitCode !== 0) throw new Error(result.stderr || `ip ${args.join(' ')} failed`);
  }
  private async waitForHealthy(tunnel: Tunnel): Promise<TunnelHealth> {
    const deadline = Date.now() + this.startupTimeoutMs;
    let last = await this.healthCheck(tunnel);
    while (last.status !== 'healthy' && Date.now() < deadline) {
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(this.pollIntervalMs, Math.max(1, deadline - Date.now()))),
      );
      last = await this.healthCheck(tunnel);
    }
    return last;
  }
  private assertTunnel(tunnel: Tunnel): void {
    if (tunnel.providerId !== this.id)
      throw tunnelErrors.configuration('Tunnel is not owned by WireGuard provider');
    if (tunnel.endpoint.protocol !== 'wireguard')
      throw tunnelErrors.unsupported('Tunnel endpoint is not WireGuard');
    if (tunnel.configuration.authentication.type !== 'key')
      throw tunnelErrors.auth('WireGuard requires key-based authentication');
    if (!tunnel.configuration.credentialRef)
      throw tunnelErrors.auth('WireGuard tunnel is missing private-key credential reference');
  }
}
function assertKey(value: string, label: string): void {
  if (!KEY_PATTERN.test(value))
    throw new TunnelError(
      `invalid WireGuard ${label}`,
      'WireGuardInvalidKey',
      'configurationFailure',
      false,
    );
}
function assertInterfaceName(value: string): void {
  if (!/^[A-Za-z0-9_-]{1,15}$/.test(value))
    throw new Error('WireGuard interfaceName must be a short alphanumeric interface name');
}
function assertPeer(peer: WireGuardPeerConfig): void {
  assertKey(peer.publicKey, 'peer public key');
  if (peer.allowedIPs.length === 0)
    throw new Error('WireGuard peer must declare at least one allowed IP');
  for (const cidr of peer.allowedIPs) {
    if (
      !/^(?:[0-9]{1,3}\.){3}[0-9]{1,3}\/(?:[0-9]|[1-2][0-9]|3[0-2])$|^[0-9a-fA-F:]+\/(?:[0-9]|[1-9][0-9]|1[0-2][0-8])$/.test(
        cidr,
      )
    )
      throw new Error(`invalid WireGuard allowed IP: ${cidr}`);
  }
  if (peer.endpoint !== undefined && !/^[^\s:]+:\d+$/.test(peer.endpoint))
    throw new Error('WireGuard peer endpoint must be host:port');
  if (
    peer.persistentKeepalive !== undefined &&
    (!Number.isInteger(peer.persistentKeepalive) ||
      peer.persistentKeepalive < 0 ||
      peer.persistentKeepalive > 65535)
  )
    throw new Error('WireGuard persistentKeepalive must be an integer 0-65535');
}
function formatEndpoint(endpoint: Endpoint): string {
  const host =
    endpoint.addressFamily === 'ipv6' && !endpoint.host.startsWith('[')
      ? `[${endpoint.host}]`
      : endpoint.host;
  const port = endpoint.port ?? 51820;
  return `${host}:${port}`;
}
function cloneEndpoint(endpoint: Endpoint): Endpoint {
  return { ...endpoint, metadata: { ...endpoint.metadata } };
}
function cloneConfig(config: TunnelConfiguration): TunnelConfiguration {
  return {
    ...config,
    endpoint: cloneEndpoint(config.endpoint),
    authentication: { ...config.authentication },
    capabilities: [...config.capabilities],
    keepalive: { ...config.keepalive },
    mtu: { ...config.mtu },
    securityProfile: config.securityProfile,
    ...(config.splitTunnel
      ? {
          splitTunnel: {
            ...config.splitTunnel,
            includedDestinations: [...config.splitTunnel.includedDestinations],
            excludedDestinations: [...config.splitTunnel.excludedDestinations],
          },
        }
      : {}),
    ...(config.metadata ? { metadata: { ...config.metadata } } : {}),
  };
}
function unknownHealth(checkedAt: string): TunnelHealth {
  return {
    status: 'unknown',
    connectivity: false,
    handshake: false,
    keepalive: false,
    routeReachable: false,
    dnsReachable: false,
    authenticated: false,
    checkedAt,
    leakProtection: 'unknown',
  };
}
function parseLatestHandshake(stdout: string): number | undefined {
  const lines = stdout.trim().split('\n').filter(Boolean);
  let latest: number | undefined;
  for (const line of lines) {
    const parts = line.trim().split(/\s+/);
    const timestamp = Number(parts[parts.length - 1]);
    if (Number.isFinite(timestamp) && timestamp > 0 && (latest === undefined || timestamp > latest))
      latest = timestamp;
  }
  return latest;
}
function sanitizeWireGuardError(error: unknown): Error {
  if (error instanceof TunnelError) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new TunnelError(message, 'WireGuardFailure', 'dependencyFailure', true);
}
