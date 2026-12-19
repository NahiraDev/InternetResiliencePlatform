import { InternetIntelligenceAgent } from '@irp/internet-intelligence-agent';
import {
  InternetIntelligenceBridge,
  NetworkDecisionEngine,
  type AgentRecommendation,
  type DecisionType,
  type InternetEvidence,
} from '@irp/network-intelligence';
import { SubsystemDecisionAdapter } from './adapters/adapters.js';
import { intentMutates } from './intent/arbitration.js';
import { nextId, nowIso } from './domain/ids.js';
import type {
  CandidateAction,
  Incident,
  Observation,
  ObservationBatch,
  RuntimeContext,
} from './domain/types.js';
import type {
  DecisionProvider,
  PathEvidenceProvider,
  PathStrategyEvidence,
} from './ports/ports.js';
import type { FederatedEvidenceProvider, HistoricalEvidenceProvider } from './ports/ports.js';
import type { CompiledIntent } from './domain/types.js';

/**
 * Production decision boundary for the resilience runtime.
 *
 * The agent is advisory: it diagnoses evidence and biases candidate quality.
 * NetworkDecisionEngine remains the ranking authority; policy, capability,
 * security, validation, execution, verification, and recovery remain outside
 * this provider and cannot be bypassed by the agent.
 */
export class CanonicalDecisionProvider implements DecisionProvider {
  private readonly subsystem = new SubsystemDecisionAdapter();
  private readonly engine: NetworkDecisionEngine;
  private readonly bridge: InternetIntelligenceBridge;

  constructor(
    agent = new InternetIntelligenceAgent(),
    private readonly options: {
      agentTimeoutMs?: number;
      decisionTimeoutMs?: number;
      historicalEvidence?: HistoricalEvidenceProvider;
      federatedEvidence?: FederatedEvidenceProvider;
      pathEvidence?: PathEvidenceProvider;
    } = {},
  ) {
    this.engine = new NetworkDecisionEngine({
      model: { timeoutMs: options.decisionTimeoutMs ?? 250, maxConcurrent: 1 },
    });
    this.bridge = new InternetIntelligenceBridge(agent, {
      timeoutMs: options.agentTimeoutMs ?? 250,
    });
  }

  async decide(
    incidents: readonly Incident[],
    context: RuntimeContext,
  ): Promise<readonly CandidateAction[]> {
    const candidates = withIntentMetadata(
      await this.subsystem.decide(incidents, context),
      context.compiledIntent,
    );
    const hasObservedRouteChangeSignal =
      context.observationSnapshot?.observations.some(isRouteChangeSignal) ?? false;
    if (
      (!incidents.length && !context.compiledIntent && !hasObservedRouteChangeSignal) ||
      !context.observationSnapshot
    )
      return candidates;

    const pathEvidence = await this.pathFor(context);
    const pathCandidates = applyPathEvidence(candidates, pathEvidence, context);
    const internetEvidence = toInternetEvidence(context.observationSnapshot);
    const recommendation = await this.bridge.analyze({
      timestamp: context.observationSnapshot.createdAt,
      versions: {
        policyVersion: context.policySnapshot.schemaVersion.toString(),
        networkStateVersion: context.observationSnapshot.schemaVersion.toString(),
        securityStateVersion: context.securityContext.trusted ? 'trusted' : 'untrusted',
      },
      candidates: pathCandidates.map((candidate) => ({
        id: candidate.id,
        type: candidateType(candidate.intent),
        capabilities: candidate.requiredCapabilities,
        health: candidate.rejectionReasons.length ? 'unhealthy' : 'healthy',
        metrics: { recoveryCost: candidate.risk, availabilityRatio: candidate.expectedBenefit },
        policyCompatibility: candidate.rejectionReasons.length === 0,
        securityCompatibility: context.securityContext.trusted,
        timestamp: candidate.createdAt,
        metadata: { runtimeIntent: candidate.intent },
      })),
      internetEvidence,
    });

    const intelligenceAdjusted = ensureRecommendedCandidate(
      applyRecommendation(pathCandidates, recommendation),
      recommendation,
      context,
    );
    const actionable = dropRedundantReprobes(intelligenceAdjusted, context);
    const historicalObservations = await this.historyFor(actionable, incidents, context);
    const candidatesWithHistory = annotateHistory(actionable, historicalObservations);
    const decision = await this.engine.evaluate({
      type: decisionType(candidatesWithHistory[0]?.intent),
      context: {
        timestamp: context.observationSnapshot.createdAt,
        versions: {
          policyVersion: context.policySnapshot.schemaVersion.toString(),
          networkStateVersion: context.observationSnapshot.schemaVersion.toString(),
          securityStateVersion: context.securityContext.trusted ? 'trusted' : 'untrusted',
        },
        candidates: candidatesWithHistory.map((candidate) => ({
          id: candidate.id,
          type: candidateType(candidate.intent),
          capabilities: candidate.requiredCapabilities,
          health: candidate.rejectionReasons.length ? 'unhealthy' : 'healthy',
          metrics: { recoveryCost: candidate.risk, availabilityRatio: candidate.expectedBenefit },
          policyCompatibility: candidate.rejectionReasons.length === 0,
          securityCompatibility: context.securityContext.trusted,
          timestamp: candidate.createdAt,
          metadata: { runtimeIntent: candidate.intent },
        })),
        historicalObservations,
        requiredCapabilities: context.capabilitySnapshot.capabilities,
      },
    });

    const selectedId = decision.selectedCandidate?.id;
    if (!selectedId) return candidatesWithHistory;
    const selected = candidatesWithHistory.find((candidate) => candidate.id === selectedId);
    if (!selected) return candidatesWithHistory;
    return [selected, ...candidatesWithHistory.filter((candidate) => candidate.id !== selectedId)];
  }

