/**
 * Starlink Reverse Egress tunnel lifecycle manager.
 *
 * Extends the existing probe-only ExternalStarlinkGatewayProvider into a complete
 * authorized tunnel lifecycle for reverse/outside-initiated Starlink egress.
 *
 * This is NOT a second control plane. It implements tunnel lifecycle management by
 * delegating to the existing WireGuard provider through the canonical
 * TunnelProviderRegistry and PrivilegedMutationBoundary. It owns no route,
 * no gateway registry, and no decision authority.
 *
 * A WireGuard handshake is not proof of usable egress. A TCP probe to an endpoint
 * is not proof that host traffic can use it. Every establishment is verified against
 * an external destination before being reported as operational.
 *
 * No invented Starlink nodes, live credentials, public endpoints, free access or
 * provider availability. All credentials and endpoints must be supplied by the
 * operator through secure runtime configuration.
 *
 * This module is not wired into the production daemon runtime yet. It fails closed
 * unless the caller injects a real credential resolver, a governed split-route
 * controller and an independent destination verifier. It never executes `ip`
 * directly and never manufactures credentials, routes or verification results.
 *
 * Safety properties:
 *
 * - All tunnel mutations go through the canonical WireGuard provider.
 * - All route changes go through an injected governed route controller, never `ip`.
 * - Failed activations are rolled back; rollback failures are recorded, never hidden.
 * - Revocation and owner opt-out are honored immediately.
 * - Split destination routing: only the configured destination prefix is routed
 *   through the tunnel, never a default route/full tunnel.
 */

import { createConnection, isIP } from 'node:net';
import type { Tunnel, TunnelConfiguration, TunnelConnection, TunnelProvider } from '@irp/tunnel';
import type { TunnelProviderRegistry } from '@irp/tunnel';

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_RECONNECT_ATTEMPTS = 3;
const DEFAULT_RECONNECT_DELAY_MS = 5_000;
const INTERFACE_NAME_PATTERN = /^[A-Za-z0-9_.-]{1,15}$/;

/** Authorized enrollment for a Starlink Reverse Egress gateway. */
export interface StarlinkReverseEgressEnrollment {
  readonly gatewayId: string;
  readonly endpoint: string; // IP:port of the Starlink-connected node (IPv6 as [addr]:port)
  readonly credentialRef: string; // Reference to stored WireGuard credentials
  readonly peerPublicKey: string; // Peer's WireGuard public key
  readonly allowedIPs: readonly string[]; // Destination prefixes routed through tunnel
  readonly interfaceName: string; // Local WireGuard interface name
  readonly addressCidr: string; // Local tunnel address (e.g. 10.200.1.2/24)
  readonly keepaliveSeconds: number;
  readonly trusted: boolean; // Operator consent
  readonly enabled: boolean; // Owner opt-out
  readonly revokedAt?: string; // Revocation timestamp
}

/** Result of tunnel establishment. */
export interface ReverseEgressEstablishment {
  readonly tunnelId: string;
  readonly interfaceName: string;
  readonly underlayReachable: boolean;
  readonly destinationVerified: boolean;
  readonly establishedAt: string;
}

/** Current tunnel state. */
export interface ReverseEgressTunnelState {
  readonly configured: boolean;
  readonly activeTunnel: string | undefined;
  readonly interfaceName: string | undefined;
  readonly underlayReachable: boolean;
  readonly destinationVerified: boolean;
  readonly revoked: boolean;
  readonly enabled: boolean;
}

/** Credentials resolved by reference from an operator-provided store. */
export interface ReverseEgressCredentials {
  readonly privateKey: string;
  readonly publicKey: string;
}

/** Resolves WireGuard credentials by operator-supplied reference. */
export interface ReverseEgressCredentialStore {
  getCredentials(credentialRef: string): Promise<ReverseEgressCredentials | undefined>;
}

/** Parameters describing the split routes that belong to one reverse-egress enrollment. */
export interface ReverseEgressRouteInput {
  readonly gatewayId: string;
  readonly interfaceName: string;
  readonly allowedIPs: readonly string[];
}

/**
 * Governed split-route controller. Production callers must back this with the canonical
 * routing contract / privileged mutation boundary; this class never mutates routes itself.
 */
