import { ConnectivityManager, type ConnectivitySource } from '@irp/connectivity';
import type { KillSwitch } from '@irp/tunnel';
import type { GatewayProbeEvidence } from '@irp/gateway-registry';
import type { GatewayUsageLedger } from './gateway/gateway-usage-metering.js';
import type { TunnelConfiguration, TunnelProvider } from '@irp/tunnel';
import {
  RoutingEngine,
  parseDestination,
  type RoutePlan,
  type RoutingDestination,
} from '@irp/routing';
import type {
  ActionExecution,
  ActionPlan,
  ActionVerification,
  RuntimeContext,
} from './domain/types.js';
import {
  createAdapterExecution,
  createAdapterVerification,
  type RuntimeAdapter,
  type RuntimeAdapterDescriptor,
} from './adapter-registry.js';

export interface CanonicalDnsProvider {
  readonly id: string;
  readonly name: string;
  readonly health: () => Promise<unknown>;
}

export interface CanonicalDnsProviderScore {
  readonly provider: CanonicalDnsProvider;
  readonly score: number;
  readonly rank: number;
  readonly prediction: {
    expectedLatencyMs?: number;
    failureProbability?: number;
  };
}

export interface CanonicalDnsControlPlane {
  readonly engine: {
    evaluate(): Promise<CanonicalDnsProviderScore[]>;
    status(): {
      activeProviderId: string | undefined;
      providers: CanonicalDnsProviderScore[];
    };
  };
  readonly applyProvider: (provider: CanonicalDnsProvider) => Promise<void>;
  readonly getActiveProviderId?: () => string | undefined;
  /**
   * Optional DNS-specific postcondition: true when the host's resolver configuration
   * was read back from the OS and matches the active provider's endpoints. When a plane
   * provides it, `dns_switch` verification uses this instead of the HTTP destination
   * outcome — a resolver change does not route packets to the probe destination, so an
   * unconfigured/unknown HTTP probe can never verify it (and previously always rolled
   * a successful switch back). Planes without it keep destination-outcome verification.
   */
  readonly verifyActiveServers?: (providerId: string) => Promise<boolean>;
}

export interface CanonicalTunnelControlPlane {
  /** Active tunnel ID when a provider connection is currently tracked. */
  readonly activeTunnel?: string | undefined;
  /** Managed tunnel ID remains available for recovery when its last connect failed. */
  readonly managedTunnel?: string | undefined;
  /** Read-only provider ownership for the currently managed tunnel. */
  providerIdForTunnel?(tunnelId: string): string | undefined;
  /** Read-only ownership of the configured interface name. */
  inspectInterface?(): Promise<'absent' | 'owned' | 'foreign'>;
  /**
   * The actual interface identity established for `tunnelId`, as reported by the tunnel
   * provider itself. A generic `owned` status from `inspectInterface` does not identify
   * which interface was inspected and is not a substitute for this result.
   */
  inspectInterfaceIdentity?: (tunnelId: string) => Promise<
    | {
        tunnelId: string;
        interfaceName: string;
        status: 'absent' | 'owned' | 'foreign';
      }
    | undefined
  >;
  readonly connect: (request?: {
    providerId?: string;
    configuration?: TunnelConfiguration;
  }) => Promise<{
    tunnelId: string;
    providerId: string;
    connectionId: string;
    /** Actual interface established by the provider for this tunnel, when it can name one. */
    interfaceName?: string;
  }>;
  /** Reconnects the existing managed tunnel without creating a second tunnel object. */
  readonly reconnect?: (request?: { providerId?: string; tunnelId?: string }) => Promise<{
    tunnelId: string;
    providerId: string;
    connectionId: string;
  }>;
  readonly verify: (tunnelId: string) => Promise<boolean>;
  readonly rollback: () => Promise<boolean>;
  /** Complete a verified cross-provider switch, releasing the previous tunnel only after commit. */
  readonly commit?: () => Promise<void>;
  /** Prove that rollback restored the previous managed tunnel state. */
  readonly verifyRollback?: () => Promise<boolean>;
  /** Register an explicitly authorized provider into this same manager and transaction boundary. */
  readonly registerProvider?: (provider: TunnelProvider, configuration: TunnelConfiguration) => void;
  /**
   * Resumes the host's existing managed tunnel after a restart, without creating a second
   * tunnel object. Optional because not every provider can adopt; recovery fails closed when
   * ownership cannot be proven.
   */
  readonly adopt?: (configuration?: TunnelConfiguration) => Promise<{ tunnelId: string }>;
  getKillSwitch(): KillSwitch;
  readonly configured: boolean;
}

