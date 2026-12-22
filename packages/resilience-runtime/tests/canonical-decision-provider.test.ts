import { describe, expect, it } from 'vitest';
import type { Incident, ObservationBatch, RuntimeContext } from '../src/domain/types.js';
import { CanonicalDecisionProvider } from '../src/canonical-decision-provider.js';
import { DeterministicPlanner } from '../src/index.js';
import { compileNetworkIntent } from '../src/intent/compiler.js';
import { createNetworkIntent } from '@irp/core';

const context = (observations: ObservationBatch): RuntimeContext => ({
  runtimeId: 'test-runtime',
  correlationId: 'test-correlation',
  mode: 'simulation',
  policySnapshot: {
    id: 'policy',
    schemaVersion: 1,
    createdAt: observations.createdAt,
    source: 'test',
    metadata: {},
    policy: {
      allowedActions: ['dns_switch', 'connectivity_failover', 'route_change', 'health_reprobe'],
      deniedActions: [],
      capabilityRequirements: {},
      securityConstraints: [],
      actionBudget: 10,
      maxConcurrentActions: 1,
      confidenceThreshold: 0.65,
      telemetryFreshnessMs: 60_000,
      simulationOnly: true,
      failClosed: true,
    },
  },
  capabilitySnapshot: {
    id: 'capabilities',
    schemaVersion: 1,
    createdAt: observations.createdAt,
    source: 'test',
    metadata: {},
    capabilities: ['dns.write'],
    trusted: true,
  },
  observationSnapshot: observations,
  deadline: new Date(Date.now() + 1_000).toISOString(),
  cancelled: false,
  securityContext: { trusted: true },
  configuration: {
    enabled: true,
    mode: 'simulation',
    cycleIntervalMs: 30_000,
    maxActionsPerCycle: 1,
    maxConcurrentActions: 1,
    observationFreshnessMs: 60_000,
    decisionTimeoutMs: 500,
    verificationTimeoutMs: 500,
    recoveryTimeoutMs: 500,
    persistenceMode: 'memory',
    replayEnabled: true,
  },
});

const batch = (metrics: Record<string, unknown>): ObservationBatch => ({
  id: 'batch',
  schemaVersion: 1,
  createdAt: new Date().toISOString(),
  source: 'test',
  metadata: {},
  observations: Object.entries(metrics).map(([metric, value]) => ({
    id: metric,
    schemaVersion: 1,
    createdAt: new Date().toISOString(),
    source: 'test',
    metadata: {},
    category: 'network',
    metric,
    value,
    timestamp: new Date().toISOString(),
    freshnessMs: 0,
    confidence: 1,
    severity: 'warning',
    status: 'degraded',
  })),
  stale: false,
  minConfidence: 1,
});