export interface ReverseEgressRouteController {
  applySplitRoutes(input: ReverseEgressRouteInput): Promise<void>;
  removeSplitRoutes(input: ReverseEgressRouteInput): Promise<void>;
}

/** Parameters passed to the independent destination verifier. */
export interface ReverseEgressVerificationInput extends ReverseEgressRouteInput {
  readonly timeoutMs: number;
}

/**
 * Independent verifier that proves a destination is reachable through the established
 * tunnel. The verifier must not claim success from a handshake or route-table entry alone.
 */
export interface ReverseEgressDestinationVerifier {
  verify(input: ReverseEgressVerificationInput): Promise<boolean>;
}

export interface StarlinkReverseEgressOptions {
  readonly timeoutMs?: number;
  readonly reconnectAttempts?: number;
  readonly reconnectDelayMs?: number;
  readonly credentialStore?: ReverseEgressCredentialStore;
  readonly routeController?: ReverseEgressRouteController;
  readonly destinationVerifier?: ReverseEgressDestinationVerifier;
  readonly underlayProbe?: (host: string, port: number, timeoutMs: number) => Promise<boolean>;
}

interface ParsedEndpoint {
  readonly host: string;
  readonly port: number;
  readonly addressFamily: 'ipv4' | 'ipv6';
}

function parseEndpoint(endpoint: string): ParsedEndpoint {
  const trimmed = endpoint.trim();
  let host: string;
  let portText: string;
  if (trimmed.startsWith('[')) {
    const close = trimmed.indexOf(']');
    if (close < 0 || trimmed[close + 1] !== ':') {
      throw new Error('endpoint must be an IP literal in host:port form (IPv6 as [addr]:port)');
    }
    host = trimmed.slice(1, close);
    portText = trimmed.slice(close + 2);
  } else {
    const separator = trimmed.lastIndexOf(':');
    if (separator <= 0) throw new Error('endpoint must be an IP literal in host:port form');
    host = trimmed.slice(0, separator);
    portText = trimmed.slice(separator + 1);
  }
  const family = isIP(host);
  if (family !== 4 && family !== 6) {
    throw new Error(`endpoint host must be an IPv4 or IPv6 literal, got '${host}'`);
  }
  if (!/^\d+$/.test(portText)) throw new Error(`endpoint port must be numeric, got '${portText}'`);
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error('endpoint port must be an integer between 1 and 65535');
  }
  return { host, port, addressFamily: family === 6 ? 'ipv6' : 'ipv4' };
}

function validateCidr(value: string, name: string): void {
  const [address, prefixText, ...rest] = value.trim().split('/');
  const family = address ? isIP(address) : 0;
  if (family !== 4 && family !== 6) {
    throw new Error(`${name} '${value}' is not an IPv4 or IPv6 CIDR prefix`);
  }
  if (prefixText === undefined || rest.length > 0 || !/^\d+$/.test(prefixText)) {
    throw new Error(`${name} '${value}' must include a numeric prefix length`);
  }
  const prefix = Number(prefixText);
  const maximum = family === 4 ? 32 : 128;
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > maximum) {
    throw new Error(`${name} '${value}' has an invalid prefix length`);
  }
}

/**
 * Manages the Starlink Reverse Egress tunnel lifecycle.
 *
 * All tunnel mutations go through the canonical WireGuard provider. Route
 * application and destination verification are injected governed capabilities;
 * this class has no route-mutation authority and no fallback fakes.
 */
export class StarlinkReverseEgressManager {
  private enrollment: StarlinkReverseEgressEnrollment;
  private readonly tunnelRegistry: TunnelProviderRegistry;
  private readonly timeoutMs: number;
  private readonly reconnectAttempts: number;
  private readonly reconnectDelayMs: number;
  private readonly parsedEndpoint: ParsedEndpoint;
  private readonly options: StarlinkReverseEgressOptions;
  private established = false;
  private underlayReachable = false;
  private destinationVerified = false;
  private routesApplied = false;
  private currentTunnelId: string | undefined;
  private currentTunnel: Tunnel | undefined;
  private currentConnection: TunnelConnection | undefined;
  private reconnectTimer: NodeJS.Timeout | undefined;
  private reconnectTimerActive = false;
  private lastError: string | undefined;

