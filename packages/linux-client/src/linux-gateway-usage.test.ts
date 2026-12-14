/**
 * Tests for the Linux side of gateway metering: kernel interface counters, the durable local usage
 * ledger and the host-held entitlement. The counter test reads the host's real loopback interface.
 */
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { beginUsageAllocation, emptyUsageState, recordUsageSample } from '@irp/resilience-runtime';
import { FileGatewayUsageLedger } from './gateway-usage-ledger.js';
import { createLinuxInterfaceCounterReader } from './linux-interface-counters.js';
import { createFileEntitlementSource } from './linux-entitlement.js';
import { readLinuxGatewaySelectionEnvironment, createLinuxGatewaySelectionPlane } from './linux-gateway-selection.js';
import type { CapacityEvidenceFileIo } from './linux-capacity-evidence.js';

const stats = (name: string, rx: unknown, tx: unknown) =>
  JSON.stringify([{ ifname: name, stats64: { rx: { bytes: rx }, tx: { bytes: tx } } }]);

/**
 * The loopback-counter test below drives the real kernel through the `ip` and `ping` binaries, so
 * it needs both on PATH (iproute2 / iputils-ping). Minimal environments (e.g. a plain Debian 13
 * container) ship neither; like the other real-kernel tests in this package it then skips with the
 * reason instead of failing with a spawn error. CI jobs that run this package install both tools,
 * so the test still executes for real there.
 */
const onPath = (name: string) =>
  (process.env.PATH ?? '')
    .split(delimiter)
    .some((dir) => dir.length > 0 && existsSync(join(dir, name)));

describe('createLinuxInterfaceCounterReader', () => {
  const at = () => new Date('2026-12-11T10:00:00.000Z');
  it('reads the kernel rx and tx byte counters', async () => {
    const reader = createLinuxInterfaceCounterReader(undefined, { run: async () => stats('irpwg0', 1234, 5678), now: at });
    expect(await reader.read('irpwg0')).toEqual({
      bytesIn: 1234,
      bytesOut: 5678,
      measuredAt: '2026-12-11T10:00:00.000Z',
      source: 'tunnel-counter',
    });
  });
  it.each([
    ['unusable counters', stats('irpwg0', null, 5), /no usable byte counters/],
    ['fractional counters', stats('irpwg0', 1.5, 5), /no usable byte counters/],
    ['another interface', stats('eth0', 1, 1), /different interface/],
    ['non-JSON output', 'not json', /not valid JSON/],
    ['empty answer', '[]', /different interface|no usable/],
  ])('fails instead of guessing: %s', async (_n, output, message) => {
    const reader = createLinuxInterfaceCounterReader(undefined, { run: async () => output });
    await expect(reader.read('irpwg0')).rejects.toThrow(message);
  });
  it('propagates a missing interface and refuses a hostile name', async () => {
    const reader = createLinuxInterfaceCounterReader(undefined, {
      run: async () => {
        throw new Error('Device "irpwg0" does not exist.');
      },
    });
    await expect(reader.read('irpwg0')).rejects.toThrow(/does not exist/);
    await expect(reader.read('a b; rm')).rejects.toThrow(/invalid interface name/);
  });
  it('reads real kernel counters that grow with real traffic (loopback)', async (ctx) => {
    if (!onPath('ip') || !onPath('ping')) {
      ctx.skip();
      console.warn(
        '[gateway-usage] skipped: the loopback counter test needs the `ip` (iproute2) and `ping` (iputils-ping) binaries on PATH.',
      );
      return;
    }
    const reader = createLinuxInterfaceCounterReader();
    const before = await reader.read('lo');
    execFileSync('ping', ['-c', '3', '-i', '0.2', '127.0.0.1'], { stdio: 'ignore' });
    const after = await reader.read('lo');
    expect(after.bytesIn).toBeGreaterThan(before.bytesIn);
    expect(after.bytesOut).toBeGreaterThan(before.bytesOut);
    expect(Date.parse(after.measuredAt)).toBeGreaterThanOrEqual(Date.parse(before.measuredAt));
  });
});

