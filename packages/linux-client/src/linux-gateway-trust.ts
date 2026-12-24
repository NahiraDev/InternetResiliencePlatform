/**
 * Signed publisher trust bundle for the community-gateway feed.
 *
 * The operator (or distributor) pins one or more root public keys. A bundle signed
 * by a root key names the publisher keys that may sign feed offers, so publisher
 * keys can be rotated and revoked without editing hosts.
 *
 * Fail closed: bad signature, expiry, rollback to an older version, two different
 * bundles under one version, or unreadable state all reject the bundle. No root
 * key is built in.
 */
import { createPublicKey, verify } from 'node:crypto';
import { closeSync, fsyncSync, openSync, readFileSync, renameSync, writeSync } from 'node:fs';
import {
  canonicalSecurityPayload,
  sha256Hex,
  type GatewaySecurityKey,
} from '@irp/gateway-registry';

export interface GatewayTrustBundleKey {
  readonly keyId: string;
  /** Base64 DER (SPKI) Ed25519 public key. */
  readonly publicKey: string;
  readonly notBefore?: string;
  readonly notAfter?: string;
}

export interface GatewayTrustBundlePayload {
  readonly version: number;
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly keys: readonly GatewayTrustBundleKey[];
  readonly revokedKeyIds: readonly string[];
}

export const MAX_TRUST_BUNDLE_LIFETIME_MS = 90 * 24 * 60 * 60 * 1000;
const CLOCK_SKEW_MS = 5 * 60 * 1000;
const MAX_KEYS = 16;
const MAX_REVOKED = 256;
const KEY_ID = /^[A-Za-z0-9._-]{1,64}$/;

function fail(reason: string): never {
  throw new Error(`gateway trust bundle: ${reason}`);
}

function record(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    fail(`${what} must be an object`);
  return value as Record<string, unknown>;
}

function time(value: unknown, what: string): number {
  const parsed = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(parsed)) fail(`${what} must be an ISO timestamp`);
  return parsed;
}

function keyId(value: unknown): string {
  if (typeof value !== 'string' || !KEY_ID.test(value)) fail('keyId has an invalid shape');
  return value;
}

function ed25519Pem(der: unknown, id: string): string {
  if (typeof der !== 'string') fail(`key ${id} has no publicKey`);
  try {
    const key = createPublicKey({ key: Buffer.from(der, 'base64'), format: 'der', type: 'spki' });
    if (key.asymmetricKeyType !== 'ed25519') fail(`key ${id} is not Ed25519`);
    return key.export({ type: 'spki', format: 'pem' }).toString();
  } catch {
    return fail(`key ${id} is not a valid Ed25519 public key`);
  }
}

interface TrustState {
  readonly version: number;
  readonly digest: string;
}

function readState(path: string): TrustState | undefined {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    return fail('rollback state is unreadable');
  }
  try {
    const parsed = JSON.parse(raw) as TrustState;
    if (Number.isSafeInteger(parsed.version) && typeof parsed.digest === 'string') return parsed;
  } catch {
    // handled below
  }
  return fail('rollback state is corrupt');
}

function writeState(path: string, state: TrustState): void {
  const tmp = `${path}.tmp-${process.pid}`;
  const fd = openSync(tmp, 'w', 0o640);
  try {
    writeSync(fd, `${JSON.stringify(state)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
}

/**
 * Verifies a bundle document and returns the publisher keys usable at `now`.
 * Records the accepted version at `statePath` to block rollback.
 */
export function acceptGatewayTrustBundle(
  content: string,
  rootKeys: readonly GatewaySecurityKey[],
  statePath: string,
  now: Date,
): GatewaySecurityKey[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content) as unknown;
  } catch {
    fail('not valid JSON');
  }
  const document = record(parsed, 'document');
  if (document['schemaVersion'] !== 1) fail('schemaVersion must be 1');
  const payload = record(document['payload'], 'payload');
  const root = rootKeys.find((key) => key.keyId === document['rootKeyId'] && !key.revoked);
  if (!root) fail('signed by an unknown root key');
  const signature = document['signature'];
  if (typeof signature !== 'string') fail('signature is required');
  const signed = canonicalSecurityPayload(payload);
  if (
    !verify(
      null,
      Buffer.from(signed),
      createPublicKey(root.publicKey),
      Buffer.from(signature, 'base64'),
    )
  )
    fail('signature verification failed');

  const version = payload['version'];
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1)
    fail('version must be a positive integer');
  const issuedAt = time(payload['issuedAt'], 'issuedAt');
  const expiresAt = time(payload['expiresAt'], 'expiresAt');
  if (issuedAt > now.getTime() + CLOCK_SKEW_MS) fail('issued in the future');
  if (expiresAt <= now.getTime()) fail('expired');
  if (expiresAt - issuedAt > MAX_TRUST_BUNDLE_LIFETIME_MS) fail('lifetime exceeds 90 days');

  const keys = payload['keys'];
  const revokedRaw = payload['revokedKeyIds'];
  if (!Array.isArray(keys) || keys.length === 0 || keys.length > MAX_KEYS)
    fail(`keys must contain between 1 and ${MAX_KEYS} entries`);
  if (!Array.isArray(revokedRaw) || revokedRaw.length > MAX_REVOKED)
    fail('revokedKeyIds must be an array');
  const revoked = new Set(revokedRaw.map(keyId));
  const seen = new Set<string>();
  const usable: GatewaySecurityKey[] = [];
  for (const entry of keys) {
    const key = record(entry, 'key');
    const id = keyId(key['keyId']);
    if (seen.has(id)) fail(`duplicate keyId ${id}`);
    seen.add(id);
    const publicKey = ed25519Pem(key['publicKey'], id);
    const notBefore = key['notBefore'] === undefined ? undefined : time(key['notBefore'], id);
    const notAfter = key['notAfter'] === undefined ? undefined : time(key['notAfter'], id);
    if (notBefore !== undefined && notBefore > now.getTime()) continue;
    if (notAfter !== undefined && notAfter <= now.getTime()) continue;
    usable.push({ keyId: id, algorithm: 'ed25519', publicKey, revoked: revoked.has(id) });
  }

  const digest = sha256Hex(new TextEncoder().encode(signed));
  const state = readState(statePath);
  if (state && version < state.version) fail(`rollback from version ${state.version} to ${version}`);
  if (state && version === state.version && digest !== state.digest)
    fail(`version ${version} was reused with different content`);
  if (!state || version > state.version) writeState(statePath, { version, digest });
  return usable;
}
