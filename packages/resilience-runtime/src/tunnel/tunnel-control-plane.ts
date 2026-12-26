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
  private pendingProviderSwitch:
    | {
        readonly previousManagedTunnelId: string | undefined;
        readonly previousActiveTunnelId: string | undefined;
        readonly nextTunnelId: string;
      }
    | undefined;
  private lastRollback:
    | {
        readonly removedTunnelId?: string;
        readonly restoredManagedTunnelId: string | undefined;
        readonly restoredActiveTunnelId: string | undefined;
      }
    | undefined;
  readonly killSwitch: KillSwitch;

  private readonly authorizedProviderIds: Set<string>;
  private readonly providerConfigurations = new Map<string, TunnelConfiguration>();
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
    if (this.providerId && this.configuration) {
      this.providerConfigurations.set(this.providerId, this.configuration);
    }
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

  /**
   * Registers another explicitly authorized provider into this same manager and lifecycle.
   * The provider is not usable until it is registered here with its own validated configuration;
   * this never creates a second TunnelManager or mutation authority.
   */
  registerProvider(provider: TunnelProvider, configuration: TunnelConfiguration): void {
    if (!this.enabled) throw new Error('Tunnel control plane is not configured');
    if (!/^[a-z0-9][a-z0-9._:-]{0,127}$/i.test(provider.id)) {
      throw new Error('Tunnel provider id is invalid');
    }
    if (this.registry.get(provider.id) !== undefined) {
      throw new Error(`Tunnel provider is already registered: ${provider.id}`);
    }
    this.registry.register(provider);
    this.authorizedProviderIds.add(provider.id);
    this.providerConfigurations.set(provider.id, configuration);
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

  providerIdForTunnel(tunnelId: string): string | undefined {
    const tunnel = this.manager.getTunnel(tunnelId);
    if (!tunnel || !this.authorizedProviderIds.has(tunnel.providerId)) return undefined;
    return tunnel.providerId;
  }

  async connect(request?: { providerId?: string; configuration?: TunnelConfiguration }): Promise<{
    tunnelId: string;
    providerId: string;
    connectionId: string;
    interfaceName?: string;
  }> {
    // Only a switch away from an existing tunnel has something to protect until commit().
    if (this.pendingProviderSwitch?.previousManagedTunnelId !== undefined)
      throw new Error('A tunnel provider switch is already in progress');
    // An uncommitted first connection is accepted by asking for a switch. Keeping its record
    // would make rollback() of a rejected candidate tear that working tunnel down.
    this.pendingProviderSwitch = undefined;
    // Record a no-op compensation snapshot before any validation/configuration side effect.
    // Runtime compensation must not tear down the previous provider when a candidate is
    // rejected before a tunnel is even configured.
    this.lastRollback = {
      restoredManagedTunnelId: this.managedTunnelId,
      restoredActiveTunnelId: this.activeTunnelId,
    };
    if (!this.configured) throw new Error('Tunnel control plane is not configured');
    const providerId = request?.providerId ?? this.providerId ?? [...this.authorizedProviderIds][0];
    if (!providerId || !this.authorizedProviderIds.has(providerId))
      throw new Error('Requested tunnel provider is not authorized by this control plane');
    const provider = this.registry.get(providerId);
    if (!provider) throw new Error('Tunnel control plane is not configured');
    const configuration = request?.configuration ?? this.providerConfigurations.get(providerId) ?? this.configuration;
    if (!configuration) throw new Error('No configuration is registered for the requested tunnel provider');

    const previousManagedTunnelId = this.managedTunnelId;
    const previousActiveTunnelId = this.activeTunnelId;
    if (previousManagedTunnelId !== undefined) {
      const previousTunnel = this.manager.getTunnel(previousManagedTunnelId);
      if (!previousTunnel) throw new Error('Managed tunnel state is inconsistent; refusing provider switch');
      if (previousTunnel.providerId === providerId)
        throw new Error('The requested provider already owns the managed tunnel; use reconnect instead');
    }

    const tunnel = await this.manager.configure(providerId, configuration);
    this.pendingProviderSwitch = {
      previousManagedTunnelId,
      previousActiveTunnelId,
      nextTunnelId: tunnel.id,
    };
    try {
      const connection = await this.manager.connect(tunnel.id);
      this.managedTunnelId = tunnel.id;
      this.activeTunnelId = tunnel.id;
      // Name the actual interface the provider established for this tunnel. The provider's
      // per-tunnel identity record is authoritative; caller-supplied configuration is not.
      const identity = await provider.inspectInterfaceIdentity?.(tunnel.id).catch(() => undefined);
      const interfaceName =
        identity?.tunnelId === tunnel.id && identity.interfaceName
          ? identity.interfaceName
          : typeof tunnel.metadata?.interfaceName === 'string'
            ? tunnel.metadata.interfaceName
            : undefined;
      return {
        tunnelId: tunnel.id,
        providerId,
        connectionId: connection.id,
        ...(interfaceName ? { interfaceName } : {}),
      };
    } catch (error) {
      // Compensate a failed candidate without disturbing the previously managed provider.
      const rolledBack = await this.rollbackPendingProviderSwitch().catch(() => false);
      if (!rolledBack) {
        throw new Error(
          `Tunnel provider connection failed and its candidate could not be fully released: ${
            error instanceof Error ? error.message : 'unknown connection error'
          }`,
        );
      }
      throw error;
    }
  }

  async reconnect(request?: { providerId?: string; tunnelId?: string }): Promise<{
    tunnelId: string;
    providerId: string;
    connectionId: string;
  }> {
    if (!this.configured) throw new Error('Tunnel control plane is not configured');
    const tunnelId = this.managedTunnelId;
    if (tunnelId === undefined) throw new Error('No managed tunnel is available for reconnect');
    const tunnel = this.manager.getTunnel(tunnelId);
    if (!tunnel) throw new Error('No managed tunnel is available for reconnect');
    const providerId = request?.providerId ?? tunnel.providerId;
    if (providerId !== tunnel.providerId || !this.authorizedProviderIds.has(providerId))
      throw new Error('Requested tunnel provider does not own the managed tunnel');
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

  /**
   * Commit the candidate provider only after the canonical runtime verified it. The
   * previous provider remains connected until this hook runs inside the mutation boundary.
   */
  async commit(): Promise<void> {
    const pending = this.pendingProviderSwitch;
    if (!pending) return;
    if (this.managedTunnelId !== pending.nextTunnelId || this.activeTunnelId !== pending.nextTunnelId)
      throw new Error('Tunnel provider switch is no longer the verified managed candidate');
    if (!(await this.verify(pending.nextTunnelId)))
      throw new Error('Tunnel provider candidate lost health before commit');
    if (pending.previousManagedTunnelId !== undefined) {
      await this.releaseTunnel(pending.previousManagedTunnelId);
    }
    this.pendingProviderSwitch = undefined;
    this.lastRollback = undefined;
  }

  async rollback(): Promise<boolean> {
    if (this.pendingProviderSwitch) return this.rollbackPendingProviderSwitch();
    // Runtime compensation can call rollback again after connect() already compensated a
    // failed provider candidate internally. Treat the second call as idempotent; never tear
    // down the restored previous provider during duplicate compensation.
    const previousRollback = this.lastRollback;
    if (
      previousRollback &&
      this.managedTunnelId === previousRollback.restoredManagedTunnelId &&
      this.activeTunnelId === previousRollback.restoredActiveTunnelId &&
      (previousRollback.removedTunnelId === undefined || this.manager.getTunnel(previousRollback.removedTunnelId) === undefined)
    ) {
      return true;
    }
    const tunnelId = this.managedTunnelId;
    if (tunnelId === undefined) return true;
    try {
      await this.releaseTunnel(tunnelId);
      this.activeTunnelId = undefined;
      this.managedTunnelId = undefined;
      this.lastRollback = {
        removedTunnelId: tunnelId,
        restoredManagedTunnelId: undefined,
        restoredActiveTunnelId: undefined,
      };
      return true;
    } catch {
      return false;
    }
  }

  async verifyRollback(): Promise<boolean> {
    const restored = this.lastRollback;
    if (!restored || this.pendingProviderSwitch) return false;
    if (this.managedTunnelId !== restored.restoredManagedTunnelId || this.activeTunnelId !== restored.restoredActiveTunnelId)
      return false;
    if (restored.removedTunnelId !== undefined && this.manager.getTunnel(restored.removedTunnelId) !== undefined) return false;
    if (restored.restoredManagedTunnelId === undefined) return restored.restoredActiveTunnelId === undefined;
    if (this.manager.getTunnel(restored.restoredManagedTunnelId) === undefined) return false;
    return restored.restoredActiveTunnelId === undefined || this.verify(restored.restoredActiveTunnelId);
  }

  private async rollbackPendingProviderSwitch(): Promise<boolean> {
    const pending = this.pendingProviderSwitch;
    if (!pending) return false;
    try {
      await this.releaseTunnel(pending.nextTunnelId);
      this.managedTunnelId = pending.previousManagedTunnelId;
      this.activeTunnelId = pending.previousActiveTunnelId;
      this.pendingProviderSwitch = undefined;
      this.lastRollback = {
        removedTunnelId: pending.nextTunnelId,
        restoredManagedTunnelId: pending.previousManagedTunnelId,
        restoredActiveTunnelId: pending.previousActiveTunnelId,
      };
      return true;
    } catch {
      return false;
    }
  }

  private async releaseTunnel(tunnelId: string): Promise<void> {
    const tunnel = this.manager.getTunnel(tunnelId);
    if (!tunnel) return;
    if (tunnel.state !== 'disconnected' && tunnel.state !== 'configured') {
      await this.manager.disconnectTunnel(tunnelId);
    }
    await this.manager.destroyTunnel(tunnelId);
  }
}
