/*
 * Tenant-facing Capacity Provisioning API tests (issue #463, gate G8).
 *
 * Covers: ownership violation refusal, canonical intent creation/activation,
 * daemon delegation with a mocked transport, refusal/error propagation, and
 * tenant filtering on read routes.
 */

import Fastify from 'fastify';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import {
  AppError,
  ValidationAppError,
  ConflictAppError,
  NotFoundAppError,
  ForbiddenAppError,
  UnauthorizedAppError,
} from '@irp/core';
import type { SqlClient } from '@irp/database';
import { InMemoryIntentStore } from './intent-api.js';

vi.mock('@irp/resilience-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@irp/resilience-runtime')>();
  return {
    ...actual,
    controlRequest: vi.fn(),
  };
});

import { controlRequest } from '@irp/resilience-runtime';

const mockedControlRequest = controlRequest as ReturnType<typeof vi.fn>;

const mockControlResponse = (response: unknown): void => {
  mockedControlRequest.mockResolvedValue(response);
};

const mockControlError = (error: unknown): void => {
  mockedControlRequest.mockRejectedValue(error);
};

const mockSql = (queryResult: unknown[]): SqlClient =>
  ({
    query: vi.fn(async () => queryResult),
    transaction: vi.fn(async (fn) => fn({ query: vi.fn(async () => queryResult) })),
    end: vi.fn(async () => undefined),
  } as unknown as SqlClient);

const build = async (options: {
  principal?: { id: string; roles: string[]; scopes: string[]; organizationId?: string } | null;
  authorize?: (permission: string) => Promise<boolean>;
  sql?: SqlClient | undefined;
} = {}) => {
  const app = Fastify();
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof ValidationAppError) return reply.code(400).send({ success: false });
    if (error instanceof ConflictAppError) return reply.code(409).send({ success: false });
    if (error instanceof NotFoundAppError) return reply.code(404).send({ success: false });
    if (error instanceof ForbiddenAppError) return reply.code(403).send({ success: false });
    if (error instanceof UnauthorizedAppError) return reply.code(401).send({ success: false });
    if (error instanceof AppError) return reply.code(error.statusCode).send({ success: false });
    if (error instanceof Error && error.name === 'ZodError')
      return reply.code(400).send({ success: false });
    return reply.code(500).send({ success: false });
  });
  app.decorateRequest('jwtAuth', undefined as never);
  app.decorateRequest('rbac', undefined as never);
  app.addHook('onRequest', async (request) => {
    request.jwtAuth = {
      authenticate: vi.fn(async () =>
        options.principal === null ? null : (options.principal ?? { id: 'user-1', roles: ['member'], scopes: [] }),
      ),
    } as never;
    request.rbac = {
      authorize: vi.fn(async ({ requiredPermissions }: { requiredPermissions?: string[] }) =>
        options.authorize ? options.authorize(requiredPermissions?.[0] ?? '') : true,
      ),
    } as never;
  });
  const store = new InMemoryIntentStore();
  const deps: { store: IntentApiStore; sql: SqlClient | undefined } = { store, sql: options.sql ?? undefined };
  registerCapacityRoutes(app, deps);
  return { app, store };
};

import { registerCapacityRoutes } from './capacity-api.js';
import type { IntentApiStore } from './intent-api.js';

