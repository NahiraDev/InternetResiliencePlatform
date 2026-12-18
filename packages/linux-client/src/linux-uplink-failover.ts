/**
 * Local uplink failover for a Linux host with several existing uplinks.
 *
 * This is not a decision engine and not a second control plane. It supplies the three inputs the
 * canonical pipeline needs to move the host's IPv4 default route from a dead uplink to a working
 * one, and nothing else:
 *
 *  1. measurement  - an interface-bound TCP probe per uplink, so each uplink is judged on its own
 *                    path whatever the default route currently is;
 *  2. candidates   - one default-route candidate per uplink at a single reserved metric, tagged
 *                    with a kernel protocol so IRP's own route is recognisable and a foreign one is
 *                    never replaced;
 *  3. observation  - `destination_egress_reachable` for the uplink the host is using now.
 *
 * Everything that changes the host goes through ResilienceRuntime, PrivilegedMutationBoundary, the
 * routing engine and LinuxRouteExecutor (journal, rollback, verification, restart recovery).
 *
 * Scope is deliberately narrow: IPv4, the main table and one IRP-owned default route. Optional
 * failback is explicitly configured, requires repeated healthy probes and a minimum dwell time,
 * and is still executed only by ResilienceRuntime.
 */
import { execFile } from 'node:child_process';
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

/** Metric IRP reserves for the one default route it owns. Lower than any ordinary uplink metric. */
export const DEFAULT_UPLINK_RESERVED_METRIC = 10;
/** Kernel routing protocol number (`proto 250`) that marks a route as installed by IRP. */
export const DEFAULT_UPLINK_KERNEL_PROTOCOL = 250;
/** Consecutive failed probes before an uplink is treated as down. */
export const DEFAULT_UPLINK_FAILURE_THRESHOLD = 2;
export const DEFAULT_UPLINK_FAILBACK_SUCCESS_THRESHOLD = 3;
export const DEFAULT_UPLINK_FAILBACK_MIN_DWELL_MS = 120_000;
const MAX_UPLINK_FAILBACK_DWELL_MS = 86_400_000;
/** A measurement newer than this is reused instead of probing again. */
const MEASUREMENT_TTL_MS = 5_000;
/** Default cadence of the dedicated bound-probe loop (see `startProbing`). */
export const DEFAULT_UPLINK_PROBE_INTERVAL_MS = 1_000;
/**
 * Failover probes must finish inside one probe interval so a 1 s loop never stacks probes. This is
 * scoped to the failover probe; general destination verification keeps its own longer default.
 */
export const DEFAULT_FAILOVER_PROBE_TIMEOUT_MS = 900;

