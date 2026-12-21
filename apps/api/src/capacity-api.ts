/*
 * Tenant-facing Capacity Provisioning API (issue #463, gate G8).
 *
 * One-click entry point: a tenant selects a bandwidth package and activates it.
 * The API creates and activates a NetworkIntent through the canonical intent
 * path, then delegates the privileged provisioning mutation to the daemon over
 * the control socket (`POST /v1/capacity/provision`). The API never calls the
 * capacity service directly and never performs privileged work.
 *
 * Tenant isolation: `tenantId` is derived server-side from the authenticated
 * principal (`org:<organizationId>` / `principal:<principalId>`). Caller-supplied
 * tenant values are never trusted. An optional `deviceId` is verified against
 * the `Device` table before any intent is created or activated; failure to
 * verify refuses the request (fail closed).
 */

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  AppError,
  ConflictAppError,
  ForbiddenAppError,
  NotFoundAppError,
  UnauthorizedAppError,
  ValidationAppError,
  createNetworkIntent,
  transitionIntent,
  type IntentCommand,
} from '@irp/core';
import type { Principal } from '@irp/auth';
import type { SqlClient } from '@irp/database';
import { controlRequest, resolveControlSocketPath, ControlClientError } from '@irp/resilience-runtime';
import { join } from 'node:path';
import os from 'node:os';
import type { IntentApiStore, IntentOwnership } from './intent-api.js';

const provisionSchema = z
  .object({
    planId: z.string().trim().min(1).max(128),
    targetThroughputMbps: z.number().positive().finite(),
    durationDays: z.number().int().positive(),
    region: z.string().trim().min(1).max(64).optional(),
    destinationPrefix: z.string().trim().min(1).max(128).optional(),
    deviceId: z.string().trim().min(1).max(128).optional(),
  })
  .strict();

const idParams = z.object({ id: z.string().trim().min(1).max(128) }).strict();

