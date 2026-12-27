/**
 * Authenticated community-gateway feed ingestion.
 *
 * A feed is a JSON document of gateway *offers* published by gateway owners. Each
 * offer carries the same fields as an enrollment entry plus Ed25519 identity and
 * artifact attestations (canonical `GatewaySecurityVerifier` machinery): the
 * artifact digest binds the exact offer bytes, so an intermediary cannot swap an
 * endpoint or public key without invalidating the owner's signature.
 *
 * Trust model (deliberately stricter than the feed):
 * - Only offers signed by an operator-pinned publisher key verify at all.
 * - Ingestion materializes offers into the host enrollment file with
 *   `trusted: false` for new entries. Operator trust is never granted by a feed;
 *   the operator flips `trusted` in the enrollment file after review.
 * - Owner consent is the signed `enabled` flag; expired or delisted offers are
 *   removed on the next refresh (tracked in a sidecar state file).
 * - The client's underlay is a local fact and is never taken from the feed:
 *   existing entries keep theirs, new entries need a configured default.
 *
 * No inventory is manufactured: with no feed URL configured this module is inert,
 * and with no reachable publisher it enrolls nothing.
 */

import { createPublicKey } from 'node:crypto';
import type { ConnectivityResource } from '@irp/connectivity';
import type { DiscoveredRoute } from '@irp/routing';
import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { get as httpsGet } from 'node:https';
import {
  GatewaySecurityVerifier,
  canonicalSecurityPayload,
  sha256Hex,
  type GatewayArtifactAttestation,
  type GatewayIdentityAttestation,
  type GatewayMetadata,
  type GatewaySecurityKey,
} from '@irp/gateway-registry';
import {
  parseLinuxGatewayEnrollment,
  GATEWAY_ID_PATTERN,
  type LinuxEnrolledGateway,
  type LinuxGatewayEnrollment,
} from './linux-gateway-enrollment.js';
import {
  validateWireGuardCidr,
  validateWireGuardEndpointHost,
  CREDENTIAL_REFERENCE_PATTERN,
  INTERFACE_NAME_PATTERN,
  WIREGUARD_KEY_PATTERN,
} from './linux-wireguard.js';
import { acceptGatewayTrustBundle } from './linux-gateway-trust.js';

/**
 * Select the real host interface for newly enrolled gateway underlays.
 *
 * Only an active kernel default route on an interface discovered by the Linux host provider is
 * eligible. Known IRP-managed VPN routes are excluded to avoid accidentally nesting a community
 * gateway over another managed tunnel. The lowest kernel metric wins, with IPv4 preferred on ties.
 */
export function selectDefaultLinuxHostUnderlaySourceId(
  routes: readonly DiscoveredRoute[],
  resources: readonly ConnectivityResource[],
): string | undefined {
  const activeInterfaces = new Set(
    resources
      .filter((resource) => resource.state === 'active' || resource.state === 'degraded')
      .map((resource) => resource.interfaceName ?? resource.id),
  );
  const defaultRoute = routes
    .filter(
      (route) =>
        route.prefix === 0 &&
        route.state === 'active' &&
        route.interfaceName !== undefined &&
        activeInterfaces.has(route.interfaceName) &&
        route.metadata?.['pathType'] !== 'vpn',
    )
    .sort(
      (left, right) =>
        (left.metric ?? 0) - (right.metric ?? 0) ||
        (left.family === 'ipv4' ? -1 : 1),
    )[0];
  return defaultRoute?.interfaceName ? `linux-host:${defaultRoute.interfaceName}` : undefined;
}

export interface GatewayFeedOfferCore {
  readonly gatewayId: string;
  readonly ownerId: string;
  readonly endpointHost: string;
  readonly endpointPort: number;
  readonly peerPublicKey: string;
  readonly credentialRef?: string;
  readonly interfaceName: string;
  readonly addressCidr: string;
  readonly allowedIPs: readonly string[];
  readonly keepaliveSeconds?: number;
  /** The gateway owner's signed consent to serve right now. */
  readonly enabled: boolean;
  readonly providerId?: string;
  readonly region?: string;
}

