import { describe, expect, it } from 'vitest';
import { generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  buildGatewayFeedDocument,
  canonicalSecurityPayload,
  revokeGatewayOfferConsent,
  sha256Hex,
  signGatewayOffer,
} from '@irp/gateway-registry';
import {
  LinuxGatewayFeedIngester,
  selectDefaultLinuxHostUnderlaySourceId,
  gatewayOfferCore,
  parseGatewayFeedTrustedKeys,
  type GatewayFeedOffer,
  type GatewayFeedOfferCore,
} from './linux-gateway-feed.js';
import { readLinuxGatewayEnrollmentFile } from './linux-gateway-enrollment.js';
import { readLinuxNetworkingEnvironment } from './linux-gateway-selection.js';

interface Publisher {
  readonly keyId: string;
  readonly privateKey: import('node:crypto').KeyObject;
  readonly publicKeyPem: string;
  readonly derBase64: string;
}

const makePublisher = (keyId = 'publisher-1'): Publisher => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    keyId,
    privateKey,
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    derBase64: (publicKey.export({ type: 'spki', format: 'der' }) as Buffer).toString('base64'),
  };
};

const signed = (payload: unknown, publisher: Publisher): string =>
  sign(null, Buffer.from(canonicalSecurityPayload(payload)), publisher.privateKey).toString(
    'base64',
  );