  private async historyFor(
    candidates: readonly CandidateAction[],
    incidents: readonly Incident[],
    context: RuntimeContext,
  ) {
    const providers = [this.options.historicalEvidence, this.options.federatedEvidence].filter(
      (provider): provider is HistoricalEvidenceProvider => provider !== undefined,
    );
    if (!providers.length) return {};

    const results = await Promise.all(
      providers.map(async (provider) => {
        try {
          return await provider.observationsFor(candidates, incidents, context);
        } catch {
          // Advisory evidence is fail-open. A database, federation, or
          // analysis outage must not block the local canonical control loop.
          return {};
        }
      }),
    );
    return Object.fromEntries(
      candidates.map((candidate) => [
        candidate.id,
        results.flatMap((result) => result[candidate.id] ?? []),
      ]),
    );
  }

  private async pathFor(context: RuntimeContext): Promise<PathStrategyEvidence | undefined> {
    if (!this.options.pathEvidence) return undefined;
    try {
      return await this.options.pathEvidence.evaluate(context);
    } catch {
      // Path evidence is advisory. The canonical runtime remains able to
      // diagnose and recover through other candidates if routing is unavailable.
      return undefined;
    }
  }
}

const applyPathEvidence = (
  candidates: readonly CandidateAction[],
  evidence: PathStrategyEvidence | undefined,
  context: RuntimeContext,
): readonly CandidateAction[] => {
  if (!evidence) return candidates;
  const metadata = {
    pathEvidence: evidence,
    destination: evidence.destination,
    ...(evidence.selectedPathId ? { pathId: evidence.selectedPathId } : {}),
  };

  if (evidence.recommendation !== 'switch') {
    const routeCandidate = candidates.find((candidate) => candidate.intent === 'route_change');
    return routeCandidate
      ? candidates.map((candidate) =>
          candidate === routeCandidate
            ? { ...candidate, metadata: { ...candidate.metadata, ...metadata } }
            : candidate,
        )
      : candidates;
  }

  // A confirmed switch makes the fallback noop contradictory. Remove only that noop;
  // preserve the ordering of every other actionable candidate (including security responses).
  const actionableCandidates = candidates.filter((candidate) => candidate.intent !== 'noop');
  const routeCandidate = actionableCandidates.find(
    (candidate) => candidate.intent === 'route_change',
  );
  if (routeCandidate) {
    const updatedRouteCandidate = {
      ...routeCandidate,
      expectedBenefit: Math.max(routeCandidate.expectedBenefit, evidence.expectedBenefit),
      risk: Math.min(routeCandidate.risk, evidence.risk),
      confidence: Math.max(routeCandidate.confidence, evidence.confidence),
      metadata: { ...routeCandidate.metadata, ...metadata },
    };
    return actionableCandidates.map((candidate) =>
      candidate === routeCandidate ? updatedRouteCandidate : candidate,
    );
  }

  const confidence = Math.max(0.01, Math.min(1, evidence.confidence));
  const candidate: CandidateAction = {
    id: nextId('candidate'),
    schemaVersion: 1,
    createdAt: nowIso(),
    correlationId: context.correlationId,
    source: 'routing-path-evidence',
    metadata,
    intent: 'route_change',
    expectedBenefit: evidence.expectedBenefit,
    risk: evidence.risk,
    confidence,
    requiredCapabilities: ['route.write'],
    dependencies: ['route_change', evidence.selectedPathId ?? 'routing'],
    postconditions: ['route_change verified', 'destination reachable'],
    verificationRequirements: ['route_change postcondition', 'destination outcome'],
    rollbackStrategy: 'restore-previous-route',
    rejectionReasons: [],
  };
  return [...actionableCandidates, candidate];
};

