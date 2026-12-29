/**
 * Linux gateway-selection composition.
 *
 * Wires the canonical gateway selection plane to the real Linux data plane:
 *
 * - the gateway endpoint comes from the configured WireGuard integration (a real host, a real
 *   port and a real credential reference read from the environment), never from a provider id
 *   or a default port;
 * - the tunnel is established through the canonical tunnel control plane, which performs a real
 *   WireGuard handshake;
 * - the route to the verified destination is installed through the tunnel interface with the
 *   canonical `RoutingEngine`;
 * - the destination is verified with the real Linux TCP probe, from the same network namespace
 *   the route is installed in.
 *
 * Trust is an explicit operator decision: a connectivity source only becomes a trusted gateway
 * when its id is listed in `IRP_GATEWAY_TRUSTED_SOURCE_IDS`. Nothing is trusted because it was
 * discovered.
 */

import { DEFAULT_TOR_FALLBACK_SOCKS_PORT } from './linux-tor-fallback.js';
import {
  DEFAULT_UPLINK_FAILBACK_MIN_DWELL_MS,
  DEFAULT_UPLINK_FAILBACK_SUCCESS_THRESHOLD,
  LinuxUplinkFailover,
} from './linux-uplink-failover.js';
import {
  IPV6_UPLINK_FAILBACK_MIN_DWELL_MS,
  IPV6_UPLINK_FAILBACK_SUCCESS_THRESHOLD,
  LinuxUplinkFailoverIPv6,
} from './linux-uplink-failover-ipv6.js';
import { isIP } from 'node:net';
import { isAbsolute, join } from 'node:path';
import type { ConnectivityManager } from '@irp/connectivity';
import { InMemoryGatewayFleetManager, InMemoryGatewayRegistry } from '@irp/gateway-registry';
import { FileGatewayTransactionStore } from './gateway-transaction-store.js';
import {
  createLinuxGatewayUnderlay,
  createLinuxInterfaceRemovedCheck,
  createLinuxRouteUsesInterfaceCheck,
  LinuxUnderlayGatewayProbe,
} from './linux-gateway-probe.js';
import type {
  CanonicalDestinationOutcome,
  GatewayEndpointResolver,
  GatewayRegistrySelectionPlane,
  RuntimeContext,
} from '@irp/resilience-runtime';
import type { RoutingDestination, RoutingEngine } from '@irp/routing';
import { GatewayRegistrySelectionPlane as CanonicalGatewaySelectionPlane } from '@irp/resilience-runtime';
import {
  createLinuxWireGuardIntegrationFromEnvironment,
  type LinuxWireGuardConfiguration,
  type LinuxWireGuardIntegration,
  type LinuxWireGuardIntegrationDependencies,
} from './linux-wireguard.js';
import { createLinuxDestinationVerifier } from './linux-destination-probe.js';
import { createFileCapacityEvidenceSource } from './linux-capacity-evidence.js';
import { createFileEntitlementSource } from './linux-entitlement.js';
import { createLinuxInterfaceCounterReader } from './linux-interface-counters.js';
import { FileGatewayUsageLedger } from './gateway-usage-ledger.js';
import {
  readLinuxGatewayEnrollmentFileIfExists,
  type LinuxEnrolledGatewayIntegration,
  type LinuxGatewayEnrollment,
} from './linux-gateway-enrollment.js';
import { parseGatewayFeedTrustedKeys, type GatewayFeedConfig } from './linux-gateway-feed.js';

export interface LinuxGatewaySelectionOptions {
  /** The WireGuard integration that carries gateway traffic. */
  readonly tunnel?: LinuxWireGuardIntegration;
  /**
   * Enrolled gateways (one WireGuard provider per gateway server). Mutually exclusive
   * with `tunnel`: a composition uses either the single legacy WireGuard integration
   * reached through trusted sources, or the enrollment file's gateway servers.
   */
  readonly enrolled?: LinuxEnrolledGatewayIntegration;
  /**
   * Connectivity source ids an operator explicitly trusts to act as a gateway.
   *
   * A source that is not listed stays `pending` and is never selected.
   */
  readonly trustedSourceIds?: readonly string[];
  /** The external destination that must be reached through the gateway. */
  readonly destination?: RoutingDestination;
  /** The canonical routing engine used to install the route through the tunnel. */
  readonly routing?: RoutingEngine;
  /** Network namespace the route and the probe operate in. */
  readonly netns?: string;
  /** Probe timeout for the external destination. */
  readonly destinationTimeoutMs?: number;
  /**
   * Bounded transfer (bytes) measured through the tunnel during destination
   * verification. Only meaningful when the destination echoes data back (e.g. a
   * gateway-side test listener); otherwise no throughput is reported. Default 0.
   */
  readonly destinationTransferBytes?: number;
  /** Durable state root. With it, an establishment can be recovered after a restart. */
  readonly stateDirectory?: string;
  /**
   * Host-held capacity evidence published by the provider or operator. When set, a gateway is a
   * candidate and may be established only while that evidence is fresh (see linux-capacity-evidence).
   */
  readonly capacityEvidenceFile?: string;
  /** Tenant entitlement file; enables quota enforcement and real byte metering. */
  readonly entitlementFile?: string;
  /** Freshness window for the evidence; the canonical default applies when unset. */
  readonly capacityMaxEvidenceAgeMs?: number;
}