export interface GatewayFeedOffer extends GatewayFeedOfferCore {
  readonly identityAttestation: GatewayIdentityAttestation;
  readonly artifactAttestation: GatewayArtifactAttestation;
}

export type GatewayFeedFetcher = (url: string) => Promise<string>;

export interface GatewayFeedConfig {
  readonly url: string;
  /** Operator-pinned publisher keys (Ed25519). Offers signed by other keys are rejected. */
  readonly trustedKeys?: readonly GatewaySecurityKey[];
  /** Alternative to `trustedKeys`: publisher keys come from a root-signed bundle. */
  readonly trustBundle?: {
    readonly url: string;
    readonly rootKeys: readonly GatewaySecurityKey[];
  };
  /** Local underlay source assigned to newly enrolled gateways. */
  readonly defaultUnderlaySourceId?: string;
  /** Minimum seconds between refreshes (default 900). */
  readonly refreshIntervalSeconds?: number;
  readonly fetch?: GatewayFeedFetcher;
}

export interface GatewayFeedRefreshResult {
  readonly verified: number;
  readonly enrolled: number;
  readonly updated: number;
  /** Entries whose previous operator trust was reset because the signed identity changed. */
  readonly trustReset: number;
  readonly removed: number;
  readonly skippedNoUnderlay: number;
  readonly rejected: readonly { readonly gatewayId?: string; readonly reason: string }[];
}

const MAX_FEED_BYTES = 512 * 1024;
const DEFAULT_REFRESH_SECONDS = 900;

const defaultFetcher: GatewayFeedFetcher = (url) =>
  new Promise((resolve, reject) => {
    const attempt = (current: string, redirectsLeft: number): void => {
      let parsed: URL;
      try {
        parsed = new URL(current);
      } catch {
        reject(new Error(`gateway feed URL is invalid: ${current}`));
        return;
      }
      if (parsed.protocol !== 'https:') {
        reject(new Error(`gateway feed URL must use https: ${current}`));
        return;
      }
      const request = httpsGet(parsed, { timeout: 10_000 }, (response) => {
        const status = response.statusCode ?? 0;
        if (status >= 300 && status < 400 && response.headers.location) {
          response.resume();
          if (redirectsLeft <= 0) {
            reject(new Error('gateway feed redirected too many times'));
            return;
          }
          attempt(new URL(response.headers.location, parsed).toString(), redirectsLeft - 1);
          return;
        }
        if (status !== 200) {
          response.resume();
          reject(new Error(`gateway feed returned HTTP ${status}`));
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        response.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_FEED_BYTES) {
            request.destroy(new Error('gateway feed exceeds the 512 KiB limit'));
            return;
          }
          chunks.push(chunk);
        });
        response.once('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        response.once('error', reject);
      });
      request.once('timeout', () => request.destroy(new Error('gateway feed timed out')));
      request.once('error', reject);
    };
    attempt(url, 3);
  });

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requiredString(value: unknown, field: string, where: string): string {
  if (typeof value !== 'string' || !value.trim())
    throw new Error(`${where}: ${field} is required and must be a non-empty string`);
  return value.trim();
}

/** The offer bytes an artifact attestation binds: the core offer without attestations. */
export function gatewayOfferCore(offer: GatewayFeedOffer): GatewayFeedOfferCore {
  const { identityAttestation: _identity, artifactAttestation: _artifact, ...core } = offer;
  return core;
}