export interface CanonicalGatewaySelectionCandidate {
  readonly gatewayId: string;
  readonly eligible: boolean;
  readonly score: number;
  readonly rejectionReason?: string;
  readonly explanation: readonly string[];
}

export interface CanonicalGatewaySelectionDecision {
  readonly selectedGatewayId: string | undefined;
  readonly switched: boolean;
  readonly reason: string;
  readonly candidates: readonly CanonicalGatewaySelectionCandidate[];
  /**
   * What the decision itself is based on.
   *
   * A selection decision is a plan, not an operational claim: `transport` evidence means the
   * gateway still has to be established, routed and verified before it may be reported as
   * operational.
   */
  readonly evidence?: GatewayProbeEvidence;
}

/** The proven result of establishing a gateway: tunnel, route and external egress. */
export interface CanonicalGatewayApplyResult {
  readonly gatewayId: string;
  readonly previousSourceId: string | undefined;
  readonly tunnelId?: string;
  readonly routePlanId?: string;
  readonly destination?: string;
  /** True only when an external destination was actually reached through the gateway. */
  readonly egressVerified: boolean;
  readonly latencyMs?: number;
  /** Measured destination throughput (bits/sec) when the verifier ran a transfer. */
  readonly throughputBps?: number;
  readonly service?: string;
}

export interface CanonicalGatewaySelectionPlane {
  readonly configured: boolean;
  readonly currentGatewayId: string | undefined;
  /** The plane's single durable usage ledger, when metering is configured. */
  readonly usageLedger?: GatewayUsageLedger | undefined;
  readonly gateways: () => readonly unknown[];
  synchronize(): Promise<void>;
  evaluate(): Promise<CanonicalGatewaySelectionDecision>;
  /**
   * Probe each gateway endpoint with real network measurements, then run
   * gateway selection using observed health evidence. Required when the
   * runtime needs true destination reachability before selecting a gateway.
   */
  probeAndEvaluate?(): Promise<CanonicalGatewaySelectionDecision>;
  /**
   * Establishes the selected gateway: tunnel, route through the tunnel, external destination
   * verification and the connectivity source switch. Implementations must compensate every
   * mutation when a later step fails, and must throw when the gateway could not be proven.
   */
  apply(gatewayId: string, context?: RuntimeContext): Promise<CanonicalGatewayApplyResult>;
  /** Reverts an established gateway (source switch, route and tunnel). */
  rollback?(gatewayId: string): Promise<boolean>;
  /** Re-proves an established gateway: tunnel health and the external destination through it. */
  verify?(gatewayId: string, context?: RuntimeContext): Promise<boolean>;
  /** Confirms a verified gateway so that a restart keeps it instead of reverting it. */
  commit?(gatewayId: string): Promise<void>;
  /** Proves from observed state that nothing of the last establishment is left behind. */
  verifyRollback?(gatewayId: string): Promise<boolean>;
  /** Read-only: whether an operator revert of this gateway may run. */
  checkRevert?(gatewayId: string, revision?: string): Promise<GatewayRevertCheck>;
  /** Reverts a committed gateway and holds gateway selection until {@link resume}. */
  revertCommitted?(gatewayId: string, revision?: string): Promise<GatewayRevertReport>;
  /** Proves from observed state that an operator revert left nothing behind. */
  verifyReverted?(gatewayId: string): Promise<boolean>;
  /** Releases the hold left by an operator revert. Changes no host state. */
  resume?(gatewayId: string): Promise<GatewayResumeReport>;
  inspect?(): Promise<GatewayInspection>;
}

export type GatewayRevertRefusal =
  | 'not-configured'
  | 'not-authorized'
  | 'busy'
  | 'unknown-gateway'
  | 'gateway-mismatch'
  | 'stale-revision'
  | 'not-committed'
  | 'record-unreadable'
  | 'foreign-interface'
  | 'interface-unknown';

