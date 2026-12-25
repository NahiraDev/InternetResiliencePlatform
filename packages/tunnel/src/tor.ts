import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { access, chmod, lstat, mkdir, open, readFile, readdir, rm, unlink } from 'node:fs/promises';
import { connect, createServer, isIP, type Socket } from 'node:net';
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { join, isAbsolute } from 'node:path';
import tls from 'node:tls';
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
const DEFAULT_DATA_DIRECTORY_ROOT = '/var/lib/irp/tor';
const DEFAULT_STARTUP_TIMEOUT_MS = 120_000;
const DEFAULT_VERIFY_TIMEOUT_MS = 15_000;
const DEFAULT_BOOTSTRAP_TARGET = 100;
const DEFAULT_MAX_RESTART_ATTEMPTS = 5;
const DEFAULT_RESTART_BACKOFF_MS = 500;
const DEFAULT_MAX_RESTART_BACKOFF_MS = 30_000;
const DEFAULT_CONTROL_SIGNAL_TIMEOUT_MS = 5_000;
const MAX_STDERR_TAIL_LINES = 20;
const CONFIG_CHECK_TIMEOUT_MS = 10_000;
const MAX_HTTP_STATUS_BYTES = 1024;
const MAX_BRIDGE_LINES = 8;
const SAFE_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
const SAFE_ABSOLUTE_PATH_PATTERN = /^\/[^\s\r\n\0"\\]+$/;

export const DEFAULT_SNOWFLAKE_BROKER_URL = 'https://snowflake-broker.torproject.net/';
export const DEFAULT_SNOWFLAKE_FRONTS = 'cdn.snowflake.www.constructor.dev';
export const DEFAULT_SNOWFLAKE_ICE = 'stun:stun.l.google.com:19302';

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

const DEFAULT_TRANSPORT_EXECUTABLES: Record<TorTransport, string> = {
  snowflake: '/usr/bin/snowflake-client',
  webtunnel: '/usr/bin/webtunnel-client',
  obfs4: '/usr/bin/obfs4proxy',
  meek: '/usr/bin/meek-client',
};

/**
 * Result of verifying that traffic actually egresses the managed transport.
 * Readiness is never inferred from a local SOCKS listener or bootstrap
 * message alone; a real external TCP destination must be reached.
 */
export interface EgressVerificationResult {
  verified: boolean;
  method: 'external-tls-destination' | 'external-tcp-destination' | 'socks-handshake-only' | 'failed';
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
  /** Command or absolute path to the tor binary; overridable for tests/packaging. */
  torPath?: string;
  /** Root directory under which each tunnel gets a private 0700 data directory. */
  dataDirectoryRoot?: string;
  /**
   * Loopback PORT for the internal SOCKS5 endpoint IRP supervises. Omit to
   * allocate a free loopback port at connect time. Never a user-facing proxy.
   */
  socksPort?: number;
  /** Loopback port for the tor control protocol (used for circuit rotation). Omit for dynamic. */
  controlPort?: number;
  /**
   * Operator-provided bridge lines. Only used for bridge-based transports
   * (webtunnel/obfs4/meek). Snowflake obtains bridges via its broker and must
   * not require user-pasted bridges.
   */
  bridgeLines?: string[];
  /** Absolute path to the pluggable transport executable. */
  transportExecutable?: string;
  /** Snowflake broker URL (https only, zero-touch default). */
  snowflakeBrokerUrl?: string;
  /** Snowflake fronts (comma-separated host[:port]). */
  snowflakeFronts?: string;
  /** Snowflake STUN server(s) (comma-separated stun:host:port). */
  snowflakeIce?: string;
  /** Deadline for bootstrap to reach BOOTSTRAP_DONE. */
  startupTimeoutMs?: number;
  /** Deadline for a single external egress verification attempt. */
  verifyTimeoutMs?: number;
  /** Bootstrap percentage required before readiness checks run. */
  bootstrapTarget?: number;
  /** External TCP/TLS destinations probed (in order) to prove real egress. */
  verificationDestinations?: Array<{ host: string; port: number }>;
  /** Injectable verifier so tests can simulate every failure mode. */
  verifyEgress?: (endpoint: Endpoint) => Promise<EgressVerificationResult>;
  /** Injectable process spawner so tests can simulate crashes/churn. */
  spawnProcess?: (
    command: string,
    args: string[],
  ) => ChildProcessWithoutNullStreams | Promise<ChildProcessWithoutNullStreams>;
  /** Injectable control-port SIGNAL NEWNYM implementation for tests. */
  sendNewNym?: (controlPort: number, cookiePath: string, timeoutMs: number) => Promise<void>;
  /** Bounded supervised restarts after an unexpected exit or failed egress probe. */
  maxRestartAttempts?: number;
  restartBackoffMs?: number;
  maxRestartBackoffMs?: number;
  controlSignalTimeoutMs?: number;
  /** Remove the per-tunnel data directory on destroy/failed connect. Default true. */
  cleanupDataDirectory?: boolean;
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
  connecting: boolean;
  egress: EgressVerificationResult | undefined;
  stopping: boolean;
  socksPort: number;
  controlPort: number;
  socksEndpoint: Endpoint;
  dataDirectory: string;
  torrcPath: string;
  cookieAuthFile: string;
  runtimeStatePath: string;
  restartAttempts: number;
  restartTimer: NodeJS.Timeout | undefined;
  restartExhausted: boolean;
  lastRecoveredAt: string | undefined;
  lastError: string | undefined;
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

function isLoopbackHost(host: string): boolean {
  return host === '127.0.0.1' || host === '::1' || host === 'localhost';
}

function assertLoopbackEndpoint(endpoint: Endpoint): void {
  if (!isLoopbackHost(endpoint.host))
    throw tunnelErrors.configuration('Managed Tor SOCKS endpoint must be on loopback');
  assertPort('socks endpoint port', endpoint.port);
}

function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function validateAbsoluteExecutable(value: string, name: string): string {
  if (!SAFE_ABSOLUTE_PATH_PATTERN.test(value))
    throw new Error(`Tor ${name} must be an absolute path without whitespace or quotes`);
  return value;
}

function validateTorCommand(value: string): string {
  if (!value || hasControlCharacters(value) || /\s/.test(value))
    throw new Error('Tor torPath must be a command name or absolute path without whitespace');
  if (value.includes('/') && !isAbsolute(value))
    throw new Error('Tor torPath must be a command name or absolute path');
  return value;
}

function validateDataDirectoryRoot(value: string): string {
  if (!isAbsolute(value) || hasControlCharacters(value))
    throw new Error('Tor dataDirectoryRoot must be an absolute path without control characters');
  return value;
}

function quoteTorrcPath(value: string): string {
  if (hasControlCharacters(value)) throw new Error('Tor path contains control characters');
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

function validateSnowflakeBrokerUrl(value: string): string {
  if (!value || hasControlCharacters(value) || /["\\\s]/.test(value))
    throw new Error('Tor snowflakeBrokerUrl is invalid');
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Tor snowflakeBrokerUrl must be a valid https URL');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash)
    throw new Error('Tor snowflakeBrokerUrl must be an https URL without credentials or fragment');
  return value;
}

function validateSnowflakeFronts(value: string): string[] {
  const fronts = value.split(',');
  if (!fronts.length || fronts.length > 8)
    throw new Error('Tor snowflakeFronts must contain between 1 and 8 fronts');
  for (const front of fronts) {
    if (
      !/^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?(?::\d{1,5})?$/.test(front)
    )
      throw new Error('Tor snowflakeFronts contains an invalid host');
    const port = front.includes(':') ? Number(front.slice(front.lastIndexOf(':') + 1)) : undefined;
    if (port !== undefined && (port < 1 || port > 65_535))
      throw new Error('Tor snowflakeFronts contains an invalid port');
  }
  return fronts;
}

function validateSnowflakeIce(value: string): string[] {
  const servers = value.split(',');
  if (!servers.length || servers.length > 8)
    throw new Error('Tor snowflakeIce must contain between 1 and 8 STUN servers');
  for (const server of servers) {
    if (!/^stun:[A-Za-z0-9.-]+:\d{1,5}$/.test(server))
      throw new Error('Tor snowflakeIce contains an invalid STUN server');
    const port = Number(server.slice(server.lastIndexOf(':') + 1));
    if (port < 1 || port > 65_535)
      throw new Error('Tor snowflakeIce contains an invalid port');
  }
  return servers;
}

function validateBridgeLine(line: string, transport: TorTransport): string {
  const trimmed = line.trim().replace(/^Bridge\s+/i, '');
  if (!trimmed || trimmed.length > 512 || hasControlCharacters(trimmed) || /["\\]/.test(trimmed))
    throw new Error('Tor bridge line contains invalid characters');
  if (!trimmed.startsWith(`${transport} `))
    throw new Error(`Tor bridge line must start with '${transport} '`);
  return trimmed;
}

/** RFC1918 / loopback / link-local / multicast / reserved ranges that must stay direct. */
function isLocalOrPrivateHost(host: string): boolean {
  const lower = host.toLowerCase().replace(/\.$/, '');
  if (
    lower === 'localhost' ||
    lower.endsWith('.localhost') ||
    lower.endsWith('.local') ||
    lower.endsWith('.internal') ||
    lower.endsWith('.home.arpa')
  )
    return true;
  const version = isIP(lower);
  if (version === 4) {
    const parts = lower.split('.').map(Number);
    if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255))
      return true;
    const [a, b] = parts as [number, number, number, number];
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      a >= 224
    );
  }
  if (version === 6) {
    const normalized = lower.replace(/^\[|\]$/g, '');
    return (
      normalized === '::' ||
      normalized === '::1' ||
      normalized.startsWith('fc') ||
      normalized.startsWith('fd') ||
      normalized.startsWith('fe8') ||
      normalized.startsWith('fe9') ||
      normalized.startsWith('fea') ||
      normalized.startsWith('feb') ||
      normalized.startsWith('ff') ||
      normalized.startsWith('::ffff:127.') ||
      normalized.startsWith('::ffff:10.') ||
      normalized.startsWith('::ffff:192.168.')
    );
  }
  return false;
}

function assertExternalProbeDestination(destination: { host: string; port: number }): void {
  if (
    !destination.host ||
    destination.host.length > 253 ||
    /\s/.test(destination.host) ||
    hasControlCharacters(destination.host) ||
    isLocalOrPrivateHost(destination.host)
  )
    throw new Error('Tor verification destinations must be external hosts');
  assertPort('verification destination port', destination.port);
}

function defaultEgressProbes(): Array<{ host: string; port: number }> {
  return [
    { host: 'check.torproject.org', port: 443 },
    { host: 'one.one.one.one', port: 443 },
  ];
}

// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_PATTERN = /\x1b\[[0-9;]*[A-Za-z]/g;
function stripControlCharacters(value: string): string {
  let result = '';
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 0x09) {
      result += ' ';
      continue;
    }
    if (code <= 0x08 || (code >= 0x0b && code <= 0x1f) || code === 0x7f) continue;
    result += value[index];
  }
  return result;
}

function sanitizeLogLine(line: string): string {
  const stripped = stripControlCharacters(line.replace(ANSI_ESCAPE_PATTERN, ''));
  const redacted = stripped
    .replace(
      /\b(AUTHENTICATE|HASHEDPASSWORD|PASSWORD|COOKIE|TOKEN|SECRET)\b\s+\S+/gi,
      '$1 [redacted]',
    )
    .replace(/\b(?:bridge|clienttransportplugin)\b[^\n]*/gi, '[redacted transport configuration]');
  return redacted.length > 200 ? `${redacted.slice(0, 197)}...` : redacted;
}

function sanitizeErrorText(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const clean = sanitizeLogLine(raw.replace(/[\r\n]+/g, ' ').trim());
  return clean || 'unknown error';
}

class BufferedSocketReader {
  private buffer = Buffer.alloc(0);
  private ended = false;
  private failure: Error | undefined;
  private pending:
    | {
        readonly length: number;
        readonly resolve: (value: Buffer) => void;
        readonly reject: (error: Error) => void;
      }
    | undefined;
  private readonly timer: NodeJS.Timeout;

  constructor(
    private readonly socket: Socket,
    private readonly timeoutMs: number,
  ) {
    this.timer = setTimeout(() => {
      this.fail(new Error('SOCKS exchange timed out'));
      this.socket.destroy();
    }, timeoutMs);
    this.timer.unref?.();
    socket.on('data', this.onData);
    socket.once('error', this.onError);
    socket.once('close', this.onClose);
    socket.once('end', this.onClose);
  }

  readExactly(length: number): Promise<Buffer> {
    if (this.failure) return Promise.reject(this.failure);
    if (this.ended) return Promise.reject(new Error('SOCKS exchange socket closed'));
    if (this.buffer.length >= length) {
      const result = this.buffer.subarray(0, length);
      this.buffer = this.buffer.subarray(length);
      return Promise.resolve(Buffer.from(result));
    }
    if (this.pending) return Promise.reject(new Error('Concurrent SOCKS read'));
    return new Promise<Buffer>((resolve, reject) => {
      this.pending = { length, resolve, reject };
    });
  }

  detach(): void {
    clearTimeout(this.timer);
    this.socket.removeListener('data', this.onData);
    this.socket.removeListener('error', this.onError);
    this.socket.removeListener('close', this.onClose);
    this.socket.removeListener('end', this.onClose);
    if (this.buffer.length > 0) this.socket.unshift(this.buffer);
    this.buffer = Buffer.alloc(0);
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.socket.removeListener('data', this.onData);
    this.socket.removeListener('error', this.onError);
    this.socket.removeListener('close', this.onClose);
    this.socket.removeListener('end', this.onClose);
  }

  private readonly onData = (chunk: Buffer): void => {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    this.flush();
  };

  private readonly onError = (error: Error): void => {
    this.fail(error);
  };

  private readonly onClose = (): void => {
    this.fail(new Error('SOCKS exchange socket closed'));
  };

  private fail(error: Error): void {
    this.failure = error;
    this.ended = true;
    const pending = this.pending;
    this.pending = undefined;
    pending?.reject(error);
  }

  private flush(): void {
    const pending = this.pending;
    if (!pending || this.buffer.length < pending.length) return;
    const result = this.buffer.subarray(0, pending.length);
    this.buffer = this.buffer.subarray(pending.length);
    this.pending = undefined;
    pending.resolve(Buffer.from(result));
  }
}

function connectSocket(endpoint: Endpoint, timeoutMs: number): Promise<Socket> {
  assertLoopbackEndpoint(endpoint);
  return new Promise<Socket>((resolve, reject) => {
    const socket = connect({ host: endpoint.host, port: endpoint.port });
    socket.setNoDelay(true);
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(new Error('SOCKS connect timed out'));
    }, timeoutMs);
    timer.unref?.();
    const cleanup = (): void => {
      clearTimeout(timer);
      socket.removeListener('connect', onConnect);
      socket.removeListener('error', onError);
    };
    const onConnect = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(socket);
    };
    const onError = (error: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    socket.once('connect', onConnect);
    socket.once('error', onError);
  });
}

