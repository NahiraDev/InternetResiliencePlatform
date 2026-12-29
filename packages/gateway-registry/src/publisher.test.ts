import { generateKeyPairSync, createPublicKey } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { GatewayMetadata } from './index.js';
import {
  GatewaySecurityVerifier,
  canonicalSecurityPayload,
  sha256Hex,
  type GatewaySecurityKey,
  type GatewaySecurityPolicy,
} from './security.js';
import {
  DEFAULT_GATEWAY_OFFER_VALIDITY_MS,
  buildGatewayFeedDocument,
  gatewayOfferPublisherPublicKey,
  gatewaySignedOfferCore,
  normalizeGatewayOfferCore,
  revokeGatewayOfferConsent,
  signGatewayOffer,
  type GatewayOfferCore,
  type GatewayOfferPublisherKey,
  type SignedGatewayOffer,
} from './publisher.js';

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const publisher: GatewayOfferPublisherKey = {
  keyId: 'publisher-1',
  privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
};
const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
const publisherKey: GatewaySecurityKey = {
  keyId: 'publisher-1',
  algorithm: 'ed25519',
  publicKey: publicKeyPem,
};

const core = (overrides: Partial<GatewayOfferCore> = {}): GatewayOfferCore => ({
  gatewayId: 'gw-community-1',
  ownerId: 'community-owner-1',
  endpointHost: '198.51.100.10',
  endpointPort: 51820,
  peerPublicKey: `${'A'.repeat(43)}=`,
  credentialRef: 'irp-wireguard-key',
  interfaceName: 'irpwg0',
  addressCidr: '10.90.0.2/32',
  allowedIPs: ['198.51.100.200/32'],
  keepaliveSeconds: 25,
  enabled: true,
  providerId: 'community-owner-1',
  region: 'test-region',
  ...overrides,
});

const metadataFor = (offer: GatewayOfferCore): GatewayMetadata => {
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
    providerId: offer.providerId ?? offer.ownerId,
    lifecycle: 'active',
    trust: 'pending',
    tags: ['feed'],
    createdAt: now,
    updatedAt: now,
  };
};

const verifier = (policy: Partial<GatewaySecurityPolicy> = {}) =>
  new GatewaySecurityVerifier([publisherKey], {
    requireArtifactAttestation: true,
    // Mirrors the Linux client feed ingester's policy.
    maxAttestationAgeMs: 31 * 24 * 60 * 60 * 1000,
    ...policy,
  });

const assess = (offer: SignedGatewayOffer, now = new Date()) => {
  const bytes = new TextEncoder().encode(
    canonicalSecurityPayload(gatewaySignedOfferCore(offer)),
  );
  return verifier().assess(metadataFor(offer), offer.identityAttestation, {
    attestation: offer.artifactAttestation,
    bytes,
  }, now);
};

