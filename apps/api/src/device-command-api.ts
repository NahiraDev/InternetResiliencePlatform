import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { JwtService, RbacAuthorization } from '@irp/auth';
import { ForbiddenAppError, NotFoundAppError, UnauthorizedAppError } from '@irp/core';
import { requireDurableOrDevelopment } from './durability.js';
import {
  createMemoryDeviceCommandStore,
  MAX_RESULT_BYTES,
  type DeviceCommandStore,
} from './device-command-store.js';
import { resolveRemoteClientKeys, type RemoteClientApiOptions } from './remote-client-api.js';
import type { RemoteClientStore } from './remote-client-store.js';

/**
 * Cloud-to-device commands (control plane). An administrator queues an allowlisted command for one enrolled
 * device; the device, authenticated with its own remote-client token and the opt-in `commands.pull` scope,
 * leases and acknowledges only its own commands. The queue is durable (PostgreSQL) and shared by every API
 * instance. This is a request channel: the device decides what to do and a Linux device acts only through
 * the canonical runtime. No existing device can pull commands unless it was enrolled with `commands.pull`.
 */

const MAX_TTL_SECONDS = 24 * 60 * 60;
const DEFAULT_TTL_SECONDS = 15 * 60;

const deviceParams = z.object({ deviceId: z.string().min(1).max(128) });
const commandParams = z.object({ commandId: z.string().uuid() });

const enqueueSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('report-status'),
    ttlSeconds: z.number().int().min(30).max(MAX_TTL_SECONDS).optional(),
  }),
  z.object({
    type: z.literal('refresh-probes'),
    ttlSeconds: z.number().int().min(30).max(MAX_TTL_SECONDS).optional(),
  }),
  z.object({
    type: z.literal('revert-gateway'),
    payload: z.object({ gatewayId: z.string().min(1).max(128) }).strict(),
    ttlSeconds: z.number().int().min(30).max(MAX_TTL_SECONDS).optional(),
  }),
]);

const resultSchema = z
  .object({
    status: z.enum(['succeeded', 'failed']),
    result: z
      .record(z.string(), z.unknown())
      .refine(
        (value) => Buffer.byteLength(JSON.stringify(value)) <= MAX_RESULT_BYTES,
        'result is too large',
      )
      .optional(),
  })
  .strict();

const bearer = (request: FastifyRequest): string | null => {
  const raw = request.headers.authorization;
  const value = Array.isArray(raw) ? raw[0] : raw;
  return value?.startsWith('Bearer ') ? value.slice(7) : null;
};

export interface DeviceCommandApiOptions extends Pick<
  RemoteClientApiOptions,
  'jwtSecret' | 'credentialKey' | 'refreshKey' | 'jwtIssuer'
> {
  commandStore?: DeviceCommandStore;
  /** Used to confirm that a command's target is a real, unrevoked enrolled device. */
  clients: RemoteClientStore;
}

