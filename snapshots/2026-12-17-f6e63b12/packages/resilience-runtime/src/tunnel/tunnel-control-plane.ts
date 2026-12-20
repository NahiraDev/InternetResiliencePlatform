import type { TunnelConfiguration, TunnelProvider, TunnelProviderRegistry } from '@irp/tunnel';
import { TunnelManager, NftablesKillSwitch, type KillSwitch } from '@irp/tunnel';
import type { CanonicalTunnelControlPlane } from '../canonical-network-adapter.js';

export interface TunnelRegistryControlPlaneOptions {
  enabled?: boolean;
  providerId?: string;
  /**
   * Every provider id this plane is authorized to use. Defaults to `[providerId]`.
   * A host with several enrolled gateways registers one provider instance per gateway
   * and authorizes the whole set here; a connect naming any other provider is refused.
   * `providerId`, when given, is the primary used when a request names none.
   */
  providerIds?: readonly string[];
  /** Resolves the authorized provider for a gateway id (used by `adopt`). */
  providerIdForGateway?: (gatewayId: string) => string | undefined;
  configuration?: TunnelConfiguration;
  maxTunnels?: number;
  killSwitchOptions?: {
    tunnelInterface?: string;
    allowedUdpPorts?: number[];
  };
}

export class TunnelRegistryControlPlane implements CanonicalTunnelControlPlane {
  private readonly manager: TunnelManager;
  private readonly providerId: string | undefined;
  private readonly configuration: TunnelConfiguration | undefined;
  private readonly provider: TunnelProvider | undefined;
  private readonly enabled: boolean;
  private managedTunnelId: string | undefined;
  private activeTunnelId: string | undefined;
  readonly killSwitch: KillSwitch;

  private readonly authorizedProviderIds: ReadonlySet<string>;
  private readonly providerIdForGateway: ((gatewayId: string) => string | undefined) | undefined;

  constructor(
    private readonly registry: TunnelProviderRegistry,
    options: TunnelRegistryControlPlaneOptions = {},
  ) {
    this.enabled = options.enabled === true;
    this.providerId = options.providerId;
    this.configuration = options.configuration;
    this.providerIdForGateway = options.providerIdForGateway;
    const authorized = options.providerIds ?? (options.providerId ? [options.providerId] : []);
    if (
      options.providerId !== undefined &&
      options.providerIds !== undefined &&
      !options.providerIds.includes(options.providerId)
    )
      throw new Error(
        'Tunnel control plane primary provider is not in the authorized provider set',
      );
    this.authorizedProviderIds = new Set(authorized);
    this.manager = new TunnelManager(registry, undefined, undefined, {
      maxTunnels: options.maxTunnels ?? 2,
      maxConcurrentConnects: 1,
    });
    this.provider = this.providerId ? this.registry.get(this.providerId) : undefined;
    const killSwitchOptions: { tunnelInterface?: string; allowedUdpPorts?: number[] } = {};
    if (options.killSwitchOptions?.tunnelInterface !== undefined) {
      killSwitchOptions.tunnelInterface = options.killSwitchOptions.tunnelInterface;
    }
    if (options.killSwitchOptions?.allowedUdpPorts !== undefined) {
      killSwitchOptions.allowedUdpPorts = options.killSwitchOptions.allowedUdpPorts;
    }
    this.killSwitch = new NftablesKillSwitch(killSwitchOptions);
  }

  getKillSwitch(): KillSwitch {
    return this.killSwitch;
  }

  get configured(): boolean {
    return (
      this.enabled &&
      this.configuration !== undefined &&
      this.authorizedProviderIds.size > 0 &&
      [...this.authorizedProviderIds].every((id) => this.registry.get(id) !== undefined) &&
      // With an explicit primary, it must resolve (the historical single-provider rule).
      (this.providerId === undefined || this.provider !== undefined)
    );
  }

