/**
 * Linux network control plane composition.
 *
 * Wires the concrete Linux data-plane components into the
 * {@link CanonicalNetworkControlPlane} contract consumed by
 * {@link ResilienceRuntime} via {@link CanonicalNetworkRuntimeAdapter}.
 *
 * This is the production composition for Linux: it creates a
 * {@link KernelRuntime} with the production routing contract registered, a
 * {@link RoutingEngine} with a real Linux route discovery/verification
 * provider, and a {@link ConnectivityManager} with configured connectivity
 * providers (including Starlink when reachable).
 *
 * This composition does NOT introduce a second control plane, policy engine,
 * safety engine, or transaction executor. It is the concrete data-plane wiring
 * behind the canonical {@link ResilienceRuntime}.
 */

import { KernelRuntime, type Principal } from '@irp/kernel';
import { ConnectivityManager, type ConnectivityProvider } from '@irp/connectivity';
import { StarlinkProvider } from '@irp/connectivity/starlink';
import {
  RoutingEngine,
  type RouteDiscoveryProvider,
  type RoutingDecisionContext,
  type RoutingDestination,
} from '@irp/routing';
import { MetricsRegistry } from '@irp/telemetry';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createLinuxRoutingContract } from './linux-routing-contract.js';
import type { LinuxRouteExecutor } from './linux-route-executor.js';
import { FileRouteJournal } from './route-journal.js';
import {
  LinuxRouteDiscoveryProvider,
  type LinuxRouteInterfaceMonitor,
} from './linux-route-discovery.js';
import { LinuxHostConnectivityProvider } from './linux-host-connectivity-provider.js';
import { LinuxUplinkFailover, type LinuxUplinkFailoverOptions } from './linux-uplink-failover.js';
import {
  LinuxUplinkFailoverIPv6,
  type LinuxUplinkFailoverIPv6Options,
} from './linux-uplink-failover-ipv6.js';
import { LinuxMptcpManager, createMptcpCommandRunner } from './linux-mptcp-management.js';
import { createMptcpContract } from './linux-mptcp-contract.js';
import { createLinuxDestinationVerifier } from './linux-destination-probe.js';
import { LinuxDestinationReachabilityPolicyProvider } from './linux-destination-reachability-policy.js';
import {
  createLinuxGatewaySelectionPlane,
  GATEWAY_TRANSACTION_FILE,
} from './linux-gateway-selection.js';
import { FileGatewayTransactionStore } from './gateway-transaction-store.js';
import { LinuxGatewayEgressObservationProvider } from './linux-gateway-egress-observation-provider.js';
import { LinuxMptcpObservationProvider } from './linux-mptcp.js';
import { LinuxWireGuardObservationProvider } from './linux-wireguard-observation-provider.js';
import { LinuxTorObservationProvider } from './linux-tor-observation-provider.js';
import { LinuxTorRouteProvider } from './linux-tor-route-provider.js';
import { torTunnelConfiguration } from './linux-tor-fallback.js';
import { TorProvider, TunnelProviderRegistry } from '@irp/tunnel';
import { TunnelRegistryControlPlane } from '@irp/resilience-runtime';
import type { RouteRecoveryReport } from './linux-route-executor.js';
import type {
  LinuxWireGuardIntegration,
  LinuxWireGuardIntegrationDependencies,
} from './linux-wireguard.js';
import {
  createLinuxEnrolledGatewayIntegration,
  FileLinuxGatewayEnrollmentSource,
  readLinuxGatewayEnrollmentFile,
  readLinuxGatewayEnrollmentFileIfExists,
  type LinuxEnrolledGatewayIntegration,
} from './linux-gateway-enrollment.js';
import {
  LinuxGatewayFeedIngester,
  selectDefaultLinuxHostUnderlaySourceId,
  type GatewayFeedConfig,
} from './linux-gateway-feed.js';
import type {
  CanonicalNetworkControlPlane,
  CanonicalTunnelControlPlane,
  GatewayRecoveryReport,
  GatewayRegistrySelectionPlane,
  ObservationProvider,
} from '@irp/resilience-runtime';

export type LinuxCanonicalNetworkExtensions = Partial<
  Omit<CanonicalNetworkControlPlane, 'connectivity' | 'routing'>
>;

