import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSqlClient, type SqlClient } from '@irp/database';
import {
  createMemoryDeviceTelemetryStore,
  createPostgresDeviceTelemetryStore,
  type DeviceTelemetryReport,
  type DeviceTelemetryStore,
} from './device-telemetry-store.js';

const prismaRoot = join(dirname(fileURLToPath(import.meta.url)), '../../../packages/database/prisma');
const migrationNames = readdirSync(join(prismaRoot, 'migrations'), { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)
  .sort();

const report = (overrides: Partial<DeviceTelemetryReport> = {}): DeviceTelemetryReport => ({
  deviceId: 'device-a',
  connection: 'online',
  interfaceCount: 2,
  defaultRouteAvailable: true,
  dnsReachable: true,
  sampleCount: 4,
  availabilityPercent: 100,
  medianLatencyMs: 18.5,
  packetLossPercent: 0,
  capturedAt: '2026-12-20T10:00:00.000Z',
  ...overrides,
});

/** Behavior every DeviceTelemetryStore implementation must have. */
const storeContract = (make: () => Promise<DeviceTelemetryStore>) => {
  it('returns null until the device reports, then stores and replaces its latest report', async () => {
    const store = await make();
    expect(await store.get('device-a')).toBeNull();

    const first = await store.save(report());
    expect(first).toMatchObject({
      ...report(),
      capturedAt: '2026-12-20T10:00:00.000Z',
    });
    expect(first.reportedAt).toBeTypeOf('string');
    expect(Number.isFinite(Date.parse(first.reportedAt))).toBe(true);

    const second = await store.save(
      report({
        connection: 'degraded',
        interfaceCount: 1,
        defaultRouteAvailable: false,
        dnsReachable: false,
        sampleCount: 10,
        availabilityPercent: 70,
        medianLatencyMs: null,
        packetLossPercent: 30,
        capturedAt: '2026-12-20T11:00:00.000Z',
      }),
    );
    expect(second.deviceId).toBe('device-a');
    expect(second.connection).toBe('degraded');
    expect(second.medianLatencyMs).toBeNull();
    expect(Date.parse(second.reportedAt)).toBeGreaterThanOrEqual(Date.parse(first.reportedAt));

    const latest = await store.get('device-a');
    expect(latest).toEqual(second);

    // Another device's report is independent.
    await store.save(report({ deviceId: 'device-b', connection: 'offline', availabilityPercent: 0, packetLossPercent: 100, medianLatencyMs: null }));
    expect((await store.get('device-b'))?.connection).toBe('offline');
    expect((await store.get('device-a'))?.connection).toBe('degraded');
  });
};

describe('device telemetry store (development memory)', () => {
  storeContract(async () => createMemoryDeviceTelemetryStore());
});

const adminUrl = process.env.IRP_TEST_DATABASE_URL ?? '';
if (!adminUrl && process.env.CI)
  throw new Error('IRP_TEST_DATABASE_URL is required in CI for the device telemetry store tests.');
const maybe = adminUrl ? describe : describe.skip;

const withDb = (url: string, db: string) => {
  const u = new URL(url);
  u.pathname = `/${db}`;
  return u.toString();
};

maybe('device telemetry store (real PostgreSQL)', () => {
  const dbName = `irp_tel_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  let url = '';
  const pools: SqlClient[] = [];
  const instance = async () => {
    const sql = createSqlClient(url, { max: 4 });
    pools.push(sql);
    return { sql, store: createPostgresDeviceTelemetryStore(sql) };
  };

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${dbName}`);
    await admin.end();
    url = withDb(adminUrl, dbName);
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    for (const m of migrationNames)
      await c.query(readFileSync(join(prismaRoot, 'migrations', m, 'migration.sql'), 'utf8'));
    await c.end();
  }, 60_000);

  afterAll(async () => {
    await Promise.allSettled(pools.map((p) => p.end()));
    const admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin.end();
  }, 60_000);

  storeContract(async () => (await instance()).store);

  it('keeps the latest report across a restart and enforces measurement constraints in the database', async () => {
    const before = await instance();
    const saved = await before.store.save(
      report({ deviceId: 'durable-device', packetLossPercent: 25, availabilityPercent: 75 }),
    );
    await before.sql.end();

    const after = await instance();
    expect(await after.store.get('durable-device')).toEqual(saved);

    await expect(
      after.sql.query(
        `INSERT INTO "DeviceTelemetry" ("deviceId","connection","interfaceCount","defaultRouteAvailable","dnsReachable","sampleCount","availabilityPercent","medianLatencyMs","packetLossPercent","capturedAt")
         VALUES ('bad-type', 'telepathic', 1, true, true, 1, 100, 1, 0, now())`,
      ),
    ).rejects.toThrow(/DeviceTelemetry_connection_check/);
    await expect(
      after.sql.query(
        `INSERT INTO "DeviceTelemetry" ("deviceId","connection","interfaceCount","defaultRouteAvailable","dnsReachable","sampleCount","availabilityPercent","medianLatencyMs","packetLossPercent","capturedAt")
         VALUES ('bad-percent', 'online', 1, true, true, 1, 150, 1, 0, now())`,
      ),
    ).rejects.toThrow(/DeviceTelemetry_availabilityPercent_check/);
  });

  it('rolls back cleanly and re-applies the migration', async () => {
    const { sql } = await instance();
    const down = readFileSync(
      join(prismaRoot, 'rollbacks', '20261221000000_device_telemetry.down.sql'),
      'utf8',
    );
    await sql.query(down);
    const gone = await sql.query<{ reg: string | null }>(
      `SELECT to_regclass('"DeviceTelemetry"')::text AS reg`,
    );
    expect(gone[0]!.reg).toBeNull();

    const up = readFileSync(
      join(prismaRoot, 'migrations', '20261221000000_device_telemetry', 'migration.sql'),
      'utf8',
    );
    await sql.query(up);
    const store = createPostgresDeviceTelemetryStore(sql);
    const saved = await store.save(report({ deviceId: 'after-rollback' }));
    expect((await store.get('after-rollback'))?.deviceId).toBe('after-rollback');
    expect(saved.connection).toBe('online');
  });
});
