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
 * - When a candidate interface is supplied, hostname resolution uses only that link's
 *   systemd-resolved query or interface-bound DoH recovery. It never falls back to the host's
 *   global Node resolver. Candidate-bound HTTPS/DoH requests bypass proxy environment variables.
 * - Concurrent candidate lookups are coalesced in-flight only; this probe does not retain
 *   DNS answers or invent positive/negative TTLs. Resolver TTL behavior and the separate
 *   short-lived route-evidence decision cache are distinct; per-answer TTL propagation and
 *   resolver bootstrap policy remain open items in #732.
 * - The resolved IP is passed to curl via `--resolve`, preserving the original hostname for SNI.
 * - Interface binding is mandatory: `curl --interface <iface>` uses `SO_BINDTODEVICE`. If the
 *   interface cannot be bound or curl is not installed, the result is `unknown`, never
 *   `reachable`. There is no silent fallback to an unbound connection.
 * - Certificate validation is always enabled. TLS failures are reported as `failed`, never
 *   downgraded to `reachable`.
 * - Redirects are not followed. The initial response is what matters; following an arbitrary
 *   redirect could validate a different destination.
 * - The probe is read-only: it opens one TLS connection and closes it. It mutates no routes,
 *   addresses, DNS or firewall state.
 * - Throughput measurement is bounded and never fabricated: an opt-in `transferBytes` caps the
 *   requested range and response size, and `throughputBps` is emitted only for an HTTP 2xx
 *   response from which curl actually measured positive downloaded bytes and speed. Zero-byte
 *   responses, non-2xx responses and failures never report throughput.
 * - A probe that cannot run (missing `curl`, missing privilege for `ip netns exec`) is reported
 *   as `unknown` with the cause. It is never reported as `reachable`.
 *
 * With `netns` set the connection is made from inside that network namespace, so the result
 * reflects that namespace's routing table. Without it the connection is made from the host
 * namespace, i.e. exactly the table the daemon mutates in production.
 */

import { execFile } from 'node:child_process';
import { Resolver } from 'node:dns/promises';
import { isIP } from 'node:net';
import { promisify } from 'node:util';
import type { CanonicalDestinationOutcome, RuntimeContext } from '@irp/resilience-runtime';
import type { RoutingDestination } from '@irp/routing';

const execFileAsync = promisify(execFile);

const DEFAULT_PROBE_TIMEOUT_MS = 5_000;
const MIN_PROBE_TIMEOUT_MS = 500;
const MAX_PROBE_TIMEOUT_MS = 30_000;
/** Extra wall-clock allowance for the curl child to start, connect and report. */
const PROBE_PROCESS_SLACK_MS = 3_000;
/** Upper bound for an opt-in bounded throughput transfer in one HTTPS probe. */
export const MAX_HTTPS_PROBE_TRANSFER_BYTES = 16 * 1024 * 1024;
const NETNS_NAME_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/;
const INTERFACE_NAME_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,14}$/;
const HOSTNAME_PATTERN = /^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;

/** What the HTTPS connection attempt did. `unavailable` means the probe itself could not run. */
export type HttpsProbeOutcome =
  | 'ok'
  | 'dns-nxdomain'
  | 'dns-timeout'
  | 'dns-unavailable'
  | 'dns-transport-failed'
  | 'tls-failed'
  | 'http-failed'
  | 'timeout'
  | 'cancelled'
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
  /**
   * Measured download throughput in bits/sec, reported by curl only when an HTTP 2xx
   * response actually carried body bytes and curl measured a positive transfer rate.
   * Absent when nothing was downloaded or the outcome was not a successful response.
   */
  readonly throughputBps?: number;
}

interface ResolvedHostname {
  readonly addresses: string[];
  readonly source: 'resolvectl' | 'system' | 'doh';
  readonly failureCode?: string;
  readonly detail?: string;
}

function isSplitDnsName(host: string): boolean {
  const name = host.toLowerCase().replace(/\.$/, '');
  return name === 'localhost' || name.endsWith('.localhost') || name.endsWith('.local') ||
    name.endsWith('.internal') || name.endsWith('.home.arpa') || !name.includes('.');
}

