import { execFile } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Application, createAllBuiltinProviders, IntelligentDnsEngine } from '@irp/core';
import { loadConfig } from '@irp/config';
import { ConnectivityManager } from '@irp/connectivity';
import { HttpAvailabilityProbe, NetworkMonitoringService } from '@irp/network';
import { createLogger } from '@irp/logger';
import { CloudCommandPoller, resolveCloudCommandConfig } from './cloud-commands.js';
import {
  CloudTelemetryReporter,
  createNetworkTelemetryCapture,
  resolveCloudTelemetryConfig,
} from './cloud-telemetry.js';
import {
  CloudPolicyPoller,
  resolveCloudPolicyConfig,
  resolveRestrictedCycleMode,
  type RemoteDevicePolicy,
} from './cloud-policy.js';
import {
  RoutingEngine,
  parseDestination,
  pathFailureDomains,
  type NetworkPath,
  type RoutingDestination,
} from '@irp/routing';
import {
  createLinuxNetworkControlPlane,
  LinuxObservationProvider,
  readLinuxNetworkingEnvironment,
  diagnoseLinuxProvisioning,
  type LinuxProvisioningReport,
  type LinuxNetworkingEnvironment,
  type LinuxRecoveryReport,
} from '@irp/linux-client';
import {
  BoundedClosedLoopController,
  CanonicalDecisionProvider,
  createCanonicalRuntime,
  createDefaultRuntimeAdapterRegistry,
  type Observation,
  type RuntimeAdapterRegistry,
  negotiatePlatformCapabilities,
  evaluateSelfHealth,
  classifyFailure,
  withOperationTimeout,
  RuntimeScheduler,
  acquireStateDirectoryLock,
  type StateDirectoryLockHandle,
  FileDecisionStore,
  FileIncidentStore,
  PostgresDecisionStore,
  PostgresIncidentStore,
  type DecisionStore,
  type IncidentStore,
  type CanonicalNetworkControlPlane,
  type ClosedLoopOptions,
  type PathStrategyEvidence,
  type RuntimeContext,
  type RuntimeSchedulerConfig,
  type RuntimeMode,
  type CapacityRecoveryReport,
  type CapacityReplacementReport,
  type ProvisioningSession,
  type ProvisioningRequest,
} from '@irp/resilience-runtime';
import {
  NetworkSecurityProtectionEngine,
  type TrafficProtectionPolicy,
  type ObservedNetworkState,
  type Phase18KillSwitch,
  createTrafficProtectionPolicy,
  protectionProfileDefaults,
} from '@irp/security';
import { AutoOptimizationHost } from './auto-optimization-host.js';
import { PluginHost } from './plugin-host.js';
import {
  authorizeHost,
  classifyAdapters,
  probeHostFacts,
  type HostAuthorization,
} from './host-authorization.js';
import { DnsRestoreJournal } from './dns-restore.js';
import {
  ControlConflictError,
  ControlForbiddenError,
  ControlServer,
  type ControlPort,
} from './control-server.js';
import { summarizeCapacitySession } from './capacity-control.js';
import { FileCapacityAuditLog } from './capacity-audit-log.js';
import {
  resolveCapacityDestinationTransferBytes,
  resolveControlSocketMode,
  resolveControlSocketPath,
  resolveRuntimeMode,
  resolveStateDirectory,
} from './daemon-config.js';
import { destinationWithRouteIntent } from './destination-route-intent.js';
import { createCapacityDaemonIntegration } from './capacity-daemon-integration.js';
import {
  GatewayFleetManager,
  GatewayRegistry,
  InMemoryGatewayFleetManager,
  InMemoryGatewayRegistry,
} from '@irp/gateway-registry';

const execFileAsync = promisify(execFile);

const OPERATION_TIMEOUT_MS = 5_000;

// ── Destination URL from environment ──────────────────────────────────────────
const configuredDestinationUrl = process.env.IRP_DESTINATION_URL;
const configuredDestination = configuredDestinationUrl
  ? (() => {
      try {
        const url = new URL(configuredDestinationUrl);
        return { hostname: url.hostname, port: url.port ? Number(url.port) : undefined };
      } catch {
        return undefined;
      }
    })()
  : undefined;

/** Longest the daemon waits for a running cycle to finish before exiting. */
const SHUTDOWN_DRAIN_MS = 20_000;

export class RuntimeDaemonHost {
  lifecycle: 'created' | 'initialized' | 'ready' | 'running' | 'stopping' | 'stopped' = 'created';
  /** Durable state root; undefined only for hermetic test runs that named no directory. */
  readonly stateDirectory = resolveStateDirectory(process.env);
  /**
   * Single-writer guard for the state directory (issue #734, gate G3). The durable JSON-lines
   * stores compact from their in-memory maps, so a second process sharing this directory would
   * silently drop this daemon's rows on its next rewrite. Taking the lock in a field initializer
   * — before the audit log, decision store, incident store, capacity stores and rollback journals
   * below — makes the one-writer precondition explicit: a second daemon fails closed here, naming
   * the live holder, before any durable store can open. The directory is created first so a fresh
   * host works; a lock left by a crashed process is reclaimed on the next start once its holder is
   * provably dead.
   */
  private readonly stateLock: StateDirectoryLockHandle | undefined = (() => {
    if (!this.stateDirectory) return undefined;
    mkdirSync(this.stateDirectory, { recursive: true, mode: 0o700 });
    return acquireStateDirectoryLock(this.stateDirectory);
  })();
  /**
   * Durable capacity audit sink (issue #463 gate G10). The runtime event sink retains events
   * only in a bounded in-memory buffer for the life of the process; this persists the same
   * curated capacity events to the host so the audit trail survives a restart. Undefined only
   * when no state directory is configured (hermetic tests).
   */
  private readonly capacityAuditLog = this.stateDirectory
    ? new FileCapacityAuditLog(join(this.stateDirectory, 'capacity-audit.jsonl'))
    : undefined;
  /** Fixed by daemon configuration. Nothing received over the control socket can change it. */
  readonly modeResolution = resolveRuntimeMode(process.env);
  /**
   * What this process is actually authorized to do: the operator's request intersected with
   * facts probed from the host (CAP_NET_ADMIN, iproute2, resolvectl, uid). Trust comes only from
   * here; a live request the host cannot honour degrades to safe and records why.
   */
  readonly authorization: HostAuthorization = authorizeHost(this.modeResolution, probeHostFacts());
  /**
   * Tunnel and gateway configuration, read once. Anything requested but not configurable is kept
   * as an error and reported by health; it is never silently treated as "not requested".
   */
  readonly networking: LinuxNetworkingEnvironment =
    process.platform === 'linux' ? readLinuxNetworkingEnvironment(process.env) : { errors: [] };
  readonly dnsProviders = createAllBuiltinProviders();
  readonly dns = new IntelligentDnsEngine(this.dnsProviders, {
    check: async (provider) => provider.health(),
  });
  readonly destinationProbe = configuredDestinationUrl
    ? new HttpAvailabilityProbe({ url: configuredDestinationUrl, timeoutMs: 5_000 })
    : undefined;
  /** The ports every host adds to the network control plane. */
  private readonly canonicalExtensions = {
    dns: {
      engine: this.dns,
      getActiveProviderId: () => this.dns.status().activeProviderId,
      applyProvider: async (provider: { id: string }) => this.applyDnsProvider(provider.id),
      verifyActiveServers: async (providerId: string) => this.verifyDnsServers(providerId),
    },
    ...(configuredDestination
      ? { destination: parseDestination(configuredDestination.hostname) }
      : {}),
    verifyDestination: async (destination: RoutingDestination) =>
      this.verifyRoutedDestination(destination),
  };
  /**
   * On Linux this one composition owns connectivity, routing, tunnel and gateway selection:
   * interface and route discovery via iproute2, route mutation through the kernel contract (only
   * when live mutation is explicitly enabled) and on-disk rollback records. Other platforms keep
   * empty managers, which report "no sources" rather than inventing any.
   */
  readonly linuxPlane =
    process.platform === 'linux'
      ? createLinuxNetworkControlPlane({
          enableLiveRouteMutation: this.authorization.liveActive,
          registerStarlink: process.env.IRP_STARLINK_ENABLED === '1',
          ...(this.stateDirectory ? { stateDirectory: this.stateDirectory } : {}),
          ...(this.networking.wireGuard ? { wireGuard: this.networking.wireGuard } : {}),
          ...(this.networking.torFallback
            ? { torFallback: {
                socksPort: this.networking.torFallback.socksPort,
                dataDirectoryRoot: join(this.stateDirectory ?? '/var/lib/irp', 'tor'),
              } }
            : {}),
          ...(this.networking.gatewaySelection
            ? { gatewaySelection: this.networking.gatewaySelection }
            : {}),
          ...(this.networking.uplinkFailover
            ? {
                uplinkFailover: {
                  ...this.networking.uplinkFailover,
                  startProbing: true,
                  // Synchronous availability answer: the transition stays pending in the
                  // failover owner until this scheduler exists and accepts the wake.
                  onActiveUplinkDown: () => {
                    const scheduler = this.scheduler;
                    if (!scheduler) return false;
                    void scheduler.wake();
                    return true;
                  },
                },
              }
            : {}),
          ...(this.networking.uplinkFailoverIPv6
            ? {
                uplinkFailoverIPv6: {
                  ...this.networking.uplinkFailoverIPv6,
                  startProbing: true,
                  // Synchronous availability answer: the transition stays pending in the
                  // failover owner until this scheduler exists and accepts the wake.
                  onActiveUplinkDown: () => {
                    const scheduler = this.scheduler;
                    if (!scheduler) return false;
                    void scheduler.wake();
                    return true;
                  },
                },
              }
            : {}),
          canonicalExtensions: this.canonicalExtensions,
        })
      : undefined;
  readonly connectivity = this.linuxPlane?.connectivity ?? new ConnectivityManager();
  readonly routing = this.linuxPlane?.routing ?? new RoutingEngine();
  readonly networkControlPlane: CanonicalNetworkControlPlane = this.linuxPlane?.controlPlane ?? {
    connectivity: this.connectivity,
    routing: this.routing,
    ...this.canonicalExtensions,
  };
  /** The configured tunnel; absent when none is configured. */
  readonly tunnelPlane =
    this.linuxPlane?.wireGuard?.controlPlane ??
    this.linuxPlane?.enrolledGateways?.controlPlane ??
    this.linuxPlane?.torIntegration?.controlPlane;
  readonly gatewaySelection = this.linuxPlane?.gatewayPlane;
  /**
   * Canonical gateway registry — no second inventory is maintained.
   * Reuses the registry from the gateway selection plane, which is the canonical
   * source of gateway metadata. If gateway selection is not configured, falls back
   * to an empty registry (provisioning will fail closed at acquisition).
   */
  readonly gatewayRegistry: GatewayRegistry =
    this.gatewaySelection?.gatewayRegistry ?? new InMemoryGatewayRegistry();
  /** Canonical fleet manager for live capacity checks and reservations. */
  readonly gatewayFleetManager: GatewayFleetManager =
    this.gatewaySelection?.gatewayFleetManager ??
    new InMemoryGatewayFleetManager(this.gatewayRegistry);
  /**
   * Authorized gateway IDs for shared-infrastructure acquisition, read at the moment a decision
   * needs them instead of frozen at startup.
   *
   * The operator's `IRP_GATEWAY_TRUSTED_SOURCE_IDS` list is configuration and never changes while
   * the process runs. The enrolled set does: the canonical enrollment source is re-read on every
   * call, so a gateway the operator newly trusts becomes acquirable without a daemon restart, and
   * withdrawing trust or an owner withdrawing consent removes it from acquisition immediately.
   * A source that cannot be read authorizes no enrolled gateway at all — the previous answer is
   * never reused — so an unreadable enrollment file fails closed rather than keeping a withdrawn
   * authorization alive.
   */
  readonly authorizedGatewayIds = (): readonly string[] => {
    const raw = process.env.IRP_GATEWAY_TRUSTED_SOURCE_IDS;
    const fromEnv = raw?.trim()
      ? raw
          .split(',')
          .map((id) => id.trim())
          .filter(Boolean)
      : [];
    // Enrolled gateways the operator trusts and whose owner consent is active are
    // authorized for shared-capacity acquisition by the same explicit decision.
    const enrolled = this.linuxPlane?.enrolledGateways;
    const fromEnrollment = enrolled ? enrolled.trustedGatewayIds() : [];
    return [...new Set([...fromEnv, ...fromEnrollment])];
  };
  /**
   * Capacity-provisioning integration wired to the canonical Linux control planes.
   * Initialized in the constructor after the runtime composition exists so it can
   * access the real PrivilegedMutationBoundary for decision-epoch fencing.
   */
  readonly capacityIntegration: ReturnType<typeof createCapacityDaemonIntegration>;
  /** The canonical adapter registry, including the capacity-provisioning adapter. */
  readonly adapterRegistry: RuntimeAdapterRegistry = createDefaultRuntimeAdapterRegistry(
    this.networkControlPlane,
  );
  private readonly dnsJournal = new DnsRestoreJournal(
    this.stateDirectory ? join(this.stateDirectory, 'dns-original.json') : undefined,
    async (file, args) => execFileAsync(file, [...args], { timeout: 5_000, maxBuffer: 64 * 1024 }),
  );
  /** Decision store: PostgreSQL when DATABASE_URL is set, file-based otherwise. */
  private readonly decisionStore = this.createDecisionStore();
  /** Incident store: PostgreSQL when DATABASE_URL is set, file-based otherwise. */
  private readonly incidentStore = this.createIncidentStore();