export const GATEWAY_TRANSACTION_FILE = 'gateway-transaction.json';
export const GATEWAY_USAGE_FILE = 'gateway-usage.json';

export interface LinuxGatewaySelectionEnvironment {
  readonly IRP_GATEWAY_SELECTION_ENABLED?: string;
  readonly IRP_GATEWAY_TRUSTED_SOURCE_IDS?: string;
  readonly IRP_GATEWAY_DESTINATION_HOST?: string;
  readonly IRP_GATEWAY_DESTINATION_PORT?: string;
  readonly IRP_GATEWAY_CAPACITY_EVIDENCE_FILE?: string;
  readonly IRP_GATEWAY_CAPACITY_MAX_EVIDENCE_AGE_SECONDS?: string;
  readonly IRP_GATEWAY_ENROLLMENT_FILE?: string;
  readonly IRP_GATEWAY_FEED_URL?: string;
  readonly IRP_GATEWAY_FEED_TRUSTED_KEYS?: string;
  readonly IRP_GATEWAY_TRUST_BUNDLE_URL?: string;
  readonly IRP_GATEWAY_TRUST_ROOT_KEYS?: string;
  readonly IRP_GATEWAY_FEED_UNDERLAY_SOURCE_ID?: string;
  readonly IRP_GATEWAY_FEED_REFRESH_SECONDS?: string;
}

const TRUE_VALUES = new Set(['1', 'true', 'yes', 'on']);

function parsePort(value: string, name: string): number {
  if (!/^\d+$/.test(value)) throw new Error(`${name} must be an integer between 1 and 65535`);
  const port = Number(value);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535)
    throw new Error(`${name} must be an integer between 1 and 65535`);
  return port;
}

/**
 * Parses the external destination that must be reachable through the gateway.
 *
 * The Linux probe connects to an IP literal: resolving a hostname would depend on the very DNS
 * state the runtime may be changing.
 */
export function parseGatewayDestination(
  host: string | undefined,
  port: string | undefined,
): RoutingDestination | undefined {
  if (!host?.trim() || !port?.trim()) return undefined;
  const trimmed = host.trim();
  if (isIP(trimmed) === 0) throw new Error('IRP_GATEWAY_DESTINATION_HOST must be an IP literal');
  const destinationPort = parsePort(port.trim(), 'IRP_GATEWAY_DESTINATION_PORT');
  return {
    kind: 'ip',
    value: trimmed,
    family: isIP(trimmed) === 6 ? 'ipv6' : 'ipv4',
    port: destinationPort,
  };
}

/**
 * Builds the endpoint resolver for the Linux gateway composition.
 *
 * The resolver is the only source of a gateway's host, port and tunnel declaration. It derives
 * them from the configured WireGuard integration, so a gateway can never be registered with a
 * provider id as its host, a default port or an invented address family.
 */
export function createLinuxGatewayEndpointResolver(
  configuration: LinuxWireGuardConfiguration,
): GatewayEndpointResolver {
  const family = isIP(configuration.endpointHost) === 6 ? 'ipv6' : 'ipv4';
  return (source) => ({
    host: configuration.endpointHost,
    port: configuration.endpointPort,
    family,
    tunnel: {
      protocol: 'wireguard',
      credentialRef: configuration.credentialRef,
      routingMode: configuration.tunnel.routingMode === 'fullTunnel' ? 'fullTunnel' : 'splitTunnel',
      addressCidr: configuration.addressCidr,
      allowedDestinations: [...configuration.allowedIPs],
      interfaceName: configuration.interfaceName,
      keepaliveSeconds: configuration.keepaliveSeconds,
    },
    capabilities: {
      transports: ['udp'],
      addressFamilies: [family],
      features: ['health-check'],
    },
    providerId: source.providerId,
    name: `WireGuard ${configuration.endpointHost}:${configuration.endpointPort}`,
    tags: ['wireguard'],
  });
}

/**
 * Builds the Linux gateway selection plane.
 *
 * Returns `undefined` when the composition is incomplete: without a tunnel integration, without
 * an explicitly trusted source or without a destination to verify, the plane would either invent
 * data or could not prove anything, so it is not created at all.
 */