function classifyDnsFailure(result: ProbeCommandResult): { code: string; detail: string } {
  const detail = `${result.stderr} ${result.stdout}`.trim();
  const text = detail.toLowerCase();
  if (result.timedOut || /timed out|timeout/.test(text)) return { code: 'DNS_TIMEOUT', detail };
  if (/nxdomain|name or service not known|no such name/.test(text)) return { code: 'DNS_NXDOMAIN', detail };
  // SERVFAIL is a generic resolver failure, not proof of DNSSEC validation failure.
  // Keep the candidate-link recovery path available for generic SERVFAIL responses; only
  // explicit DNSSEC/bogus/validation diagnostics are authoritative and must not be bypassed.
  if (/dnssec|validation failure|\bbogus\b/.test(text)) return { code: 'DNS_VALIDATION_FAILED', detail };
  if (result.errorCode === 'ENOENT') return { code: 'DNS_RESOLVER_UNAVAILABLE', detail: 'resolvectl is not installed' };
  return { code: 'DNS_TRANSPORT_FAILED', detail: detail || 'candidate-link DNS query failed' };
}

/** Result of running one external command; never throws. */
export interface ProbeCommandResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  /** Spawn-level error code such as `ENOENT` when the binary could not be started. */
  readonly errorCode?: string;
  readonly timedOut: boolean;
  readonly aborted?: boolean;
}

/** Safe options for one child command; environment overrides are merged with the host environment. */
export interface ProbeCommandRunOptions {
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  readonly env?: NodeJS.ProcessEnv;
}

/** Pluggable runner so the mapping logic can be unit tested without spawning processes. */
export interface HttpsProbeCommandRunner {
  run(file: string, args: readonly string[], options: ProbeCommandRunOptions): Promise<ProbeCommandResult>;
}

