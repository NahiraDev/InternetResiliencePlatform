/**
 * IPv6 uplink failover for a Linux host with several existing IPv6 uplinks.
 *
 * Mirrors {@link LinuxUplinkFailover} for the IPv6 default route: it measures each IPv6 uplink
 * on its own path, offers one IPv6 default-route candidate per uplink at a reserved metric,
 * and reports destination-egress reachability for the uplink in use. All route mutation happens
 * through {@link RoutingEngine} / {@link LinuxRouteExecutor} behind the canonical
 * {@link PrivilegedMutationBoundary}; this class has no mutation authority of its own.
 *
 * IPv6 and IPv4 failover are independent: each manages its own address family's default route
 * through its own reserved metric and kernel protocol tag. They never compete for the same
 * route, and the RoutingEngine's per-destination family filtering keeps them from being offered
 * to the wrong destination.
 *
 * Safety properties:
 *
 * - Uses `execFile` with fixed arguments, never shell strings.
 * - Only `ip -6 route show` is read; `ip -6 route add/replace/delete` are executed only by
 *   LinuxRouteExecutor behind the privileged mutation boundary.
 * - IPv6 probe host must be a literal IPv6 address.
 * - A probe that cannot run says nothing; unknown reachability is never treated as down.
 */

import { execFile } from 'node:child_process';
import { isIP } from 'node:net';
import { promisify } from 'node:util';
import type {
  CanonicalDestinationOutcome,
  ObservationProvider,
  ObservationProviderResult,
  RuntimeContext,
} from '@irp/resilience-runtime';
import type {
  DiscoveredRoute,
  RouteDiscoveryProvider,
  RoutingDestination,
  RoutingPolicyProvider,
} from '@irp/routing';
import { LinuxTcpDestinationProbe, type TcpProbeResult } from './linux-destination-probe.js';

const execFileAsync = promisify(execFile);

/** Metric IRP reserves for the one IPv6 default route it owns. */
export const IPV6_UPLINK_RESERVED_METRIC = 60;
/** Kernel routing protocol tag that marks an IPv6 default route as installed by IRP. */
export const IPV6_UPLINK_KERNEL_PROTOCOL = 251;
/** Consecutive failed probes before an IPv6 uplink is treated as down. */
export const IPV6_UPLINK_FAILURE_THRESHOLD = 2;
/** Consecutive successful probes before IPv6 failback is eligible. */
export const IPV6_UPLINK_FAILBACK_SUCCESS_THRESHOLD = 3;
/** Minimum dwell time before controlled IPv6 failback. */
export const IPV6_UPLINK_FAILBACK_MIN_DWELL_MS = 120_000;
const MAX_IPV6_UPLINK_FAILBACK_DWELL_MS = 86_400_000;
/** A measurement newer than this is reused instead of probing again. */
const IPV6_MEASUREMENT_TTL_MS = 5_000;
/** Default cadence of the IPv6 failover probe loop. */
export const IPV6_UPLINK_PROBE_INTERVAL_MS = 1_000;
/** Failover probe timeout. */
export const IPV6_FAILOVER_PROBE_TIMEOUT_MS = 900;

const INTERFACE_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,14}$/;

export interface IPv6UplinkMeasurement {
  readonly interfaceName: string;
  /** `undefined` until the first conclusive probe; unknown is never treated as down. */
  readonly reachable: boolean | undefined;
  readonly consecutiveFailures: number;
  readonly consecutiveSuccesses: number;
  readonly checkedAt?: string;
  readonly latencyMs?: number;
  readonly outcome?: TcpProbeResult['outcome'];
  readonly code?: string;
}

export interface IPv6UplinkFailbackOptions {
  readonly successThreshold?: number;
  readonly minDwellMs?: number;
}

export interface IPv6UplinkFailbackStatus {
  readonly enabled: true;
  readonly preferredUplink: string;
  readonly activeUplink?: string;
  readonly eligible: boolean;
  readonly consecutiveSuccesses: number;
  readonly successThreshold: number;
  readonly minDwellMs: number;
  readonly remainingDwellMs: number;
  readonly reason: string;
}

