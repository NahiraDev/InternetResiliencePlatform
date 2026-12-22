import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { JwtService } from '@irp/auth';
import { mapErrorToHttp } from '@irp/core';
import { createSqlClient, type SqlClient } from '@irp/database';
import { registerDeviceCommandRoutes } from './device-command-api.js';
import {
  createMemoryDeviceCommandStore,
  createPostgresDeviceCommandStore,
  type DeviceCommandStore,
} from './device-command-store.js';
import { registerRemoteClientRoutes } from './remote-client-api.js';
import {
  createMemoryRemoteClientStore,
  createPostgresRemoteClientStore,
  type RemoteClientStore,
} from './remote-client-store.js';

const jwtSecret = 'j'.repeat(48);
const keys = { credentialKey: 'c'.repeat(48), refreshKey: 'r'.repeat(48) };
const adminToken = () =>
  new JwtService(jwtSecret, 'irp').sign({
    sub: 'admin-1',
    roles: ['platform_admin'],
    scopes: ['runtime.admin'],
    type: 'access',
    ttlSeconds: 900,
  });
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

const build = async (
  clients: RemoteClientStore,
  commands: DeviceCommandStore,
): Promise<FastifyInstance> => {
  const app = Fastify({ logger: false });
  app.setErrorHandler((error, _request, reply) => {
    // The production server maps validation failures to 400 (apps/api/src/index.ts); mirror that here.
    if (error instanceof z.ZodError)
      return reply.status(400).send({ success: false, error: 'validation' });
    const mapped = mapErrorToHttp(error);
    reply.status(mapped.statusCode).send(mapped.body);
  });
  registerRemoteClientRoutes(app, { jwtSecret, ...keys, store: clients });
  registerDeviceCommandRoutes(app, { jwtSecret, ...keys, clients, commandStore: commands });
  await app.ready();
  return app;
};

const call = (
  app: FastifyInstance,
  method: 'GET' | 'POST',
  url: string,
  payload?: unknown,
  headers: Record<string, string> = {},
) =>
  app.inject({
    method,
    url,
    ...(payload === undefined ? {} : { payload: payload as object }),
    headers,
  });

const enroll = async (app: FastifyInstance, scopes: string[]) =>
  (
    await call(
      app,
      'POST',
      '/api/v1/auth/remote/devices/enroll',
      { platform: 'linux', label: 'lab-device', scopes },
      bearer(adminToken()),
    )
  ).json().data as { credentialId: string; deviceId: string; secret: string };

const deviceToken = async (
  app: FastifyInstance,
  device: { credentialId: string; secret: string },
) =>
  (
    await call(app, 'POST', '/api/v1/auth/remote/token', {
      credentialId: device.credentialId,
      secret: device.secret,
    })
  ).json().data.accessToken as string;

const queue = (app: FastifyInstance, deviceId: string, body: unknown) =>
  call(app, 'POST', `/api/v1/remote/devices/${deviceId}/commands`, body, bearer(adminToken()));
const pull = (app: FastifyInstance, token: string) =>
  call(app, 'POST', '/api/v1/remote/commands/pull', {}, bearer(token));