export interface LinuxNetworkControlPlaneOptions {
  /**
   * If true, enables live route mutation via the kernel. If false (default),
   * the routing engine operates in observation/decision mode without applying
   * mutations — the runtime remains in simulation for the mutation step.
   */
  readonly enableLiveRouteMutation?: boolean;
  /** Network namespace for isolated execution (testing). */
  readonly netns?: string;
  /** Additional connectivity providers to register. */
  readonly connectivityProviders?: readonly ConnectivityProvider[];
  /**
   * Whether to register the Linux host connectivity provider. Default: true.
   * This discovers real network interfaces via `ip -j addr show` and exposes
   * them as canonical ConnectivityResource[] in the ConnectivityManager.
   */
  readonly registerHostConnectivity?: boolean;
  /** Whether to register the Starlink dish provider. Default: true. */
  readonly registerStarlink?: boolean;
  /**
   * Include read-only Linux MPTCP capability, endpoint and path-manager observations.
   * Defaults to true on Linux. This never changes sysctls or MPTCP endpoint configuration.
   */
  readonly registerMptcp?: boolean;
  /** Starlink provider options (target, grpcurl, etc.) */
  readonly starlinkOptions?: {
    readonly target?: string;
    readonly grpcurlCommand?: string;
  };
  /** Existing canonical DNS, tunnel, gateway and destination ports. */
  readonly canonicalExtensions?: LinuxCanonicalNetworkExtensions;
  /** Enable the existing gateway selector. Disabled unless explicitly enabled. */
  readonly enableGatewaySelection?: boolean;
  /** Custom primary route discovery provider (for testing). */
  readonly routeDiscoveryProvider?: RouteDiscoveryProvider;
  /** Additional route discovery providers, such as authenticated VPN tunnel routes. */
  readonly routeDiscoveryProviders?: readonly RouteDiscoveryProvider[];
  /** Dynamic health monitors for managed interfaces already visible in the kernel route table. */
  readonly routeInterfaceMonitors?: readonly LinuxRouteInterfaceMonitor[];
  /**
   * Directory for durable state. When set, route mutations are journaled to
   * `<stateDirectory>/route-journal` before the kernel is touched so an interrupted mutation
   * can be rolled back after a crash. Without it the journal is in-memory only.
   */
  readonly stateDirectory?: string;
  /**
   * Enables real destination-reachability verification after a route mutation by wiring a TCP
   * probe into the canonical `verifyDestination` hook. The probe connects to the destination on
   * `port` from the same network namespace the executor mutates (`netns`, or the host).
   *
   * Without it no `verifyDestination` is provided, and the canonical adapter fails live mutations
   * closed rather than accepting a route that merely exists in the kernel table.
   */
  readonly destinationProbe?: {
    readonly port: number;
    readonly timeoutMs?: number;
  };
  /**
   * Add read-only, interface-bound HTTPS evidence to canonical route candidate scoring.
   * Undefined keeps direct composition tests/embedders opt-in; LinuxProductionRuntime enables
   * this by default. Set false only when the host explicitly disables adaptive path probing.
   */
  readonly destinationReachability?: false | {
    readonly timeoutMs?: number;
    readonly defaultPort?: number;
    readonly cacheTtlMs?: number;
    readonly maxCacheEntries?: number;
  };
  /**
   * Local uplink failover between existing uplinks: moves the host's IPv4 default route from an
   * uplink that stopped reaching the probe target to one that still does. The composition adds the
   * measurement, the candidate routes and the observation; the change itself is made by the
   * canonical runtime through the existing route executor. Mutually exclusive with gateway
   * selection, which owns routing for its own destination.
   */
  readonly uplinkFailover?: Omit<LinuxUplinkFailoverOptions, 'netns'>;
  /**
   * Local IPv6 uplink failover between existing IPv6 uplinks: moves the host's IPv6 default route
   * from an uplink that stopped reaching the probe target to one that still does. Independent of
   * IPv4 failover — each address family manages its own default route through its own reserved
   * metric and kernel protocol tag. Mutually exclusive with gateway selection.
   */
  readonly uplinkFailoverIPv6?: Omit<LinuxUplinkFailoverIPv6Options, 'netns'>;
  /**
   * The configured tunnel. Its control plane, route discovery, interface monitor and handshake
   * observation are all wired from this one object.
   */
  readonly wireGuard?: LinuxWireGuardIntegration;
  /** Opt-in managed Tor/Snowflake provider; it joins the existing canonical tunnel plane. */
  readonly torFallback?: {
    readonly socksPort: number;
    readonly dataDirectoryRoot: string;
    readonly provider?: TorProvider;
  };
  /**
   * Gateway selection composition.
   *
   * The gateway plane is only created when the operator has configured a real tunnel, named the
   * trusted connectivity sources and named the external destination that has to be reached
   * through the tunnel. Without those, the plane is not created and gateway selection stays
   * inert instead of inventing endpoints, credentials or trust.
   */
  readonly gatewaySelection?: {
    /** The tunnel integration that carries gateway traffic. */
    readonly tunnel?: LinuxWireGuardIntegration;
    /** Connectivity source ids an operator explicitly trusts to act as a gateway. */
    readonly trustedSourceIds?: readonly string[];
    /** The external destination that must be reached through the gateway. */
    readonly destination?: RoutingDestination;
    /** Host-held capacity evidence file; when set, evidence gates candidacy and establishment. */
    readonly capacityEvidenceFile?: string;
    readonly entitlementFile?: string;
    readonly capacityMaxEvidenceAgeMs?: number;
    /** Bounded transfer measured through the tunnel during destination verification. */
    readonly destinationTransferBytes?: number;
    /**
     * Enrolled gateways: either a prebuilt integration, or a host-held enrollment
     * file this composition reads (startup snapshot, re-read on every synchronize).
     */
    readonly enrolled?: LinuxEnrolledGatewayIntegration;
    /** Host-held gateway enrollment file; named as in the environment reader so composition wires it directly. */
    readonly gatewayEnrollmentFile?: string;
    readonly enrollmentDependencies?: LinuxWireGuardIntegrationDependencies;
    /** Authenticated gateway feed ingested into the enrollment file (requires gatewayEnrollmentFile after startup snapshot). */
    readonly gatewayFeed?: GatewayFeedConfig;
  };
}