  constructor(
    enrollment: StarlinkReverseEgressEnrollment,
    tunnelRegistry: TunnelProviderRegistry,
    options: StarlinkReverseEgressOptions = {},
  ) {
    this.validateEnrollment(enrollment);
    this.enrollment = { ...enrollment };
    this.tunnelRegistry = tunnelRegistry;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.reconnectAttempts = options.reconnectAttempts ?? DEFAULT_RECONNECT_ATTEMPTS;
    this.reconnectDelayMs = options.reconnectDelayMs ?? DEFAULT_RECONNECT_DELAY_MS;
    if (!Number.isFinite(this.timeoutMs) || this.timeoutMs <= 0) {
      throw new Error('timeoutMs must be a positive number');
    }
    if (!Number.isInteger(this.reconnectAttempts) || this.reconnectAttempts < 1) {
      throw new Error('reconnectAttempts must be a positive integer');
    }
    if (!Number.isFinite(this.reconnectDelayMs) || this.reconnectDelayMs < 0) {
      throw new Error('reconnectDelayMs must be a non-negative number');
    }
    this.parsedEndpoint = parseEndpoint(enrollment.endpoint);
    this.options = options;
  }

  /** Validate enrollment - credential reference and endpoint must be present and well-formed. */
  private validateEnrollment(enrollment: StarlinkReverseEgressEnrollment): void {
    if (!enrollment.gatewayId.trim()) throw new Error('gatewayId is required');
    if (!enrollment.endpoint.trim()) throw new Error('endpoint is required');
    if (!enrollment.credentialRef.trim()) throw new Error('credentialRef is required');
    if (!enrollment.peerPublicKey.trim()) throw new Error('peerPublicKey is required');
    if (!INTERFACE_NAME_PATTERN.test(enrollment.interfaceName)) {
      throw new Error(`invalid interfaceName '${enrollment.interfaceName}'`);
    }
    validateCidr(enrollment.addressCidr, 'addressCidr');
    if (enrollment.allowedIPs.length === 0) {
      throw new Error('at least one allowedIPs destination prefix is required');
    }
    for (const allowedIP of enrollment.allowedIPs) {
      validateCidr(allowedIP, 'allowedIPs');
    }
    if (
      !Number.isInteger(enrollment.keepaliveSeconds) ||
      enrollment.keepaliveSeconds < 1 ||
      enrollment.keepaliveSeconds > 65_535
    ) {
      throw new Error('keepaliveSeconds must be an integer between 1 and 65535');
    }
    if (!enrollment.trusted) {
      throw new Error('enrollment must be trusted (operator consent required)');
    }
  }

  /** Check if the enrollment is still valid (not revoked, enabled, trusted). */
  isEnrollmentValid(): boolean {
    if (!this.enrollment.enabled) return false;
    if (!this.enrollment.trusted) return false;
    if (this.enrollment.revokedAt) return false;
    return true;
  }

  /**
   * Revoke this enrollment - immediate opt-out. Flags are updated synchronously;
   * any established tunnel and routes are torn down and the result awaits teardown.
   */
  async revoke(): Promise<boolean> {
    this.enrollment = {
      ...this.enrollment,
      enabled: false,
      revokedAt: new Date().toISOString(),
    };
    this.stopReconnectTimer();
    this.destinationVerified = false;
    this.underlayReachable = false;
    return this.teardown();
  }

  /** Get current tunnel state, based on measured values only. */
  getState(): ReverseEgressTunnelState {
    return {
      configured: this.isEnrollmentValid(),
      activeTunnel: this.currentTunnelId,
      interfaceName: this.currentTunnelId ? this.enrollment.interfaceName : undefined,
      underlayReachable: this.underlayReachable,
      destinationVerified: this.destinationVerified,
      revoked: this.enrollment.revokedAt !== undefined,
      enabled: this.enrollment.enabled,
    };
  }

  /** Last rollback/teardown error, if any. Never cleared by pretending success. */
  getLastError(): string | undefined {
    return this.lastError;
  }