export interface IPv6UplinkFailoverStatus {
  readonly configured: true;
  readonly uplinks: readonly (IPv6UplinkMeasurement & { readonly gateway?: string })[];
  readonly activeUplink?: string;
  readonly owned?: {
    readonly interfaceName: string;
    readonly gateway?: string;
    readonly metric: number;
  };
  readonly blocker?: string;
  readonly reservedMetric: number;
  readonly kernelProtocol: number;
  readonly failback?: IPv6UplinkFailbackStatus;
}

export interface LinuxUplinkFailoverIPv6Options {
  /** Interface names in order of preference; the order only breaks ties between working uplinks. */
  readonly uplinks: readonly string[];
  /** IPv6 literal of the reachability target, reached through each uplink in turn. */
  readonly probeHost: string;
  readonly probePort: number;
  readonly probeTimeoutMs?: number;
  readonly reservedMetric?: number;
  readonly kernelProtocol?: number;
  readonly failureThreshold?: number;
  readonly failback?: IPv6UplinkFailbackOptions;
  readonly netns?: string;
  readonly probe?: (interfaceName: string, host: string, port: number) => Promise<TcpProbeResult>;
  /**
   * Injected for tests; defaults to an unbound destination probe. Verification of a changed
   * default route probes through ordinary routing, never through a path bound to one uplink.
   */
  readonly verificationProbe?: (host: string, port: number) => Promise<TcpProbeResult>;
  readonly ipRunner?: (args: readonly string[]) => Promise<{ stdout: string; exitCode: number }>;
  readonly now?: () => number;
  readonly startProbing?: boolean;
  readonly probeIntervalMs?: number;
  readonly onActiveUplinkDown?: () => boolean | void | Promise<boolean | void>;
}

interface KernelIPv6DefaultRoute {
  readonly dev?: string;
  readonly gateway?: string;
  readonly metric: number;
  readonly protocol?: string;
}

function isIPv6Literal(host: string): boolean {
  // Node's isIP returns 6 for IPv6 addresses.
  return isIP(host) === 6;
}

export class LinuxUplinkFailoverIPv6 {
  readonly reservedMetric: number;
  readonly kernelProtocol: number;
  private readonly failureThreshold: number;
  private readonly failbackSuccessThreshold: number;
  private readonly failbackMinDwellMs: number;
  private observedActiveUplink: string | undefined;
  private activeSinceMs: number | undefined;
  private readonly states = new Map<string, IPv6UplinkMeasurement>();
  private measuredAt = 0;
  private inFlight: Promise<void> | undefined;
  private defaults: readonly KernelIPv6DefaultRoute[] = [];
  private blocker: string | undefined;
  private readonly now: () => number;
  private probeTimer: NodeJS.Timeout | undefined;
  private lastActiveReachable: boolean | undefined;

