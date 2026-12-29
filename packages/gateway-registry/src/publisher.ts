/**
 * Publisher-side signing for community-gateway feed offers.
 *
 * A gateway owner (publisher) signs an offer with an Ed25519 publisher key so that
 * IRP clients can verify, without any out-of-band channel, that the offer really
 * comes from the pinned publisher and that its bytes were not altered in transit.
 * This module produces exactly the documents {@code @irp/linux-client}'s
 * `LinuxGatewayFeedIngester` consumes:
 *
 * - the core offer (enrollment fields minus client-local `underlaySourceId`/`trusted`),
 * - an identity attestation binding the gateway id, provider and publisher key,
 * - an artifact attestation whose digest binds the canonical core-offer bytes, so an
 *   intermediary cannot swap an endpoint or public key without invalidating the
 *   publisher's signature.
 *
 * Signing normalizes the core to exactly the field set the client's fail-closed
 * feed parser reproduces (same trims, same optional-field rules), because the
 * artifact digest binds the canonical *parsed* core bytes. Unknown fields are
 * dropped rather than signed: a typo in a field name must fail closed at the
 * client, never silently alter the signed bytes.
 *
 * This module is the publisher tool; it never enrolls anything on a client and
 * never grants trust. Client-side verification (signatures, trust bundles, owner
 * consent, operator trust) remains the sole authority for enrollment.
 */

import {
  KeyObject,
  createPrivateKey,
  createPublicKey,
  randomUUID,
  sign,
} from 'node:crypto';
import {
  canonicalSecurityPayload,
  sha256Hex,
  type GatewayArtifactAttestation,
  type GatewayArtifactAttestationPayload,
  type GatewayIdentityAttestation,
  type GatewayIdentityAttestationPayload,
} from './security.js';