const offerCore = (overrides: Partial<GatewayFeedOfferCore> = {}): GatewayFeedOfferCore => ({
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

const signOffer = (
  core: GatewayFeedOfferCore,
  publisher: Publisher,
  window: { issuedAt?: string; expiresAt?: string } = {},
): GatewayFeedOffer => {
  const issuedAt = window.issuedAt ?? new Date(Date.now() - 1000).toISOString();
  const expiresAt = window.expiresAt ?? new Date(Date.now() + 86_400_000).toISOString();
  const identityPayload = {
    gatewayId: core.gatewayId,
    providerId: core.ownerId,
    keyId: publisher.keyId,
    algorithm: 'ed25519' as const,
    issuedAt,
    expiresAt,
    nonce: randomUUID(),
  };
  const digestSha256 = sha256Hex(new TextEncoder().encode(canonicalSecurityPayload(core)));
  const artifactPayload = {
    gatewayId: core.gatewayId,
    artifactId: 'gateway-offer',
    version: '1',
    digestSha256,
    keyId: publisher.keyId,
    algorithm: 'ed25519' as const,
    issuedAt,
    expiresAt,
    nonce: randomUUID(),
  };
  return {
    ...core,
    identityAttestation: {
      payload: identityPayload,
      signature: signed(identityPayload, publisher),
    },
    artifactAttestation: {
      payload: artifactPayload,
      signature: signed(artifactPayload, publisher),
    },
  };
};

const feedJson = (offers: GatewayFeedOffer[]): string =>
  JSON.stringify({ schemaVersion: 1, offers });

const tempEnrollmentPath = (): string =>
  join(mkdtempSync(join(tmpdir(), 'irp-feed-')), 'gateways.json');

const ingesterFor = (
  path: string,
  publisher: Publisher,
  fetch: (url: string) => Promise<string>,
  extra: {
    defaultUnderlaySourceId?: string;
    now?: () => Date;
    resolveDefaultUnderlaySourceId?: () => Promise<string | undefined>;
  } = {},
) =>
  new LinuxGatewayFeedIngester(
    path,
    {
      url: 'https://feed.example.test/gateways.json',
      trustedKeys: [
        { keyId: publisher.keyId, algorithm: 'ed25519', publicKey: publisher.publicKeyPem },
      ],
      fetch,
      ...(extra.defaultUnderlaySourceId
        ? { defaultUnderlaySourceId: extra.defaultUnderlaySourceId }
        : {}),
    },
    {
      ...(extra.now ? { now: extra.now } : {}),
      ...(extra.resolveDefaultUnderlaySourceId
        ? { resolveDefaultUnderlaySourceId: extra.resolveDefaultUnderlaySourceId }
        : {}),
    },
  );

  it('selects the lowest-metric active host default route and excludes managed VPN routes', () => {
    const result = selectDefaultLinuxHostUnderlaySourceId(
      [
        {
          destination: 'default',
          prefix: 0,
          interfaceName: 'wg0',
          metric: 1,
          state: 'active',
          family: 'ipv4',
          metadata: { pathType: 'vpn' },
        },
        {
          destination: 'default',
          prefix: 0,
          interfaceName: 'wlp0s20f3',
          metric: 600,
          state: 'active',
          family: 'ipv4',
          metadata: { pathType: 'direct' },
        },
        {
          destination: 'default',
          prefix: 0,
          interfaceName: 'eth0',
          metric: 100,
          state: 'active',
          family: 'ipv4',
          metadata: { pathType: 'direct' },
        },
        {
          destination: 'default',
          prefix: 0,
          interfaceName: 'down0',
          metric: 10,
          state: 'active',
          family: 'ipv4',
          metadata: { pathType: 'direct' },
        },
      ],
      [
        { providerId: 'linux-host', id: 'wlp0s20f3', interfaceName: 'wlp0s20f3', state: 'active' },
        { providerId: 'linux-host', id: 'eth0', interfaceName: 'eth0', state: 'active' },
      ] as import('@irp/connectivity').ConnectivityResource[],
    );

    expect(result).toBe('linux-host:eth0');
  });

  it('does not select a default route without an active host interface', () => {
    const result = selectDefaultLinuxHostUnderlaySourceId(
      [
        {
          destination: 'default',
          prefix: 0,
          interfaceName: 'eth0',
          metric: 10,
          state: 'active',
          family: 'ipv4',
          metadata: { pathType: 'direct' },
        },
      ],
      [],
    );

    expect(result).toBeUndefined();
  });

describe('LinuxGatewayFeedIngester', () => {
  it('enrolls a verified offer untrusted, with the configured default underlay', async () => {
    const publisher = makePublisher();
    const path = tempEnrollmentPath();
    // Configure underlay explicitly for the compatibility path.
    const withUnderlay = ingesterFor(
      path,
      publisher,
      async () => feedJson([signOffer(offerCore(), publisher)]),
      { defaultUnderlaySourceId: 'linux-host:eth0' },
    );
    const result = await withUnderlay.refresh();
    expect(result).toMatchObject({
      verified: 1,
      enrolled: 1,
      updated: 0,
      removed: 0,
      rejected: [],
    });
    const enrollment = readLinuxGatewayEnrollmentFile(path);
    expect(enrollment.gateways).toHaveLength(1);
    expect(enrollment.gateways[0]).toMatchObject({
      gatewayId: 'gw-community-1',
      trusted: false,
      enabled: true,
      underlaySourceId: 'linux-host:eth0',
      endpointHost: '198.51.100.10',
    });
  });

  it('discovers the active Linux default-route interface when no underlay is configured', async () => {
    const publisher = makePublisher();
    const path = tempEnrollmentPath();
    let resolverCalls = 0;
    const ingester = ingesterFor(
      path,
      publisher,
      async () => feedJson([signOffer(offerCore(), publisher)]),
      {
        resolveDefaultUnderlaySourceId: async () => {
          resolverCalls += 1;
          return 'linux-host:wlp0s20f3';
        },
      },
    );

    const result = await ingester.refresh();

    expect(resolverCalls).toBe(1);
    expect(result).toMatchObject({ verified: 1, enrolled: 1, skippedNoUnderlay: 0 });
    expect(readLinuxGatewayEnrollmentFile(path).gateways[0]).toMatchObject({
      underlaySourceId: 'linux-host:wlp0s20f3',
      trusted: false,
    });
  });

  it('skips a new offer when default-underlay discovery has no usable route', async () => {
    const publisher = makePublisher();
    const path = tempEnrollmentPath();
    const ingester = ingesterFor(
      path,
      publisher,
      async () => feedJson([signOffer(offerCore(), publisher)]),
      { resolveDefaultUnderlaySourceId: async () => undefined },
    );

    const result = await ingester.refresh();

    expect(result).toMatchObject({ verified: 1, enrolled: 0, skippedNoUnderlay: 1 });
    expect(existsSync(path)).toBe(false);
  });

  it('preserves operator underlay on refresh but resets trust when the signed identity changes', async () => {
    const publisher = makePublisher();
    const path = tempEnrollmentPath();
    const first = ingesterFor(
      path,
      publisher,
      async () => feedJson([signOffer(offerCore(), publisher)]),
      { defaultUnderlaySourceId: 'linux-host:eth0' },
    );
    await first.refresh();
    // Operator trusts it and pins underlay+credential choices locally.
    const raw = JSON.parse(readFileSync(path, 'utf8')) as { gateways: Record<string, unknown>[] };
    raw.gateways[0]!.trusted = true;
    raw.gateways[0]!.underlaySourceId = 'linux-host:wlan0';
    writeFileSync(path, JSON.stringify(raw));
    // Owner moves the endpoint; signature covers the new offer. The previous
    // approval named the old endpoint, so trust must reset for re-approval.
    const moved = signOffer(offerCore({ endpointHost: '198.51.100.99' }), publisher);
    const second = ingesterFor(path, publisher, async () => feedJson([moved]), {
      defaultUnderlaySourceId: 'linux-host:eth0',
    });
    const result = await second.refresh();
    expect(result.updated).toBe(1);
    expect(result.trustReset).toBe(1);
    const enrollment = readLinuxGatewayEnrollmentFile(path);
    expect(enrollment.gateways[0]).toMatchObject({
      endpointHost: '198.51.100.99',
      trusted: false,
      underlaySourceId: 'linux-host:wlan0',
    });
  });

  it('preserves trust for cosmetic-only changes and resets it on peer-key change', async () => {
    const publisher = makePublisher();
    const path = tempEnrollmentPath();
    const mk = (fetch: () => Promise<string>) =>
      ingesterFor(path, publisher, fetch, { defaultUnderlaySourceId: 'linux-host:eth0' });
    await mk(async () => feedJson([signOffer(offerCore(), publisher)])).refresh();
    const raw = JSON.parse(readFileSync(path, 'utf8')) as { gateways: Record<string, unknown>[] };
    raw.gateways[0]!.trusted = true;
    writeFileSync(path, JSON.stringify(raw));

    const regionOnly = await mk(async () =>
      feedJson([signOffer(offerCore({ region: 'other-region' }), publisher)]),
    ).refresh();
    expect(regionOnly.trustReset).toBe(0);
    expect(readLinuxGatewayEnrollmentFile(path).gateways[0]?.trusted).toBe(true);

    const newKey = signOffer(offerCore({ peerPublicKey: `${'B'.repeat(43)}=` }), publisher);
    const keyChange = await mk(async () => feedJson([newKey])).refresh();
    expect(keyChange.trustReset).toBe(1);
    expect(readLinuxGatewayEnrollmentFile(path).gateways[0]?.trusted).toBe(false);
  });

  it('revokes a previously enrolled gateway whose offer now fails verification (expired)', async () => {
    const publisher = makePublisher();
    const path = tempEnrollmentPath();
    const good = ingesterFor(
      path,
      publisher,
      async () => feedJson([signOffer(offerCore(), publisher)]),
      { defaultUnderlaySourceId: 'linux-host:eth0' },
    );
    await good.refresh();
    expect(existsSync(path)).toBe(true);
    const expired = signOffer(offerCore(), publisher, {
      issuedAt: new Date(Date.now() - 7_200_000).toISOString(),
      expiresAt: new Date(Date.now() - 3_600_000).toISOString(),
    });
    const next = ingesterFor(path, publisher, async () => feedJson([expired]), {
      defaultUnderlaySourceId: 'linux-host:eth0',
    });
    const result = await next.refresh();
    expect(result.verified).toBe(0);
    expect(result.removed).toBe(1);
    expect(existsSync(path)).toBe(false);
  });

  it('rejects tampered, untrusted-signer and expired offers without enrolling them', async () => {
    const publisher = makePublisher();
    const stranger = makePublisher('stranger-1');
    const path = tempEnrollmentPath();
    const good = signOffer(offerCore({ gatewayId: 'gw-good' }), publisher);
    const tampered = {
      ...signOffer(offerCore({ gatewayId: 'gw-tampered' }), publisher),
      endpointHost: '203.0.113.66',
    } as GatewayFeedOffer;
    const wrongSigner = signOffer(offerCore({ gatewayId: 'gw-wrong-signer' }), stranger);
    const expired = signOffer(offerCore({ gatewayId: 'gw-expired' }), publisher, {
      issuedAt: new Date(Date.now() - 7_200_000).toISOString(),
      expiresAt: new Date(Date.now() - 3_600_000).toISOString(),
    });
    const ingester = ingesterFor(
      path,
      publisher,
      async () => feedJson([good, tampered, wrongSigner, expired]),
      { defaultUnderlaySourceId: 'linux-host:eth0' },
    );
    const result = await ingester.refresh();
    expect(result.verified).toBe(1);
    expect(result.rejected.map((r) => r.gatewayId).sort()).toEqual([
      'gw-expired',
      'gw-tampered',
      'gw-wrong-signer',
    ]);
    const enrollment = readLinuxGatewayEnrollmentFile(path);
    expect(enrollment.gateways.map((g) => g.gatewayId)).toEqual(['gw-good']);
  });

  it('removes delisted gateways on the next refresh (sidecar-tracked revocation)', async () => {
    const publisher = makePublisher();
    const path = tempEnrollmentPath();
    let current = feedJson([signOffer(offerCore(), publisher)]);
    const ingester = ingesterFor(path, publisher, async () => current, {
      defaultUnderlaySourceId: 'linux-host:eth0',
    });
    await ingester.refresh();
    expect(existsSync(path)).toBe(true);
    current = feedJson([]);
    const result = await ingester.refresh();
    expect(result.removed).toBe(1);
    expect(existsSync(path)).toBe(false);
  });

  it('skips new offers when no default underlay is configured, and honors owner enabled=false', async () => {
    const publisher = makePublisher();
    const path = tempEnrollmentPath();
    const noUnderlay = ingesterFor(path, publisher, async () =>
      feedJson([signOffer(offerCore(), publisher)]),
    );
    const skipped = await noUnderlay.refresh();
    expect(skipped).toMatchObject({ verified: 1, enrolled: 0, skippedNoUnderlay: 1 });
    expect(existsSync(path)).toBe(false);

    const disabled = ingesterFor(
      path,
      publisher,
      async () => feedJson([signOffer(offerCore({ enabled: false }), publisher)]),
      { defaultUnderlaySourceId: 'linux-host:eth0' },
    );
    await disabled.refresh();
    expect(readLinuxGatewayEnrollmentFile(path).gateways[0]?.enabled).toBe(false);
  });

  it('maybeRefresh fetches once per interval', async () => {
    const publisher = makePublisher();
    const path = tempEnrollmentPath();
    let fetches = 0;
    let nowMs = Date.now();
    const ingester = new LinuxGatewayFeedIngester(
      path,
      {
        url: 'https://feed.example.test/gateways.json',
        trustedKeys: [
          { keyId: publisher.keyId, algorithm: 'ed25519', publicKey: publisher.publicKeyPem },
        ],
        defaultUnderlaySourceId: 'linux-host:eth0',
        refreshIntervalSeconds: 900,
        fetch: async () => {
          fetches += 1;
          return feedJson([signOffer(offerCore(), publisher)]);
        },
      },
      { now: () => new Date(nowMs) },
    );
    ingester.maybeRefresh();
    ingester.maybeRefresh();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(fetches).toBe(1);
    ingester.maybeRefresh();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(fetches).toBe(1);
    nowMs += 901_000;
    ingester.maybeRefresh();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(fetches).toBe(2);
  });
});

describe('gatewayOfferCore', () => {
  it('strips attestations so the digest binds exactly the offer fields', () => {
    const publisher = makePublisher();
    const offer = signOffer(offerCore(), publisher);
    expect(gatewayOfferCore(offer)).toEqual(offerCore());
  });
});

describe('parseGatewayFeedTrustedKeys', () => {
  it('round-trips a DER public key into a verifier-ready PEM key', () => {
    const publisher = makePublisher();
    const keys = parseGatewayFeedTrustedKeys(`publisher-1=${publisher.derBase64}`);
    expect(keys).toHaveLength(1);
    expect(keys[0]?.publicKey).toContain('BEGIN PUBLIC KEY');
  });

  it('rejects malformed entries', () => {
    expect(() => parseGatewayFeedTrustedKeys('no-equals-sign')).toThrow(/keyId=base64-der/);
    expect(() => parseGatewayFeedTrustedKeys('k1=!!!not-base64!!!')).toThrow(
      /not valid base64 DER/,
    );
    expect(() =>
      parseGatewayFeedTrustedKeys(`k1=${Buffer.from('short').toString('base64')}`),
    ).toThrow(/not a valid Ed25519 public key/);
  });
});

describe('feed environment wiring', () => {
  const baseEnv = {
    IRP_GATEWAY_SELECTION_ENABLED: '1',
    IRP_GATEWAY_DESTINATION_HOST: '198.51.100.200',
    IRP_GATEWAY_DESTINATION_PORT: '18080',
    IRP_GATEWAY_ENROLLMENT_FILE: '/etc/irp/gateways.json',
  };

  it('parses a complete feed configuration and allows the enrollment file to be absent yet', () => {
    const publisher = makePublisher();
    const networking = readLinuxNetworkingEnvironment({
      ...baseEnv,
      IRP_GATEWAY_FEED_URL: 'https://feed.example.test/gateways.json',
      IRP_GATEWAY_FEED_TRUSTED_KEYS: `publisher-1=${publisher.derBase64}`,
      IRP_GATEWAY_FEED_UNDERLAY_SOURCE_ID: 'linux-host:eth0',
    });
    expect(networking.errors).toEqual([]);
    expect(networking.gatewaySelection?.gatewayEnrollment).toBeUndefined();
    expect(networking.gatewaySelection?.gatewayFeed?.url).toBe(
      'https://feed.example.test/gateways.json',
    );
  });

  it('requires trusted keys and https when a feed URL is set', () => {
    const noKeys = readLinuxNetworkingEnvironment({
      ...baseEnv,
      IRP_GATEWAY_FEED_URL: 'https://feed.example.test/gateways.json',
    });
    expect(noKeys.errors.join(' ')).toContain('IRP_GATEWAY_FEED_TRUSTED_KEYS is required');

    const http = readLinuxNetworkingEnvironment({
      ...baseEnv,
      IRP_GATEWAY_FEED_URL: 'http://feed.example.test/gateways.json',
      IRP_GATEWAY_FEED_TRUSTED_KEYS: 'publisher-1=AAAA',
    });
    expect(http.errors.join(' ')).toContain('must use https');
  });
});

describe('feed with a root-signed trust bundle', () => {
  const root = makePublisher('root-1');
  const publisher = makePublisher();
  const rootKeys = [
    { keyId: root.keyId, algorithm: 'ed25519' as const, publicKey: root.publicKeyPem },
  ];
  const bundleJson = (version: number, revokedKeyIds: string[]) => {
    const payload = {
      version,
      issuedAt: new Date(Date.now() - 1000).toISOString(),
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      keys: [{ keyId: publisher.keyId, publicKey: publisher.derBase64 }],
      revokedKeyIds,
    };
    return JSON.stringify({
      schemaVersion: 1,
      payload,
      rootKeyId: root.keyId,
      signature: signed(payload, root),
    });
  };

  it('enrolls with a bundled key and removes the gateway once that key is revoked', async () => {
    const path = tempEnrollmentPath();
    let bundle = bundleJson(1, []);
    const feed = feedJson([signOffer(offerCore(), publisher)]);
    const ingester = new LinuxGatewayFeedIngester(path, {
      url: 'https://feed.example.test/gateways.json',
      trustBundle: { url: 'https://feed.example.test/trust.json', rootKeys },
      defaultUnderlaySourceId: 'linux-host:eth0',
      fetch: async (url) => (url.endsWith('trust.json') ? bundle : feed),
    });

    expect((await ingester.refresh()).enrolled).toBe(1);
    bundle = bundleJson(2, [publisher.keyId]);
    const result = await ingester.refresh();
    expect(result).toMatchObject({ verified: 0, removed: 1 });
    expect(existsSync(path)).toBe(false);

    bundle = bundleJson(1, []);
    await expect(ingester.refresh()).rejects.toThrow(/rollback/);
  });

  it('accepts exactly one trust method from the environment', () => {
    const base = {
      IRP_GATEWAY_SELECTION_ENABLED: '1',
      IRP_GATEWAY_TRUSTED_SOURCE_IDS: 'linux-host:eth0',
      IRP_GATEWAY_DESTINATION_HOST: '198.51.100.10',
      IRP_GATEWAY_DESTINATION_PORT: '443',
      IRP_GATEWAY_ENROLLMENT_FILE: tempEnrollmentPath(),
      IRP_GATEWAY_FEED_URL: 'https://feed.example.test/gateways.json',
    };
    const bundleEnv = {
      IRP_GATEWAY_TRUST_BUNDLE_URL: 'https://feed.example.test/trust.json',
      IRP_GATEWAY_TRUST_ROOT_KEYS: `root-1=${root.derBase64}`,
    };
    const errors = (extra: Record<string, string>) =>
      readLinuxNetworkingEnvironment({ ...base, ...extra }).errors.join(' ');

    const core = offerCore();
    writeFileSync(
      base.IRP_GATEWAY_ENROLLMENT_FILE,
      JSON.stringify({
        schemaVersion: 1,
        gateways: [{ ...core, underlaySourceId: 'linux-host:eth0', trusted: false }],
      }),
    );

    expect(errors(bundleEnv)).toBe('');
    expect(
      errors({ ...bundleEnv, IRP_GATEWAY_FEED_TRUSTED_KEYS: `p=${publisher.derBase64}` }),
    ).toContain('not both');
    expect(errors({ IRP_GATEWAY_TRUST_ROOT_KEYS: `root-1=${root.derBase64}` })).toContain(
      'set together',
    );
  });
});

describe('Publisher tooling interop (canonical @irp/gateway-registry publisher)', () => {
  const toolingKey = (publisher: Publisher) => ({
    keyId: publisher.keyId,
    privateKey: publisher.privateKey,
  });

  it('enrolls an offer signed with the canonical publisher tooling', async () => {
    const publisher = makePublisher('publisher-tooling');
    const path = tempEnrollmentPath();
    const document = buildGatewayFeedDocument([
      signGatewayOffer(offerCore(), toolingKey(publisher)),
    ]);
    const ingester = ingesterFor(path, publisher, async () => JSON.stringify(document), {
      defaultUnderlaySourceId: 'linux-host:eth0',
    });
    const result = await ingester.refresh();
    expect(result).toMatchObject({ verified: 1, enrolled: 1, updated: 0, rejected: [] });
    const enrollment = readLinuxGatewayEnrollmentFile(path);
    expect(enrollment.gateways).toHaveLength(1);
    expect(enrollment.gateways[0]).toMatchObject({
      gatewayId: 'gw-community-1',
      trusted: false,
      enabled: true,
      underlaySourceId: 'linux-host:eth0',
      endpointHost: '198.51.100.10',
    });
  });

  it('marks the entry consent-withdrawn when the publisher signs a revocation', async () => {
    const publisher = makePublisher('publisher-tooling');
    const path = tempEnrollmentPath();
    const signed = signGatewayOffer(offerCore(), toolingKey(publisher));
    let document = buildGatewayFeedDocument([signed]);
    const ingester = ingesterFor(path, publisher, async () => JSON.stringify(document), {
      defaultUnderlaySourceId: 'linux-host:eth0',
    });
    expect((await ingester.refresh()).enrolled).toBe(1);
    document = buildGatewayFeedDocument([
      revokeGatewayOfferConsent(signed, toolingKey(publisher)),
    ]);
    const result = await ingester.refresh();
    expect(result).toMatchObject({
      verified: 1,
      updated: 1,
      enrolled: 0,
      removed: 0,
      rejected: [],
    });
    const enrollment = readLinuxGatewayEnrollmentFile(path);
    expect(enrollment.gateways).toHaveLength(1);
    expect(enrollment.gateways[0]).toMatchObject({
      gatewayId: 'gw-community-1',
      enabled: false,
    });
  });

  it('delists the entry when the publisher removes the offer from the feed', async () => {
    const publisher = makePublisher('publisher-tooling');
    const path = tempEnrollmentPath();
    let document = buildGatewayFeedDocument([
      signGatewayOffer(offerCore(), toolingKey(publisher)),
    ]);
    const ingester = ingesterFor(path, publisher, async () => JSON.stringify(document), {
      defaultUnderlaySourceId: 'linux-host:eth0',
    });
    expect((await ingester.refresh()).enrolled).toBe(1);
    document = buildGatewayFeedDocument([]);
    const result = await ingester.refresh();
    expect(result).toMatchObject({ verified: 0, removed: 1 });
    expect(existsSync(path)).toBe(false);
  });

  it('rejects a tampered publisher-tooling offer and enrolls nothing', async () => {
    const publisher = makePublisher('publisher-tooling');
    const path = tempEnrollmentPath();
    const signed = signGatewayOffer(offerCore(), toolingKey(publisher));
    // Simulates an intermediary editing the feed after publication: the artifact
    // digest no longer binds the (tampered) offer bytes the client recomputes.
    const tampered = { ...signed, endpointHost: '203.0.113.9' };
    const ingester = ingesterFor(path, publisher, async () => feedJson([tampered]), {
      defaultUnderlaySourceId: 'linux-host:eth0',
    });
    const result = await ingester.refresh();
    expect(result).toMatchObject({ verified: 0, enrolled: 0 });
    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0]?.reason).toMatch(/digest/);
    expect(existsSync(path)).toBe(false);
  });
});
