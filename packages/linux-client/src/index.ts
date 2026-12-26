export { LinuxObservationProvider } from './linux-observation-provider.js';
export { LinuxWireGuardObservationProvider } from './linux-wireguard-observation-provider.js';
export { LinuxTorObservationProvider } from './linux-tor-observation-provider.js';
export { LinuxMptcpObservationProvider } from './linux-mptcp.js';

import { execFile } from 'node:child_process';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { isIP, type AddressInfo } from 'node:net';
import {
  BoundedClosedLoopController,
  createCanonicalRuntime,
  RuntimeScheduler,
  type RuntimeSchedulerConfig,
  type CanonicalExecutionMode,
  type CanonicalRuntimeComposition,
  type ClosedLoopResult,
  ResilienceRuntime,
  type Observation,
  type ObservationProvider,
  type ObservationProviderResult,
  type RuntimeAdapterDescriptor,
  type RuntimeContext,
  type RuntimeSnapshot,
  resolveStateDirectory,
  type GatewayPlaneStatus,
} from '@irp/resilience-runtime';
import {
  guardRequest,
  guardStateChange,
  issueControlToken,
  parseAutonomyRequest,
  readBoundedBody,
  type GuardVerdict,
} from './http-guard.js';
import {
  createLinuxNetworkControlPlane,
  type LinuxNetworkControlPlane,
  type LinuxCanonicalNetworkExtensions,
  type LinuxRecoveryReport,
} from './linux-network-control-plane.js';
import { LinuxObservationProvider } from './linux-observation-provider.js';
import { renderLinuxDashboard } from './local-dashboard.js';
import type { RouteRecoveryReport } from './linux-route-executor.js';
import { parseDestination } from '@irp/routing';
import { readLinuxNetworkingEnvironment } from './linux-gateway-selection.js';
import {
  authorizeLinuxHost,
  probeLinuxHostFacts,
  type LinuxHostAuthorization,
} from './linux-host-authorization.js';

const execFileAsync = promisify(execFile);

export type NetworkSnapshot = {
  interfaces: string;
  routes: string;
  dns: string;
  capturedAt: string;
};

export type ClientPolicy = {
  autonomousMode: boolean;
  preferredInterface?: string;
};

export interface LinuxSystemAdapter {
  snapshot(): Promise<NetworkSnapshot>;
  setAutonomousMode(enabled: boolean): Promise<void>;
  getPolicy(): ClientPolicy;
}

async function command(file: string, args: string[]): Promise<string> {
  try {
    const result = await execFileAsync(file, args, { timeout: 5_000, maxBuffer: 512 * 1024 });
    return result.stdout.trim();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return `unavailable: ${message}`;
  }
}

export class LinuxSystem implements LinuxSystemAdapter {
  private policy: ClientPolicy = { autonomousMode: false };

  async snapshot(): Promise<NetworkSnapshot> {
    const [interfaces, routes, dns] = await Promise.all([
      command('ip', ['-brief', 'address']),
      command('ip', ['-brief', 'route']),
      command('resolvectl', ['status']),
    ]);
    return { interfaces, routes, dns, capturedAt: new Date().toISOString() };
  }

  async setAutonomousMode(enabled: boolean): Promise<void> {
    this.policy = { ...this.policy, autonomousMode: enabled };
  }

  getPolicy(): ClientPolicy {
    return { ...this.policy };
  }
}

/**
 * Converts non-mutating Linux diagnostics into canonical runtime observations.
 * The provider has no execution authority; all mutations remain behind
 * ResilienceRuntime's policy, safety, transaction and verification boundaries.
 */
export class LinuxSnapshotObservationProvider implements ObservationProvider {
  readonly id = 'linux-client-diagnostics';

  constructor(private readonly system: Pick<LinuxSystemAdapter, 'snapshot'>) {}