export interface LinuxNetworkControlPlane {
  readonly kernel: KernelRuntime;
  readonly routing: RoutingEngine;
  readonly connectivity: ConnectivityManager;
  readonly controlPlane: CanonicalNetworkControlPlane;
  /** Concrete route executor. Hosts recover through {@link recover}. */
  readonly routeExecutor: LinuxRouteExecutor;
  /** The configured tunnel integration, if any. */
  readonly wireGuard?: LinuxWireGuardIntegration;
  /** Tor provider added to the single canonical tunnel manager when explicitly enabled. */
  readonly torIntegration?: {
    readonly provider: TorProvider;
    readonly controlPlane: CanonicalTunnelControlPlane;
    recover(): Promise<boolean>;
    stop(): Promise<void>;
  };
  /** The enrolled-gateway integration, when gateways come from enrollment. */
  readonly enrolledGateways?: LinuxEnrolledGatewayIntegration;
  /** The authenticated gateway-feed ingester, when a feed is configured. */
  readonly gatewayFeedIngester?: LinuxGatewayFeedIngester;
  /** Uplink failover, when configured. */
  readonly uplinkFailover?: LinuxUplinkFailover;
  /** IPv6 uplink failover, when configured. */
  readonly uplinkFailoverIPv6?: LinuxUplinkFailoverIPv6;
  /** The gateway plane composed here; the same object as `controlPlane.gatewaySelection`. */
  readonly gatewayPlane?: GatewayRegistrySelectionPlane;
  /** Read-only MPTCP kernel and endpoint diagnostics for the host network namespace. */
  readonly mptcp: LinuxMptcpObservationProvider;
  /** Observation providers this composition needs the runtime to collect from. */
  readonly observationProviders: readonly ObservationProvider[];
  /** Reconciles interrupted and committed state once at startup, before any cycle. */
  recover(options: LinuxRecoveryOptions): Promise<LinuxRecoveryReport>;
  /** The principal authorized for network.route capability. */
  readonly principal: Principal;
}

export interface LinuxRecoveryOptions {
  /** False in simulation: nothing on the host may change. */
  readonly recoverRoutes: boolean;
  /** Reverting an unfinished gateway needs the same live authority as creating it. */
  readonly allowGatewayMutation: boolean;
}

export interface LinuxRecoveryReport {
  /** Absent when route recovery was not allowed to run. */
  readonly routes?: RouteRecoveryReport;
  readonly gateway?: GatewayRecoveryReport;
}

/**
 * The tunnel as seen by everything except gateway selection when gateway selection owns it: it can
 * be observed and verified, never connected or torn down through a second path.
 */