/** The core offer fields a publisher signs (client-local fields are never signed). */
export interface GatewayOfferCore {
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

/** A core offer plus the two Ed25519 attestations a client verifier consumes. */
export interface SignedGatewayOffer extends GatewayOfferCore {
  readonly identityAttestation: GatewayIdentityAttestation;
  readonly artifactAttestation: GatewayArtifactAttestation;
}

export interface GatewayOfferPublisherKey {
  /** Key id clients pin (directly or through a publisher trust bundle). */
  readonly keyId: string;
  /** Ed25519 private key: PEM string, DER/PKCS#8 buffer, or KeyObject. */
  readonly privateKey: string | Buffer | KeyObject;
}

export interface GatewayOfferSignOptions {
  /** ISO timestamp; defaults to now. Clients reject attestations older than their policy window. */
  readonly issuedAt?: string;
  /** ISO timestamp; defaults to `issuedAt` + {@link DEFAULT_GATEWAY_OFFER_VALIDITY_MS}. */
  readonly expiresAt?: string;
  /** Artifact identifier; defaults to `gateway-offer`. */
  readonly artifactId?: string;
  /** Artifact version; defaults to `1`. */
  readonly version?: string;
}

/**
 * Default attestation validity. Client feed ingestion rejects attestations older
 * than 31 days regardless of `expiresAt`, so publishers must re-sign at least
 * that often; the default stays inside that window.
 */
export const DEFAULT_GATEWAY_OFFER_VALIDITY_MS = 30 * 24 * 60 * 60 * 1000;

/** Mirrors the client feed parser's cap on offers per document. */
export const MAX_GATEWAY_FEED_OFFERS = 64;

export const DEFAULT_GATEWAY_OFFER_ARTIFACT_ID = 'gateway-offer';
export const DEFAULT_GATEWAY_OFFER_ARTIFACT_VERSION = '1';

const KEY_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const DEFAULT_ROUTE_ENTRIES: readonly string[] = ['0.0.0.0/0', '::/0'];

function fail(reason: string): never {
  throw new Error(`gateway offer publisher: ${reason}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requiredString(value: unknown, field: string, where: string): string {
  if (typeof value !== 'string' || !value.trim())
    fail(`${where}: ${field} is required and must be a non-empty string`);
  return (value as string).trim();
}

function optionalString(value: unknown, field: string, where: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') fail(`${where}: ${field} must be a string when present`);
  const trimmed = (value as string).trim();
  return trimmed ? trimmed : undefined;
}

function integerInRange(
  value: unknown,
  field: string,
  where: string,
  min: number,
  max: number,
): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max)
    fail(`${where}: ${field} must be an integer between ${min} and ${max}`);
  return value as number;
}

function isoTimestamp(value: string, field: string): number {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) fail(`${field} must be a valid ISO timestamp`);
  return parsed;
}

/**
 * Validates and normalizes an offer core to exactly the shape the client's
 * fail-closed parser reproduces, so the artifact digest binds bytes the client
 * will recompute identically. Unknown fields are dropped (the client ignores
 * them, and signing them would break digest agreement).
 */
export function normalizeGatewayOfferCore(value: unknown): GatewayOfferCore {
  if (!isRecord(value)) fail('offer core must be an object');
  const where = 'gateway offer core';
  const gatewayId = requiredString(value['gatewayId'], 'gatewayId', where);
  const ownerId = requiredString(value['ownerId'], 'ownerId', where);
  const endpointHost = requiredString(value['endpointHost'], 'endpointHost', where);
  const endpointPort = integerInRange(value['endpointPort'], 'endpointPort', where, 1, 65_535);
  const peerPublicKey = requiredString(value['peerPublicKey'], 'peerPublicKey', where);
  const credentialRef =
    value['credentialRef'] === undefined
      ? undefined
      : requiredString(value['credentialRef'], 'credentialRef', where);
  const interfaceName = requiredString(value['interfaceName'], 'interfaceName', where);
  const addressCidr = requiredString(value['addressCidr'], 'addressCidr', where);
  const allowedRaw = value['allowedIPs'];
  if (!Array.isArray(allowedRaw) || allowedRaw.length === 0 || allowedRaw.length > 64)
    fail(`${where}: allowedIPs must contain between 1 and 64 CIDR entries`);
  const allowedIPs = allowedRaw.map((entry, index) => {
    if (typeof entry !== 'string') fail(`${where}: allowedIPs[${index}] must be a string`);
    const trimmed = (entry as string).trim();
    if (!trimmed) fail(`${where}: allowedIPs[${index}] must be a non-empty string`);
    if (DEFAULT_ROUTE_ENTRIES.includes(trimmed))
      fail(`${where}: default-route allowedIPs are not supported (split tunnel only)`);
    return trimmed;
  });
  const keepaliveSeconds =
    value['keepaliveSeconds'] === undefined
      ? undefined
      : integerInRange(value['keepaliveSeconds'], 'keepaliveSeconds', where, 0, 65_535);
  if (typeof value['enabled'] !== 'boolean')
    fail(`${where}: enabled is required and must be true or false (owner consent)`);
  const providerId = optionalString(value['providerId'], 'providerId', where);
  const region = optionalString(value['region'], 'region', where);
  return {
    gatewayId,
    ownerId,
    endpointHost,
    endpointPort,
    peerPublicKey,
    ...(credentialRef !== undefined ? { credentialRef } : {}),
    interfaceName,
    addressCidr,
    allowedIPs,
    ...(keepaliveSeconds !== undefined ? { keepaliveSeconds } : {}),
    enabled: value['enabled'] as boolean,
    ...(providerId !== undefined ? { providerId } : {}),
    ...(region !== undefined ? { region } : {}),
  };
}

function toPrivateKey(publisher: GatewayOfferPublisherKey): KeyObject {
  if (!KEY_ID_PATTERN.test(publisher.keyId)) fail('keyId has an invalid shape');
  const material = publisher.privateKey;
  let key: KeyObject;
  try {
    key =
      material instanceof KeyObject
        ? material
        : createPrivateKey(material as string | Buffer);
  } catch {
    return fail(`publisher key ${publisher.keyId} is not a valid private key`);
  }
  if (key.asymmetricKeyType !== 'ed25519') fail(`publisher key ${publisher.keyId} is not Ed25519`);
  return key;
}

function signPayload(payload: unknown, privateKey: KeyObject): string {
  return sign(null, Buffer.from(canonicalSecurityPayload(payload)), privateKey).toString('base64');
}

/**
 * Signs a normalized offer core into a feed-ready {@link SignedGatewayOffer}:
 * identity and artifact attestations under the same publisher key, artifact
 * digest binding the canonical core bytes, fresh nonces per attestation.
 */
export function signGatewayOffer(
  coreInput: GatewayOfferCore,
  publisher: GatewayOfferPublisherKey,
  options: GatewayOfferSignOptions = {},
): SignedGatewayOffer {
  const core = normalizeGatewayOfferCore(coreInput);
  const privateKey = toPrivateKey(publisher);
  const issuedAt = options.issuedAt ?? new Date().toISOString();
  isoTimestamp(issuedAt, 'issuedAt');
  const expiresAt =
    options.expiresAt ??
    new Date(Date.parse(issuedAt) + DEFAULT_GATEWAY_OFFER_VALIDITY_MS).toISOString();
  isoTimestamp(expiresAt, 'expiresAt');
  if (Date.parse(expiresAt) <= Date.parse(issuedAt)) fail('expiresAt must be after issuedAt');
  const digestSha256 = sha256Hex(new TextEncoder().encode(canonicalSecurityPayload(core)));
  const identityPayload: GatewayIdentityAttestationPayload = {
    gatewayId: core.gatewayId,
    providerId: core.providerId ?? core.ownerId,
    keyId: publisher.keyId,
    algorithm: 'ed25519',
    issuedAt,
    expiresAt,
    nonce: randomUUID(),
  };
  const artifactPayload: GatewayArtifactAttestationPayload = {
    gatewayId: core.gatewayId,
    artifactId: options.artifactId ?? DEFAULT_GATEWAY_OFFER_ARTIFACT_ID,
    version: options.version ?? DEFAULT_GATEWAY_OFFER_ARTIFACT_VERSION,
    digestSha256,
    keyId: publisher.keyId,
    algorithm: 'ed25519',
    issuedAt,
    expiresAt,
    nonce: randomUUID(),
  };
  return {
    ...core,
    identityAttestation: {
      payload: identityPayload,
      signature: signPayload(identityPayload, privateKey),
    },
    artifactAttestation: {
      payload: artifactPayload,
      signature: signPayload(artifactPayload, privateKey),
    },
  };
}

/**
 * Strips the attestations from a signed offer and validates the remaining core,
 * yielding the core the offer was signed over.
 */
export function gatewaySignedOfferCore(offer: unknown): GatewayOfferCore {
  if (!isRecord(offer)) fail('signed offer must be an object');
  const { identityAttestation: _identity, artifactAttestation: _artifact, ...core } = offer;
  return normalizeGatewayOfferCore(core);
}

/**
 * Records the owner's consent withdrawal: re-signs the offer with `enabled: false`
 * under fresh nonces and the current window. Clients update the enrolled entry to
 * consent-withdrawn; removing the offer from the feed instead delists it outright.
 */
export function revokeGatewayOfferConsent(
  signed: SignedGatewayOffer,
  publisher: GatewayOfferPublisherKey,
  options: GatewayOfferSignOptions = {},
): SignedGatewayOffer {
  if (!isRecord(signed)) fail('signed offer must be an object');
  if (!isRecord(signed['identityAttestation']) || !isRecord(signed['artifactAttestation']))
    fail('offer is not a signed gateway offer');
  return signGatewayOffer(
    { ...gatewaySignedOfferCore(signed), enabled: false },
    publisher,
    options,
  );
}

/**
 * Assembles a feed document (`schemaVersion: 1`) from signed offers. Fails closed
 * on unsigned entries and on artifact digests that do not bind the offer's own
 * core bytes, so a hand-edited feed is rejected before publication.
 */
export function buildGatewayFeedDocument(offers: readonly SignedGatewayOffer[]): {
  schemaVersion: 1;
  offers: SignedGatewayOffer[];
} {
  if (!Array.isArray(offers)) fail('offers must be an array');
  if (offers.length > MAX_GATEWAY_FEED_OFFERS)
    fail(`a feed may contain at most ${MAX_GATEWAY_FEED_OFFERS} offers`);
  return {
    schemaVersion: 1,
    offers: offers.map((offer, index) => {
      const where = `feed offers[${index}]`;
      if (!isRecord(offer)) fail(`${where}: must be an object`);
      const identity = offer['identityAttestation'];
      const artifact = offer['artifactAttestation'];
      if (!isRecord(identity) || !isRecord(artifact))
        fail(`${where}: identityAttestation and artifactAttestation are required (sign the offer first)`);
      const artifactPayload = artifact['payload'];
      if (!isRecord(artifactPayload) || typeof artifactPayload['digestSha256'] !== 'string')
        fail(`${where}: artifactAttestation.payload.digestSha256 is required`);
      const core = normalizeGatewayOfferCore(gatewaySignedOfferCore(offer));
      const digestSha256 = sha256Hex(new TextEncoder().encode(canonicalSecurityPayload(core)));
      if (digestSha256 !== artifactPayload['digestSha256'])
        fail(`${where}: artifact digest does not bind the offer core bytes (offer was edited)`);
      return {
        ...core,
        identityAttestation: identity as unknown as GatewayIdentityAttestation,
        artifactAttestation: artifact as unknown as GatewayArtifactAttestation,
      };
    }),
  };
}

/**
 * Exports the publisher key's public half in the `keyId=base64-der-spki` form
 * clients pin (`IRP_GATEWAY_FEED_TRUSTED_KEYS`) or trust bundles list.
 */
export function gatewayOfferPublisherPublicKey(
  publisher: GatewayOfferPublisherKey,
): { keyId: string; algorithm: 'ed25519'; publicKey: string } {
  const privateKey = toPrivateKey(publisher);
  const publicKey = createPublicKey(privateKey);
  const der = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  return {
    keyId: publisher.keyId,
    algorithm: 'ed25519',
    publicKey: der.toString('base64'),
  };
}