  async collect(context: RuntimeContext): Promise<ObservationProviderResult> {
    const snapshot = await this.system.snapshot();
    const now = snapshot.capturedAt;
    const diagnosticEntries = [
      ['interfaces', snapshot.interfaces],
      ['routes', snapshot.routes],
      ['dns', snapshot.dns],
    ] as const;
    const errors = diagnosticEntries
      .filter(([, value]) => value.startsWith('unavailable:'))
      .map(([metric, value]) => `${metric}: ${value}`);
    const observations: Observation[] = diagnosticEntries.map(([metric, value]) => ({
      id: `linux-${metric}-${context.correlationId}`,
      schemaVersion: 1,
      createdAt: now,
      correlationId: context.correlationId,
      source: this.id,
      metadata: { diagnostic: metric },
      category: 'network',
      metric: `linux_${metric}_available`,
      value: value.startsWith('unavailable:') ? 0 : 1,
      timestamp: now,
      freshnessMs: 0,
      confidence: value.startsWith('unavailable:') ? 0.5 : 0.95,
      severity: value.startsWith('unavailable:') ? 'warning' : 'info',
      status: value.startsWith('unavailable:') ? 'unknown' : 'healthy',
    }));
    return { providerId: this.id, observations, collectedAt: now, errors };
  }
}

export type LinuxCapabilityStatus = {
  adapterId: string;
  subsystem: RuntimeAdapterDescriptor['subsystem'];
  status: 'registered' | 'live' | 'simulation-only';
  supportsSafe: boolean;
  supportsLive: boolean;
  verificationSupport: boolean;
  recoverySupport: boolean;
};

export type LinuxRuntimeStatus = {
  runtime: RuntimeSnapshot;
  autonomousMode: boolean;
  lastAutonomyCycle?: ClosedLoopResult;
  capabilities: readonly RuntimeAdapterDescriptor[];
  capabilityStatus: readonly LinuxCapabilityStatus[];
  routeRecovery?: RouteRecoveryReport;
  gatewayRecovery?: LinuxRecoveryReport['gateway'];
  /** Configured, selected, connected and operational are reported separately. */
  gateway?: GatewayPlaneStatus;
  scheduler?: ReturnType<RuntimeScheduler['status']>;
  tunnelConfigured: boolean;
  tunnelActive: boolean;
  activeTunnel?: string;
  managedTunnel?: string;
  authorization?: Pick<
    LinuxHostAuthorization,
    'requestedLive' | 'effectiveMode' | 'liveActive' | 'tunnelActive' | 'blockers' | 'evidence'
  >;
};

/** The Linux client runtime for the canonical, safe-by-default composition. */
export class LinuxClientRuntime {
  readonly runtime: ResilienceRuntime;
  private started = false;
  private autonomousMode = false;
  private lastAutonomyCycle: ClosedLoopResult | undefined;

  private readonly composition: CanonicalRuntimeComposition;

  constructor(
    system: Pick<LinuxSystemAdapter, 'snapshot'>,
    composition?: CanonicalRuntimeComposition,
  ) {
    this.composition =
      composition ??
      createCanonicalRuntime({
        executionMode: 'simulation',
        observationProviders: [new LinuxSnapshotObservationProvider(system)],
        runtimeId: 'linux-client-runtime',
      });
    this.runtime = this.composition.runtime;
  }

  async start(): Promise<void> {
    if (this.started) return;
    // Simulation observes and evaluates the complete canonical runtime path
    // without mutating host networking during client startup.
    await this.composition.runCycle({
      correlationId: 'linux-client-startup',
      idempotencyKey: 'linux-client-startup',
    });
    this.started = true;
  }

  async setAutonomousMode(enabled: boolean): Promise<void> {
    if (enabled && !this.autonomousMode) {
      const controller = new BoundedClosedLoopController(this.runtime);
      this.lastAutonomyCycle = await controller.run({
        maxCycles: 1,
        stopWhenHealthy: true,
        correlationId: 'linux-client-autonomy',
        idempotencyKey: `linux-client-autonomy-${Date.now()}`,
      });
    }
    this.autonomousMode = enabled;
  }

