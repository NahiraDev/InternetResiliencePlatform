/**
 * Destination-aware, interface-bound reachability evidence for Linux route scoring.
 *
 * This provider contributes evidence to the existing RoutingEngine. It does not select or mutate
 * routes itself, establish tunnels, rewrite DNS, or create an alternate control plane.
 *
 * Successful HTTPS reachability mildly rewards a candidate. A concrete connection timeout/failure
 * strongly penalizes it so an independently reachable candidate can win. Unknown outcomes (DNS
 * failure, unavailable probe binary, TLS or HTTP application errors) remain neutral: they are not
 * proof that the network path itself is unusable. The canonical transaction verifier remains the
 * final authority after any route mutation.
 *
 * Hostname resolution on a candidate interface stays on that link: an interface-scoped
 * resolvectl query is preferred, followed by interface-bound DoH for public names. If both fail,
 * the probe does not borrow an answer from the process-wide host resolver. A pure DNS failure
 * remains deliberately neutral so it is not misclassified as an uplink failure; remaining
 * resolver bootstrap policy remains tracked by #732. Positive per-answer TTL caching is used when the resolver reports a TTL.
 */

import type {
  RoutingPolicyContext,
  RoutingPolicyDecision,
  RoutingPolicyProvider,
} from '@irp/routing';
import {
  LinuxHttpsDestinationProbe,
  type HttpsProbeResult,
} from './linux-https-destination-probe.js';

export type LinuxDestinationPathProbe = (
  host: string,
  port: number,
  interfaceName: string,
) => Promise<HttpsProbeResult>;

export interface LinuxDestinationReachabilityPolicyOptions {
  /** Run the probe inside this network namespace. Production host mode leaves this unset. */
  readonly netns?: string;
  /** Per-probe timeout in milliseconds. Defaults to 1800. */
  readonly timeoutMs?: number;
  /** Default HTTPS port when the destination carries no port. Defaults to 443. */
  readonly defaultPort?: number;
  /** Evidence lifetime in milliseconds. Defaults to 12000. */
  readonly cacheTtlMs?: number;
  /** Maximum cached destination/interface decisions. Defaults to 256. */
  readonly maxCacheEntries?: number;
  /** Injectable probe for deterministic tests. */
  readonly probe?: LinuxDestinationPathProbe;
  /** Injectable monotonic-ish clock for deterministic cache tests. */
  readonly now?: () => number;
}

const DEFAULT_TIMEOUT_MS = 1_800;
const DEFAULT_PORT = 443;
const DEFAULT_CACHE_TTL_MS = 12_000;
const DEFAULT_MAX_CACHE_ENTRIES = 256;
const REACHABLE_SCORE = 12;
const FAILED_PATH_SCORE = -60;
const DEFINITE_PATH_FAILURES = new Set(['CONNECTION_FAILED', 'TIMEOUT', 'PROBE_TIMEOUT']);

interface CachedDecision {
  readonly expiresAt: number;
  readonly decision: RoutingPolicyDecision;
}

function validateInteger(name: string, value: number, minimum: number, maximum: number): void {
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new RangeError(`${name} must be an integer between ${minimum} and ${maximum}`);
  }
}

function isProbeableDestination(context: RoutingPolicyContext): boolean {
  return context.destination.kind === 'hostname' || context.destination.kind === 'ip';
}

function decisionFor(
  result: HttpsProbeResult,
  interfaceName: string,
): RoutingPolicyDecision {
  if (result.outcome === 'ok') {
    return {
      allowed: true,
      scoreAdjustment: REACHABLE_SCORE,
      reason: `HTTPS destination reachability verified on ${interfaceName}`,
    };
  }

  if (
    result.outcome === 'timeout' ||
    result.outcome === 'unreachable' ||
    (result.code !== undefined && DEFINITE_PATH_FAILURES.has(result.code))
  ) {
    return {
      allowed: true,
      scoreAdjustment: FAILED_PATH_SCORE,
      reason: `destination connection failed on candidate interface ${interfaceName}: ${result.code ?? result.outcome}`,
    };
  }

  // DNS/TLS/HTTP/probe-process failures are not sufficient evidence to reject a network path.
  return { allowed: true };
}

