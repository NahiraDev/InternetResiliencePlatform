/**
 * Host-held gateway capacity evidence.
 *
 * A provider, partner or operator agent publishes what a gateway can really carry (region,
 * throughput class, quota, terms, expiry, when it was validated) as a JSON file on the host. The
 * gateway selection plane re-reads it for every admission decision, so evidence that is not
 * refreshed goes stale and the gateway stops being admitted. Nothing here has a default: a missing,
 * unreadable, wrongly owned or malformed file is a refusal that names the problem.
 *
 * File shape: `{ "schemaVersion": 1, "gateways": { "<gatewayId>": <GatewayServiceCapacityProfile> } }`
 */
import { readFileSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { GatewayServiceCapacityProfile } from '@irp/gateway-registry';
import type { GatewayCapacityEvidence } from '@irp/resilience-runtime';

export const CAPACITY_EVIDENCE_SCHEMA_VERSION = 1;
const MAX_EVIDENCE_FILE_BYTES = 256 * 1024;

export interface CapacityEvidenceFileIo {
  readonly readFile: (path: string) => string;
  readonly stat: (path: string) => { mode: number; uid: number; size: number; isFile(): boolean };
  /** The uid this process runs as; the file must be owned by it or by root. */
  readonly uid: () => number;
}

const defaultIo: CapacityEvidenceFileIo = {
  readFile: (path) => readFileSync(path, 'utf8'),
  stat: (path) => statSync(path),
  uid: () => process.getuid?.() ?? -1,
};

const STRING_FIELDS = [
  'region',
  'termsRef',
  'failureDomain',
  'entitlementScope',
  'evidenceRef',
  'validatedAt',
  'expiresAt',
] as const;

function describeProfileProblem(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return 'is not an object';
  const profile = value as Record<string, unknown>;
  for (const field of STRING_FIELDS)
    if (typeof profile[field] !== 'string') return `${field} must be a string`;
  for (const field of ['throughputClassMbps', 'quotaBytes', 'trustScore'] as const)
    if (typeof profile[field] !== 'number') return `${field} must be a number`;
  if (profile.burstThroughputMbps !== undefined && typeof profile.burstThroughputMbps !== 'number')
    return 'burstThroughputMbps must be a number';
  if (
    profile.evidenceSource !== 'provider-reported' &&
    profile.evidenceSource !== 'operator-authorized'
  )
    return "evidenceSource must be 'provider-reported' or 'operator-authorized'";
  return undefined;
}

/**
 * Reads a host-held JSON document only when it is a regular, small, owner-writable-only file owned
 * by root or the daemon user. Every failure is the exact reason, never a default.
 */
export function readHostHeldJson(
  path: string,
  io: CapacityEvidenceFileIo = defaultIo,
): { readonly document: unknown } | { readonly unavailable: string } {
  const unavailable = (reason: string) => ({ unavailable: `${path}: ${reason}` });
  let text: string;
  try {
    const info = io.stat(path);
    if (!info.isFile()) return unavailable('is not a regular file');
    if (info.size > MAX_EVIDENCE_FILE_BYTES) return unavailable('is larger than 256 KiB');
    if ((info.mode & 0o022) !== 0)
      return unavailable('is writable by group or others; it must only be writable by its owner');
    const uid = io.uid();
    if (info.uid !== 0 && info.uid !== uid)
      return unavailable('is owned by neither root nor the daemon user');
    text = io.readFile(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return unavailable(code === 'ENOENT' ? 'does not exist' : `cannot be read (${code ?? 'error'})`);
  }
  try {
    return { document: JSON.parse(text) as unknown };
  } catch {
    return unavailable('is not valid JSON');
  }
}

/**
 * Builds the evidence source for one file. Semantic validation of the profile (positive
 * throughput, ordered timestamps, and so on) is the canonical registry's, applied when the plane
 * records the evidence; this reader only refuses what cannot be a profile at all.
 */
export function createFileCapacityEvidenceSource(
  path: string,
  io: CapacityEvidenceFileIo = defaultIo,
): (gatewayId: string) => GatewayCapacityEvidence {
  if (!isAbsolute(path)) throw new Error('the capacity evidence file path must be absolute');
  return (gatewayId) => {
    const unavailable = (reason: string): GatewayCapacityEvidence => ({
      unavailable: `capacity evidence file ${path}: ${reason}`,
    });
    const read = readHostHeldJson(path, io);
    if ('unavailable' in read)
      return { unavailable: `capacity evidence file ${read.unavailable}` };
    const document = read.document;
    const root = document as { schemaVersion?: unknown; gateways?: unknown } | null;
    if (!root || root.schemaVersion !== CAPACITY_EVIDENCE_SCHEMA_VERSION)
      return unavailable(`must have schemaVersion ${String(CAPACITY_EVIDENCE_SCHEMA_VERSION)}`);
    const gateways = root.gateways;
    if (typeof gateways !== 'object' || gateways === null || Array.isArray(gateways))
      return unavailable('has no gateways object');
    if (!Object.prototype.hasOwnProperty.call(gateways, gatewayId))
      return unavailable(`has no evidence for gateway ${gatewayId}`);
    const entry = (gateways as Record<string, unknown>)[gatewayId];
    const problem = describeProfileProblem(entry);
    if (problem) return unavailable(`evidence for gateway ${gatewayId} ${problem}`);
    return { profile: entry as GatewayServiceCapacityProfile };
  };
}