  async status(): Promise<LinuxRuntimeStatus> {
    const capabilities = this.runtime.capabilities();
    return {
      runtime: await this.runtime.getRuntimeSnapshot(),
      autonomousMode: this.autonomousMode,
      ...(this.lastAutonomyCycle ? { lastAutonomyCycle: this.lastAutonomyCycle } : {}),
      tunnelConfigured: false,
      tunnelActive: false,
      capabilities,
      capabilityStatus: capabilities.map((descriptor) => ({
        adapterId: descriptor.adapterId,
        subsystem: descriptor.subsystem,
        status: descriptor.supportsLive ? 'live' : 'simulation-only',
        supportsSafe: descriptor.supportsSafe,
        supportsLive: descriptor.supportsLive,
        verificationSupport: descriptor.verificationSupport,
        recoverySupport: descriptor.recoverySupport,
      })),
    };
  }

  async stop(): Promise<void> {}
}

/**
 * Production Linux client runtime.
 *
 * Unlike {@link LinuxClientRuntime} (which defaults to simulation), this
 * runtime wires a real {@link KernelRuntime} with the production routing
 * contract, a {@link RoutingEngine} with real Linux route discovery, and a
 * {@link ConnectivityManager} with configured providers (including
 * Starlink). It uses `executionMode: 'real'` and passes the
 * {@link CanonicalNetworkControlPlane} into {@link createCanonicalRuntime}
 * so the {@link CanonicalNetworkRuntimeAdapter} is registered with
 * `supportsLive: true`.
 *
 * The production runtime does NOT bypass the canonical mutation boundary.
 * All mutations still flow through the canonical runtime and its privileged
 * mutation boundary before reaching the kernel routing contract and the
 * Linux route executor.
 */
export interface LinuxProductionRuntimeOptions {
  readonly enableLiveRouteMutation?: boolean;
  readonly executionMode?: CanonicalExecutionMode;
  readonly netns?: string;
  readonly connectivityProviders?: readonly import('@irp/connectivity').ConnectivityProvider[];
  readonly routeDiscoveryProviders?: readonly import('@irp/routing').RouteDiscoveryProvider[];
  readonly routeInterfaceMonitors?: readonly import('./linux-route-discovery.js').LinuxRouteInterfaceMonitor[];
  readonly registerStarlink?: boolean;
  readonly registerHostConnectivity?: boolean;
  readonly starlinkOptions?: { readonly target?: string; readonly grpcurlCommand?: string };
  readonly composition?: CanonicalRuntimeComposition;
  readonly stateDirectory?: string;
  readonly destinationProbe?: { readonly port: number; readonly timeoutMs?: number };
  readonly destinationReachability?: import('./linux-network-control-plane.js').LinuxNetworkControlPlaneOptions['destinationReachability'];
  readonly canonicalExtensions?: LinuxCanonicalNetworkExtensions;
  readonly wireGuard?: import('./linux-wireguard.js').LinuxWireGuardIntegration;
  readonly gatewaySelection?: import('./linux-network-control-plane.js').LinuxNetworkControlPlaneOptions['gatewaySelection'];
  readonly uplinkFailover?: import('./linux-network-control-plane.js').LinuxNetworkControlPlaneOptions['uplinkFailover'];
  readonly uplinkFailoverIPv6?: import('./linux-network-control-plane.js').LinuxNetworkControlPlaneOptions['uplinkFailoverIPv6'];
  readonly observationProviders?: readonly ObservationProvider[];
  readonly enableGatewaySelection?: boolean;
  readonly scheduler?: Partial<
    Pick<RuntimeSchedulerConfig, 'cycleIntervalMs' | 'cooldownMs' | 'executionBudgetMs'>
  >;
  /** Host facts and the operator request, resolved by the Linux process—not supplied over HTTP. */
  readonly hostAuthorization?: LinuxHostAuthorization;
}

type LinuxSchedulerSettings = {
  cycleIntervalMs: number;
  cooldownMs: number;
  executionBudgetMs: number;
};

const schedulerInteger = (
  value: number | undefined,
  fallback: number,
  name: string,
  minimum: number,
  maximum: number,
): number => {
  const candidate = value ?? fallback;
  if (!Number.isInteger(candidate) || candidate < minimum || candidate > maximum) {
    throw new RangeError(`${name} must be an integer between ${minimum} and ${maximum}`);
  }
  return candidate;
};