describe('CanonicalDecisionProvider', () => {
  it('mounts the internet intelligence diagnosis into the runtime decision candidates', async () => {
    const provider = new CanonicalDecisionProvider();
    const result = await provider.decide(
      [
        {
          id: 'incident-1',
          schemaVersion: 1,
          createdAt: new Date().toISOString(),
          correlationId: 'test-correlation',
          source: 'test',
          metadata: {},
          rootCause: 'dns failure',
          affectedComponents: ['dns'],
          confidence: 0.9,
          evidence: ['dns unavailable'],
          correlationReason: 'test',
          classification: 'primary_failure',
        },
      ],
      context(batch({ internet_reachable: false, dns_lookup_ms: null })),
    );

    const dns = result.find((candidate) => candidate.intent === 'dns_switch');
    expect(dns?.metadata).toMatchObject({
      intelligence: { diagnosis: 'dns_failure' },
    });
    expect(dns?.confidence).toBeGreaterThanOrEqual(0.92);
  });

  it('does not invoke intelligence when there is no incident', async () => {
    const provider = new CanonicalDecisionProvider();
    const result = await provider.decide([], context(batch({ internet_reachable: true })));
    expect(result).toHaveLength(1);
    expect(result[0]?.intent).toBe('noop');
  });

  it('prioritizes an observation-driven route switch without requiring an incident', async () => {
    let pathEvidenceCalls = 0;
    const provider = new CanonicalDecisionProvider(undefined, {
      pathEvidence: {
        evaluate: async () => {
          pathEvidenceCalls += 1;
          return {
            destination: '0.0.0.0/0',
            recommendation: 'switch',
            currentPathId: 'path:primary',
            selectedPathId: 'path:secondary',
            currentScore: 0,
            selectedScore: 90,
            candidatePaths: [
              {
                id: 'path:primary',
                type: 'direct',
                score: 0,
                state: 'failed',
                failureDomains: ['isp-a'],
              },
              {
                id: 'path:secondary',
                type: 'direct',
                score: 90,
                state: 'available',
                failureDomains: ['isp-b'],
              },
            ],
            diverseAlternativeCount: 1,
            confidence: 0.9,
            expectedBenefit: 0.9,
            risk: 0.1,
            explanation: ['the active uplink failed and a healthy alternative is available'],
          };
        },
      },
    });
    const failed = batch({ destination_egress_reachable: false });
    const observationSnapshot = {
      ...failed,
      observations: failed.observations.map((observation) => ({
        ...observation,
        metadata: { destination: '0.0.0.0/0' },
      })),
    };

    const result = await provider.decide([], context(observationSnapshot));

    expect(pathEvidenceCalls).toBe(1);
    expect(result[0]?.intent).toBe('route_change');
    expect(result.some((candidate) => candidate.intent === 'noop')).toBe(false);
    expect(result[0]?.metadata).toMatchObject({
      destination: '0.0.0.0/0',
      pathId: 'path:secondary',
      pathEvidence: { recommendation: 'switch', selectedPathId: 'path:secondary' },
    });
  });

  it('synthesizes gateway failover from an unreachable egress observation that carries no destination', async () => {
    const provider = new CanonicalDecisionProvider();
    for (const metric of ['destination_egress_reachable', 'destination_egress_reachable_ipv6']) {
      const observationBatch = batch({ [metric]: false });
      const observationSnapshot = {
        ...observationBatch,
        observations: observationBatch.observations.map((observation) => ({
          ...observation,
          metadata: { egressTarget: '198.51.100.10:18080' },
          status: 'failed' as const,
        })),
      };
      const result = await provider.decide(
        [
          {
            id: `incident-${metric}`,
            schemaVersion: 1,
            createdAt: new Date().toISOString(),
            correlationId: 'test-correlation',
            source: 'test',
            metadata: {},
            rootCause: `connectivity_${metric}`,
            affectedComponents: ['connectivity'],
            confidence: 0.95,
            evidence: [metric],
            correlationReason: 'test',
            classification: 'independent_failure',
          },
        ],
        context(observationSnapshot),
      );
      expect(result.some((candidate) => candidate.intent === 'connectivity_failover')).toBe(true);
    }
  });

  it('routes IPv6 failover and failback observations through the same decision loop', async () => {
    let evaluations = 0;
    const provider = new CanonicalDecisionProvider(undefined, {
      pathEvidence: {
        evaluate: async () => {
          evaluations += 1;
          return {
            destination: '::/0',
            recommendation: 'switch',
            currentPathId: 'path:ipv6-primary',
            selectedPathId: 'path:ipv6-secondary',
            currentScore: 0,
            selectedScore: 90,
            candidatePaths: [
              {
                id: 'path:ipv6-primary',
                type: 'direct',
                score: 0,
                state: 'failed',
                failureDomains: ['isp-a'],
              },
              {
                id: 'path:ipv6-secondary',
                type: 'direct',
                score: 90,
                state: 'available',
                failureDomains: ['isp-b'],
              },
            ],
            diverseAlternativeCount: 1,
            confidence: 0.9,
            expectedBenefit: 0.9,
            risk: 0.1,
            explanation: ['the active IPv6 uplink failed and a healthy alternative is available'],
          };
        },
      },
    });

    for (const [metric, value] of [
      ['destination_egress_reachable_ipv6', false],
      ['uplink_failback_available_ipv6', true],
    ] as const) {
      const observationBatch = batch({ [metric]: value });
      const observationSnapshot = {
        ...observationBatch,
        observations: observationBatch.observations.map((observation) => ({
          ...observation,
          metadata: { destination: '::/0' },
        })),
      };
      const result = await provider.decide([], context(observationSnapshot));
      expect(result[0]?.intent).toBe('route_change');
      expect(result[0]?.metadata).toMatchObject({
        destination: '::/0',
        pathEvidence: { recommendation: 'switch' },
      });
    }
    expect(evaluations).toBe(2);
  });

  it('carries a compiled intent into candidate metadata without granting execution authority', async () => {
    const intent = {
      ...createNetworkIntent({
        id: 'intent-destination',
        spec: { outcome: 'Maintain access', target: { destination: 'github.com' } },
      }),
      status: 'active' as const,
    };
    const result = await new CanonicalDecisionProvider().decide([], {
      ...context(batch({ internet_reachable: true })),
      compiledIntent: compileNetworkIntent(intent),
    });

    expect(result[0]?.intent).toBe('noop');
    expect(result[0]?.metadata).toMatchObject({
      intent: { id: 'intent-destination', desiredOutcome: 'Maintain access' },
      destination: 'github.com',
    });
  });

  it('mounts routing path evidence before canonical policy and execution', async () => {
    const provider = new CanonicalDecisionProvider(undefined, {
      pathEvidence: {
        evaluate: async () => ({
          destination: 'github.com',
          recommendation: 'switch',
          currentPathId: 'path:direct-a',
          selectedPathId: 'path:tunnel-b',
          currentScore: 35,
          selectedScore: 90,
          candidatePaths: [
            {
              id: 'path:direct-a',
              type: 'direct',
              score: 35,
              state: 'degraded',
              failureDomains: ['isp-a'],
            },
            {
              id: 'path:tunnel-b',
              type: 'tunnel',
              score: 90,
              state: 'available',
              failureDomains: ['provider-b'],
            },
          ],
          diverseAlternativeCount: 1,
          confidence: 0.9,
          expectedBenefit: 0.55,
          risk: 0.2,
          explanation: ['selected tunnel-b by score'],
        }),
      },
    });
    const result = await provider.decide(
      [
        {
          id: 'incident-2',
          schemaVersion: 1,
          createdAt: new Date().toISOString(),
          correlationId: 'test-correlation',
          source: 'test',
          metadata: {},
          rootCause: 'network path degradation',
          affectedComponents: ['route'],
          confidence: 0.9,
          evidence: ['direct path degraded'],
          correlationReason: 'test',
          classification: 'primary_failure',
        },
      ],
      context(batch({ internet_reachable: false, packet_loss_percent: 0.4 })),
    );

    expect(result.find((candidate) => candidate.intent === 'route_change')?.metadata).toMatchObject(
      {
        pathEvidence: {
          selectedPathId: 'path:tunnel-b',
          diverseAlternativeCount: 1,
        },
        pathId: 'path:tunnel-b',
      },
    );
  });

  const noiseIncident = (): Incident => ({
    id: 'incident-mptcp',
    schemaVersion: 1,
    createdAt: new Date().toISOString(),
    correlationId: 'test-correlation',
    source: 'test',
    metadata: {},
    rootCause: 'network_mptcp_endpoint_count',
    affectedComponents: ['mptcp'],
    confidence: 0.95,
    evidence: ['mptcp-endpoints'],
    correlationReason: 'test',
    classification: 'independent_failure',
  });

  it('drops redundant health re-probes once a routing-confirmed route switch exists', async () => {
    // The failback shape: the destination is reachable again, so the intelligence agent has
    // no egress-failure diagnosis to boost the switch with. The routing-confirmed switch must
    // still win: a low-risk re-probe used to outrank it, and opt-in failback never executed.
    const provider = new CanonicalDecisionProvider(undefined, {
      pathEvidence: {
        evaluate: async () => ({
          destination: '0.0.0.0/0',
          recommendation: 'switch',
          currentPathId: 'path:uplink-default:01:irpu2',
          selectedPathId: 'path:uplink-default:00:irpv0',
          currentScore: 0,
          selectedScore: 84,
          candidatePaths: [
            {
              id: 'path:uplink-default:00:irpv0',
              type: 'direct' as const,
              score: 84,
              state: 'active' as const,
              failureDomains: ['10.200.0.2'],
            },
            {
              id: 'path:uplink-default:01:irpu2',
              type: 'direct' as const,
              score: 0,
              state: 'active' as const,
              failureDomains: ['10.201.0.2'],
            },
          ],
          diverseAlternativeCount: 0,
          confidence: 0.84,
          expectedBenefit: 0.84,
          risk: 0.45,
          explanation: ['controlled failback: preferred uplink recovered and passed its gates'],
        }),
      },
    });
    const reachable = batch({ destination_egress_reachable: true, quality_score: 80 });
    const observationSnapshot: ObservationBatch = {
      ...reachable,
      observations: reachable.observations.map((observation) => ({
        ...observation,
        metadata: { destination: '0.0.0.0/0' },
      })),
    };

    const result = await provider.decide([noiseIncident()], context(observationSnapshot));

    expect(result.some((candidate) => candidate.intent === 'health_reprobe')).toBe(false);
    const routeChange = result.find((candidate) => candidate.intent === 'route_change');
    expect(routeChange).toBeDefined();
    // The canonical planner must now select the confirmed switch: with the re-probes present
    // the uniform-objective ranking preferred re-checking over acting.
    const planContext: RuntimeContext = {
      ...context(observationSnapshot),
      capabilitySnapshot: {
        ...context(observationSnapshot).capabilitySnapshot,
        capabilities: ['dns.write', 'route.write'],
      },
    };
    const plan = await new DeterministicPlanner().plan(result, planContext);
    expect(plan.selectedAction.intent).toBe('route_change');
  });

  it('keeps health re-probes when policy forbids the concrete mutation', async () => {
    // Simulation/safe cycles and observe-only host trust strip mutation intents from
    // allowedActions. Dropping the re-probe then would leave only a plan policy must
    // block; the re-probe is the honest remaining action.
    const provider = new CanonicalDecisionProvider(undefined, {
      pathEvidence: {
        evaluate: async () => ({
          destination: '0.0.0.0/0',
          recommendation: 'switch',
          selectedPathId: 'path:secondary',
          candidatePaths: [],
          diverseAlternativeCount: 0,
          confidence: 0.8,
          expectedBenefit: 0.8,
          risk: 0.2,
          explanation: ['routing engine selected an eligible path'],
        }),
      },
    });
    const base = context(batch({ quality_score: 80 }));
    const restricted: RuntimeContext = {
      ...base,
      policySnapshot: {
        ...base.policySnapshot,
        policy: { ...base.policySnapshot.policy, allowedActions: ['health_reprobe', 'noop'] },
      },
    };
    const result = await provider.decide([noiseIncident()], restricted);
    expect(result.some((candidate) => candidate.intent === 'health_reprobe')).toBe(true);
  });

  it('keeps health re-probes when no concrete remedy candidate exists', async () => {
    const provider = new CanonicalDecisionProvider();
    const result = await provider.decide(
      [noiseIncident()],
      context(batch({ internet_reachable: true, quality_score: 80 })),
    );
    expect(result.length).toBeGreaterThan(0);
    expect(result.every((candidate) => candidate.intent === 'health_reprobe')).toBe(true);
  });
});