export function createLinuxGatewaySelectionPlane(
  connectivity: ConnectivityManager,
  options: LinuxGatewaySelectionOptions,
): GatewayRegistrySelectionPlane | undefined {
  const tunnel = options.tunnel;
  const enrolled = options.enrolled;
  const destination = options.destination;
  const trustedSourceIds = options.trustedSourceIds ?? [];
  if (tunnel && enrolled)
    throw new Error(
      'gateway selection cannot combine the legacy WireGuard integration with enrolled gateways',
    );
  if (!enrolled && (!tunnel || trustedSourceIds.length === 0)) return undefined;
  if (!destination) return undefined;
  if (options.entitlementFile && !options.capacityEvidenceFile)
    throw new Error('an entitlement file requires a capacity evidence file');
  if (options.entitlementFile && !options.stateDirectory)
    throw new Error('an entitlement file requires a state directory for the durable usage ledger');

  const configuration = tunnel?.configuration;
  const verifyDestination = createLinuxDestinationVerifier({
    port: destination.port ?? 443,
    ...(options.destinationTimeoutMs === undefined
      ? {}
      : { timeoutMs: options.destinationTimeoutMs }),
    ...(options.destinationTransferBytes === undefined
      ? {}
      : { transferBytes: options.destinationTransferBytes }),
    ...(options.netns ? { netns: options.netns } : {}),
  });

  // One registry, shared with the fleet manager that accounts for the tunnel capacity.
  const registry = new InMemoryGatewayRegistry();
  const underlay = createLinuxGatewayUnderlay(connectivity, options.netns);
  return new CanonicalGatewaySelectionPlane(connectivity, {
    underlay,
    enabled: true,
    registry,
    fleetManager: new InMemoryGatewayFleetManager(registry),
    probe: new LinuxUnderlayGatewayProbe(
      underlay,
      options.netns,
      enrolled
        ? (gatewayId) =>
            enrolled.resolutions().find((r) => r.gatewayId === gatewayId)?.underlaySourceId
        : undefined,
    ),
    tunnelRemoved: createLinuxInterfaceRemovedCheck(options.netns),
    routeUsesInterface: createLinuxRouteUsesInterfaceCheck(options.netns),
    ...(options.stateDirectory
      ? {
          transactionStore: new FileGatewayTransactionStore(
            join(options.stateDirectory, GATEWAY_TRANSACTION_FILE),
          ),
        }
      : {}),
    ...(enrolled
      ? {
          enrolledGateways: enrolled.resolutions,
          tunnelProviderFor: enrolled.tunnelProviderFor,
          // Called only after this plane released every establishment the change invalidated.
          reconcileEnrolled: (resolutions) => enrolled.reconcile(resolutions),
        }
      : { endpointResolver: createLinuxGatewayEndpointResolver(configuration!) }),
    ...(options.capacityEvidenceFile
      ? {
          capacityAdmission: {
            evidenceFor: createFileCapacityEvidenceSource(options.capacityEvidenceFile),
            ...(options.capacityMaxEvidenceAgeMs === undefined
              ? {}
              : { maxEvidenceAgeMs: options.capacityMaxEvidenceAgeMs }),
          },
        }
      : {}),
    ...(options.entitlementFile
      ? {
          entitlement: { entitlementFor: createFileEntitlementSource(options.entitlementFile) },
          metering: {
            counters: createLinuxInterfaceCounterReader(options.netns),
            ledger: new FileGatewayUsageLedger(join(options.stateDirectory!, GATEWAY_USAGE_FILE)),
          },
        }
      : {}),
    trustedGatewayIds: enrolled
      ? () => [...new Set([...trustedSourceIds, ...enrolled.trustedGatewayIds()])]
      : [...trustedSourceIds],
    tunnelControlPlane: enrolled ? enrolled.controlPlane : tunnel!.controlPlane,
    ...(options.routing ? { routing: options.routing } : {}),
    verifyDestination: verifyDestination as (
      destination: RoutingDestination,
      context: RuntimeContext,
    ) => Promise<CanonicalDestinationOutcome>,
    destination,
  });
}

/**
 * Reads the gateway-selection configuration from the environment.
 *
 * Every value is explicit: the operator enables the feature, names the trusted sources and
 * names the destination that has to be reachable through the tunnel.
 */