describe('FileGatewayUsageLedger', () => {
  const dir = () => mkdtempSync(join(tmpdir(), 'irp-usage-'));
  const snap = (i: number, o: number, s: number) => ({
    bytesIn: i,
    bytesOut: o,
    measuredAt: new Date(Date.UTC(2026, 11, 11, 10, 0, s)).toISOString(),
    source: 'tunnel-counter' as const,
  });
  it('is empty before anything is written and survives a new instance', () => {
    const file = join(dir(), 'state', 'usage.json');
    expect(new FileGatewayUsageLedger(file).read()).toEqual(emptyUsageState());
    let state = beginUsageAllocation(
      emptyUsageState(),
      { allocationId: 'a', gatewayId: 'g', interfaceName: 'irpwg0', entitlementId: 'e', startedAt: snap(0, 0, 0).measuredAt },
      snap(10, 10, 0),
    );
    state = recordUsageSample(state, 'a', snap(110, 60, 5)).state;
    new FileGatewayUsageLedger(file).write(state);
    expect(new FileGatewayUsageLedger(file).read()).toEqual(state);
  });
  it('round-trips allocation ownership and refuses an unknown owner', () => {
    const file = join(dir(), 'usage.json');
    const state = beginUsageAllocation(
      emptyUsageState(),
      {
        allocationId: 'a',
        gatewayId: 'g',
        interfaceName: 'irpwg0',
        owner: 'capacity-provisioning',
        startedAt: snap(0, 0, 0).measuredAt,
      },
      snap(10, 10, 0),
    );
    new FileGatewayUsageLedger(file).write(state);
    expect(new FileGatewayUsageLedger(file).read().allocations['a']?.owner).toBe(
      'capacity-provisioning',
    );
    writeFileSync(
      file,
      JSON.stringify({
        ...state,
        allocations: {
          a: { ...state.allocations['a']!, owner: 'someone-else' },
        },
      }),
    );
    expect(() => new FileGatewayUsageLedger(file).read()).toThrow(/allocation a/);
  });
  it('writes with owner-only permissions', () => {
    const file = join(dir(), 'usage.json');
    new FileGatewayUsageLedger(file).write(emptyUsageState());
    expect(execFileSync('stat', ['-c', '%a', file]).toString().trim()).toBe('600');
  });
  it('refuses an unreadable or invalid ledger instead of reading it as empty', () => {
    const file = join(dir(), 'usage.json');
    writeFileSync(file, '{');
    expect(() => new FileGatewayUsageLedger(file).read()).toThrow();
    writeFileSync(file, JSON.stringify({ schemaVersion: 2, allocations: {}, closedBytes: {} }));
    expect(() => new FileGatewayUsageLedger(file).read()).toThrow(/not valid/);
    writeFileSync(file, JSON.stringify({ schemaVersion: 1, allocations: {}, closedBytes: { e: -1 } }));
    expect(() => new FileGatewayUsageLedger(file).read()).toThrow(/total for e/);
    writeFileSync(file, JSON.stringify({ schemaVersion: 1, allocations: { a: { allocationId: 'a' } }, closedBytes: {} }));
    expect(() => new FileGatewayUsageLedger(file).read()).toThrow(/allocation a/);
  });
  it('refuses to write an invalid state and leaves the previous file intact', () => {
    const file = join(dir(), 'usage.json');
    const ledger = new FileGatewayUsageLedger(file);
    ledger.write(emptyUsageState());
    const before = readFileSync(file, 'utf8');
    expect(() => ledger.write({ schemaVersion: 1, allocations: {}, closedBytes: { e: 1.5 } })).toThrow();
    expect(readFileSync(file, 'utf8')).toBe(before);
    chmodSync(file, 0o600);
  });
});