/**
 * Opens a real SOCKS5 (RFC 1928) no-auth CONNECT stream to the destination with
 * remote hostname resolution (ATYP=0x03), per Tor's SOCKS extensions. The full
 * variable-length reply (including BND.ADDR/BND.PORT) is consumed before the
 * socket is handed off; any buffered bytes are pushed back for the caller.
 */
async function openSocks5Tunnel(
  endpoint: Endpoint,
  destination: { host: string; port: number },
  timeoutMs: number,
): Promise<Socket> {
  if (!destination.host || /\s/.test(destination.host) || hasControlCharacters(destination.host))
    throw tunnelErrors.configuration('Invalid verification destination host');
  const hostBytes = Buffer.from(destination.host, 'utf8');
  if (hostBytes.length > 255) throw new Error('SOCKS5 hostname too long');
  assertPort('verification destination port', destination.port);
  const socket = await connectSocket(endpoint, timeoutMs);
  const reader = new BufferedSocketReader(socket, timeoutMs);
  try {
    socket.write(Buffer.from([0x05, 0x01, 0x00]));
    const greeting = await reader.readExactly(2);
    if (greeting[0] !== 0x05)
      throw new Error(`SOCKS5 greeting malformed (version=${greeting[0]})`);
    if (greeting[1] === 0xff) throw new Error('SOCKS5 transport offered no acceptable auth method');
    if (greeting[1] !== 0x00)
      throw new Error(`SOCKS5 transport requires unsupported auth method=${greeting[1]}`);
    const request = Buffer.concat([
      Buffer.from([0x05, 0x01, 0x00, 0x03]),
      Buffer.from([hostBytes.length]),
      hostBytes,
      Buffer.from([(destination.port >> 8) & 0xff, destination.port & 0xff]),
    ]);
    socket.write(request);
    const header = await reader.readExactly(4);
    if (header[0] !== 0x05) throw new Error(`SOCKS5 response malformed (version=${header[0]})`);
    if (header[2] !== 0x00) throw new Error('SOCKS5 response reserved byte is non-zero');
    const status = header[1]!;
    if (status !== 0x00)
      throw new Error(`SOCKS5 CONNECT refused by transport (status=0x${status.toString(16)})`);
    const atyp = header[3]!;
    let addressLength: number;
    if (atyp === 0x01) addressLength = 4;
    else if (atyp === 0x04) addressLength = 16;
    else if (atyp === 0x03) {
      const length = await reader.readExactly(1);
      addressLength = length[0]!;
      if (addressLength === 0) throw new Error('SOCKS5 response contained an empty address');
    } else {
      throw new Error(`SOCKS5 response has unsupported address type=${atyp}`);
    }
    await reader.readExactly(addressLength);
    await reader.readExactly(2);
    reader.detach();
    return socket;
  } catch (error) {
    reader.dispose();
    socket.destroy();
    throw error;
  }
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
  const socket = await openSocks5Tunnel(endpoint, destination, timeoutMs).catch((error: unknown) => {
    throw error instanceof TunnelError
      ? error
      : new Error(sanitizeErrorText(error));
  });
  socket.destroy();
}