export function parseGatewayFeedDocument(raw: unknown): GatewayFeedOffer[] {
  if (!isRecord(raw)) throw new Error('gateway feed: top level must be an object');
  if (raw['schemaVersion'] !== 1) throw new Error('gateway feed: schemaVersion must be 1');
  const offersRaw = raw['offers'];
  if (!Array.isArray(offersRaw) || offersRaw.length > 64)
    throw new Error('gateway feed: offers must be an array of at most 64 entries');
  return offersRaw.map((entry, index) => {
    const where = `gateway feed offers[${index}]`;
    if (!isRecord(entry)) throw new Error(`${where}: must be an object`);
    const gatewayId = requiredString(entry['gatewayId'], 'gatewayId', where);
    if (!GATEWAY_ID_PATTERN.test(gatewayId))
      throw new Error(`${where}: gatewayId has an invalid shape`);
    const endpointHost = validateWireGuardEndpointHost(
      requiredString(entry['endpointHost'], 'endpointHost', where),
    );
    const endpointPort = entry['endpointPort'];
    if (
      typeof endpointPort !== 'number' ||
      !Number.isInteger(endpointPort) ||
      endpointPort < 1 ||
      endpointPort > 65_535
    )
      throw new Error(`${where}: endpointPort must be an integer between 1 and 65535`);
    const peerPublicKey = requiredString(entry['peerPublicKey'], 'peerPublicKey', where);
    if (!WIREGUARD_KEY_PATTERN.test(peerPublicKey))
      throw new Error(`${where}: peerPublicKey must be a valid WireGuard public key`);
    const interfaceName = requiredString(entry['interfaceName'], 'interfaceName', where);
    if (!INTERFACE_NAME_PATTERN.test(interfaceName))
      throw new Error(
        `${where}: interfaceName must be a Linux interface name of at most 15 characters`,
      );
    const addressCidr = validateWireGuardCidr(
      requiredString(entry['addressCidr'], 'addressCidr', where),
      `${where}.addressCidr`,
    );
    const allowedRaw = entry['allowedIPs'];
    if (!Array.isArray(allowedRaw) || allowedRaw.length === 0 || allowedRaw.length > 64)
      throw new Error(`${where}: allowedIPs must contain between 1 and 64 CIDR entries`);
    const allowedIPs = allowedRaw.map((value, i) => {
      if (typeof value !== 'string') throw new Error(`${where}: allowedIPs[${i}] must be a string`);
      return validateWireGuardCidr(value.trim(), `${where}.allowedIPs[${i}]`);
    });
    if (allowedIPs.includes('0.0.0.0/0') || allowedIPs.includes('::/0'))
      throw new Error(`${where}: default-route AllowedIPs are not supported (split tunnel only)`);
    if (typeof entry['enabled'] !== 'boolean')
      throw new Error(`${where}: enabled is required and must be true or false (owner consent)`);
    const credentialRef =
      entry['credentialRef'] === undefined
        ? undefined
        : requiredString(entry['credentialRef'], 'credentialRef', where);
    if (credentialRef !== undefined && !CREDENTIAL_REFERENCE_PATTERN.test(credentialRef))
      throw new Error(`${where}: credentialRef must be a simple systemd credential name`);
    let keepaliveSeconds: number | undefined;
    if (entry['keepaliveSeconds'] !== undefined) {
      const keepalive = entry['keepaliveSeconds'];
      if (
        typeof keepalive !== 'number' ||
        !Number.isInteger(keepalive) ||
        keepalive < 0 ||
        keepalive > 65_535
      )
        throw new Error(`${where}: keepaliveSeconds must be an integer between 0 and 65535`);
      keepaliveSeconds = keepalive;
    }
    if (!isRecord(entry['identityAttestation']) || !isRecord(entry['artifactAttestation']))
      throw new Error(`${where}: identityAttestation and artifactAttestation are required`);
    return {
      gatewayId,
      ownerId: requiredString(entry['ownerId'], 'ownerId', where),
      endpointHost,
      endpointPort,
      peerPublicKey,
      ...(credentialRef !== undefined ? { credentialRef } : {}),
      interfaceName,
      addressCidr,
      allowedIPs,
      ...(keepaliveSeconds !== undefined ? { keepaliveSeconds } : {}),
      enabled: entry['enabled'],
      ...(typeof entry['providerId'] === 'string' && entry['providerId'].trim()
        ? { providerId: entry['providerId'].trim() }
        : {}),
      ...(typeof entry['region'] === 'string' && entry['region'].trim()
        ? { region: entry['region'].trim() }
        : {}),
      identityAttestation: entry['identityAttestation'] as unknown as GatewayIdentityAttestation,
      artifactAttestation: entry['artifactAttestation'] as unknown as GatewayArtifactAttestation,
    };
  });
}

