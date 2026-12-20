import Fastify, { type FastifyInstance } from 'fastify';
import { describe, expect, it } from 'vitest';
import { JwtService } from '@irp/auth';
import { mapErrorToHttp } from '@irp/core';
import { registerDevicePolicyRoutes } from './device-policy-api.js';
import { createMemoryDevicePolicyStore } from './device-policy-store.js';
import {
  createMemoryRemoteClientStore,
  type RemoteClientStore,
} from './remote-client-store.js';

const jwtSecret = 'j'.repeat(48);
const keys = { credentialKey: 'c'.repeat(48), refreshKey: 'r'.repeat(48) };
const jwt = new JwtService(jwtSecret, 'irp');
const adminToken = () =>
  jwt.sign({
    sub: 'admin-1',
    roles: ['platform_admin'],
    scopes: ['runtime.execute'],
    type: 'access',
    ttlSeconds: 900,
  });
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

const build = async (
  clients: RemoteClientStore,
  store = createMemoryDevicePolicyStore(),
): Promise<FastifyInstance> => {
  const app = Fastify({ logger: false });
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof Error && error.name === 'ZodError')
      return reply.status(400).send({ success: false, error: 'validation' });
    const mapped = mapErrorToHttp(error);
    reply.status(mapped.statusCode).send(mapped.body);
  });
  registerDevicePolicyRoutes(app, {
    jwtSecret,
    ...keys,
    clients,
    policyStore: store,
  });
  await app.ready();
  return app;
};

const enrollDevice = async (clients: RemoteClientStore, deviceId: string) => {
  const { issued } = await clients.issueCredential({
    platform: 'linux',
    deviceId,
    label: 'lab-device',
    scopes: ['runtime.read'],
  });
  const token = jwt.sign({
    sub: issued.deviceId,
    roles: ['remote_client'],
    scopes: ['runtime.read'],
    type: 'access',
    ttlSeconds: 900,
    sessionId: issued.credentialId,
  });
  return { issued, token };
};

describe('device policy API', () => {
  it('defaults to false, versioned writes, isolates devices and denies device writes', async () => {
    const clients = createMemoryRemoteClientStore(keys);
    const store = createMemoryDevicePolicyStore();
    const app = await build(clients, store);
    const device = await enrollDevice(clients, 'device-1');
    const other = await enrollDevice(clients, 'device-2');

    const initial = await app.inject({
      method: 'GET',
      url: '/api/v1/remote/devices/device-1/policy',
      headers: bearer(device.token),
    });
    expect(initial.statusCode).toBe(200);
    expect(initial.json().data).toMatchObject({
      deviceId: 'device-1',
      autonomousMode: false,
      policyVersion: 0,
    });

    const write = await app.inject({
      method: 'POST',
      url: '/api/v1/remote/devices/device-1/policy',
      headers: bearer(adminToken()),
      payload: { autonomousMode: true },
    });
    expect(write.statusCode).toBe(200);
    expect(write.json().data).toMatchObject({
      autonomousMode: true,
      policyVersion: 1,
      updatedBy: 'admin-1',
    });

    const read = await app.inject({
      method: 'GET',
      url: '/api/v1/remote/devices/device-1/policy',
      headers: bearer(device.token),
    });
    expect(read.json().data.autonomousMode).toBe(true);

    const update = await app.inject({
      method: 'POST',
      url: '/api/v1/remote/devices/device-1/policy',
      headers: bearer(adminToken()),
      payload: { autonomousMode: false },
    });
    expect(update.json().data.policyVersion).toBe(2);

    // Another device cannot read this device's policy, and its own policy is independent.
    const stolen = await app.inject({
      method: 'GET',
      url: '/api/v1/remote/devices/device-1/policy',
      headers: bearer(other.token),
    });
    expect(stolen.statusCode).toBe(403);
    const own = await app.inject({
      method: 'GET',
      url: '/api/v1/remote/devices/device-2/policy',
      headers: bearer(other.token),
    });
    expect(own.json().data.autonomousMode).toBe(false);
    expect(own.json().data.policyVersion).toBe(0);

    // Device tokens are read-only.
    const denied = await app.inject({
      method: 'POST',
      url: '/api/v1/remote/devices/device-1/policy',
      headers: bearer(device.token),
      payload: { autonomousMode: true },
    });
    expect(denied.statusCode).toBe(403);

    // Unknown/revoked devices cannot receive a policy write.
    const unknown = await app.inject({
      method: 'POST',
      url: '/api/v1/remote/devices/no-such-device/policy',
      headers: bearer(adminToken()),
      payload: { autonomousMode: true },
    });
    expect(unknown.statusCode).toBe(404);

    // Strict body validation.
    const invalid = await app.inject({
      method: 'POST',
      url: '/api/v1/remote/devices/device-1/policy',
      headers: bearer(adminToken()),
      payload: { autonomousMode: true, extra: true },
    });
    expect(invalid.statusCode).toBe(400);

    const audit = (await clients.listAudit()).map((event) => event.action);
    expect(audit.filter((action) => action === 'policy.updated')).toHaveLength(2);
    await app.close();
  });
});