/**
 * Opens a SOCKS5 tunnel, completes a certificate- and hostname-verified TLS
 * handshake and requires an HTTP status from the external destination. SNI is sent only for DNS names; the
 * certificate identity is always verified against the requested host.
 */
export async function socks5TlsProbe(
  endpoint: Endpoint,
  destination: { host: string; port: number },
  timeoutMs: number,
  /** Extra trust anchor; verification stays on. */
  trust: { ca?: string } = {},
): Promise<{ latencyMs: number }> {
  const started = Date.now();
  const socket = await openSocks5Tunnel(endpoint, destination, timeoutMs);
  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const hostIsIp = isIP(destination.host) !== 0;
      const tlsSocket = tls.connect({
        socket,
        rejectUnauthorized: true,
        ...trust,
        ...(hostIsIp ? { host: destination.host } : { servername: destination.host }),
      });
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        tlsSocket.destroy();
        reject(new Error('SOCKS5 TLS/HTTP verification timed out'));
      }, timeoutMs);
      timer.unref?.();
      const finish = (error?: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) {
          tlsSocket.destroy();
          reject(error);
        } else {
          tlsSocket.destroy();
          resolve();
        }
      };
      let response = '';
      tlsSocket.once('secureConnect', () => {
        const hostHeader = isIP(destination.host) === 6 ? `[${destination.host}]` : destination.host;
        tlsSocket.write(`HEAD / HTTP/1.1\r\nHost: ${hostHeader}\r\nConnection: close\r\n\r\n`);
      });
      tlsSocket.on('data', (chunk: Buffer) => {
        response += chunk.toString('latin1');
        const end = response.indexOf('\r\n');
        if (end < 0 && response.length <= MAX_HTTP_STATUS_BYTES) return;
        // Any well-formed status proves an HTTP exchange; 5xx can come from a failing gateway.
        finish(
          /^HTTP\/1\.[01] [1-4]\d\d[ \r]/.test(response)
            ? undefined
            : new Error('Destination did not return a usable HTTP response'),
        );
      });
      tlsSocket.once('error', (error: Error) => finish(error));
      tlsSocket.once('close', () => {
        if (!settled) finish(new Error('TLS connection closed before secure connect'));
      });
    });
    return { latencyMs: Date.now() - started };
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

async function allocateLoopbackPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (!address || typeof address === 'string')
    throw new Error('Failed to allocate a loopback port for managed tor');
  return address.port;
}