/** One canonical production runtime for Linux observations, networking and recovery. */
export class LinuxProductionRuntime {
  readonly runtime: ResilienceRuntime;
  private started = false;
  private autonomousMode = false;
  private lastAutonomyCycle: ClosedLoopResult | undefined;
  private routeRecovery: RouteRecoveryReport | undefined;
  private gatewayRecovery: LinuxRecoveryReport['gateway'];
  private scheduler: RuntimeScheduler | undefined;
  private readonly schedulerSettings: LinuxSchedulerSettings;
  private readonly schedulerMode: CanonicalExecutionMode;
  readonly composition: CanonicalRuntimeComposition;
  readonly controlPlane: LinuxNetworkControlPlane;
  readonly observer: LinuxObservationProvider;
  private readonly hostAuthorization: LinuxHostAuthorization | undefined;

  constructor(
    system: Pick<LinuxSystemAdapter, 'snapshot'>,
    options: LinuxProductionRuntimeOptions = {},
  ) {
    this.schedulerMode = options.executionMode ?? 'real';
    this.hostAuthorization = options.hostAuthorization;
    this.schedulerSettings = {
      cycleIntervalMs: schedulerInteger(
        options.scheduler?.cycleIntervalMs,
        30_000,
        'cycleIntervalMs',
        1_000,
        3_600_000,
      ),
      cooldownMs: schedulerInteger(
        options.scheduler?.cooldownMs,
        1_000,
        'cooldownMs',
        0,
        3_600_000,
      ),
      executionBudgetMs: schedulerInteger(
        options.scheduler?.executionBudgetMs,
        10_000,
        'executionBudgetMs',
        100,
        120_000,
      ),
    };
    this.controlPlane = createLinuxNetworkControlPlane({
      ...(options.enableLiveRouteMutation !== undefined
        ? { enableLiveRouteMutation: options.enableLiveRouteMutation }
        : {}),
      ...(options.netns ? { netns: options.netns } : {}),
      ...(options.connectivityProviders
        ? { connectivityProviders: options.connectivityProviders }
        : {}),
      ...(options.routeDiscoveryProviders
        ? { routeDiscoveryProviders: options.routeDiscoveryProviders }
        : {}),
      ...(options.routeInterfaceMonitors
        ? { routeInterfaceMonitors: options.routeInterfaceMonitors }
        : {}),
      ...(options.registerStarlink !== undefined
        ? { registerStarlink: options.registerStarlink }
        : {}),
      ...(options.registerHostConnectivity !== undefined
        ? { registerHostConnectivity: options.registerHostConnectivity }
        : {}),
      ...(options.starlinkOptions ? { starlinkOptions: options.starlinkOptions } : {}),
      ...(options.stateDirectory ? { stateDirectory: options.stateDirectory } : {}),
      ...(options.destinationProbe ? { destinationProbe: options.destinationProbe } : {}),
      ...(options.destinationReachability === false
        ? { destinationReachability: false }
        : { destinationReachability: options.destinationReachability ?? {} }),
      ...(options.canonicalExtensions ? { canonicalExtensions: options.canonicalExtensions } : {}),
      enableGatewaySelection:
        options.enableGatewaySelection ?? options.gatewaySelection !== undefined,
      ...(options.wireGuard ? { wireGuard: options.wireGuard } : {}),
      ...(options.gatewaySelection ? { gatewaySelection: options.gatewaySelection } : {}),
      ...(options.uplinkFailover
        ? {
            uplinkFailover: {
              ...options.uplinkFailover,
              startProbing: true,
              // Synchronous availability answer: the transition stays pending in the
              // failover owner until autonomy creates the scheduler and accepts the wake.
              onActiveUplinkDown: () => {
                const scheduler = this.scheduler;
                if (!scheduler) return false;
                void scheduler.wake();
                return true;
              },
            },
          }
        : {}),
      ...(options.uplinkFailoverIPv6
        ? {
            uplinkFailoverIPv6: {
              ...options.uplinkFailoverIPv6,
              startProbing: true,
              // Synchronous availability answer: the transition stays pending in the
              // failover owner until autonomy creates the scheduler and accepts the wake.
              onActiveUplinkDown: () => {
                const scheduler = this.scheduler;
                if (!scheduler) return false;
                void scheduler.wake();
                return true;
              },
            },
          }
        : {}),
    });
    this.observer = new LinuxObservationProvider(this.controlPlane.connectivity);
    this.composition =
      options.composition ??
      createCanonicalRuntime({
        executionMode: this.schedulerMode,
        observationProviders: [
          new LinuxSnapshotObservationProvider(system),
          this.observer,
          ...this.controlPlane.observationProviders,
          ...(options.observationProviders ?? []),
        ],
        runtimeId: 'linux-production-runtime',
        networkControlPlane: this.controlPlane.controlPlane,
        ...(options.hostAuthorization ? { hostTrust: options.hostAuthorization.trust } : {}),
      });
    this.runtime = this.composition.runtime;
  }