const gatewayOwnedTunnel = (
  tunnel: LinuxWireGuardIntegration['controlPlane'],
): CanonicalTunnelControlPlane => {
  const refuse = async (): Promise<never> => {
    throw new Error('the tunnel lifecycle is owned by gateway selection');
  };
  return {
    get configured() {
      return tunnel.configured;
    },
    get activeTunnel() {
      return tunnel.activeTunnel;
    },
    get managedTunnel() {
      return tunnel.managedTunnel;
    },
    getKillSwitch: () => tunnel.getKillSwitch(),
    providerIdForTunnel: (tunnelId) => tunnel.providerIdForTunnel?.(tunnelId),
    connect: refuse,
    reconnect: refuse,
    verify: (tunnelId) => tunnel.verify(tunnelId),
    // Nothing was established through this view, so there is nothing for it to undo.
    rollback: async () => true,
  };
};

const NETWORK_ROUTE_PRINCIPAL: Principal = {
  id: 'linux-route-operator',
  capabilities: ['network.route', 'network.inspect'],
  metadata: { source: 'linux-network-control-plane' },
};

/**
 * Creates the production Linux network control plane.
 *
 * The control plane is returned as a {@link CanonicalNetworkControlPlane}
 * suitable for injection into {@link createCanonicalRuntime} via the
 * `networkControlPlane` option.
 */
