import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { canonicalSecurityPayload, type GatewaySecurityKey } from '@irp/gateway-registry';
import { acceptGatewayTrustBundle } from './linux-gateway-trust.js';

const root = generateKeyPairSync('ed25519');
const publisher = generateKeyPairSync('ed25519');
const rootKeys: GatewaySecurityKey[] = [
  {
    keyId: 'root-1',
    algorithm: 'ed25519',
    publicKey: root.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  },
];
const der = publisher.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
const now = new Date('2027-01-10T00:00:00Z');

function bundle(overrides: Record<string, unknown> = {}, signer = root.privateKey): string {
  const payload = {
    version: 2,
    issuedAt: '2027-01-01T00:00:00Z',
    expiresAt: '2027-03-01T00:00:00Z',
    keys: [{ keyId: 'pub-1', publicKey: der }],
    revokedKeyIds: [] as string[],
    ...overrides,
  };
  const signature = sign(null, Buffer.from(canonicalSecurityPayload(payload)), signer);
  return JSON.stringify({
    schemaVersion: 1,
    payload,
    rootKeyId: 'root-1',
    signature: signature.toString('base64'),
  });
}

describe('gateway trust bundle', () => {
  let dir: string;
  let state: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'irp-trust-'));
    state = join(dir, 'state.json');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const accept = (content: string) => acceptGatewayTrustBundle(content, rootKeys, state, now);

  it('returns publisher keys and accepts the same bundle again', () => {
    expect(accept(bundle()).map((key) => key.keyId)).toEqual(['pub-1']);
    expect(accept(bundle())).toHaveLength(1);
  });

  it('marks revoked keys', () => {
    expect(accept(bundle({ revokedKeyIds: ['pub-1'] }))[0]?.revoked).toBe(true);
  });

  it('drops keys outside their validity window', () => {
    const keys = [
      { keyId: 'old', publicKey: der, notAfter: '2027-01-05T00:00:00Z' },
      { keyId: 'next', publicKey: der, notBefore: '2027-02-01T00:00:00Z' },
    ];
    expect(accept(bundle({ keys }))).toEqual([]);
  });

  it('rejects a wrong signer and tampered content', () => {
    expect(() => accept(bundle({}, publisher.privateKey))).toThrow(/signature/);
    expect(() => accept(bundle().replace('"version":2', '"version":3'))).toThrow(/signature/);
  });

  it('rejects expired, future and over-long bundles', () => {
    expect(() => accept(bundle({ expiresAt: '2027-01-09T00:00:00Z' }))).toThrow(/expired/);
    expect(() => accept(bundle({ issuedAt: '2027-01-11T00:00:00Z' }))).toThrow(/future/);
    expect(() => accept(bundle({ expiresAt: '2027-12-01T00:00:00Z' }))).toThrow(/90 days/);
  });

  it('blocks rollback, version reuse and corrupt state', () => {
    accept(bundle());
    expect(() => accept(bundle({ version: 1 }))).toThrow(/rollback/);
    expect(() => accept(bundle({ revokedKeyIds: ['x'] }))).toThrow(/reused/);
    writeFileSync(state, 'junk');
    expect(() => accept(bundle())).toThrow(/corrupt/);
  });
});