export class ExecFileProbeCommandRunner implements HttpsProbeCommandRunner {
  async run(
    file: string,
    args: readonly string[],
    options: ProbeCommandRunOptions,
  ): Promise<ProbeCommandResult> {
    try {
      const result = await execFileAsync(file, [...args], {
        timeout: options.timeoutMs,
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.env ? { env: { ...process.env, ...options.env } } : {}),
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
        name?: string;
      };
      const aborted = failure.name === 'AbortError' || failure.code === 'ABORT_ERR';
      return {
        stdout: failure.stdout ?? '',
        stderr: failure.stderr ?? failure.message ?? 'command failed',
        exitCode: typeof failure.code === 'number' ? failure.code : 1,
        ...(typeof failure.code === 'string' ? { errorCode: failure.code } : {}),
        timedOut: !aborted && (failure.killed === true || failure.signal === 'SIGTERM'),
        ...(aborted ? { aborted: true } : {}),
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
  /** Ignore HTTPS_PROXY/ALL_PROXY environment variables for route-specific probes. */
  readonly ignoreEnvironmentProxy?: boolean;
  /** Expected HTTP status code (or range start). Defaults to 200. Any 2xx is accepted. */
  readonly expectedHttpStatus?: number;
  /** Path to send the HTTP GET to. Default `/`. */
  readonly path?: string;
  /**
   * Opt-in bounded response-body transfer used to measure download throughput. When greater
   * than zero, curl requests at most this many bytes (`--range 0-(N-1)`), refuses responses
   * larger than the bound (`--max-filesize`), and is given transfer time in addition to the
   * connection timeout. The measured `%{speed_download}` is surfaced as `throughputBps` only
   * for an HTTP 2xx response that actually downloaded bytes. Default 0 (no range request).
   */
  readonly transferBytes?: number;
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

/** Resolves both address families with a private resolver that can be cancelled. */
async function resolveHostname(host: string, signal?: AbortSignal): Promise<string[]> {
  const resolver = new Resolver();
  const cancel = () => resolver.cancel();
  if (signal?.aborted) throw Object.assign(new Error('DNS lookup cancelled'), { code: 'ABORT_ERR' });
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    const [v4, v6] = await Promise.all([
      resolver.resolve4(host).catch(() => [] as string[]),
      resolver.resolve6(host).catch(() => [] as string[]),
    ]);
    if (signal?.aborted) throw Object.assign(new Error('DNS lookup cancelled'), { code: 'ABORT_ERR' });
    const seen = new Set<string>();
    const addresses: string[] = [];
    for (const addr of [...v4, ...v6]) {
      if (!seen.has(addr)) { seen.add(addr); addresses.push(addr); }
    }
    return addresses;
  } finally {
    signal?.removeEventListener('abort', cancel);
  }
}

/**
 * Provider hostnames are pinned to their documented anycast bootstrap IPs with curl --resolve.
 * This prevents curl from using the machine's default resolver to bootstrap the DoH server.
 * Keep at least two addresses per provider so a single anycast/IP failure can rotate safely.
 */
const DOH_ENDPOINTS = [
  {
    url: 'https://cloudflare-dns.com/dns-query',
    hostname: 'cloudflare-dns.com',
    bootstrapAddresses: ['1.1.1.1', '1.0.0.1'],
  },
  {
    url: 'https://dns.google/dns-query',
    hostname: 'dns.google',
    bootstrapAddresses: ['8.8.8.8', '8.8.4.4'],
  },
  {
    url: 'https://dns.opendns.com/dns-query',
    hostname: 'dns.opendns.com',
    bootstrapAddresses: ['208.67.222.222', '208.67.220.220'],
  },
] as const;

/**
 * Attempts DNS-over-HTTPS recovery without allowing a hidden global resolver or proxy path.
 * Each DoH hostname is bootstrapped with a documented IP via --resolve, the transport is
 * bound to the candidate interface, and proxy environment variables are cleared for this
 * child process. TLS still validates the endpoint hostname. Private/split-DNS names are
 * never sent to public DoH. Providers and bootstrap IPs are tried in order until one succeeds.
 */
async function resolveHostnameViaDoh(
  host: string,
  interfaceName: string,
  runner: HttpsProbeCommandRunner,
  timeoutMs: number,
  curlBinary: string,
  signal?: AbortSignal,
): Promise<ResolvedHostname> {
  if (signal?.aborted) return { addresses: [], source: 'doh', failureCode: 'DNS_CANCELLED', detail: 'DNS lookup cancelled' };
  if (isSplitDnsName(host)) {
    return { addresses: [], source: 'system', failureCode: 'DNS_SPLIT_SCOPE', detail: 'private name not sent to public DoH' };
  }
  let lastDetail = 'DoH query returned no address';
  const proxyIsolatedEnvironment: NodeJS.ProcessEnv = {
    NO_PROXY: '*',
    no_proxy: '*',
    HTTP_PROXY: '',
    HTTPS_PROXY: '',
    ALL_PROXY: '',
    http_proxy: '',
    https_proxy: '',
    all_proxy: '',
  };
  for (const endpoint of DOH_ENDPOINTS) {
    for (const bootstrapAddress of endpoint.bootstrapAddresses) {
      if (signal?.aborted) {
        return { addresses: [], source: 'doh', failureCode: 'DNS_CANCELLED', detail: 'DNS lookup cancelled' };
      }
      const bootstrap = `${endpoint.hostname}:443:${bootstrapAddress}`;
      try {
        const result = await runner.run(
          curlBinary,
          [
            '--silent',
            '--show-error',
            '--interface',
            interfaceName,
            '--noproxy',
            '*',
            '--resolve',
            bootstrap,
            '--doh-url',
            endpoint.url,
            '--connect-timeout', String(Math.min(timeoutMs / 1000, 3)),
            '--max-time', String(Math.min(timeoutMs / 1000, 5)),
            '-o', '/dev/null',
            '-w', '%{remote_ip}',
            `https://${host}/`,
          ],
          {
            timeoutMs: Math.min(timeoutMs, 6_000),
            env: proxyIsolatedEnvironment,
            ...(signal ? { signal } : {}),
          },
        );
        if (result.exitCode === 0 && result.stdout && isIpLiteral(result.stdout.trim())) {
          const ip = result.stdout.trim();
          return { addresses: [ip], source: 'doh' };
        }
        if (result.aborted || signal?.aborted) {
          return { addresses: [], source: 'doh', failureCode: 'DNS_CANCELLED', detail: 'DNS lookup cancelled' };
        }
        lastDetail = result.stderr ||
          `DoH endpoint ${endpoint.url} at bootstrap ${bootstrapAddress} returned no address`;
      } catch (error) {
        if (signal?.aborted) {
          return { addresses: [], source: 'doh', failureCode: 'DNS_CANCELLED', detail: 'DNS lookup cancelled' };
        }
        lastDetail = error instanceof Error ? error.message : String(error);
      }
    }
  }
  return { addresses: [], source: 'doh', failureCode: 'DNS_TRANSPORT_FAILED', detail: lastDetail };
}

/** Reads per-link search and route-only DNS domains from systemd-resolved. */
async function resolveInterfaceDnsDomains(
  interfaceName: string,
  runner: HttpsProbeCommandRunner,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ domains: string[]; failure?: string; cancelled?: boolean }> {
  if (signal?.aborted) return { domains: [], cancelled: true };
  try {
    const result = await runner.run(
      'resolvectl',
      ['domain', interfaceName],
      { timeoutMs: Math.min(timeoutMs, 2_000), ...(signal ? { signal } : {}) },
    );
    if (result.aborted || signal?.aborted) return { domains: [], cancelled: true };
    if (result.exitCode !== 0 || !result.stdout.trim()) {
      return { domains: [], failure: result.stderr || 'systemd-resolved did not expose per-link DNS domains' };
    }

    const domains = new Set<string>();
    let linkRecordFound = false;
    for (const line of result.stdout.split('\n')) {
      const separator = line.indexOf(':');
      if (separator < 0) continue;

      const header = line.slice(0, separator).trim();
      const linkMatch = header.match(/^Link\s+\d+\s+\(([^)]+)\)$/i);
      // Do not mistake a similarly named interface (eth1 vs eth10) or the global
      // resolver row for the DNS scope of this candidate link.
      if (!linkMatch || linkMatch[1] !== interfaceName) continue;
      linkRecordFound = true;

      for (const token of line.slice(separator + 1).trim().split(/\s+/)) {
        if (!token) continue;
        const rawDomain = token.startsWith('~') ? token.slice(1) : token;
        const lowerDomain = rawDomain.toLowerCase();
        // systemd-resolved's route-only root domain "~." means this link owns
        // all DNS names. Public DoH must not bypass that per-link policy.
        if (lowerDomain === '.') {
          domains.add('*');
          continue;
        }

        const normalized = lowerDomain.replace(/\.$/, '');
        if (
          normalized.length <= 253 &&
          normalized.split('.').every((label) =>
            label.length > 0 &&
            label.length <= 63 &&
            /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label),
          )
        ) {
          domains.add(normalized);
        }
      }
    }

    if (!linkRecordFound) {
      return {
        domains: [],
        failure: 'systemd-resolved returned no exact per-link DNS domain record',
      };
    }
    return { domains: [...domains] };
  } catch (error) {
    if (signal?.aborted) return { domains: [], cancelled: true };
    return { domains: [], failure: error instanceof Error ? error.message : String(error) };
  }
}

function matchesDnsDomain(host: string, domains: readonly string[]): boolean {
  const name = host.toLowerCase().replace(/\.$/, '');
  return domains.includes('*') || domains.some((domain) =>
    name === domain || name.endsWith('.' + domain),
  );
}
/**
 * Resolves a hostname only through the candidate interface.
 *
 * The scoped systemd-resolved query is preferred. Public names may recover through
 * interface-bound DoH, but a failed candidate resolver must never fall back to Node's
 * process-wide resolver: that could report a destination reachable through a different
 * underlay and corrupt candidate scoring. Private/split-DNS names are never sent to public
 * DoH. Candidate evaluation remains read-only and does not mutate host DNS configuration.
 */
async function resolveHostnameOnInterface(
  host: string,
  interfaceName: string,
  runner: HttpsProbeCommandRunner,
  timeoutMs: number,
  curlBinary: string,
  signal?: AbortSignal,
): Promise<ResolvedHostname> {
  if (signal?.aborted) return { addresses: [], source: 'resolvectl', failureCode: 'DNS_CANCELLED', detail: 'DNS lookup cancelled' };
  let primaryFailure: { code: string; detail: string };

  try {
    const result = await runner.run(
      'resolvectl',
      ['query', `--interface=${interfaceName}`, host],
      { timeoutMs: Math.min(timeoutMs, 3_000), ...(signal ? { signal } : {}) },
    );

    if (result.aborted || signal?.aborted) return { addresses: [], source: 'resolvectl', failureCode: 'DNS_CANCELLED', detail: 'DNS lookup cancelled' };
    if (result.exitCode === 0 && result.stdout) {
      const addresses: string[] = [];
      const seen = new Set<string>();
      // Parse lines like "foo.example IN A 1.2.3.4" or "1.2.3.4".
      for (const line of result.stdout.split('\n')) {
        const match = line.match(/\b(?:IN\s+)?(?:A|AAAA)\s+([0-9a-fA-F:.]+)\b/) ??
          line.match(/^\s*([0-9.]+|[0-9a-fA-F:]+)\s*$/);
        if (match?.[1] && isIpLiteral(match[1]) && !seen.has(match[1])) {
          seen.add(match[1]);
          addresses.push(match[1]);
        }
      }
      if (addresses.length > 0) return { addresses, source: 'resolvectl' };
      primaryFailure = classifyDnsFailure(result);
    } else {
      primaryFailure = classifyDnsFailure(result);
    }
  } catch (error) {
    if (signal?.aborted) return { addresses: [], source: 'resolvectl', failureCode: 'DNS_CANCELLED', detail: 'DNS lookup cancelled' };
    const detail = error instanceof Error ? error.message : String(error);
    primaryFailure = {
      code: /timeout/i.test(detail) ? 'DNS_TIMEOUT' : 'DNS_TRANSPORT_FAILED',
      detail,
    };
  }

  if (signal?.aborted || primaryFailure.code === 'DNS_CANCELLED') return { addresses: [], source: 'resolvectl', failureCode: 'DNS_CANCELLED', detail: 'DNS lookup cancelled' };

  if (isSplitDnsName(host)) {
    return {
      addresses: [],
      source: 'resolvectl',
      failureCode: primaryFailure.code,
      detail: primaryFailure.detail,
    };
  }

  // Do not bypass an authoritative negative answer or validation failure with another
  // resolver. DoH is transport recovery, not an override for NXDOMAIN or DNSSEC failure.
  if (primaryFailure.code === 'DNS_NXDOMAIN' || primaryFailure.code === 'DNS_VALIDATION_FAILED') {
    return {
      addresses: [],
      source: 'resolvectl',
      failureCode: primaryFailure.code,
      detail: primaryFailure.detail,
    };
  }

  // Static local names are only a small subset of split DNS. Also inspect the actual
  // per-link search/routing domains so arbitrary corp.example zones never leak to public DoH.
  const scope = await resolveInterfaceDnsDomains(interfaceName, runner, timeoutMs, signal);
  if (scope.cancelled || signal?.aborted) {
    return { addresses: [], source: 'resolvectl', failureCode: 'DNS_CANCELLED', detail: 'DNS lookup cancelled' };
  }
  if (scope.failure) {
    return { addresses: [], source: 'resolvectl', failureCode: 'DNS_SCOPE_UNVERIFIED',
      detail: `refusing public DoH because candidate DNS scope is unknown: ${scope.failure}` };
  }
  if (matchesDnsDomain(host, scope.domains)) {
    return { addresses: [], source: 'resolvectl', failureCode: 'DNS_SPLIT_SCOPE',
      detail: 'name matches a search or routing domain configured on the candidate interface; public DoH is prohibited' };
  }

  const doh = await resolveHostnameViaDoh(host, interfaceName, runner, timeoutMs, curlBinary, signal);
  if (doh.addresses.length > 0) return doh;

  return {
    addresses: [],
    source: 'doh',
    failureCode: doh.failureCode ?? primaryFailure.code,
    detail: [primaryFailure.detail, doh.detail].filter(Boolean).join('; ') ||
      'candidate-interface DNS resolution failed',
  };
}

/** Formats a host for use in a URL: wraps IPv6 literals in brackets. Strips existing brackets first. */
function formatUrlHost(host: string): string {
  const clean = host.replace(/[[]]/g, '').replace(/[\]]/g, '');
  if (clean.includes(':')) return `[${clean}]`;
  return clean;
}

