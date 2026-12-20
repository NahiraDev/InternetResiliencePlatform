import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { JwtService, RbacAuthorization } from '@irp/auth';
import { ForbiddenAppError, NotFoundAppError, UnauthorizedAppError } from '@irp/core';
import type { DevicePolicy, DevicePolicyStore } from './device-policy-store.js';
import { resolveRemoteClientKeys, type RemoteClientApiOptions } from './remote-client-api.js';
import type { RemoteClientStore } from './remote-client-store.js';

/**
 * Per-device policy push (control plane).
 *
 * Durable configuration, not authority: an administrator session with `runtime.execute` writes one
 * enrolled device's policy, and the device reads only its own policy with its remote-client token.
 * The daemon treats the pushed value as an upper bound of local autonomy — it may restrict itself
 * further, never enable a capability its own host authorization does not grant — and keeps working
 * from its local configuration when the control plane is unreachable.
 */

const deviceParams = z.object({ deviceId: z.string().min(1).max(128) });
const policyBody = z.object({ autonomousMode: z.boolean() }).strict();

const bearer = (request: FastifyRequest): string | null => {
  const raw = request.headers.authorization;
  const value = Array.isArray(raw) ? raw[0] : raw;
  return value?.startsWith('Bearer ') ? value.slice(7) : null;
};

export interface DevicePolicyApiOptions
  extends Pick<RemoteClientApiOptions, 'jwtSecret' | 'credentialKey' | 'refreshKey' | 'jwtIssuer'> {
  policyStore: DevicePolicyStore;
  /** Used to confirm that a policy's target is a real, unrevoked enrolled device and to audit. */
  clients: RemoteClientStore;
  /** Optional route pre-handler (shared rate limiter), applied to reads and writes. */
  preHandler?: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
}

export const registerDevicePolicyRoutes = (
  app: FastifyInstance,
  options: DevicePolicyApiOptions,
): { store: DevicePolicyStore } => {
  const keys = resolveRemoteClientKeys(options);
  const jwt = new JwtService(keys.jwtSecret, options.jwtIssuer ?? 'irp');
  const rbac = new RbacAuthorization();
  const { policyStore: store } = options;

  const claimsOf = (request: FastifyRequest) => {
    const token = bearer(request);
    if (!token) throw new UnauthorizedAppError();
    try {
      return jwt.verify(token, 'access');
    } catch {
      throw new UnauthorizedAppError();
    }
  };

  /** A remote-client token may read its own device's policy; anything else is refused. */
  const requirePolicyDevice = async (request: FastifyRequest): Promise<string> => {
    const claims = claimsOf(request);
    if (!claims.roles.includes('remote_client')) throw new ForbiddenAppError();
    const device =
      typeof claims.sessionId === 'string' && claims.sessionId
        ? await options.clients.getDevice(claims.sessionId)
        : null;
    if (
      !device ||
      device.revokedAt ||
      device.deviceId !== claims.sub ||
      Date.parse(device.expiresAt) <= Date.now()
    )
      throw new UnauthorizedAppError('remote device credential is no longer valid');
    const { deviceId } = deviceParams.parse(request.params);
    if (deviceId !== device.deviceId)
      throw new ForbiddenAppError('device mismatch: token is not authorized for this device');
    return device.deviceId;
  };

  /** Policy writes require an operator/admin session; device tokens are read-only. */
  const requirePolicyWriter = async (request: FastifyRequest): Promise<string> => {
    const claims = claimsOf(request);
    if (claims.roles.includes('remote_client'))
      throw new ForbiddenAppError(
        'device tokens are read-only; policy writes require an administrator session',
      );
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
      requiredPermissions: ['runtime.execute'],
    });
    if (!allowed) throw new ForbiddenAppError();
    return claims.sub;
  };

  const preHandler = options.preHandler ? [options.preHandler] : [];

  app.get<{ Params: { deviceId: string } }>(
    '/api/v1/remote/devices/:deviceId/policy',
    { preHandler },
    async (request) => {
      const deviceId = await requirePolicyDevice(request);
      const policy = await store.get(deviceId);
      return {
        success: true,
        data: policy
          ? {
              deviceId: policy.deviceId,
              autonomousMode: policy.autonomousMode,
              policyVersion: policy.policyVersion,
              updatedBy: policy.updatedBy,
              updatedAt: policy.updatedAt,
            }
          : { deviceId, autonomousMode: false, policyVersion: 0 },
      };
    },
  );

  app.post<{ Params: { deviceId: string } }>(
    '/api/v1/remote/devices/:deviceId/policy',
    { preHandler },
    async (request) => {
      const writerId = await requirePolicyWriter(request);
      const { deviceId } = deviceParams.parse(request.params);
      const body = policyBody.parse(request.body ?? {});
      const target = (await options.clients.listDevices()).find(
        (device) => device.deviceId === deviceId && !device.revokedAt,
      );
      if (!target) throw new NotFoundAppError('device not found or revoked');
      const policy = await store.upsert(deviceId, {
        autonomousMode: body.autonomousMode,
        updatedBy: writerId,
      });
      await options.clients.recordAudit({
        action: 'policy.updated',
        success: true,
        subjectId: writerId,
        deviceId,
        credentialId: target.credentialId,
        metadata: {
          autonomousMode: policy.autonomousMode,
          policyVersion: policy.policyVersion,
        },
      });
      return {
        success: true,
        data: {
          deviceId: policy.deviceId,
          autonomousMode: policy.autonomousMode,
          policyVersion: policy.policyVersion,
          updatedBy: policy.updatedBy,
          updatedAt: policy.updatedAt,
        },
      };
    },
  );

  return { store };
};

export const summarizeDevicePolicy = (policy: DevicePolicy | null): Record<string, unknown> =>
  policy
    ? {
        autonomousMode: policy.autonomousMode,
        policyVersion: policy.policyVersion,
        updatedAt: policy.updatedAt,
      }
    : { autonomousMode: false, policyVersion: 0 };