/** The behavior every store must have; run against memory here and against PostgreSQL below. */
const storeContract = (
  make: () => Promise<{ clients: RemoteClientStore; commands: DeviceCommandStore }>,
) => {
  it('queues, leases and completes a command for the enrolled device only', async () => {
    const { clients, commands } = await make();
    const app = await build(clients, commands);
    const device = await enroll(app, ['runtime.read', 'commands.pull']);
    const other = await enroll(app, ['runtime.read', 'commands.pull']);
    const token = await deviceToken(app, device);
    const otherToken = await deviceToken(app, other);

    const created = await queue(app, device.deviceId, { type: 'report-status' });
    expect(created.statusCode).toBe(201);
    const id = created.json().data.id as string;

    // Another device sees nothing and cannot acknowledge someone else's command.
    expect((await pull(app, otherToken)).json().data).toBeNull();
    const stolen = await call(
      app,
      'POST',
      `/api/v1/remote/commands/${id}/result`,
      { status: 'succeeded' },
      bearer(otherToken),
    );
    expect(stolen.statusCode).toBe(404);

    const leased = (await pull(app, token)).json().data;
    expect(leased).toMatchObject({ id, type: 'report-status', status: 'leased', attempts: 1 });
    // A leased command is not handed out a second time.
    expect((await pull(app, token)).json().data).toBeNull();

    const done = await call(
      app,
      'POST',
      `/api/v1/remote/commands/${id}/result`,
      { status: 'succeeded', result: { uplinks: 2 } },
      bearer(token),
    );
    expect(done.statusCode).toBe(200);
    // A repeated acknowledgement is refused rather than overwriting the result.
    const again = await call(
      app,
      'POST',
      `/api/v1/remote/commands/${id}/result`,
      { status: 'failed' },
      bearer(token),
    );
    expect(again.statusCode).toBe(404);
    expect(await commands.get(id)).toMatchObject({ status: 'succeeded', result: { uplinks: 2 } });

    const listed = await call(
      app,
      'GET',
      `/api/v1/remote/devices/${device.deviceId}/commands`,
      undefined,
      bearer(adminToken()),
    );
    expect(listed.json().data).toHaveLength(1);
    const audit = (await clients.listAudit()).map((event) => event.action);
    expect(audit).toEqual(
      expect.arrayContaining(['command.enqueued', 'command.leased', 'command.completed']),
    );
    await app.close();
  });

  it('refuses anything outside the allowlist, bad payloads and non-administrators', async () => {
    const { clients, commands } = await make();
    const app = await build(clients, commands);
    const device = await enroll(app, ['runtime.read', 'commands.pull']);
    const token = await deviceToken(app, device);

    expect(
      (await queue(app, device.deviceId, { type: 'run-shell', payload: { cmd: 'id' } })).statusCode,
    ).toBe(400);
    expect((await queue(app, device.deviceId, { type: 'revert-gateway' })).statusCode).toBe(400);
    expect(
      (
        await queue(app, device.deviceId, {
          type: 'revert-gateway',
          payload: { gatewayId: 'g1', extra: true },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (await queue(app, device.deviceId, { type: 'revert-gateway', payload: { gatewayId: 'g1' } }))
        .statusCode,
    ).toBe(201);
    // A device cannot queue commands (not even for itself), and anonymous callers are rejected.
    expect(
      (
        await call(
          app,
          'POST',
          `/api/v1/remote/devices/${device.deviceId}/commands`,
          { type: 'report-status' },
          bearer(token),
        )
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await call(app, 'POST', `/api/v1/remote/devices/${device.deviceId}/commands`, {
          type: 'report-status',
        })
      ).statusCode,
    ).toBe(401);
    expect((await call(app, 'POST', '/api/v1/remote/commands/pull', {})).statusCode).toBe(401);
    await app.close();
  });

  it('only devices enrolled with the commands.pull scope can receive or pull commands', async () => {
    const { clients, commands } = await make();
    const app = await build(clients, commands);
    const plain = await enroll(app, ['runtime.read']);
    expect((await queue(app, plain.deviceId, { type: 'report-status' })).statusCode).toBe(404);
    expect((await queue(app, 'no-such-device', { type: 'report-status' })).statusCode).toBe(404);
    const plainToken = await deviceToken(app, plain);
    expect((await pull(app, plainToken)).statusCode).toBe(403);
    await app.close();
  });

  it('stops serving a revoked device immediately and drops its queued work from reach', async () => {
    const { clients, commands } = await make();
    const app = await build(clients, commands);
    const device = await enroll(app, ['runtime.read', 'commands.pull']);
    const token = await deviceToken(app, device);
    expect((await queue(app, device.deviceId, { type: 'refresh-probes' })).statusCode).toBe(201);
    const revoked = await call(
      app,
      'POST',
      `/api/v1/auth/remote/devices/${device.credentialId}/revoke`,
      {},
      bearer(adminToken()),
    );
    expect(revoked.statusCode).toBe(200);
    // The 15-minute access token is still cryptographically valid, but the device is not served.
    expect((await pull(app, token)).statusCode).toBe(401);
    expect((await queue(app, device.deviceId, { type: 'report-status' })).statusCode).toBe(404);
    await app.close();
  });
};

describe('device command queue (in-memory development store)', () => {
  storeContract(async () => ({
    clients: createMemoryRemoteClientStore(keys),
    commands: createMemoryDeviceCommandStore(),
  }));

  it('retries an unacknowledged lease a bounded number of times, then fails it', async () => {
    let now = Date.parse('2026-12-08T00:00:00Z');
    const commands = createMemoryDeviceCommandStore(() => now);
    const created = await commands.enqueue({
      deviceId: 'd1',
      type: 'report-status',
      createdBy: 'a',
      ttlSeconds: 3600,
      maxAttempts: 2,
    });
    expect((await commands.lease('d1', 30))?.attempts).toBe(1);
    expect(await commands.lease('d1', 30)).toBeNull(); // lease still running
    now += 31_000;
    expect((await commands.lease('d1', 30))?.attempts).toBe(2); // retried after the lease expired
    now += 31_000;
    expect(await commands.lease('d1', 30)).toBeNull(); // attempts exhausted
    expect(await commands.get(created.id)).toMatchObject({
      status: 'failed',
      result: { error: 'lease-expired' },
    });
  });

  it('expires queued commands that were never picked up and refuses a late acknowledgement', async () => {
    let now = Date.parse('2026-12-08T00:00:00Z');
    const commands = createMemoryDeviceCommandStore(() => now);
    const stale = await commands.enqueue({
      deviceId: 'd1',
      type: 'report-status',
      createdBy: 'a',
      ttlSeconds: 60,
    });
    now += 61_000;
    expect(await commands.lease('d1')).toBeNull();
    expect((await commands.get(stale.id))?.status).toBe('expired');
    const live = await commands.enqueue({
      deviceId: 'd1',
      type: 'report-status',
      createdBy: 'a',
      ttlSeconds: 3600,
    });
    await commands.lease('d1', 30);
    now += 31_000;
    expect(await commands.complete('d1', live.id, { status: 'succeeded' })).toBeNull();
  });
});

const adminUrl = process.env.IRP_TEST_DATABASE_URL;
if (!adminUrl && process.env.CI)
  throw new Error('IRP_TEST_DATABASE_URL is required in CI for the PostgreSQL integration tests.');
const maybe = adminUrl ? describe : describe.skip;

const root = join(dirname(fileURLToPath(import.meta.url)), '../../../packages/database/prisma');
const migrationNames = readdirSync(join(root, 'migrations'), { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)
  .sort();
const withDb = (url: string, db: string) => {
  const u = new URL(url);
  u.pathname = `/${db}`;
  return u.toString();
};

maybe('device command queue (real PostgreSQL)', () => {
  const dbName = `irp_cmd_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  let url = '';
  const pools: SqlClient[] = [];
  /** A fresh "process": its own pool and stores. */
  const instance = async () => {
    const sql = createSqlClient(url, { max: 6 });
    pools.push(sql);
    return {
      sql,
      clients: createPostgresRemoteClientStore(sql, keys),
      commands: createPostgresDeviceCommandStore(sql),
    };
  };

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${dbName}`);
    await admin.end();
    url = withDb(adminUrl!, dbName);
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    for (const m of migrationNames)
      await c.query(readFileSync(join(root, 'migrations', m, 'migration.sql'), 'utf8'));
    await c.end();
  }, 60_000);
  afterAll(async () => {
    await Promise.allSettled(pools.map((p) => p.end()));
    const admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin.end();
  }, 60_000);

  storeContract(async () => {
    const { clients, commands } = await instance();
    return { clients, commands };
  });

  it('hands one command to exactly one of many concurrent pollers on different instances', async () => {
    const instances = await Promise.all([instance(), instance(), instance()]);
    const first = await instances[0]!.commands.enqueue({
      deviceId: 'race-device',
      type: 'report-status',
      createdBy: 'a',
      ttlSeconds: 600,
    });
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) => instances[i % 3]!.commands.lease('race-device', 60)),
    );
    const winners = results.filter(Boolean);
    expect(winners).toHaveLength(1);
    expect(winners[0]!.id).toBe(first.id);
    expect(winners[0]!.attempts).toBe(1);
  });

  it('keeps commands across a restart and retries a lease that expired while the device was down', async () => {
    const before = await instance();
    const created = await before.commands.enqueue({
      deviceId: 'restart-device',
      type: 'refresh-probes',
      createdBy: 'a',
      ttlSeconds: 600,
      maxAttempts: 2,
    });
    expect((await before.commands.lease('restart-device', 1))?.attempts).toBe(1);
    await before.sql.end();

    const after = await instance(); // new pool, new store: nothing in process memory
    expect((await after.commands.get(created.id))?.status).toBe('leased');
    await new Promise((resolve) => setTimeout(resolve, 1_300));
    expect((await after.commands.lease('restart-device', 1))?.attempts).toBe(2);
    await new Promise((resolve) => setTimeout(resolve, 1_300));
    expect(await after.commands.lease('restart-device', 1)).toBeNull();
    expect(await after.commands.get(created.id)).toMatchObject({
      status: 'failed',
      result: { error: 'lease-expired' },
    });
  });

  it('rejects a command type outside the allowlist at the database, not only in the API', async () => {
    const { sql } = await instance();
    await expect(
      sql.query(
        `INSERT INTO "DeviceCommand" ("deviceId","type","createdBy","expiresAt") VALUES ('d','run-shell','a', now())`,
      ),
    ).rejects.toThrow(/DeviceCommand_type_check/);
  });
});
