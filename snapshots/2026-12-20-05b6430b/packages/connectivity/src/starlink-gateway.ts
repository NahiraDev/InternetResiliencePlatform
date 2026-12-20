import type {
  ConnectivityCapability,
  ConnectivityHealth,
  ConnectivityOperationResult,
  ConnectivityProvider,
  ConnectivityResource,
  ConnectivityState,
} from './index.js';

export type StarlinkGatewayProtocol =
  | 'wireguard'
  | 'openvpn'
  | 'vless'
  | 'vmess'
  | 'reality'
  | 'shadowsocks'
  | 'trojan'
  | 'socks5'
  | 'zerotier'
  | 'l2tp'
  | 'sstp'
  | 'ikev2'
  | 'pptp'
  | 'ssh'
  | 'http-proxy';

export type StarlinkGatewaySource =
  | 'starlink-reverse-egress'
  | 'javidnet'
  | 'javid-mask'
  | 'getastatic'
  | 'egret'
  | 'nasnet-connect'
  | 'starlinux-pi-starlink'
  | 'gbrandt-pi-starlink'
  | 'raspberry-gateway'
  | 'realink-setalink';

export interface StarlinkGatewayProfile {
  id: string;
  name: string;
  source: StarlinkGatewaySource;
  protocol: StarlinkGatewayProtocol;
  endpoint: string;
  enabled?: boolean;
  priority?: number;
  tags?: string[];
  metadata?: Record<string, unknown>;
}

export interface StarlinkGatewayProbe {
  probe(profile: StarlinkGatewayProfile): Promise<ConnectivityHealth>;
}

/**
 * Observes externally managed Starlink gateway endpoints.
 *
 * This adapter is intentionally probe-only: it does not create, connect, activate,
 * route through or tear down a tunnel. A healthy probe is not proof that this host
 * has an active egress path. The source therefore never advertises activation or
 * tunnelling capabilities and cannot be selected by ConnectivityManager failover.
 * A production integration must compose the real tunnel lifecycle separately.
 */
export class ExternalStarlinkGatewayProvider implements ConnectivityProvider {
  readonly id = 'starlink-external-gateways';
  readonly type = 'custom' as const;

  private readonly profiles: readonly StarlinkGatewayProfile[];
  private readonly probeGateway: StarlinkGatewayProbe;

  constructor(profiles: readonly StarlinkGatewayProfile[], probeGateway: StarlinkGatewayProbe) {
    this.validateProfiles(profiles);
    this.profiles = profiles.map((profile) => ({
      ...profile,
      tags: profile.tags ? [...profile.tags] : [],
      metadata: profile.metadata ? { ...profile.metadata } : {},
    }));
    this.probeGateway = probeGateway;
  }

  capabilities(): ConnectivityCapability[] {
    return ['monitor', 'health-check'];
  }

  async discover(): Promise<ConnectivityResource[]> {
    const resources: ConnectivityResource[] = [];
    for (const profile of this.profiles) {
      if (profile.enabled === false) continue;
      const health = await this.probeGateway.probe(profile);
      resources.push(this.toResource(profile, health));
    }
    return resources;
  }

  async getState(resourceId?: string): Promise<ConnectivityState> {
    const profile = this.requireProfile(resourceId);
    const health = await this.probeGateway.probe(profile);
    return health.status === 'healthy'
      ? 'available'
      : health.status === 'degraded'
        ? 'degraded'
        : 'unavailable';
  }

  async getHealth(resourceId?: string): Promise<ConnectivityHealth> {
    return this.probeGateway.probe(this.requireProfile(resourceId));
  }

  async connect(resourceId: string): Promise<ConnectivityOperationResult> {
    this.requireProfile(resourceId);
    return {
      ok: false,
      resourceId,
      error: 'External gateway adapter is probe-only; a separate tunnel runtime must establish connectivity',
    };
  }

  async disconnect(resourceId: string): Promise<ConnectivityOperationResult> {
    this.requireProfile(resourceId);
    return {
      ok: false,
      resourceId,
      error: 'External gateway adapter is probe-only and owns no active connection to disconnect',
    };
  }

  async activate(resourceId: string): Promise<ConnectivityOperationResult> {
    return this.connect(resourceId);
  }

  async deactivate(resourceId: string): Promise<ConnectivityOperationResult> {
    return this.disconnect(resourceId);
  }

  private toResource(
    profile: StarlinkGatewayProfile,
    health: ConnectivityHealth,
  ): ConnectivityResource {
    return {
      providerId: this.id,
      id: profile.id,
      type: this.type,
      state:
        health.status === 'healthy'
          ? 'available'
          : health.status === 'degraded'
            ? 'degraded'
            : 'unavailable',
      addresses: [],
      dnsServers: [],
      capabilities: this.capabilities(),
      health,
      priority: profile.priority ?? 45,
      metadata: {
        starlink: true,
        externalGateway: true,
        source: profile.source,
        protocol: profile.protocol,
        endpointConfigured: true,
        observationOnly: true,
        lifecycleOwner: 'external-tunnel-runtime',
        ...profile.metadata,
        tags: [...(profile.tags ?? [])],
      },
    };
  }

  private requireProfile(resourceId?: string): StarlinkGatewayProfile {
    if (!resourceId) throw new Error('Starlink gateway resourceId is required');
    const profile = this.profiles.find(
      (candidate) => candidate.id === resourceId && candidate.enabled !== false,
    );
    if (!profile) throw new Error(`Unknown Starlink gateway resource: ${resourceId}`);
    return profile;
  }

  private validateProfiles(profiles: readonly StarlinkGatewayProfile[]): void {
    const ids = new Set<string>();
    for (const profile of profiles) {
      if (!profile.id.trim()) throw new Error('Starlink gateway id is required');
      if (ids.has(profile.id)) throw new Error(`Duplicate Starlink gateway id: ${profile.id}`);
      ids.add(profile.id);
      if (!profile.name.trim()) throw new Error(`Starlink gateway ${profile.id} name is required`);
      if (!profile.endpoint.trim())
        throw new Error(`Starlink gateway ${profile.id} endpoint is required`);
      if (
        profile.priority !== undefined &&
        (!Number.isInteger(profile.priority) || profile.priority < 0)
      ) {
        throw new Error(`Starlink gateway ${profile.id} priority must be a non-negative integer`);
      }
    }
  }
}

export function createStarlinkGatewayHealthProbe(
  probe: (profile: StarlinkGatewayProfile) => Promise<ConnectivityHealth>,
): StarlinkGatewayProbe {
  return { probe };
}