/**
 * Scores each candidate using an HTTPS probe whose socket is bound to that candidate's interface.
 * Cache and in-flight coalescing bound the overhead when several decisions target the same path.
 */
export class LinuxDestinationReachabilityPolicyProvider implements RoutingPolicyProvider {
  readonly id = 'linux-destination-interface-reachability';

  private readonly timeoutMs: number;
  private readonly defaultPort: number;
  private readonly cacheTtlMs: number;
  private readonly maxCacheEntries: number;
  private readonly now: () => number;
  private readonly probe: LinuxDestinationPathProbe;
  private readonly cache = new Map<string, CachedDecision>();
  private readonly inFlight = new Map<string, Promise<RoutingPolicyDecision>>();

  constructor(options: LinuxDestinationReachabilityPolicyOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.defaultPort = options.defaultPort ?? DEFAULT_PORT;
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.maxCacheEntries = options.maxCacheEntries ?? DEFAULT_MAX_CACHE_ENTRIES;
    validateInteger('timeoutMs', this.timeoutMs, 500, 30_000);
    validateInteger('defaultPort', this.defaultPort, 1, 65_535);
    validateInteger('cacheTtlMs', this.cacheTtlMs, 250, 300_000);
    validateInteger('maxCacheEntries', this.maxCacheEntries, 1, 10_000);
    this.now = options.now ?? Date.now;
    this.probe =
      options.probe ??
      (async (host, port, interfaceName) => {
        const instance = new LinuxHttpsDestinationProbe({
          port,
          timeoutMs: this.timeoutMs,
          interfaceName,
          ignoreEnvironmentProxy: true,
          ...(options.netns ? { netns: options.netns } : {}),
        });
        return instance.probe(host, port);
      });
  }

  async evaluate(context: RoutingPolicyContext): Promise<RoutingPolicyDecision> {
    const interfaceName = context.route.interfaceName?.trim();
    if (!interfaceName || !isProbeableDestination(context)) return { allowed: true };

    const host = context.destination.value.trim();
    if (!host) return { allowed: true };
    const port = context.destination.port ?? this.defaultPort;
    if (!Number.isInteger(port) || port < 1 || port > 65_535) return { allowed: true };

    const key = `${context.destination.kind}|${host.toLowerCase()}|${port}|${interfaceName}`;
    const now = this.now();
    const cached = this.cache.get(key);
    if (cached && cached.expiresAt > now) {
      // Refresh insertion order to keep frequently used entries in the bounded LRU cache.
      this.cache.delete(key);
      this.cache.set(key, cached);
      return cached.decision;
    }
    if (cached) this.cache.delete(key);

    const existing = this.inFlight.get(key);
    if (existing) return existing;

    const pending = this.probeDecision(host, port, interfaceName);
    this.inFlight.set(key, pending);
    try {
      const decision = await pending;
      this.store(key, { expiresAt: this.now() + this.cacheTtlMs, decision });
      return decision;
    } finally {
      if (this.inFlight.get(key) === pending) this.inFlight.delete(key);
    }
  }

  /** Read-only diagnostics useful to tests and bounded-overhead assertions. */
  getCacheSize(): number {
    return this.cache.size;
  }

  private async probeDecision(
    host: string,
    port: number,
    interfaceName: string,
  ): Promise<RoutingPolicyDecision> {
    try {
      const result = await this.probe(host, port, interfaceName);
      return decisionFor(result, interfaceName);
    } catch {
      // A probe implementation failure is unknown evidence, never proof that a route is bad.
      return { allowed: true };
    }
  }

  private store(key: string, value: CachedDecision): void {
    this.cache.delete(key);
    while (this.cache.size >= this.maxCacheEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
    this.cache.set(key, value);
  }
}
