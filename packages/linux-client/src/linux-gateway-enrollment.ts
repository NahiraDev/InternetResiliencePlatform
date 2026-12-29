/**
 * Host-held gateway enrollment for the Linux client (`IRP_GATEWAY_ENROLLMENT_FILE`).
 *
 * An enrollment entry is an explicit operator/owner publication: this gateway server,
 * this WireGuard peer key, this credential reference, reached through that local
 * underlay source, with this owner consent (`enabled`) and this operator trust
 * decision (`trusted`). Nothing is discovered or trusted by presence in the file
 * alone beyond those two explicit booleans, and the file is re-read on every
 * gateway synchronize: removing an entry revokes it, clearing `trusted` de-trusts
 * it, and clearing `enabled` (the gateway owner stopping sharing) disables it.
 *
 * Validation is fail-closed and strict (unknown fields are rejected, so a typo in
 * `trusted` cannot silently become an untrusted-but-serving gateway — it becomes
 * no gateway at all, with an error). Private keys never appear here: only a
 * systemd credential reference, resolved by the existing credential store.
 */

import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { TunnelProviderRegistry, type TunnelConfiguration } from '@irp/tunnel';
import {
  TunnelRegistryControlPlane,
  type EnrolledGatewayResolution,
} from '@irp/resilience-runtime';
import {
  WireGuardProvider,
  type WireGuardCredentialStore,
  type CommandRunner,
} from '@irp/tunnel/wireguard';
import {
  buildLinuxWireGuardConfiguration,
  SystemdWireGuardCredentialStore,
  validateWireGuardCidr,
  validateWireGuardEndpointHost,
  CREDENTIAL_REFERENCE_PATTERN,
  INTERFACE_NAME_PATTERN,
  WIREGUARD_KEY_PATTERN,
  type LinuxWireGuardConfiguration,
  type LinuxWireGuardIntegrationDependencies,
} from './linux-wireguard.js';
import { LinuxWireGuardRouteDiscoveryProvider } from './linux-wireguard-route-discovery.js';

export interface LinuxEnrolledGateway {
  readonly gatewayId: string;
  readonly ownerId: string;
  readonly endpointHost: string;
  readonly endpointPort: number;
  readonly peerPublicKey: string;
  readonly credentialRef: string;
  readonly interfaceName: string;
  readonly addressCidr: string;
  readonly allowedIPs: readonly string[];
  readonly keepaliveSeconds: number;
  readonly underlaySourceId: string;
  /** The gateway owner's consent to serve traffic right now. */
  readonly enabled: boolean;
  /** The operator's explicit trust decision for this gateway. */
  readonly trusted: boolean;
  readonly providerId?: string;
  readonly region?: string;
}

export interface LinuxGatewayEnrollment {
  readonly gateways: readonly LinuxEnrolledGateway[];
}

export const GATEWAY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const MAX_GATEWAYS = 16;