/** Whether a string is an IP literal (IPv4 or IPv6). Brackets are stripped before checking. */
function isIpLiteral(value: string): boolean {
  const clean = value.replaceAll('[', '').replaceAll(']', '');
  return isIP(clean) !== 0;
}

/** Increments an IPv4 address by one. Returns undefined on overflow. */
function incrementIPv4(ip: string): string | undefined {
  const parts = ip.split('.');
  if (parts.length !== 4) return undefined;
  const octets = parts.map((p) => Number.parseInt(p, 10));
  if (octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) return undefined;
  // Increment the last octet; carry is not possible since /32 is the max prefix.
  const fourth = octets[3];
  if (fourth === undefined) return undefined;
  const next = fourth + 1;
  if (next > 255) return undefined;
  octets[3] = next;
  return octets.join('.');
}

/** Increments a full-form IPv6 address by one (no :: shorthand). Returns undefined on overflow or shorthand. */
function incrementIPv6(ip: string): string | undefined {
  const clean = ip.replaceAll('[', '').replaceAll(']', '');
  const parts = clean.split(':');
  if (parts.includes('')) return undefined; // :: shorthand not supported
  if (parts.length !== 8) return undefined;
  let num = 0n;
  for (const part of parts) {
    const v = Number.parseInt(part, 16);
    if (!Number.isFinite(v)) return undefined;
    num = (num << 16n) + BigInt(v);
  }
  num += 1n;
  if (num > 0xfffffffffffffffffffffffffffffffffn) return undefined;
  const result: string[] = [];
  for (let i = 7; i >= 0; i--) {
    result.unshift((num & 0xffffn).toString(16));
    num >>= 16n;
  }
  return result.join(':');
}

