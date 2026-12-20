import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSqlClient, type SqlClient } from '@irp/database';
import {
  createMemoryDevicePolicyStore,
  createPostgresDevicePolicyStore,
  type DevicePolicyStore,
} from './device-policy-store.js';

const prismaRoot = join(dirname(fileURLToPath(import.meta.url)), '../../../packages/database/prisma');
const migrationNames = readdirSync(join(prismaRoot, 'migrations'), { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)
  .sort();

const storeContract = (make: () => Promise<DevicePolicyStore>) => {
  it('stores per-device policy and increments the version on every update', async () => {
    const store = await make();
    expect(await store.get('device-a')).toBeNull();

    const first = await store.upsert('device-a', {
      autonomousMode: true,
      updatedBy: 'admin-1',
    });
    expect(first).toMatchObject({
      deviceId: 'device-a',
      autonomousMode: true,
      policyVersion: 1,
      updatedBy: 'admin-1',
    });
    const second = await store.upsert('device-a', {
      autonomousMode: false,
      updatedBy: 'admin-2',
    });
    expect(second).toMatchObject({
      deviceId: 'device-a',
      autonomousMode: false,
      policyVersion: 2,
      updatedBy: 'admin-2',
    });
    expect(Date.parse(second.updatedAt)).toBeGreaterThanOrEqual(Date.parse(first.updatedAt));

    // Another device's policy is independent.
    const other = await store.upsert('device-b', {
      autonomousMode: true,
      updatedBy: 'admin-1',
    });
    expect(other.policyVersion).toBe(1);
    expect((await store.get('device-a'))?.autonomousMode).toBe(false);
  });
};

describe('device policy store (development memory)', () => {
  storeContract(async () => createMemoryDevicePolicyStore());
});

const adminUrl = process.env.IRP_TEST_DATABASE_URL ?? '';
if (!adminUrl && process.env.CI)
  throw new Error('IRP_TEST_DATABASE_URL is required in CI for the device policy store tests.');
const maybe = adminUrl ? describe : describe.skip;

const withDb = (url: string, db: string) => {
  const u = new URL(url);
  u.pathname = `/${db}`;
  return u.toString();
};

maybe('device policy store (real PostgreSQL)', () => {
  const dbName = `irp_policy_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  let url = '';
  const pools: SqlClient[] = [];
  const instance = async () => {
    const sql = createSqlClient(url, { max: 4 });
    pools.push(sql);
    return { sql, store: createPostgresDevicePolicyStore(sql) };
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

  it('keeps policies across a restart and enforces version/update constraints', async () => {
    const before = await instance();
    const saved = await before.store.upsert('durable-policy', {
      autonomousMode: false,
      updatedBy: 'admin-1',
    });
    await before.sql.end();

    const after = await instance();
    expect(await after.store.get('durable-policy')).toEqual(saved);
    await expect(
      after.sql.query(
        `UPDATE "DevicePolicy" SET "policyVersion" = 0 WHERE "deviceId" = 'durable-policy'`,
      ),
    ).rejects.toThrow(/DevicePolicy_policyVersion_check/);
    await expect(
      after.sql.query(
        `UPDATE "DevicePolicy" SET "updatedBy" = '' WHERE "deviceId" = 'durable-policy'`,
      ),
    ).rejects.toThrow(/DevicePolicy_updatedBy_check/);
  });

  it('rolls back cleanly and re-applies the migration', async () => {
    const { sql } = await instance();
    const down = readFileSync(
      join(prismaRoot, 'rollbacks', '20261222000000_device_policies.down.sql'),
      'utf8',
    );
    await sql.query(down);
    const gone = await sql.query<{ reg: string | null }>(
      `SELECT to_regclass('"DevicePolicy"')::text AS reg`,
    );
    expect(gone[0]!.reg).toBeNull();
    await sql.query(
      readFileSync(
        join(prismaRoot, 'migrations', '20261222000000_device_policies', 'migration.sql'),
        'utf8',
      ),
    );
    const back = await sql.query<{ reg: string | null }>(
      `SELECT to_regclass('"DevicePolicy"')::text AS reg`,
    );
    expect(back[0]!.reg).toBe('"DevicePolicy"');
  });
});