const idempotencyKey = (request: FastifyRequest): string => {
  const raw = request.headers['idempotency-key'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (!value?.trim()) throw new ValidationAppError('Idempotency-Key header is required');
  if (value.length > 128)
    throw new ValidationAppError('Idempotency-Key must be at most 128 characters');
  return value.trim();
};

const ownership = (principal: Principal): IntentOwnership => ({
  principalId: principal.id,
  ...(principal.organizationId ? { organizationId: principal.organizationId } : {}),
});

/** Derive the tenant id server-side from authenticated ownership. Never trust caller input. */
const tenantIdFrom = (owner: IntentOwnership): string =>
  owner.organizationId ? `org:${owner.organizationId}` : `principal:${owner.principalId}`;

const resolveSockPath = (): string =>
  resolveControlSocketPath(process.env) ?? join(os.homedir(), '.local', 'state', 'irp', 'irp.sock');

interface CapacityApiDeps {
  store: IntentApiStore;
  sql: SqlClient | undefined;
}

const requireAuth = async (request: FastifyRequest): Promise<Principal> => {
  const principal = await request.jwtAuth.authenticate({ headers: request.headers });
  if (!principal) throw new UnauthorizedAppError('Authentication required');
  return principal;
};

const requirePermission = async (request: FastifyRequest, permission: string): Promise<Principal> => {
  const principal = await requireAuth(request);
  if (
    !(await request.rbac.authorize({
      principal,
      resource: request.url,
      action: request.method,
      requiredPermissions: [permission],
    }))
  )
    throw new ForbiddenAppError('Insufficient permissions');
  return principal;
};

/** Verify an optional deviceId is owned by the authenticated principal. Fail closed. */
const verifyDeviceOwnership = async (
  sql: SqlClient | undefined,
  principal: Principal,
  deviceId: string | undefined,
): Promise<void> => {
  if (!deviceId) return;
  if (!sql) throw new ForbiddenAppError('Device ownership cannot be verified without a database');
  const rows = await sql.query(
    `SELECT "id" FROM "Device" WHERE "deviceId" = $1 AND "userId" = $2 AND "status" != 'REVOKED'`,
    [deviceId, principal.id],
  );
  if (rows.length === 0) throw new ForbiddenAppError('Device not owned by this principal');
};

/** Map a control-channel error to an AppError so the API error handler produces the right status. */
const mapControlError = (error: unknown): Error => {
  if (error instanceof ControlClientError) {
    if (error.code === 'unreachable')
      return new AppError('CAPACITY_DAEMON_UNREACHABLE', 'Capacity daemon is unreachable', 503);
    switch (error.status) {
      case 400:
        return new ValidationAppError(error.message);
      case 401:
        return new UnauthorizedAppError(error.message);
      case 403:
        return new ForbiddenAppError(error.message);
      case 404:
        return new NotFoundAppError('capacity session');
      case 409:
        return new ConflictAppError(error.message);
      case 413:
        return new ValidationAppError(error.message);
      default:
        return new AppError('CAPACITY_DAEMON_ERROR', error.message, error.status ?? 500);
    }
  }
  // Handle plain error objects produced by test doubles (code/status shape mirrors ControlClientError).
  const plain = error as { code?: string; status?: number; message?: string } | undefined;
  if (plain) {
    if (plain.code === 'unreachable')
      return new AppError('CAPACITY_DAEMON_UNREACHABLE', 'Capacity daemon is unreachable', 503);
    switch (plain.status) {
      case 400:
        return new ValidationAppError(plain.message ?? 'Invalid request');
      case 401:
        return new UnauthorizedAppError(plain.message ?? 'unauthenticated');
      case 403:
        return new ForbiddenAppError(plain.message ?? 'forbidden');
      case 404:
        return new NotFoundAppError('capacity session');
      case 409:
        return new ConflictAppError(plain.message ?? 'conflict');
      case 413:
        return new ValidationAppError(plain.message ?? 'request too large');
      default:
        return new AppError('CAPACITY_DAEMON_ERROR', plain.message ?? 'daemon error', plain.status ?? 500);
    }
  }
  return error instanceof Error ? error : new Error(String(error));
};

export const registerCapacityRoutes = (app: FastifyInstance, deps: CapacityApiDeps) => {
  const { store, sql } = deps;
  const authorize = (request: FastifyRequest, permission: string) => requirePermission(request, permission);

  // ── POST /api/v1/capacity/provision ─────────────────────────────────────
  // One-click create + activate through the canonical intent path, then
  // delegate the privileged provisioning mutation to the daemon.
  app.post('/api/v1/capacity/provision', async (request, reply) => {
    const principal = await authorize(request, 'runtime.execute');
    const owner = ownership(principal);
    const tenant = tenantIdFrom(owner);
    const key = idempotencyKey(request);
    const body = provisionSchema.parse(request.body ?? {});

    // Verify device ownership before creating any intent (fail closed).
    await verifyDeviceOwnership(sql, principal, body.deviceId);

    const fingerprint = JSON.stringify({
      planId: body.planId,
      targetThroughputMbps: body.targetThroughputMbps,
      durationDays: body.durationDays,
      region: body.region,
      destinationPrefix: body.destinationPrefix,
      deviceId: body.deviceId,
      tenant,
    });

    const previous = await store.findByIdempotency(owner, key);
    if (previous) {
      if (previous.fingerprint !== fingerprint)
        return reply.code(409).send({
          success: false,
          error: { code: 'IDEMPOTENCY_KEY_REUSE', message: 'Idempotency-Key was already used with a different request.' },
        });
      return reply.code(200).send({ success: true, data: previous.intent, meta: { idempotentReplay: true } });
    }

    const intent = createNetworkIntent({
      id: `cap-${crypto.randomUUID()}`,
      priority: 'normal',
      spec: {
        outcome: 'provision capacity',
        constraints: {
          throughputMbps: body.targetThroughputMbps,
          ...(body.durationDays !== undefined ? { durationDays: body.durationDays } : {}),
          ...(body.deviceId !== undefined ? { deviceId: body.deviceId } : {}),
        },
        target: {
          ...(body.region !== undefined ? { region: body.region } : {}),
          ...(body.destinationPrefix !== undefined ? { destinationPrefix: body.destinationPrefix } : {}),
        },
      },
      provenance: 'capacity-api',
      autonomy: 'SAFE_AUTOMATION',
    });

    try {
      await store.put(intent, owner, {
        idempotencyKey: key,
        idempotencyFingerprint: fingerprint,
      });
    } catch (error) {
      if (!(error instanceof ConflictAppError)) throw error;
      const raced = await store.findByIdempotency(owner, key);
      if (raced) {
        if (raced.fingerprint !== fingerprint)
          return reply.code(409).send({
            success: false,
            error: { code: 'IDEMPOTENCY_KEY_REUSE', message: 'Idempotency-Key was already used with a different request.' },
          });
        return reply.code(200).send({ success: true, data: raced.intent, meta: { idempotentReplay: true } });
      }
      throw new ConflictAppError('Intent id or idempotency key is already in use.');
    }

    // Activate the intent through the canonical transition path.
    const updated = transitionIntent(intent, { type: 'activate' } as IntentCommand);
    await store.put(updated, owner, {
      expectedVersion: intent.version,
      idempotencyKey: key,
      idempotencyFingerprint: fingerprint,
    });

    // Delegate the privileged provisioning mutation to the daemon over the
    // control socket. The API never calls the capacity service directly.
    let provisionResult: unknown;
    try {
      provisionResult = await controlRequest(resolveSockPath(), 'POST', '/v1/capacity/provision', {
        tenantId: tenant,
        planId: body.planId,
        targetThroughputMbps: body.targetThroughputMbps,
        durationDays: body.durationDays,
        ...(body.region !== undefined ? { region: body.region } : {}),
        ...(body.destinationPrefix !== undefined ? { destinationPrefix: body.destinationPrefix } : {}),
      }, 240_000);
    } catch (error) {
      throw mapControlError(error);
    }

    return reply.code(201).send({
      success: true,
      data: {
        intent: updated,
        tenantId: tenant,
        provisioning: provisionResult,
      },
    });
  });

  // ── GET /api/v1/capacity ────────────────────────────────────────────────
  // Capacity status filtered by the server-derived tenant.
  app.get('/api/v1/capacity', async (request) => {
    const principal = await authorize(request, 'runtime.inspect');
    const owner = ownership(principal);
    const tenant = tenantIdFrom(owner);

    const status = await controlRequest(resolveSockPath(), 'GET', '/v1/capacity', undefined, 10_000);
    const data = status as Record<string, unknown>;
    const allSessions = (data.sessions as readonly Record<string, unknown>[] ?? []).filter(
      (s) => s.tenantId === tenant,
    );
    const filteredByState: Record<string, number> = {};
    for (const session of allSessions) {
      const state = String(session.state ?? 'unknown');
      filteredByState[state] = (filteredByState[state] ?? 0) + 1;
    }
    return {
      success: true,
      data: {
        ...data,
        sessions: allSessions,
        count: allSessions.length,
        total: allSessions.length,
        byState: filteredByState,
        active: allSessions.filter((s) => s.state === 'ACTIVE').length,
        degraded: allSessions.filter((s) => s.state === 'DEGRADED').length,
        draining: allSessions.filter((s) => s.state === 'DRAINING').length,
        released: allSessions.filter((s) => s.state === 'RELEASED').length,
        failed: allSessions.filter((s) => s.state === 'FAILED').length,
      },
    };
  });

  // ── GET /api/v1/capacity/sessions ───────────────────────────────────────
  // List capacity sessions filtered by the server-derived tenant.
  app.get('/api/v1/capacity/sessions', async (request) => {
    const principal = await authorize(request, 'runtime.inspect');
    const owner = ownership(principal);
    const tenant = tenantIdFrom(owner);

    const listed = await controlRequest(resolveSockPath(), 'GET', '/v1/capacity/sessions', undefined, 10_000);
    const sessions = (listed as { sessions: readonly Record<string, unknown>[]; count: number }).sessions.filter(
      (s) => s.tenantId === tenant,
    );
    return { success: true, data: { sessions, count: sessions.length } };
  });

  // ── GET /api/v1/capacity/sessions/:id ───────────────────────────────────
  // Get one capacity session; fail closed if the session is not owned by this tenant.
  app.get('/api/v1/capacity/sessions/:id', async (request) => {
    const principal = await authorize(request, 'runtime.inspect');
    const owner = ownership(principal);
    const tenant = tenantIdFrom(owner);
    const { id } = idParams.parse(request.params ?? {});

    const session = await controlRequest(
      resolveSockPath(),
      'GET',
      `/v1/capacity/sessions/${encodeURIComponent(id)}`,
      undefined,
      10_000,
    );
    const data = session as Record<string, unknown>;
    if (data.tenantId !== tenant) throw new NotFoundAppError('capacity session');
    return { success: true, data };
  });

  return { store };
};