export interface GatewayRevertCheck {
  readonly state: 'revertible' | 'already-reverted' | 'refused';
  readonly code?: GatewayRevertRefusal;
  readonly reason?: string;
}

export interface GatewayRevertReport {
  /** `reverted` is only reported after the host was observed clean. */
  readonly outcome: 'reverted' | 'already-reverted' | 'incomplete' | 'refused';
  readonly code?: GatewayRevertRefusal;
  readonly reason?: string;
  /** What is still present, or could not be proven absent. */
  readonly remaining: readonly string[];
  readonly warnings: readonly string[];
}

export interface GatewayResumeReport {
  readonly resumed: boolean;
  readonly code?:
    | 'not-configured'
    | 'busy'
    | 'not-held'
    | 'gateway-mismatch'
    | 'revert-incomplete'
    | 'record-unreadable';
  readonly reason?: string;
}

export interface GatewayInspection {
  /** The durable record; `revision` identifies one commit of one gateway. */
  readonly record?: {
    readonly state: 'establishing' | 'committed' | 'reverting' | 'held';
    readonly gatewayId: string;
    readonly interfaceName: string;
    readonly destination?: string;
    readonly revision: string;
  };
  readonly recordError?: string;
  /** Observed now, for the recorded interface. */
  readonly interface?: 'absent' | 'owned' | 'foreign' | 'unknown';
  readonly routes: readonly {
    readonly role: 'tunnel' | 'endpoint';
    readonly destination: string;
    readonly state: 'removed' | 'present-or-unproven';
  }[];
  readonly destinationUsesTunnel?: boolean;
  readonly selection: unknown;
}

export interface CanonicalDestinationOutcome {
  readonly status: 'reachable' | 'degraded' | 'failed' | 'unknown';
  readonly service?: string;
  readonly latencyMs?: number;
  /**
   * Measured round-trip throughput in bits/sec when the destination verifier ran a
   * bounded transfer and bytes actually returned. Absent when not measured or when
   * the peer returned nothing — never estimated or fabricated.
   */
  readonly throughputBps?: number;
  readonly reason?: string;
}

export interface CanonicalNetworkControlPlane {
  readonly connectivity: ConnectivityManager;
  readonly routing: RoutingEngine;
  readonly dns?: CanonicalDnsControlPlane;
  readonly tunnel?: CanonicalTunnelControlPlane;
  readonly gatewaySelection?: CanonicalGatewaySelectionPlane;
  readonly destination?: RoutingDestination;
  readonly verifyDestination?: (
    destination: RoutingDestination,
    context: RuntimeContext,
  ) => Promise<CanonicalDestinationOutcome>;
}

const destinationFromPlan = (
  plan: ActionPlan,
  fallback?: RoutingDestination,
): RoutingDestination => {
  const metadata = plan.selectedAction.metadata as Record<string, unknown>;
  const value = metadata.destination;
  if (typeof value === 'string') return parseDestination(value);
  if (value && typeof value === 'object') return value as RoutingDestination;
  return fallback ?? parseDestination('0.0.0.0');
};

const providerIdFromPlan = (plan: ActionPlan): string | undefined => {
  const metadata = plan.selectedAction.metadata as Record<string, unknown>;
  return typeof metadata.providerId === 'string' ? metadata.providerId : undefined;
};

const sourceMetadata = (source: ConnectivitySource | undefined) =>
  source
    ? {
        sourceId: source.sourceId,
        providerId: source.providerId,
        resourceId: source.id,
        interfaceName: source.interfaceName,
        gateway: source.gateway,
        score: source.score?.score,
      }
    : undefined;

const dnsSelectionMetadata = (
  ranked: CanonicalDnsProviderScore[],
  selected: CanonicalDnsProvider | undefined,
) => ({
  selectedProviderId: selected?.id,
  selectedProviderName: selected?.name,
  rankings: ranked.slice(0, 5).map((item) => ({
    providerId: item.provider.id,
    score: item.score,
    rank: item.rank,
    latencyMs: item.prediction.expectedLatencyMs,
    failureProbability: item.prediction.failureProbability,
  })),
});