  constructor(private readonly options: LinuxUplinkFailoverIPv6Options) {
    if (options.uplinks.length < 2) {
      throw new RangeError('IPv6 uplink failover needs at least two uplinks to choose between');
    }
    if (new Set(options.uplinks).size !== options.uplinks.length) {
      throw new RangeError('IPv6 uplink failover interface names must be unique');
    }
    for (const name of options.uplinks) {
      if (!INTERFACE_NAME.test(name)) {
        throw new RangeError(`invalid uplink interface name '${name}'`);
      }
    }
    if (!isIPv6Literal(options.probeHost)) {
      throw new RangeError('IPv6 uplink failover probe host must be an IPv6 literal');
    }
    if (
      !Number.isInteger(options.probePort) ||
      options.probePort < 1 ||
      options.probePort > 65_535
    ) {
      throw new RangeError('IPv6 uplink failover probe port must be between 1 and 65535');
    }
    this.reservedMetric = options.reservedMetric ?? IPV6_UPLINK_RESERVED_METRIC;
    this.kernelProtocol = options.kernelProtocol ?? IPV6_UPLINK_KERNEL_PROTOCOL;
    if (
      !Number.isInteger(this.reservedMetric) ||
      this.reservedMetric < 1 ||
      this.reservedMetric > 1_000_000
    ) {
      throw new RangeError('IPv6 uplink failover reserved metric must be a positive integer');
    }
    if (
      !Number.isInteger(this.kernelProtocol) ||
      this.kernelProtocol < 1 ||
      this.kernelProtocol > 255
    ) {
      throw new RangeError('IPv6 uplink failover kernel protocol must be between 1 and 255');
    }
    this.failureThreshold = options.failureThreshold ?? IPV6_UPLINK_FAILURE_THRESHOLD;
    this.failbackSuccessThreshold =
      options.failback?.successThreshold ?? IPV6_UPLINK_FAILBACK_SUCCESS_THRESHOLD;
    this.failbackMinDwellMs = options.failback?.minDwellMs ?? IPV6_UPLINK_FAILBACK_MIN_DWELL_MS;
    if (
      options.failback &&
      (!Number.isInteger(this.failbackSuccessThreshold) ||
        this.failbackSuccessThreshold < 2 ||
        this.failbackSuccessThreshold > 10)
    ) {
      throw new RangeError('IPv6 failback successThreshold must be an integer between 2 and 10');
    }
    if (
      options.failback &&
      (!Number.isInteger(this.failbackMinDwellMs) ||
        this.failbackMinDwellMs < 0 ||
        this.failbackMinDwellMs > MAX_IPV6_UPLINK_FAILBACK_DWELL_MS)
    ) {
      throw new RangeError('IPv6 failback minDwellMs must be an integer between 0 and 86400000');
    }
    this.now = options.now ?? Date.now;
    for (const name of options.uplinks) {
      this.states.set(name, {
        interfaceName: name,
        reachable: undefined,
        consecutiveFailures: 0,
        consecutiveSuccesses: 0,
      });
    }
    if (options.startProbing) this.startProbing(options.probeIntervalMs);
  }

  get uplinks(): readonly string[] {
    return this.options.uplinks;
  }

  isUplink(interfaceName: string | undefined): boolean {
    return interfaceName !== undefined && this.states.has(interfaceName);
  }

  startProbing(intervalMs: number = IPV6_UPLINK_PROBE_INTERVAL_MS): void {
    if (this.probeTimer) return;
    if (!Number.isInteger(intervalMs) || intervalMs < 100 || intervalMs > 60_000) {
      throw new RangeError(
        'IPv6 uplink probe interval must be an integer between 100 and 60000 ms',
      );
    }
    this.probeTimer = setInterval(() => {
      void this.measureAndNotify().catch(() => undefined);
    }, intervalMs);
    this.probeTimer.unref?.();
  }

  stopProbing(): void {
    if (this.probeTimer) clearInterval(this.probeTimer);
    this.probeTimer = undefined;
  }

  private async measureAndNotify(): Promise<void> {
    if (!this.probeTimer) return;
    await this.measure();
    this.defaults = await this.readDefaults();
    this.updateActiveRoute(this.defaults);
    const active = this.observedActiveUplink;
    if (!active || !this.isUplink(active)) {
      this.lastActiveReachable = undefined;
      return;
    }
    const reachableNow = this.states.get(active)?.reachable;
    const wasReachable = this.lastActiveReachable;
    if (wasReachable !== true || reachableNow !== false) {
      this.lastActiveReachable = reachableNow;
      return;
    }
    const alternative = this.options.uplinks.find(
      (name) => name !== active && this.states.get(name)?.reachable === true,
    );
    if (!alternative) return;
    let delivered: boolean;
    try {
      delivered = (await this.options.onActiveUplinkDown?.()) !== false;
    } catch {
      delivered = false;
    }
    if (delivered) this.lastActiveReachable = false;
  }