export interface UplinkMeasurement {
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

export interface LinuxUplinkFailbackOptions {
  readonly successThreshold?: number;
  readonly minDwellMs?: number;
}

export interface UplinkFailbackStatus {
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

export interface UplinkFailoverStatus {
  readonly configured: true;
  readonly uplinks: readonly (UplinkMeasurement & { readonly gateway?: string })[];
  /** The uplink the kernel is using for the default route now. */
  readonly activeUplink?: string;
  /** The default route IRP owns, if it has installed one. */
  readonly owned?: {
    readonly interfaceName: string;
    readonly gateway?: string;
    readonly metric: number;
  };
  /** Why IRP will not manage the default route, when it will not. */
  readonly blocker?: string;
  readonly reservedMetric: number;
  readonly kernelProtocol: number;
  readonly failback?: UplinkFailbackStatus;
}

export interface LinuxUplinkFailoverOptions {
  /** Interface names in order of preference; the order only breaks ties between working uplinks. */
  readonly uplinks: readonly string[];
  /** IPv4 literal of the reachability target, reached through each uplink in turn. */
  readonly probeHost: string;
  readonly probePort: number;
  readonly probeTimeoutMs?: number;
  readonly reservedMetric?: number;
  readonly kernelProtocol?: number;
  readonly failureThreshold?: number;
  /** Omit to keep the current no-automatic-failback behaviour. */
  readonly failback?: LinuxUplinkFailbackOptions;
  readonly netns?: string;
  /** Injected for tests; defaults to the real interface-bound probe. */
  readonly probe?: (interfaceName: string, host: string, port: number) => Promise<TcpProbeResult>;
  /**
   * Injected for tests; defaults to an unbound destination probe. Verification of a changed
   * default route probes through ordinary routing, never through a path bound to one uplink.
   */
  readonly verificationProbe?: (host: string, port: number) => Promise<TcpProbeResult>;
  /** Injected for tests; defaults to `ip`. */
  readonly ipRunner?: (args: readonly string[]) => Promise<{ stdout: string; exitCode: number }>;
  readonly now?: () => number;
  /**
   * Start the dedicated probe loop at construction (hosts with a scheduler do this and
   * pass `onActiveUplinkDown`); left off by default so constructing the measurement in
   * tests never spawns background probes.
   */
  readonly startProbing?: boolean;
  /** Probe-loop cadence; defaults to {@link DEFAULT_UPLINK_PROBE_INTERVAL_MS}. */
  readonly probeIntervalMs?: number;
  /**
   * Called when the active uplink transitions reachable → down while another uplink is
   * currently reachable. Hosts use it to wake the canonical scheduler immediately; the
   * failover itself still happens only through a runtime cycle (no second executor).
   * May return/resolve a boolean: `false` means the wake was not delivered (e.g. no
   * scheduler yet) and the transition stays pending so it re-fires on a later tick
   * instead of being silently consumed. Boolean-less callbacks count as delivered.
   */
  readonly onActiveUplinkDown?: () => boolean | void | Promise<boolean | void>;
}

interface KernelDefaultRoute {
  readonly dev?: string;
  readonly gateway?: string;
  readonly metric: number;
  readonly protocol?: string;
}

const IPV4_LITERAL = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const INTERFACE_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,14}$/;

export class LinuxUplinkFailover {
  readonly reservedMetric: number;
  readonly kernelProtocol: number;
  private readonly failureThreshold: number;
  private readonly failbackSuccessThreshold: number;
  private readonly failbackMinDwellMs: number;
  private observedActiveUplink: string | undefined;
  private activeSinceMs: number | undefined;
  private readonly states = new Map<string, UplinkMeasurement>();
  private measuredAt = 0;
  private inFlight: Promise<void> | undefined;
  private defaults: readonly KernelDefaultRoute[] = [];
  private blocker: string | undefined;
  private readonly now: () => number;
  private probeTimer: NodeJS.Timeout | undefined;
  private lastActiveReachable: boolean | undefined;