export class CanonicalNetworkRuntimeAdapter implements RuntimeAdapter {
  private readonly previousDnsProviders = new Map<string, string | undefined>();
  private readonly appliedRoutePlans = new Map<string, RoutePlan>();
  private readonly rolledBackRoutePlans = new Map<string, RoutePlan>();
  private readonly appliedGateways = new Map<string, CanonicalGatewayApplyResult>();
  /** Gateways whose establishment was started, whether or not it succeeded. */
  private readonly attemptedGateways = new Map<string, string>();
  private readonly previousSources = new Map<string, string>();

  readonly descriptor: RuntimeAdapterDescriptor = {
    adapterId: 'canonical-network-control-plane',
    subsystem: 'connectivity',
    version: '1.2.0',
    capabilities: ['connectivity.failover', 'route.write', 'network.observe', 'dns.write'],
    supportedActions: [
      'connectivity_failover',
      'provider_switch',
      'route_change',
      'dns_switch',
      'gateway_revert',
    ],
    supportsSimulation: true,
    supportsSafe: true,
    supportsLive: true,
    requiredPermissions: ['network-control'],
    requiredKernelCapabilities: [],
    verificationSupport: true,
    recoverySupport: true,
  };

  constructor(private readonly controlPlane: CanonicalNetworkControlPlane) {}

  private async verifyDestinationOutcome(
    plan: ActionPlan,
    context: RuntimeContext,
    componentVerification: ActionVerification,
  ): Promise<ActionVerification> {
    if (componentVerification.status !== 'success') return componentVerification;

    // In live mode, destination-level verification is mandatory. An
    // unconfigured or unknown probe must fail the transaction (fail closed)
    // rather than falling back to weaker component-level checks.
    if (!this.controlPlane.verifyDestination) {
      if (context.mode === 'live') {
        return createAdapterVerification(plan, context, 'failed');
      }
      return componentVerification;
    }

    try {
      const outcome = await this.controlPlane.verifyDestination(
        destinationFromPlan(plan, this.controlPlane.destination),
        context,
      );
      return createAdapterVerification(
        plan,
        context,
        outcome.status === 'reachable' ? 'success' : 'failed',
      );
    } catch {
      return createAdapterVerification(plan, context, 'failed');
    }
  }

