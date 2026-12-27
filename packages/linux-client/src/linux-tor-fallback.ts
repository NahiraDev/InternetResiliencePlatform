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
    if (!options.controlPlane.configured) {
      throw new Error('managed Tor requires an enabled canonical tunnel control plane');
    }
    this.provider = options.provider;
    this.controlPlane = options.controlPlane;
    if (this.controlPlane.managedTunnel) {
      throw new Error('managed Tor fallback requires an idle canonical tunnel control plane');
    }
    options.routing?.registerProvider(
      new LinuxTorRouteProvider(this.provider, () => this.tunnelId),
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
    await this.controlPlane.rollback();
  }

  private run(step: () => Promise<void>): void {
    this.inFlight = step().catch((error: unknown) => this.retry(error));
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    const { tunnelId } = await this.controlPlane.connect();
    if (this.stopped) return;
    this.tunnelId = tunnelId;
    this.failures = 0;
    this.options.onStatus?.('ready', { socksPort: this.options.socksPort });
    this.schedule(this.options.monitorIntervalMs ?? 30_000, () => this.monitor());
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
    await this.controlPlane.rollback().catch(() => false);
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