/**
 * The local failover providers publish one signal per address family. Both families use the
 * same canonical routing engine, so both must reach the decision loop even when the runtime has
 * no incident for them: the IPv4 probes use the base metric names and IPv6 probes suffix them
 * with `_ipv6`.
 */
const isRouteChangeSignal = (observation: Observation): boolean => {
  const hasDestination =
    typeof observation.metadata.destination === 'string' &&
    observation.metadata.destination.length > 0;
  if (!hasDestination) return false;
  return (
    ((observation.metric === 'destination_egress_reachable' ||
      observation.metric === 'destination_egress_reachable_ipv6') &&
      observation.value === false) ||
    ((observation.metric === 'uplink_failback_available' ||
      observation.metric === 'uplink_failback_available_ipv6') &&
      observation.value === true)
  );
};
/**
 * A health re-probe is the diagnostic fallback for incidents that have no specific remedy.
 * Once a concrete, policy-permitted mutation candidate exists, every re-probe is redundant:
 * the mutation's own execution re-observes, and ranking a low-risk re-probe above a confirmed
 * repair would leave the runtime re-checking instead of acting (an unboosted,
 * routing-confirmed route switch used to lose to a re-probe, so opt-in failback and
 * agent-independent failover never executed).
 * When no mutation is permitted in this context — simulation/safe cycles or observe-only host
 * trust strip mutation intents from allowedActions — the re-probe is the only honest action
 * left, so it is kept rather than leaving only a plan policy must block.
 */
const dropRedundantReprobes = (
  candidates: readonly CandidateAction[],
  context: RuntimeContext,
): readonly CandidateAction[] => {
  const allowed = context.policySnapshot.policy.allowedActions;
  const denied = context.policySnapshot.policy.deniedActions;
  const hasPermittedMutation = candidates.some(
    (candidate) =>
      intentMutates(candidate.intent) &&
      allowed.includes(candidate.intent) &&
      !denied.includes(candidate.intent),
  );
  if (!hasPermittedMutation) return candidates;
  return candidates.filter((candidate) => candidate.intent !== 'health_reprobe');
};

const withIntentMetadata = (
  candidates: readonly CandidateAction[],
  intent: CompiledIntent | undefined,
): readonly CandidateAction[] => {
  if (!intent) return candidates;
  const target = intent.target.destination ?? intent.target.hostname;
  return candidates.map((candidate) => ({
    ...candidate,
    metadata: {
      ...candidate.metadata,
      intent: {
        id: intent.intentId,
        version: intent.version,
        priority: intent.priority,
        desiredOutcome: intent.desiredOutcome,
        objectives: intent.objectives,
      },
      ...(target ? { destination: target } : {}),
    },
  }));
};