/**
 * Extracts the first usable host address from a CIDR prefix for probing.
 * Never returns the network or broadcast address where avoidable.
 *
 * IPv4: /32 → the IP itself; /31 → both addresses usable (RFC 3021), returns the first;
 *       prefix < 31 → first usable host (network + 1).
 * IPv6: /128 → the IP itself; /127 → both addresses usable, returns the first;
 *       prefix < 127 → first usable host (network + 1).
 *
 * Broad prefixes are bounded to a single deterministic address; the entire network is never scanned.
 */
function hostFromCidr(cidr: string): string | undefined {
  const slash = cidr.indexOf('/');
  if (slash === -1) return undefined;
  const ip = cidr.slice(0, slash);
  const prefix = Number(cidr.slice(slash + 1));
  if (!isIpLiteral(ip) || !Number.isInteger(prefix) || prefix < 0 || prefix > 128) return undefined;

  if (ip.includes(':')) {
    // IPv6
    if (prefix === 128) return ip;
    if (prefix === 127) return ip; // both addresses usable in a /127 (RFC 6164)
    if (prefix < 127) {
      const next = incrementIPv6(ip);
      return next; // first usable host (network + 1); undefined if :: shorthand or overflow
    }
    return undefined;
  }
  // IPv4
  if (prefix === 32) return ip;
  if (prefix === 31) return ip; // both addresses usable in a /31 (RFC 3021)
  if (prefix < 31) return incrementIPv4(ip); // first usable host (network + 1)
  return undefined;
}