  async measure(): Promise<void> {
    if (this.inFlight) return this.inFlight;
    this.inFlight = this.runMeasurement().finally(() => {
      this.inFlight = undefined;
    });
    return this.inFlight;
  }

  private async measureIfStale(): Promise<void> {
    if (this.now() - this.measuredAt >= IPV6_MEASUREMENT_TTL_MS) await this.measure();
  }

  private probeOne(name: string): Promise<TcpProbeResult> {
    if (this.options.probe) {
      return this.options.probe(name, this.options.probeHost, this.options.probePort);
    }
    return new LinuxTcpDestinationProbe({
      port: this.options.probePort,
      timeoutMs: this.options.probeTimeoutMs ?? IPV6_FAILOVER_PROBE_TIMEOUT_MS,
      interfaceName: name,
      ...(this.options.netns ? { netns: this.options.netns } : {}),
    }).probe(this.options.probeHost);
  }

  private async runMeasurement(): Promise<void> {
    const results = await Promise.all(
      this.options.uplinks.map(async (name) => [name, await this.probeOne(name)] as const),
    );
    const checkedAt = new Date(this.now()).toISOString();
    for (const [name, result] of results) {
      const previous = this.states.get(name)!;
      if (result.outcome === 'unavailable') {
        this.states.set(name, {
          ...previous,
          reachable: undefined,
          consecutiveSuccesses: 0,
          outcome: 'unavailable',
          checkedAt,
          ...(result.code ? { code: result.code } : {}),
        });
        continue;
      }
      const connected = result.outcome === 'connected';
      const pathWorks = connected || result.outcome === 'refused';
      const inconclusive = result.outcome === 'unreachable';
      const failures = pathWorks || inconclusive ? 0 : previous.consecutiveFailures + 1;
      const successes = connected ? previous.consecutiveSuccesses + 1 : 0;
      const reachable = pathWorks
        ? true
        : inconclusive
          ? previous.reachable
          : failures >= this.failureThreshold
            ? false
            : previous.reachable;
      this.states.set(name, {
        interfaceName: name,
        reachable,
        consecutiveFailures: failures,
        consecutiveSuccesses: successes,
        checkedAt,
        latencyMs: result.latencyMs,
        outcome: result.outcome,
        ...(result.code ? { code: result.code } : {}),
      });
    }
    this.measuredAt = this.now();
  }

  measurementFor(interfaceName: string): IPv6UplinkMeasurement | undefined {
    return this.states.get(interfaceName);
  }

  private async readDefaultsState(): Promise<{
    readonly ok: boolean;
    readonly routes: readonly KernelIPv6DefaultRoute[];
    readonly error?: string;
  }> {
    const args = [
      ...(this.options.netns ? ['-n', this.options.netns] : []),
      '-j',
      '-6',
      'route',
      'show',
      'table',
      'main',
      'default',
    ];
    let exitCode = 0;
    let stderr = '';
    let stdout: string;
    if (this.options.ipRunner) {
      try {
        ({ stdout, exitCode } = await this.options.ipRunner(args));
      } catch (error) {
        return {
          ok: false,
          routes: [],
          error: error instanceof Error ? error.message : 'ip route show failed',
        };
      }
    } else {
      try {
        const result = await execFileAsync('ip', args, {
          timeout: 5_000,
          maxBuffer: 1024 * 1024,
        });
        stdout = result.stdout;
        stderr = result.stderr;
      } catch (error) {
        const failure = error as { stdout?: string; stderr?: string; message?: string };
        stdout = failure.stdout ?? '';
        stderr = failure.stderr ?? failure.message ?? 'ip route show failed';
        exitCode = 1;
      }
    }
    if (exitCode !== 0) {
      return {
        ok: false,
        routes: [],
        error: stderr.trim() || `ip route show exited ${String(exitCode)}`,
      };
    }
    try {
      const parsed: unknown = JSON.parse(stdout || '[]');
      if (!Array.isArray(parsed)) {
        return { ok: false, routes: [], error: 'unexpected ip route show JSON shape' };
      }
      return {
        ok: true,
        routes: (parsed as Record<string, unknown>[]).map((entry) => ({
          ...(typeof entry['dev'] === 'string' ? { dev: entry['dev'] } : {}),
          ...(typeof entry['gateway'] === 'string' ? { gateway: entry['gateway'] } : {}),
          metric: typeof entry['metric'] === 'number' ? entry['metric'] : 0,
          ...(entry['protocol'] !== undefined ? { protocol: String(entry['protocol']) } : {}),
        })),
      };
    } catch (error) {
      return {
        ok: false,
        routes: [],
        error: `invalid ip route show JSON: ${error instanceof Error ? error.message : 'parse error'}`,
      };
    }
  }

