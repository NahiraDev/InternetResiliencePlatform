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
 * Scope is deliberately narrow: IPv4, the main table, one IRP-owned default route, no automatic
 * failback, no DNS, no tunnel, no gateway.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type {
  CanonicalDestinationOutcome,
  ObservationProvider,
  ObservationProviderResult,
  RuntimeContext,
} from '@irp/resilience-runtime';
import type { DiscoveredRoute, RouteDiscoveryProvider, RoutingDestination } from '@irp/routing';
import { LinuxTcpDestinationProbe, type TcpProbeResult } from './linux-destination-probe.js';

const execFileAsync = promisify(execFile);

/** Metric IRP reserves for the one default route it owns. Lower than any ordinary uplink metric. */
export const DEFAULT_UPLINK_RESERVED_METRIC = 10;
/** Kernel routing protocol number (`proto 250`) that marks a route as installed by IRP. */
export const DEFAULT_UPLINK_KERNEL_PROTOCOL = 250;
/** Consecutive failed probes before an uplink is treated as down. */
export const DEFAULT_UPLINK_FAILURE_THRESHOLD = 2;
/** A measurement newer than this is reused instead of probing again. */
const MEASUREMENT_TTL_MS = 5_000;

export interface UplinkMeasurement {
  readonly interfaceName: string;
  /** `undefined` until the first conclusive probe; unknown is never treated as down. */
  readonly reachable: boolean | undefined;
  readonly consecutiveFailures: number;
  readonly checkedAt?: string;
  readonly latencyMs?: number;
  readonly outcome?: TcpProbeResult['outcome'];
  readonly code?: string;
}

export interface UplinkFailoverStatus {
  readonly configured: true;
  readonly uplinks: readonly (UplinkMeasurement & { readonly gateway?: string })[];
  /** The uplink the kernel is using for the default route now. */
  readonly activeUplink?: string;
  /** The default route IRP owns, if it has installed one. */
  readonly owned?: { readonly interfaceName: string; readonly gateway?: string; readonly metric: number };
  /** Why IRP will not manage the default route, when it will not. */
  readonly blocker?: string;
  readonly reservedMetric: number;
  readonly kernelProtocol: number;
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
  readonly netns?: string;
  /** Injected for tests; defaults to the real interface-bound probe. */
  readonly probe?: (interfaceName: string, host: string, port: number) => Promise<TcpProbeResult>;
  /** Injected for tests; defaults to `ip`. */
  readonly ipRunner?: (args: readonly string[]) => Promise<{ stdout: string; exitCode: number }>;
  readonly now?: () => number;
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
  private readonly states = new Map<string, UplinkMeasurement>();
  private measuredAt = 0;
  private inFlight: Promise<void> | undefined;
  private defaults: readonly KernelDefaultRoute[] = [];
  private blocker: string | undefined;
  private readonly now: () => number;

  constructor(private readonly options: LinuxUplinkFailoverOptions) {
    if (options.uplinks.length < 2) {
      throw new RangeError('uplink failover needs at least two uplinks to choose between');
    }
    if (new Set(options.uplinks).size !== options.uplinks.length) {
      throw new RangeError('uplink failover interface names must be unique');
    }
    for (const name of options.uplinks) {
      if (!INTERFACE_NAME.test(name)) throw new RangeError(`invalid uplink interface name '${name}'`);
    }
    if (!IPV4_LITERAL.test(options.probeHost)) {
      throw new RangeError('uplink failover probe host must be an IPv4 literal');
    }
    if (!Number.isInteger(options.probePort) || options.probePort < 1 || options.probePort > 65_535) {
      throw new RangeError('uplink failover probe port must be between 1 and 65535');
    }
    this.reservedMetric = options.reservedMetric ?? DEFAULT_UPLINK_RESERVED_METRIC;
    this.kernelProtocol = options.kernelProtocol ?? DEFAULT_UPLINK_KERNEL_PROTOCOL;
    if (!Number.isInteger(this.reservedMetric) || this.reservedMetric < 1 || this.reservedMetric > 1_000_000) {
      throw new RangeError('uplink failover reserved metric must be a positive integer');
    }
    if (!Number.isInteger(this.kernelProtocol) || this.kernelProtocol < 1 || this.kernelProtocol > 255) {
      throw new RangeError('uplink failover kernel protocol must be between 1 and 255');
    }
    this.failureThreshold = options.failureThreshold ?? DEFAULT_UPLINK_FAILURE_THRESHOLD;
    this.now = options.now ?? Date.now;
    for (const name of options.uplinks) {
      this.states.set(name, { interfaceName: name, reachable: undefined, consecutiveFailures: 0 });
    }
  }