  async execute(plan: ActionPlan, context: RuntimeContext): Promise<ActionExecution> {
    if (context.mode !== 'live') return createAdapterExecution(plan, context, true);

    try {
      switch (plan.selectedAction.intent) {
        case 'connectivity_failover':
        case 'provider_switch': {
          await this.controlPlane.connectivity.discoverResources();
          if (this.controlPlane.gatewaySelection?.configured) {
            const gatewaySelection = this.controlPlane.gatewaySelection;
            await gatewaySelection.synchronize();
            // Use probe-based evaluation when a health probe is configured,
            // so gateway selection reflects real endpoint reachability rather
            // than only connectivity-source telemetry.
            const decision =
              typeof gatewaySelection.probeAndEvaluate === 'function'
                ? await gatewaySelection.probeAndEvaluate()
                : await gatewaySelection.evaluate();
            if (!decision.selectedGatewayId)
              return {
                ...createAdapterExecution(plan, context, false, 'failed'),
                error: decision.reason,
              };
            const current = this.controlPlane.connectivity.getActiveSource()?.sourceId;
            // The gateway is always established, even when it is already the active source: a
            // gateway must never be reported operational merely because a source was selected.
            this.attemptedGateways.set(plan.selectedAction.id, decision.selectedGatewayId);
            const applied = await gatewaySelection.apply(decision.selectedGatewayId, context);
            this.appliedGateways.set(plan.selectedAction.id, applied);
            const execution = createAdapterExecution(plan, context, false, 'success');
            return {
              ...execution,
              metadata: {
                ...execution.metadata,
                controlPlane: 'gateway-registry',
                transition: 'gateway-selection-and-failover',
                previousSourceId: current,
                selectedGatewayId: decision.selectedGatewayId,
                selectionReason: decision.reason,
                ...(applied.tunnelId ? { tunnelId: applied.tunnelId } : {}),
                ...(applied.routePlanId ? { routePlanId: applied.routePlanId } : {}),
                ...(applied.destination ? { verifiedDestination: applied.destination } : {}),
                gatewayEgressVerified: applied.egressVerified,
                candidates: decision.candidates.map((candidate) => ({
                  gatewayId: candidate.gatewayId,
                  eligible: candidate.eligible,
                  score: candidate.score,
                  ...(candidate.rejectionReason
                    ? { rejectionReason: candidate.rejectionReason }
                    : {}),
                })),
              },
            };
          }
          const evaluation = await this.controlPlane.connectivity.selectSource();
          const selected = evaluation.selected?.source;
          if (!selected) return createAdapterExecution(plan, context, false, 'failed');
          const current = evaluation.current?.sourceId;
          if (current !== undefined) this.previousSources.set(plan.selectedAction.id, current);
          if (selected.sourceId !== current)
            await this.controlPlane.connectivity.switchSource(selected.sourceId);
          const execution = createAdapterExecution(plan, context, false, 'success');
          return {
            ...execution,
            metadata: {
              ...execution.metadata,
              controlPlane: 'connectivity',
              transition: 'source-selection-and-failover',
              previousSourceId: current,
              selectedSource: sourceMetadata(selected),
              selectionReason: evaluation.reason,
            },
          };
        }
        case 'route_change': {
          await this.controlPlane.connectivity.discoverResources();
          const sources = this.controlPlane.connectivity.getAvailableSources();
          const destination = destinationFromPlan(plan, this.controlPlane.destination);
          const decision = await this.controlPlane.routing.decide({
            destination,
            connectivitySources: sources,
          });
          if (!decision.selected || !decision.plan.selectedPath)
            return createAdapterExecution(plan, context, false, 'failed');
          const applied = await this.controlPlane.routing.applyPlan(decision.plan);
          const success = applied.verification.status === 'succeeded';
          const execution = createAdapterExecution(
            plan,
            context,
            false,
            success ? 'success' : 'failed',
          );
          if (success) this.appliedRoutePlans.set(plan.selectedAction.id, applied);
          return {
            ...execution,
            metadata: {
              ...execution.metadata,
              controlPlane: 'routing',
              destination,
              routePlanId: applied.id,
              selectedRouteId: decision.selected.route.id,
              verification: applied.verification.status,
            },
          };
        }
        case 'dns_switch': {
          const dns = this.controlPlane.dns;
          if (!dns) return createAdapterExecution(plan, context, false, 'failed');
          const requestedProviderId = providerIdFromPlan(plan);
          const previousProviderId =
            dns.getActiveProviderId?.() ?? dns.engine.status().activeProviderId;
          const ranked = await dns.engine.evaluate();
          const selected = requestedProviderId
            ? ranked.find((item) => item.provider.id === requestedProviderId)?.provider
            : ranked[0]?.provider;
          if (!selected) return createAdapterExecution(plan, context, false, 'failed');
          await dns.applyProvider(selected);
          this.previousDnsProviders.set(plan.selectedAction.id, previousProviderId);
          const execution = createAdapterExecution(plan, context, false, 'success');
          return {
            ...execution,
            metadata: {
              ...execution.metadata,
              controlPlane: 'dns',
              previousProviderId,
              ...dnsSelectionMetadata(ranked, selected),
            },
          };
        }
        case 'gateway_revert': {
          const gatewayId = plan.selectedAction.metadata.gatewayId;
          const revision = plan.selectedAction.metadata.revision;
          const revert = this.controlPlane.gatewaySelection?.revertCommitted;
          if (!revert || typeof gatewayId !== 'string')
            return createAdapterExecution(plan, context, false, 'failed');
          const report = await this.controlPlane.gatewaySelection!.revertCommitted!(
            gatewayId,
            typeof revision === 'string' ? revision : undefined,
          );
          const done = report.outcome === 'reverted' || report.outcome === 'already-reverted';
          const execution = createAdapterExecution(
            plan,
            context,
            false,
            done ? 'success' : 'failed',
          );
          return { ...execution, metadata: { ...execution.metadata, revert: report } };
        }
        default:
          return createAdapterExecution(plan, context, false, 'failed');
      }
    } catch (error) {
      const execution = createAdapterExecution(plan, context, false, 'failed');
      return {
        ...execution,
        error: error instanceof Error ? error.message : 'canonical network operation failed',
      };
    }
  }