  private providerForTunnel(tunnelId: string) {
    const tunnel = this.manager.getTunnel(tunnelId);
    if (!tunnel || !this.authorizedProviderIds.has(tunnel.providerId)) return undefined;
    return this.registry.get(tunnel.providerId);
  }

  private authorizedProviders() {
    return [...this.authorizedProviderIds]
      .map((id) => this.registry.get(id))
      .filter((provider) => provider !== undefined);
  }

  get activeTunnel(): string | undefined {
    return this.activeTunnelId;
  }

  get managedTunnel(): string | undefined {
    return this.managedTunnelId;
  }

  async connect(request?: { providerId?: string; configuration?: TunnelConfiguration }): Promise<{
    tunnelId: string;
    providerId: string;
    connectionId: string;
    interfaceName?: string;
  }> {
    if (!this.configured) throw new Error('Tunnel control plane is not configured');
    const providerId = request?.providerId ?? this.providerId!;
    if (!this.authorizedProviderIds.has(providerId))
      throw new Error('Requested tunnel provider is not authorized by this control plane');
    const provider = this.registry.get(providerId);
    if (!provider) throw new Error('Tunnel control plane is not configured');
    if (this.managedTunnelId !== undefined) {
      throw new Error('A tunnel is already managed by this control plane; use reconnect instead');
    }
    const configuration = request?.configuration ?? this.configuration!;
    const tunnel = await this.manager.configure(providerId, configuration);
    this.managedTunnelId = tunnel.id;
    try {
      const connection = await this.manager.connect(tunnel.id);
      this.activeTunnelId = tunnel.id;
<<<<<<< HEAD
      // Name the actual interface the provider established for this tunnel. The provider's
      // per-tunnel identity record is authoritative; the provider-generated tunnel metadata
      // from `create` is the fallback. Caller-supplied configuration never proves identity.
      const identity = await provider.inspectInterfaceIdentity?.(tunnel.id).catch(() => undefined);
=======
      // Name the actual interface only from the provider's per-tunnel identity record.
      // Generic tunnel metadata can be influenced by caller-supplied configuration and is
      // never accepted as proof of which interface belongs to this tunnel.
      const identity = await this.provider
        ?.inspectInterfaceIdentity?.(tunnel.id)
        .catch(() => undefined);
>>>>>>> 7d73ee95 (fix(capacity): connect durable metering, accounting and restart recovery)
      const interfaceName =
        identity?.tunnelId === tunnel.id && identity.interfaceName
          ? identity.interfaceName
          : undefined;
      return {
        tunnelId: tunnel.id,
        providerId,
        connectionId: connection.id,
        ...(interfaceName ? { interfaceName } : {}),
      };
    } catch (error) {
      this.activeTunnelId = undefined;
      throw error;
    }
  }

  async reconnect(request?: { providerId?: string; tunnelId?: string }): Promise<{
    tunnelId: string;
    providerId: string;
    connectionId: string;
  }> {
    if (!this.configured) throw new Error('Tunnel control plane is not configured');
    const providerId = request?.providerId ?? this.providerId!;
    if (providerId !== this.providerId)
      throw new Error('Requested tunnel provider is not authorized by this control plane');
    const tunnelId = this.managedTunnelId;
    if (tunnelId === undefined) throw new Error('No managed tunnel is available for reconnect');
    if (request?.tunnelId !== undefined && request.tunnelId !== tunnelId) {
      throw new Error('Reconnect request does not match the managed tunnel');
    }
    this.activeTunnelId = undefined;
    const connection = await this.manager.reconnectTunnel(tunnelId);
    this.activeTunnelId = tunnelId;
    return { tunnelId, providerId, connectionId: connection.id };
  }

  async verify(tunnelId: string): Promise<boolean> {
    if (!this.configured || tunnelId !== this.managedTunnelId) return false;
    const tunnel = this.manager.getTunnel(tunnelId);
    if (!tunnel) return false;
    const provider = this.providerForTunnel(tunnelId);
    if (!provider) return false;
    try {
      const health = await provider.healthCheck(tunnel);
      return health.status === 'healthy';
    } catch {
      return false;
    }
  }