  get uplinks(): readonly string[] {
    return this.options.uplinks;
  }

  isUplink(interfaceName: string | undefined): boolean {
    return interfaceName !== undefined && this.states.has(interfaceName);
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
    if (this.options.probe) return this.options.probe(name, this.options.probeHost, this.options.probePort);
    return new LinuxTcpDestinationProbe({
      port: this.options.probePort,
      ...(this.options.probeTimeoutMs !== undefined ? { timeoutMs: this.options.probeTimeoutMs } : {}),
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
          outcome: 'unavailable',
          checkedAt,
          ...(result.code ? { code: result.code } : {}),
        });
        continue;
      }
      const connected = result.outcome === 'connected';
      // A refused connection proves the path works: something answered from the far end.
      const pathWorks = connected || result.outcome === 'refused';
      const failures = pathWorks ? 0 : previous.consecutiveFailures + 1;
      const reachable = pathWorks ? true : failures >= this.failureThreshold ? false : previous.reachable;
      this.states.set(name, {
        interfaceName: name,
        reachable,
        consecutiveFailures: failures,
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
    const args = [...(this.options.netns ? ['-n', this.options.netns] : []), '-j', '-4', 'route', 'show', 'table', 'main', 'default'];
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
      .sort((a, b) => Number(this.isOwned(a)) - Number(this.isOwned(b)) || a.metric - b.metric)[0]?.gateway;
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
    this.assess(this.defaults);
  }

  /**
   * IRP only manages the default route when it can win and lose it cleanly: a foreign route at or
   * below the reserved metric would make the owned route either ineffective or a hijack.
   */
  private assess(defaults: readonly KernelDefaultRoute[]): void {
    const foreign = defaults.filter((route) => !this.isOwned(route) && route.metric <= this.reservedMetric);
    this.blocker = foreign.length
      ? `a default route that IRP did not install exists at metric ${String(foreign[0]!.metric)} (via ${foreign[0]!.dev ?? 'unknown'}); the reserved metric ${String(this.reservedMetric)} is not free`
      : undefined;
  }

  status(): UplinkFailoverStatus {
    const owned = this.defaults.find((route) => this.isOwned(route));
    const active = this.activeUplink();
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
      if (!active || state?.reachable === undefined) {
        return { providerId: 'linux-uplink-egress', collectedAt, errors: [], observations: [] };
      }
      const reachable = state.reachable;
      return {
        providerId: 'linux-uplink-egress',
        collectedAt,
        errors: [],
        observations: [
          {
            id: `linux-uplink-egress-${context.correlationId}`,
            schemaVersion: 1,
            createdAt: collectedAt,
            correlationId: context.correlationId,
            source: 'linux-uplink-egress',
            // The destination key is what asks the route planner for a route change, so it is only
            // present while the uplink in use is down; a healthy cycle plans nothing.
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
          },
        ],
      };
    },
  };

  /**
   * Destination verification for a change of the default route: the probe target must be reached
   * through the host's own routing, with no interface binding, so it is the new default route that
   * is being proved and not an uplink in isolation.
   */
  readonly verifyDefaultRoute = async (
    destination: RoutingDestination,
  ): Promise<CanonicalDestinationOutcome | undefined> => {
    if (!this.isDefaultDestination(destination)) return undefined;
    const result = await new LinuxTcpDestinationProbe({
      port: this.options.probePort,
      ...(this.options.probeTimeoutMs !== undefined ? { timeoutMs: this.options.probeTimeoutMs } : {}),
      ...(this.options.netns ? { netns: this.options.netns } : {}),
    }).probe(this.options.probeHost);
    // A refused connection proves the path works; the target answered from the far end.
    const reachable = result.outcome === 'connected' || result.outcome === 'refused';
    return {
      status: reachable ? 'reachable' : result.outcome === 'unavailable' ? 'unknown' : 'failed',
      latencyMs: result.latencyMs,
      reason: reachable ? 'default route reaches the probe target' : `probe ${result.outcome}${result.code ? ` (${result.code})` : ''}`,
    };
  };
}