export function readLinuxGatewaySelectionEnvironment(
  env: Readonly<Record<string, string | undefined>> = process.env,
): {
  readonly enabled: boolean;
  readonly trustedSourceIds: readonly string[];
  readonly destination: RoutingDestination | undefined;
  readonly capacityEvidenceFile: string | undefined;
  readonly capacityMaxEvidenceAgeMs: number | undefined;
  readonly entitlementFile: string | undefined;
  readonly gatewayEnrollmentFile: string | undefined;
  readonly destinationTransferBytes: number | undefined;
  readonly gatewayFeed: GatewayFeedConfig | undefined;
} {
  const enabled = TRUE_VALUES.has((env.IRP_GATEWAY_SELECTION_ENABLED ?? '').trim().toLowerCase());
  const trustedSourceIds = (env.IRP_GATEWAY_TRUSTED_SOURCE_IDS ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  const destination = parseGatewayDestination(
    env.IRP_GATEWAY_DESTINATION_HOST,
    env.IRP_GATEWAY_DESTINATION_PORT,
  );
  const capacityEvidenceFile = env.IRP_GATEWAY_CAPACITY_EVIDENCE_FILE?.trim() || undefined;
  if (capacityEvidenceFile !== undefined && !isAbsolute(capacityEvidenceFile))
    throw new Error('IRP_GATEWAY_CAPACITY_EVIDENCE_FILE must be an absolute path');
  const maxAgeSeconds = positiveInteger(
    'IRP_GATEWAY_CAPACITY_MAX_EVIDENCE_AGE_SECONDS',
    env.IRP_GATEWAY_CAPACITY_MAX_EVIDENCE_AGE_SECONDS,
    86_400,
  );
  if (maxAgeSeconds !== undefined && maxAgeSeconds < 1)
    throw new Error('IRP_GATEWAY_CAPACITY_MAX_EVIDENCE_AGE_SECONDS must be at least 1');
  if (maxAgeSeconds !== undefined && capacityEvidenceFile === undefined)
    throw new Error(
      'IRP_GATEWAY_CAPACITY_MAX_EVIDENCE_AGE_SECONDS requires IRP_GATEWAY_CAPACITY_EVIDENCE_FILE',
    );
  const entitlementFile = env.IRP_GATEWAY_ENTITLEMENT_FILE?.trim() || undefined;
  if (entitlementFile !== undefined && !isAbsolute(entitlementFile))
    throw new Error('IRP_GATEWAY_ENTITLEMENT_FILE must be an absolute path');
  if (entitlementFile !== undefined && capacityEvidenceFile === undefined)
    throw new Error('IRP_GATEWAY_ENTITLEMENT_FILE requires IRP_GATEWAY_CAPACITY_EVIDENCE_FILE');
  const gatewayEnrollmentFile = env.IRP_GATEWAY_ENROLLMENT_FILE?.trim() || undefined;
  if (gatewayEnrollmentFile !== undefined && !isAbsolute(gatewayEnrollmentFile))
    throw new Error('IRP_GATEWAY_ENROLLMENT_FILE must be an absolute path');
  const destinationTransferBytes = positiveInteger(
    'IRP_GATEWAY_DESTINATION_TRANSFER_BYTES',
    env.IRP_GATEWAY_DESTINATION_TRANSFER_BYTES,
    16 * 1024 * 1024,
  );
  const feedUrl = env.IRP_GATEWAY_FEED_URL?.trim() || undefined;
  let gatewayFeed: GatewayFeedConfig | undefined;
  if (feedUrl !== undefined) {
    if (gatewayEnrollmentFile === undefined)
      throw new Error('IRP_GATEWAY_FEED_URL requires IRP_GATEWAY_ENROLLMENT_FILE');
    let feedParsed: URL;
    try {
      feedParsed = new URL(feedUrl);
    } catch {
      throw new Error('IRP_GATEWAY_FEED_URL must be a valid https URL');
    }
    if (feedParsed.protocol !== 'https:') throw new Error('IRP_GATEWAY_FEED_URL must use https');
    const trustedKeysRaw = env.IRP_GATEWAY_FEED_TRUSTED_KEYS?.trim() || undefined;
    const bundleUrl = env.IRP_GATEWAY_TRUST_BUNDLE_URL?.trim() || undefined;
    const rootKeysRaw = env.IRP_GATEWAY_TRUST_ROOT_KEYS?.trim() || undefined;
    if ((bundleUrl === undefined) !== (rootKeysRaw === undefined))
      throw new Error(
        'IRP_GATEWAY_TRUST_BUNDLE_URL and IRP_GATEWAY_TRUST_ROOT_KEYS must be set together',
      );
    if (trustedKeysRaw === undefined && bundleUrl === undefined)
      throw new Error(
        'IRP_GATEWAY_FEED_TRUSTED_KEYS is required with IRP_GATEWAY_FEED_URL (keyId=base64-der-spki), unless a trust bundle is set (IRP_GATEWAY_TRUST_BUNDLE_URL + IRP_GATEWAY_TRUST_ROOT_KEYS)',
      );
    if (trustedKeysRaw !== undefined && bundleUrl !== undefined)
      throw new Error('set either IRP_GATEWAY_FEED_TRUSTED_KEYS or a trust bundle, not both');
    if (bundleUrl !== undefined && !/^https:\/\/[^\s]+$/.test(bundleUrl))
      throw new Error('IRP_GATEWAY_TRUST_BUNDLE_URL must use https');
    const refreshSeconds = positiveInteger(
      'IRP_GATEWAY_FEED_REFRESH_SECONDS',
      env.IRP_GATEWAY_FEED_REFRESH_SECONDS,
      86_400,
    );
    gatewayFeed = {
      url: feedUrl,
      ...(trustedKeysRaw !== undefined
        ? { trustedKeys: parseGatewayFeedTrustedKeys(trustedKeysRaw) }
        : {}),
      ...(bundleUrl !== undefined && rootKeysRaw !== undefined
        ? { trustBundle: { url: bundleUrl, rootKeys: parseGatewayFeedTrustedKeys(rootKeysRaw) } }
        : {}),
      ...(env.IRP_GATEWAY_FEED_UNDERLAY_SOURCE_ID?.trim()
        ? { defaultUnderlaySourceId: env.IRP_GATEWAY_FEED_UNDERLAY_SOURCE_ID.trim() }
        : {}),
      ...(refreshSeconds !== undefined ? { refreshIntervalSeconds: refreshSeconds } : {}),
    };
  }
  return {
    enabled,
    trustedSourceIds,
    destination,
    entitlementFile,
    gatewayEnrollmentFile,
    destinationTransferBytes,
    gatewayFeed,
    capacityEvidenceFile,
    capacityMaxEvidenceAgeMs: maxAgeSeconds === undefined ? undefined : maxAgeSeconds * 1000,
  };
}

/** Operator configuration of local uplink failover; see `IRP_UPLINK_FAILOVER_*`. */
export interface LinuxUplinkFailoverEnvironment {
  readonly uplinks: readonly string[];
  readonly probeHost: string;
  readonly probePort: number;
  readonly probeTimeoutMs?: number;
  readonly reservedMetric?: number;
  readonly failureThreshold?: number;
  readonly failback?: {
    readonly successThreshold: number;
    readonly minDwellMs: number;
  };
}

const positiveInteger = (
  name: string,
  raw: string | undefined,
  max: number,
): number | undefined => {
  if (raw === undefined || raw.trim() === '') return undefined;
  const value = Number(raw.trim());
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new Error(`${name} must be an integer between 1 and ${String(max)}`);
  }
  return value;
};