  constructor(private readonly options: LinuxUplinkFailoverOptions) {
    if (options.uplinks.length < 2) {
      throw new RangeError('uplink failover needs at least two uplinks to choose between');
    }
    if (new Set(options.uplinks).size !== options.uplinks.length) {
      throw new RangeError('uplink failover interface names must be unique');
    }
    for (const name of options.uplinks) {
      if (!INTERFACE_NAME.test(name))
        throw new RangeError(`invalid uplink interface name '${name}'`);
    }
    if (!IPV4_LITERAL.test(options.probeHost)) {
      throw new RangeError('uplink failover probe host must be an IPv4 literal');
    }
    if (
      !Number.isInteger(options.probePort) ||
      options.probePort < 1 ||
      options.probePort > 65_535
    ) {
      throw new RangeError('uplink failover probe port must be between 1 and 65535');
    }
    this.reservedMetric = options.reservedMetric ?? DEFAULT_UPLINK_RESERVED_METRIC;
    this.kernelProtocol = options.kernelProtocol ?? DEFAULT_UPLINK_KERNEL_PROTOCOL;
    if (
      !Number.isInteger(this.reservedMetric) ||
      this.reservedMetric < 1 ||
      this.reservedMetric > 1_000_000
    ) {
      throw new RangeError('uplink failover reserved metric must be a positive integer');
    }
    if (
      !Number.isInteger(this.kernelProtocol) ||
      this.kernelProtocol < 1 ||
      this.kernelProtocol > 255
    ) {
      throw new RangeError('uplink failover kernel protocol must be between 1 and 255');
    }
    this.failureThreshold = options.failureThreshold ?? DEFAULT_UPLINK_FAILURE_THRESHOLD;
    this.failbackSuccessThreshold =
      options.failback?.successThreshold ?? DEFAULT_UPLINK_FAILBACK_SUCCESS_THRESHOLD;
    this.failbackMinDwellMs = options.failback?.minDwellMs ?? DEFAULT_UPLINK_FAILBACK_MIN_DWELL_MS;
    if (
      options.failback &&
      (!Number.isInteger(this.failbackSuccessThreshold) ||
        this.failbackSuccessThreshold < 2 ||
        this.failbackSuccessThreshold > 10)
    ) {
      throw new RangeError('failback successThreshold must be an integer between 2 and 10');
    }
    if (
      options.failback &&
      (!Number.isInteger(this.failbackMinDwellMs) ||
        this.failbackMinDwellMs < 0 ||
        this.failbackMinDwellMs > MAX_UPLINK_FAILBACK_DWELL_MS)
    ) {
      throw new RangeError('failback minDwellMs must be an integer between 0 and 86400000');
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

  /**
   * Starts the dedicated interface-bound probe loop. The 30 s general scheduler is too
   * coarse for time-critical uplink loss (2 failed cycles ≈ 65 s worst case), so the
   * failover owner probes on its own bounded cadence and wakes the canonical scheduler
   * via `onActiveUplinkDown` when the active uplink actually transitions to down with a
   * reachable alternative. Probing only measures; it never changes routes itself.
   */
  startProbing(intervalMs: number = DEFAULT_UPLINK_PROBE_INTERVAL_MS): void {
    if (this.probeTimer) return;
    if (!Number.isInteger(intervalMs) || intervalMs < 100 || intervalMs > 60_000) {
      throw new RangeError('uplink probe interval must be an integer between 100 and 60000 ms');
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
    if (!this.probeTimer) return; // stopped while a measurement was in flight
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
    if (!alternative) return; // nothing to fail over to; stay pending if it appears
    // Consume the transition only once the wake is actually delivered. A dropped wake
    // (no scheduler yet, callback failure) leaves the transition pending so the next
    // tick re-fires it instead of silently degrading to the 30 s scheduler cadence.
    let delivered: boolean;
    try {
      delivered = (await this.options.onActiveUplinkDown?.()) !== false;
    } catch {
      delivered = false;
    }
    if (delivered) this.lastActiveReachable = false;
  }

  /** Probes every uplink on its own path and updates the debounced reachability state. */
  async measure(): Promise<void> {
    if (this.inFlight) return this.inFlight;
    this.inFlight = this.runMeasurement().finally(() => {
      this.inFlight = undefined;
    });
    return this.inFlight;
  }

  private async measureIfStale(): Promise<void> {
    if (this.now() - this.measuredAt >= MEASUREMENT_TTL_MS) await this.measure();
  }

  private probeOne(name: string): Promise<TcpProbeResult> {
    if (this.options.probe)
      return this.options.probe(name, this.options.probeHost, this.options.probePort);
    return new LinuxTcpDestinationProbe({
      port: this.options.probePort,
      timeoutMs: this.options.probeTimeoutMs ?? DEFAULT_FAILOVER_PROBE_TIMEOUT_MS,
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
      // A probe that could not run says nothing about the uplink; keep what is known.
      if (result.outcome === 'unavailable') {
        // An unavailable probe invalidates stale reachability; it is not evidence that the path is healthy.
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
      // A refused connection (RST from the far end) proves the path works: something
      // answered. It is destination-level evidence, though: it resets the failure
      // debounce (the path is alive) but does not count as a consecutive success the way
      // a real connection does. Kernel no-route/no-device errors are inconclusive for
      // this uplink — the current table may simply not reach the target through it —
      // and must never count toward a down transition. Only timeouts and other hard
      // errors count as failures, so a dead probe endpoint alone cannot flap the route
      // onto refusals forever re-proving the path.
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

  measurementFor(interfaceName: string): UplinkMeasurement | undefined {
    return this.states.get(interfaceName);
  }

  private async readDefaults(): Promise<readonly KernelDefaultRoute[]> {
    const args = [
      ...(this.options.netns ? ['-n', this.options.netns] : []),
      '-j',
      '-4',
      'route',
      'show',
      'table',
      'main',
      'default',
    ];
    let stdout = '';
    let exitCode = 0;
    if (this.options.ipRunner) {
      ({ stdout, exitCode } = await this.options.ipRunner(args));
    } else {
      try {
        ({ stdout } = await execFileAsync('ip', args, { timeout: 5_000, maxBuffer: 1024 * 1024 }));
      } catch {
        exitCode = 1;
      }
    }
    if (exitCode !== 0) return [];
    try {
      const parsed: unknown = JSON.parse(stdout || '[]');
      if (!Array.isArray(parsed)) return [];
      return (parsed as Record<string, unknown>[]).map((entry) => ({
        ...(typeof entry['dev'] === 'string' ? { dev: entry['dev'] } : {}),
        ...(typeof entry['gateway'] === 'string' ? { gateway: entry['gateway'] } : {}),
        metric: typeof entry['metric'] === 'number' ? entry['metric'] : 0,
        ...(entry['protocol'] !== undefined ? { protocol: String(entry['protocol']) } : {}),
      }));
    } catch {
      return [];
    }
  }

  private isOwned(route: KernelDefaultRoute): boolean {
    return route.protocol === String(this.kernelProtocol) && route.metric === this.reservedMetric;
  }

  /** The kernel's preferred default route: the lowest metric wins. */
  private preferred(defaults: readonly KernelDefaultRoute[]): KernelDefaultRoute | undefined {
    return [...defaults].sort((a, b) => a.metric - b.metric)[0];
  }

  private gatewayOf(defaults: readonly KernelDefaultRoute[], uplink: string): string | undefined {
    return [...defaults]
      .filter((route) => route.dev === uplink && route.gateway !== undefined)
      .sort((a, b) => Number(this.isOwned(a)) - Number(this.isOwned(b)) || a.metric - b.metric)[0]
      ?.gateway;
  }

  /** Track when the kernel's active default route changes; restarts start a fresh dwell window. */
  private updateActiveRoute(defaults: readonly KernelDefaultRoute[]): void {
    const active = this.preferred(defaults)?.dev;
    if (active === this.observedActiveUplink) return;
    this.observedActiveUplink = active;
    this.activeSinceMs = active ? this.now() : undefined;
  }

  private failbackReadiness(): UplinkFailbackStatus | undefined {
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
    } else if (measurement?.reachable !== true) {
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

  private failbackTarget(): string | undefined {
    const state = this.failbackReadiness();
    return state?.eligible ? state.preferredUplink : undefined;
  }

  /** Candidate id for an uplink; the zero-padded rank makes the configured order the tie-break. */
  routeIdFor(uplink: string): string {
    return `uplink-default:${String(this.options.uplinks.indexOf(uplink)).padStart(2, '0')}:${uplink}`;
  }

  /**
   * True for a default route the failover reports itself, so the general route provider does not
   * offer the same route a second time under a random id.
   */
  excludesFromGeneralDiscovery = (route: DiscoveredRoute): boolean =>
    route.prefix === 0 &&
    route.family === 'ipv4' &&
    route.table?.id === 'main' &&
    route.interfaceName !== undefined &&
    this.isUplink(route.interfaceName);

  /** Route discovery provider for the uplink candidates. Registered with the routing engine. */
  readonly routeProvider: RouteDiscoveryProvider = {
    id: 'linux-uplink-failover',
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
        // Unknown reachability is not a healthy candidate; wait for a conclusive bound probe.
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
          family: 'ipv4',
          scope: 'global',
          state: 'active',
          priority: 0,
          capabilities: ['ipv4'],
          health: down
            ? { score: 0, status: 'unhealthy', checkedAt }
            : { score: 100, status: 'healthy', checkedAt },
          metadata: {
            pathType: 'direct',
            rawTable: 'main',
            kernelProtocol: String(this.kernelProtocol),
            uplinkFailover: true,
          },
        });
      }
      return routes;
    },
    currentRouteId: async (destination: RoutingDestination): Promise<string | undefined> => {
      if (!this.isDefaultDestination(destination)) return undefined;
      const active = this.preferred(this.defaults)?.dev;
      return active && this.isUplink(active) ? this.routeIdFor(active) : undefined;
    },
  };

  /**
   * Once the preferred uplink is stably healthy, reject only the other IRP-owned uplink
   * candidates. The existing RoutingEngine then chooses the preferred path; ResilienceRuntime
   * remains the only route mutation authority.
   */
  readonly failbackPolicyProvider: RoutingPolicyProvider = {
    evaluate: ({ destination, route, manualOverride }) => {
      const overrideIsActive =
        manualOverride !== undefined &&
        manualOverride.mode !== 'clear' &&
        (manualOverride.expiresAt === undefined ||
          Date.parse(manualOverride.expiresAt) > this.now());
      // An active operator override wins; failback must never silently countermand it.
      if (overrideIsActive) return { allowed: true };
      const preferred = this.failbackTarget();
      if (
        !preferred ||
        !this.isDefaultDestination(destination) ||
        route.metadata.uplinkFailover !== true
      ) {
        return { allowed: true };
      }
      if (route.interfaceName === preferred) {
        return {
          allowed: true,
          reason: 'preferred uplink recovered and passed failback stability gates',
        };
      }
      return {
        allowed: false,
        reason: `controlled failback: ${preferred} passed ${this.failbackSuccessThreshold} consecutive probes`,
      };
    },
  };

  private isDefaultDestination(destination: RoutingDestination): boolean {
    return (
      destination.kind === 'default' ||
      (destination.kind === 'cidr' && destination.value === '0.0.0.0/0')
    );
  }

  /** The uplink carrying the default route now, from the last route read. */
  activeUplink(): string | undefined {
    const dev = this.preferred(this.defaults)?.dev;
    return dev && this.isUplink(dev) ? dev : undefined;
  }

  async refreshRoutes(): Promise<void> {
    this.defaults = await this.readDefaults();
    this.updateActiveRoute(this.defaults);
    this.assess(this.defaults);
  }

  /**
   * IRP only manages the default route when it can win and lose it cleanly: a foreign route at or
   * below the reserved metric would make the owned route either ineffective or a hijack.
   */
  private assess(defaults: readonly KernelDefaultRoute[]): void {
    const foreign = defaults.filter(
      (route) => !this.isOwned(route) && route.metric <= this.reservedMetric,
    );
    this.blocker = foreign.length
      ? `a default route that IRP did not install exists at metric ${String(foreign[0]!.metric)} (via ${foreign[0]!.dev ?? 'unknown'}); the reserved metric ${String(this.reservedMetric)} is not free`
      : undefined;
  }

  status(): UplinkFailoverStatus {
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

  /** Observation provider for the runtime: reports whether the uplink in use still reaches out. */
  readonly observationProvider: ObservationProvider = {
    id: 'linux-uplink-egress',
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
          id: `linux-uplink-egress-${context.correlationId}`,
          schemaVersion: 1,
          createdAt: collectedAt,
          correlationId: context.correlationId,
          source: 'linux-uplink-egress',
          // This destination requests a route change only when the active uplink is down.
          metadata: {
            uplink: active,
            egressTarget: `${this.options.probeHost}:${String(this.options.probePort)}`,
            ...(reachable ? {} : { destination: '0.0.0.0/0' }),
          },
          category: 'connectivity',
          metric: 'destination_egress_reachable',
          value: reachable,
          timestamp: collectedAt,
          freshnessMs: 0,
          confidence: 0.95,
          severity: reachable ? 'info' : 'critical',
          status: reachable ? 'healthy' : 'failed',
        });
      }
      // A positive signal asks the canonical decision provider to evaluate the preferred path.
      // It is emitted only after the consecutive-probe and active-route dwell gates pass.
      if (this.failbackTarget() !== undefined) {
        observations.push({
          id: `linux-uplink-failback-${context.correlationId}`,
          schemaVersion: 1,
          createdAt: collectedAt,
          correlationId: context.correlationId,
          source: 'linux-uplink-failback',
          metadata: {
            destination: '0.0.0.0/0',
            ...(active ? { activeUplink: active } : {}),
            preferredUplink: this.options.uplinks[0]!,
          },
          category: 'connectivity',
          metric: 'uplink_failback_available',
          value: true,
          timestamp: collectedAt,
          freshnessMs: 0,
          confidence: 0.95,
          severity: 'info',
          status: 'healthy',
        });
      }
      return { providerId: 'linux-uplink-egress', collectedAt, errors: [], observations };
    },
  };

  /**
   * Destination verification for a change of the default route. Two facts must hold together:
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
    if (!this.isDefaultDestination(destination)) return undefined;
    this.defaults = await this.readDefaults();
    this.updateActiveRoute(this.defaults);
    const active = this.activeUplink();
    if (!active) {
      return {
        status: 'failed',
        reason: 'no managed IPv4 uplink has an active default route',
      };
    }
    const routeDev = await this.routeDecisionFor(this.options.probeHost);
    if (routeDev === undefined) {
      return {
        status: 'failed',
        reason:
          'ordinary routing has no usable route to the probe target; the default-route change is not carrying traffic',
      };
    }
    if (routeDev !== active) {
      return {
        status: 'failed',
        reason: `the kernel routes the probe target through ${routeDev}, not the active uplink ${active}`,
      };
    }
    const result = await this.verifyProbe(this.options.probeHost, this.options.probePort);
    // A refused connection proves the path works; the target answered from the far end.
    const reachable = result.outcome === 'connected' || result.outcome === 'refused';
    return {
      status: reachable ? 'reachable' : result.outcome === 'unavailable' ? 'unknown' : 'failed',
      latencyMs: result.latencyMs,
      reason: reachable
        ? `default route via ${active} reaches the probe target`
        : `unbound probe via the ${active} default route ${result.outcome}${result.code ? ` (${result.code})` : ''}`,
    };
  };

  /** The interface the kernel would use for the host from ordinary routing, or undefined. */
  private async routeDecisionFor(host: string): Promise<string | undefined> {
    const args = [
      ...(this.options.netns ? ['-n', this.options.netns] : []),
      '-j',
      '-4',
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
      timeoutMs: this.options.probeTimeoutMs ?? DEFAULT_FAILOVER_PROBE_TIMEOUT_MS,
      ...(this.options.netns ? { netns: this.options.netns } : {}),
    }).probe(host);
  }
}