  async verify(
    plan: ActionPlan,
    execution: ActionExecution,
    context: RuntimeContext,
  ): Promise<ActionVerification> {
    if (context.mode !== 'live') return createAdapterVerification(plan, context, 'success');

    try {
      if (plan.selectedAction.intent === 'gateway_revert') {
        const gatewayId = plan.selectedAction.metadata.gatewayId;
        const proven =
          typeof gatewayId === 'string' &&
          (await this.controlPlane.gatewaySelection?.verifyReverted?.(gatewayId)) === true;
        return createAdapterVerification(plan, context, proven ? 'success' : 'failed');
      }

      if (
        plan.selectedAction.intent === 'connectivity_failover' ||
        plan.selectedAction.intent === 'provider_switch'
      ) {
        const active = this.controlPlane.connectivity.getActiveSource();
        if (!active) return createAdapterVerification(plan, context, 'failed');
        if (this.controlPlane.gatewaySelection?.configured) {
          const selectedGatewayId = execution.metadata.selectedGatewayId;
          if (typeof selectedGatewayId !== 'string' || active.sourceId !== selectedGatewayId)
            return createAdapterVerification(plan, context, 'failed');
          // The gateway must have been established and proven to carry traffic to an external
          // destination. A selected source or a connected transport is not enough.
          const applied = this.appliedGateways.get(plan.selectedAction.id);
          if (!applied || applied.gatewayId !== selectedGatewayId)
            return createAdapterVerification(plan, context, 'failed');
          if (!applied.egressVerified) return createAdapterVerification(plan, context, 'failed');
          const gatewaySelection = this.controlPlane.gatewaySelection;
          if (gatewaySelection.verify) {
            // The gateway plane proves its own tunnel and its own configured destination.
            const proven = await gatewaySelection.verify(selectedGatewayId, context);
            return createAdapterVerification(plan, context, proven ? 'success' : 'failed');
          }
          if (applied.tunnelId) {
            const tunnelHealthy = await this.controlPlane.tunnel
              ?.verify(applied.tunnelId)
              .catch(() => false);
            if (tunnelHealthy !== true) return createAdapterVerification(plan, context, 'failed');
          }
        }
        const health = await this.controlPlane.connectivity.registry
          .get(active.providerId)
          .getHealth(active.id);
        const healthy = health.status !== 'unhealthy' && health.internetReachable !== false;
        return this.verifyDestinationOutcome(
          plan,
          context,
          createAdapterVerification(plan, context, healthy ? 'success' : 'failed'),
        );
      }

      if (plan.selectedAction.intent === 'route_change') {
        const destination = destinationFromPlan(plan, this.controlPlane.destination);
        const sources = this.controlPlane.connectivity.getAvailableSources();
        const decision = await this.controlPlane.routing.decide({
          destination,
          connectivitySources: sources,
        });
        const verification = await this.verifyDestinationOutcome(
          plan,
          context,
          createAdapterVerification(
            plan,
            context,
            decision.selected && decision.plan.selectedPath ? 'success' : 'failed',
          ),
        );
        if (verification.status === 'success') {
          // Only a change whose destination was verified is confirmed to the data plane.
          const applied = this.appliedRoutePlans.get(plan.selectedAction.id);
          if (applied) await this.controlPlane.routing.confirmPlan?.(applied);
        }
        return verification;
      }

      if (plan.selectedAction.intent === 'dns_switch') {
        const dns = this.controlPlane.dns;
        if (!dns) return createAdapterVerification(plan, context, 'failed');
        const activeId = dns.getActiveProviderId?.() ?? dns.engine.status().activeProviderId;
        if (!activeId) return createAdapterVerification(plan, context, 'failed');
        const active = dns.engine
          .status()
          .providers.find((item) => item.provider.id === activeId)?.provider;
        if (!active) return createAdapterVerification(plan, context, 'failed');
        const health = await active.health();
        const healthy =
          typeof health === 'object' &&
          health !== null &&
          'healthy' in health &&
          (health as { healthy?: unknown }).healthy === true;
        if (dns.verifyActiveServers) {
          // Resolver readback is the DNS postcondition: the host must actually carry
          // the active provider's endpoints. A healthy provider whose servers never
          // landed (or only partially landed) is a failed switch, not a success.
          let readbackMatches = false;
          try {
            readbackMatches = await dns.verifyActiveServers(activeId);
          } catch {
            readbackMatches = false;
          }
          return createAdapterVerification(
            plan,
            context,
            healthy && readbackMatches ? 'success' : 'failed',
          );
        }
        return this.verifyDestinationOutcome(
          plan,
          context,
          createAdapterVerification(plan, context, healthy ? 'success' : 'failed'),
        );
      }

      if (plan.selectedAction.intent === 'tunnel_switch') {
        if (!this.controlPlane.tunnel?.configured)
          return createAdapterVerification(plan, context, 'failed');
        const tunnelId =
          typeof execution.metadata.tunnelId === 'string' ? execution.metadata.tunnelId : undefined;
        if (!tunnelId) return createAdapterVerification(plan, context, 'failed');
        return this.verifyDestinationOutcome(
          plan,
          context,
          createAdapterVerification(
            plan,
            context,
            (await this.controlPlane.tunnel.verify(tunnelId)) ? 'success' : 'failed',
          ),
        );
      }

      return createAdapterVerification(plan, context, 'failed');
    } catch {
      return createAdapterVerification(plan, context, 'failed');
    }
  }