export function createLinuxNetworkControlPlane(
  options: LinuxNetworkControlPlaneOptions = {},
  metrics?: MetricsRegistry,
): LinuxNetworkControlPlane {
  const { enableLiveRouteMutation = false, netns, connectivityProviders = [] } = options;
  const mptcp = new LinuxMptcpObservationProvider();

  // 1. Create the kernel and register the production routing contract.
  const kernel = new KernelRuntime(undefined, NETWORK_ROUTE_PRINCIPAL);
  const { contract: routingContract, executor: routeExecutor } = createLinuxRoutingContract({
    ...(netns ? { netns } : {}),
    ...(options.stateDirectory
      ? { journal: new FileRouteJournal(join(options.stateDirectory, 'route-journal')) }
      : {}),
  });
  kernel.registerContract(routingContract);

  // 1b. Register the MPTCP management contract on the kernel. All MPTCP mutations
  // (endpoint/subflow/sysctl) go through the privileged mutation boundary via this
  // contract; the manager enforces ownership and conflict detection.
  const mptcpManager = new LinuxMptcpManager({
    ...(netns !== undefined ? { netns } : {}),
    commandRunner: createMptcpCommandRunner(),
  });
  const { contract: mptcpContract } = createMptcpContract({ manager: mptcpManager });
  kernel.registerContract(mptcpContract);

  // 2. Create the routing engine with the kernel (if live mutation enabled)
  //    and a real Linux route discovery provider.
  const routing = new RoutingEngine({
    ...(enableLiveRouteMutation ? { kernel } : {}),
    principal: NETWORK_ROUTE_PRINCIPAL,
    ...(metrics ? { metrics } : {}),
  });
  if (options.destinationReachability !== undefined && options.destinationReachability !== false) {
    routing.registerPolicy(
      new LinuxDestinationReachabilityPolicyProvider({
        ...options.destinationReachability,
        ...(netns ? { netns } : {}),
      }),
    );
  }

  if (options.uplinkFailover && (options.gatewaySelection || options.enableGatewaySelection)) {
    throw new Error(
      'uplink failover and gateway selection both manage routes and cannot be enabled together',
    );
  }
  const uplinkFailover = options.uplinkFailover
    ? new LinuxUplinkFailover({ ...options.uplinkFailover, ...(netns ? { netns } : {}) })
    : undefined;

  if (options.uplinkFailoverIPv6 && (options.gatewaySelection || options.enableGatewaySelection)) {
    throw new Error(
      'IPv6 uplink failover and gateway selection both manage routes and cannot be enabled together',
    );
  }
  const uplinkFailoverIPv6 = options.uplinkFailoverIPv6
    ? new LinuxUplinkFailoverIPv6({ ...options.uplinkFailoverIPv6, ...(netns ? { netns } : {}) })
    : undefined;

  const hostProvider =
    options.registerHostConnectivity !== false
      ? new LinuxHostConnectivityProvider({
          ...(netns ? { netns } : {}),
          ...(uplinkFailover
            ? { reachability: (name: string) => uplinkFailover.measurementFor(name) }
            : {}),
        })
      : undefined;
  const discoveryProviderRef: { current: RouteDiscoveryProvider | undefined } = {
    current: undefined,
  };

  const gatewayEnrollmentFile = options.gatewaySelection?.gatewayEnrollmentFile;
  if (options.gatewaySelection?.enrolled && gatewayEnrollmentFile)
    throw new Error('gateway enrollment must be supplied either prebuilt or as a file, not both');
  const feedIngester =
    options.gatewaySelection?.gatewayFeed && gatewayEnrollmentFile
      ? new LinuxGatewayFeedIngester(
          gatewayEnrollmentFile,
          options.gatewaySelection.gatewayFeed,
          {
            resolveDefaultUnderlaySourceId: async () => {
              const discovery = discoveryProviderRef.current;
              if (!hostProvider || !discovery) return undefined;
              try {
                const [resources, routes] = await Promise.all([
                  hostProvider.discover(),
                  discovery.discoverRoutes({
                    destination: { kind: 'default', value: 'default', family: 'ipv4' },
                  } as RoutingDecisionContext),
                ]);
                return selectDefaultLinuxHostUnderlaySourceId(routes, resources);
              } catch {
                // Discovery failure must not guess an underlay or block the rest of feed refresh.
                return undefined;
              }
            },
          },
        )
      : undefined;
  if (options.gatewaySelection?.gatewayFeed && !gatewayEnrollmentFile)
    throw new Error('gateway feed requires an enrollment file to ingest into');
  const enrolledGateways: LinuxEnrolledGatewayIntegration | undefined =
    options.gatewaySelection?.enrolled ??
    (gatewayEnrollmentFile
      ? createLinuxEnrolledGatewayIntegration(
          // On a fresh host with a signed feed, the enrollment file does not exist yet; the
          // feed populates it on first refresh. Any other read/parse failure still fails closed.
          feedIngester
            ? readLinuxGatewayEnrollmentFileIfExists(gatewayEnrollmentFile) ?? { gateways: [] }
            : readLinuxGatewayEnrollmentFile(gatewayEnrollmentFile),
          options.gatewaySelection.enrollmentDependencies ?? {},
          new FileLinuxGatewayEnrollmentSource(
            gatewayEnrollmentFile,
            feedIngester ? () => feedIngester.maybeRefresh() : undefined,
            { allowMissing: feedIngester !== undefined },
          ),
          feedIngester,
        )
      : undefined);
  const wireGuard = options.wireGuard ?? options.gatewaySelection?.tunnel;
  let torIntegration: LinuxNetworkControlPlane['torIntegration'];
  let torRouteDiscoveryProvider: LinuxTorRouteProvider | undefined;
  if (options.torFallback) {
    if (options.gatewaySelection || options.enableGatewaySelection || options.canonicalExtensions?.gatewaySelection) {
      throw new Error('managed Tor fallback cannot be composed beside gateway selection until gateway-owned tunnel failover is supported');
    }
    const provider = options.torFallback.provider ?? new TorProvider({
      socksPort: options.torFallback.socksPort,
      dataDirectoryRoot: options.torFallback.dataDirectoryRoot,
    });
    const configuration = torTunnelConfiguration(options.torFallback.socksPort);
    const existingTunnel = options.canonicalExtensions?.tunnel ?? wireGuard?.controlPlane;
    let torControlPlane: CanonicalTunnelControlPlane;
    if (existingTunnel) {
      if (!existingTunnel.registerProvider) {
        throw new Error('managed Tor requires the existing canonical tunnel plane to support provider registration');
      }
      existingTunnel.registerProvider(provider, configuration);
      torControlPlane = existingTunnel;
    } else {
      const registry = new TunnelProviderRegistry();
      registry.register(provider);
      torControlPlane = new TunnelRegistryControlPlane(registry, {
        enabled: true,
        providerId: provider.id,
        configuration,
        maxTunnels: 2,
      });
    }
    torRouteDiscoveryProvider = new LinuxTorRouteProvider(provider, () => {
      const managed = torControlPlane.managedTunnel;
      return managed && torControlPlane.providerIdForTunnel?.(managed) === provider.id
        ? managed
        : undefined;
    });
    torIntegration = {
      provider,
      controlPlane: torControlPlane,
      recover: () => provider.discardOrphan(),
      stop: async () => {
        const managed = torControlPlane.managedTunnel;
        if (managed && torControlPlane.providerIdForTunnel?.(managed) === provider.id) {
          const released = await torControlPlane.rollback();
          if (!released) throw new Error('managed Tor tunnel could not be released during daemon shutdown');
        }
        await provider.shutdown();
      },
    };
  }
  const staticInterfaceMonitors = [
    ...(options.routeInterfaceMonitors ?? []),
    ...(wireGuard ? [wireGuard.routeDiscoveryProvider.interfaceMonitor] : []),
  ];
  // Enrolled gateway interfaces come and go while the daemon runs, so the kernel route reader
  // asks for the current monitors on every discovery instead of holding a startup snapshot.
  const interfaceMonitors = enrolledGateways
    ? () => [
        ...staticInterfaceMonitors,
        ...enrolledGateways.routeDiscoveryProviders.map((provider) => provider.interfaceMonitor),
      ]
    : staticInterfaceMonitors;
  const discoveryProvider =
    options.routeDiscoveryProvider ??
    new LinuxRouteDiscoveryProvider({
      ...(netns ? { netns } : {}),
      ...(interfaceMonitors.length ? { interfaceMonitors } : {}),
      ...(uplinkFailover || uplinkFailoverIPv6
        ? {
            excludeRoute: (route) =>
              (uplinkFailover?.excludesFromGeneralDiscovery?.(route) ?? false) ||
              (uplinkFailoverIPv6?.excludesFromGeneralDiscovery?.(route) ?? false),
          }
        : {}),
    });
  discoveryProviderRef.current = discoveryProvider;
  routing.registerProvider(discoveryProvider);
  if (uplinkFailover) {
    routing.registerProvider(uplinkFailover.routeProvider);
    if (options.uplinkFailover?.failback) {
      routing.registerPolicy(uplinkFailover.failbackPolicyProvider);
    }
  }
  if (uplinkFailoverIPv6) {
    routing.registerProvider(uplinkFailoverIPv6.routeProvider);
    if (options.uplinkFailoverIPv6?.failback) {
      routing.registerPolicy(uplinkFailoverIPv6.failbackPolicyProvider);
    }
  }
  const registeredRouteDiscoveryIds = new Set<string>([discoveryProvider.id]);
  for (const provider of [
    ...(options.routeDiscoveryProviders ?? []),
    ...(wireGuard ? [wireGuard.routeDiscoveryProvider] : []),
    ...(torRouteDiscoveryProvider ? [torRouteDiscoveryProvider] : []),
    ...(enrolledGateways ? enrolledGateways.routeDiscoveryProviders : []),
  ]) {
    if (registeredRouteDiscoveryIds.has(provider.id)) {
      throw new Error('route discovery provider IDs must be unique');
    }
    registeredRouteDiscoveryIds.add(provider.id);
    routing.registerProvider(provider);
  }
  // Enrollment changes while the daemon runs: the route-discovery owner follows them, so a
  // gateway that left the list cannot keep advertising routes and a new one is discoverable
  // without a restart. The routing engine stays the single route authority.
  enrolledGateways?.subscribe((change) => {
    for (const gatewayId of [...change.removed, ...change.replaced]) {
      const providerId = `linux-wireguard-route-discovery:${gatewayId}`;
      if (!registeredRouteDiscoveryIds.delete(providerId)) continue;
      routing.unregisterProvider(providerId);
    }
    for (const provider of change.routeDiscoveryProviders) {
      if (registeredRouteDiscoveryIds.has(provider.id)) continue;
      registeredRouteDiscoveryIds.add(provider.id);
      routing.registerProvider(provider);
    }
  });

  // 3. Create the connectivity manager and register providers.
  const connectivity = new ConnectivityManager({});

  const providers: ConnectivityProvider[] = [...connectivityProviders];

  // Register the same read-only host provider used by gateway-feed underlay discovery.
  if (hostProvider) providers.push(hostProvider);

  // Register Starlink dish provider (monitor/health-check only).
  if (options.registerStarlink !== false) {
    const starlink = new StarlinkProvider({
      ...(options.starlinkOptions?.target ? { target: options.starlinkOptions.target } : {}),
      ...(options.starlinkOptions?.grpcurlCommand
        ? { grpcurlCommand: options.starlinkOptions.grpcurlCommand }
        : {}),
    });
    providers.push(starlink);
  }

  for (const provider of providers) {
    // registerProvider is async but we can fire-and-forget at composition time;
    // the runtime will discover resources when it runs a cycle.
    void connectivity.registerProvider(provider);
  }

  // 4. Compose extensions into the single canonical control plane.
  const generalVerifyDestination =
    options.canonicalExtensions?.verifyDestination ??
    (options.destinationProbe
      ? createLinuxDestinationVerifier({
          port: options.destinationProbe.port,
          ...(options.destinationProbe.timeoutMs !== undefined
            ? { timeoutMs: options.destinationProbe.timeoutMs }
            : {}),
          ...(netns ? { netns } : {}),
        })
      : undefined);
  // The default route is verified against the uplink probe target; every other destination keeps
  // the verifier it already had, and without one it still fails closed.
  const verifyDestination: CanonicalNetworkControlPlane['verifyDestination'] = async (
    destination,
    context,
  ) => {
    // IPv6 default route verification takes precedence for IPv6 destinations.
    if (uplinkFailoverIPv6) {
      const ipv6Result = await uplinkFailoverIPv6.verifyDefaultRoute(destination);
      if (ipv6Result) return ipv6Result;
    }
    if (uplinkFailover) {
      const ipv4Result = await uplinkFailover.verifyDefaultRoute(destination);
      if (ipv4Result) return ipv4Result;
    }
    return generalVerifyDestination
      ? generalVerifyDestination(destination, context)
      : { status: 'unknown' as const, reason: 'no destination verifier is configured' };
  };
  if (options.enableGatewaySelection === true && !options.gatewaySelection) {
    throw new Error(
      'enableGatewaySelection requires a gatewaySelection configuration with a real tunnel, ' +
        'the explicitly trusted connectivity source ids and the external destination to verify. ' +
        'Gateway selection is never created from source discovery alone.',
    );
  }
  const gatewayPlane =
    options.canonicalExtensions?.gatewaySelection === undefined && options.gatewaySelection
      ? createLinuxGatewaySelectionPlane(connectivity, {
          ...(wireGuard && !enrolledGateways ? { tunnel: wireGuard } : {}),
          ...(enrolledGateways ? { enrolled: enrolledGateways } : {}),
          ...(options.gatewaySelection.trustedSourceIds
            ? { trustedSourceIds: options.gatewaySelection.trustedSourceIds }
            : {}),
          ...(options.gatewaySelection.destination
            ? { destination: options.gatewaySelection.destination }
            : {}),
          ...(options.gatewaySelection.capacityEvidenceFile
            ? { capacityEvidenceFile: options.gatewaySelection.capacityEvidenceFile }
            : {}),
          ...(options.gatewaySelection.entitlementFile
            ? { entitlementFile: options.gatewaySelection.entitlementFile }
            : {}),
          ...(options.gatewaySelection.capacityMaxEvidenceAgeMs === undefined
            ? {}
            : { capacityMaxEvidenceAgeMs: options.gatewaySelection.capacityMaxEvidenceAgeMs }),
          ...(options.gatewaySelection.destinationTransferBytes === undefined
            ? {}
            : { destinationTransferBytes: options.gatewaySelection.destinationTransferBytes }),
          routing,
          ...(netns ? { netns } : {}),
          ...(options.stateDirectory ? { stateDirectory: options.stateDirectory } : {}),
        })
      : undefined;
  const gatewaySelection = options.canonicalExtensions?.gatewaySelection ?? gatewayPlane;
  const tunnel =
    options.canonicalExtensions?.tunnel ??
    (enrolledGateways
      ? gatewayPlane
        ? gatewayOwnedTunnel(enrolledGateways.controlPlane)
        : enrolledGateways.controlPlane
      : wireGuard
        ? gatewayPlane
          ? gatewayOwnedTunnel(wireGuard.controlPlane)
          : wireGuard.controlPlane
        : torIntegration?.controlPlane);
  const controlPlane: CanonicalNetworkControlPlane = {
    ...options.canonicalExtensions,
    connectivity,
    routing,
    ...(tunnel ? { tunnel } : {}),
    ...(gatewaySelection ? { gatewaySelection } : {}),
    verifyDestination,
  };

  // One owner of the tunnel lifecycle: the gateway when it exists, otherwise the handshake observer.
  const observationProviders: ObservationProvider[] =
    (options.registerMptcp ?? process.platform === 'linux')
      ? [mptcp, mptcpManager.observationProvider]
      : [];
  if (uplinkFailover) observationProviders.push(uplinkFailover.observationProvider);
  if (uplinkFailoverIPv6) observationProviders.push(uplinkFailoverIPv6.observationProvider);
  const gatewayDestination = options.gatewaySelection?.destination;
  if (gatewayPlane && gatewayDestination) {
    const probeDestination = createLinuxDestinationVerifier({
      port: gatewayDestination.port ?? 443,
      ...(netns ? { netns } : {}),
    });
    observationProviders.push(
      new LinuxGatewayEgressObservationProvider(
        gatewayDestination,
        async (destination, context) => {
          await gatewayPlane.reconcilePending();
          const outcome = await probeDestination(destination, context);
          return gatewayPlane.observeDestination(outcome);
        },
      ),
    );
  } else if (wireGuard) {
    observationProviders.push(
      new LinuxWireGuardObservationProvider({
        controlPlane: wireGuard.controlPlane,
        autoConnect: wireGuard.configuration.autoConnect,
        maxRecoveryAttempts: 2,
      }),
    );
  }
  if (torIntegration) {
    observationProviders.push(new LinuxTorObservationProvider({
      provider: torIntegration.provider,
      controlPlane: torIntegration.controlPlane,
      autoConnect: true,
      ...(wireGuard ? {
        primaryProviderId: wireGuard.provider.id,
        primaryAutoConnect: wireGuard.configuration.autoConnect,
      } : {}),
      maxRecoveryAttempts: 2,
    }));
  }

  const recover = async (recovery: LinuxRecoveryOptions): Promise<LinuxRecoveryReport> => {
    let retain: readonly string[] = [];
    // A record left behind while gateway selection is no longer configured is reported and its
    // route is kept; nothing can be verified or reverted safely without the configuration.
    let abandoned: GatewayRecoveryReport | undefined;
    const recordFile = options.stateDirectory
      ? join(options.stateDirectory, GATEWAY_TRANSACTION_FILE)
      : undefined;
    try {
      if (gatewayPlane) retain = gatewayPlane.committedRoutePlanIds();
      else if (recordFile && existsSync(recordFile)) {
        const record = new FileGatewayTransactionStore(recordFile).read();
        if (record) {
          if (record.state === 'committed' || record.state === 'reverting')
            retain = [record.routePlan?.id, record.underlayPlan?.id].filter(
              (id) => id !== undefined,
            );
          abandoned = {
            outcome: 'pending',
            gatewayId: record.gatewayId,
            reason: `a gateway record exists but gateway selection is not configured; interface ${record.interfaceName} and its route were left unchanged`,
          };
        }
      }
    } catch {
      if (!gatewayPlane)
        abandoned = {
          outcome: 'pending',
          reason: 'an unreadable gateway record exists; nothing was changed',
        };
      // An unreadable record is reported by the gateway recovery below.
    }
    // Routes first: an unverified route is undone before the interface under it is touched.
    const routes = recovery.recoverRoutes
      ? await routeExecutor.recoverInterrupted(Date.now, new Set(retain))
      : undefined;
    const gateway =
      gatewayPlane && (wireGuard || enrolledGateways)
        ? await gatewayPlane.recover({
            allowMutation: recovery.allowGatewayMutation && enableLiveRouteMutation,
            adopt: (gatewayId) =>
              enrolledGateways
                ? enrolledGateways.controlPlane.adopt(
                    enrolledGateways.adoptConfigurationFor(gatewayId),
                  )
                : wireGuard!.controlPlane.adopt(),
            discardOrphan: () =>
              enrolledGateways
                ? enrolledGateways.controlPlane.discardOrphan()
                : wireGuard!.controlPlane.discardOrphan(),
          })
        : abandoned;
    return { ...(routes ? { routes } : {}), ...(gateway ? { gateway } : {}) };
  };

  return {
    kernel,
    routing,
    connectivity,
    controlPlane,
    routeExecutor,
    principal: NETWORK_ROUTE_PRINCIPAL,
    ...(wireGuard ? { wireGuard } : {}),
    ...(torIntegration ? { torIntegration } : {}),
    ...(enrolledGateways ? { enrolledGateways } : {}),
    ...(feedIngester ? { gatewayFeedIngester: feedIngester } : {}),
    ...(uplinkFailover ? { uplinkFailover } : {}),
    ...(uplinkFailoverIPv6 ? { uplinkFailoverIPv6 } : {}),
    ...(gatewayPlane ? { gatewayPlane } : {}),
    mptcp,
    observationProviders,
    recover,
  };
}

/**
 * Type guard for {@link CanonicalNetworkControlPlane} to satisfy the
 * `networkControlPlane` option of {@link createCanonicalRuntime}.
 */
export function isLinuxNetworkControlPlane(value: unknown): value is LinuxNetworkControlPlane {
  return (
    typeof value === 'object' &&
    value !== null &&
    'kernel' in value &&
    'routing' in value &&
    'connectivity' in value &&
    'controlPlane' in value
  );
}