  /** Get the tunnel configuration for the canonical tunnel control plane. */
  getTunnelConfiguration(): TunnelConfiguration | undefined {
    if (!this.isEnrollmentValid()) return undefined;
    return {
      endpoint: {
        host: this.parsedEndpoint.host,
        port: this.parsedEndpoint.port,
        protocol: 'wireguard',
        addressFamily: this.parsedEndpoint.addressFamily,
        metadata: {},
      },
      routingMode: 'splitTunnel',
      scope: 'system',
      dnsMode: 'insideTunnel',
      authentication: {
        type: 'credentials',
        credentialRef: this.enrollment.credentialRef,
      },
      securityProfile: 'secure',
      capabilities: ['splitRouting', 'keepalive'],
      keepalive: {
        enabled: true,
        intervalMs: this.enrollment.keepaliveSeconds * 1000,
        timeoutMs: this.timeoutMs,
      },
      mtu: {
        configuredMtu: 1420,
        effectiveMtu: 1420,
        validationStatus: 'valid',
      },
      timeoutMs: this.timeoutMs,
      retryLimit: this.reconnectAttempts,
      splitTunnel: {
        includedDestinations: [...this.enrollment.allowedIPs],
        excludedDestinations: [],
        precedence: 'include',
      },
      credentialRef: this.enrollment.credentialRef,
      metadata: {
        starlinkReverseEgress: true,
        gatewayId: this.enrollment.gatewayId,
      },
    };
  }

  private routeInput(): ReverseEgressRouteInput {
    return {
      gatewayId: this.enrollment.gatewayId,
      interfaceName: this.enrollment.interfaceName,
      allowedIPs: [...this.enrollment.allowedIPs],
    };
  }

  /** Establish the tunnel: credentials, WireGuard handshake, underlay, routes, verification. */
  async establish(): Promise<ReverseEgressEstablishment> {
    if (!this.isEnrollmentValid()) {
      throw new Error(
        `Starlink reverse egress enrollment ${this.enrollment.gatewayId} is not valid (revoked, disabled or untrusted)`,
      );
    }
    if (this.established) {
      throw new Error(
        `Starlink reverse egress tunnel ${this.currentTunnelId} is already established`,
      );
    }
    if (!this.options.credentialStore) {
      throw new Error(
        'credential store is not configured; refusing to establish reverse egress tunnel without real credentials',
      );
    }
    const credentialStore = this.options.credentialStore;
    const routeController = this.options.routeController;
    if (!routeController) {
      throw new Error(
        'split-route controller is not configured; refusing to mutate routes outside the governed boundary',
      );
    }
    if (!this.options.destinationVerifier) {
      throw new Error(
        'destination verifier is not configured; refusing to claim operational egress without verification',
      );
    }

    const credentials = await credentialStore.getCredentials(this.enrollment.credentialRef);
    if (!credentials || !credentials.privateKey.trim() || !credentials.publicKey.trim()) {
      throw new Error(
        `credential reference ${this.enrollment.credentialRef} could not be resolved`,
      );
    }

    const provider = this.tunnelRegistry.get('wireguard');
    if (!provider) throw new Error('no WireGuard provider registered in tunnel registry');

    const config = this.getTunnelConfiguration();
    if (!config) throw new Error('cannot build tunnel configuration from invalid enrollment');

    let tunnel: Tunnel;
    try {
      tunnel = await provider.create(config);
    } catch (error) {
      throw new Error(`failed to create tunnel configuration: ${errorMessage(error)}`);
    }

    let connection: TunnelConnection | undefined;
    let lastError: Error | undefined;
    let attempts = 0;
    while (attempts < this.reconnectAttempts) {
      attempts += 1;
      try {
        connection = await provider.connect(tunnel);
        break;
      } catch (error) {
        lastError = error as Error;
        if (attempts < this.reconnectAttempts) await this.sleep(this.reconnectDelayMs);
      }
    }
    if (!connection) {
      const cleanupErrors = await this.destroyQuietly(provider, tunnel);
      throw new Error(
        `failed to establish WireGuard tunnel after ${this.reconnectAttempts} attempts: ${
          lastError?.message ?? 'unknown error'
        }${cleanupErrors.length ? `; cleanup failed: ${cleanupErrors.join('; ')}` : ''}`,
      );
    }

    const underlayReachable = await this.checkUnderlayReachability();
    if (!underlayReachable) {
      const cleanupErrors = await this.rollbackEstablishment(provider, tunnel, connection, false);
      this.lastError = cleanupErrors.length ? cleanupErrors.join('; ') : undefined;
      throw new Error(
        `underlay reachability check failed; tunnel establishment rolled back${
          cleanupErrors.length ? ` with errors: ${cleanupErrors.join('; ')}` : ''
        }`,
      );
    }

    try {
      await routeController.applySplitRoutes(this.routeInput());
    } catch (error) {
      const cleanupErrors = await this.rollbackEstablishment(provider, tunnel, connection, true);
      this.lastError = cleanupErrors.length ? cleanupErrors.join('; ') : undefined;
      throw new Error(
        `split destination route application failed (${errorMessage(error)}); tunnel establishment rolled back${
          cleanupErrors.length ? ` with errors: ${cleanupErrors.join('; ')}` : ''
        }`,
      );
    }

    // Reaching here means split routes are applied; every rollback below must undo them.
    let destinationVerified: boolean;
    try {
      destinationVerified = await this.options.destinationVerifier.verify({
        ...this.routeInput(),
        timeoutMs: this.timeoutMs,
      });
    } catch (error) {
      const cleanupErrors = await this.rollbackEstablishment(provider, tunnel, connection, true);
      this.lastError = cleanupErrors.length ? cleanupErrors.join('; ') : undefined;
      throw new Error(
        `destination verification failed (${errorMessage(error)}); tunnel establishment rolled back${
          cleanupErrors.length ? ` with errors: ${cleanupErrors.join('; ')}` : ''
        }`,
      );
    }
    if (!destinationVerified) {
      const cleanupErrors = await this.rollbackEstablishment(provider, tunnel, connection, true);
      this.lastError = cleanupErrors.length ? cleanupErrors.join('; ') : undefined;
      throw new Error(
        `destination verification failed; tunnel establishment rolled back${
          cleanupErrors.length ? ` with errors: ${cleanupErrors.join('; ')}` : ''
        }`,
      );
    }

    this.currentTunnel = tunnel;
    this.currentConnection = connection;
    this.currentTunnelId = connection.id;
    this.established = true;
    this.underlayReachable = true;
    this.destinationVerified = true;
    this.routesApplied = true;
    this.lastError = undefined;

    return {
      tunnelId: connection.id,
      interfaceName: this.enrollment.interfaceName,
      underlayReachable: true,
      destinationVerified: true,
      establishedAt: new Date().toISOString(),
    };
  }