/**
 * Parses `keyId=base64-der-spki,...` into verifier keys. DER is converted to the PEM
 * form the canonical verifier consumes. Throws on malformed entries (fail closed).
 */
export function parseGatewayFeedTrustedKeys(value: string): GatewaySecurityKey[] {
  const keys: GatewaySecurityKey[] = [];
  for (const part of value.split(',')) {
    const entry = part.trim();
    if (!entry) continue;
    const eq = entry.indexOf('=');
    if (eq <= 0)
      throw new Error(`gateway feed trusted key '${entry}' must have the form keyId=base64-der`);
    const keyId = entry.slice(0, eq).trim();
    const der = entry.slice(eq + 1).trim();
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(der) || der.length % 4 !== 0)
      throw new Error(`gateway feed trusted key '${keyId}' is not valid base64 DER`);
    const lines = der.match(/.{1,64}/g) ?? [];
    const publicKey = `-----BEGIN PUBLIC KEY-----\n${lines.join('\n')}\n-----END PUBLIC KEY-----\n`;
    try {
      createPublicKey(publicKey);
    } catch {
      throw new Error(`gateway feed trusted key '${keyId}' is not a valid Ed25519 public key`);
    }
    keys.push({ keyId, algorithm: 'ed25519', publicKey });
  }
  return keys;
}

