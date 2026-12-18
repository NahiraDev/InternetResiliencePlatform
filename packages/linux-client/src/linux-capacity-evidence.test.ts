/**
 * Tests for the host-held capacity evidence reader and its environment configuration.
 * File access is injected; no real provider or host file is involved.
 */
import { describe, expect, it } from 'vitest';
import {
  readLinuxGatewaySelectionEnvironment,
  readLinuxNetworkingEnvironment,
} from './linux-gateway-selection.js';
import {
  createFileCapacityEvidenceSource,
  type CapacityEvidenceFileIo,
} from './linux-capacity-evidence.js';

const PATH = '/etc/irp/gateway-capacity.json';
const profile = {
  region: 'eu-west',
  throughputClassMbps: 100,
  quotaBytes: 1_000_000,
  termsRef: 'terms-1',
  trustScore: 0.9,
  failureDomain: 'fd-1',
  entitlementScope: 'tenant',
  evidenceRef: 'ev-1',
  evidenceSource: 'operator-authorized',
  validatedAt: '2026-12-11T10:00:00.000Z',
  expiresAt: '2026-12-11T12:00:00.000Z',
};
const document = (extra: object = {}) =>
  JSON.stringify({ schemaVersion: 1, gateways: { 'gw-1': profile }, ...extra });

function io(
  over: Partial<{
    text: string;
    mode: number;
    uid: number;
    size: number;
    file: boolean;
    me: number;
    error: string;
  }> = {},
): CapacityEvidenceFileIo {
  const text = over.text ?? document();
  return {
    readFile: () => text,
    stat: () => {
      if (over.error) throw Object.assign(new Error('x'), { code: over.error });
      return {
        mode: over.mode ?? 0o644,
        uid: over.uid ?? 0,
        size: over.size ?? text.length,
        isFile: () => over.file ?? true,
      };
    },
    uid: () => over.me ?? 1000,
  };
}
const read = (o: ReturnType<typeof io>, id = 'gw-1') =>
  createFileCapacityEvidenceSource(PATH, o)(id);

describe('createFileCapacityEvidenceSource', () => {
  it('returns the recorded profile for a root-owned file', () => {
    expect(read(io())).toEqual({ profile });
  });
  it('accepts a file owned by the daemon user', () => {
    expect(read(io({ uid: 1000 }))).toEqual({ profile });
  });
  it('requires an absolute path', () => {
    expect(() => createFileCapacityEvidenceSource('relative.json')).toThrow(/absolute/);
  });
  it.each([
    ['missing file', io({ error: 'ENOENT' }), /does not exist/],
    ['unreadable file', io({ error: 'EACCES' }), /cannot be read \(EACCES\)/],
    ['not a regular file', io({ file: false }), /not a regular file/],
    ['oversized', io({ size: 300 * 1024 }), /larger than 256 KiB/],
    ['group-writable', io({ mode: 0o664 }), /writable by group or others/],
    ['world-writable', io({ mode: 0o666 }), /writable by group or others/],
    ['foreign owner', io({ uid: 4242 }), /neither root nor the daemon user/],
    ['invalid JSON', io({ text: '{nope' }), /not valid JSON/],
    [
      'wrong schema version',
      io({ text: JSON.stringify({ schemaVersion: 2, gateways: {} }) }),
      /schemaVersion 1/,
    ],
    ['null document', io({ text: 'null' }), /schemaVersion 1/],
    [
      'no gateways object',
      io({ text: JSON.stringify({ schemaVersion: 1 }) }),
      /no gateways object/,
    ],
    [
      'gateways array',
      io({ text: JSON.stringify({ schemaVersion: 1, gateways: [] }) }),
      /no gateways object/,
    ],
    ['gateway absent', io(), /no evidence for gateway gw-2/],
  ])('is unavailable: %s', (_name, fileIo, message) => {
    const result = read(fileIo, message.source.includes('gw-2') ? 'gw-2' : 'gw-1');
    expect('unavailable' in result && result.unavailable).toMatch(message);
  });
  it.each([
    ['region', { ...profile, region: 3 }],
    ['throughputClassMbps', { ...profile, throughputClassMbps: '100' }],
    ['burstThroughputMbps', { ...profile, burstThroughputMbps: 'x' }],
    ['evidenceSource', { ...profile, evidenceSource: 'public-proxy-list' }],
  ])('refuses a profile with a bad %s', (_f, bad) => {
    const result = read(
      io({ text: JSON.stringify({ schemaVersion: 1, gateways: { 'gw-1': bad } }) }),
    );
    expect('unavailable' in result && result.unavailable).toMatch(/evidence for gateway gw-1/);
  });
  it('does not resolve inherited object keys as gateways', () => {
    expect('unavailable' in read(io(), 'toString')).toBe(true);
  });
});

describe('capacity evidence environment', () => {
  const base = { IRP_GATEWAY_SELECTION_ENABLED: '1', IRP_GATEWAY_TRUSTED_SOURCE_IDS: 'a' };
  it('reads the file and max age', () => {
    const c = readLinuxGatewaySelectionEnvironment({
      ...base,
      IRP_GATEWAY_CAPACITY_EVIDENCE_FILE: PATH,
      IRP_GATEWAY_CAPACITY_MAX_EVIDENCE_AGE_SECONDS: '120',
    });
    expect(c.capacityEvidenceFile).toBe(PATH);
    expect(c.capacityMaxEvidenceAgeMs).toBe(120_000);
  });
  it('leaves admission off by default', () => {
    expect(readLinuxGatewaySelectionEnvironment(base).capacityEvidenceFile).toBeUndefined();
  });
  it('rejects a relative path and an age without a file', () => {
    expect(() =>
      readLinuxGatewaySelectionEnvironment({
        ...base,
        IRP_GATEWAY_CAPACITY_EVIDENCE_FILE: 'rel.json',
      }),
    ).toThrow();
    expect(() =>
      readLinuxGatewaySelectionEnvironment({
        ...base,
        IRP_GATEWAY_CAPACITY_MAX_EVIDENCE_AGE_SECONDS: '60',
      }),
    ).toThrow();
  });
  it('reports evidence configured without gateway selection', () => {
    const n = readLinuxNetworkingEnvironment({ IRP_GATEWAY_CAPACITY_EVIDENCE_FILE: PATH });
    expect(n.errors.join(' ')).toMatch(
      /gateway capacity evidence: .*IRP_GATEWAY_SELECTION_ENABLED/,
    );
  });
});