  /**
   * Resumes management of a tunnel established by an earlier process. Reads host state only.
   */
  async adopt(configuration?: TunnelConfiguration): Promise<{ tunnelId: string }> {
    if (!this.configured) throw new Error('Tunnel control plane is not configured');
    if (this.managedTunnelId !== undefined) return { tunnelId: this.managedTunnelId };
    const effectiveConfiguration = configuration ?? this.configuration!;
    const gatewayId =
      typeof effectiveConfiguration.metadata?.gatewayId === 'string'
        ? effectiveConfiguration.metadata.gatewayId
        : undefined;
    const providerId =
      (gatewayId !== undefined ? this.providerIdForGateway?.(gatewayId) : undefined) ??
      this.providerId!;
    if (!this.authorizedProviderIds.has(providerId))
      throw new Error('Tunnel control plane is not configured');
    const tunnel = await this.manager.configure(providerId, effectiveConfiguration);
    try {
      await this.manager.adopt(tunnel.id);
    } catch (error) {
      // Nothing on the host was adopted; only the manager's slot is released.
      await this.manager.destroyTunnel(tunnel.id).catch(() => {});
      throw error;
    }
    this.managedTunnelId = tunnel.id;
    this.activeTunnelId = tunnel.id;
    return { tunnelId: tunnel.id };
  }

  /**
   * Whether a managed interface is free, carries an authorized provider's configuration,
   * or neither. With several authorized providers (one per enrolled gateway) every
   * provider is asked about its own interface: owned by any one of them is `owned`;
   * present but owned by none is `foreign`; missing everywhere is `absent`.
   */
  async inspectInterface(): Promise<'absent' | 'owned' | 'foreign'> {
    const providers = this.authorizedProviders().filter((provider) => provider.inspectInterface);
    if (providers.length === 0) throw new Error('The tunnel provider cannot inspect interfaces');
    let sawForeign = false;
    for (const provider of providers) {
      const status = await provider.inspectInterface!();
      if (status === 'owned') return 'owned';
      if (status === 'foreign') sawForeign = true;
    }
    return sawForeign ? 'foreign' : 'absent';
  }

  /**
   * The actual interface identity for the managed tunnel only. Returns undefined when the
   * provider cannot name a per-tunnel interface or when `tunnelId` is not the tunnel this
   * plane manages, so callers fail closed instead of binding traffic to an unknown interface.
   */
  async inspectInterfaceIdentity(
    tunnelId: string,
  ): Promise<
    { tunnelId: string; interfaceName: string; status: 'absent' | 'owned' | 'foreign' } | undefined
  > {
    if (tunnelId !== this.managedTunnelId) return undefined;
    const provider = this.providerForTunnel(tunnelId);
    if (!provider?.inspectInterfaceIdentity) return undefined;
    const identity = await provider.inspectInterfaceIdentity(tunnelId);
    if (!identity || identity.tunnelId !== tunnelId || !identity.interfaceName) return undefined;
    return identity;
  }

  /** Removes an unmanaged leftover of an interrupted establishment. */
  async discardOrphan(): Promise<boolean> {
    if (this.managedTunnelId !== undefined) throw new Error('A managed tunnel is not an orphan');
    for (const provider of this.authorizedProviders()) {
      if (await provider.discardOrphan?.()) return true;
    }
    return false;
  }

  async rollback(): Promise<boolean> {
    const tunnelId = this.managedTunnelId;
    if (tunnelId === undefined) return true;
    try {
      // A retry after a failed release must not disconnect twice.
      if (this.manager.getTunnel(tunnelId)?.state !== 'disconnected')
        await this.manager.disconnectTunnel(tunnelId);
      await this.manager.destroyTunnel(tunnelId);
      this.activeTunnelId = undefined;
      this.managedTunnelId = undefined;
      return true;
    } catch {
      return false;
    }
  }
}