  /** Tear down the tunnel and remove split routes. Returns false if anything failed. */
  async teardown(): Promise<boolean> {
    if (!this.currentConnection && !this.currentTunnel && !this.routesApplied) {
      this.established = false;
      this.currentTunnelId = undefined;
      this.underlayReachable = false;
      this.destinationVerified = false;
      return true;
    }
    const errors: string[] = [];
    const provider = this.tunnelRegistry.get('wireguard');
    if (this.currentConnection) {
      if (!provider) errors.push('WireGuard provider is no longer registered');
      else {
        try {
          await provider.disconnect(this.currentConnection, this.timeoutMs);
        } catch (error) {
          errors.push(`disconnect failed: ${errorMessage(error)}`);
        }
      }
    }
    if (this.currentTunnel) {
      if (!provider) {
        if (!this.currentConnection) errors.push('WireGuard provider is no longer registered');
      } else {
        try {
          await provider.destroy(this.currentTunnel);
        } catch (error) {
          errors.push(`destroy failed: ${errorMessage(error)}`);
        }
      }
    }
    if (this.routesApplied) {
      const routeController = this.options.routeController;
      if (!routeController) errors.push('split-route controller is not configured');
      else {
        try {
          await routeController.removeSplitRoutes(this.routeInput());
        } catch (error) {
          errors.push(`route removal failed: ${errorMessage(error)}`);
        }
      }
    }
    if (errors.length > 0) {
      this.lastError = errors.join('; ');
      this.established = false;
      this.underlayReachable = false;
      this.destinationVerified = false;
      return false;
    }
    this.currentConnection = undefined;
    this.currentTunnel = undefined;
    this.currentTunnelId = undefined;
    this.established = false;
    this.underlayReachable = false;
    this.destinationVerified = false;
    this.routesApplied = false;
    this.lastError = undefined;
    return true;
  }