describe('createFileEntitlementSource', () => {
  const entitlement = {
    entitlementId: 'ent-1',
    tenantId: 't',
    planId: 'p',
    scope: 'bandwidth.mbps.40',
    quotaBytes: 1000,
    usedBytes: 0,
    expiresAt: '2026-12-12T00:00:00.000Z',
    renewal: { autoRenew: false },
    status: 'active',
  };
  const io = (text: string, over: Partial<{ mode: number; uid: number }> = {}): CapacityEvidenceFileIo => ({
    readFile: () => text,
    stat: () => ({ mode: over.mode ?? 0o644, uid: over.uid ?? 0, size: text.length, isFile: () => true }),
    uid: () => 1000,
  });
  const doc = (gateways: unknown) => JSON.stringify({ schemaVersion: 1, gateways });
  const read = (text: string, o?: Partial<{ mode: number; uid: number }>, id = 'gw-1') =>
    createFileEntitlementSource('/etc/irp/entitlement.json', io(text, o))(id);

  it('returns the issued entitlement', () => {
    expect(read(doc({ 'gw-1': entitlement }))).toEqual({ entitlement });
  });
  it('requires an absolute path', () => {
    expect(() => createFileEntitlementSource('rel.json')).toThrow(/absolute/);
  });
  it.each([
    ['writable by others', doc({ 'gw-1': entitlement }), { mode: 0o666 }, /writable by group or others/],
    ['foreign owner', doc({ 'gw-1': entitlement }), { uid: 4242 }, /neither root nor the daemon user/],
    ['invalid JSON', '{', undefined, /not valid JSON/],
    ['wrong schema', JSON.stringify({ schemaVersion: 9, gateways: {} }), undefined, /schemaVersion 1/],
    ['no entry', doc({}), undefined, /no entitlement for gateway gw-1/],
    ['bad status', doc({ 'gw-1': { ...entitlement, status: 'paused' } }), undefined, /status must be/],
    ['bad quota', doc({ 'gw-1': { ...entitlement, quotaBytes: '1000' } }), undefined, /quotaBytes must be a safe integer/],
    ['bad renewal', doc({ 'gw-1': { ...entitlement, renewal: {} } }), undefined, /renewal.autoRenew/],
  ])('is unavailable: %s', (_n, text, over, message) => {
    const result = read(text, over);
    expect('unavailable' in result && result.unavailable).toMatch(message);
  });
});

describe('entitlement configuration', () => {
  const base = { IRP_GATEWAY_SELECTION_ENABLED: '1', IRP_GATEWAY_CAPACITY_EVIDENCE_FILE: '/etc/irp/cap.json' };
  it('reads the entitlement file', () => {
    expect(
      readLinuxGatewaySelectionEnvironment({ ...base, IRP_GATEWAY_ENTITLEMENT_FILE: '/etc/irp/ent.json' }).entitlementFile,
    ).toBe('/etc/irp/ent.json');
  });
  it('is off by default, absolute-only and needs capacity evidence', () => {
    expect(readLinuxGatewaySelectionEnvironment(base).entitlementFile).toBeUndefined();
    expect(() => readLinuxGatewaySelectionEnvironment({ ...base, IRP_GATEWAY_ENTITLEMENT_FILE: 'ent.json' })).toThrow(/absolute/);
    expect(() =>
      readLinuxGatewaySelectionEnvironment({ IRP_GATEWAY_SELECTION_ENABLED: '1', IRP_GATEWAY_ENTITLEMENT_FILE: '/etc/irp/e.json' }),
    ).toThrow(/requires IRP_GATEWAY_CAPACITY_EVIDENCE_FILE/);
  });
  it('refuses a plane that would enforce quota without a durable ledger location', () => {
    const connectivity = {} as never;
    expect(() =>
      createLinuxGatewaySelectionPlane(connectivity, {
        tunnel: {} as never,
        destination: { kind: 'ip', value: '198.51.100.1', family: 'ipv4', port: 443 },
        trustedSourceIds: ['x'],
        entitlementFile: '/etc/irp/e.json',
        capacityEvidenceFile: '/etc/irp/c.json',
      }),
    ).toThrow(/state directory/);
  });
});