  async commit(plan: ActionPlan, context: RuntimeContext): Promise<void> {
    if (context.mode !== 'live') return;
    const applied = this.appliedGateways.get(plan.selectedAction.id);
    if (applied) await this.controlPlane.gatewaySelection?.commit?.(applied.gatewayId);
  }

  /** The gateway plane, when it can prove its own rollback for this failover plan. */
  private provableGatewayPlane(plan: ActionPlan): CanonicalGatewaySelectionPlane | undefined {
    const intent = plan.selectedAction.intent;
    if (intent !== 'connectivity_failover' && intent !== 'provider_switch') return undefined;
    const gatewaySelection = this.controlPlane.gatewaySelection;
    return gatewaySelection?.configured &&
      gatewaySelection.rollback &&
      gatewaySelection.verifyRollback
      ? gatewaySelection
      : undefined;
  }

  async verifyRollback(plan: ActionPlan, context: RuntimeContext): Promise<ActionVerification> {
    if (context.mode !== 'live') return createAdapterVerification(plan, context, 'success');
    // A revert is never compensated, so there is no prior state to prove.
    if (plan.selectedAction.intent === 'gateway_revert')
      return createAdapterVerification(plan, context, 'failed');
    if (plan.selectedAction.intent === 'dns_switch') {
      const dns = this.controlPlane.dns;
      const previousProviderId = this.previousDnsProviders.get(plan.selectedAction.id);
      if (!dns || !previousProviderId) return createAdapterVerification(plan, context, 'failed');
      try {
        const activeId = dns.getActiveProviderId?.() ?? dns.engine.status().activeProviderId;
        const restored = activeId === previousProviderId &&
          (dns.verifyActiveServers ? await dns.verifyActiveServers(previousProviderId) : true);
        if (restored) this.previousDnsProviders.delete(plan.selectedAction.id);
        return createAdapterVerification(plan, context, restored ? 'success' : 'failed');
      } catch {
        return createAdapterVerification(plan, context, 'failed');
      }
    }
    const gatewayPlane = this.provableGatewayPlane(plan);
    if (gatewayPlane) {
      const gatewayId = this.attemptedGateways.get(plan.selectedAction.id);
      // No establishment was started, so there is nothing that could have been left behind.
      if (gatewayId === undefined) return createAdapterVerification(plan, context, 'success');
      try {
        const proven = await gatewayPlane.verifyRollback!(gatewayId);
        if (proven) this.attemptedGateways.delete(plan.selectedAction.id);
        return createAdapterVerification(plan, context, proven ? 'success' : 'failed');
      } catch {
        return createAdapterVerification(plan, context, 'failed');
      }
    }
    if (plan.selectedAction.intent === 'route_change') {
      // A rollback is proven by the system's own state, not by the rollback call returning.
      const routePlan = this.rolledBackRoutePlans.get(plan.selectedAction.id);
      if (!routePlan) return createAdapterVerification(plan, context, 'failed');
      try {
        const proven = await this.controlPlane.routing.verifyRollback(routePlan);
        if (proven) this.rolledBackRoutePlans.delete(plan.selectedAction.id);
        return createAdapterVerification(plan, context, proven ? 'success' : 'failed');
      } catch {
        return createAdapterVerification(plan, context, 'failed');
      }
    }
    // Other intents keep their existing check: the post-mutation verification.
    return this.verify(plan, createAdapterExecution(plan, context, false, 'success'), context);
  }

