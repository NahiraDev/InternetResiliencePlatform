import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { REQUIRED_SCHEMA_TABLES, checkDatabaseReady } from '@irp/database';
import { buildServer } from './index.js';
import { CapturingEmailSender } from './identity/mailer.js';
import { createPostgresIdentityRepositories } from './identity/postgres.js';
import { createPostgresRemoteClientStore } from './remote-client-store.js';
import { createPostgresSettingsStore } from './durability.js';
import { resolveRemoteClientKeys } from './remote-client-api.js';

/**
 * Issue #411: `/api/v1/ready` must answer 200 with `database: healthy` only after a real authenticated
 * probe of a database that actually carries the versioned schema. A reachable-but-unmigrated database
 * (the placeholder-database failure mode this issue exists to prevent) must degrade to 503.
 *
 * Real PostgreSQL. Requires IRP_TEST_DATABASE_URL (hard failure in CI). Each case uses its own scratch
 * database, created and dropped by this file; no shared or long-lived database is touched.
 */
const adminUrl = process.env.IRP_TEST_DATABASE_URL;
if (!adminUrl && process.env.CI)
  throw new Error('IRP_TEST_DATABASE_URL is required in CI for the PostgreSQL readiness tests.');
const maybe = adminUrl ? describe : describe.skip;

const prismaRoot = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../../packages/database/prisma',
);
const migrationNames = readdirSync(join(prismaRoot, 'migrations'), { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)
  .sort();

const withDb = (url: string, db: string) => {
  const u = new URL(url);
  u.pathname = `/${db}`;
  return u.toString();
};

maybe('readiness reflects the real schema state', () => {
  const suffix = randomUUID().replace(/-/g, '').slice(0, 12);
  const migrated = `irp_ready_ok_${suffix}`;
  const empty = `irp_ready_empty_${suffix}`;
  const servers: { close: () => Promise<unknown> }[] = [];

  const create = async (name: string) => {
    const admin = new pg.Client({ connectionString: adminUrl! });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${name}`);
    await admin.end();
    return withDb(adminUrl!, name);
  };

  beforeAll(async () => {
    const url = await create(migrated);
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    for (const m of migrationNames)
      await c.query(readFileSync(join(prismaRoot, 'migrations', m, 'migration.sql'), 'utf8'));
    await c.end();
    await create(empty); // deliberately left at zero tables
  }, 120_000);

  afterAll(async () => {
    for (const s of servers) await s.close().catch(() => undefined);
    const admin = new pg.Client({ connectionString: adminUrl! });
    await admin.connect();
    for (const name of [migrated, empty])
      await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => undefined);
    await admin.end();
  }, 120_000);

  const serverFor = async (databaseUrl: string) => {
    process.env.DATABASE_URL = databaseUrl;
    const admin = new pg.Client({ connectionString: databaseUrl });
    await admin.connect();
    const sql = new pg.Pool({ connectionString: databaseUrl, max: 2 });
    await admin.end();
    const identity = createPostgresIdentityRepositories(sql as never);
    const server = await buildServer({
      identity,
      remoteClientStore: createPostgresRemoteClientStore(sql as never, resolveRemoteClientKeys()),
      settings: createPostgresSettingsStore(sql as never),
      mailer: new CapturingEmailSender(),
    });
    await server.ready();
    servers.push({ close: async () => sql.end() });
    return server;
  };

  it('degrades when the database is reachable but the schema is not deployed', async () => {
    const client = new pg.Pool({ connectionString: withDb(adminUrl!, empty), max: 1 });
    await expect(
      checkDatabaseReady({
        async $queryRaw(strings, ...values) {
          const text = strings.reduce(
            (acc, part, i) => `${acc}${part}${i < values.length ? `$${i + 1}` : ''}`,
            '',
          );
          const res = await client.query(text, values);
          return res.rows;
        },
      }),
    ).rejects.toThrow(/schema is not deployed/);
    await client.end();

    const server = await serverFor(withDb(adminUrl!, empty));
    const res = await server.inject({ method: 'GET', url: '/api/v1/ready' });
    expect(res.statusCode).toBe(503);
    expect(res.json().data.checks.database).toBe('degraded');
    expect(res.json().data.checks.api).toBe('healthy');
    // /live and /health must stay up so an orchestrator does not kill a process that can recover.
    expect((await server.inject({ method: 'GET', url: '/api/v1/live' })).statusCode).toBe(200);
    expect((await server.inject({ method: 'GET', url: '/api/v1/health' })).statusCode).toBe(200);
    expect((await server.inject({ method: 'GET', url: '/api/v1/metrics' })).body).toContain(
      'irp_dependency_ready{dependency="postgresql"} 0',
    );
  }, 120_000);

  it('reports healthy only after the migrated database answers the probe, naming every required table', async () => {
    const server = await serverFor(withDb(adminUrl!, migrated));
    const res = await server.inject({ method: 'GET', url: '/api/v1/ready' });
    expect(res.statusCode).toBe(200);
    const body = res.json().data;
    expect(body.checks.database).toBe('healthy');
    expect(typeof body.diagnostics.databaseLatencyMs).toBe('number');
    const metrics = await server.inject({ method: 'GET', url: '/api/v1/metrics' });
    expect(metrics.body).toContain('irp_dependency_ready{dependency="postgresql"} 1');
    // The probe covers one canonical table per durable subsystem.
    expect(REQUIRED_SCHEMA_TABLES.length).toBeGreaterThan(5);
    const c = new pg.Client({ connectionString: withDb(adminUrl!, migrated) });
    await c.connect();
    for (const table of REQUIRED_SCHEMA_TABLES) {
      const found = await c.query('select to_regclass($1) as reg', [`public."${table}"`]);
      expect(found.rows[0].reg, `${table} should exist after migrate deploy`).not.toBeNull();
    }
    await c.end();
  }, 120_000);
});