async function writePrivateFile(path: string, content: string | Buffer): Promise<void> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(
      path,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | fsConstants.O_NOFOLLOW,
      0o600,
    );
    await handle.writeFile(content);
    await handle.chmod(0o600);
  } catch (error) {
    if (error instanceof Error && 'code' in error && (error as NodeJS.ErrnoException).code === 'ELOOP')
      throw new Error('Tor managed file must not be a symbolic link');
    throw error;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function ensurePrivateDirectory(path: string, root: boolean): Promise<void> {
  let stats;
  try {
    stats = await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    await mkdir(path, { recursive: root, mode: 0o700 });
    stats = await lstat(path);
  }
  if (stats.isSymbolicLink()) throw new Error('Tor managed directory must not be a symbolic link');
  if (!stats.isDirectory()) throw new Error('Tor managed path must be a directory');
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  if (uid !== undefined && stats.uid !== uid)
    throw new Error('Tor managed directory is owned by another user');
  await chmod(path, 0o700);
  const verified = await lstat(path);
  if ((verified.mode & 0o077) !== 0)
    throw new Error('Tor managed directory permissions must be 0700');
}

function readCookieAuth(path: string): Promise<string> {
  return readFile(path)
    .then((raw) => {
      if (raw.length === 32) return raw.toString('hex');
      const text = raw.toString('utf8').trim();
      if (/^[0-9a-fA-F]{64}$/.test(text)) return text.toLowerCase();
      throw new Error('Tor control cookie has an unexpected format');
    })
    .catch(() => {
      throw new Error('Tor control cookie is unavailable');
    });
}

/** Sends AUTHENTICATE + SIGNAL NEWNYM to a loopback Tor control port. */
export async function signalTorNewNym(
  controlPort: number,
  cookiePath: string,
  timeoutMs: number,
): Promise<void> {
  assertPort('controlPort', controlPort);
  const cookie = await readCookieAuth(cookiePath);
  const socket = await new Promise<Socket>((resolve, reject) => {
    const started = Date.now();
    const attempt = (): void => {
      const candidate = connect({ host: '127.0.0.1', port: controlPort });
      candidate.setNoDelay(true);
      const fail = (error: Error): void => {
        candidate.destroy();
        if (Date.now() - started < timeoutMs && (error as NodeJS.ErrnoException).code === 'ECONNREFUSED') {
          setTimeout(attempt, 50).unref?.();
        } else reject(error);
      };
      candidate.once('error', fail);
      candidate.once('connect', () => {
        candidate.removeListener('error', fail);
        resolve(candidate);
      });
    };
    attempt();
  });
  try {
    socket.setEncoding('utf8');
    let buffer = '';
    const waiters: Array<(line: string) => void> = [];
    let failure: Error | undefined;
    const deliver = (line: string): void => {
      const waiter = waiters.shift();
      if (waiter) waiter(line);
    };
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      let index = buffer.indexOf('\r\n');
      while (index >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        deliver(line);
        index = buffer.indexOf('\r\n');
      }
    });
    socket.once('error', (error: Error) => {
      failure = error;
      while (waiters.length) waiters.shift()!(lineWithFailure(failure));
    });
    socket.once('close', () => {
      if (!failure) failure = new Error('Tor control connection closed');
      while (waiters.length) waiters.shift()!(lineWithFailure(failure));
    });
    const readResponse = async (): Promise<string[]> => {
      const lines: string[] = [];
      for (;;) {
        const line = await new Promise<string>((resolve, reject) => {
          if (buffer.includes('\r\n')) {
            const index = buffer.indexOf('\r\n');
            const value = buffer.slice(0, index);
            buffer = buffer.slice(index + 2);
            resolve(value);
            return;
          }
          if (failure) return reject(failure);
          const timer = setTimeout(() => reject(new Error('Tor control response timed out')), timeoutMs);
          timer.unref?.();
          waiters.push((value) => {
            clearTimeout(timer);
            if (failure && value === lineWithFailure(failure)) reject(failure);
            else resolve(value);
          });
        });
        lines.push(line);
        if (/^\d{3} /.test(line)) {
          if (!line.startsWith('250')) throw new Error(`Tor control command failed (${line.slice(0, 3)})`);
          return lines;
        }
        if (!/^\d{3}-/.test(line)) throw new Error('Tor control response was malformed');
        if (lines.length > 64) throw new Error('Tor control response was too large');
      }
    };
    socket.write(`AUTHENTICATE "${cookie}"\r\n`);
    await readResponse();
    socket.write('SIGNAL NEWNYM\r\n');
    await readResponse();
  } finally {
    socket.destroy();
  }
}