const nonNegativeInteger = (
  name: string,
  raw: string | undefined,
  max: number,
): number | undefined => {
  if (raw === undefined || raw.trim() === '') return undefined;
  const value = Number(raw.trim());
  if (!Number.isInteger(value) || value < 0 || value > max) {
    throw new Error(`${name} must be an integer between 0 and ${String(max)}`);
  }
  return value;
};

/**
 * Reads uplink failover configuration. Every input is explicit: the operator enables the feature,
 * names the uplink interfaces in order of preference and names the IPv4 target and port that each
 * uplink must be able to reach. Nothing is guessed from the routing table.
 */
export function readLinuxUplinkFailoverEnvironment(
  env: Readonly<Record<string, string | undefined>> = process.env,
): LinuxUplinkFailoverEnvironment | undefined {
  if (!TRUE_VALUES.has((env.IRP_UPLINK_FAILOVER_ENABLED ?? '').trim().toLowerCase()))
    return undefined;
  const uplinks = (env.IRP_UPLINK_FAILOVER_INTERFACES ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  const probeHost = (env.IRP_UPLINK_FAILOVER_PROBE_HOST ?? '').trim();
  const probePort = positiveInteger(
    'IRP_UPLINK_FAILOVER_PROBE_PORT',
    env.IRP_UPLINK_FAILOVER_PROBE_PORT,
    65_535,
  );
  const missing = [
    ...(uplinks.length >= 2 ? [] : ['IRP_UPLINK_FAILOVER_INTERFACES (at least two interfaces)']),
    ...(probeHost ? [] : ['IRP_UPLINK_FAILOVER_PROBE_HOST']),
    ...(probePort ? [] : ['IRP_UPLINK_FAILOVER_PROBE_PORT']),
  ];
  if (missing.length) throw new Error(`uplink failover: requires ${missing.join(', ')}`);
  const timeout = positiveInteger(
    'IRP_UPLINK_FAILOVER_PROBE_TIMEOUT_MS',
    env.IRP_UPLINK_FAILOVER_PROBE_TIMEOUT_MS,
    30_000,
  );
  const metric = positiveInteger(
    'IRP_UPLINK_FAILOVER_RESERVED_METRIC',
    env.IRP_UPLINK_FAILOVER_RESERVED_METRIC,
    1_000_000,
  );
  const threshold = positiveInteger(
    'IRP_UPLINK_FAILOVER_FAILURE_THRESHOLD',
    env.IRP_UPLINK_FAILOVER_FAILURE_THRESHOLD,
    10,
  );
  const failbackEnabled = TRUE_VALUES.has(
    (env.IRP_UPLINK_FAILBACK_ENABLED ?? '').trim().toLowerCase(),
  );
  const failback = failbackEnabled
    ? {
        successThreshold:
          positiveInteger(
            'IRP_UPLINK_FAILBACK_SUCCESS_THRESHOLD',
            env.IRP_UPLINK_FAILBACK_SUCCESS_THRESHOLD,
            10,
          ) ?? DEFAULT_UPLINK_FAILBACK_SUCCESS_THRESHOLD,
        minDwellMs:
          nonNegativeInteger(
            'IRP_UPLINK_FAILBACK_MIN_DWELL_MS',
            env.IRP_UPLINK_FAILBACK_MIN_DWELL_MS,
            86_400_000,
          ) ?? DEFAULT_UPLINK_FAILBACK_MIN_DWELL_MS,
      }
    : undefined;
  // Validate the complete operator configuration with the implementation's own bounds.
  new LinuxUplinkFailover({
    uplinks,
    probeHost,
    probePort: probePort!,
    ...(failback ? { failback } : {}),
  });
  return {
    uplinks,
    probeHost,
    probePort: probePort!,
    ...(timeout !== undefined ? { probeTimeoutMs: timeout } : {}),
    ...(metric !== undefined ? { reservedMetric: metric } : {}),
    ...(threshold !== undefined ? { failureThreshold: threshold } : {}),
    ...(failback ? { failback } : {}),
  };
}

export interface LinuxUplinkFailoverIPv6Environment {
  readonly uplinks: readonly string[];
  readonly probeHost: string;
  readonly probePort: number;
  readonly probeTimeoutMs?: number;
  readonly reservedMetric?: number;
  readonly failureThreshold?: number;
  readonly failback?: {
    readonly successThreshold: number;
    readonly minDwellMs: number;
  };
}

/**
 * Reads IPv6 uplink failover configuration. Every input is explicit: the operator enables the
 * feature, names the uplink interfaces in order of preference and names the IPv6 target and port
 * that each uplink must be able to reach. Nothing is guessed from the routing table.
 */
export function readLinuxUplinkFailoverIPv6Environment(
  env: Readonly<Record<string, string | undefined>> = process.env,
): LinuxUplinkFailoverIPv6Environment | undefined {
  if (!TRUE_VALUES.has((env.IRP_UPLINK_FAILOVER_IPV6_ENABLED ?? '').trim().toLowerCase()))
    return undefined;
  const uplinks = (env.IRP_UPLINK_FAILOVER_IPV6_INTERFACES ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  const probeHost = (env.IRP_UPLINK_FAILOVER_IPV6_PROBE_HOST ?? '').trim();
  const probePort = positiveInteger(
    'IRP_UPLINK_FAILOVER_IPV6_PROBE_PORT',
    env.IRP_UPLINK_FAILOVER_IPV6_PROBE_PORT,
    65_535,
  );
  const missing = [
    ...(uplinks.length >= 2
      ? []
      : ['IRP_UPLINK_FAILOVER_IPV6_INTERFACES (at least two interfaces)']),
    ...(probeHost ? [] : ['IRP_UPLINK_FAILOVER_IPV6_PROBE_HOST']),
    ...(probePort ? [] : ['IRP_UPLINK_FAILOVER_IPV6_PROBE_PORT']),
  ];
  if (missing.length) throw new Error(`IPv6 uplink failover: requires ${missing.join(', ')}`);
  const timeout = positiveInteger(
    'IRP_UPLINK_FAILOVER_IPV6_PROBE_TIMEOUT_MS',
    env.IRP_UPLINK_FAILOVER_IPV6_PROBE_TIMEOUT_MS,
    30_000,
  );
  const metric = positiveInteger(
    'IRP_UPLINK_FAILOVER_IPV6_RESERVED_METRIC',
    env.IRP_UPLINK_FAILOVER_IPV6_RESERVED_METRIC,
    1_000_000,
  );
  const threshold = positiveInteger(
    'IRP_UPLINK_FAILOVER_IPV6_FAILURE_THRESHOLD',
    env.IRP_UPLINK_FAILOVER_IPV6_FAILURE_THRESHOLD,
    10,
  );
  const failbackEnabled = TRUE_VALUES.has(
    (env.IRP_UPLINK_FAILBACK_IPV6_ENABLED ?? '').trim().toLowerCase(),
  );
  const failback = failbackEnabled
    ? {
        successThreshold:
          positiveInteger(
            'IRP_UPLINK_FAILBACK_IPV6_SUCCESS_THRESHOLD',
            env.IRP_UPLINK_FAILBACK_IPV6_SUCCESS_THRESHOLD,
            10,
          ) ?? IPV6_UPLINK_FAILBACK_SUCCESS_THRESHOLD,
        minDwellMs:
          nonNegativeInteger(
            'IRP_UPLINK_FAILBACK_IPV6_MIN_DWELL_MS',
            env.IRP_UPLINK_FAILBACK_IPV6_MIN_DWELL_MS,
            86_400_000,
          ) ?? IPV6_UPLINK_FAILBACK_MIN_DWELL_MS,
      }
    : undefined;
  // Validate the complete operator configuration with the implementation's own bounds.
  new LinuxUplinkFailoverIPv6({
    uplinks,
    probeHost,
    probePort: probePort!,
    ...(failback ? { failback } : {}),
  });
  return {
    uplinks,
    probeHost,
    probePort: probePort!,
    ...(timeout !== undefined ? { probeTimeoutMs: timeout } : {}),
    ...(metric !== undefined ? { reservedMetric: metric } : {}),
    ...(threshold !== undefined ? { failureThreshold: threshold } : {}),
    ...(failback ? { failback } : {}),
  };
}

export interface LinuxNetworkingEnvironment {
  readonly wireGuard?: LinuxWireGuardIntegration;
  /** Present only when gateway selection was enabled and every input it needs is valid. */
  readonly gatewaySelection?: {
    readonly trustedSourceIds: readonly string[];
    readonly destination: RoutingDestination;
    readonly capacityEvidenceFile?: string;
    /** Tenant entitlement file; enables quota enforcement and real byte metering. */
    readonly entitlementFile?: string;
    readonly capacityMaxEvidenceAgeMs?: number;
    /** Bounded transfer measured through the tunnel during destination verification. */
    readonly destinationTransferBytes?: number;
    /** Host-held gateway enrollment file; when set, gateways come from enrollment, not trusted sources. */
    readonly gatewayEnrollmentFile?: string;
    /** Startup snapshot of the enrollment file, when configured and read successfully. */
    readonly gatewayEnrollment?: LinuxGatewayEnrollment;
    /** Authenticated community-gateway feed, when configured (see linux-gateway-feed). */
    readonly gatewayFeed?: GatewayFeedConfig;
  };
  /** Opt-in managed Tor fallback (see linux-tor-fallback). */
  readonly torFallback?: { readonly socksPort: number };
  /** The operator asked for gateway selection, whether or not it could be configured. */
  readonly gatewaySelectionRequested?: boolean;
  /** Present only when uplink failover was enabled and every input it needs is valid. */
  readonly uplinkFailover?: LinuxUplinkFailoverEnvironment;
  /** Present only when IPv6 uplink failover was enabled and every input it needs is valid. */
  readonly uplinkFailoverIPv6?: LinuxUplinkFailoverIPv6Environment;
  /** The operator asked for uplink failover, whether or not it could be configured. */
  readonly uplinkFailoverRequested?: boolean;
  /** The operator asked for IPv6 uplink failover, whether or not it could be configured. */
  readonly uplinkFailoverIPv6Requested?: boolean;
  /** Why something the operator asked for is not configured. Never contains key material. */
  readonly errors: readonly string[];
}

/**
 * The one reader of tunnel and gateway configuration for every Linux host. A mistake is returned
 * as an error the host must surface; it is never silently treated as "not requested".
 */
export function readLinuxNetworkingEnvironment(
  env: Readonly<Record<string, string | undefined>> = process.env,
  dependencies: LinuxWireGuardIntegrationDependencies = {},
): LinuxNetworkingEnvironment {
  const errors: string[] = [];
  const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
  let wireGuard: LinuxWireGuardIntegration | undefined;
  try {
    wireGuard = createLinuxWireGuardIntegrationFromEnvironment(env, dependencies);
  } catch (error) {
    errors.push(`tunnel: ${message(error)}`);
  }
  let gatewaySelection: LinuxNetworkingEnvironment['gatewaySelection'];
  const gatewaySelectionRequested = TRUE_VALUES.has(
    (env.IRP_GATEWAY_SELECTION_ENABLED ?? '').trim().toLowerCase(),
  );
  try {
    const selection = readLinuxGatewaySelectionEnvironment(env);
    if (!selection.enabled && (selection.capacityEvidenceFile || selection.entitlementFile))
      errors.push(
        'gateway capacity evidence: IRP_GATEWAY_CAPACITY_EVIDENCE_FILE requires IRP_GATEWAY_SELECTION_ENABLED=1',
      );
    if (!selection.enabled && selection.gatewayEnrollmentFile)
      errors.push(
        'gateway enrollment: IRP_GATEWAY_ENROLLMENT_FILE requires IRP_GATEWAY_SELECTION_ENABLED=1',
      );
    let gatewayEnrollment: LinuxGatewayEnrollment | undefined;
    let enrollmentFileMissing = false;
    if (selection.enabled && selection.gatewayEnrollmentFile) {
      try {
        gatewayEnrollment = readLinuxGatewayEnrollmentFileIfExists(selection.gatewayEnrollmentFile);
        enrollmentFileMissing = gatewayEnrollment === undefined;
        // A missing file is a valid empty bootstrap only with a signed feed configured
        // to populate it; without a feed it stays a configuration error.
        if (enrollmentFileMissing && !selection.gatewayFeed)
          errors.push(
            `gateway enrollment: gateway enrollment file '${selection.gatewayEnrollmentFile}' cannot be read`,
          );
      } catch (error) {
        errors.push(`gateway enrollment: ${message(error)}`);
      }
    }
    if (selection.enabled) {
      const usingEnrollment = selection.gatewayEnrollmentFile !== undefined;
      const missing = [
        ...(usingEnrollment || wireGuard
          ? []
          : ['a valid WireGuard configuration (IRP_TUNNEL_ENABLED=1)']),
        ...(usingEnrollment || selection.trustedSourceIds.length
          ? []
          : ['IRP_GATEWAY_TRUSTED_SOURCE_IDS']),
        ...(gatewayEnrollment || !usingEnrollment || (enrollmentFileMissing && selection.gatewayFeed)
          ? []
          : ['a readable IRP_GATEWAY_ENROLLMENT_FILE']),
        ...(selection.destination
          ? []
          : ['IRP_GATEWAY_DESTINATION_HOST and IRP_GATEWAY_DESTINATION_PORT']),
      ];
      if (missing.length) errors.push(`gateway selection: requires ${missing.join(', ')}`);
      else
        gatewaySelection = {
          trustedSourceIds: selection.trustedSourceIds,
          destination: selection.destination!,
          ...(selection.capacityEvidenceFile
            ? { capacityEvidenceFile: selection.capacityEvidenceFile }
            : {}),
          ...(selection.entitlementFile ? { entitlementFile: selection.entitlementFile } : {}),
          ...(selection.capacityMaxEvidenceAgeMs === undefined
            ? {}
            : { capacityMaxEvidenceAgeMs: selection.capacityMaxEvidenceAgeMs }),
          ...(selection.gatewayEnrollmentFile
            ? { gatewayEnrollmentFile: selection.gatewayEnrollmentFile }
            : {}),
          ...(selection.destinationTransferBytes === undefined
            ? {}
            : { destinationTransferBytes: selection.destinationTransferBytes }),
          ...(gatewayEnrollment ? { gatewayEnrollment } : {}),
          ...(selection.gatewayFeed ? { gatewayFeed: selection.gatewayFeed } : {}),
        };
    }
  } catch (error) {
    errors.push(`gateway selection: ${message(error)}`);
  }
  let uplinkFailover: LinuxUplinkFailoverEnvironment | undefined;
  try {
    uplinkFailover = readLinuxUplinkFailoverEnvironment(env);
    if (uplinkFailover && gatewaySelectionRequested) {
      uplinkFailover = undefined;
      errors.push(
        'uplink failover: cannot be enabled together with gateway selection; both manage routes',
      );
    }
  } catch (error) {
    errors.push(message(error));
  }
  let uplinkFailoverIPv6: LinuxUplinkFailoverIPv6Environment | undefined;
  try {
    uplinkFailoverIPv6 = readLinuxUplinkFailoverIPv6Environment(env);
    if (uplinkFailoverIPv6 && gatewaySelectionRequested) {
      uplinkFailoverIPv6 = undefined;
      errors.push(
        'IPv6 uplink failover: cannot be enabled together with gateway selection; both manage routes',
      );
    }
  } catch (error) {
    errors.push(message(error));
  }
  const failbackRequested = TRUE_VALUES.has(
    (env.IRP_UPLINK_FAILBACK_ENABLED ?? '').trim().toLowerCase(),
  );
  const uplinkFailoverRequested = TRUE_VALUES.has(
    (env.IRP_UPLINK_FAILOVER_ENABLED ?? '').trim().toLowerCase(),
  );
  const uplinkFailoverIPv6Requested = TRUE_VALUES.has(
    (env.IRP_UPLINK_FAILOVER_IPV6_ENABLED ?? '').trim().toLowerCase(),
  );
  if (failbackRequested && !uplinkFailoverRequested) {
    errors.push('uplink failback: requires IRP_UPLINK_FAILOVER_ENABLED=1');
  }
  const failbackIPv6Requested = TRUE_VALUES.has(
    (env.IRP_UPLINK_FAILBACK_IPV6_ENABLED ?? '').trim().toLowerCase(),
  );
  if (failbackIPv6Requested && !uplinkFailoverIPv6Requested) {
    errors.push('IPv6 uplink failback: requires IRP_UPLINK_FAILOVER_IPV6_ENABLED=1');
  }
  let torFallback: LinuxNetworkingEnvironment['torFallback'];
  if (TRUE_VALUES.has((env.IRP_TOR_FALLBACK_ENABLED ?? '').trim().toLowerCase())) {
    const socksPort = Number(env.IRP_TOR_SOCKS_PORT?.trim() || DEFAULT_TOR_FALLBACK_SOCKS_PORT);
    if (Number.isInteger(socksPort) && socksPort >= 1024 && socksPort <= 65_535)
      torFallback = { socksPort };
    else errors.push('tor fallback: IRP_TOR_SOCKS_PORT must be between 1024 and 65535');
  }
  return {
    ...(torFallback ? { torFallback } : {}),
    ...(wireGuard ? { wireGuard } : {}),
    ...(gatewaySelection ? { gatewaySelection } : {}),
    ...(uplinkFailover ? { uplinkFailover } : {}),
    ...(uplinkFailoverIPv6 ? { uplinkFailoverIPv6 } : {}),
    gatewaySelectionRequested,
    uplinkFailoverRequested,
    uplinkFailoverIPv6Requested,
    errors,
  };
}