  private async readDefaults(): Promise<readonly KernelIPv6DefaultRoute[]> {
    return (await this.readDefaultsState()).routes;
  }

  private isOwned(route: KernelIPv6DefaultRoute): boolean {
    return route.protocol === String(this.kernelProtocol) && route.metric === this.reservedMetric;
  }

  private preferred(
    defaults: readonly KernelIPv6DefaultRoute[],
  ): KernelIPv6DefaultRoute | undefined {
    return [...defaults].sort((a, b) => a.metric - b.metric)[0];
  }

  private gatewayOf(
    defaults: readonly KernelIPv6DefaultRoute[],
    uplink: string,
  ): string | undefined {
    return [...defaults]
      .filter((route) => route.dev === uplink && route.gateway !== undefined)
      .sort((a, b) => Number(this.isOwned(a)) - Number(this.isOwned(b)) || a.metric - b.metric)[0]
      ?.gateway;
  }

  private updateActiveRoute(defaults: readonly KernelIPv6DefaultRoute[]): void {
    const active = this.preferred(defaults)?.dev;
    if (active === this.observedActiveUplink) return;
    this.observedActiveUplink = active;
    this.activeSinceMs = active ? this.now() : undefined;
  }

  private failbackReadiness(): IPv6UplinkFailbackStatus | undefined {
    if (!this.options.failback) return undefined;
    const preferredUplink = this.options.uplinks[0]!;
    const activeUplink = this.activeUplink();
    const measurement = this.states.get(preferredUplink);
    const owned = this.defaults.find((route) => this.isOwned(route));
    const elapsed =
      this.activeSinceMs === undefined ? 0 : Math.max(0, this.now() - this.activeSinceMs);
    const remainingDwellMs = Math.max(0, this.failbackMinDwellMs - elapsed);
    let reason = 'ready to return to the preferred uplink';
    let eligible = true;
    if (this.blocker) {
      eligible = false;
      reason = this.blocker;
    } else if (!owned || !activeUplink || owned.dev !== activeUplink) {
      eligible = false;
      reason = 'the active default route is not an IRP-owned route';
    } else if (activeUplink === preferredUplink) {
      eligible = false;
      reason = 'the preferred uplink is already active';
    } else if (
      measurement?.reachable !== true ||
      this.now() - this.measuredAt >= IPV6_MEASUREMENT_TTL_MS
    ) {
      eligible = false;
      reason = 'the preferred uplink has not passed a fresh reachability probe';
    } else if ((measurement.consecutiveSuccesses ?? 0) < this.failbackSuccessThreshold) {
      eligible = false;
      reason = `waiting for ${this.failbackSuccessThreshold} consecutive successful probes`;
    } else if (remainingDwellMs > 0) {
      eligible = false;
      reason = `waiting for the ${this.failbackMinDwellMs} ms active-route dwell period`;
    }
    return {
      enabled: true,
      preferredUplink,
      ...(activeUplink ? { activeUplink } : {}),
      eligible,
      consecutiveSuccesses: measurement?.consecutiveSuccesses ?? 0,
      successThreshold: this.failbackSuccessThreshold,
      minDwellMs: this.failbackMinDwellMs,
      remainingDwellMs,
      reason,
    };
  }