  async rollback(plan: ActionPlan, context: RuntimeContext): Promise<ActionExecution> {
    if (context.mode !== 'live') return createAdapterExecution(plan, context, true);
    // Re-establishing a gateway the operator asked to remove is not a compensation.
    if (plan.selectedAction.intent === 'gateway_revert')
      return createAdapterExecution(plan, context, false, 'failed');

    const gatewayPlane = this.provableGatewayPlane(plan);
    if (gatewayPlane) {
      const gatewayId = this.attemptedGateways.get(plan.selectedAction.id);
      if (gatewayId === undefined) return createAdapterExecution(plan, context, false, 'success');
      try {
        // The gateway plane owns the source, the route and the tunnel it established.
        const reverted = await gatewayPlane.rollback!(gatewayId);
        if (reverted) this.appliedGateways.delete(plan.selectedAction.id);
        return createAdapterExecution(plan, context, false, reverted ? 'success' : 'failed');
      } catch {
        return createAdapterExecution(plan, context, false, 'failed');
      }
    }

    if (
      plan.selectedAction.intent === 'connectivity_failover' ||
      plan.selectedAction.intent === 'provider_switch'
    ) {
      try {
        const previousSourceId =
          plan.selectedAction.metadata.previousSourceId ??
          this.previousSources.get(plan.selectedAction.id);
        if (typeof previousSourceId !== 'string')
          return createAdapterExecution(plan, context, false, 'failed');
        // The gateway transition owns the tunnel and the route as well as the source switch, so
        // the rollback has to revert all three.
        const applied = this.appliedGateways.get(plan.selectedAction.id);
        if (applied) {
          const gatewayRolledBack = await this.controlPlane.gatewaySelection?.rollback?.(
            applied.gatewayId,
          );
          if (gatewayRolledBack !== true)
            return createAdapterExecution(plan, context, false, 'failed');
          this.appliedGateways.delete(plan.selectedAction.id);
        }
        await this.controlPlane.connectivity.switchSource(previousSourceId);
        return createAdapterExecution(plan, context, false, 'success');
      } catch {
        return createAdapterExecution(plan, context, false, 'failed');
      }
    }

    if (plan.selectedAction.intent === 'dns_switch') {
      const dns = this.controlPlane.dns;
      if (!dns) return createAdapterExecution(plan, context, false, 'failed');
      const previousProviderId = this.previousDnsProviders.get(plan.selectedAction.id);
      if (!previousProviderId) return createAdapterExecution(plan, context, false, 'failed');
      const provider = dns.engine
        .status()
        .providers.find((item) => item.provider.id === previousProviderId)?.provider;
      if (!provider) return createAdapterExecution(plan, context, false, 'failed');
      try {
        await dns.applyProvider(provider);
        return createAdapterExecution(plan, context, false, 'success');
      } catch {
        return createAdapterExecution(plan, context, false, 'failed');
      }
    }

    if (plan.selectedAction.intent === 'route_change') {
      const routePlan = this.appliedRoutePlans.get(plan.selectedAction.id);
      if (!routePlan) return createAdapterExecution(plan, context, false, 'failed');
      const rolledBack = await this.controlPlane.routing.rollbackPlan(routePlan);
      if (rolledBack) {
        this.appliedRoutePlans.delete(plan.selectedAction.id);
        this.rolledBackRoutePlans.set(plan.selectedAction.id, routePlan);
      }
      return createAdapterExecution(plan, context, false, rolledBack ? 'success' : 'failed');
    }

    if (plan.selectedAction.intent === 'tunnel_switch') {
      if (!this.controlPlane.tunnel?.configured)
        return createAdapterExecution(plan, context, false, 'failed');
      try {
        const rolledBack = await this.controlPlane.tunnel.rollback();
        return createAdapterExecution(plan, context, rolledBack, rolledBack ? 'success' : 'failed');
      } catch {
        return createAdapterExecution(plan, context, false, 'failed');
      }
    }

    return createAdapterExecution(plan, context, false, 'failed');
  }
}