  async start(): Promise<void> {
    if (this.started) return;
    // Reconcile interrupted route transactions before collecting new evidence or planning changes.
    // A simulation start must not change the host, so it leaves recovery to a live start.
    const recovery = await this.controlPlane.recover({
      recoverRoutes: this.schedulerMode === 'real',
      allowGatewayMutation: this.schedulerMode === 'real',
    });
    this.routeRecovery = recovery.routes;
    this.gatewayRecovery = recovery.gateway;
    if (
      this.routeRecovery &&
      (this.routeRecovery.failed.length > 0 || this.routeRecovery.corrupt.length > 0)
    ) {
      throw new Error(
        `Linux route recovery incomplete (failed=${this.routeRecovery.failed.length}, corrupt=${this.routeRecovery.corrupt.length})`,
      );
    }
    if (this.gatewayRecovery?.outcome === 'failed') {
      throw new Error(
        `Linux gateway recovery incomplete: ${this.gatewayRecovery.reason ?? 'unknown'}`,
      );
    }
    await this.composition.runCycle({
      correlationId: 'linux-production-startup',
      idempotencyKey: 'linux-production-startup',
    });
    this.started = true;
  }

  async setAutonomousMode(enabled: boolean): Promise<void> {
    if (enabled && !this.autonomousMode) {
      const controller = new BoundedClosedLoopController(this.runtime);
      // The one-shot autonomy cycle runs in the same mode the scheduler below uses;
      // omitting it made the cycle observe-only (context default 'safe') even for a
      // 'real' execution mode.
      this.lastAutonomyCycle = await controller.run({
        mode: this.schedulerMode === 'real' ? 'live' : 'simulation',
        maxCycles: 1,
        stopWhenHealthy: true,
        correlationId: 'linux-production-autonomy',
        idempotencyKey: `linux-production-autonomy-${Date.now()}`,
      });
      this.scheduler = new RuntimeScheduler(this.runtime, {
        enabled: true,
        mode: this.schedulerMode === 'real' ? 'live' : 'simulation',
        cycleIntervalMs: this.schedulerSettings.cycleIntervalMs,
        maxConcurrentCycles: 1,
        cooldownMs: this.schedulerSettings.cooldownMs,
        executionBudgetMs: this.schedulerSettings.executionBudgetMs,
      });
      this.scheduler.start();
      // Probing was already running; a down-transition that occurred before this
      // scheduler existed stays pending in the failover owner and re-fires next tick.
    } else if (!enabled && this.autonomousMode) {
      this.controlPlane.uplinkFailover?.stopProbing();
      this.controlPlane.uplinkFailoverIPv6?.stopProbing();
      this.scheduler?.stop();
      if (this.scheduler && !(await this.scheduler.whenIdle(20_000))) {
        throw new Error('Linux runtime scheduler did not become idle before autonomy was disabled');
      }
      this.scheduler = undefined;
    }
    this.autonomousMode = enabled;
  }