export class LinuxHttpsDestinationProbe {
  private readonly runner: HttpsProbeCommandRunner;
  private readonly timeoutMs: number;
  private readonly curlBinary: string;
  private readonly transferBytes: number;
  /**
   * Coalesce concurrent lookups only. Positive and negative TTLs are owned by the resolver
   * that answered; IRP does not invent a fixed TTL or retain stale candidate-path answers.
   */
  private readonly dnsInFlight = new Map<string, Promise<ResolvedHostname>>();

  constructor(private readonly options: LinuxHttpsDestinationProbeOptions) {
    assertValidPort(options.port, 'probe port');
    if (options.netns !== undefined && !NETNS_NAME_PATTERN.test(options.netns)) {
      throw new RangeError(`invalid network namespace name '${options.netns}'`);
    }
    if (options.interfaceName !== undefined && !INTERFACE_NAME_PATTERN.test(options.interfaceName)) {
      throw new RangeError(`invalid interface name '${options.interfaceName}'`);
    }
    if (
      options.transferBytes !== undefined &&
      (!Number.isInteger(options.transferBytes) ||
        options.transferBytes < 0 ||
        options.transferBytes > MAX_HTTPS_PROBE_TRANSFER_BYTES)
    ) {
      throw new RangeError(
        `probe transferBytes must be an integer between 0 and ${MAX_HTTPS_PROBE_TRANSFER_BYTES}, received ${String(options.transferBytes)}`,
      );
    }
    this.runner = options.runner ?? new ExecFileProbeCommandRunner();
    this.timeoutMs = clampTimeout(options.timeoutMs);
    this.curlBinary = options.curlBinary ?? 'curl';
    this.transferBytes = options.transferBytes ?? 0;
  }

  private async resolveOnCandidate(host: string, interfaceName: string, signal?: AbortSignal): Promise<ResolvedHostname> {
    // Do not share caller-cancellable work: one abort must not cancel another probe's lookup.
    if (signal) return resolveHostnameOnInterface(host, interfaceName, this.runner, this.timeoutMs, this.curlBinary, signal);
    const key = `${interfaceName.toLowerCase()}\0${host.toLowerCase()}`;
    const pending = this.dnsInFlight.get(key);
    if (pending) return pending;
    const query = resolveHostnameOnInterface(
      host,
      interfaceName,
      this.runner,
      this.timeoutMs,
      this.curlBinary,
    );
    this.dnsInFlight.set(key, query);
    try {
      return await query;
    } finally {
      if (this.dnsInFlight.get(key) === query) this.dnsInFlight.delete(key);
    }
  }