const annotateHistory = (
  candidates: readonly CandidateAction[],
  history: Readonly<
    Record<string, readonly import('@irp/network-intelligence').HistoricalObservation[]>
  >,
): readonly CandidateAction[] =>
  candidates.map((candidate) => {
    const observations = history[candidate.id] ?? [];
    if (!observations.length) return candidate;
    const successes = observations.filter(
      (observation) => observation.availabilityRatio === 1,
    ).length;
    return {
      ...candidate,
      metadata: {
        ...candidate.metadata,
        historicalEvidence: {
          sampleCount: observations.length,
          successRatio: successes / observations.length,
          freshestAt: observations.reduce(
            (freshest, observation) =>
              observation.timestamp > freshest ? observation.timestamp : freshest,
            observations[0]!.timestamp,
          ),
        },
      },
    };
  });

const candidateType = (intent: CandidateAction['intent']) => {
  switch (intent) {
    case 'dns_switch':
      return 'dns-resolver' as const;
    case 'connectivity_failover':
    case 'provider_switch':
      return 'connectivity-source' as const;
    case 'route_change':
      return 'route' as const;
    case 'tunnel_switch':
      return 'tunnel' as const;
    default:
      return 'route' as const;
  }
};

const decisionType = (intent: CandidateAction['intent'] | undefined): DecisionType => {
  switch (intent) {
    case 'dns_switch':
      return 'dnsDecision';
    case 'connectivity_failover':
    case 'provider_switch':
      return 'failoverDecision';
    case 'route_change':
      return 'routeDecision';
    case 'tunnel_switch':
      return 'tunnelDecision';
    default:
      return 'connectivityDecision';
  }
};

/**
 * A source-only failover cannot change which path a destination takes. When path evidence has
 * already recommended switching the route to the failing destination, that route change is the
 * answer to an egress failure, so the diagnosis prefers it over a failover of the active source.
 */
const hasRouteSwitchEvidence = (candidates: readonly CandidateAction[]): boolean =>
  candidates.some(
    (candidate) =>
      candidate.intent === 'route_change' &&
      (candidate.metadata as { pathEvidence?: { recommendation?: string } }).pathEvidence
        ?.recommendation === 'switch',
  );

const preferredIntent = (
  recommendation: AgentRecommendation,
  candidates: readonly CandidateAction[],
): CandidateAction['intent'] | null => {
  switch (recommendation.diagnosis) {
    case 'dns_failure':
      return 'dns_switch';
    case 'packet_loss':
    case 'latency_degradation':
      return 'route_change';
    case 'upstream_or_egress_issue':
      return hasRouteSwitchEvidence(candidates) ? 'route_change' : 'connectivity_failover';
    case 'transport_failure':
    case 'ipv6_failure':
      return 'connectivity_failover';
    case 'tls_failure':
      return 'health_reprobe';
    default:
      return null;
  }
};

const requiredCapabilities = (intent: CandidateAction['intent']): readonly string[] => {
  switch (intent) {
    case 'dns_switch':
      return ['dns.write'];
    case 'route_change':
      return ['route.write'];
    case 'connectivity_failover':
      return ['connectivity.failover'];
    case 'tunnel_switch':
      return ['tunnel.write'];
    case 'health_reprobe':
      return ['network.observe'];
    default:
      return [];
  }
};

const applyRecommendation = (
  candidates: readonly CandidateAction[],
  recommendation: AgentRecommendation | null,
): readonly CandidateAction[] => {
  if (!recommendation || recommendation.confidence < 0.65) return candidates;
  const preferred = preferredIntent(recommendation, candidates);
  if (!preferred) return candidates;

  return candidates.map((candidate) =>
    candidate.intent === preferred
      ? {
          ...candidate,
          confidence: Math.max(candidate.confidence, recommendation.confidence),
          risk: Math.min(candidate.risk, Math.max(0, 1 - recommendation.confidence)),
          metadata: {
            ...candidate.metadata,
            intelligence: {
              diagnosis: recommendation.diagnosis,
              confidence: recommendation.confidence,
              generatedBy: recommendation.generatedBy,
              evidence: recommendation.evidence,
            },
          },
        }
      : candidate,
  );
};

