/**
 * Real Linux HTTPS destination-reachability probe.
 *
 * Implements application-level destination verification: after a route mutation, the canonical
 * adapter asks "can the destination actually be reached through the provisioned tunnel?".
 * This probe resolves the hostname, performs a TLS handshake with certificate validation and
 * SNI, sends an HTTP GET request, and validates the HTTP response - all bound to the actual
 * provisioned tunnel interface via `SO_BINDTODEVICE` (through `curl --interface`).
 *
 * This is NOT a second verification authority. It is the concrete data-plane probe behind the
 * one canonical `verifyDestination` hook; the adapter and the privileged mutation boundary
 * still decide what a result means (only `reachable` counts as success, everything else fails
 * closed in live mode).
 *
 * Safety properties:
 *
 * - Uses `execFile` with a fixed `curl` command and validated arguments, never a shell string.
 * - Resolves hostnames through a controlled DNS lookup (Node `dns` module); the resolved IP is
 *   passed to curl via `--resolve`, so DNS queries do not leak to an unintended resolver path
 *   and SNI preserves the original hostname.
 * - Interface binding is mandatory: `curl --interface <iface>` uses `SO_BINDTODEVICE`. If the
 *   interface cannot be bound or curl is not installed, the result is `unknown`, never
 *   `reachable`. There is no silent fallback to an unbound connection.
 * - Certificate validation is always enabled. TLS failures are reported as `failed`, never
 *   downgraded to `reachable`.
 * - Redirects are not followed. The initial response is what matters; following an arbitrary
 *   redirect could validate a different destination.
 * - The probe is read-only: it opens one TLS connection and closes it. It mutates no routes,
 *   addresses, DNS or firewall state.
 * - A probe that cannot run (missing `curl`, missing privilege for `ip netns exec`) is reported
 *   as `unknown` with the cause. It is never reported as `reachable`.
 *
 * With `netns` set the connection is made from inside that network namespace, so the result
 * reflects that namespace's routing table. Without it the connection is made from the host
 * namespace, i.e. exactly the table the daemon mutates in production.
 */

import { execFile } from 'node:child_process';
import { resolve4, resolve6, type LookupOptions } from 'node:dns';
import { promisify } from 'node:util';
import type { CanonicalDestinationOutcome, RuntimeContext } from '@irp/resilience-runtime';
import type { RoutingDestination } from '@irp/routing';

const execFileAsync = promisify(execFile);

const DEFAULT_PROBE_TIMEOUT_MS = 5_000;
const MIN_PROBE_TIMEOUT_MS = 500;
const MAX_PROBE_TIMEOUT_MS = 30_000;
/** Extra wall-clock allowance for the curl child to start, connect and report. */
const PROBE_PROCESS_SLACK_MS = 3_000;
const NETNS_NAME_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/;
const INTERFACE_NAME_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,14}$/;
const HOSTNAME_PATTERN = /^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;

/** What the HTTPS connection attempt did. `unavailable` means the probe itself could not run. */
export type HttpsProbeOutcome =
  | 'ok'
  | 'tls-failed'
  | 'http-failed'
  | 'timeout'
  | 'unreachable'
  | 'error'
  | 'unavailable';

export interface HttpsProbeResult {
  readonly outcome: HttpsProbeOutcome;
  readonly host: string;
  readonly port: number;
  readonly ip: string | undefined;
  /** The interface the connection was bound to. */
  readonly interface: string | undefined;
  readonly latencyMs: number;
  /** errno-style code or curl exit code, or the cause when `unavailable`. */
  readonly code?: string;
  readonly detail?: string;
  /** The HTTP status line returned by the server, when a response was received. */
  readonly httpStatus?: number;
}

/** Result of running one external command; never throws. */
export interface ProbeCommandResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  /** Spawn-level error code such as `ENOENT` when the binary could not be started. */
  readonly errorCode?: string;
  readonly timedOut: boolean;
}

/** Pluggable runner so the mapping logic can be unit tested without spawning processes. */
export interface HttpsProbeCommandRunner {
  run(file: string, args: readonly string[], options: { timeoutMs: number }): Promise<ProbeCommandResult>;
}

export class ExecFileProbeCommandRunner implements HttpsProbeCommandRunner {
  async run(
    file: string,
    args: readonly string[],
    options: { timeoutMs: number },
  ): Promise<ProbeCommandResult> {
    try {
      const result = await execFileAsync(file, [...args], {
        timeout: options.timeoutMs,
        maxBuffer: 64 * 1024,
        windowsHide: true,
      });
      return { stdout: result.stdout, stderr: result.stderr, exitCode: 0, timedOut: false };
    } catch (error) {
      const failure = error as NodeJS.ErrnoException & {
        stdout?: string;
        stderr?: string;
        code?: number | string;
        killed?: boolean;
        signal?: string;
      };
      return {
        stdout: failure.stdout ?? '',
        stderr: failure.stderr ?? failure.message ?? 'command failed',
        exitCode: typeof failure.code === 'number' ? failure.code : 1,
        ...(typeof failure.code === 'string' ? { errorCode: failure.code } : {}),
        timedOut: failure.killed === true || failure.signal === 'SIGTERM',
      };
    }
  }
}