describe('signGatewayOffer', () => {
  it('produces an offer the canonical verifier accepts under the publisher key', () => {
    const signed = signGatewayOffer(core(), publisher);
    const assessment = assess(signed);
    expect(assessment.identityVerified).toBe(true);
    expect(assessment.artifactVerified).toBe(true);
    expect(assessment.identityKeyId).toBe('publisher-1');
    expect(signed.identityAttestation.payload.providerId).toBe('community-owner-1');
    expect(signed.identityAttestation.payload.algorithm).toBe('ed25519');
    expect(signed.artifactAttestation.payload.artifactId).toBe('gateway-offer');
    expect(signed.artifactAttestation.payload.version).toBe('1');
    expect(signed.artifactAttestation.payload.digestSha256).toMatch(/^[a-f0-9]{64}$/);
    // Nonces are fresh and distinct per attestation and per signing.
    const again = signGatewayOffer(core(), publisher);
    expect(again.identityAttestation.payload.nonce).not.toBe(
      signed.identityAttestation.payload.nonce,
    );
    expect(signed.identityAttestation.payload.nonce).not.toBe(
      signed.artifactAttestation.payload.nonce,
    );
  });

  it('binds the artifact digest to the canonical core bytes', () => {
    const signed = signGatewayOffer(core(), publisher);
    const tampered: SignedGatewayOffer = {
      ...signed,
      endpointHost: '203.0.113.9',
    };
    expect(() => assess(tampered)).toThrow(/digest/);
    // The digest equals the SHA-256 of the canonical normalized core bytes.
    const expected = sha256Hex(
      new TextEncoder().encode(canonicalSecurityPayload(core())),
    );
    expect(signed.artifactAttestation.payload.digestSha256).toBe(expected);
  });

  it('rejects offers presented under a different or malformed publisher key', () => {
    const { privateKey: other } = generateKeyPairSync('ed25519');
    const foreign: GatewayOfferPublisherKey = {
      keyId: 'publisher-1',
      privateKey: other.export({ type: 'pkcs8', format: 'pem' }).toString(),
    };
    const signed = signGatewayOffer(core(), foreign);
    expect(() => assess(signed)).toThrow(/signature verification failed/);
    expect(() => signGatewayOffer(core(), { ...publisher, keyId: 'bad key id' })).toThrow(
      /keyId has an invalid shape/,
    );
    expect(() => signGatewayOffer(core(), { ...publisher, privateKey: 'not-a-key' })).toThrow(
      /not a valid private key/,
    );
  });

  it('rejects non-Ed25519 publisher keys', () => {
    const { privateKey: curve25519 } = generateKeyPairSync('x25519');
    expect(() =>
      signGatewayOffer(core(), {
        keyId: 'publisher-1',
        privateKey: curve25519.export({ type: 'pkcs8', format: 'pem' }).toString(),
      }),
    ).toThrow(/not Ed25519/);
  });

  it('enforces the attestation window the client policy applies', () => {
    const now = Date.now();
    const stale = signGatewayOffer(core(), publisher, {
      issuedAt: new Date(now - 32 * 24 * 60 * 60 * 1000).toISOString(),
      expiresAt: new Date(now + 24 * 60 * 60 * 1000).toISOString(),
    });
    expect(() => assess(stale, new Date(now))).toThrow(/too old/);
    const fresh = signGatewayOffer(core(), publisher, {
      issuedAt: new Date(now - 30 * 24 * 60 * 60 * 1000).toISOString(),
      expiresAt: new Date(now + 24 * 60 * 60 * 1000).toISOString(),
    });
    expect(assess(fresh, new Date(now)).identityVerified).toBe(true);
    expect(() =>
      signGatewayOffer(core(), publisher, {
        issuedAt: new Date(now).toISOString(),
        expiresAt: new Date(now - 1000).toISOString(),
      }),
    ).toThrow(/expiresAt must be after issuedAt/);
  });

  it('defaults the validity window inside the client age limit', () => {
    const signed = signGatewayOffer(core(), publisher);
    const issued = Date.parse(signed.identityAttestation.payload.issuedAt);
    const expires = Date.parse(signed.identityAttestation.payload.expiresAt);
    expect(expires - issued).toBe(DEFAULT_GATEWAY_OFFER_VALIDITY_MS);
    expect(DEFAULT_GATEWAY_OFFER_VALIDITY_MS).toBeLessThan(31 * 24 * 60 * 60 * 1000);
  });

  it('normalizes the core to exactly the field set the client parser reproduces', () => {
    const messy = {
      ...core(),
      endpointHost: '  198.51.100.10  ',
      gatewayId: ' gw-community-1 ',
      allowedIPs: [' 198.51.100.200/32 '],
      providerId: '',
      unknownField: 'dropped',
      anotherUnknown: { nested: true },
    };
    const normalized = normalizeGatewayOfferCore(messy);
    expect(normalized).not.toHaveProperty('unknownField');
    expect(normalized).not.toHaveProperty('anotherUnknown');
    expect(normalized).not.toHaveProperty('providerId');
    expect(normalized.endpointHost).toBe('198.51.100.10');
    expect(normalized.gatewayId).toBe('gw-community-1');
    expect(normalized.allowedIPs).toEqual(['198.51.100.200/32']);
    // The signed digest binds the normalized bytes the client will recompute.
    const signed = signGatewayOffer(messy as unknown as GatewayOfferCore, publisher);
    const bytes = new TextEncoder().encode(canonicalSecurityPayload(normalized));
    expect(signed.artifactAttestation.payload.digestSha256).toBe(sha256Hex(bytes));
    expect(assess(signed).identityVerified).toBe(true);
  });

  it('fails closed on invalid offer cores', () => {
    const invalid: readonly [string, Record<string, unknown>][] = [
      ['missing gatewayId', { ...core(), gatewayId: undefined }],
      ['non-boolean enabled', { ...core(), enabled: 'yes' }],
      ['port out of range', { ...core(), endpointPort: 70_000 }],
      ['default route allowedIP', { ...core(), allowedIPs: ['0.0.0.0/0'] }],
      ['empty allowedIPs', { ...core(), allowedIPs: [] }],
      ['non-string allowedIP entry', { ...core(), allowedIPs: [42] }],
      ['missing enabled', { ...core(), enabled: undefined }],
      ['non-numeric keepalive', { ...core(), keepaliveSeconds: 'x' }],
    ];
    for (const [label, value] of invalid) {
      expect(() => normalizeGatewayOfferCore(value), label).toThrow(/gateway offer publisher/);
    }
    expect(() => normalizeGatewayOfferCore('nope')).toThrow(/must be an object/);
    expect(() => normalizeGatewayOfferCore(null)).toThrow(/must be an object/);
  });
});