  /** Verify the tunnel is still operational: underlay and destination must both pass. */
  async verify(): Promise<boolean> {
    if (!this.established || !this.currentTunnelId) return false;
    if (!this.isEnrollmentValid()) return false;
    const destinationVerifier = this.options.destinationVerifier;
    if (!destinationVerifier) return false;
    const underlay = await this.checkUnderlayReachability();
    let destination: boolean;
    try {
      destination = await destinationVerifier.verify({
        ...this.routeInput(),
        timeoutMs: this.timeoutMs,
      });
    } catch {
      destination = false;
    }
    this.underlayReachable = underlay;
    this.destinationVerified = destination;
    return underlay && destination;
  }

  /** Roll back the tunnel: tear down and remove routes. */
  async rollback(): Promise<boolean> {
    return this.teardown();
  }

  /** Reconnect: tear down and re-establish. */
  async reconnect(): Promise<ReverseEgressEstablishment | undefined> {
    if (!this.isEnrollmentValid()) return undefined;
    const tornDown = await this.teardown();
    if (!tornDown) return undefined;
    try {
      return await this.establish();
    } catch {
      return undefined;
    }
  }

  /** Start automatic reconnect loop. Re-arms until explicitly stopped or revoked. */
  startReconnectTimer(): void {
    this.stopReconnectTimer();
    this.reconnectTimerActive = true;
    this.scheduleReconnect();
  }

  /** Stop automatic reconnect timer. */
  stopReconnectTimer(): void {
    this.reconnectTimerActive = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }

  private scheduleReconnect(): void {
    if (!this.reconnectTimerActive || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.reconnectTick();
    }, this.reconnectDelayMs);
    this.reconnectTimer.unref?.();
  }

  private async reconnectTick(): Promise<void> {
    try {
      if (!this.isEnrollmentValid()) {
        this.reconnectTimerActive = false;
        return;
      }
      if (this.established) {
        const healthy = await this.verify();
        if (!healthy) await this.reconnect();
      }
    } finally {
      if (this.reconnectTimerActive && this.isEnrollmentValid()) this.scheduleReconnect();
    }
  }

  /** Check underlay reachability: the configured remote endpoint must be reachable. */
  private async checkUnderlayReachability(): Promise<boolean> {
    const { host, port } = this.parsedEndpoint;
    if (this.options.underlayProbe) {
      try {
        return await this.options.underlayProbe(host, port, this.timeoutMs);
      } catch {
        return false;
      }
    }
    try {
      await this.tcpConnect(host, port, this.timeoutMs);
      return true;
    } catch {
      return false;
    }
  }

  private async rollbackEstablishment(
    provider: TunnelProvider,
    tunnel: Tunnel,
    connection: TunnelConnection,
    routesMayBeApplied: boolean,
  ): Promise<string[]> {
    const errors: string[] = [];
    try {
      await provider.disconnect(connection, this.timeoutMs);
    } catch (error) {
      errors.push(`disconnect failed: ${errorMessage(error)}`);
    }
    try {
      await provider.destroy(tunnel);
    } catch (error) {
      errors.push(`destroy failed: ${errorMessage(error)}`);
    }
    const routeController = this.options.routeController;
    if (routesMayBeApplied) {
      if (!routeController) errors.push('split-route controller is not configured for rollback');
      else {
        try {
          await routeController.removeSplitRoutes(this.routeInput());
        } catch (error) {
          errors.push(`route removal failed: ${errorMessage(error)}`);
        }
      }
    }
    return errors;
  }

  private async destroyQuietly(provider: TunnelProvider, tunnel: Tunnel): Promise<string[]> {
    try {
      await provider.destroy(tunnel);
      return [];
    } catch (error) {
      return [`destroy failed: ${errorMessage(error)}`];
    }
  }

  /** TCP connect helper with timeout (used only for underlay reachability). */
  private tcpConnect(host: string, port: number, timeoutMs: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const sock = createConnection({ host, port }, () => {
        sock.end();
        resolve();
      });
      sock.on('error', (err: Error) => reject(err));
      sock.setTimeout(timeoutMs, () => {
        sock.destroy();
        reject(new Error('connection timeout'));
      });
    });
  }

  /** Sleep helper. */
  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