function metadataForOffer(offer: GatewayFeedOffer): GatewayMetadata {
  const now = new Date().toISOString();
  return {
    id: offer.gatewayId,
    name: offer.gatewayId,
    endpoint: {
      host: offer.endpointHost,
      port: offer.endpointPort,
      family: offer.endpointHost.includes(':') ? 'ipv6' : 'ipv4',
    },
    ownership: { ownerId: offer.ownerId, managedBy: 'provider' },
    capabilities: {
      tunnelProtocols: ['wireguard'],
      addressFamilies: [offer.endpointHost.includes(':') ? 'ipv6' : 'ipv4'],
      transports: ['udp'],
      features: ['health-check'],
    },
    ...((offer.providerId ?? offer.ownerId)
      ? { providerId: offer.providerId ?? offer.ownerId }
      : {}),
    lifecycle: 'active',
    trust: 'pending',
    tags: ['feed'],
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * Ingests a signed gateway feed into the host enrollment file. One instance per
 * enrollment file; `maybeRefresh` is the fire-and-forget periodic trigger the
 * enrollment source calls on each read cycle (interval-guarded).
 */
export class LinuxGatewayFeedIngester {
  private lastSuccessAtMs: number | undefined;
  private inFlight: Promise<void> | undefined;
  private error: string | undefined;

  constructor(
    readonly enrollmentPath: string,
    private readonly config: GatewayFeedConfig,
    private readonly deps: {
      readonly now?: () => Date;
      readonly resolveDefaultUnderlaySourceId?: () => Promise<string | undefined>;
    } = {},
  ) {}

  lastError(): string | undefined {
    return this.error;
  }

  /** Fire-and-forget refresh when due; never throws to the enrollment read path. */
  maybeRefresh(): void {
    const intervalMs =
      Math.max(60, this.config.refreshIntervalSeconds ?? DEFAULT_REFRESH_SECONDS) * 1000;
    const nowMs = (this.deps.now ?? (() => new Date()))().getTime();
    if (this.lastSuccessAtMs !== undefined && nowMs - this.lastSuccessAtMs < intervalMs) return;
    if (this.inFlight) return;
    this.inFlight = this.refresh()
      .then(() => {
        this.lastSuccessAtMs = (this.deps.now ?? (() => new Date()))().getTime();
        this.error = undefined;
      })
      .catch((error: unknown) => {
        this.error = error instanceof Error ? error.message : String(error);
      })
      .finally(() => {
        this.inFlight = undefined;
      });
  }

  private statePath(): string {
    return `${this.enrollmentPath}.feed-state.json`;
  }

  private readPreviousFeedIds(): string[] {
    try {
      const parsed = JSON.parse(readFileSync(this.statePath(), 'utf8')) as {
        gatewayIds?: unknown;
      };
      return Array.isArray(parsed.gatewayIds)
        ? parsed.gatewayIds.filter((id): id is string => typeof id === 'string')
        : [];
    } catch {
      return [];
    }
  }

  private async publisherKeys(fetch: GatewayFeedFetcher): Promise<readonly GatewaySecurityKey[]> {
    const { trustedKeys, trustBundle } = this.config;
    if ((trustedKeys === undefined) === (trustBundle === undefined))
      throw new Error('gateway feed needs exactly one of trustedKeys or trustBundle');
    if (!trustBundle) return trustedKeys ?? [];
    return acceptGatewayTrustBundle(
      await fetch(trustBundle.url),
      trustBundle.rootKeys,
      `${this.enrollmentPath}.trust-state.json`,
      (this.deps.now ?? (() => new Date()))(),
    );
  }

  async refresh(): Promise<GatewayFeedRefreshResult> {
    const fetchFeed = this.config.fetch ?? defaultFetcher;
    const publisherKeys = await this.publisherKeys(fetchFeed);
    const content = await fetchFeed(this.config.url);
    let document: unknown;
    try {
      document = JSON.parse(content) as unknown;
    } catch (error) {
      throw new Error('gateway feed is not valid JSON', { cause: error });
    }
    const offers = parseGatewayFeedDocument(document);
    const now = this.deps.now ?? (() => new Date());
    const verifier = new GatewaySecurityVerifier(publisherKeys, {
      requireArtifactAttestation: true,
      maxAttestationAgeMs: 31 * 24 * 60 * 60 * 1000,
    });

    const rejected: { gatewayId?: string; reason: string }[] = [];
    const verified: GatewayFeedOffer[] = [];
    for (const offer of offers) {
      try {
        const core = gatewayOfferCore(offer);
        const bytes = new TextEncoder().encode(canonicalSecurityPayload(core));
        if (sha256Hex(bytes) !== offer.artifactAttestation.payload.digestSha256)
          throw new Error('artifact digest does not match the offer bytes');
        verifier.assess(
          metadataForOffer(offer),
          offer.identityAttestation,
          {
            attestation: offer.artifactAttestation,
            bytes,
          },
          now(),
        );
        verified.push(offer);
      } catch (error) {
        rejected.push({
          gatewayId: offer.gatewayId,
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    }

    const existing: LinuxGatewayEnrollment = existsSync(this.enrollmentPath)
      ? parseLinuxGatewayEnrollment(
          JSON.parse(readFileSync(this.enrollmentPath, 'utf8')) as unknown,
        )
      : { gateways: [] };
    const byId = new Map(existing.gateways.map((gateway) => [gateway.gatewayId, gateway]));
    let defaultUnderlaySourceId = this.config.defaultUnderlaySourceId;
    if (
      defaultUnderlaySourceId === undefined &&
      verified.some((offer) => !byId.has(offer.gatewayId))
    ) {
      try {
        defaultUnderlaySourceId = await this.deps.resolveDefaultUnderlaySourceId?.();
      } catch {
        // Underlay discovery is best-effort and read-only. Without a proven interface, do not
        // enroll a new gateway with a guessed source; continue reconciling existing entries.
        defaultUnderlaySourceId = undefined;
      }
    }
    let enrolled = 0;
    let updated = 0;
    let trustReset = 0;
    let skippedNoUnderlay = 0;
    for (const offer of verified) {
      const current = byId.get(offer.gatewayId);
      const base: Omit<LinuxEnrolledGateway, 'trusted' | 'underlaySourceId' | 'credentialRef'> = {
        gatewayId: offer.gatewayId,
        ownerId: offer.ownerId,
        endpointHost: offer.endpointHost,
        endpointPort: offer.endpointPort,
        peerPublicKey: offer.peerPublicKey,
        interfaceName: offer.interfaceName,
        addressCidr: offer.addressCidr,
        allowedIPs: offer.allowedIPs,
        keepaliveSeconds: offer.keepaliveSeconds ?? 25,
        enabled: offer.enabled,
        ...(offer.providerId !== undefined ? { providerId: offer.providerId } : {}),
        ...(offer.region !== undefined ? { region: offer.region } : {}),
      };
      if (current) {
        // Operator-owned fields (underlay, credential) survive refreshes. Trust is
        // preserved ONLY while the signed identity is unchanged: endpoint, peer key,
        // owner/provider, interface, address or allowed destinations changing hands
        // voids the previous approval — the entry returns to untrusted and the
        // operator must explicitly re-approve the new identity.
        const identityChanged =
          current.endpointHost !== offer.endpointHost ||
          current.endpointPort !== offer.endpointPort ||
          current.peerPublicKey !== offer.peerPublicKey ||
          current.ownerId !== offer.ownerId ||
          (current.providerId ?? current.ownerId) !== (offer.providerId ?? offer.ownerId) ||
          current.interfaceName !== offer.interfaceName ||
          current.addressCidr !== offer.addressCidr ||
          [...current.allowedIPs].sort().join('\n') !== [...offer.allowedIPs].sort().join('\n');
        const trusted = identityChanged ? false : current.trusted;
        if (identityChanged && current.trusted) trustReset += 1;
        byId.set(offer.gatewayId, {
          ...base,
          credentialRef: current.credentialRef,
          underlaySourceId: current.underlaySourceId,
          trusted,
        });
        updated += 1;
      } else if (defaultUnderlaySourceId) {
        byId.set(offer.gatewayId, {
          ...base,
          credentialRef: offer.credentialRef ?? 'irp-wireguard-key',
          underlaySourceId: defaultUnderlaySourceId,
          trusted: false,
        });
        enrolled += 1;
      } else {
        skippedNoUnderlay += 1;
      }
    }

    // Revocation: previously feed-enrolled gateways that are not verified in this
    // feed — delisted, expired, or now failing verification — are removed. A fetch
    // failure never reaches here (refresh throws first), so transient network
    // errors cannot destroy valid enrollment.
    const verifiedIds = new Set(verified.map((offer) => offer.gatewayId));
    const previousIds = this.readPreviousFeedIds();
    let removed = 0;
    for (const gatewayId of previousIds) {
      if (!verifiedIds.has(gatewayId) && byId.delete(gatewayId)) removed += 1;
    }

    const merged: LinuxGatewayEnrollment = { gateways: [...byId.values()] };
    const mergedDocument = { schemaVersion: 1, gateways: merged.gateways };
    if (merged.gateways.length === 0) {
      // Full revocation: remove the enrollment file rather than writing an empty
      // one the strict reader would reject. The source then reports no gateways.
      try {
        unlinkSync(this.enrollmentPath);
      } catch {
        // Already absent — revocation is still recorded in the sidecar below.
      }
    } else {
      // Fail closed: never write an enrollment the daemon would reject.
      parseLinuxGatewayEnrollment(JSON.parse(JSON.stringify(mergedDocument)) as unknown);
      const mergedJson = `${JSON.stringify(mergedDocument, null, 2)}\n`;
      const currentJson = existsSync(this.enrollmentPath)
        ? readFileSync(this.enrollmentPath, 'utf8')
        : '';
      if (mergedJson !== currentJson) {
        const tmp = `${this.enrollmentPath}.tmp-${process.pid}`;
        const fd = openSync(tmp, 'w', 0o640);
        try {
          writeSync(fd, mergedJson);
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
        renameSync(tmp, this.enrollmentPath);
      }
    }
    // Sidecar last: a crash before this write leaves the previous generation's id
    // set, which the next refresh reconciles idempotently (removals of already-
    // removed ids are no-ops). The residual window — crash between the enrollment
    // rename and this write, followed immediately by delisting the newest entry —
    // can leave that entry enrolled until manual removal; documented limitation.
    writeFileSync(this.statePath(), `${JSON.stringify({ gatewayIds: [...verifiedIds] })}\n`, {
      mode: 0o640,
    });

    return {
      verified: verified.length,
      enrolled,
      updated,
      trustReset,
      removed,
      skippedNoUnderlay,
      rejected,
    };
  }
}
