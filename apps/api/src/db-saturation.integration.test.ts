import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPrismaClient, createSqlClient, type SqlClient } from '@irp/database';
import { buildServer } from './index.js';
import { CapturingEmailSender } from './identity/mailer.js';
import { createPostgresIdentityRepositories } from './identity/postgres.js';
import { createPostgresRemoteClientStore } from './remote-client-store.js';
import { createPostgresSettingsStore } from './durability.js';
import { resolveRemoteClientKeys } from './remote-client-api.js';
import { createPostgresDeviceCommandStore } from './device-command-store.js';
import { createPostgresDeviceTelemetryStore } from './device-telemetry-store.js';

/**
 * Issue #411: when every database connection is busy the API must answer quickly with an error status,
 * never hang. Real PostgreSQL, deliberately tiny pools. Requires IRP_TEST_DATABASE_URL (hard failure in CI).
 */
const adminUrl = process.env.IRP_TEST_DATABASE_URL;
if (!adminUrl && process.env.CI)
  throw new Error('IRP_TEST_DATABASE_URL is required in CI for the PostgreSQL integration tests.');
const maybe = adminUrl ? describe : describe.skip;

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), '../../../packages/database/prisma/migrations');
const withDb = (url: string, db: string) => {
  const u = new URL(url);
  u.pathname = `/${db}`;
  return u.toString();
};
const timed = async <T>(fn: () => Promise<T>) => {
  const start = Date.now();
  const value = await fn();
  return { value, ms: Date.now() - start };
};

maybe('database saturation returns errors, never hangs', () => {
  const dbName = `irp_sat_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  let url = '';
  const pools: SqlClient[] = [];

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${dbName}`);
    await admin.end();
    url = withDb(adminUrl!, dbName);
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    for (const m of readdirSync(migrationsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort())
      await c.query(readFileSync(join(migrationsDir, m, 'migration.sql'), 'utf8'));
    await c.end();
  }, 60_000);
  afterAll(async () => {
    await Promise.allSettled(pools.map((p) => p.end()));
    const admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin.end();
  }, 60_000);

  it('SqlClient: a saturated pool rejects within the connection timeout', async () => {
    const sql = createSqlClient(url, { max: 2, connectionTimeoutMs: 300 });
    pools.push(sql);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const holders = [1, 2].map(() => sql.transaction(async () => gate));
    await new Promise((r) => setTimeout(r, 150)); // both connections are now checked out
    const { value, ms } = await timed(() => sql.query('select 1').then(() => 'ok', (e: Error) => e.message));
    expect(value).toMatch(/timeout/i);
    expect(ms).toBeLessThan(1500);
    release();
    await Promise.all(holders);
    expect(await sql.query('select 1 as ok')).toEqual([{ ok: 1 }]); // recovers once connections free up
  }, 30_000);

  it('Prisma-style client (used by history, intents, notifications) also times out instead of waiting forever', async () => {
    const db = createPrismaClient(url, { max: 1, connectionTimeoutMs: 300 });
    const slow = db.$queryRaw`select pg_sleep(3)`; // holds the only connection
    await new Promise((r) => setTimeout(r, 150));
    const { value, ms } = await timed(() => db.$queryRaw`select 1`.then(() => 'ok', (e: Error) => e.message));
    expect(value).toMatch(/timeout/i);
    expect(ms).toBeLessThan(1500);
    await slow;
    await db.$disconnect();
  }, 30_000);

  it('API: login and /ready answer 5xx quickly while the identity pool is exhausted, then recover', async () => {
    const sql = createSqlClient(url, { max: 2, connectionTimeoutMs: 300 });
    pools.push(sql);
    const app = await buildServer({
      identity: createPostgresIdentityRepositories(sql),
      mailer: new CapturingEmailSender(),
      remoteClientStore: createPostgresRemoteClientStore(sql, resolveRemoteClientKeys()),
      settings: createPostgresSettingsStore(sql),
      deviceCommandStore: createPostgresDeviceCommandStore(sql),
      deviceTelemetryStore: createPostgresDeviceTelemetryStore(sql),
    });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const holders = [1, 2].map(() => sql.transaction(async () => gate));
    await new Promise((r) => setTimeout(r, 150));

    const ready = await timed(() => app.inject({ method: 'GET', url: '/api/v1/ready' }));
    expect(ready.value.statusCode).toBe(503);
    expect(ready.ms).toBeLessThan(3000);

    const login = await timed(() =>
      app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        remoteAddress: '10.8.8.8',
        payload: { email: 'nobody@example.com', password: 'Production12345' },
      }),
    );
    expect(login.value.statusCode).toBe(503);
    expect(login.ms).toBeLessThan(3000);

    release();
    await Promise.all(holders);
    expect((await app.inject({ method: 'GET', url: '/api/v1/ready' })).statusCode).toBe(200);
    await app.close();
  }, 30_000);

  it('production composition shares one bounded pool across every route and reports pool metrics', async () => {
    // Close pools left open by earlier tests so pg_stat_activity only sees this app's pool.
    await Promise.allSettled(pools.splice(0).map((pool) => pool.end()));
    await new Promise((resolve) => setTimeout(resolve, 150));
    const previousDatabaseUrl = process.env.DATABASE_URL;
    const previousPoolMax = process.env.IRP_DB_POOL_MAX;
    process.env.DATABASE_URL = url;
    process.env.IRP_DB_POOL_MAX = '2';
    const admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    const appUser = decodeURIComponent(new URL(adminUrl!).username);
    let app: Awaited<ReturnType<typeof buildServer>> | undefined;
    try {
      app = await buildServer({ mailer: new CapturingEmailSender() });
      let peak = 0;
      const sampler = (async () => {
        for (let i = 0; i < 25; i += 1) {
          const result = await admin.query<{ n: number }>(
            `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1 AND usename = $2`,
            [dbName, appUser],
          );
          peak = Math.max(peak, result.rows[0]?.n ?? 0);
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      })();
      const responses = await Promise.all(
        Array.from({ length: 40 }, () => app!.inject({ method: 'GET', url: '/api/v1/ready' })),
      );
      await sampler;
      expect(responses.every((response) => response.statusCode === 200)).toBe(true);
      expect(peak).toBeGreaterThan(0);
      // One shared pool capped at IRP_DB_POOL_MAX: no route opens its own pool.
      expect(peak).toBeLessThanOrEqual(2);

      const metrics = await app.inject({ method: 'GET', url: '/api/v1/metrics' });
      expect(metrics.statusCode).toBe(200);
      expect(metrics.body).toContain('irp_dependency_pool_max{dependency="postgresql"} 2');
      expect(metrics.body).toMatch(
        /irp_dependency_pool_connections\{dependency="postgresql",state="total"\} [012](\.\d+)?/,
      );
    } finally {
      await app?.close();
      await admin.end();
      if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previousDatabaseUrl;
      if (previousPoolMax === undefined) delete process.env.IRP_DB_POOL_MAX;
      else process.env.IRP_DB_POOL_MAX = previousPoolMax;
    }
  }, 30_000);
});