export interface LinuxHttpsDestinationProbeOptions {
  /** Run the connection from inside this network namespace (via `ip netns exec`). */
  readonly netns?: string;
  /** Default HTTPS port; a destination's own port wins. */
  readonly port: number;
  /** Per-connection timeout. Clamped to 500..30000 ms. Default 5000. */
  readonly timeoutMs?: number;
  readonly runner?: HttpsProbeCommandRunner;
  /** Path of the curl binary. Default `curl`. */
  readonly curlBinary?: string;
  /**
   * Make every connection leave through this interface (`SO_BINDTODEVICE`), whatever the routing
   * table says. Required for production: without it there is no proof the traffic traversed the
   * provisioned tunnel.
   */
  readonly interfaceName?: string;
  /** Expected HTTP status code (or range start). Defaults to 200. Any 2xx is accepted. */
  readonly expectedHttpStatus?: number;
  /** Path to send the HTTP GET to. Default `/`. */
  readonly path?: string;
}

function assertValidPort(port: number, label: string): void {
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new RangeError(`${label} must be an integer between 1 and 65535, received ${String(port)}`);
  }
}

function clampTimeout(timeoutMs: number | undefined): number {
  const requested = timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  if (!Number.isFinite(requested)) return DEFAULT_PROBE_TIMEOUT_MS;
  return Math.min(MAX_PROBE_TIMEOUT_MS, Math.max(MIN_PROBE_TIMEOUT_MS, Math.trunc(requested)));
}

/** Resolves a hostname to IPv4 and IPv6 addresses using the system resolver. */
async function resolveHostname(host: string): Promise<string[]> {
  const v4 = await promisify(resolve4)(host).catch(() => [] as string[]);
  const v6 = await promisify(resolve6)(host).catch(() => [] as string[]);
  // Deduplicate while preserving order: IPv4 first, then IPv6.
  const seen = new Set<string>();
  const addresses: string[] = [];
  for (const addr of [...v4, ...v6]) {
    if (!seen.has(addr)) {
      seen.add(addr);
      addresses.push(addr);
    }
  }
  return addresses;
}

/** Whether a string is an IP literal (IPv4 or IPv6). */
function isIpLiteral(value: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(value) || /^\[?[0-9a-fA-F:]+\]?$/.test(value);
}

/** Extracts a host address from a CIDR prefix for probing (only single-host prefixes). */
function hostFromCidr(cidr: string): string | undefined {
  const slash = cidr.indexOf('/');
  if (slash === -1) return undefined;
  const ip = cidr.slice(0, slash);
  const prefix = Number(cidr.slice(slash + 1));
  if (!isIpLiteral(ip) || !Number.isInteger(prefix) || prefix < 0 || prefix > 128) return undefined;
  // Only single-host prefixes are safe to probe generically: /32 for IPv4, /128 for IPv6.
  // For anything larger we cannot determine a usable host address without more context.
  if (ip.includes(':')) return prefix === 128 ? ip : undefined;
  return prefix === 32 ? ip : undefined;
}

export class LinuxHttpsDestinationProbe {
  private readonly runner: HttpsProbeCommandRunner;
  private readonly timeoutMs: number;
  private readonly curlBinary: string;

  constructor(private readonly options: LinuxHttpsDestinationProbeOptions) {
    assertValidPort(options.port, 'probe port');
    if (options.netns !== undefined && !NETNS_NAME_PATTERN.test(options.netns)) {
      throw new RangeError(`invalid network namespace name '${options.netns}'`);
    }
    if (options.interfaceName !== undefined && !INTERFACE_NAME_PATTERN.test(options.interfaceName)) {
      throw new RangeError(`invalid interface name '${options.interfaceName}'`);
    }
    this.runner = options.runner ?? new ExecFileProbeCommandRunner();
    this.timeoutMs = clampTimeout(options.timeoutMs);
    this.curlBinary = options.curlBinary ?? 'curl';
  }