  private createDecisionStore(): DecisionStore | undefined {
    const databaseUrl = process.env.DATABASE_URL;
    if (databaseUrl) {
      try {
        const url = new URL(databaseUrl);
        // Only enable SSL for production (postgresql:// with explicit sslmode=require)
        // or when explicitly configured via IRP_DB_SSL=true. Local/test postgres typically
        // doesn't support SSL.
        const ssl =
          process.env.IRP_DB_SSL === 'true' || url.searchParams.get('sslmode') === 'require';
        return new PostgresDecisionStore({
          host: url.hostname,
          port: Number(url.port) || 5432,
          database: url.pathname.replace(/^\//, ''),
          user: url.username,
          password: url.password,
          ssl,
        });
      } catch {
        // Fall through to file store below
      }
    }
    return this.stateDirectory
      ? new FileDecisionStore(join(this.stateDirectory, 'decisions.jsonl'))
      : undefined;
  }

  private createIncidentStore(): IncidentStore | undefined {
    const databaseUrl = process.env.DATABASE_URL;
    if (databaseUrl) {
      try {
        const url = new URL(databaseUrl);
        const ssl =
          process.env.IRP_DB_SSL === 'true' || url.searchParams.get('sslmode') === 'require';
        return new PostgresIncidentStore({
          host: url.hostname,
          port: Number(url.port) || 5432,
          database: url.pathname.replace(/^\//, ''),
          user: url.username,
          password: url.password,
          ssl,
        });
      } catch {
        // Fall through to file store below
      }
    }
    return this.stateDirectory
      ? new FileIncidentStore(join(this.stateDirectory, 'incidents.jsonl'))
      : undefined;
  }
  routeRecovery: LinuxRecoveryReport['routes'];
  gatewayRecovery: LinuxRecoveryReport['gateway'];
  /** Logical customer device ID → network source ID mapping. */
  private readonly deviceSessions = new Map<string, string>();
  /** Last control-plane policy fetched for this device; it can only restrict the host's own mode. */
  private remotePolicy: RemoteDevicePolicy | undefined;
  private controlServer: ControlServer | undefined;
  readonly observer = new LinuxObservationProvider(this.connectivity);
  readonly decisionProvider = new CanonicalDecisionProvider(undefined, {
    pathEvidence: {
      evaluate: async (context) => this.evaluatePathEvidence(context),
    },
  });
  readonly composition = createCanonicalRuntime({
    executionMode: 'real',
    observationProviders: [this.observer, ...(this.linuxPlane?.observationProviders ?? [])],
    runtimeId: 'daemon-runtime',
    hostTrust: this.authorization.trust,
    decisionProvider: this.decisionProvider,
    ...(this.decisionStore ? { decisionStore: this.decisionStore } : {}),
    ...(this.incidentStore ? { incidentStore: this.incidentStore } : {}),
    networkControlPlane: this.networkControlPlane,
    adapters: this.adapterRegistry,
  });
  readonly runtime = this.composition.runtime;
  readonly plugins = new PluginHost([]);
  // Advisory-only: recommendations cannot execute through this host. Any
  // mutation must enter ResilienceRuntime's canonical safety/transaction path.
  readonly autoOptimization = new AutoOptimizationHost();

  // Network security protection engine (Phase 18)
  readonly securityEngine: NetworkSecurityProtectionEngine;
  readonly trafficProtectionPolicy: TrafficProtectionPolicy;
  readonly killSwitchAdapter: Phase18KillSwitch;

  readonly scheduler: RuntimeScheduler;
  /**
   * Bounded closed-loop controller (Phase 78 / issue #11).
   *
   * This is the only repetition authority over the canonical runtime cycle.
   * It owns no decision, policy, execution, or safety semantics — those stay
   * owned by `ResilienceRuntime`. Bounds and stop conditions come from
   * environment-configured, validated options (IRP_LOOP_*). Safe-by-default
   * behavior remains one cycle per invocation when nothing is configured.
   */
  readonly closedLoop: BoundedClosedLoopController;
  private readonly closedLoopAbortController: AbortController;

  constructor(config: Partial<RuntimeSchedulerConfig> = {}) {
    // Initialize capacity-provisioning integration after the runtime composition exists,
    // so it can access the real PrivilegedMutationBoundary for decision-epoch fencing.
    // Reuse the canonical gateway registry and fleet manager from the gateway selection plane
    // (this.gatewayRegistry / this.gatewayFleetManager). Never create a second registry
    // when one already exists.
    const destinationTransferBytes = resolveCapacityDestinationTransferBytes(process.env);
    this.capacityIntegration = createCapacityDaemonIntegration({
      tunnelPlane: this.tunnelPlane ?? undefined,
      routing: this.routing,
      networkControlPlane: this.networkControlPlane,
      gatewaySelection: this.gatewaySelection ?? undefined,
      stateDirectory: this.stateDirectory ?? undefined,
      registry: this.gatewayRegistry,
      fleetManager: this.gatewayFleetManager,
      authorizedGatewayIds: this.authorizedGatewayIds,
      runtimeId: 'daemon-capacity',
      netns: undefined,
      ...(destinationTransferBytes !== undefined ? { destinationTransferBytes } : {}),
      mutationBoundary: this.composition.runtime.mutationBoundary,
      // Production live mode requires durable session, allocation, entitlement and usage-ledger
      // stores. The integration validates each durable store before provisioning can start and
      // fails startup closed when one is missing or unreadable.
      requireDurableStores: this.authorization.effectiveMode === 'live',
    });
    // Register the capacity-provisioning adapter in the canonical adapter registry so
    // the CoordinatedActionExecutor can discover and invoke it through the
    // PrivilegedMutationBoundary.
    this.capacityIntegration.registerIn(this.adapterRegistry);

    this.scheduler = new RuntimeScheduler(this.runtime, {
      enabled: false,
      mode: this.effectiveCycleMode(),
      cycleIntervalMs: 30_000,
      maxConcurrentCycles: 1,
      // 1 s cooldown keeps wake-on-uplink-down latency inside the failover budget;
      // the 10 s execution budget still bounds total cycle work.
      cooldownMs: 1_000,
      executionBudgetMs: 10_000,
      ...config,
    });

    // Initialize traffic protection policy (Phase 18)
    this.trafficProtectionPolicy = createTrafficProtectionPolicy({
      version: 'daemon-runtime',
      securityProfile: 'secure',
      ...protectionProfileDefaults('secure'),
      requireTunnel: process.env.IRP_TUNNEL_ENABLED === '1',
      requireSecureDns: true,
      killSwitchRequired: process.env.IRP_TUNNEL_ENABLED === '1',
      blockOnDnsLeak: true,
      blockOnRouteLeak: true,
      blockOnTunnelFailure: true,
    });

    // Create event bus adapter for security engine
    const securityEventBus: {
      publish: (event: {
        id: string;
        type: string;
        aggregateId: string;
        occurredAt: Date;
        payload: Readonly<Record<string, unknown>>;
        metadata?: Record<string, string>;
      }) => Promise<void>;
    } = {
      publish: async (event) => {
        await this.runtime.events.emit(event.type, event.payload);
      },
    };

    // Create metrics adapter for security engine
    const securityMetrics: {
      record: (name: string, value: number, labels?: Record<string, string>) => void;
    } = {
      record: (name: string, value: number, _labels?: Record<string, string>) => {
        this.runtime.telemetry.increment(name, value);
      },
    };

    // Create kill switch adapter that wraps the tunnel's nftables kill switch
    const tunnelPlane = this.tunnelPlane;
    const tunnelKillSwitch = tunnelPlane?.configured ? tunnelPlane.getKillSwitch() : undefined;
    this.killSwitchAdapter =
      tunnelKillSwitch && tunnelPlane
        ? {
            prepare: async () => {
              const status = await tunnelKillSwitch.status('daemon-tunnel');
              if (status === 'enabled') return 'enabled' as const;
              if (status === 'disabled') return 'disabled' as const;
              return 'unavailable' as const;
            },
            enable: async () => {
              const activeTunnel = tunnelPlane.activeTunnel;
              if (activeTunnel) {
                await tunnelKillSwitch.enable(activeTunnel);
                return 'enabled' as const;
              }
              return 'failed' as const;
            },
            disable: async () => {
              const activeTunnel = tunnelPlane.activeTunnel;
              if (activeTunnel) {
                await tunnelKillSwitch.disable(activeTunnel);
                return 'disabled' as const;
              }
              return 'unavailable' as const;
            },
            status: async () => {
              const activeTunnel = tunnelPlane.activeTunnel;
              if (activeTunnel) {
                const status = await tunnelKillSwitch.status(activeTunnel);
                if (status === 'enabled') return 'enabled' as const;
                if (status === 'disabled') return 'disabled' as const;
                return 'degraded' as const;
              }
              return 'disabled' as const;
            },
            validate: async () => {
              const activeTunnel = tunnelPlane.activeTunnel;
              if (!activeTunnel) return false;
              const status = await tunnelKillSwitch.status(activeTunnel);
              return status === 'enabled';
            },
          }
        : {
            prepare: async () => 'unavailable' as const,
            enable: async () => 'failed' as const,
            disable: async () => 'unavailable' as const,
            status: async () => 'unavailable' as const,
            validate: async () => false,
          };

    // Phase 78 / issue #11: the daemon exposes the canonical bounded closed
    // loop as the production repetition authority. Bounds come from validated
    // environment configuration; there is no default autonomous loop.
    this.closedLoopAbortController = new AbortController();
    this.closedLoop = new BoundedClosedLoopController(this.runtime);

    // Initialize network security protection engine
    this.securityEngine = new NetworkSecurityProtectionEngine(
      securityEventBus,
      securityMetrics,
      this.killSwitchAdapter,
      undefined, // platform adapter
    );
  }

  /**
   * Validated closed-loop options built from daemon environment configuration.
   * Values are validated so the loop cannot silently run unbounded.
   */
  getClosedLoopOptions(): ClosedLoopOptions {
    const maxCyclesRaw = process.env.IRP_LOOP_MAX_CYCLES;
    const intervalMsRaw = process.env.IRP_LOOP_INTERVAL_MS;
    const stopWhenHealthyRaw = process.env.IRP_LOOP_STOP_WHEN_HEALTHY;
    if (
      maxCyclesRaw === undefined &&
      intervalMsRaw === undefined &&
      stopWhenHealthyRaw === undefined
    )
      // The loop runs in the mode this host is actually authorized for — the same
      // effective mode the scheduler uses. Omitting it made the loop observe-only
      // (context default 'safe') even on a live-authorized host.
      return {
        mode: this.effectiveCycleMode(),
        signal: this.closedLoopAbortController.signal,
      };
    // Validate inputs. Out-of-range or invalid values fail closed by throwing —
    // the controller's own bound checks (`assertIntegerInRange`) already provide
    // the runtime guarantee; we mirror that for early validation.
    const maxCycles = maxCyclesRaw === undefined ? 1 : Number(maxCyclesRaw);
    if (!Number.isInteger(maxCycles) || maxCycles < 1 || maxCycles > 10)
      throw new RangeError(`IRP_LOOP_MAX_CYCLES must be an integer 1-10, got: ${maxCyclesRaw}`);
    const intervalMs = intervalMsRaw === undefined ? 0 : Number(intervalMsRaw);
    if (!Number.isInteger(intervalMs) || intervalMs < 0)
      throw new RangeError(
        `IRP_LOOP_INTERVAL_MS must be a non-negative integer, got: ${intervalMsRaw}`,
      );
    if (
      stopWhenHealthyRaw !== undefined &&
      stopWhenHealthyRaw !== '0' &&
      stopWhenHealthyRaw !== '1'
    )
      throw new RangeError(
        `IRP_LOOP_STOP_WHEN_HEALTHY must be '0' or '1', got: ${stopWhenHealthyRaw}`,
      );
    const stopWhenHealthy = stopWhenHealthyRaw === undefined ? true : stopWhenHealthyRaw === '1';
    return {
      mode: this.effectiveCycleMode(),
      maxCycles,
      intervalMs,
      stopWhenHealthy,
      signal: this.closedLoopAbortController.signal,
    };
  }

  /**
   * Drives the canonical bounded closed loop using validated configuration.
   * Callers must handle `RangeError` from invalid configuration.
   * Ensures durable stores are initialized before the first cycle.
   */
  async runClosedLoop(): Promise<ReturnType<BoundedClosedLoopController['run']>> {
    if (this.lifecycle === 'created') {
      await this.initialize();
    }
    return this.closedLoop.run(this.getClosedLoopOptions());
  }

  /** Abort the in-flight (or next) closed-loop cycle cooperatively. */
  abortClosedLoop(): void {
    this.closedLoopAbortController.abort();
  }

  private async evaluatePathEvidence(
    context: RuntimeContext,
  ): Promise<PathStrategyEvidence | undefined> {
    const destinationValue =
      context.observationSnapshot?.observations
        .map((observation) => observation.metadata.destination)
        .find((value): value is string => typeof value === 'string' && value.length > 0) ??
      context.compiledIntent?.target.destination ??
      context.compiledIntent?.target.hostname ??
      configuredDestination?.hostname;
    if (!destinationValue) return undefined;
    const destinationObservation = context.observationSnapshot?.observations.find(
      (observation) => observation.metadata.destination === destinationValue,
    );
    const observedRouteIntent = destinationObservation?.metadata.routeIntent;
    const routeIntent = context.compiledIntent?.constraints.routeIntent ?? observedRouteIntent;
    await this.connectivity.discoverResources();
    const destination = destinationWithRouteIntent(destinationValue, routeIntent);
    const decision = await this.routing.simulateRouting({
      destination,
      connectivitySources: this.connectivity.getAvailableSources(),
    });
    const current = decision.plan.currentPath;
    const selected = decision.selected;
    const currentScore = current
      ? decision.candidates.find((candidate) => candidate.path.id === current.id)?.totalScore
      : undefined;
    const selectedScore = selected?.totalScore;
    const currentFailureDomains = current ? failureDomains(current) : [];
    const candidates = decision.candidates.map((candidate) => ({
      id: candidate.path.id,
      type: candidate.path.type,
      ...(candidate.totalScore === undefined ? {} : { score: candidate.totalScore }),
      state: candidate.path.state,
      failureDomains: failureDomains(candidate.path),
    }));
    const alternativeDomains = new Set(
      decision.candidates
        .filter(
          (candidate) => candidate.path.id !== current?.id && candidate.eligibility !== 'rejected',
        )
        .flatMap((candidate) => failureDomains(candidate.path)),
    );
    if (!selected || selectedScore === undefined) {
      return {
        destination: destinationValue,
        recommendation: 'unavailable',
        ...(current?.id ? { currentPathId: current.id } : {}),
        ...(currentScore === undefined ? {} : { currentScore }),
        candidatePaths: candidates,
        diverseAlternativeCount: 0,
        confidence: 0,
        expectedBenefit: 0,
        risk: 1,
        explanation: ['routing engine found no eligible destination path'],
      };
    }
    const improvement = currentScore === undefined ? selectedScore : selectedScore - currentScore;
    const currentCandidate = current
      ? decision.candidates.find((candidate) => candidate.path.id === current.id)
      : undefined;
    const currentRejected = currentCandidate?.eligibility === 'rejected';
    // A policy-rejected current path must be left even when its old score was numerically
    // competitive; hysteresis applies only between candidates that remain eligible.
    const switching =
      selected.path.id !== current?.id &&
      (currentRejected || improvement >= this.routing.config.hysteresis);
    const selectedDomains = new Set(failureDomains(selected.path));
    const diverseAlternativeCount = decision.candidates.filter(
      (candidate) =>
        candidate.path.id !== selected.path.id &&
        candidate.eligibility !== 'rejected' &&
        failureDomains(candidate.path).some((domain) => !selectedDomains.has(domain)),
    ).length;
    return {
      destination: destinationValue,
      recommendation: switching ? 'switch' : 'remain',
      ...(current?.id ? { currentPathId: current.id } : {}),
      selectedPathId: selected.path.id,
      ...(currentScore === undefined ? {} : { currentScore }),
      selectedScore,
      candidatePaths: candidates,
      diverseAlternativeCount,
      confidence: Math.max(0, Math.min(1, selectedScore / 100)),
      expectedBenefit: Math.max(0, Math.min(1, improvement / 100)),
      risk: switching && diverseAlternativeCount === 0 ? 0.45 : 0.2,
      explanation: [
        decision.plan.reason,
        ...(currentRejected ? ['current path is rejected by an active routing policy'] : []),
        `routing candidates: ${candidates.length}`,
        `failure-domain-diverse alternatives: ${diverseAlternativeCount}`,
        ...(currentFailureDomains.length
          ? [`current failure domains: ${currentFailureDomains.join(',')}`]
          : []),
        ...(alternativeDomains.size
          ? [`alternative domains: ${[...alternativeDomains].join(',')}`]
          : []),
      ],
    };
  }
  /** Destination verification for route and failover changes, scoped to the configured URL. */
  private async verifyRoutedDestination(destination: RoutingDestination) {
    if (!this.destinationProbe || !configuredDestination)
      return { status: 'unknown' as const, reason: 'IRP_DESTINATION_URL is not configured' };
    if (destination.kind === 'hostname' && destination.value !== configuredDestination.hostname)
      return {
        status: 'failed' as const,
        reason: 'destination is outside configured probe scope',
      };
    const controller = new AbortController();
    try {
      const result = await withOperationTimeout(
        'destination-probe',
        this.destinationProbe.execute({
          signal: controller.signal,
          now: () => new Date().toISOString(),
        }),
        5_000,
        controller.signal,
      );
      return {
        status: result.success ? ('reachable' as const) : ('failed' as const),
        latencyMs: result.latencyMs,
        ...(result.error ? { reason: result.error } : {}),
      };
    } finally {
      controller.abort();
    }
  }
  private async applyDnsProvider(providerId: string): Promise<void> {
    const provider = this.dnsProviders.find((candidate) => candidate.id === providerId);
    if (!provider) throw new Error(`Unknown DNS provider: ${providerId}`);
    const negotiation = this.platformNegotiation(['dns.write']);
    if (negotiation.denied.length > 0) throw new Error(negotiation.reasons.join('; '));
    const active = this.connectivity.getActiveSource();
    const interfaceName = active?.interfaceName;
    if (process.platform !== 'linux' || !interfaceName)
      throw new Error('live DNS switching requires a discovered Linux network interface');
    const servers = provider.metadata().endpoints.ipv4;
    if (servers.length === 0)
      throw new Error(`DNS provider ${providerId} has no IPv4 resolver endpoints`);
    await this.dnsJournal.captureBeforeChange(interfaceName);
    await execFileAsync('resolvectl', ['dns', interfaceName, ...servers], {
      timeout: 5_000,
      maxBuffer: 64 * 1024,
    });
    // The command succeeding is not the change landing: read the link's resolvers back
    // and refuse to report the switch until they match the provider's endpoints.
    const readback = await this.dnsJournal.readServers(interfaceName);
    if (readback.length !== servers.length || !servers.every((server) => readback.includes(server)))
      throw new Error(
        `DNS readback for ${interfaceName} (${readback.join(', ') || 'none'}) does not match provider ${providerId} endpoints (${servers.join(', ')})`,
      );
    this.dns.selectProvider(providerId);
  }

  /**
   * DNS postcondition for the canonical adapter: the active link's resolvers, read back
   * from `resolvectl`, are exactly the named provider's IPv4 endpoints.
   */
  private async verifyDnsServers(providerId: string): Promise<boolean> {
    const provider = this.dnsProviders.find((candidate) => candidate.id === providerId);
    if (!provider || process.platform !== 'linux') return false;
    const interfaceName = this.connectivity.getActiveSource()?.interfaceName;
    if (!interfaceName) return false;
    const expected = provider.metadata().endpoints.ipv4;
    if (expected.length === 0) return false;
    const readback = await this.dnsJournal.readServers(interfaceName);
    return (
      readback.length === expected.length && expected.every((server) => readback.includes(server))
    );
  }

  /**
   * Resolves a logical customer device ID or a direct network source ID to a
   * connectivity source ID. Logical device IDs are mapped via the device
   * session registry established on connect; direct source IDs (e.g.
   * `linux-host:wlp0s20f3`) are matched against discovered sources.
   */
  private resolveDeviceSourceId(deviceId: string): string | undefined {
    // Direct source ID match (e.g. "linux-host:wlp0s20f3" or "wlp0s20f3")
    const sources = this.connectivity.getAvailableSources();
    const direct = sources.find((s) => s.id === deviceId || s.sourceId === deviceId);
    if (direct) return direct.sourceId;
    // Logical device ID → source ID mapping from the device session registry
    return this.deviceSessions.get(deviceId);
  }

  /**
   * Verifies that the configured external destination is reachable through the
   * given connectivity source. Returns the verification result; never throws
   * on probe failure — the caller decides how to treat an unreachable
   * destination.
   */
  private async verifyExternalDestination(_sourceId: string): Promise<{
    status: 'reachable' | 'failed' | 'unknown';
    reason: string | undefined;
    latencyMs: number;
  }> {
    if (!this.destinationProbe || !configuredDestination) {
      return { status: 'unknown', reason: 'IRP_DESTINATION_URL is not configured', latencyMs: 0 };
    }
    const start = Date.now();
    try {
      const controller = new AbortController();
      const result = await Promise.race([
        this.destinationProbe.execute({
          signal: controller.signal,
          now: () => new Date().toISOString(),
        }),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('destination probe timeout')), 5000),
        ),
      ]);
      controller.abort();
      return {
        status: result.success ? 'reachable' : 'failed',
        reason: result.error,
        latencyMs: result.latencyMs ?? Date.now() - start,
      };
    } catch (error) {
      return {
        status: 'failed',
        reason: error instanceof Error ? error.message : 'destination probe failed',
        latencyMs: Date.now() - start,
      };
    }
  }

  /**
   * Linux capability negotiation stays inside the canonical runtime boundary.
   * The daemon advertises and checks only capabilities implemented by its
   * OS-specific adapters; unsupported work is denied with an explicit reason
   * instead of executing through another path.
   */
  platformNegotiation(
    requestedCapabilities: readonly string[] = this.runtime
      .capabilities()
      .flatMap((descriptor) => [...descriptor.capabilities]),
  ) {
    return negotiatePlatformCapabilities('linux', requestedCapabilities);
  }
  /** Startup dependency failures are visible to operators; they never masquerade as healthy probes. */
  private readonly startupWarnings: string[] = [];
  /** What is missing for the WireGuard gateway, found before anything is established. */
  provisioning: LinuxProvisioningReport | undefined;

  async initialize() {
    // Initialize durable stores before any cycle can run. When DATABASE_URL is
    // configured, PostgreSQL stores must be initialized (schema migration,
    // connection pool) before the runtime can use them. Failure to initialize
    // is surfaced immediately - the daemon fails closed rather than silently
    // falling back to volatile in-memory storage.
    if (this.decisionStore && 'initialize' in this.decisionStore) {
      await (this.decisionStore as { initialize: () => Promise<void> }).initialize();
    }
    if (this.incidentStore && 'initialize' in this.incidentStore) {
      await (this.incidentStore as { initialize: () => Promise<void> }).initialize();
    }

    // Before anything observes or mutates: reconcile what a previous process left behind.
    // Failures are surfaced, not swallowed.
    await this.recoverInterruptedState();

    // Capacity sessions are reconciled after route/gateway recovery so the capacity tunnel
    // adoption can detect a gateway ownership conflict instead of sharing a tunnel. This
    // only runs in live mode because it re-installs routes and resumes real metering.
    if (this.authorization.liveActive) {
      try {
        const reports = await withOperationTimeout(
          'startup-capacity-recovery',
          this.capacityIntegration.service.recoverActiveSessions(),
          OPERATION_TIMEOUT_MS,
        );
        for (const report of reports) {
          if (report.outcome === 'failed') {
            this.startupWarnings.push(
              `capacity-recovery:${report.sessionId}: ${report.reason ?? 'unknown failure'}`,
            );
          }
        }
      } catch (error) {
        this.startupWarnings.push(
          `capacity-recovery: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    // Startup must remain observable even when the host has no network or a platform
    // probe hangs. Bound discovery and DNS evaluation independently and run them in
    // parallel; a timeout degrades startup evidence but must not prevent the local
    // control socket from becoming usable. The observation provider applies the same
    // deadline when discovery is retried during a runtime cycle.
    const runStartupProbe = async <T>(name: string, run: () => Promise<T>): Promise<void> => {
      try {
        await withOperationTimeout(
          `startup-${name}`,
          Promise.resolve().then(run),
          OPERATION_TIMEOUT_MS,
        );
      } catch (error) {
        this.startupWarnings.push(
          `${name}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    };
    await Promise.all([
      runStartupProbe('connectivity-discovery', () => this.connectivity.discoverResources()),
      runStartupProbe('dns-evaluation', () => this.dns.evaluate()),
    ]);
    this.lifecycle = 'ready';
  }
  /**
   * Undoes changes that were issued but never verified, and re-adopts a committed gateway. A
   * simulation start changes nothing and leaves both records for a later start.
   */
  private async recoverInterruptedState(): Promise<void> {
    for (const error of this.networking.errors)
      this.startupWarnings.push(`configuration: ${error}`);
    if (process.platform === 'linux') {
      this.provisioning = await diagnoseLinuxProvisioning({
        env: process.env,
        configurationErrors: this.networking.errors,
        credentialRef:
          this.networking.wireGuard?.configuration.credentialRef ??
          process.env.IRP_WIREGUARD_CREDENTIAL_REF?.trim(),
        liveActive: this.authorization.liveActive,
      });
      // The configuration errors are already warned about above.
      for (const problem of this.provisioning.problems)
        if (problem.code !== 'invalid-configuration')
          this.startupWarnings.push(`provisioning: ${problem.message}`);
      for (const warning of this.provisioning.warnings)
        this.startupWarnings.push(`provisioning: ${warning}`);
    }
    const mayChangeHost = this.authorization.effectiveMode !== 'simulation';
    if (mayChangeHost) await this.restoreDns('startup-recovery');
    if (!this.linuxPlane) return;
    // Tor has its own managed child process and private data directories. Reconcile only
    // directories carrying our authenticated runtime markers before the scheduler can
    // nominate the provider; never run orphan cleanup when Tor was not explicitly enabled.
    if (this.linuxPlane.torIntegration) {
      try {
        const removed = await this.linuxPlane.torIntegration.recover();
        if (removed) await this.runtime.events.emit('daemon.tor-fallback-orphan-recovered', {});
      } catch (error) {
        this.startupWarnings.push(
          `tor-recovery: ${error instanceof Error ? error.message : String(error)}`,
        );
        await this.runtime.events.emit('daemon.tor-fallback-recovery-failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    try {
      const recovery = await this.linuxPlane.recover({
        recoverRoutes: mayChangeHost,
        allowGatewayMutation: this.authorization.liveActive,
      });
      this.routeRecovery = recovery.routes;
      this.gatewayRecovery = recovery.gateway;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.startupWarnings.push(`recovery: ${reason}`);
      await this.runtime.events.emit('daemon.recovery-failed', { error: reason });
      return;
    }
    const r = this.routeRecovery;
    if (r && (r.rolledBack.length || r.failed.length || r.corrupt.length || r.pruned.length))
      await this.runtime.events.emit('daemon.route-recovery', {
        rolledBack: r.rolledBack,
        failed: r.failed,
        corrupt: r.corrupt,
        pruned: r.pruned,
      });
    const gateway = this.gatewayRecovery;
    if (gateway && gateway.outcome !== 'none') {
      if (gateway.outcome === 'failed' || gateway.outcome === 'pending')
        this.startupWarnings.push(`gateway recovery ${gateway.outcome}: ${gateway.reason ?? ''}`);
      await this.runtime.events.emit('daemon.gateway-recovery', { ...gateway });
    }
  }
  async start() {
    if (this.lifecycle === 'created') await this.initialize();
    await this.plugins.start();
    this.lifecycle = 'running';
    this.scheduler.start();
  }

  /** Starts the control socket when a path is configured (owner-only unless configured otherwise). */
  async startControl(
    socketPath = resolveControlSocketPath(process.env),
  ): Promise<string | undefined> {
    if (!socketPath) return undefined;
    this.controlServer = new ControlServer(socketPath, this.controlPort(), {
      socketMode: resolveControlSocketMode(process.env),
    });
    await this.controlServer.start();
    return socketPath;
  }

  /**
   * Connect a logical customer device through the canonical connectivity lifecycle.
   *
   * Maps the logical device ID to a network source ID, activates the source through
   * `ConnectivityManager.activateSource()` (prepare → activate → verify → commit),
   * verifies the external destination, and records the device-session mapping.
   * Returns the verified connection outcome — never a merely requested state.
   */
  private async connectDeviceSource(deviceId: string): Promise<{
    deviceId: string;
    sourceId: string;
    connected: boolean;
    transition: import('@irp/connectivity').ConnectionTransition;
    destination: {
      status: 'reachable' | 'failed' | 'unknown';
      reason: string | undefined;
      latencyMs: number;
    };
  }> {
    const sourceId = this.resolveDeviceSourceId(deviceId);
    if (!sourceId) {
      // Logical device not yet mapped: auto-discover the primary available source.
      const sources = this.connectivity.getAvailableSources();
      if (sources.length === 0) {
        throw new Error(`No available connectivity source for device: ${deviceId}`);
      }
      const primary = sources[0];
      if (!primary) throw new Error(`No available connectivity source for device: ${deviceId}`);
      this.deviceSessions.set(deviceId, primary.sourceId);
      return this.connectDeviceSource(primary.sourceId);
    }
    // If called with a logical device ID, recurse with the resolved source ID.
    if (sourceId !== deviceId) {
      return this.connectDeviceSource(sourceId);
    }
    // Direct source ID: activate through the full ConnectivityManager lifecycle
    // (prepare → activate → verify → commit), then verify the external destination.
    const sources = this.connectivity.getAvailableSources();
    const source = sources.find((s) => s.sourceId === sourceId);
    if (!source) throw new Error(`Connectivity source not found: ${sourceId}`);
    const provider = this.connectivity.getProviders().find((p) => p.id === source.providerId);
    if (!provider) throw new Error(`Provider not found: ${source.providerId}`);
    if (!provider.capabilities(source.id).includes('activate')) {
      throw new Error(`Source does not support activation: ${sourceId}`);
    }
    const transition = await this.connectivity.activateSource(sourceId, 'manual-request');
    const destination = await this.verifyExternalDestination(sourceId);
    let connected = false;
    let logicalId: string | undefined;
    if (transition.status === 'committed' && destination.status === 'reachable') {
      connected = true;
      logicalId = [...this.deviceSessions.entries()].find(([, sid]) => sid === sourceId)?.[0];
      if (logicalId) this.deviceSessions.set(logicalId, sourceId);
    } else {
      // Rollback: destination unreachable after activation — deactivate the source.
      if (transition.status === 'committed') {
        try {
          await this.connectivity.deactivateSource(sourceId);
        } catch {
          // Best-effort rollback; report the failure regardless.
        }
      }
    }
    await this.runtime.events.emit('daemon.device-connected', {
      deviceId: logicalId ?? deviceId,
      sourceId,
      transition,
      destination,
      connected,
    });
    return {
      deviceId: logicalId ?? deviceId,
      sourceId,
      connected,
      transition,
      destination,
    };
  }

  /**
   * Disconnect a logical customer device and clean up its connectivity session.
   *
   * Deactivates the active source if it matches, removes the device-session mapping,
   * and returns the verified disconnection outcome.
   */
  private async disconnectDeviceSource(deviceId: string): Promise<{
    deviceId: string;
    sourceId: string;
    connected: boolean;
  }> {
    const sourceId = this.resolveDeviceSourceId(deviceId);
    if (!sourceId) throw new Error(`Device not found: ${deviceId}`);
    // If called with a logical device ID, recurse with the resolved source ID.
    if (sourceId !== deviceId) {
      return this.disconnectDeviceSource(sourceId);
    }
    // Direct source ID: deactivate the active source if it matches.
    const sources = this.connectivity.getAvailableSources();
    const source = sources.find((s) => s.sourceId === sourceId);
    let deactivated = false;
    let deactivateError: string | undefined;
    if (source && source.active) {
      try {
        await this.connectivity.deactivateSource(sourceId);
        deactivated = true;
      } catch (err) {
        // Linux host interfaces cannot be brought down without CAP_NET_ADMIN;
        // the provider's deactivate() reports this. We still clear the logical
        // session and report the outcome honestly.
        deactivateError = err instanceof Error ? err.message : String(err);
      }
    }
    // Remove the device session mapping.
    const logicalId = [...this.deviceSessions.entries()].find(([, sid]) => sid === sourceId)?.[0];
    if (logicalId) this.deviceSessions.delete(logicalId);
    await this.runtime.events.emit('daemon.device-disconnected', {
      deviceId: logicalId ?? deviceId,
      sourceId,
      deactivated,
      deactivateError,
    });
    return {
      deviceId: logicalId ?? deviceId,
      sourceId,
      connected: false,
      ...(deactivateError ? { deactivateError } : {}),
    };
  }

  /**
   * The mode a runtime cycle may run in: the host-authorized effective mode, further narrowed to
   * `safe` when the control plane pushed `autonomousMode: false`. Never elevates.
   */
  private effectiveCycleMode(): RuntimeMode {
    return resolveRestrictedCycleMode(
      this.authorization.effectiveMode,
      this.remotePolicy?.autonomousMode,
    );
  }

  /**
   * Applies a control-plane policy as an upper bound. The pushed value cannot enable live
   * mutation, grant capabilities or change the host's fixed authorization; it can only narrow
   * scheduled/closed-loop cycles. A malformed value is refused by `parseRemoteDevicePolicy` before
   * reaching here, and startup/recovery behavior is unaffected.
   */
  applyRemoteDevicePolicy(policy: RemoteDevicePolicy): {
    readonly changed: boolean;
    readonly effectiveMode: RuntimeMode;
  } {
    const previous = this.remotePolicy;
    const changed =
      previous?.autonomousMode !== policy.autonomousMode ||
      previous?.policyVersion !== policy.policyVersion;
    this.remotePolicy = { ...policy };
    const effectiveMode = this.effectiveCycleMode();
    this.scheduler.config.mode = effectiveMode;
    return { changed, effectiveMode };
  }

  private assertRunning(): void {
    if (this.lifecycle !== 'running')
      throw new ControlConflictError(`daemon is ${this.lifecycle}; retry when it is running`);
  }

  private assertCapacityMutationAuthorized(): void {
    this.assertRunning();
    if (!this.authorization.liveActive) {
      throw new ControlForbiddenError(
        `capacity mutations require live host authorization; the daemon effective mode is ${this.authorization.effectiveMode}`,
      );
    }
  }

  private capacitySessionNotFound(sessionId: string): Error {
    return Object.assign(new Error(`capacity session ${sessionId} not found`), { status: 404 });
  }

  private mapCapacityOperationError(error: unknown): Error {
    if ((error as { status?: number } | undefined)?.status !== undefined) {
      return error instanceof Error ? error : new Error(String(error));
    }
    const message = error instanceof Error ? error.message : String(error);
    if (
      /in progress/.test(message) ||
      /only an active, degraded or draining session/.test(message)
    ) {
      return new ControlConflictError(message);
    }
    return error instanceof Error ? error : new Error(message);
  }

  private async capacityStatus() {
    const sessions = await this.capacityIntegration.service.listSessions();
    const byState: Record<string, number> = {};
    let usageGaps = 0;
    let networkCleanupRequired = 0;
    let failedRollbacks = 0;
    let operatorActionRequired = 0;
    for (const session of sessions) {
      byState[session.state] = (byState[session.state] ?? 0) + 1;
      if (session.usageGap) usageGaps += 1;
      const releasedWithoutNetworkCleanup =
        session.state === 'RELEASED' &&
        session.tunnelId !== undefined &&
        session.rollbackResult?.success !== true;
      if (releasedWithoutNetworkCleanup) networkCleanupRequired += 1;
      const rollbackFailed =
        session.state === 'FAILED' && session.rollbackResult?.success === false;
      if (rollbackFailed) failedRollbacks += 1;
      if (
        session.usageGap ||
        releasedWithoutNetworkCleanup ||
        rollbackFailed ||
        session.state === 'DEGRADED' ||
        session.state === 'DRAINING' ||
        session.state === 'ACQUIRING'
      ) {
        operatorActionRequired += 1;
      }
    }
    return {
      persistent: this.stateDirectory !== undefined,
      liveAuthorized: this.authorization.liveActive,
      // Issuer-file configuration only (booleans/counts, never file contents): whether
      // fresh gateway evidence and plan-issued entitlements can reach provisioning.
      capacityEvidenceConfigured:
        this.networking.gatewaySelection?.capacityEvidenceFile !== undefined,
      entitlementFileConfigured: this.networking.gatewaySelection?.entitlementFile !== undefined,
      authorizedGateways: this.authorizedGatewayIds().length,
      total: sessions.length,
      byState,
      active: byState.ACTIVE ?? 0,
      degraded: byState.DEGRADED ?? 0,
      draining: byState.DRAINING ?? 0,
      released: byState.RELEASED ?? 0,
      failed: byState.FAILED ?? 0,
      usageGaps,
      networkCleanupRequired,
      failedRollbacks,
      operatorActionRequired,
    };
  }

  private async capacitySessions() {
    const sessions = await this.capacityIntegration.service.listSessions();
    const sorted = [...sessions].sort(
      (left, right) => (Date.parse(right.updatedAt) || 0) - (Date.parse(left.updatedAt) || 0),
    );
    return {
      sessions: sorted.map(summarizeCapacitySession),
      count: sorted.length,
    };
  }

  private async capacitySession(sessionId: string) {
    const session = await this.capacityIntegration.service.getSession(sessionId);
    if (!session) throw this.capacitySessionNotFound(sessionId);
    return summarizeCapacitySession(session);
  }

  /**
   * Emits a capacity audit event without ever masking the mutation it describes: if the
   * event sink fails after the destructive operation has already committed, the operator
   * still receives the committed outcome instead of a raw 500.
   */
  private async emitCapacityEvent(
    event: string,
    payload: Readonly<Record<string, unknown>>,
  ): Promise<void> {
    try {
      await this.runtime.events.emit(event, payload);
    } catch {
      // The mutation result returned to the caller carries the outcome; a lost audit
      // event must not turn a committed cleanup into a reported failure.
    }
    // Durable audit sink (issue #463 gate G10): persist the same curated capacity event so the
    // trail survives a restart. Best-effort and visible — a write failure is logged, never
    // turned into a committed capacity operation's failure.
    if (this.capacityAuditLog) {
      try {
        this.capacityAuditLog.append({
          at: new Date().toISOString(),
          event,
          payload,
        });
      } catch (error) {
        console.warn(`capacity audit sink write failed for ${event}:`, error);
      }
    }
  }

  /**
   * Operator activation of authorized capacity. This handler never calls the capacity
   * service directly: it stamps fresh gateway evidence onto the shared registry, replicates
   * the issuer's entitlement records into the capacity store, then delegates to
   * `ResilienceRuntime.provisionCapacity`, which runs the privileged boundary transaction
   * whose capability triple uniquely selects the capacity adapter. Without a real
   * entitlement, authorized gateway evidence or tunnel, provisioning fails closed inside
   * the service and the failure is reported, not hidden.
   */
  private async capacityProvision(request: ProvisioningRequest) {
    this.assertCapacityMutationAuthorized();
    await this.gatewaySelection?.inspect().catch(() => undefined);
    let entitlementsImported = 0;
    let entitlementUnavailable: readonly string[] = [];
    const entitlementFile = this.networking.gatewaySelection?.entitlementFile;
    if (entitlementFile) {
      const imported = await this.capacityIntegration.importGatewayEntitlements(entitlementFile);
      entitlementsImported = imported.imported;
      entitlementUnavailable = imported.unavailable;
    }
    const result = await this.runtime.provisionCapacity(request);
    await this.emitCapacityEvent('daemon.capacity-provision', {
      tenantId: request.tenantId,
      planId: request.planId,
      outcome: result.outcome,
      ...(result.sessionId !== undefined ? { sessionId: result.sessionId } : {}),
      entitlementsImported,
    });
    return {
      ...result,
      entitlementsImported,
      ...(entitlementUnavailable.length > 0 ? { entitlementUnavailable } : {}),
    };
  }

  private async capacityRelease(sessionId: string) {
    this.assertCapacityMutationAuthorized();
    const service = this.capacityIntegration.service;
    const before = await service.getSession(sessionId);
    if (!before) throw this.capacitySessionNotFound(sessionId);
    try {
      await service.release(sessionId);
    } catch (error) {
      const mapped = this.mapCapacityOperationError(error);
      await this.emitCapacityEvent('daemon.capacity-release-failed', {
        sessionId,
        error: mapped.message,
      });
      throw mapped;
    }
    // The release has committed (`release()` resolves only on RELEASED, or when the
    // session was already RELEASED). A post-mutation read failure is reported in-band
    // instead of masking that committed outcome as a 500; the pre-release read still
    // grounds the network-cleanup answer.
    let updated: ProvisioningSession | undefined;
    let sessionReadError: string | undefined;
    try {
      updated = await service.getSession(sessionId);
      if (!updated) sessionReadError = `capacity session ${sessionId} not found after release`;
    } catch (error) {
      sessionReadError = error instanceof Error ? error.message : String(error);
    }
    const basis = updated ?? before;
    const networkCleanupRequired =
      basis.tunnelId !== undefined && basis.rollbackResult?.success !== true;
    const state = updated?.state ?? 'RELEASED';
    const result = {
      sessionId,
      released: true,
      state,
      networkCleanupRequired,
      note: networkCleanupRequired
        ? 'provider allocation released; capacity release does not remove the tunnel or route (use capacity rollback for network cleanup)'
        : 'provider allocation released',
      ...(sessionReadError !== undefined ? { sessionReadError } : {}),
      session: updated ? summarizeCapacitySession(updated) : null,
    };
    await this.emitCapacityEvent('daemon.capacity-release', {
      sessionId,
      state,
      networkCleanupRequired,
      ...(sessionReadError !== undefined ? { sessionReadError } : {}),
    });
    return result;
  }

  private async capacityRollback(sessionId: string) {
    this.assertCapacityMutationAuthorized();
    const service = this.capacityIntegration.service;
    if (!(await service.getSession(sessionId))) throw this.capacitySessionNotFound(sessionId);
    let rollback;
    try {
      rollback = await service.rollbackProvisioning(sessionId);
    } catch (error) {
      throw this.mapCapacityOperationError(error);
    }
    // The rollback attempt has committed its outcome. Verification and the post-mutation
    // read are reported in-band: a store failure there must not surface as a raw 500 that
    // makes completed cleanup look failed, and an unconfirmable verification stays
    // `verified: false` (the CLI therefore still exits non-zero) with the reason named.
    let verified = false;
    let verificationError: string | undefined;
    try {
      verified = await service.verifyRollback(sessionId);
    } catch (error) {
      verificationError = error instanceof Error ? error.message : String(error);
    }
    let updated: ProvisioningSession | undefined;
    let sessionReadError: string | undefined;
    try {
      updated = await service.getSession(sessionId);
      if (!updated) sessionReadError = `capacity session ${sessionId} not found after rollback`;
    } catch (error) {
      sessionReadError = error instanceof Error ? error.message : String(error);
    }
    await this.emitCapacityEvent('daemon.capacity-rollback', {
      sessionId,
      success: rollback.success,
      verified,
      failures: [...rollback.failures],
      ...(verificationError !== undefined ? { verificationError } : {}),
      ...(sessionReadError !== undefined ? { sessionReadError } : {}),
    });
    return {
      sessionId,
      success: rollback.success,
      verified,
      failures: [...rollback.failures],
      ...(verificationError !== undefined ? { verificationError } : {}),
      ...(sessionReadError !== undefined ? { sessionReadError } : {}),
      session: updated ? summarizeCapacitySession(updated) : null,
    };
  }

  private async capacityRecover() {
    this.assertCapacityMutationAuthorized();
    let reports: CapacityRecoveryReport[];
    try {
      reports = await this.capacityIntegration.service.recoverActiveSessions();
    } catch (error) {
      throw this.mapCapacityOperationError(error);
    }
    const counts = { recovered: 0, released: 0, failed: 0, skipped: 0 };
    for (const report of reports) counts[report.outcome] += 1;
    const result = { total: reports.length, ...counts, reports };
    await this.emitCapacityEvent('daemon.capacity-recovery', result);
    return result;
  }

  /**
   * Explicit capacity-end replacement for one session. The service detects the genuine capacity
   * end (or acts on its persisted marker), verified-releases the ended session and re-acquires
   * the next eligible offer only when it is unambiguously safe; otherwise it fails closed. This
   * never tears down a healthy session.
   */
  private async capacityReplace(sessionId: string) {
    this.assertCapacityMutationAuthorized();
    const service = this.capacityIntegration.service;
    if (!(await service.getSession(sessionId))) throw this.capacitySessionNotFound(sessionId);
    let report: CapacityReplacementReport;
    try {
      report = await service.replaceCapacity(sessionId);
    } catch (error) {
      throw this.mapCapacityOperationError(error);
    }
    let updated: ProvisioningSession | undefined;
    let sessionReadError: string | undefined;
    try {
      updated = await service.getSession(sessionId);
      if (!updated) sessionReadError = `capacity session ${sessionId} not found after replace`;
    } catch (error) {
      sessionReadError = error instanceof Error ? error.message : String(error);
    }
    await this.emitCapacityEvent('daemon.capacity-replace', {
      sessionId,
      breach: report.breach,
      replaced: report.replaced,
      ...(report.replacementSessionId !== undefined
        ? { replacementSessionId: report.replacementSessionId }
        : {}),
      ...(report.replacementNote !== undefined ? { replacementNote: report.replacementNote } : {}),
      ...(sessionReadError !== undefined ? { sessionReadError } : {}),
    });
    return {
      ...report,
      ...(sessionReadError !== undefined ? { sessionReadError } : {}),
      session: updated ? summarizeCapacitySession(updated) : null,
    };
  }

  /** The recorded gateway next to what the host shows now. Read-only. */
  private async gatewayStatus() {
    return {
      requested: this.networking.gatewaySelectionRequested ?? false,
      configured: this.gatewaySelection?.configured ?? false,
      configurationErrors: [...this.networking.errors],
      provisioning: this.provisioning ?? null,
      revertAuthorized: this.authorization.liveActive,
      startupRecovery: this.gatewayRecovery,
      ...(this.linuxPlane?.enrolledGateways
        ? {
            enrollment: {
              // Last enrollment-file read error, if any. The plane fails closed on
              // such errors (no resolutions), so this is surfaced, never hidden.
              error: this.linuxPlane.enrolledGateways.enrollmentError() ?? null,
            },
          }
        : {}),
      ...(this.gatewaySelection ? await this.gatewaySelection.inspect() : {}),
    };
  }

  controlPort(): ControlPort {
    return {
      health: () => this.health(),
      snapshot: () => this.runtime.getRuntimeSnapshot(),
      decisions: () => this.runtime.decisions.list(),
      incidents: () => this.runtime.incidents.list(),
      capabilities: () => ({
        hostGrantedCapabilities: this.authorization.trust.capabilities,
        adapters: classifyAdapters(this.runtime.capabilities(), this.authorization),
      }),
      // The requested mode is limited to simulation/safe by the control server; the daemon's
      // own configured mode is what the scheduler uses for live operation.
      cycle: async (mode) => {
        // Startup discovery can take a long time on a broken network; refuse cycles until the
        // runtime has finished initializing rather than cycling against half-built state.
        if (this.lifecycle !== 'running')
          throw new ControlConflictError(`daemon is ${this.lifecycle}; retry when it is running`);
        try {
          return await this.runtime.cycle({ mode });
        } catch (error) {
          // The runtime refuses overlapping cycles; surface that as a conflict, not a server fault.
          if (error instanceof Error && error.message === 'runtime cycle already active')
            throw new ControlConflictError(
              'a runtime cycle is already running; retry when it finishes',
            );
          throw error;
        }
      },
      reload: async () => {
        await this.connectivity.discoverResources();
        return { reloaded: true, sources: this.connectivity.getAvailableSources().length };
      },
      events: async () => {
        const sink: unknown = this.runtime.events;
        const eventsList =
          (sink as { events?: readonly { event: string; payload: unknown }[] }).events ?? [];
        const recent = eventsList.slice(-200).map((e) => ({
          event: e.event,
          payload: e.payload,
          timestamp: new Date().toISOString(),
        }));
        return { events: recent, count: recent.length };
      },
      topology: async () => {
        const sources = this.connectivity.getAvailableSources();
        const active = this.connectivity.getActiveSource();
        const providers = this.connectivity.getProviders();
        const dnsStatus = this.dns.status();
        return {
          interfaces: sources.map((s) => ({
            id: s.sourceId,
            name: s.interfaceName ?? s.sourceId,
            type: 'network-interface',
            state: s.interfaceName ? 'up' : 'unknown',
            ipAddress: s.gateway ?? undefined,
            gateway: s.gateway,
            providerId: s.providerId,
            resourceId: s.id,
            active: active?.sourceId === s.sourceId,
          })),
          routes: sources.map((s) => ({
            id: `route-${s.sourceId}`,
            destination: '0.0.0.0/0',
            gateway: s.gateway ?? 'system-default',
            interface: s.interfaceName ?? 'unknown',
            state: s.interfaceName ? 'active' : 'inactive',
            type: 'route',
            active: active?.sourceId === s.sourceId,
          })),
          dns: {
            resolvers: dnsStatus.providers.map((p) => ({
              id: p.provider.id,
              active: p.provider.id === dnsStatus.activeProviderId,
            })),
            activeProviderId: dnsStatus.activeProviderId,
          },
          tunnels: this.tunnelPlane?.configured
            ? [
                {
                  id: this.tunnelPlane.activeTunnel ?? 'none',
                  state: this.tunnelPlane.activeTunnel ? 'connected' : 'disconnected',
                  type: 'tunnel',
                },
              ]
            : [],
          providers: providers.map((p) => ({ id: p.id, type: 'provider', state: 'available' })),
          gateway: active
            ? { id: active.sourceId, gateway: active.gateway, interface: active.interfaceName }
            : null,
          // Read-only MPTCP evidence is surfaced through the existing topology endpoint.
          mptcp: this.linuxPlane ? await this.linuxPlane.mptcp.status() : null,
        };
      },
      connectDevice: async (deviceId) => this.connectDeviceSource(deviceId),
      disconnectDevice: async (deviceId) => this.disconnectDeviceSource(deviceId),
      gatewayStatus: () => this.gatewayStatus(),
      gatewayRevert: async (request) => {
        this.assertRunning();
        const result = await this.runtime.revertGateway(request);
        await this.runtime.events.emit('daemon.gateway-revert', { ...result });
        return { ...result };
      },
      gatewayResume: async (gatewayId) => {
        this.assertRunning();
        const result = await this.runtime.resumeGateway(gatewayId);
        await this.runtime.events.emit('daemon.gateway-resume', { gatewayId, ...result });
        return { gatewayId, ...result };
      },
      capacityProvision: (request) => this.capacityProvision(request),
      capacityStatus: () => this.capacityStatus(),
      capacitySessions: () => this.capacitySessions(),
      capacitySession: (sessionId) => this.capacitySession(sessionId),
      capacityRelease: (sessionId) => this.capacityRelease(sessionId),
      capacityRollback: (sessionId) => this.capacityRollback(sessionId),
      capacityRecover: () => this.capacityRecover(),
      capacityReplace: (sessionId) => this.capacityReplace(sessionId),
    };
  }

  /** Puts back the resolvers IRP replaced; a failure is reported, never hidden. */
  private async restoreDns(reason: 'startup-recovery' | 'shutdown'): Promise<void> {
    if (!this.dnsJournal.pending()) return;
    try {
      const result = await this.dnsJournal.restore();
      await this.runtime.events.emit('daemon.dns-restored', { reason, ...result });
    } catch (error) {
      await this.runtime.events.emit('daemon.dns-restore-failed', {
        reason,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  async stop() {
    this.lifecycle = 'stopping';
    this.linuxPlane?.uplinkFailover?.stopProbing();
    this.linuxPlane?.uplinkFailoverIPv6?.stopProbing();
    this.scheduler.stop();
    // Stop taking new requests, then let any cycle already running reach verification or its own
    // rollback. Exiting mid-mutation would leave an unverified change for the next start to undo.
    await this.controlServer?.stop();
    const drained =
      (await this.scheduler.whenIdle(SHUTDOWN_DRAIN_MS)) &&
      (await this.runtime.whenIdle(SHUTDOWN_DRAIN_MS));
    if (!drained)
      await this.runtime.events.emit('daemon.shutdown-with-active-cycle', {
        waitedMs: SHUTDOWN_DRAIN_MS,
      });
    // Tor is an application-scoped managed process. Once cycles drain, release it through the
    // same canonical tunnel plane, then terminate the provider's child-process supervisor.
    try {
      await this.linuxPlane?.torIntegration?.stop();
    } catch (error) {
      await this.runtime.events.emit('daemon.tor-fallback-stop-failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    // A committed gateway deliberately survives a service restart; the next start re-adopts it.
    if (this.authorization.effectiveMode !== 'simulation') await this.restoreDns('shutdown');
    await this.plugins.stop();
    this.decisionStore?.close?.();
    this.incidentStore?.close?.();
    // Release the single-writer lock only after every durable writer is closed, so a restarted
    // daemon cannot open the directory while this process still holds it.
    this.stateLock?.release();
    this.lifecycle = 'stopped';
  }
  /**
   * Distinguishes daemon distress from network distress using scheduler,
   * telemetry, and process evidence. The daemon has no production queue, so
   * queue fields remain zero rather than inventing backpressure evidence.
   */
  selfHealth() {
    const scheduler = this.scheduler.status();
    const telemetry = this.runtime.telemetry.snapshot();
    const cycleLatencyMs = telemetry['runtime_cycle_duration'];
    const health = evaluateSelfHealth({
      schedulerActive: scheduler.active,
      schedulerFailedTotal: scheduler.failedTotal,
      schedulerOverlapPreventedTotal: scheduler.overlapPreventedTotal,
      queueDepth: 0,
      queueRejectedTotal: 0,
      telemetryFailuresTotal: telemetry['runtime_telemetry_failures_total'] ?? 0,
      performance: {
        heapUsedBytes: process.memoryUsage().heapUsed,
        ...(typeof cycleLatencyMs === 'number' ? { cycleLatencyMs } : {}),
      },
    });
    // Distinguish IRP distress from network distress. Without this, an internal
    // fault is reported as a generic unhealthy state and provokes network
    // recovery for a problem that is not in the network.
    const failureClass = classifyFailure({
      runtimeFault: scheduler.failedTotal > 0,
      selfUnhealthy: health.level !== 'healthy',
      networkDegraded: this.observer
        .observationsSnapshot()
        .some((observation: Observation) => observation.status === 'failed'),
      dependencyFault: (telemetry['runtime_telemetry_failures_total'] ?? 0) > 0,
    });
    return { ...health, failureClass };
  }
  /** Requested, configured, selected, connected and operational are separate facts. */
  private async networkingStatus() {
    const plane = this.gatewaySelection;
    const gateway = plane ? await plane.status() : undefined;
    const activeTunnel = this.tunnelPlane?.activeTunnel;
    const connected =
      activeTunnel !== undefined &&
      (await this.tunnelPlane?.verify(activeTunnel).catch(() => false)) === true;
    return {
      configurationErrors: [...this.networking.errors],
      /** Local uplink failover: what was measured and which default route IRP owns, if any. */
      uplinkFailover: this.linuxPlane?.uplinkFailover?.status() ?? { configured: false as const },
      /** Local IPv6 uplink failover: measured IPv6 reachability and owned IPv6 default route. */
      uplinkFailoverIPv6: this.linuxPlane?.uplinkFailoverIPv6?.status() ?? {
        configured: false as const,
      },
      gatewaySelection: {
        requested: this.networking.gatewaySelectionRequested ?? false,
        configured: plane?.configured ?? false,
        currentGatewayId: plane?.currentGatewayId,
        gateways: plane?.gateways().length ?? 0,
        trustedGatewayIds: gateway?.trustedGatewayIds ?? [],
        selectedGatewayId: gateway?.selectedGatewayId,
        connectedGatewayId: gateway?.connectedGatewayId,
        operationalGatewayId: gateway?.operationalGatewayId,
        committedGatewayId: gateway?.committedGatewayId,
        lastVerification: gateway?.lastVerification,
        unreconciled: gateway?.unreconciled,
        held: gateway?.held,
        unaddressableSources: gateway?.unaddressableSources ?? {},
      },
      tunnel: {
        requested: process.env.IRP_TUNNEL_ENABLED === '1',
        provisioning: this.provisioning ?? null,
        configured: this.tunnelPlane?.configured ?? false,
        activeTunnel,
        connected,
      },
    };
  }

  async health() {
    return {
      releaseStatus: 'prerelease / developer-preview (not production-certified)',
      prereleaseBlockers: [
        'Physical Debian 13 host acceptance and real external validation evidence remain open (#323)',
        'Production PostgreSQL infrastructure, backup and restore evidence remain open (#411)',
        'Docker Publish remains blocked by the fail-closed Trivy gate (46 HIGH, 0 CRITICAL Debian OS findings with no fixed version on Debian 13); the image is unsigned',
        'Full production certification / Phase 150 evidence is open',
      ],
      lifecycle: this.lifecycle,
      startup: { warnings: [...this.startupWarnings] },
      scheduler: this.scheduler.status(),
      remotePolicy: this.remotePolicy
        ? {
            autonomousMode: this.remotePolicy.autonomousMode,
            policyVersion: this.remotePolicy.policyVersion,
            ...(this.remotePolicy.updatedAt ? { updatedAt: this.remotePolicy.updatedAt } : {}),
          }
        : null,
      effectiveCycleMode: this.effectiveCycleMode(),
      runtimeId: this.runtime.runtimeId,
      instanceId: this.runtime.instanceId,
      connectivityProviders: this.connectivity.getProviders().map((provider) => provider.id),
      connectivitySources: this.connectivity.getAvailableSources().map((source) => source.sourceId),
      dns: {
        providers: this.dnsProviders.map((provider) => provider.id),
        activeProviderId: this.dns.status().activeProviderId,
      },
      ...(await this.networkingStatus()),
      plugins: this.plugins.status(),
      autoOptimization: { bound: true, enabled: this.autoOptimization.enabled },
      self: this.selfHealth(),
      ingress: {
        storm: this.observer.stormStatus(),
        duplicates: this.observer.dedupStatus(),
      },
      platform: this.platformNegotiation(),
      authorization: {
        requestedMode: this.authorization.requestedMode,
        effectiveMode: this.authorization.effectiveMode,
        liveActive: this.authorization.liveActive,
        hostGrantedCapabilities: this.authorization.trust.capabilities,
        hostAllowedActions: this.authorization.trust.allowedActions,
        blockers: this.authorization.blockers,
        evidence: this.authorization.evidence,
      },
      storage: {
        persistent: this.stateDirectory !== undefined,
        stateDirectory: this.stateDirectory ?? null,
        decisions: this.decisionStore?.status?.() ?? { persistent: false },
        incidents: this.incidentStore?.status?.() ?? { persistent: false },
      },
      recovery: {
        routeJournalEnabled: this.linuxPlane !== undefined && this.stateDirectory !== undefined,
        // Evidence from this process's startup recovery pass, not a promise about the future.
        lastStartupRouteRecovery: this.routeRecovery ?? null,
        lastStartupGatewayRecovery: this.gatewayRecovery ?? null,
        dnsRestorePending: this.dnsJournal.pending(),
      },
      capabilities: this.runtime.capabilities(),
      security: await this.buildSecurityStatus(),
    };
  }

  private async buildSecurityStatus() {
    const observed = await this.buildObservedNetworkState();
    const validation = await this.securityEngine.validateProtection({
      policy: this.trafficProtectionPolicy,
      observed,
    });
    return {
      state: validation.state,
      protected: validation.protected,
      violations: validation.violations.map(
        (v: { type: string; severity: string; reason: string }) => ({
          type: v.type,
          severity: v.severity,
          reason: v.reason,
        }),
      ),
      killSwitch: {
        required: this.trafficProtectionPolicy.killSwitchRequired,
        status: observed.killSwitchState,
      },
      tunnel: {
        required: this.trafficProtectionPolicy.requireTunnel,
        status: observed.tunnelState,
      },
      dns: {
        required: this.trafficProtectionPolicy.requireSecureDns,
        status: observed.dnsTransport,
        throughTunnel: observed.dnsThroughTunnel,
      },
      timestamp: validation.timestamp,
    };
  }

  private async buildObservedNetworkState(): Promise<ObservedNetworkState> {
    const activeTunnel = this.tunnelPlane?.activeTunnel;
    const activeSource = this.connectivity.getActiveSource();
    const activeInterfaces = activeSource?.interfaceName ? [activeSource.interfaceName] : [];
    const activeRoutes = activeSource
      ? [
          {
            destination: '0.0.0.0/0',
            ...(activeSource.interfaceName !== undefined
              ? { interface: activeSource.interfaceName }
              : {}),
            route: activeSource.gateway ?? '',
            tunnel: activeTunnel ?? '',
            securityProfile: 'secure' as const,
            state: 'protected' as const,
            family: 'ipv4' as const,
          },
        ]
      : [];
    const dnsStatus = this.dns.status();
    const dnsResolvers = dnsStatus.providers.map((p) => p.provider.id);
    const dnsTransport = dnsStatus.activeProviderId ?? 'unknown';
    const tunnelState = activeTunnel ? 'connected' : 'disconnected';
    // An active tunnel says nothing about the kill switch: ask it.
    const killSwitch = await this.killSwitchAdapter.status().catch(() => 'unavailable' as const);
    const killSwitchState = killSwitch === 'unavailable' ? 'disabled' : killSwitch;

    const defaultRoute = activeRoutes[0] ?? {
      destination: '0.0.0.0/0',
      route: '',
      tunnel: '',
      securityProfile: 'secure' as const,
      state: 'protected' as const,
      family: 'ipv4' as const,
    };

    const baseObserved: Omit<ObservedNetworkState, 'dnsInterface' | 'defaultRoute' | 'tunnelId'> = {
      activeInterfaces,
      activeRoutes,
      dnsResolvers,
      dnsTransport,
      // Gateway and tunnel routes are split-tunnel; nothing here moves DNS into the tunnel.
      dnsThroughTunnel: false,
      tunnelState,
      ipv4Enabled: true,
      ipv6Enabled: true,
      killSwitchState,
      timestamp: new Date().toISOString(),
    };

    if (activeSource?.interfaceName !== undefined && defaultRoute && activeTunnel) {
      return {
        ...baseObserved,
        dnsInterface: activeSource.interfaceName,
        defaultRoute,
        tunnelId: activeTunnel,
      };
    }
    if (activeSource?.interfaceName !== undefined && defaultRoute) {
      return { ...baseObserved, dnsInterface: activeSource.interfaceName, defaultRoute };
    }
    if (activeSource?.interfaceName !== undefined && activeTunnel) {
      return { ...baseObserved, dnsInterface: activeSource.interfaceName, tunnelId: activeTunnel };
    }
    if (defaultRoute && activeTunnel) {
      return { ...baseObserved, defaultRoute, tunnelId: activeTunnel };
    }
    if (activeSource?.interfaceName !== undefined) {
      return { ...baseObserved, dnsInterface: activeSource.interfaceName };
    }
    if (defaultRoute) {
      return { ...baseObserved, defaultRoute };
    }
    if (activeTunnel) {
      return { ...baseObserved, tunnelId: activeTunnel };
    }
    return baseObserved;
  }
}

const failureDomains = (path: NetworkPath): string[] => [...pathFailureDomains(path)];

export const createDaemon = (): Application => {
  const config = loadConfig();
  const logger = createLogger(config.logger.level);
  return new Application(config, logger);
};
export const createRuntimeDaemonHost = (config?: Partial<RuntimeSchedulerConfig>) =>
  new RuntimeDaemonHost(config);

if (process.argv[1]?.endsWith('index.js')) {
  const daemon = createDaemon();
  const host = createRuntimeDaemonHost({ enabled: process.env.IRP_RUNTIME_ENABLED === '1' });
  // Open the control channel BEFORE startup discovery: discovery probes the network, and a
  // degraded network is exactly when the operator needs `irp status` to answer (lifecycle is
  // reported as it progresses; cycles are refused with 409 until the daemon is running).
  const controlSocket = await host.startControl();
  await host.start();
  await daemon.start();
  daemon.logger.info('daemon ready', {
    mode: host.modeResolution.mode,
    stateDirectory: host.stateDirectory ?? 'memory-only',
    controlSocket: controlSocket ?? 'disabled',
    connectivitySources: host.connectivity.getAvailableSources().map((x) => x.sourceId),
    routeRecovery: host.routeRecovery ?? null,
    gatewayRecovery: host.gatewayRecovery ?? null,
    configurationErrors: host.networking.errors,
    provisioning: host.provisioning ?? null,
  });
  for (const problem of host.provisioning?.problems ?? [])
    daemon.logger.error('gateway provisioning problem', {
      code: problem.code,
      message: problem.message,
    });
  // Optional cloud command channel: the daemon polls the control plane (never listens) and runs each
  // allowlisted command through the same control port as the local socket.
  const cloud = resolveCloudCommandConfig(process.env);
  if (cloud.error) daemon.logger.error('cloud command channel disabled', { error: cloud.error });
  const cloudPoller = cloud.enabled
    ? new CloudCommandPoller({
        config: cloud.config,
        port: host.controlPort(),
        log: daemon.logger,
        ...(host.stateDirectory
          ? { journalPath: join(host.stateDirectory, 'cloud-commands.json') }
          : {}),
      })
    : undefined;
  if (cloud.enabled) {
    cloudPoller?.start();
    daemon.logger.info('cloud command channel enabled', {
      apiUrl: cloud.config.apiUrl,
      pollIntervalMs: cloud.config.pollIntervalMs,
    });
  }
  // Real device telemetry: same opt-in cloud device credential, captures local probe measurements
  // and reports the latest snapshot so remote clients see the enrolled device's actual network data.
  const telemetry = cloud.enabled ? resolveCloudTelemetryConfig(process.env) : undefined;
  if (telemetry && !telemetry.enabled && telemetry.error)
    daemon.logger.warn('cloud telemetry disabled', { error: telemetry.error });
  let telemetryMonitor: NetworkMonitoringService | undefined;
  let telemetryReporter: CloudTelemetryReporter | undefined;
  if (telemetry?.enabled) {
    telemetryMonitor = new NetworkMonitoringService();
    telemetryReporter = new CloudTelemetryReporter({
      config: telemetry.config,
      capture: createNetworkTelemetryCapture(telemetryMonitor),
      log: daemon.logger,
    });
    telemetryReporter.start();
    daemon.logger.info('cloud telemetry reporting enabled', {
      apiUrl: telemetry.config.apiUrl,
      intervalMs: telemetry.config.intervalMs,
    });
  }
  // Optional per-device policy push: the control plane can only narrow local autonomy. A pushed
  // `autonomousMode: false` moves live cycles to safe; `true` never enables live on the device.
  const policyConfig = cloud.enabled ? resolveCloudPolicyConfig(process.env) : undefined;
  if (policyConfig && !policyConfig.enabled && policyConfig.error)
    daemon.logger.warn('cloud policy sync disabled', { error: policyConfig.error });
  let policyPoller: CloudPolicyPoller | undefined;
  if (policyConfig?.enabled) {
    policyPoller = new CloudPolicyPoller({
      config: policyConfig.config,
      log: daemon.logger,
      onPolicy: (policy) => {
        const applied = host.applyRemoteDevicePolicy(policy);
        if (applied.changed)
          daemon.logger.info('cloud policy applied', {
            policyVersion: policy.policyVersion,
            autonomousMode: policy.autonomousMode,
            effectiveCycleMode: applied.effectiveMode,
          });
      },
    });
    policyPoller.start();
    daemon.logger.info('cloud policy sync enabled', {
      apiUrl: policyConfig.config.apiUrl,
      intervalMs: policyConfig.config.intervalMs,
    });
  }
  // Issue #11 / Phase 78: when IRP_LOOP_* is set, the production entrypoint
  // drives the canonical bounded closed loop. It is cooperative: SIGTERM/SIGINT
  // aborts before the next cycle starts (BoundedClosedLoopController checks the
  // signal between cycles), and the scheduler stop in `host.stop()` handles the
  // ongoing scheduler. Failure of any cycle is not ignored: a `failed` or
  // `blocked` result ends the loop and surfaces via process exit code.
  if (
    process.env.IRP_LOOP_MAX_CYCLES !== undefined ||
    process.env.IRP_LOOP_INTERVAL_MS !== undefined
  ) {
    const runOneLoop = async (): Promise<void> => {
      const result = await host.runClosedLoop();
      daemon.logger.info('closed-loop result', {
        status: result.status,
        stopReason: result.stopReason,
        cyclesCompleted: result.cyclesCompleted,
      });
      if (result.status === 'failed' || result.status === 'blocked')
        throw new Error(`closed-loop terminated with status ${result.status}`);
    };
    void runOneLoop().catch((error: unknown) => {
      daemon.logger.error('closed-loop failed', { error: String(error) });
      process.exit(1);
    });
  }
  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    daemon.logger.info('shutdown signal received', { signal });
    host.abortClosedLoop();
    await cloudPoller?.stop();
    await policyPoller?.stop();
    telemetryMonitor?.stop();
    await telemetryReporter?.stop();
    await host.stop();
    await daemon.stop();
    process.exit(0);
  };
  process.on('SIGTERM', (signal) => void shutdown(signal));
  process.on('SIGINT', (signal) => void shutdown(signal));
  process.on('SIGHUP', () => void daemon.reload(loadConfig()));
}