function lineWithFailure(error: Error): string {
  return `__error__:${error.message}`;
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
      | 'dataDirectoryRoot'
      | 'startupTimeoutMs'
      | 'verifyTimeoutMs'
      | 'bootstrapTarget'
      | 'verificationDestinations'
      | 'maxRestartAttempts'
      | 'restartBackoffMs'
      | 'maxRestartBackoffMs'
      | 'controlSignalTimeoutMs'
      | 'cleanupDataDirectory'
    >
  > &
    TorProviderOptions;
  private readonly transportExecutable: string;
  private readonly snowflakeBrokerUrl: string;
  private readonly snowflakeFronts: string[];
  private readonly snowflakeIce: string[];
  private readonly validatedBridgeLines: string[];
  private readonly runtime = new Map<string, TorRuntime>();
  private activeSocksEndpoint: Endpoint | undefined;
  private closed = false;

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
    if (options.bridgeLines && options.bridgeLines.length > MAX_BRIDGE_LINES)
      throw tunnelErrors.configuration(`Tor allows at most ${MAX_BRIDGE_LINES} bridge lines`);
    if (options.socksPort !== undefined) assertPort('socksPort', options.socksPort);
    if (options.controlPort !== undefined) assertPort('controlPort', options.controlPort);
    if (
      options.socksPort !== undefined &&
      options.controlPort !== undefined &&
      options.socksPort === options.controlPort
    )
      throw new Error('Tor socksPort and controlPort must be different');
    const dataDirectoryRoot = validateDataDirectoryRoot(
      options.dataDirectoryRoot ?? DEFAULT_DATA_DIRECTORY_ROOT,
    );
    const torPath = validateTorCommand(options.torPath ?? TOR_COMMAND);
    const transportExecutable = validateAbsoluteExecutable(
      options.transportExecutable ?? DEFAULT_TRANSPORT_EXECUTABLES[transport],
      'transportExecutable',
    );
    const snowflakeBrokerUrl = validateSnowflakeBrokerUrl(
      options.snowflakeBrokerUrl ?? DEFAULT_SNOWFLAKE_BROKER_URL,
    );
    const snowflakeFronts = validateSnowflakeFronts(
      options.snowflakeFronts ?? DEFAULT_SNOWFLAKE_FRONTS,
    );
    const snowflakeIce = validateSnowflakeIce(options.snowflakeIce ?? DEFAULT_SNOWFLAKE_ICE);
    const validatedBridgeLines =
      transport === 'snowflake'
        ? []
        : (options.bridgeLines ?? []).map((line) => validateBridgeLine(line, transport));
    const maxRestartAttempts = options.maxRestartAttempts ?? DEFAULT_MAX_RESTART_ATTEMPTS;
    if (!Number.isInteger(maxRestartAttempts) || maxRestartAttempts < 0 || maxRestartAttempts > 50)
      throw new Error('Tor maxRestartAttempts must be between 0 and 50');
    this.options = {
      ...options,
      transport,
      torPath,
      dataDirectoryRoot,
      startupTimeoutMs: options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS,
      verifyTimeoutMs: options.verifyTimeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS,
      bootstrapTarget: options.bootstrapTarget ?? DEFAULT_BOOTSTRAP_TARGET,
      verificationDestinations: options.verificationDestinations ?? defaultEgressProbes(),
      maxRestartAttempts,
      restartBackoffMs: options.restartBackoffMs ?? DEFAULT_RESTART_BACKOFF_MS,
      maxRestartBackoffMs: options.maxRestartBackoffMs ?? DEFAULT_MAX_RESTART_BACKOFF_MS,
      controlSignalTimeoutMs: options.controlSignalTimeoutMs ?? DEFAULT_CONTROL_SIGNAL_TIMEOUT_MS,
      cleanupDataDirectory: options.cleanupDataDirectory ?? true,
    };
    this.transportExecutable = transportExecutable;
    this.snowflakeBrokerUrl = snowflakeBrokerUrl;
    this.snowflakeFronts = snowflakeFronts;
    this.snowflakeIce = snowflakeIce;
    this.validatedBridgeLines = validatedBridgeLines;
    assertPositiveInteger('startupTimeoutMs', this.options.startupTimeoutMs);
    assertPositiveInteger('verifyTimeoutMs', this.options.verifyTimeoutMs);
    assertPositiveInteger('restartBackoffMs', this.options.restartBackoffMs);
    assertPositiveInteger('maxRestartBackoffMs', this.options.maxRestartBackoffMs);
    if (this.options.maxRestartBackoffMs < this.options.restartBackoffMs)
      throw new Error('Tor maxRestartBackoffMs must be at least restartBackoffMs');
    assertPositiveInteger('controlSignalTimeoutMs', this.options.controlSignalTimeoutMs);
    if (
      !Number.isInteger(this.options.bootstrapTarget) ||
      this.options.bootstrapTarget < 1 ||
      this.options.bootstrapTarget > 100
    )
      throw new Error('Tor bootstrapTarget must be between 1 and 100');
    for (const destination of this.options.verificationDestinations)
      assertExternalProbeDestination(destination);
    this.type = options.tunnelType ?? 'proxy';
    this.endpoints = [
      {
        host: '127.0.0.1',
        port: options.socksPort ?? 0,
        protocol: 'socks5',
        addressFamily: 'ipv4',
        metadata: {
          managed: true,
          transport,
          dynamicPort: options.socksPort === undefined,
        },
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
      dataDirectoryRoot: this.options.dataDirectoryRoot,
    };
  }

  /** The internal SOCKS endpoint IRP supervises; never user-configured. */
  get socksEndpoint(): Endpoint {
    return { ...(this.activeSocksEndpoint ?? this.endpoints[0]!) };
  }

  async create(config: TunnelConfiguration): Promise<Tunnel> {
    validateTunnelConfiguration(config);
    if (config.endpoint.protocol !== 'socks5')
      throw tunnelErrors.unsupported('Tor provider requires a socks5 endpoint protocol');
    if (!isLoopbackHost(config.endpoint.host))
      throw tunnelErrors.configuration(
        'Tor managed SOCKS endpoint must be loopback; external proxies are not accepted',
      );
    if (config.routingMode !== 'proxyOnly')
      throw tunnelErrors.policy(
        'Tor transport is policy-selected proxyOnly; it cannot provide full/system tunnels',
      );
    if (config.capabilities.includes('udp'))
      throw tunnelErrors.capability(
        'Tor transports TCP streams only; UDP/QUIC destinations must select another route',
      );
    const created = new Date().toISOString();
    const endpoint: Endpoint = {
      host: '127.0.0.1',
      port: this.options.socksPort ?? 0,
      protocol: 'socks5',
      addressFamily: 'ipv4',
      metadata: {
        managed: true,
        transport: this.options.transport,
        dynamicPort: this.options.socksPort === undefined,
      },
    };
    return {
      id: `tor-${randomUUID()}`,
      type: this.type,
      providerId: this.id,
      endpoint,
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
    let dataDirectory: string | undefined;
    let runtime: TorRuntime | undefined;
    try {
      const socksPort =
        this.options.socksPort ?? (await this.allocateDistinctPort(undefined));
      const controlPort =
        this.options.controlPort ?? (await this.allocateDistinctPort(socksPort));
      if (socksPort === controlPort)
        throw new Error('Tor socksPort and controlPort must be different');
      dataDirectory = await this.prepareTunnelDataDirectory(tunnel.id);
      const torrcPath = join(dataDirectory, 'torrc');
      const cookieAuthFile = join(dataDirectory, 'control_auth_cookie');
      const runtimeStatePath = join(dataDirectory, 'runtime.json');
      const torrc = this.buildTorrc(socksPort, controlPort, dataDirectory, cookieAuthFile);
      await writePrivateFile(torrcPath, torrc);
      // An injected spawner owns process execution, so there is no binary to preflight.
      if (!this.options.spawnProcess) await this.preflight(torrcPath);
      if (this.closed) throw tunnelErrors.state('Tor provider is shut down');
      runtime = {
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
        connecting: true,
        egress: undefined,
        stopping: false,
        socksPort,
        controlPort,
        socksEndpoint: {
          host: '127.0.0.1',
          port: socksPort,
          protocol: 'socks5',
          addressFamily: 'ipv4',
          metadata: {
            managed: true,
            transport: this.options.transport,
            dynamicPort: this.options.socksPort === undefined,
          },
        },
        dataDirectory,
        torrcPath,
        cookieAuthFile,
        runtimeStatePath,
        restartAttempts: 0,
        restartTimer: undefined,
        restartExhausted: false,
        lastRecoveredAt: undefined,
        lastError: undefined,
      };
      this.runtime.set(tunnel.id, runtime);
      this.activeSocksEndpoint = runtime.socksEndpoint;
      this.publishEndpoint(runtime.socksEndpoint);
      await this.launch(tunnel, runtime);
      await this.waitForBootstrap(tunnel, runtime);
      // No fake ready state: require a verified external destination through
      // the managed transport before reporting connected.
      const egress = await this.verifyEgressThroughProxy(runtime.socksEndpoint);
      runtime.egress = egress;
      if (!egress.verified) {
        await this.stopRuntime(runtime, false);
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
      runtime.connecting = false;
      const establishedAt = new Date().toISOString();
      return {
        id: runtime.connectionId,
        tunnelId: tunnel.id,
        state: 'connected',
        establishedAt,
        lastHealthCheck: establishedAt,
        routeContext: {
          transport: this.options.transport,
          socksEndpoint: runtime.socksEndpoint,
          egressVerified: true,
          udpSupported: false,
          applicationScoped: true,
          tcpOnly: true,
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
      if (runtime) {
        await this.stopRuntime(runtime, false).catch(() => undefined);
        this.runtime.delete(tunnel.id);
      }
      if (dataDirectory && this.options.cleanupDataDirectory)
        await this.removeTunnelDataDirectory(dataDirectory).catch(() => undefined);
      if (this.activeSocksEndpoint && runtime && this.activeSocksEndpoint.port === runtime.socksPort)
        this.activeSocksEndpoint = undefined;
      throw sanitizeTorError(error, runtime ?? { crashCount: 0, stderrTail: [] });
    }
  }

  async disconnect(connection: TunnelConnection, _timeoutMs: number): Promise<void> {
    const entry = [...this.runtime.entries()].find(
      ([, value]) => value.connectionId === connection.id,
    );
    if (!entry) return;
    const [tunnelId, runtime] = entry;
    await this.stopRuntime(runtime, true);
    this.runtime.delete(tunnelId);
    if (this.activeSocksEndpoint?.port === runtime.socksPort) this.activeSocksEndpoint = undefined;
  }

  async destroy(tunnel: Tunnel): Promise<void> {
    const runtime = this.runtime.get(tunnel.id);
    if (runtime) {
      await this.stopRuntime(runtime, true);
      this.runtime.delete(tunnel.id);
      if (this.activeSocksEndpoint?.port === runtime.socksPort) this.activeSocksEndpoint = undefined;
      if (this.options.cleanupDataDirectory)
        await this.removeTunnelDataDirectory(runtime.dataDirectory).catch(() => undefined);
      return;
    }
    if (this.options.cleanupDataDirectory && SAFE_ID_PATTERN.test(tunnel.id)) {
      const directory = join(this.options.dataDirectoryRoot, tunnel.id);
      await this.removeTunnelDataDirectory(directory).catch(() => undefined);
    }
  }

  /** Stops every managed process, including one still bootstrapping. Terminal. */
  async shutdown(): Promise<void> {
    this.closed = true;
    await Promise.all(
      [...this.runtime.values()].map((runtime) => this.stopRuntime(runtime, true)),
    );
  }

  /** Removes verified stale managed data directories/processes from a previous run. */
  async discardOrphan(): Promise<boolean> {
    if (this.runtime.size > 0) return false;
    let entries: string[];
    try {
      entries = await readdir(this.options.dataDirectoryRoot);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
    let removed = false;
    for (const entry of entries) {
      if (!SAFE_ID_PATTERN.test(entry)) continue;
      const directory = join(this.options.dataDirectoryRoot, entry);
      let entryStats;
      try {
        entryStats = await lstat(directory);
      } catch {
        continue;
      }
      // Never follow symlinks or touch anything that is not a managed directory.
      if (entryStats.isSymbolicLink() || !entryStats.isDirectory()) continue;
      const statePath = join(directory, 'runtime.json');
      const torrcPath = join(directory, 'torrc');
      // Only clean directories carrying managed Tor state markers.
      const hasMarker =
        (await lstat(statePath).catch(() => undefined)) !== undefined ||
        (await lstat(torrcPath).catch(() => undefined)) !== undefined;
      if (!hasMarker) continue;
      let pid: number | undefined;
      try {
        const raw = JSON.parse(await readFile(statePath, 'utf8')) as { pid?: unknown };
        if (typeof raw.pid === 'number' && Number.isInteger(raw.pid) && raw.pid > 1)
          pid = raw.pid;
      } catch {
        // Missing/unreadable state still leaves a managed directory to clean safely.
      }
      if (pid !== undefined && (await this.isManagedTorProcess(pid, torrcPath))) {
        try {
          process.kill(pid, 'SIGTERM');
        } catch {
          // Process may have exited between inspection and signal.
        }
      }
      await this.removeTunnelDataDirectory(directory);
      removed = true;
    }
    return removed;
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
    const alive = runtime.child !== undefined && runtime.exitCode === null;
    let egress = runtime.egress;
    if (runtime.ready && alive) {
      egress = await this.verifyEgressThroughProxy(runtime.socksEndpoint);
      runtime.egress = egress;
      if (!egress.verified) {
        runtime.ready = false;
        runtime.lastError = egress.error ?? 'external egress verification failed';
        this.requestRestart(tunnel, runtime);
      }
    }
    const healthy = alive && runtime.ready && egress?.verified === true;
    return {
      status: healthy ? 'healthy' : runtime.connecting ? 'unknown' : 'degraded',
      connectivity: healthy,
      handshake: runtime.bootstrap.progress >= this.options.bootstrapTarget,
      ...(egress?.latencyMs !== undefined ? { latencyMs: egress.latencyMs } : {}),
      keepalive: false,
      routeReachable: healthy,
      dnsReachable: healthy,
      authenticated: true,
      checkedAt,
      leakProtection: healthy ? 'protected' : 'degraded',
    };
  }

  /**
   * Asks the transport for a new circuit/volunteer proxy via the authenticated
   * loopback control port. Reports success only after Tor acknowledges NEWNYM.
   */
  async rotateProxy(tunnelId: string): Promise<{ rotated: boolean; rotations: number }> {
    const runtime = this.runtime.get(tunnelId);
    if (!runtime) throw tunnelErrors.state('No managed tor runtime for tunnel', { tunnelId });
    if (!runtime.ready || runtime.child === undefined || runtime.exitCode !== null)
      return { rotated: false, rotations: runtime.proxyRotations };
    try {
      await this.sendNewCircuit(runtime);
    } catch (error) {
      runtime.lastError = sanitizeErrorText(error);
      return { rotated: false, rotations: runtime.proxyRotations };
    }
    runtime.proxyRotations += 1;
    const egress = await this.verifyEgressThroughProxy(runtime.socksEndpoint);
    runtime.egress = egress;
    if (!egress.verified) {
      runtime.ready = false;
      runtime.lastError = egress.error ?? 'external egress verification failed after rotation';
      this.requestRestart(
        { id: tunnelId } as Tunnel,
        runtime,
      );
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
      connecting: runtime.connecting,
      crashCount: runtime.crashCount,
      restartAttempts: runtime.restartAttempts,
      restartExhausted: runtime.restartExhausted,
      restartsScheduled: runtime.restartTimer !== undefined,
      lastRecoveredAt: runtime.lastRecoveredAt,
      proxyRotations: runtime.proxyRotations,
      bootstrap: { ...runtime.bootstrap },
      egress: runtime.egress,
      socksEndpoint: { ...runtime.socksEndpoint },
      controlPort: runtime.controlPort,
      dataDirectory: runtime.dataDirectory,
      ...(runtime.lastError ? { lastError: runtime.lastError } : {}),
    };
  }

  private async allocateDistinctPort(exclude: number | undefined): Promise<number> {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const port = await allocateLoopbackPort();
      if (port !== exclude) return port;
    }
    throw new Error('Failed to allocate distinct loopback ports for managed tor');
  }

  private publishEndpoint(endpoint: Endpoint): void {
    this.endpoints.splice(0, this.endpoints.length, {
      ...endpoint,
      metadata: { ...endpoint.metadata },
    });
  }

  private async prepareTunnelDataDirectory(tunnelId: string): Promise<string> {
    if (!SAFE_ID_PATTERN.test(tunnelId))
      throw new Error('Tor tunnel id contains unsafe characters');
    await ensurePrivateDirectory(this.options.dataDirectoryRoot, true);
    const directory = join(this.options.dataDirectoryRoot, tunnelId);
    await ensurePrivateDirectory(directory, false);
    return directory;
  }

  private async removeTunnelDataDirectory(directory: string): Promise<void> {
    const root = this.options.dataDirectoryRoot.replace(/\/+$/, '');
    if (!directory.startsWith(`${root}/`) || directory === root)
      throw new Error('Refusing to remove a directory outside the managed Tor root');
    try {
      const stats = await lstat(directory);
      if (stats.isSymbolicLink()) throw new Error('Refusing to remove a symlinked Tor directory');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    await rm(directory, { recursive: true, force: true });
  }

  private buildTorrc(
    socksPort: number,
    controlPort: number,
    dataDirectory: string,
    cookieAuthFile: string,
  ): string {
    const lines: string[] = [
      `DataDirectory ${quoteTorrcPath(dataDirectory)}`,
      `SocksPort 127.0.0.1:${socksPort}`,
      'SocksPolicy accept 127.0.0.1',
      'SocksPolicy reject *',
      `ControlPort 127.0.0.1:${controlPort}`,
      'CookieAuthentication 1',
      `CookieAuthFile ${quoteTorrcPath(cookieAuthFile)}`,
      'SafeLogging 1',
      'AvoidDiskWrites 1',
      'Dormant 0',
      'RunAsDaemon 0',
      'ClientOnly 1',
      'Log notice stderr',
    ];
    if (this.options.transport === 'snowflake') {
      const pluginArgs = [
        'snowflake',
        'exec',
        this.transportExecutable,
        '-url',
        this.snowflakeBrokerUrl,
        '-front',
        this.snowflakeFronts.join(','),
        '-ice',
        this.snowflakeIce.join(','),
      ];
      const bridgeParams = [
        'snowflake',
        '192.0.2.3:1',
        '2B280B23E1107BB62ABFC40DDCC8824814F80A72',
        `url=${this.snowflakeBrokerUrl}`,
        `fronts=${this.snowflakeFronts.join(',')}`,
        `ice=${this.snowflakeIce.join(',')}`,
      ];
      lines.push('UseBridges 1');
      lines.push(`ClientTransportPlugin ${pluginArgs.join(' ')}`);
      lines.push(`Bridge ${bridgeParams.join(' ')}`);
    } else {
      lines.push('UseBridges 1');
      lines.push(
        `ClientTransportPlugin ${this.options.transport} exec ${this.transportExecutable}`,
      );
      for (const bridgeLine of this.validatedBridgeLines)
        lines.push(`Bridge ${validateBridgeLine(bridgeLine, this.options.transport)}`);
    }
    return `${lines.join('\n')}\n`;
  }

  /** Fails fast, before any long bootstrap wait, on a missing transport or rejected torrc. */
  private async preflight(torrcPath: string): Promise<void> {
    await access(this.transportExecutable, fsConstants.X_OK).catch(() => {
      throw new TunnelError(
        `Tor transport executable is missing or not executable: ${this.transportExecutable}`,
        'TorTransportMissing',
        'dependencyFailure',
        false,
      );
    });
    await new Promise<void>((resolve, reject) => {
      execFile(
        this.options.torPath,
        ['--verify-config', '-f', torrcPath],
        { timeout: CONFIG_CHECK_TIMEOUT_MS },
        (error) =>
          error
            ? reject(
                new TunnelError(
                  'Tor rejected the managed configuration or could not be run',
                  'TorConfigurationRejected',
                  'dependencyFailure',
                  false,
                ),
              )
            : resolve(),
      );
    });
  }

  private async launch(tunnel: Tunnel, runtime: TorRuntime): Promise<void> {
    const args = ['-f', runtime.torrcPath];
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
        `Failed to launch managed tor process: ${sanitizeErrorText(error)}`,
        'TorLaunchFailed',
        'dependencyFailure',
        true,
      );
    }
    runtime.child = child;
    runtime.lastPid = child.pid;
    runtime.exitCode = null;
    runtime.bootstrap = { progress: 0, tag: 'starting', summary: 'managed tor process launched' };
    runtime.stopping = false;
    child.stderr.setEncoding('utf8');
    child.stdout?.on('data', () => undefined);
    child.stderr.on('data', (chunk: string | Buffer) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        runtime.stderrTail.push(sanitizeLogLine(line));
        if (runtime.stderrTail.length > MAX_STDERR_TAIL_LINES) runtime.stderrTail.shift();
        const match = /BOOTSTRAP(?:PED)?\s+(\d{1,3})%\s*(?:\(([^)]*)\))?(.*)/i.exec(line);
        if (match) {
          const progress = Math.max(0, Math.min(100, Number(match[1])));
          runtime.bootstrap = {
            progress,
            tag: match[2] || 'progress',
            summary: sanitizeLogLine((match[3] ?? '').trim()),
          };
        }
      }
    });
    child.once('error', (error: Error) => {
      runtime.lastError = sanitizeErrorText(error);
      if (runtime.exitCode === null) runtime.exitCode = 1;
    });
    child.once('exit', (code: number | null) => {
      this.onChildExit(tunnel, runtime, child, code);
    });
    await writePrivateFile(
      runtime.runtimeStatePath,
      JSON.stringify({
        pid: child.pid,
        tunnelId: tunnel.id,
        socksPort: runtime.socksPort,
        controlPort: runtime.controlPort,
        startedAt: new Date().toISOString(),
      }),
    );
  }

  private onChildExit(
    tunnel: Tunnel,
    runtime: TorRuntime,
    child: ChildProcessWithoutNullStreams,
    code: number | null,
  ): void {
    if (runtime.child !== child) return;
    runtime.exitCode = code ?? 1;
    runtime.child = undefined;
    if (runtime.stopping || runtime.connecting) return;
    runtime.ready = false;
    runtime.crashCount += 1;
    runtime.lastError = `managed tor process exited (code=${runtime.exitCode})`;
    runtime.egress = undefined;
    this.scheduleRestart(tunnel, runtime);
  }

  private requestRestart(tunnel: Tunnel, runtime: TorRuntime): void {
    if (runtime.stopping || runtime.connecting || runtime.restartTimer) return;
    if (runtime.restartAttempts >= this.options.maxRestartAttempts) {
      runtime.restartExhausted = true;
      return;
    }
    const child = runtime.child;
    if (child && runtime.exitCode === null) {
      void this.killChild(child).then(() => {
        if (!runtime.stopping) this.scheduleRestart(tunnel, runtime);
      });
    } else {
      this.scheduleRestart(tunnel, runtime);
    }
  }

  private scheduleRestart(tunnel: Tunnel, runtime: TorRuntime): void {
    if (runtime.stopping || runtime.restartTimer || runtime.connecting) return;
    if (runtime.restartAttempts >= this.options.maxRestartAttempts) {
      runtime.restartExhausted = true;
      return;
    }
    const attempt = runtime.restartAttempts;
    runtime.restartAttempts += 1;
    const delay = Math.min(
      this.options.maxRestartBackoffMs,
      this.options.restartBackoffMs * 2 ** Math.max(0, attempt),
    );
    runtime.restartTimer = setTimeout(() => {
      runtime.restartTimer = undefined;
      void this.performRestart(tunnel, runtime);
    }, delay);
    runtime.restartTimer.unref?.();
  }

  private async performRestart(tunnel: Tunnel, runtime: TorRuntime): Promise<void> {
    if (runtime.stopping || !this.runtime.has(tunnel.id)) return;
    runtime.connecting = true;
    runtime.ready = false;
    runtime.exitCode = null;
    runtime.egress = undefined;
    try {
      await this.launch(tunnel, runtime);
      await this.waitForBootstrap(tunnel, runtime);
      const egress = await this.verifyEgressThroughProxy(runtime.socksEndpoint);
      runtime.egress = egress;
      if (!egress.verified)
        throw new Error(egress.error ?? 'external egress verification failed after restart');
      runtime.ready = true;
      runtime.connecting = false;
      runtime.restartAttempts = 0;
      runtime.restartExhausted = false;
      runtime.lastRecoveredAt = new Date().toISOString();
      runtime.lastError = undefined;
    } catch (error) {
      runtime.connecting = false;
      runtime.ready = false;
      runtime.lastError = sanitizeErrorText(error);
      if (runtime.child && runtime.exitCode === null) await this.killChild(runtime.child);
      this.scheduleRestart(tunnel, runtime);
    }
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
          {
            exitCode: runtime.exitCode,
            stderrTail: runtime.stderrTail.slice(-5),
            ...(runtime.lastError ? { reason: runtime.lastError } : {}),
          },
        );
      if (runtime.bootstrap.progress >= this.options.bootstrapTarget) return;
      await sleep(Math.min(50, Math.max(1, deadline - Date.now())));
    }
    throw new TunnelError(
      `Managed tor transport did not complete bootstrap within ${this.options.startupTimeoutMs}ms`,
      'TorBootstrapTimeout',
      'retryable',
      true,
      { bootstrap: { ...runtime.bootstrap } },
    );
  }

  private async verifyEgressThroughProxy(
    endpoint: Endpoint = this.socksEndpoint,
  ): Promise<EgressVerificationResult> {
    const checkedAt = new Date().toISOString();
    if (this.options.verifyEgress)
      return this.options.verifyEgress(endpoint).catch((error: Error) => ({
        verified: false,
        method: 'failed' as const,
        error: sanitizeErrorText(error),
        checkedAt,
      }));
    const started = Date.now();
    const errors: string[] = [];
    for (const destination of this.options.verificationDestinations) {
      try {
        if (destination.port === 443) {
          const probe = await socks5TlsProbe(endpoint, destination, this.options.verifyTimeoutMs);
          return {
            verified: true,
            method: 'external-tls-destination',
            destination: `${destination.host}:${destination.port}`,
            latencyMs: probe.latencyMs,
            checkedAt,
          };
        }
        await socks5ConnectProbe(endpoint, destination, this.options.verifyTimeoutMs);
        return {
          verified: true,
          method: 'external-tcp-destination',
          destination: `${destination.host}:${destination.port}`,
          latencyMs: Date.now() - started,
          checkedAt,
        };
      } catch (error) {
        errors.push(`${destination.host}: ${sanitizeErrorText(error)}`);
      }
    }
    return {
      verified: false,
      method: 'failed',
      error: errors.join('; ') || 'no verification destinations configured',
      checkedAt,
    };
  }

  private async sendNewCircuit(runtime: TorRuntime): Promise<void> {
    if (this.options.sendNewNym) {
      await this.options.sendNewNym(
        runtime.controlPort,
        runtime.cookieAuthFile,
        this.options.controlSignalTimeoutMs,
      );
      return;
    }
    await signalTorNewNym(
      runtime.controlPort,
      runtime.cookieAuthFile,
      this.options.controlSignalTimeoutMs,
    );
  }

  private async killChild(child: ChildProcessWithoutNullStreams): Promise<void> {
    if (child.exitCode !== null) return;
    child.kill('SIGTERM');
    const exited = await waitForExit(child, 10_000);
    if (!exited && child.exitCode === null) {
      child.kill('SIGKILL');
      await waitForExit(child, 1_000);
    }
  }

  private async stopRuntime(runtime: TorRuntime, _markStopping: boolean): Promise<void> {
    runtime.stopping = true;
    runtime.ready = false;
    if (runtime.restartTimer) {
      clearTimeout(runtime.restartTimer);
      runtime.restartTimer = undefined;
    }
    const child = runtime.child;
    if (child && runtime.exitCode === null) await this.killChild(child);
    runtime.child = undefined;
    if (runtime.exitCode === null) runtime.exitCode = 0;
    await unlink(runtime.runtimeStatePath).catch(() => undefined);
  }

  private async isManagedTorProcess(pid: number, torrcPath: string): Promise<boolean> {
    try {
      const cmdline = await readFile(`/proc/${pid}/cmdline`);
      const parts = cmdline.toString('utf8').split('\0').filter(Boolean);
      return parts.length >= 3 && parts[1] === '-f' && parts[2] === torrcPath;
    } catch {
      return false;
    }
  }
}