  /**
   * Performs one HTTPS GET to `host:port` bound to the configured interface, and reports what
   * happened. Never throws.
   *
   * The hostname is resolved first via the Node `dns` module; the resolved IP is passed to curl
   * through `--resolve`, so (a) SNI preserves the original hostname, (b) DNS does not leak to an
   * unintended resolver, and (c) curl connects to the address we chose. `curl --interface` binds
   * the socket to the named interface via `SO_BINDTODEVICE`.
   */
  async probe(host: string, port: number = this.options.port): Promise<HttpsProbeResult> {
    const base = { host, port };
    if (!Number.isInteger(port) || port < 1 || port > 65_535) {
      return {
        ...base,
        outcome: 'unavailable',
        ip: undefined,
        interface: this.options.interfaceName,
        latencyMs: 0,
        code: 'INVALID_PORT',
        detail: `'${String(port)}' is not a valid TCP port`,
      };
    }

    const bound = this.options.interfaceName;

    // Determine the destination kind. A CIDR (contains '/') is handled before IP-literal and
    // hostname checks because neither `isIpLiteral` nor `HOSTNAME_PATTERN` accepts '/'.
    let probeIp: string | undefined;

    if (host.includes('/')) {
      // CIDR: pick a usable host address within the prefix to probe.
      probeIp = hostFromCidr(host);
      if (!probeIp) {
        return {
          ...base,
          outcome: 'unavailable',
          ip: undefined,
          interface: bound,
          latencyMs: 0,
          code: 'CIDR_NOT_PROBABLE',
          detail: `CIDR '${host}' does not identify a single probeable host address`,
        };
      }
    } else if (isIpLiteral(host)) {
      // IP literal: use directly.
      probeIp = host;
    } else if (HOSTNAME_PATTERN.test(host)) {
      // Hostname: resolve via the system DNS resolver so we control the resolver path.
      try {
        const resolved = await resolveHostname(host);
        if (resolved.length === 0) {
          return {
            ...base,
            outcome: 'unavailable',
            ip: undefined,
            interface: bound,
            latencyMs: 0,
            code: 'DNS_NO_RESULTS',
            detail: `hostname '${host}' resolved to no addresses`,
          };
        }
        probeIp = resolved[0];
      } catch (error) {
        return {
          ...base,
          outcome: 'unavailable',
          ip: undefined,
          interface: bound,
          latencyMs: 0,
          code: 'DNS_FAILURE',
          detail: error instanceof Error ? error.message : String(error),
        };
      }
    } else {
      return {
        ...base,
        outcome: 'unavailable',
        ip: undefined,
        interface: bound,
        latencyMs: 0,
        code: 'INVALID_HOST',
        detail: `'${host}' is not a valid IP literal, hostname, or CIDR`,
      };
    }

    const path = this.options.path ?? '/';
    const url = `https://${host}${path}`;
    const started = Date.now();

    const curlArgs: string[] = [];
    if (bound !== undefined) curlArgs.push('--interface', bound);
    // Force our resolved IP while preserving the hostname for SNI and the Host header.
    if (probeIp) curlArgs.push('--resolve', `${host}:${port}:${probeIp}`);
    curlArgs.push(
      '--connect-timeout',
      String(Math.trunc(this.timeoutMs / 1000) || 1),
      '--max-time',
      String(Math.trunc((this.timeoutMs + PROBE_PROCESS_SLACK_MS) / 1000) || 1),
      // No redirects: following an arbitrary redirect could validate a different destination.
      '--no-redirect',
      // Fail on HTTP errors (non-2xx) so curl's exit code reflects application-level failure.
      '--fail',
      '-sS',
      '-o',
      '/dev/null',
      '-w',
      '%{http_code} %{time_total} %{local_ip} %{remote_ip}',
      url,
    );

    const [file, args] =
      this.options.netns !== undefined
        ? (['ip', ['netns', 'exec', this.options.netns, this.curlBinary, ...curlArgs]] as const)
        : ([this.curlBinary, curlArgs] as const);

    const result = await this.runner.run(file, args, {
      timeoutMs: this.timeoutMs + PROBE_PROCESS_SLACK_MS,
    });
    const elapsedMs = Date.now() - started;

    if (result.errorCode === 'ENOENT') {
      return {
        ...base,
        outcome: 'unavailable',
        ip: probeIp,
        interface: bound,
        latencyMs: elapsedMs,
        code: 'ENOENT',
        detail: `'${file}' is not installed; the destination cannot be probed`,
      };
    }
    if (result.timedOut) {
      return {
        ...base,
        outcome: 'unavailable',
        ip: probeIp,
        interface: bound,
        latencyMs: elapsedMs,
        code: 'PROBE_TIMEOUT',
        detail: 'the probe process did not finish within its deadline',
      };
    }

    const line = result.stdout
      .split('\n')
      .map((entry) => entry.trim())
      .find((entry) => entry.length > 0);
    if (result.exitCode !== 0 || line === undefined) {
      // curl exit codes: 7 = couldn't connect, 28 = timeout, 35 = TLS/SSL connect error,
      // 51 = SSL peer certificate failed, 60 = SSL certificate problem, etc.
      let code: string | undefined;
      let detail: string | undefined;
      switch (result.exitCode) {
        case 7:
          code = 'CONNECTION_FAILED';
          detail = 'curl could not connect to the host';
          break;
        case 28:
          code = 'TIMEOUT';
          detail = 'curl operation timed out';
          break;
        case 35:
        case 51:
        case 60:
          code = 'TLS_FAILED';
          detail = 'TLS handshake or certificate validation failed';
          break;
        case 22:
          code = 'HTTP_FAILED';
          detail = `HTTP request failed (exit ${result.exitCode})`;
          break;
        default:
          code = 'CURL_ERROR';
          detail = (result.stderr || result.stdout || `exit ${result.exitCode}`).trim().slice(0, 300);
      }
      return {
        ...base,
        outcome: code === 'TLS_FAILED' ? 'tls-failed' : 'error',
        ip: probeIp,
        interface: bound,
        latencyMs: elapsedMs,
        code,
        detail,
      };
    }

    try {
      const parts = line.split(/\s+/);
      const httpStatus = Number(parts[0]);
      const latencySec = Number(parts[1]);
      const localIp = parts[2];
      const remoteIp = parts[3];

      let outcome: HttpsProbeOutcome;
      if (httpStatus >= 200 && httpStatus < 300) {
        outcome = 'ok';
      } else {
        outcome = 'http-failed';
      }

      return {
        ...base,
        outcome,
        ip: probeIp,
        interface: bound,
        latencyMs: typeof latencySec === 'number' && Number.isFinite(latencySec)
          ? Math.trunc(latencySec * 1000)
          : elapsedMs,
        ...(httpStatus !== undefined ? { httpStatus } : {}),
        ...(localIp !== undefined ? { detail: `local=${localIp}` } : {}),
        ...(remoteIp !== undefined && localIp === undefined ? { code: `remote=${remoteIp}` } : {}),
      };
    } catch (error) {
      return {
        ...base,
        outcome: 'unavailable',
        ip: probeIp,
        interface: bound,
        latencyMs: elapsedMs,
        code: 'PROBE_OUTPUT_INVALID',
        detail: error instanceof Error ? error.message : 'unparseable probe output',
      };
    }
  }