beforeEach(() => {
  mockedControlRequest.mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('capacity provisioning API (issue #463 gate G8)', () => {
  it('requires authentication', async () => {
    const { app } = await build({ principal: null });
    mockControlResponse({ outcome: 'provisioned', sessionId: 'prov-1' });
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/capacity/provision',
      headers: { 'idempotency-key': 'key-1' },
      payload: { planId: 'plan-1', targetThroughputMbps: 10, durationDays: 7 },
    });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it('requires runtime.execute permission', async () => {
    const { app } = await build({
      principal: { id: 'user-1', roles: ['member'], scopes: [] },
      authorize: async () => false,
    });
    mockControlResponse({ outcome: 'provisioned', sessionId: 'prov-1' });
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/capacity/provision',
      headers: { 'idempotency-key': 'key-1' },
      payload: { planId: 'plan-1', targetThroughputMbps: 10, durationDays: 7 },
    });
    expect(res.statusCode).toBe(403);
    await app.close();
  });

  it('requires an idempotency key and rejects unknown fields', async () => {
    const { app } = await build();
    mockControlResponse({ outcome: 'provisioned', sessionId: 'prov-1' });

    const missing = await app.inject({
      method: 'POST',
      url: '/api/v1/capacity/provision',
      payload: { planId: 'plan-1', targetThroughputMbps: 10, durationDays: 7 },
    });
    expect(missing.statusCode).toBe(400);

    const unknown = await app.inject({
      method: 'POST',
      url: '/api/v1/capacity/provision',
      headers: { 'idempotency-key': 'key-2' },
      payload: { planId: 'plan-1', targetThroughputMbps: 10, durationDays: 7, bogus: true },
    });
    expect(unknown.statusCode).toBe(400);
    await app.close();
  });

  it('creates a draft intent, activates it, and delegates to the daemon', async () => {
    const { app } = await build({
      principal: { id: 'user-1', roles: ['member'], scopes: [], organizationId: 'org-1' },
      sql: mockSql([{ id: 'dev-1' }]),
    });
    mockControlResponse({ outcome: 'provisioned', sessionId: 'prov-1', tenantId: 'org:org-1' });

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/capacity/provision',
      headers: { 'idempotency-key': 'key-1' },
      payload: {
        planId: 'plan-1',
        targetThroughputMbps: 10,
        durationDays: 7,
        region: 'us',
        deviceId: 'device-1',
      },
    });

    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.success).toBe(true);
    expect(body.data.intent).toMatchObject({
      status: 'active',
      version: 2,
      spec: { outcome: 'provision capacity' },
    });
    expect(body.data.tenantId).toBe('org:org-1');
    expect(body.data.provisioning).toMatchObject({ outcome: 'provisioned', sessionId: 'prov-1' });

    // The daemon was called with the server-derived tenantId, not caller input.
    expect(mockedControlRequest).toHaveBeenCalledWith(
      expect.any(String),
      'POST',
      '/v1/capacity/provision',
      expect.objectContaining({ tenantId: 'org:org-1', planId: 'plan-1', targetThroughputMbps: 10, durationDays: 7 }),
      240_000,
    );

    await app.close();
  });

  it('derives tenantId from principal, never from caller input', async () => {
    const { app } = await build({
      principal: { id: 'user-1', roles: ['member'], scopes: [], organizationId: 'org-1' },
    });
    mockControlResponse({ outcome: 'provisioned', sessionId: 'prov-1' });

    await app.inject({
      method: 'POST',
      url: '/api/v1/capacity/provision',
      headers: { 'idempotency-key': 'key-1' },
      payload: { planId: 'plan-1', targetThroughputMbps: 10, durationDays: 7 },
    });

    expect(mockedControlRequest).toHaveBeenCalledWith(
      expect.any(String),
      'POST',
      '/v1/capacity/provision',
      expect.objectContaining({ tenantId: 'org:org-1' }),
      240_000,
    );
    await app.close();
  });

  it('rejects idempotency-key reuse with a different request', async () => {
    const { app } = await build({
      principal: { id: 'user-1', roles: ['member'], scopes: [] },
    });
    mockControlResponse({ outcome: 'provisioned', sessionId: 'prov-1' });

    const headers = { 'idempotency-key': 'key-1' };
    await app.inject({
      method: 'POST',
      url: '/api/v1/capacity/provision',
      headers,
      payload: { planId: 'plan-1', targetThroughputMbps: 10, durationDays: 7 },
    });
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/capacity/provision',
      headers,
      payload: { planId: 'plan-2', targetThroughputMbps: 20, durationDays: 14 },
    });
    expect(res.statusCode).toBe(409);
    await app.close();
  });

  it('replays an idempotent request without creating a duplicate intent', async () => {
    const { app } = await build({
      principal: { id: 'user-1', roles: ['member'], scopes: [] },
    });
    mockControlResponse({ outcome: 'provisioned', sessionId: 'prov-1' });

    const payload = { planId: 'plan-1', targetThroughputMbps: 10, durationDays: 7 };
    const headers = { 'idempotency-key': 'key-1' };
    const first = await app.inject({
      method: 'POST',
      url: '/api/v1/capacity/provision',
      headers,
      payload,
    });
    expect(first.statusCode).toBe(201);

    mockedControlRequest.mockClear();
    const second = await app.inject({
      method: 'POST',
      url: '/api/v1/capacity/provision',
      headers,
      payload,
    });
    expect(second.statusCode).toBe(200);
    expect(second.json().meta.idempotentReplay).toBe(true);
    expect(mockedControlRequest).not.toHaveBeenCalled();
    await app.close();
  });

  it('refuses when deviceId is not owned by the principal (fail closed)', async () => {
    const { app } = await build({
      principal: { id: 'user-1', roles: ['member'], scopes: [] },
      sql: mockSql([]),
    });
    mockControlResponse({ outcome: 'provisioned', sessionId: 'prov-1' });

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/capacity/provision',
      headers: { 'idempotency-key': 'key-1' },
      payload: { planId: 'plan-1', targetThroughputMbps: 10, durationDays: 7, deviceId: 'someone-elses-device' },
    });
    expect(res.statusCode).toBe(403);
    expect(mockedControlRequest).not.toHaveBeenCalled();
    await app.close();
  });

  it('refuses when deviceId is provided but no database is configured (fail closed)', async () => {
    const { app } = await build({
      principal: { id: 'user-1', roles: ['member'], scopes: [] },
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/capacity/provision',
      headers: { 'idempotency-key': 'key-1' },
      payload: { planId: 'plan-1', targetThroughputMbps: 10, durationDays: 7, deviceId: 'device-1' },
    });
    expect(res.statusCode).toBe(403);
    expect(mockedControlRequest).not.toHaveBeenCalled();
    await app.close();
  });

  it('allows provisioning without a deviceId', async () => {
    const { app } = await build({
      principal: { id: 'user-1', roles: ['member'], scopes: [] },
    });
    mockControlResponse({ outcome: 'provisioned', sessionId: 'prov-1' });

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/capacity/provision',
      headers: { 'idempotency-key': 'key-1' },
      payload: { planId: 'plan-1', targetThroughputMbps: 10, durationDays: 7 },
    });
    expect(res.statusCode).toBe(201);
    await app.close();
  });

  it('returns 503 when the daemon is unreachable', async () => {
    const { app } = await build({
      principal: { id: 'user-1', roles: ['member'], scopes: [] },
    });
    mockControlError(
      Object.assign(new Error('daemon unreachable'), { code: 'unreachable', status: undefined }),
    );

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/capacity/provision',
      headers: { 'idempotency-key': 'key-1' },
      payload: { planId: 'plan-1', targetThroughputMbps: 10, durationDays: 7 },
    });
    expect(res.statusCode).toBe(503);
    await app.close();
  });

  it('propagates daemon refusal statuses', async () => {
    const { app } = await build({
      principal: { id: 'user-1', roles: ['member'], scopes: [] },
    });
    mockControlError(Object.assign(new Error('not live-authorized'), { code: 'http', status: 403 }));

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/capacity/provision',
      headers: { 'idempotency-key': 'key-1' },
      payload: { planId: 'plan-1', targetThroughputMbps: 10, durationDays: 7 },
    });
    expect(res.statusCode).toBe(403);
    await app.close();
  });

  it('GET /api/v1/capacity filters sessions by server-derived tenant', async () => {
    const { app } = await build({
      principal: { id: 'user-1', roles: ['member'], scopes: [], organizationId: 'org-1' },
    });
    mockControlResponse({
      total: 3,
      byState: { ACTIVE: 2, FAILED: 1 },
      sessions: [
        { sessionId: 'prov-1', tenantId: 'org:org-1', state: 'ACTIVE' },
        { sessionId: 'prov-2', tenantId: 'org:org-1', state: 'FAILED' },
        { sessionId: 'prov-3', tenantId: 'org:org-2', state: 'ACTIVE' },
      ],
    });

    const res = await app.inject({ method: 'GET', url: '/api/v1/capacity' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.data.sessions).toHaveLength(2);
    expect(body.data.sessions.every((s: { tenantId: string }) => s.tenantId === 'org:org-1')).toBe(true);
    expect(body.data.count).toBe(2);
    expect(body.data.total).toBe(2);
    await app.close();
  });

  it('GET /api/v1/capacity/sessions filters by server-derived tenant', async () => {
    const { app } = await build({
      principal: { id: 'user-1', roles: ['member'], scopes: [], organizationId: 'org-1' },
    });
    mockControlResponse({
      sessions: [
        { sessionId: 'prov-1', tenantId: 'org:org-1', state: 'ACTIVE' },
        { sessionId: 'prov-2', tenantId: 'org:org-2', state: 'ACTIVE' },
      ],
      count: 2,
    });

    const res = await app.inject({ method: 'GET', url: '/api/v1/capacity/sessions' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.data.sessions).toHaveLength(1);
    expect(body.data.sessions[0].sessionId).toBe('prov-1');
    expect(body.data.count).toBe(1);
    await app.close();
  });

  it('GET /api/v1/capacity/sessions/:id returns 404 for a session owned by another tenant', async () => {
    const { app } = await build({
      principal: { id: 'user-1', roles: ['member'], scopes: [], organizationId: 'org-1' },
    });
    mockControlResponse({ sessionId: 'prov-1', tenantId: 'org:org-2', state: 'ACTIVE' });

    const res = await app.inject({ method: 'GET', url: '/api/v1/capacity/sessions/prov-1' });
    expect(res.statusCode).toBe(404);
    await app.close();
  });

  it('GET /api/v1/capacity/sessions/:id returns the session when tenant matches', async () => {
    const { app } = await build({
      principal: { id: 'user-1', roles: ['member'], scopes: [], organizationId: 'org-1' },
    });
    mockControlResponse({ sessionId: 'prov-1', tenantId: 'org:org-1', state: 'ACTIVE' });

    const res = await app.inject({ method: 'GET', url: '/api/v1/capacity/sessions/prov-1' });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ sessionId: 'prov-1', tenantId: 'org:org-1', state: 'ACTIVE' });
    await app.close();
  });

  it('rejects unauthenticated reads', async () => {
    const { app } = await build({ principal: null });
    const res = await app.inject({ method: 'GET', url: '/api/v1/capacity' });
    expect(res.statusCode).toBe(401);
    await app.close();
  });
});
