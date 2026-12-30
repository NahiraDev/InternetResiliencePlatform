/**
 * Legacy opt-in Tor (Snowflake) supervisor retained for API compatibility. The production
 * Linux daemon now composes Tor into the shared canonical tunnel control plane and does not
 * instantiate this supervisor. No route, DNS or system proxy setting is changed.
 */
import type { CanonicalTunnelControlPlane } from '@irp/resilience-runtime';
import type { RoutingEngine } from '@irp/routing';
import { TorProvider, type TunnelConfiguration } from '@irp/tunnel';
import { LinuxTorRouteProvider } from './linux-tor-route-provider.js';

export const DEFAULT_TOR_FALLBACK_SOCKS_PORT = 9250;

export interface LinuxTorFallbackOptions {
  readonly socksPort: number;
  readonly dataDirectoryRoot: string;
  /** Existing canonical tunnel plane. This supervisor never creates a tunnel authority. */
  readonly controlPlane: CanonicalTunnelControlPlane;
  readonly routing?: RoutingEngine;
  readonly onStatus?: (status: 'ready' | 'retrying', detail: Record<string, unknown>) => void;
  /** Provider already registered in `controlPlane` by the canonical composition. */
  readonly provider: TorProvider;
  /**
   * Explicit operator consent for managed community egress. Refused unless exactly
   * `{ communityEgress: true }`; there is no implicit default. Mirrors the
   * `IRP_TOR_FALLBACK_ENABLED` configuration gate in code so a caller can never
   * enable community relays silently.
   */
  readonly consent?: { readonly communityEgress: boolean };
  readonly retryDelayMs?: number;
  readonly maxRetryDelayMs?: number;
  readonly monitorIntervalMs?: number;
}

export class LinuxTorFallback {
  private readonly provider: TorProvider;
  private readonly controlPlane: CanonicalTunnelControlPlane;
  private tunnelId: string | undefined;
  private timer: NodeJS.Timeout | undefined;
  private inFlight: Promise<void> | undefined;
  private failures = 0;
  private started = false;
  private stopped = false;

  constructor(private readonly options: LinuxTorFallbackOptions) {
    if (options.consent?.communityEgress !== true) {
      throw new Error(
        'managed Tor fallback requires explicit community-egress consent; it is never enabled by default',
      );
    }
    if (!options.controlPlane.configured) {
      throw new Error('managed Tor requires an enabled canonical tunnel control plane');
    }
    this.provider = options.provider;
    this.controlPlane = options.controlPlane;
    if (this.controlPlane.managedTunnel) {
      throw new Error('managed Tor fallback requires an idle canonical tunnel control plane');
    }
    options.routing?.registerProvider(
      new LinuxTorRouteProvider(this.provider, () => this.ownedTunnelId()),
    );
  }

  /** Returns at once; bootstrap can take minutes and must not delay the daemon. */
  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    this.run(async () => {
      await this.provider.discardOrphan();
      await this.connect();
    });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    this.tunnelId = undefined;
    // Ends a bootstrap in progress; the control plane then releases its tunnel.
    await this.provider.shutdown();
    await this.inFlight;
    await this.rollbackOwnedTunnel();
  }

  private run(step: () => Promise<void>): void {
    this.inFlight = step().catch((error: unknown) => this.retry(error));
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    // Bind strictly to the registered provider on the canonical plane: never let the
    // plane's primary/first-authorized provider answer for this supervisor.
    const result = await this.controlPlane.connect({ providerId: this.provider.id });
    if (result.providerId !== this.provider.id) {
      throw new Error(
        `canonical tunnel plane connected an unexpected provider: ${result.providerId}`,
      );
    }
    if (this.stopped) return;
    this.tunnelId = result.tunnelId;
    this.failures = 0;
    this.options.onStatus?.('ready', { socksPort: this.options.socksPort });
    this.schedule(this.options.monitorIntervalMs ?? 30_000, () => this.monitor());
  }

  /**
   * The tunnel is advertised to routing only while the canonical plane still attributes the
   * managed tunnel to this supervisor's provider. Ownership cannot be proven (the plane does
   * not name owners, or names another provider): no path is offered. TCP-only scope is
   * preserved because an unattributed tunnel never becomes a route.
   */
  private ownedTunnelId(): string | undefined {
    const id = this.tunnelId;
    if (id === undefined) return undefined;
    return this.controlPlane.providerIdForTunnel?.(id) === this.provider.id ? id : undefined;
  }

  /**
   * Rolls back only a managed tunnel the canonical plane attributes to this provider. A tunnel
   * owned by another provider (or of unprovable ownership) is never torn down by this
   * supervisor: releasing it belongs to its own owner's lifecycle.
   */
  private async rollbackOwnedTunnel(): Promise<void> {
    const managed = this.controlPlane.managedTunnel;
    if (managed === undefined) return;
    if (this.controlPlane.providerIdForTunnel?.(managed) !== this.provider.id) return;
    await this.controlPlane.rollback().catch(() => false);
  }

  /** The provider restarts Tor itself; this rebuilds the tunnel once it has given up. */
  private async monitor(): Promise<void> {
    const id = this.tunnelId;
    if (id !== undefined && this.provider.getRuntimeStatus(id)?.['restartExhausted'] !== true) {
      this.schedule(this.options.monitorIntervalMs ?? 30_000, () => this.monitor());
      return;
    }
    throw new Error('managed tor restarts exhausted');
  }

  private async retry(error: unknown): Promise<void> {
    this.tunnelId = undefined;
    if (this.stopped) return;
    await this.rollbackOwnedTunnel();
    const delay = Math.min(
      this.options.maxRetryDelayMs ?? 300_000,
      (this.options.retryDelayMs ?? 5_000) * 2 ** Math.min(this.failures, 16),
    );
    this.failures += 1;
    this.options.onStatus?.('retrying', {
      attempt: this.failures,
      delayMs: delay,
      error: error instanceof Error ? error.message : String(error),
    });
    this.schedule(delay, () => this.connect());
  }

  private schedule(delayMs: number, step: () => Promise<void>): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => this.run(step), delayMs);
    this.timer.unref?.();
  }
}

export function torTunnelConfiguration(port: number): TunnelConfiguration {
  return {
    endpoint: {
      host: '127.0.0.1',
      port,
      protocol: 'socks5',
      addressFamily: 'ipv4',
      metadata: {},
    },
    routingMode: 'proxyOnly',
    scope: 'application',
    dnsMode: 'resolverDecision',
    authentication: { type: 'none' },
    securityProfile: 'secure',
    capabilities: ['tcp', 'proxyOnly'],
    keepalive: { enabled: false, intervalMs: 0, timeoutMs: 0 },
    mtu: { validationStatus: 'unknown' },
    timeoutMs: 180_000,
    retryLimit: 0,
  };
}