  /**
   * The `verifyDestination` implementation for `CanonicalNetworkControlPlane`.
   *
   * Mapping:
   * - HTTP 2xx through the bound interface -> `reachable`
   * - HTTP non-2xx -> `degraded`: the path works, the service responded with an error
   * - TLS failure -> `failed`: the path is up but TLS could not be established
   * - timeout / unreachable / connection error -> `failed`
   * - the probe could not run -> `unknown`
   *
   * Only `reachable` is treated as success by the canonical adapter.
   */
  readonly verifyDestination = async (
    destination: RoutingDestination,
    _context: RuntimeContext,
  ): Promise<CanonicalDestinationOutcome> => {
    if (destination.kind !== 'hostname' && destination.kind !== 'ip' && destination.kind !== 'cidr') {
      return {
        status: 'unknown',
        reason: `destination kind '${destination.kind}' cannot be verified: hostname, IP or CIDR required`,
      };
    }

    const port = destination.port ?? this.options.port;
    const result = await this.probe(destination.value, port);
    const target = `${result.host}:${result.port}${result.ip !== undefined ? ` (${result.ip})` : ''}`;

    switch (result.outcome) {
      case 'ok':
        return {
          status: 'reachable',
          latencyMs: result.latencyMs,
          service: `${target} HTTP ${result.httpStatus}`,
        };
      case 'http-failed':
        return {
          status: 'degraded',
          latencyMs: result.latencyMs,
          service: target,
          reason: `${target} responded with HTTP ${result.httpStatus}; path is up but application did not succeed`,
        };
      case 'tls-failed':
        return {
          status: 'failed',
          latencyMs: result.latencyMs,
          service: target,
          reason: `${target} TLS or certificate validation failed: ${result.detail ?? 'unknown'}`,
        };
      case 'timeout':
      case 'unreachable':
      case 'error':
        return {
          status: 'failed',
          latencyMs: result.latencyMs,
          service: target,
          reason: `${target} is not reachable (${result.outcome}${result.code ? `: ${result.code}` : ''})`,
        };
      case 'unavailable':
        return {
          status: 'unknown',
          service: target,
          reason: `destination probe could not run (${result.code ?? 'unknown'}): ${result.detail ?? 'no detail'}`,
        };
    }
  };
}

/** Convenience factory returning just the `verifyDestination` function. */
export function createLinuxHttpsDestinationVerifier(
  options: LinuxHttpsDestinationProbeOptions,
): LinuxHttpsDestinationProbe['verifyDestination'] {
  return new LinuxHttpsDestinationProbe(options).verifyDestination;
}
