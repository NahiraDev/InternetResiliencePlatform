/**
 * Advertises a connected managed Tor tunnel to the canonical RoutingEngine as an
 * application-scoped, TCP-only proxy path. It installs no route. The path exists
 * only while the tunnel is ready with verified external egress.
 */
import {
  applicationProxyDestinationBlocked,
  type DiscoveredRoute,
  type RouteDiscoveryProvider,
  type RoutePlan,
  type RoutingDecisionContext,
} from '@irp/routing';
import type { TorProvider, Tunnel } from '@irp/tunnel';

export class LinuxTorRouteProvider implements RouteDiscoveryProvider {
  readonly id = 'tor';

  constructor(
    private readonly tor: Pick<TorProvider, 'getRuntimeStatus' | 'healthCheck'>,
    private readonly tunnelId: () => string | undefined,
  ) {}

  async discoverRoutes(context: RoutingDecisionContext): Promise<DiscoveredRoute[]> {
    const { destination } = context;
    const protocol = destination.protocol?.trim().toLowerCase();
    // SOCKS5 TCP CONNECT is the only supported transport. Unknown/missing protocols fail
    // closed; do not infer TCP merely because UDP/QUIC was not explicitly named.
    if (protocol !== 'tcp') return [];
    if (applicationProxyDestinationBlocked(destination)) return [];
    const id = this.tunnelId();
    if (id === undefined) return [];
    const status = this.tor.getRuntimeStatus(id);
    const egress = status?.['egress'] as { verified?: boolean } | undefined;
    if (status?.['ready'] !== true || egress?.verified !== true) return [];
    return [
      {
        id: `tor:${id}`,
        destination: destination.value ?? '',
        source: `${this.id}:${id}`,
        // Ranks behind direct and tunnel paths with the usual metrics: this is a fallback.
        metric: 900,
        metadata: {
          pathType: 'proxy',
          providerId: this.id,
          applicationScoped: true,
          proxyOnly: true,
          egressVerified: true,
          socksEndpoint: status['socksEndpoint'],
        },
      },
    ];
  }

  /** Re-proves external egress; healthCheck probes through the SOCKS listener. */
  async verify(_plan: RoutePlan): Promise<boolean> {
    const id = this.tunnelId();
    if (id === undefined) return false;
    const health = await this.tor.healthCheck({ id } as Tunnel);
    return health.status === 'healthy';
  }
}