export const registerDeviceCommandRoutes = (
  app: FastifyInstance,
  options: DeviceCommandApiOptions,
): { store: DeviceCommandStore } => {
  const keys = resolveRemoteClientKeys(options);
  const jwt = new JwtService(keys.jwtSecret, options.jwtIssuer ?? 'irp');
  const rbac = new RbacAuthorization();
  let store = options.commandStore;
  if (!store) {
    requireDurableOrDevelopment('device command queue', false);
    store = createMemoryDeviceCommandStore();
  }
  const commands = store;

  const claimsOf = (request: FastifyRequest) => {
    const token = bearer(request);
    if (!token) throw new UnauthorizedAppError();
    try {
      return jwt.verify(token, 'access');
    } catch {
      throw new UnauthorizedAppError();
    }
  };

  const requireAdmin = async (request: FastifyRequest): Promise<string> => {
    const claims = claimsOf(request);
    const allowed = await rbac.authorize({
      principal: {
        id: claims.sub,
        roles: claims.roles,
        scopes: claims.scopes,
        ...(claims.organizationId ? { organizationId: claims.organizationId } : {}),
        metadata: { sessionId: claims.sessionId, jti: claims.jti },
      },
      resource: request.url,
      action: request.method,
      requiredPermissions: ['runtime.admin'],
    });
    if (!allowed) throw new ForbiddenAppError();
    return claims.sub;
  };

  /** A remote-client access token carrying `commands.pull`. Returns the device id (the token subject). */
  const requireCommandDevice = async (
    request: FastifyRequest,
  ): Promise<{ deviceId: string; credentialId?: string }> => {
    const claims = claimsOf(request);
    if (!claims.roles.includes('remote_client') || !claims.scopes.includes('commands.pull')) {
      throw new ForbiddenAppError('this credential cannot pull commands');
    }
    // A revoked device must stop receiving work immediately, not when its 15-minute access token ends.
    const device = claims.sessionId ? await options.clients.getDevice(claims.sessionId) : null;
    if (!device || device.revokedAt || device.deviceId !== claims.sub)
      throw new UnauthorizedAppError();
    return { deviceId: device.deviceId, credentialId: device.credentialId };
  };

  app.post<{ Params: { deviceId: string } }>(
    '/api/v1/remote/devices/:deviceId/commands',
    async (request, reply) => {
      const adminId = await requireAdmin(request);
      const { deviceId } = deviceParams.parse(request.params);
      const input = enqueueSchema.parse(request.body ?? {});
      const target = (await options.clients.listDevices()).find(
        (d) => d.deviceId === deviceId && !d.revokedAt,
      );
      if (!target) throw new NotFoundAppError('device not found or revoked');
      if (!target.scopes.includes('commands.pull')) {
        throw new NotFoundAppError('device was not enrolled to receive commands');
      }
      const command = await commands.enqueue({
        deviceId,
        type: input.type,
        payload: 'payload' in input ? input.payload : {},
        createdBy: adminId,
        ttlSeconds: input.ttlSeconds ?? DEFAULT_TTL_SECONDS,
      });
      await options.clients.recordAudit({
        action: 'command.enqueued',
        success: true,
        subjectId: adminId,
        deviceId,
        credentialId: target.credentialId,
        metadata: { commandId: command.id, type: command.type },
      });
      return reply.code(201).send({ success: true, data: command });
    },
  );

  app.get<{ Params: { deviceId: string } }>(
    '/api/v1/remote/devices/:deviceId/commands',
    async (request) => {
      await requireAdmin(request);
      const { deviceId } = deviceParams.parse(request.params);
      return { success: true, data: await commands.listForDevice(deviceId) };
    },
  );

  app.post('/api/v1/remote/commands/pull', async (request) => {
    const device = await requireCommandDevice(request);
    const command = await commands.lease(device.deviceId);
    if (command) {
      await options.clients.recordAudit({
        action: 'command.leased',
        success: true,
        subjectId: device.deviceId,
        deviceId: device.deviceId,
        ...(device.credentialId ? { credentialId: device.credentialId } : {}),
        metadata: { commandId: command.id, type: command.type, attempt: command.attempts },
      });
    }
    return { success: true, data: command };
  });

  app.post<{ Params: { commandId: string } }>(
    '/api/v1/remote/commands/:commandId/result',
    async (request) => {
      const device = await requireCommandDevice(request);
      const { commandId } = commandParams.parse(request.params);
      const outcome = resultSchema.parse(request.body ?? {});
      // Unknown id, someone else's command, an expired lease and a repeated acknowledgement are indistinguishable.
      const done = await commands.complete(device.deviceId, commandId, {
        status: outcome.status,
        ...(outcome.result ? { result: outcome.result } : {}),
      });
      if (!done) throw new NotFoundAppError('command not found or no longer leased to this device');
      await options.clients.recordAudit({
        action: 'command.completed',
        success: outcome.status === 'succeeded',
        subjectId: device.deviceId,
        deviceId: device.deviceId,
        ...(device.credentialId ? { credentialId: device.credentialId } : {}),
        metadata: { commandId, type: done.type, status: outcome.status },
      });
      return { success: true, data: { id: done.id, status: done.status } };
    },
  );

  return { store: commands };
};