  async stop(): Promise<void> {
    this.controlPlane.uplinkFailover?.stopProbing();
    this.controlPlane.uplinkFailoverIPv6?.stopProbing();
    this.scheduler?.stop();
    if (this.scheduler && !(await this.scheduler.whenIdle(20_000))) {
      throw new Error('Linux runtime scheduler did not become idle before shutdown');
    }
    this.scheduler = undefined;
    this.autonomousMode = false;
    // A stopping client reverts what this process established, never an adopted gateway.
    const gateway = this.controlPlane.gatewayPlane;
    const established = this.schedulerMode === 'real' ? gateway?.establishedGatewayId() : undefined;
    if (gateway && established && !(await gateway.rollback(established))) {
      throw new Error('Linux runtime shutdown failed to revert the established gateway');
    }
    const tunnel = this.controlPlane.controlPlane.tunnel;
    const managedTunnel = tunnel?.managedTunnel ?? tunnel?.activeTunnel;
    if (tunnel && managedTunnel !== undefined && !(await tunnel.rollback())) {
      throw new Error('Linux runtime shutdown failed to disconnect the active tunnel');
    }
  }

  async status(): Promise<LinuxRuntimeStatus> {
    const capabilities = this.runtime.capabilities();
    const gateway = this.controlPlane.gatewayPlane;
    const tunnel = this.controlPlane.controlPlane.tunnel;
    const activeTunnel = tunnel?.activeTunnel;
    const managedTunnel = tunnel?.managedTunnel ?? activeTunnel;
    return {
      runtime: await this.runtime.getRuntimeSnapshot(),
      autonomousMode: this.autonomousMode,
      ...(this.lastAutonomyCycle ? { lastAutonomyCycle: this.lastAutonomyCycle } : {}),
      ...(this.routeRecovery ? { routeRecovery: this.routeRecovery } : {}),
      ...(this.gatewayRecovery ? { gatewayRecovery: this.gatewayRecovery } : {}),
      ...(gateway ? { gateway: await gateway.status() } : {}),
      ...(this.scheduler ? { scheduler: this.scheduler.status() } : {}),
      tunnelConfigured: tunnel?.configured ?? false,
      tunnelActive: activeTunnel !== undefined,
      ...(activeTunnel ? { activeTunnel } : {}),
      ...(managedTunnel ? { managedTunnel } : {}),
      ...(this.hostAuthorization
        ? {
            authorization: {
              requestedLive: this.hostAuthorization.requestedLive,
              effectiveMode: this.hostAuthorization.effectiveMode,
              liveActive: this.hostAuthorization.liveActive,
              tunnelActive: this.hostAuthorization.tunnelActive,
              blockers: this.hostAuthorization.blockers,
              evidence: this.hostAuthorization.evidence,
            },
          }
        : {}),
      capabilities,
      capabilityStatus: capabilities.map((descriptor) => ({
        adapterId: descriptor.adapterId,
        subsystem: descriptor.subsystem,
        status: descriptor.supportsLive ? 'live' : 'simulation-only',
        supportsSafe: descriptor.supportsSafe,
        supportsLive: descriptor.supportsLive,
        verificationSupport: descriptor.verificationSupport,
        recoverySupport: descriptor.recoverySupport,
      })),
    };
  }

  getRouteMutationCapability(): {
    readonly kernelId: string;
    readonly routingContractRegistered: boolean;
    readonly liveRouteMutationEnabled: boolean;
    readonly capabilityStatus: readonly LinuxCapabilityStatus[];
  } {
    const capabilities = this.runtime.capabilities();
    const routingAdapter = capabilities.find((c) => c.subsystem === 'routing' && c.supportsLive);
    const connectivityAdapter = capabilities.find(
      (c) => c.subsystem === 'connectivity' && c.supportsLive,
    );
    return {
      kernelId: this.controlPlane.kernel.id,
      routingContractRegistered: true,
      liveRouteMutationEnabled: Boolean(
        routingAdapter?.supportsLive || connectivityAdapter?.supportsLive,
      ),
      capabilityStatus: capabilities.map((descriptor) => ({
        adapterId: descriptor.adapterId,
        subsystem: descriptor.subsystem,
        status: descriptor.supportsLive ? 'live' : 'simulation-only',
        supportsSafe: descriptor.supportsSafe,
        supportsLive: descriptor.supportsLive,
        verificationSupport: descriptor.verificationSupport,
        recoverySupport: descriptor.recoverySupport,
      })),
    };
  }
}