const ENTRY_FIELDS = new Set([
  'gatewayId',
  'ownerId',
  'endpointHost',
  'endpointPort',
  'peerPublicKey',
  'credentialRef',
  'interfaceName',
  'addressCidr',
  'allowedIPs',
  'keepaliveSeconds',
  'underlaySourceId',
  'enabled',
  'trusted',
  'providerId',
  'region',
  'routingMode',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requiredString(entry: Record<string, unknown>, field: string, where: string): string {
  const value = entry[field];
  if (typeof value !== 'string' || !value.trim())
    throw new Error(`${where}: ${field} is required and must be a non-empty string`);
  return value.trim();
}

function requiredBoolean(entry: Record<string, unknown>, field: string, where: string): boolean {
  const value = entry[field];
  if (typeof value !== 'boolean')
    throw new Error(`${where}: ${field} is required and must be true or false`);
  return value;
}

function parseEntry(raw: unknown, index: number): LinuxEnrolledGateway {
  const where = `gateway enrollment gateways[${index}]`;
  if (!isRecord(raw)) throw new Error(`${where}: must be an object`);
  for (const key of Object.keys(raw)) {
    if (!ENTRY_FIELDS.has(key)) throw new Error(`${where}: unknown field '${key}'`);
  }
  const gatewayId = requiredString(raw, 'gatewayId', where);
  if (!GATEWAY_ID_PATTERN.test(gatewayId))
    throw new Error(`${where}: gatewayId must be 1-64 chars of letters, digits, '_', '.', '-'`);
  const ownerId = requiredString(raw, 'ownerId', where);
  let endpointHost: string;
  try {
    endpointHost = validateWireGuardEndpointHost(requiredString(raw, 'endpointHost', where));
  } catch {
    throw new Error(`${where}: endpointHost must be an IP literal or DNS hostname`);
  }
  const portRaw = raw['endpointPort'];
  if (typeof portRaw !== 'number' || !Number.isInteger(portRaw) || portRaw < 1 || portRaw > 65_535)
    throw new Error(`${where}: endpointPort must be an integer between 1 and 65535`);
  const peerPublicKey = requiredString(raw, 'peerPublicKey', where);
  if (!WIREGUARD_KEY_PATTERN.test(peerPublicKey))
    throw new Error(`${where}: peerPublicKey must be a valid WireGuard public key`);
  const credentialRef = requiredString(raw, 'credentialRef', where);
  if (!CREDENTIAL_REFERENCE_PATTERN.test(credentialRef))
    throw new Error(`${where}: credentialRef must be a simple systemd credential name`);
  const interfaceName = requiredString(raw, 'interfaceName', where);
  if (!INTERFACE_NAME_PATTERN.test(interfaceName))
    throw new Error(
      `${where}: interfaceName must be a Linux interface name of at most 15 characters`,
    );
  const addressCidr = validateWireGuardCidr(
    requiredString(raw, 'addressCidr', where),
    `${where}.addressCidr`,
  );
  const allowedRaw = raw['allowedIPs'];
  if (!Array.isArray(allowedRaw) || allowedRaw.length === 0 || allowedRaw.length > 64)
    throw new Error(`${where}: allowedIPs must contain between 1 and 64 CIDR entries`);
  const allowedIPs = allowedRaw.map((value, i) => {
    if (typeof value !== 'string') throw new Error(`${where}: allowedIPs[${i}] must be a string`);
    return validateWireGuardCidr(value.trim(), `${where}.allowedIPs[${i}]`);
  });
  if (new Set(allowedIPs).size !== allowedIPs.length)
    throw new Error(`${where}: allowedIPs must be unique`);
  if (allowedIPs.includes('0.0.0.0/0') || allowedIPs.includes('::/0'))
    throw new Error(
      `${where}: default-route AllowedIPs are not supported by gateway enrollment (split tunnel only)`,
    );
  const routingMode = raw['routingMode'];
  if (routingMode !== undefined && routingMode !== 'splitTunnel')
    throw new Error(`${where}: routingMode supports splitTunnel only`);
  let keepaliveSeconds = 25;
  if (raw['keepaliveSeconds'] !== undefined) {
    const keepalive = raw['keepaliveSeconds'];
    if (
      typeof keepalive !== 'number' ||
      !Number.isInteger(keepalive) ||
      keepalive < 0 ||
      keepalive > 65_535
    )
      throw new Error(`${where}: keepaliveSeconds must be an integer between 0 and 65535`);
    keepaliveSeconds = keepalive;
  }
  const underlaySourceId = requiredString(raw, 'underlaySourceId', where);
  const enabled = requiredBoolean(raw, 'enabled', where);
  const trusted = requiredBoolean(raw, 'trusted', where);
  const providerId =
    raw['providerId'] === undefined ? undefined : requiredString(raw, 'providerId', where);
  const region = raw['region'] === undefined ? undefined : requiredString(raw, 'region', where);
  return {
    gatewayId,
    ownerId,
    endpointHost,
    endpointPort: portRaw,
    peerPublicKey,
    credentialRef,
    interfaceName,
    addressCidr,
    allowedIPs,
    keepaliveSeconds,
    underlaySourceId,
    enabled,
    trusted,
    ...(providerId !== undefined ? { providerId } : {}),
    ...(region !== undefined ? { region } : {}),
  };
}

/** Parses and validates enrollment file content. Throws on any invalid input. */
export function parseLinuxGatewayEnrollment(raw: unknown): LinuxGatewayEnrollment {
  if (!isRecord(raw)) throw new Error('gateway enrollment: top level must be an object');
  for (const key of Object.keys(raw)) {
    if (key !== 'schemaVersion' && key !== 'gateways')
      throw new Error(`gateway enrollment: unknown field '${key}'`);
  }
  if (raw['schemaVersion'] !== 1) throw new Error('gateway enrollment: schemaVersion must be 1');
  const gatewaysRaw = raw['gateways'];
  if (!Array.isArray(gatewaysRaw) || gatewaysRaw.length === 0 || gatewaysRaw.length > MAX_GATEWAYS)
    throw new Error(
      `gateway enrollment: gateways must contain between 1 and ${MAX_GATEWAYS} entries`,
    );
  const gateways = gatewaysRaw.map((entry, i) => parseEntry(entry, i));
  const unique = (field: keyof LinuxEnrolledGateway) => {
    const seen = new Set<string>();
    for (const gateway of gateways) {
      const value = String(gateway[field]);
      if (seen.has(value)) throw new Error(`gateway enrollment: duplicate ${field} '${value}'`);
      seen.add(value);
    }
  };
  unique('gatewayId');
  unique('interfaceName');
  unique('addressCidr');
  return { gateways };
}

/** Reads and validates the enrollment file at `path`. Throws on any error. */
export function readLinuxGatewayEnrollmentFile(path: string): LinuxGatewayEnrollment {
  let content: string;
  try {
    content = readFileSync(path, 'utf8');
  } catch (error) {
    throw new Error(`gateway enrollment file '${path}' cannot be read`, { cause: error });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(content) as unknown;
  } catch (error) {
    throw new Error(`gateway enrollment file '${path}' is not valid JSON`, { cause: error });
  }
  return parseLinuxGatewayEnrollment(parsed);
}

function isMissingFileError(error: unknown): boolean {
  const cause = error instanceof Error ? error.cause : undefined;
  return (
    typeof cause === 'object' &&
    cause !== null &&
    'code' in cause &&
    (cause as { code?: unknown }).code === 'ENOENT'
  );
}

/**
 * Reads the enrollment file when it exists, returning `undefined` only when the path
 * is absent. Any other read or validation failure still throws. A missing enrollment
 * file is a valid empty bootstrap only when a signed feed is configured to populate
 * it; callers without a feed must use {@link readLinuxGatewayEnrollmentFile} and fail.
 */
export function readLinuxGatewayEnrollmentFileIfExists(
  path: string,
): LinuxGatewayEnrollment | undefined {
  try {
    return readLinuxGatewayEnrollmentFile(path);
  } catch (error) {
    if (isMissingFileError(error)) return undefined;
    throw error;
  }
}

/**
 * The file-backed enrollment source the gateway plane re-reads on every synchronize.
 * A read/parse failure yields no resolutions (fail-closed: enrolled gateways are
 * revoked rather than served from stale content) and records the exact error.
 */
export class FileLinuxGatewayEnrollmentSource {
  private error: string | undefined;

  constructor(
    readonly path: string,
    /** Fire-and-forget hook run on each resolutions() read (feed refresh trigger). */
    private readonly onRead?: () => void,
    /** Treat an absent file as an empty enrollment (fresh host awaiting feed bootstrap). */
    private readonly options: { readonly allowMissing?: boolean } = {},
  ) {}

  private readForSource(): LinuxGatewayEnrollment | undefined {
    if (this.options.allowMissing) return readLinuxGatewayEnrollmentFileIfExists(this.path);
    return readLinuxGatewayEnrollmentFile(this.path);
  }

  read(): LinuxGatewayEnrollment {
    const enrollment = readLinuxGatewayEnrollmentFile(this.path);
    this.error = undefined;
    return enrollment;
  }

  resolutions(): readonly EnrolledGatewayResolution[] {
    this.onRead?.();
    try {
      const enrollment = this.readForSource();
      this.error = undefined;
      return enrollment ? enrollmentResolutions(enrollment) : [];
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
      return [];
    }
  }

  trustedGatewayIds(): readonly string[] {
    try {
      return (
        this.readForSource()
          ?.gateways.filter((gateway) => gateway.trusted && gateway.enabled)
          .map((gateway) => gateway.gatewayId) ?? []
      );
    } catch {
      return [];
    }
  }

  lastError(): string | undefined {
    return this.error;
  }
}

export function enrollmentResolutions(
  enrollment: LinuxGatewayEnrollment,
): readonly EnrolledGatewayResolution[] {
  return enrollment.gateways.map((gateway) => {
    const family = isIP(gateway.endpointHost) === 6 ? 'ipv6' : 'ipv4';
    return {
      gatewayId: gateway.gatewayId,
      enabled: gateway.enabled,
      host: gateway.endpointHost,
      port: gateway.endpointPort,
      family,
      tunnel: {
        protocol: 'wireguard',
        credentialRef: gateway.credentialRef,
        routingMode: 'splitTunnel' as const,
        addressCidr: gateway.addressCidr,
        allowedDestinations: [...gateway.allowedIPs],
        interfaceName: gateway.interfaceName,
        keepaliveSeconds: gateway.keepaliveSeconds,
        peerPublicKey: gateway.peerPublicKey,
      },
      underlaySourceId: gateway.underlaySourceId,
      capabilities: {
        transports: ['udp'],
        addressFamilies: [family],
        features: ['health-check'],
      },
      providerId: gateway.providerId ?? gateway.ownerId,
      ...(gateway.region ? { region: gateway.region } : {}),
      name: `WireGuard ${gateway.endpointHost}:${gateway.endpointPort} (${gateway.gatewayId})`,
      tags: ['wireguard', 'enrolled'],
    };
  });
}

/** What one reconcile changed, by gateway id. Route/interface owners react to this. */
export interface LinuxEnrolledGatewayReconcileResult {
  readonly added: readonly string[];
  readonly replaced: readonly string[];
  readonly removed: readonly string[];
  /** The route-discovery providers that exist after the change, in enrollment order. */
  readonly routeDiscoveryProviders: readonly LinuxWireGuardRouteDiscoveryProvider[];
}

export interface LinuxEnrolledGatewayIntegration {
  /** One tunnel control plane authorizing exactly the enrolled gateway providers. */
  readonly controlPlane: TunnelRegistryControlPlane;
  readonly providers: readonly WireGuardProvider[];
  readonly configurations: ReadonlyMap<string, LinuxWireGuardConfiguration>;
  readonly routeDiscoveryProviders: readonly LinuxWireGuardRouteDiscoveryProvider[];
  /** Re-reads the enrollment source on every call when file-backed. */
  readonly resolutions: () => readonly EnrolledGatewayResolution[];
  readonly trustedGatewayIds: () => readonly string[];
  readonly tunnelProviderFor: (gatewayId: string) => string | undefined;
  readonly adoptConfigurationFor: (gatewayId: string) => TunnelConfiguration | undefined;
  readonly enrollmentError: () => string | undefined;
  /**
   * Brings the tunnel providers, their validated configurations and their route discovery in
   * line with `resolutions`: added gateways are registered, changed declarations are replaced,
   * and gateways that left the list are unregistered. Callers must release any established
   * gateway first; a provider that still owns a tunnel is refused.
   */
  readonly reconcile: (
    resolutions: readonly EnrolledGatewayResolution[],
  ) => LinuxEnrolledGatewayReconcileResult;
  /** Notified after every reconcile that changed something. Returns an unsubscribe function. */
  readonly subscribe: (
    listener: (result: LinuxEnrolledGatewayReconcileResult) => void,
  ) => () => void;
}

export function providerIdForEnrolledGateway(gatewayId: string): string {
  return `wireguard:${gatewayId}`;
}

export function routeDiscoveryProviderIdForEnrolledGateway(gatewayId: string): string {
  return `linux-wireguard-route-discovery:${gatewayId}`;
}

/** Everything one enrolled gateway contributes to the host's tunnel and route providers. */
interface EnrolledGatewayRuntime {
  readonly signature: string;
  readonly resolution: EnrolledGatewayResolution;
  readonly provider: WireGuardProvider;
  readonly configuration: LinuxWireGuardConfiguration;
  readonly killSwitchOptions: { tunnelInterface: string; allowedUdpPorts: number[] };
  /** Built once the tunnel control plane exists, because it reads that plane's state. */
  routeDiscovery?: LinuxWireGuardRouteDiscoveryProvider;
}

const enrolledGatewaySignature = (resolution: EnrolledGatewayResolution): string =>
  JSON.stringify({
    host: resolution.host,
    port: resolution.port,
    family: resolution.family,
    tunnel: resolution.tunnel ?? null,
  });

/**
 * Builds one WireGuard provider instance per enrolled gateway behind a single
 * authorized-provider tunnel control plane. Each gateway gets its own peer,
 * interface, address and credential reference; the gateway plane's single-tunnel
 * invariant guarantees at most one is ever connected at a time.
 *
 * The instance stays live: {@link LinuxEnrolledGatewayIntegration.reconcile} adds, replaces and
 * removes providers as the enrollment source changes, without restarting the daemon and without
 * ever creating a second tunnel manager, registry or route-discovery owner.
 */
export function createLinuxEnrolledGatewayIntegration(
  enrollment: LinuxGatewayEnrollment,
  dependencies: LinuxWireGuardIntegrationDependencies = {},
  source?: FileLinuxGatewayEnrollmentSource,
  feedIngester?: import('./linux-gateway-feed.js').LinuxGatewayFeedIngester,
): LinuxEnrolledGatewayIntegration {
  const credentialStore =
    dependencies.credentialStore ??
    new SystemdWireGuardCredentialStore(dependencies.credentialsDirectory);
  const configurations = new Map<string, LinuxWireGuardConfiguration>();
  const providers: WireGuardProvider[] = [];
  const routeDiscoveryProviders: LinuxWireGuardRouteDiscoveryProvider[] = [];
  const runtimes = new Map<string, EnrolledGatewayRuntime>();
  const listeners = new Set<(result: LinuxEnrolledGatewayReconcileResult) => void>();
  const registry = new TunnelProviderRegistry();
  const tunnelProviderFor = (gatewayId: string): string | undefined =>
    runtimes.has(gatewayId) ? providerIdForEnrolledGateway(gatewayId) : undefined;

  /** Builds the provider and configuration of one declaration. Touches no shared state. */
  const build = (resolution: EnrolledGatewayResolution): EnrolledGatewayRuntime => {
    const tunnel = resolution.tunnel;
    if (!tunnel)
      throw new Error(
        `enrolled gateway ${resolution.gatewayId} declares no tunnel; its provider cannot be built`,
      );
    if (tunnel.protocol !== 'wireguard')
      throw new Error(
        `enrolled gateway ${resolution.gatewayId} declares protocol '${tunnel.protocol}'; only wireguard is supported`,
      );
    if (!tunnel.peerPublicKey || !tunnel.interfaceName || !tunnel.addressCidr)
      throw new Error(
        `enrolled gateway ${resolution.gatewayId} declares an incomplete wireguard tunnel; its provider cannot be built`,
      );
    const configuration = buildLinuxWireGuardConfiguration({
      endpointHost: resolution.host,
      endpointPort: resolution.port,
      peerPublicKey: tunnel.peerPublicKey,
      credentialRef: tunnel.credentialRef,
      interfaceName: tunnel.interfaceName,
      addressCidr: tunnel.addressCidr,
      allowedIPs: [...(tunnel.allowedDestinations ?? [])],
      keepaliveSeconds: tunnel.keepaliveSeconds ?? 25,
      autoConnect: false,
    });
    return {
      signature: enrolledGatewaySignature(resolution),
      resolution,
      provider: new WireGuardProvider({
        id: providerIdForEnrolledGateway(resolution.gatewayId),
        credentialStore,
        ...(dependencies.commandRunner ? { commandRunner: dependencies.commandRunner } : {}),
        interfaceName: configuration.interfaceName,
        addressCidr: configuration.addressCidr,
        peer: {
          publicKey: configuration.peerPublicKey,
          allowedIPs: [...configuration.allowedIPs],
          persistentKeepalive: configuration.keepaliveSeconds,
        },
      }),
      configuration,
      killSwitchOptions: {
        tunnelInterface: configuration.interfaceName,
        allowedUdpPorts: [resolution.port],
      },
    };
  };

  // The startup snapshot is built once: the control plane is composed from exactly these
  // declarations and the same runtime objects are attached below.
  const startup = new Map<string, EnrolledGatewayRuntime>();
  for (const gateway of enrollment.gateways) {
    if (startup.has(gateway.gatewayId))
      throw new Error(`enrolled gateway ${gateway.gatewayId} is declared twice`);
    startup.set(gateway.gatewayId, build(enrollmentResolutions({ gateways: [gateway] })[0]!));
  }
  const controlPlane = new TunnelRegistryControlPlane(registry, {
    enabled: true,
    providerIds: [...startup.keys()].map(providerIdForEnrolledGateway),
    providerIdForGateway: tunnelProviderFor,
    providerConfigurations: new Map(
      [...startup].map(([gatewayId, runtime]) => [
        providerIdForEnrolledGateway(gatewayId),
        runtime.configuration.tunnel,
      ]),
    ),
    providerKillSwitchOptions: new Map(
      [...startup].map(([gatewayId, runtime]) => [
        providerIdForEnrolledGateway(gatewayId),
        runtime.killSwitchOptions,
      ]),
    ),
  });

  const attach = (gatewayId: string, runtime: EnrolledGatewayRuntime): void => {
    runtime.routeDiscovery = new LinuxWireGuardRouteDiscoveryProvider({
      controlPlane,
      interfaceName: runtime.configuration.interfaceName,
      allowedIPs: runtime.configuration.allowedIPs,
      failureDomain: `wireguard:${runtime.resolution.host}:${runtime.resolution.port}`,
      id: routeDiscoveryProviderIdForEnrolledGateway(gatewayId),
    });
    runtimes.set(gatewayId, runtime);
    configurations.set(gatewayId, runtime.configuration);
    providers.push(runtime.provider);
    routeDiscoveryProviders.push(runtime.routeDiscovery);
  };

  const detach = (gatewayId: string): void => {
    const runtime = runtimes.get(gatewayId);
    if (!runtime) return;
    runtimes.delete(gatewayId);
    configurations.delete(gatewayId);
    const providerAt = providers.indexOf(runtime.provider);
    if (providerAt >= 0) providers.splice(providerAt, 1);
    if (runtime.routeDiscovery) {
      const discoveryAt = routeDiscoveryProviders.indexOf(runtime.routeDiscovery);
      if (discoveryAt >= 0) routeDiscoveryProviders.splice(discoveryAt, 1);
    }
  };

  const reconcile = (
    resolutions: readonly EnrolledGatewayResolution[],
  ): LinuxEnrolledGatewayReconcileResult => {
    const added: string[] = [];
    const replaced: string[] = [];
    const removed: string[] = [];
    const desired = new Map<string, EnrolledGatewayResolution>();
    for (const resolution of resolutions) {
      if (desired.has(resolution.gatewayId))
        throw new Error(
          `enrolled gateway ${resolution.gatewayId} is declared twice; nothing was changed`,
        );
      desired.set(resolution.gatewayId, resolution);
    }
    // Build everything first: construction is pure, so an invalid declaration changes nothing.
    const built = new Map<string, EnrolledGatewayRuntime>();
    for (const [gatewayId, resolution] of desired) {
      const existing = runtimes.get(gatewayId);
      if (existing && existing.signature === enrolledGatewaySignature(resolution)) continue;
      built.set(gatewayId, build(resolution));
    }
    // Refuse the whole change before mutating anything when a provider that has to change still
    // owns a tunnel: the caller must release it through the canonical rollback path first.
    for (const gatewayId of [...runtimes.keys()]) {
      const changing = !desired.has(gatewayId) || built.has(gatewayId);
      if (changing && controlPlane.ownsTunnel(providerIdForEnrolledGateway(gatewayId)))
        throw new Error(
          `enrolled gateway ${gatewayId} changed while its tunnel is still managed; nothing was changed`,
        );
    }
    // Removals first, so a gateway that left the list cannot keep an authorized provider.
    for (const gatewayId of [...runtimes.keys()]) {
      if (desired.has(gatewayId)) continue;
      controlPlane.unregisterProvider(providerIdForEnrolledGateway(gatewayId));
      detach(gatewayId);
      removed.push(gatewayId);
    }
    for (const [gatewayId, runtime] of built) {
      if (runtimes.has(gatewayId)) {
        controlPlane.replaceProvider(
          runtime.provider,
          runtime.configuration.tunnel,
          runtime.killSwitchOptions,
        );
        detach(gatewayId);
        replaced.push(gatewayId);
      } else {
        controlPlane.registerProvider(
          runtime.provider,
          runtime.configuration.tunnel,
          runtime.killSwitchOptions,
        );
        added.push(gatewayId);
      }
      attach(gatewayId, runtime);
    }
    // One owner per enrolled gateway, in enrollment order.
    routeDiscoveryProviders.splice(
      0,
      routeDiscoveryProviders.length,
      ...[...desired.keys()].map((gatewayId) => runtimes.get(gatewayId)!.routeDiscovery!),
    );
    const result: LinuxEnrolledGatewayReconcileResult = {
      added,
      replaced,
      removed,
      routeDiscoveryProviders: [...routeDiscoveryProviders],
    };
    if (added.length || replaced.length || removed.length)
      for (const listener of listeners) listener(result);
    return result;
  };

  // Startup snapshot: the control plane was composed from it above, so only the providers and
  // the route-discovery owners still have to be attached.
  for (const [gatewayId, runtime] of startup) {
    registry.register(runtime.provider);
    attach(gatewayId, runtime);
  }

  return {
    controlPlane,
    providers,
    configurations,
    routeDiscoveryProviders,
    resolutions: () => source?.resolutions() ?? enrollmentResolutions(enrollment),
    trustedGatewayIds: () =>
      source?.trustedGatewayIds() ??
      enrollment.gateways
        .filter((gateway) => gateway.trusted && gateway.enabled)
        .map((gateway) => gateway.gatewayId),
    tunnelProviderFor,
    adoptConfigurationFor: (gatewayId: string) => {
      const configuration = configurations.get(gatewayId)?.tunnel;
      // The tunnel plane selects the adopting provider from metadata.gatewayId.
      return configuration ? { ...configuration, metadata: { gatewayId } } : undefined;
    },
    enrollmentError: () => source?.lastError() ?? feedIngester?.lastError(),
    reconcile,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export type { WireGuardCredentialStore, CommandRunner };