  failbackTarget(): string | undefined {
    const state = this.failbackReadiness();
    return state?.eligible ? state.preferredUplink : undefined;
  }

  routeIdFor(uplink: string): string {
    return `ipv6-uplink-default:${String(this.options.uplinks.indexOf(uplink)).padStart(2, '0')}:${uplink}`;
  }

  excludesFromGeneralDiscovery = (route: DiscoveredRoute): boolean =>
    route.prefix === 0 &&
    route.family === 'ipv6' &&
    route.table?.id === 'main' &&
    route.interfaceName !== undefined &&
    this.isUplink(route.interfaceName);

  readonly routeProvider: RouteDiscoveryProvider = {
    id: 'linux-uplink-failover-ipv6',
    discoverRoutes: async (): Promise<DiscoveredRoute[]> => {
      await this.measureIfStale();
      const defaults = await this.readDefaults();
      this.defaults = defaults;
      this.updateActiveRoute(defaults);
      this.assess(defaults);
      if (this.blocker) return [];
      const checkedAt = new Date(this.now()).toISOString();
      const routes: DiscoveredRoute[] = [];
      for (const uplink of this.options.uplinks) {
        const gateway = this.gatewayOf(defaults, uplink);
        const measurement = this.states.get(uplink);
        if (!gateway || measurement?.reachable === undefined) continue;
        const down = measurement.reachable === false;
        routes.push({
          id: this.routeIdFor(uplink),
          destination: 'default',
          prefix: 0,
          gateway,
          interfaceName: uplink,
          protocol: 'static',
          metric: this.reservedMetric,
          table: { id: 'main', kind: 'main', name: 'main' },
          family: 'ipv6',
          scope: 'global',
          state: 'active',
          priority: 0,
          capabilities: ['ipv6'],
          health: down
            ? { score: 0, status: 'unhealthy', checkedAt }
            : { score: 100, status: 'healthy', checkedAt },
          metadata: {
            pathType: 'direct',
            rawTable: 'main',
            kernelProtocol: String(this.kernelProtocol),
            uplinkFailoverIPv6: true,
          },
        });
      }
      return routes;
    },
    currentRouteId: async (destination: RoutingDestination): Promise<string | undefined> => {
      if (!this.isIPv6DefaultDestination(destination)) return undefined;
      const active = this.preferred(this.defaults)?.dev;
      return active && this.isUplink(active) ? this.routeIdFor(active) : undefined;
    },
  };

  readonly failbackPolicyProvider: RoutingPolicyProvider = {
    evaluate: ({ destination, route, manualOverride }) => {
      const overrideIsActive =
        manualOverride !== undefined &&
        manualOverride.mode !== 'clear' &&
        (manualOverride.expiresAt === undefined ||
          Date.parse(manualOverride.expiresAt) > this.now());
      if (overrideIsActive) return { allowed: true };
      const preferred = this.failbackTarget();
      if (
        !preferred ||
        !this.isIPv6DefaultDestination(destination) ||
        route.metadata.uplinkFailoverIPv6 !== true
      ) {
        return { allowed: true };
      }
      if (route.interfaceName === preferred) {
        return {
          allowed: true,
          reason: 'preferred IPv6 uplink recovered and passed failback stability gates',
        };
      }
      return {
        allowed: false,
        reason: `controlled IPv6 failback: ${preferred} passed ${this.failbackSuccessThreshold} consecutive probes`,
      };
    },
  };

  private isIPv6DefaultDestination(destination: RoutingDestination): boolean {
    return (
      (destination.kind === 'default' && destination.family === 'ipv6') ||
      (destination.kind === 'cidr' && destination.value === '::/0')
    );
  }

  activeUplink(): string | undefined {
    const dev = this.preferred(this.defaults)?.dev;
    return dev && this.isUplink(dev) ? dev : undefined;
  }