/** Shared interface for runtime implementations usable by the server. */
export interface LinuxRuntime {
  start(): Promise<void>;
  status(): Promise<LinuxRuntimeStatus>;
  setAutonomousMode(enabled: boolean): Promise<void>;
  stop?(): Promise<void>;
}

export class LinuxClientServer {
  private readonly server = createServer(
    (request, response) => void this.handle(request, response),
  );

  private port = 0;

  /**
   * @param controlToken Bearer token required for state changes. When undefined, `POST /policy`
   *   is disabled (fail-closed): the page stays readable but nothing can be changed over HTTP.
   */
  constructor(
    private readonly system: LinuxSystemAdapter,
    private readonly runtime: LinuxRuntime = new LinuxClientRuntime(system),
    private readonly controlToken?: string,
  ) {}

  async start(port = 17861, host = '127.0.0.1'): Promise<void> {
    await this.runtime.start();
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(port, host, () => resolve());
    });
    this.port = (this.server.address() as AddressInfo).port;
  }

  address(): string | AddressInfo | null {
    return this.server.address();
  }

  async stop(): Promise<void> {
    let shutdownError: unknown;
    try {
      await this.runtime.stop?.();
    } catch (error) {
      shutdownError = error;
    }
    try {
      await this.system.setAutonomousMode(false);
    } catch (error) {
      shutdownError ??= error;
    }
    try {
      await new Promise<void>((resolve, reject) =>
        this.server.close((error) => (error ? reject(error) : resolve())),
      );
    } catch (error) {
      shutdownError ??= error;
    }
    if (shutdownError) throw shutdownError;
  }

  private refuse(response: ServerResponse, verdict: GuardVerdict): void {
    response.statusCode = verdict.status;
    response.setHeader('Content-Type', 'application/json; charset=utf-8');
    response.end(JSON.stringify({ error: verdict.reason }));
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
    );
    const verdict = guardRequest(request, this.port);
    if (!verdict.ok) return this.refuse(response, verdict);
    if (request.method === 'GET' && request.url === '/') {
      response.end(
        renderLinuxDashboard(
          await this.system.snapshot(),
          this.system.getPolicy(),
          await this.runtime.status(),
        ),
      );
      return;
    }
    if (request.method === 'GET' && request.url === '/health') {
      response.setHeader('Content-Type', 'application/json; charset=utf-8');
      response.end(JSON.stringify(await this.runtime.status()));
      return;
    }
    if (request.method === 'POST' && request.url === '/policy') {
      const gate = guardStateChange(request, this.controlToken);
      if (!gate.ok) return this.refuse(response, gate);
      const body = await readBoundedBody(request);
      if (typeof body !== 'string') return this.refuse(response, body);
      const parsed = parseAutonomyRequest(body);
      if ('ok' in parsed) return this.refuse(response, parsed);
      await this.runtime.setAutonomousMode(parsed.enabled);
      await this.system.setAutonomousMode(parsed.enabled);
      response.statusCode = 200;
      response.setHeader('Content-Type', 'application/json; charset=utf-8');
      response.end(JSON.stringify({ autonomousMode: parsed.enabled }));
      return;
    }
    response.statusCode = 404;
    response.end('Not Found');
  }
}

function destinationConfigurationFromEnvironment(
  env: Readonly<Record<string, string | undefined>>,
):
  | { destination: ReturnType<typeof parseDestination>; probe: { port: number; timeoutMs: number } }
  | undefined {
  const host = env.IRP_DESTINATION_IP?.trim();
  if (!host) return undefined;
  if (isIP(host) === 0)
    throw new Error(
      'IRP_DESTINATION_IP must be an IPv4 or IPv6 literal; hostname resolution is not performed by the Linux TCP verifier',
    );
  const port = env.IRP_DESTINATION_PORT === undefined ? 443 : Number(env.IRP_DESTINATION_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new RangeError('IRP_DESTINATION_PORT must be an integer between 1 and 65535');
  }
  return { destination: parseDestination(host), probe: { port, timeoutMs: 5_000 } };
}

