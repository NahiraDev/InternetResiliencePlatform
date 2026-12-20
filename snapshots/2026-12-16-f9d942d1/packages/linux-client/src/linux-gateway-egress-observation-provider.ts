/**
 * Observes whether the operator's gateway destination is reachable over the current path.
 *
 * It is the signal that lets the canonical decision provider propose a failover to a gateway. It
 * only probes; every mutation stays behind the runtime's privileged boundary.
 */
import type {
  CanonicalDestinationOutcome,
  ObservationProvider,
  ObservationProviderResult,
  RuntimeContext,
} from '@irp/resilience-runtime';
import type { RoutingDestination } from '@irp/routing';

export class LinuxGatewayEgressObservationProvider implements ObservationProvider {
  readonly id = 'linux-gateway-egress';

  constructor(
    private readonly destination: RoutingDestination,
    private readonly verify: (
      destination: RoutingDestination,
      context: RuntimeContext,
    ) => Promise<CanonicalDestinationOutcome>,
  ) {}

  async collect(context: RuntimeContext): Promise<ObservationProviderResult> {
    const outcome = await this.verify(this.destination, context);
    const collectedAt = new Date().toISOString();
    const reachable = outcome.status === 'reachable';
    return {
      providerId: this.id,
      collectedAt,
      errors: [],
      observations: [
        {
          id: `${this.id}-${context.correlationId}`,
          schemaVersion: 1,
          createdAt: collectedAt,
          correlationId: context.correlationId,
          source: this.id,
          // Deliberately not `destination`: that key asks the route planner for a route change.
          metadata: { egressTarget: `${this.destination.value}:${String(this.destination.port)}` },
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
  }
}