  async refreshRoutes(): Promise<void> {
    this.defaults = await this.readDefaults();
    this.updateActiveRoute(this.defaults);
    this.assess(this.defaults);
  }

  private assess(defaults: readonly KernelIPv6DefaultRoute[]): void {
    const foreign = defaults.filter(
      (route) => !this.isOwned(route) && route.metric <= this.reservedMetric,
    );
    this.blocker = foreign.length
      ? `an IPv6 default route that IRP did not install exists at metric ${String(
          foreign[0]!.metric,
        )} (via ${foreign[0]!.dev ?? 'unknown'}); the reserved metric ${String(
          this.reservedMetric,
        )} is not free`
      : undefined;
  }

  status(): IPv6UplinkFailoverStatus {
    const owned = this.defaults.find((route) => this.isOwned(route));
    const active = this.activeUplink();
    const failback = this.failbackReadiness();
    return {
      configured: true,
      uplinks: this.options.uplinks.map((name) => {
        const gateway = this.gatewayOf(this.defaults, name);
        return { ...this.states.get(name)!, ...(gateway ? { gateway } : {}) };
      }),
      ...(active ? { activeUplink: active } : {}),
      ...(owned?.dev
        ? {
            owned: {
              interfaceName: owned.dev,
              ...(owned.gateway ? { gateway: owned.gateway } : {}),
              metric: owned.metric,
            },
          }
        : {}),
      ...(this.blocker ? { blocker: this.blocker } : {}),
      reservedMetric: this.reservedMetric,
      kernelProtocol: this.kernelProtocol,
      ...(failback ? { failback } : {}),
    };
  }

  readonly observationProvider: ObservationProvider = {
    id: 'linux-uplink-egress-ipv6',
    collect: async (context: RuntimeContext): Promise<ObservationProviderResult> => {
      await this.measure();
      await this.refreshRoutes();
      const collectedAt = new Date().toISOString();
      const active = this.activeUplink();
      const state = active ? this.states.get(active) : undefined;
      const observations: {
        id: string;
        schemaVersion: number;
        createdAt: string;
        correlationId: string;
        source: string;
        metadata: Record<string, unknown>;
        category: 'connectivity';
        metric: string;
        value: boolean;
        timestamp: string;
        freshnessMs: number;
        confidence: number;
        severity: 'info' | 'warning' | 'critical';
        status: 'healthy' | 'degraded' | 'failed';
      }[] = [];
      if (active && state?.reachable !== undefined) {
        const reachable = state.reachable;
        observations.push({
          id: `linux-uplink-egress-ipv6-${context.correlationId}`,
          schemaVersion: 1,
          createdAt: collectedAt,
          correlationId: context.correlationId,
          source: 'linux-uplink-egress-ipv6',
          metadata: {
            uplink: active,
            egressTarget: `${this.options.probeHost}:${String(this.options.probePort)}`,
            ...(reachable ? {} : { destination: '::/0' }),
          },
          category: 'connectivity',
          metric: 'destination_egress_reachable_ipv6',
          value: reachable,
          timestamp: collectedAt,
          freshnessMs: 0,
          confidence: 0.95,
          severity: reachable ? 'info' : 'critical',
          status: reachable ? 'healthy' : 'failed',
        });
      }
      if (this.failbackTarget() !== undefined) {
        observations.push({
          id: `linux-uplink-failback-ipv6-${context.correlationId}`,
          schemaVersion: 1,
          createdAt: collectedAt,
          correlationId: context.correlationId,
          source: 'linux-uplink-failback-ipv6',
          metadata: {
            destination: '::/0',
            ...(active ? { activeUplink: active } : {}),
            preferredUplink: this.options.uplinks[0]!,
          },
          category: 'connectivity',
          metric: 'uplink_failback_available_ipv6',
          value: true,
          timestamp: collectedAt,
          freshnessMs: 0,
          confidence: 0.95,
          severity: 'info',
          status: 'healthy',
        });
      }
      return { providerId: 'linux-uplink-egress-ipv6', collectedAt, errors: [], observations };
    },
  };