export async function runLinuxClient(
  options: Omit<
    LinuxProductionRuntimeOptions,
    'executionMode' | 'enableLiveRouteMutation' | 'hostAuthorization'
  > = {},
): Promise<LinuxClientServer> {
  // Environment controls express operator intent; host facts independently decide authority.
  const liveMutationRequested =
    process.env.IRP_EXECUTION_MODE === 'real' &&
    process.env.IRP_ENABLE_AUTONOMOUS_LIVE_MUTATION === 'true';
  const system = new LinuxSystem();
  const stateDirectory = options.stateDirectory ?? resolveStateDirectory(process.env);
  const destination = destinationConfigurationFromEnvironment(process.env);
  const networking = options.canonicalExtensions?.tunnel
    ? {
        errors: [] as string[],
        wireGuard: undefined,
        gatewaySelection: undefined,
        uplinkFailover: undefined,
        uplinkFailoverIPv6: undefined,
      }
    : readLinuxNetworkingEnvironment(process.env);
  // This client fails closed on a requested capability it cannot configure.
  if (networking.errors.length > 0) throw new Error(networking.errors.join('; '));
  const hostAuthorization = authorizeLinuxHost(
    {
      requestedLive: liveMutationRequested,
      wireGuardConfigured: networking.wireGuard !== undefined,
    },
    probeLinuxHostFacts(process.env),
  );
  const executionMode = hostAuthorization.effectiveMode;
  const canonicalExtensions: LinuxCanonicalNetworkExtensions = {
    ...(options.canonicalExtensions ?? {}),
    ...(options.canonicalExtensions?.destination === undefined && destination
      ? { destination: destination.destination }
      : {}),
  };
  const runtime = new LinuxProductionRuntime(system, {
    ...options,
    hostAuthorization,
    ...(networking.wireGuard ? { wireGuard: networking.wireGuard } : {}),
    ...(networking.gatewaySelection ? { gatewaySelection: networking.gatewaySelection } : {}),
    ...(networking.uplinkFailover ? { uplinkFailover: networking.uplinkFailover } : {}),
    ...(networking.uplinkFailoverIPv6 ? { uplinkFailoverIPv6: networking.uplinkFailoverIPv6 } : {}),
    enableLiveRouteMutation: hostAuthorization.liveActive,
    executionMode,
    ...(stateDirectory ? { stateDirectory } : {}),
    ...(options.destinationProbe || !destination ? {} : { destinationProbe: destination.probe }),
    ...(Object.keys(canonicalExtensions).length > 0 ? { canonicalExtensions } : {}),
  });
  const controlToken = stateDirectory
    ? issueControlToken(join(stateDirectory, 'linux-client.token'))
    : undefined;
  const server = new LinuxClientServer(system, runtime, controlToken);
  await server.start();
  return server;
}

export * from './route-journal.js';
export * from './linux-network-control-plane.js';
export * from './linux-route-executor.js';
export * from './linux-destination-probe.js';
export * from './linux-destination-reachability-policy.js';
export {
  createLinuxHttpsDestinationVerifier,
  MAX_HTTPS_PROBE_TRANSFER_BYTES,
  type LinuxHttpsDestinationProbeOptions,
  type HttpsProbeOutcome,
  type HttpsProbeResult,
} from './linux-https-destination-probe.js';
export * from './linux-uplink-failover.js';
export * from './linux-uplink-failover-ipv6.js';
export * from './linux-gateway-selection.js';
export * from './linux-gateway-enrollment.js';
export * from './linux-gateway-feed.js';
export * from './linux-gateway-trust.js';
export * from './linux-host-detection.js';
export * from './linux-entitlement.js';

export * from './linux-mesh-neighbor.js';
export * from './linux-babel-observer.js';
export * from './linux-mptcp-contract.js';
export * from './linux-starlink-reverse-egress.js';
export * from './linux-neighbor-link.js';
export * from './linux-wireguard.js';
export * from './linux-provisioning.js';
export * from './linux-host-authorization.js';
export * from './gateway-transaction-store.js';
export * from './linux-gateway-probe.js';
export * from './linux-gateway-egress-observation-provider.js';
export * from './linux-tor-route-provider.js';
export * from './linux-tor-fallback.js';