  /**
   * Performs one HTTPS GET to `host:port` bound to the configured interface, and reports what
   * happened. Never throws.
   *
   * The hostname is resolved first (preferring interface-scoped `resolvectl query` when an interface is bound, otherwise the Node `dns` module); the resolved IP is passed to curl
   * through `--resolve`, so (a) SNI preserves the original hostname, (b) DNS does not leak to an
   * unintended resolver, and (c) curl connects to the address we chose. `curl --interface` binds
   * the socket to the named interface via `SO_BINDTODEVICE`.
   */
  async probe(host: string, port: number = this.options.port, signal?: AbortSignal): Promise<HttpsProbeResult> {
    const base = { host, port };
    const cancelled = (): HttpsProbeResult => ({ ...base, outcome: 'cancelled', ip: undefined,
      interface: this.options.interfaceName, latencyMs: 0, code: 'PROBE_CANCELLED',
      detail: 'the destination probe was cancelled by its caller' });
    if (signal?.aborted) return cancelled();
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

    // Determine destination kind, probe addresses, URL host, and --resolve argument.
    // The CIDR is never passed as a URL; only a single probe address is used.
    let probeAddresses: string[];
    let urlHost: string;
    let useResolve = false;

    if (host.includes('/')) {
      // CIDR: extract the first usable host address. Never pass the CIDR as a URL.
      const probeIp = hostFromCidr(host);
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
      probeAddresses = [probeIp];
      urlHost = formatUrlHost(probeIp);
      // Connect directly to the probe IP; no hostname to preserve for SNI.
    } else if (isIpLiteral(host)) {
      probeAddresses = [host];
      urlHost = formatUrlHost(host);
      // Connect directly to the IP literal; no --resolve needed.
    } else if (HOSTNAME_PATTERN.test(host)) {
      // Hostnames on a candidate path are resolved only through that interface.
      // Without a candidate interface, the system resolver is used below.
      let resolved: string[];
      let resolution: ResolvedHostname;
      try {
        if (bound !== undefined) {
          resolution = await this.resolveOnCandidate(host, bound, signal);
          resolved = resolution.addresses;
        } else {
          resolved = await resolveHostname(host, signal);
          resolution = { addresses: resolved, source: 'system' };
        }
      } catch (error) {
        if (signal?.aborted || (error && typeof error === 'object' && 'code' in error && error.code === 'ABORT_ERR')) return cancelled();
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
      if (resolved.length === 0) {
        const code = resolution.failureCode ?? 'DNS_NO_RESULTS';
        if (code === 'DNS_CANCELLED' || signal?.aborted) return cancelled();
        return {
          ...base,
          outcome: code === 'DNS_CANCELLED' ? 'cancelled' : code === 'DNS_NXDOMAIN' ? 'dns-nxdomain' : code === 'DNS_TIMEOUT' ? 'dns-timeout' :
            code === 'DNS_RESOLVER_UNAVAILABLE' ? 'dns-unavailable' : 'dns-transport-failed',
          ip: undefined,
          interface: bound,
          latencyMs: 0,
          code,
          detail: resolution.detail ?? `hostname '${host}' resolved to no addresses (via ${resolution.source})`,
        };
      }
      probeAddresses = resolved;
      urlHost = host; // preserve hostname for SNI and Host header
      useResolve = true; // --resolve maps hostname to chosen IP, preserving SNI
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
    const urlPort = port === 443 ? '' : `:${port}`;
    const url = `https://${urlHost}${urlPort}${path}`;
    const transferBytes = this.transferBytes;
    const transferAllowanceMs =
      transferBytes > 0 ? 5_000 + Math.ceil(transferBytes / (1024 * 1024)) * 2_000 : 0;
    const maxTimeMs = this.timeoutMs + PROBE_PROCESS_SLACK_MS + transferAllowanceMs;

    // Try each candidate address until one yields a definitive response.
    // Connection failures try the next address; definitive responses (ok, http-failed,
    // tls-failed) stop iteration. The selected address is recorded in the result.
    let lastResult: HttpsProbeResult | undefined;
    for (const probeIp of probeAddresses) {
      if (signal?.aborted) return cancelled();
      const started = Date.now();
      const curlArgs: string[] = [];
      if (bound !== undefined) curlArgs.push('--interface', bound);
      // A proxy would move the destination connection off this candidate path. Always
      // bypass inherited proxy environment for candidate-bound route evidence.
      if (bound !== undefined || this.options.ignoreEnvironmentProxy === true) {
        curlArgs.push('--noproxy', '*');
      }
      // The selected candidate is already resolved. Do not let curl try another
      // address family (for example ambient ::1 for a candidate-link A record).
      curlArgs.push(isIP(probeIp) === 6 ? '--ipv6' : '--ipv4');
      // --resolve maps the original hostname to our chosen IP, preserving SNI.
      // For IP literals and CIDRs, connect directly to the probe IP (no --resolve).
      if (useResolve) {
        curlArgs.push('--resolve', `${host}:${port}:${probeIp}`);
      }
      if (transferBytes > 0) {
        curlArgs.push(
          '--range',
          `0-${transferBytes - 1}`,
          '--max-filesize',
          String(transferBytes),
        );
      }
      curlArgs.push(
        '--connect-timeout',
        String(Math.trunc(this.timeoutMs / 1000) || 1),
        '--max-time',
        String(Math.trunc(maxTimeMs / 1000) || 1),
        // curl does not follow redirects unless --location/-L is supplied. Keeping
        // that default avoids probing a different destination after a redirect.
        '--fail',
        '-sS',
        '-o',
        '/dev/null',
        '-w',
        '%{http_code} %{time_total} %{local_ip} %{remote_ip} %{size_download} %{speed_download}',
        url,
      );

      const [file, args] =
        this.options.netns !== undefined
          ? (['ip', ['netns', 'exec', this.options.netns, this.curlBinary, ...curlArgs]] as const)
          : ([this.curlBinary, curlArgs] as const);

      const result = await this.runner.run(file, args, {
        // Let curl return its own timeout/TLS exit code before the outer process
        // deadline kills it. maxTimeMs is also passed to curl's --max-time above.
        timeoutMs: maxTimeMs + PROBE_PROCESS_SLACK_MS,
        ...(signal ? { signal } : {}),
      });
      const elapsedMs = Date.now() - started;

      if (result.aborted || signal?.aborted) return cancelled();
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
        const curlDetail = `${result.stderr} ${result.stdout}`.trim();
        const certificateOrTlsFailure =
          /(?:tls|ssl|certificate|cert verify|certification)/i.test(curlDetail) &&
          !/(?:could not resolve|resolve host|connection refused|failed to connect|timed out)/i.test(curlDetail);
        switch (result.exitCode) {
          case 7:
            code = 'CONNECTION_FAILED';
            detail = 'curl could not connect to the host';
            break;
          case 28:
            code = 'TIMEOUT';
            detail = (result.stderr || 'curl operation timed out').trim().slice(0, 300);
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
            code = certificateOrTlsFailure ? 'TLS_FAILED' : 'CURL_ERROR';
            detail = certificateOrTlsFailure
              ? 'TLS handshake or certificate validation failed'
              : (result.stderr || result.stdout || `exit ${result.exitCode}`).trim().slice(0, 300);
        }
        const outcome = code === 'TLS_FAILED' ? 'tls-failed' : 'error';
        lastResult = {
          ...base,
          outcome,
          ip: probeIp,
          interface: bound,
          latencyMs: elapsedMs,
          code,
          detail,
        };
        // Definitive responses (TLS failure, HTTP failure) stop iteration; connection
        // failures try the next candidate address.
        if (code === 'TLS_FAILED' || code === 'HTTP_FAILED') {
          return lastResult;
        }
        continue;
      }

      try {
        const parts = line.split(/\s+/);
        const httpStatus = Number(parts[0]);
        const latencySec = Number(parts[1]);
        const localIp = parts[2];
        const remoteIp = parts[3];
        // Extended fields are only present when the writer emitted them; older or scripted
        // outputs with four fields yield no throughput instead of a fabricated number.
        const sizeDownload = parts.length >= 5 ? Number(parts[4]) : Number.NaN;
        const speedDownload = parts.length >= 6 ? Number(parts[5]) : Number.NaN;

        let outcome: HttpsProbeOutcome;
        if (httpStatus >= 200 && httpStatus < 300) {
          outcome = 'ok';
        } else {
          outcome = 'http-failed';
        }
        const throughputBps =
          outcome === 'ok' &&
          Number.isFinite(sizeDownload) &&
          sizeDownload > 0 &&
          Number.isFinite(speedDownload) &&
          speedDownload > 0
            ? Math.round(speedDownload * 8)
            : undefined;

        const resultObj: HttpsProbeResult = {
          ...base,
          outcome,
          ip: probeIp,
          interface: bound,
          latencyMs: typeof latencySec === 'number' && Number.isFinite(latencySec)
            ? Math.trunc(latencySec * 1000)
            : elapsedMs,
          ...(httpStatus !== undefined ? { httpStatus } : {}),
          ...(throughputBps !== undefined ? { throughputBps } : {}),
          ...(localIp !== undefined ? { detail: `local=${localIp}` } : {}),
          ...(remoteIp !== undefined && localIp === undefined ? { code: `remote=${remoteIp}` } : {}),
        };
        // Definitive response: stop iterating candidates.
        return resultObj;
      } catch (error) {
        lastResult = {
          ...base,
          outcome: 'unavailable',
          ip: probeIp,
          interface: bound,
          latencyMs: elapsedMs,
          code: 'PROBE_OUTPUT_INVALID',
          detail: error instanceof Error ? error.message : 'unparseable probe output',
        };
        continue;
      }
    }

    return (
      lastResult ?? {
        ...base,
        outcome: 'unreachable',
        ip: undefined,
        interface: bound,
        latencyMs: 0,
        code: 'ALL_CANDIDATES_FAILED',
        detail: 'all candidate addresses failed to connect',
      }
    );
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
          ...(result.throughputBps === undefined
            ? {}
            : { throughputBps: result.throughputBps }),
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
      case 'dns-nxdomain':
      case 'dns-timeout':
      case 'dns-unavailable':
      case 'dns-transport-failed':
      case 'cancelled':
        return {
          status: 'unknown',
          service: target,
          reason: `destination DNS could not be verified (${result.code ?? result.outcome}): ${result.detail ?? 'no detail'}`,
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