describe('revokeGatewayOfferConsent', () => {
  it('re-signs the offer with enabled:false and a fresh verifiable attestation', () => {
    const signed = signGatewayOffer(core(), publisher);
    const revoked = revokeGatewayOfferConsent(signed, publisher);
    expect(revoked.enabled).toBe(false);
    expect(revoked.gatewayId).toBe(signed.gatewayId);
    expect(revoked.identityAttestation.payload.nonce).not.toBe(
      signed.identityAttestation.payload.nonce,
    );
    expect(assess(revoked).identityVerified).toBe(true);
    // The digest binds the consent-withdrawn core, not the original.
    const revokedBytes = new TextEncoder().encode(
      canonicalSecurityPayload(gatewaySignedOfferCore(revoked)),
    );
    expect(revoked.artifactAttestation.payload.digestSha256).toBe(sha256Hex(revokedBytes));
    expect(revoked.artifactAttestation.payload.digestSha256).not.toBe(
      signed.artifactAttestation.payload.digestSha256,
    );
  });

  it('fails closed on an unsigned offer', () => {
    expect(() =>
      revokeGatewayOfferConsent(core() as unknown as SignedGatewayOffer, publisher),
    ).toThrow(/not a signed gateway offer/);
  });
});

describe('buildGatewayFeedDocument', () => {
  it('assembles a schemaVersion-1 document from signed offers', () => {
    const first = signGatewayOffer(core(), publisher);
    const second = signGatewayOffer(core({ gatewayId: 'gw-community-2' }), publisher);
    const document = buildGatewayFeedDocument([first, second]);
    expect(document.schemaVersion).toBe(1);
    expect(document.offers).toHaveLength(2);
    expect(document.offers[0]).toHaveProperty('identityAttestation');
    expect(document.offers[0]).toHaveProperty('artifactAttestation');
    expect(buildGatewayFeedDocument([])).toEqual({ schemaVersion: 1, offers: [] });
  });

  it('rejects unsigned, over-capacity and edited entries', () => {
    const signed = signGatewayOffer(core(), publisher);
    const unsigned = core() as unknown as SignedGatewayOffer;
    expect(() => buildGatewayFeedDocument([unsigned])).toThrow(/sign the offer first/);
    const many = Array.from({ length: 65 }, (_, index) =>
      signGatewayOffer(core({ gatewayId: `gw-community-${index}` }), publisher),
    );
    expect(() => buildGatewayFeedDocument(many)).toThrow(/at most 64 offers/);
    const edited = { ...signed, endpointHost: '203.0.113.9' } as SignedGatewayOffer;
    expect(() => buildGatewayFeedDocument([edited])).toThrow(/digest does not bind/);
  });
});

describe('gatewayOfferPublisherPublicKey', () => {
  it('exports the pin form clients consume and the key verifies with it', () => {
    const exported = gatewayOfferPublisherPublicKey(publisher);
    expect(exported.keyId).toBe('publisher-1');
    expect(exported.algorithm).toBe('ed25519');
    const der = Buffer.from(exported.publicKey, 'base64');
    expect(sha256Hex(der)).toMatch(/^[a-f0-9]{64}$/);
    const fromDer = createPublicKey({ key: der, format: 'der', type: 'spki' });
    expect(fromDer.export({ type: 'spki', format: 'pem' }).toString()).toBe(publicKeyPem);
  });

  it('fails closed on an invalid key', () => {
    expect(() =>
      gatewayOfferPublisherPublicKey({ ...publisher, privateKey: 'garbage' }),
    ).toThrow(/not a valid private key/);
  });
});