const ensureRecommendedCandidate = (
  candidates: readonly CandidateAction[],
  recommendation: AgentRecommendation | null,
  context: RuntimeContext,
): readonly CandidateAction[] => {
  if (!recommendation || recommendation.confidence < 0.65) return candidates;
  const preferred = preferredIntent(recommendation, candidates);
  if (!preferred || candidates.some((candidate) => candidate.intent === preferred))
    return candidates;

  const confidence = Math.max(0.65, Math.min(1, recommendation.confidence));
  const candidate: CandidateAction = {
    id: nextId('candidate'),
    schemaVersion: 1,
    createdAt: nowIso(),
    correlationId: context.correlationId,
    source: 'internet-intelligence-agent',
    metadata: {
      synthesized: true,
      intelligence: {
        diagnosis: recommendation.diagnosis,
        confidence,
        generatedBy: recommendation.generatedBy,
        evidence: recommendation.evidence,
      },
    },
    intent: preferred,
    expectedBenefit: confidence,
    risk: Math.max(0, 1 - confidence),
    confidence,
    requiredCapabilities: requiredCapabilities(preferred),
    dependencies: [preferred],
    postconditions: [`${preferred} verified`],
    verificationRequirements: [`${preferred} postcondition`],
    rollbackStrategy: preferred === 'connectivity_failover' ? 'restore-previous-source' : undefined,
    rejectionReasons: [],
  };
  return [...candidates, candidate];
};

const metric = (batch: ObservationBatch, names: readonly string[]): number | null => {
  for (const name of names) {
    const observation = batch.observations.find((item) => item.metric === name);
    if (typeof observation?.value === 'number' && Number.isFinite(observation.value))
      return observation.value;
  }
  return null;
};

const booleanMetric = (
  batch: ObservationBatch,
  names: readonly string[],
  fallback: boolean,
): boolean => {
  for (const name of names) {
    const observation = batch.observations.find((item) => item.metric === name);
    if (typeof observation?.value === 'boolean') return observation.value;
  }
  return fallback;
};

const toInternetEvidence = (batch: ObservationBatch): InternetEvidence => {
  const gatewayReachable = booleanMetric(
    batch,
    ['gateway_reachable', 'linux_interfaces_available'],
    true,
  );
  const internetReachable = booleanMetric(batch, ['internet_reachable'], gatewayReachable);
  const ipv4Connectivity = booleanMetric(batch, ['ipv4_connectivity'], gatewayReachable);
  const ipv6Connectivity = booleanMetric(batch, ['ipv6_connectivity'], ipv4Connectivity);
  const latencyMs = metric(batch, ['latency_ms', 'network_latency_ms']);
  const packetLossRatio = metric(batch, ['packet_loss_ratio', 'packet_loss']) ?? 0;
  const dnsLookupMs = metric(batch, ['dns_lookup_ms', 'dns_latency_ms']);
  const httpResponseMs = metric(batch, ['http_response_ms', 'http_latency_ms']);
  const httpsHandshakeMs = metric(batch, ['https_handshake_ms', 'tls_handshake_ms']);
  const qualityScore =
    metric(batch, ['quality_score', 'network_quality_score']) ??
    Math.max(0, Math.min(100, 100 - (latencyMs ?? 0) / 5 - packetLossRatio * 100));

  return {
    timestamp: batch.createdAt,
    latencyMs,
    jitterMs: metric(batch, ['jitter_ms', 'network_jitter_ms']),
    packetLossRatio,
    dnsLookupMs,
    httpResponseMs,
    httpsHandshakeMs,
    ipv4Connectivity,
    ipv6Connectivity,
    gatewayReachable,
    internetReachable,
    ...(batch.observations.some(
      (item) =>
        isRouteChangeSignal(item) &&
        (item.metric === 'destination_egress_reachable' ||
          item.metric === 'destination_egress_reachable_ipv6') &&
        item.value === false,
    )
      ? { destinationEgressReachable: false }
      : {}),
    qualityScore,
  };
};