  /**
   * Destination verification for a change of the IPv6 default route. Two facts must hold
   * together:
   *
   *  1. the kernel's own route decision for the probe target leaves through the intended
   *     uplink (an unbound lookup, so policy rules and competing routes count), and
   *  2. ordinary, unbound traffic to the probe target then actually arrives.
   *
   * A probe bound to one interface proves only that the uplink path is healthy; it can succeed
   * while the changed default route still cannot carry ordinary traffic, which would verify a
   * change the host cannot use.
   */
  readonly verifyDefaultRoute = async (
    destination: RoutingDestination,
  ): Promise<CanonicalDestinationOutcome | undefined> => {
    if (!this.isIPv6DefaultDestination(destination)) return undefined;
    const discovery = await this.readDefaultsState();
    if (!discovery.ok) {
      return {
        status: 'unknown',
        reason: `could not read IPv6 default routes: ${discovery.error ?? 'unknown error'}`,
      };
    }
    this.defaults = discovery.routes;
    this.updateActiveRoute(this.defaults);
    const active = this.activeUplink();
    if (!active) {
      return {
        status: 'failed',
        reason: 'no managed IPv6 uplink has an active default route',
      };
    }
    const routeDev = await this.routeDecisionFor(this.options.probeHost);
    if (routeDev === undefined) {
      return {
        status: 'failed',
        reason:
          'ordinary routing has no usable route to the probe target; the IPv6 default-route change is not carrying traffic',
      };
    }
    if (routeDev !== active) {
      return {
        status: 'failed',
        reason: `the kernel routes the probe target through ${routeDev}, not the active IPv6 uplink ${active}`,
      };
    }
    const result = await this.verifyProbe(this.options.probeHost, this.options.probePort);
    const reachable = result.outcome === 'connected' || result.outcome === 'refused';
    return {
      status: reachable ? 'reachable' : result.outcome === 'unavailable' ? 'unknown' : 'failed',
      latencyMs: result.latencyMs,
      reason: reachable
        ? `IPv6 default route via ${active} reaches the probe target`
        : `unbound probe via the ${active} IPv6 default route ${result.outcome}${result.code ? ` (${result.code})` : ''}`,
    };
  };

  /** The interface the kernel would use for the host from ordinary routing, or undefined. */
  private async routeDecisionFor(host: string): Promise<string | undefined> {
    const args = [
      ...(this.options.netns ? ['-n', this.options.netns] : []),
      '-j',
      '-6',
      'route',
      'get',
      host,
    ];
    let stdout: string;
    let exitCode = 0;
    if (this.options.ipRunner) {
      try {
        ({ stdout, exitCode } = await this.options.ipRunner(args));
      } catch {
        return undefined;
      }
    } else {
      try {
        ({ stdout } = await execFileAsync('ip', args, { timeout: 5_000, maxBuffer: 1024 * 1024 }));
      } catch {
        return undefined;
      }
    }
    if (exitCode !== 0) return undefined;
    try {
      const parsed: unknown = JSON.parse(stdout || '[]');
      if (!Array.isArray(parsed)) return undefined;
      const dev = (parsed[0] as Record<string, unknown> | undefined)?.['dev'];
      return typeof dev === 'string' ? dev : undefined;
    } catch {
      return undefined;
    }
  }

  private verifyProbe(host: string, port: number): Promise<TcpProbeResult> {
    if (this.options.verificationProbe) return this.options.verificationProbe(host, port);
    return new LinuxTcpDestinationProbe({
      port,
      timeoutMs: this.options.probeTimeoutMs ?? IPV6_FAILOVER_PROBE_TIMEOUT_MS,
      ...(this.options.netns ? { netns: this.options.netns } : {}),
    }).probe(host);
  }
}