function waitForExit(child: ChildProcessWithoutNullStreams, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    if (child.exitCode !== null) return resolve(true);
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.removeListener('exit', onExit);
      resolve(false);
    }, timeoutMs);
    timer.unref?.();
    const onExit = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(true);
    };
    child.once('exit', onExit);
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sanitizeTorError(
  error: unknown,
  runtime: { crashCount: number; stderrTail: string[] },
): TunnelError {
  if (error instanceof TunnelError) return error;
  return new TunnelError(
    `Managed tor transport failed: ${sanitizeErrorText(error)}`,
    'TorTransportFailure',
    'dependencyFailure',
    true,
    {
      crashCount: runtime.crashCount,
      ...(runtime.stderrTail.length ? { stderrTail: runtime.stderrTail.slice(-3) } : {}),
    },
  );
}

/** Exposes the SOCKS5 handshake helper for destination verification through a managed proxy. */
export async function verifyDestinationThroughSocks5(
  endpoint: Endpoint,
  destination: { host: string; port: number },
  timeoutMs: number,
): Promise<{ latencyMs: number; tls: boolean }> {
  if (destination.port === 443) {
    const result = await socks5TlsProbe(endpoint, destination, timeoutMs);
    return { latencyMs: result.latencyMs, tls: true };
  }
  assertExternalProbeDestination(destination);
  const started = Date.now();
  await socks5ConnectProbe(endpoint, destination, timeoutMs);
  return { latencyMs: Date.now() - started, tls: false };
}
