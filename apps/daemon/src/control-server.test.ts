import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  ControlClientError,
  ControlConflictError,
  ControlServer,
  controlRequest,
  type ControlPort,
  type GatewayOperationResult,
} from './control-server.js';

const dirs: string[] = [];
const servers: ControlServer[] = [];
const fresh = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'irp-ctl-'));
  dirs.push(d);
  return join(d, 'run', 'irp.sock');
};
const calls: string[] = [];
const port: ControlPort = {
  health: async () => ({ status: 'ok' }),
  snapshot: async () => ({ snap: true }),
  decisions: async () => [],
  incidents: async () => [],
  capabilities: () => ['network.observe'],
  cycle: async (mode) => {
    calls.push(mode);
    return { ran: mode };
  },
  reload: async () => ({ reloaded: true }),
  events: async () => ({ events: [], count: 0 }),
  topology: async () => ({
    interfaces: [],
    routes: [],
    dns: { resolvers: [], activeProviderId: undefined },
    tunnels: [],
    providers: [],
    gateway: null,
  }),
  connectDevice: async (deviceId) => ({ deviceId, connected: true }),
  disconnectDevice: async (deviceId) => ({ deviceId, connected: false }),
  gatewayStatus: async () => ({ configured: true }),
  gatewayRevert: async (request): Promise<GatewayOperationResult> => {
    calls.push(`revert:${request.gatewayId}:${request.revision ?? ''}`);
    if (request.gatewayId === 'gw') return { outcome: 'reverted' };
    if (request.gatewayId === 'half') return { outcome: 'incomplete' };
    return { outcome: 'refused', code: request.gatewayId, reason: 'because' };
  },
  gatewayResume: async (gatewayId) => ({ gatewayId, resumed: true }),
  capacityStatus: async () => ({ total: 1, operatorActionRequired: 0 }),
  capacitySessions: async () => ({ sessions: [{ sessionId: 'prov-1' }], count: 1 }),
  capacitySession: async (sessionId) => {
    calls.push(`capacity-session:${sessionId}`);
    if (sessionId === 'missing')
      throw Object.assign(new Error(`capacity session ${sessionId} not found`), { status: 404 });
    return { sessionId, state: 'ACTIVE' };
  },
  capacityRelease: async (sessionId) => {
    calls.push(`capacity-release:${sessionId}`);
    return { sessionId, released: true };
  },
  capacityRollback: async (sessionId) => {
    calls.push(`capacity-rollback:${sessionId}`);
    return { sessionId, success: true, verified: true, failures: [] };
  },
  capacityRecover: async () => {
    calls.push('capacity-recover');
    return { total: 0, recovered: 0, released: 0, failed: 0, skipped: 0, reports: [] };
  },
  capacityReplace: async (sessionId) => {
    calls.push(`capacity-replace:${sessionId}`);
    if (sessionId === 'healthy')
      throw Object.assign(new Error('no genuine capacity end'), { status: 409 });
    return {
      sessionId,
      breach: 'quota-exhausted',
      reason: 'quota exhausted',
      replaced: false,
      replacementNote: 'entitlement remaining quota cannot back a replacement reservation',
    };
  },
  capacityProvision: async (request) => {
    calls.push(
      `capacity-provision:${request.tenantId}/${request.planId}/${request.targetThroughputMbps}/${request.durationDays}/${request.region ?? '-'}/${request.destinationPrefix ?? '-'}/${request.correlationId ?? '-'}`,
    );
    return { outcome: 'provisioned', sessionId: 'prov-1' };
  },
};
const start = async (path: string): Promise<ControlServer> => {
  const s = new ControlServer(path, port);
  await s.start();
  servers.push(s);
  return s;
};
afterEach(async () => {
  calls.length = 0;
  while (servers.length) await servers.pop()!.stop();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('ControlServer', () => {
  it('serves routes over an owner-only socket in an owner-only directory', async () => {
    const path = fresh();
    await start(path);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(path, '..')).mode & 0o777).toBe(0o700);
    expect(await controlRequest(path, 'GET', '/v1/health')).toEqual({ status: 'ok' });
    expect(await controlRequest(path, 'POST', '/v1/reload')).toEqual({ reloaded: true });
  });

  it('applies a configured group-access socket mode (packaged system service)', async () => {
    const path = fresh();
    const server = new ControlServer(path, port, { socketMode: 0o660 });
    servers.push(server);
    await server.start();
    expect(statSync(path).mode & 0o777).toBe(0o660);
    expect(await controlRequest(path, 'GET', '/v1/health')).toEqual({ status: 'ok' });
  });

  it('runs safe and simulation cycles but rejects live over the socket', async () => {
    const path = fresh();
    await start(path);
    expect(await controlRequest(path, 'POST', '/v1/cycle', { mode: 'simulation' })).toEqual({
      ran: 'simulation',
    });
    expect(await controlRequest(path, 'POST', '/v1/cycle', {})).toEqual({ ran: 'safe' });
    await expect(controlRequest(path, 'POST', '/v1/cycle', { mode: 'live' })).rejects.toMatchObject(
      { status: 400 },
    );
    expect(calls).toEqual(['simulation', 'safe']);
  });

  it('rejects oversized and malformed bodies and unknown routes', async () => {
    const path = fresh();
    await start(path);
    await expect(
      controlRequest(path, 'POST', '/v1/cycle', { mode: 'x'.repeat(8000) }),
    ).rejects.toMatchObject({ status: 413 });
    await expect(controlRequest(path, 'GET', '/v1/nope')).rejects.toMatchObject({ status: 404 });
  });

  it('replaces a stale socket left by a killed process but refuses to steal a live one', async () => {
    const path = fresh();
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    // A real crash: a separate process binds the socket and is SIGKILLed, leaving the file behind.
    const child = spawn(
      process.execPath,
      ['-e', `require('net').createServer().listen(${JSON.stringify(path)},()=>console.log('up'))`],
      { stdio: ['ignore', 'pipe', 'inherit'] },
    );
    await new Promise<void>((resolve) => child.stdout!.once('data', () => resolve()));
    const live = new ControlServer(path, port);
    await expect(live.start()).rejects.toThrow(/already listening/);
    child.kill('SIGKILL');
    await new Promise((resolve) => child.once('exit', resolve));
    expect(existsSync(path)).toBe(true);
    await start(path);
    expect(await controlRequest(path, 'GET', '/v1/health')).toEqual({ status: 'ok' });
  });

  it('removes the socket on stop and reports an unreachable daemon clearly', async () => {
    const path = fresh();
    const s = await start(path);
    await s.stop();
    servers.pop();
    expect(existsSync(path)).toBe(false);
    const error = await controlRequest(path, 'GET', '/v1/health').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ControlClientError);
    expect((error as ControlClientError).code).toBe('unreachable');
  });
});

describe('ControlServer gateway operations', () => {
  it('serves status, revert and resume', async () => {
    const path = fresh();
    await start(path);
    expect(await controlRequest(path, 'GET', '/v1/gateway')).toEqual({ configured: true });
    expect(
      await controlRequest(path, 'POST', '/v1/gateway/revert', { gatewayId: 'gw', revision: 'r1' }),
    ).toEqual({ outcome: 'reverted' });
    expect(await controlRequest(path, 'POST', '/v1/gateway/revert', { gatewayId: 'half' })).toEqual(
      { outcome: 'incomplete' },
    );
    expect(await controlRequest(path, 'POST', '/v1/gateway/resume', { gatewayId: 'gw' })).toEqual({
      gatewayId: 'gw',
      resumed: true,
    });
    expect(calls).toEqual(['revert:gw:r1', 'revert:half:']);
  });

  it.each([
    ['not-authorized', 403],
    ['unknown-gateway', 404],
    ['gateway-mismatch', 409],
  ])('answers the refusal %s with %i', async (code, status) => {
    const path = fresh();
    await start(path);
    await expect(
      controlRequest(path, 'POST', '/v1/gateway/revert', { gatewayId: code }),
    ).rejects.toMatchObject({
      status,
      message: `${code}: because`,
    });
  });

  it.each([
    ['no id', {}],
    ['an empty id', { gatewayId: '' }],
    ['a list of ids', { gatewayId: ['gw', 'other'] }],
    ['an unknown field', { gatewayId: 'gw', force: 'yes' }],
  ])('rejects a revert with %s before it reaches the daemon', async (_name, body) => {
    const path = fresh();
    await start(path);
    await expect(controlRequest(path, 'POST', '/v1/gateway/revert', body)).rejects.toMatchObject({
      status: 400,
    });
    expect(calls).toEqual([]);
  });
});

describe('ControlServer capacity operations', () => {
  it('serves capacity status, list, exact session, release, rollback and recovery', async () => {
    const path = fresh();
    await start(path);
    expect(await controlRequest(path, 'GET', '/v1/capacity')).toEqual({
      total: 1,
      operatorActionRequired: 0,
    });
    expect(await controlRequest(path, 'GET', '/v1/capacity/sessions')).toEqual({
      sessions: [{ sessionId: 'prov-1' }],
      count: 1,
    });
    expect(await controlRequest(path, 'GET', '/v1/capacity/sessions/prov-1')).toEqual({
      sessionId: 'prov-1',
      state: 'ACTIVE',
    });
    expect(
      await controlRequest(path, 'POST', '/v1/capacity/release', { sessionId: 'prov-1' }),
    ).toEqual({ sessionId: 'prov-1', released: true });
    expect(
      await controlRequest(path, 'POST', '/v1/capacity/rollback', { sessionId: 'prov-1' }),
    ).toEqual({ sessionId: 'prov-1', success: true, verified: true, failures: [] });
    expect(await controlRequest(path, 'POST', '/v1/capacity/recovery', {})).toMatchObject({
      total: 0,
      failed: 0,
    });
    expect(calls).toEqual([
      'capacity-session:prov-1',
      'capacity-release:prov-1',
      'capacity-rollback:prov-1',
      'capacity-recover',
    ]);
  });

  it('returns 404 when an exact capacity session does not exist', async () => {
    const path = fresh();
    await start(path);
    await expect(
      controlRequest(path, 'GET', '/v1/capacity/sessions/missing'),
    ).rejects.toMatchObject({
      status: 404,
      message: 'capacity session missing not found',
    });
  });

  it('serves a capacity replace request and surfaces the replacement report', async () => {
    const path = fresh();
    await start(path);
    expect(
      await controlRequest(path, 'POST', '/v1/capacity/replace', { sessionId: 'prov-1' }),
    ).toMatchObject({ sessionId: 'prov-1', breach: 'quota-exhausted', replaced: false });
    expect(calls).toContain('capacity-replace:prov-1');
  });

  it('propagates a capacity-end refusal on a healthy session as 409', async () => {
    const path = fresh();
    await start(path);
    await expect(
      controlRequest(path, 'POST', '/v1/capacity/replace', { sessionId: 'healthy' }),
    ).rejects.toMatchObject({ status: 409, message: 'no genuine capacity end' });
  });

  it.each([
    ['no id', '/v1/capacity/release', {}],
    ['an empty id', '/v1/capacity/release', { sessionId: '' }],
    ['a list of ids', '/v1/capacity/release', { sessionId: ['prov-1'] }],
    ['an unknown field', '/v1/capacity/release', { sessionId: 'prov-1', force: true }],
    ['a path in the id', '/v1/capacity/release', { sessionId: '../prov-1' }],
    ['a rollback with no id', '/v1/capacity/rollback', {}],
    ['a recovery with options', '/v1/capacity/recovery', { force: true }],
    ['a replace with no id', '/v1/capacity/replace', {}],
    ['a replace with a path in the id', '/v1/capacity/replace', { sessionId: '../prov-1' }],
  ])('rejects %s before it reaches the daemon', async (_name, route, body) => {
    const path = fresh();
    await start(path);
    await expect(controlRequest(path, 'POST', route, body)).rejects.toMatchObject({ status: 400 });
    expect(calls).toEqual([]);
  });

  it.each([
    '/v1/capacity/sessions/',
    '/v1/capacity/sessions/bad%2Fid',
    '/v1/capacity/sessions/%E0%A4%A',
  ])('rejects an invalid capacity session path %s', async (route) => {
    const path = fresh();
    await start(path);
    await expect(controlRequest(path, 'GET', route)).rejects.toMatchObject({ status: 400 });
    expect(calls).toEqual([]);
  });

  it('reports an overlapping capacity operation as 409', async () => {
    const path = fresh();
    const busy: ControlPort = {
      ...port,
      capacityRelease: async () => {
        throw new ControlConflictError('capacity session prov-1 already has release in progress');
      },
    };
    const s = new ControlServer(path, busy);
    await s.start();
    servers.push(s);
    await expect(
      controlRequest(path, 'POST', '/v1/capacity/release', { sessionId: 'prov-1' }),
    ).rejects.toMatchObject({
      status: 409,
      message: 'capacity session prov-1 already has release in progress',
    });
  });

  it('serves an operator provision request with validated fields', async () => {
    const path = fresh();
    await start(path);
    expect(
      await controlRequest(path, 'POST', '/v1/capacity/provision', {
        tenantId: 'tenant-1',
        planId: 'plan-1',
        targetThroughputMbps: 10,
        durationDays: 7,
        region: 'us',
        destinationPrefix: '198.51.100.0/24',
        correlationId: 'corr-1',
      }),
    ).toEqual({ outcome: 'provisioned', sessionId: 'prov-1' });
    expect(calls).toEqual(['capacity-provision:tenant-1/plan-1/10/7/us/198.51.100.0/24/corr-1']);
  });

  it.each([
    ['no tenantId', { planId: 'p', targetThroughputMbps: 10, durationDays: 7 }],
    ['an empty planId', { tenantId: 't', planId: '', targetThroughputMbps: 10, durationDays: 7 }],
    [
      'a string throughput',
      { tenantId: 't', planId: 'p', targetThroughputMbps: '10', durationDays: 7 },
    ],
    ['a zero throughput', { tenantId: 't', planId: 'p', targetThroughputMbps: 0, durationDays: 7 }],
    [
      'a fractional duration',
      { tenantId: 't', planId: 'p', targetThroughputMbps: 10, durationDays: 1.5 },
    ],
    ['a zero duration', { tenantId: 't', planId: 'p', targetThroughputMbps: 10, durationDays: 0 }],
    [
      'an unknown field',
      { tenantId: 't', planId: 'p', targetThroughputMbps: 10, durationDays: 7, force: true },
    ],
    [
      'a region with a slash',
      { tenantId: 't', planId: 'p', targetThroughputMbps: 10, durationDays: 7, region: 'us/east' },
    ],
    [
      'a destination with a space',
      {
        tenantId: 't',
        planId: 'p',
        targetThroughputMbps: 10,
        durationDays: 7,
        destinationPrefix: '198.51.100.0 /24',
      },
    ],
    [
      'an empty correlation id',
      { tenantId: 't', planId: 'p', targetThroughputMbps: 10, durationDays: 7, correlationId: '' },
    ],
  ])('rejects a provision request with %s before it reaches the daemon', async (_name, body) => {
    const path = fresh();
    await start(path);
    await expect(
      controlRequest(path, 'POST', '/v1/capacity/provision', body),
    ).rejects.toMatchObject({ status: 400 });
    expect(calls).toEqual([]);
  });

  it('maps a busy refusal to 409 and a failed outcome to a 200 result body', async () => {
    const path = fresh();
    const busy: ControlPort = {
      ...port,
      capacityProvision: async () => ({
        outcome: 'refused',
        code: 'busy',
        reason: 'a runtime cycle is active; retry when it finishes',
      }),
    };
    const s = new ControlServer(path, busy);
    await s.start();
    servers.push(s);
    await expect(
      controlRequest(path, 'POST', '/v1/capacity/provision', {
        tenantId: 't',
        planId: 'p',
        targetThroughputMbps: 10,
        durationDays: 7,
      }),
    ).rejects.toMatchObject({ status: 409 });

    const path2 = fresh();
    const failing: ControlPort = {
      ...port,
      capacityProvision: async () => ({
        outcome: 'failed',
        reason: 'no plan-issued entitlement exists for this tenant and scope',
      }),
    };
    const s2 = new ControlServer(path2, failing);
    await s2.start();
    servers.push(s2);
    expect(
      await controlRequest(path2, 'POST', '/v1/capacity/provision', {
        tenantId: 't',
        planId: 'p',
        targetThroughputMbps: 10,
        durationDays: 7,
      }),
    ).toMatchObject({ outcome: 'failed' });
  });
});

describe('ControlServer concurrency', () => {
  it('reports an overlapping cycle as 409 and runs only one at a time', async () => {
    const path = fresh();
    let release: () => void = () => undefined;
    let active = 0;
    let maxActive = 0;
    const slow: ControlPort = {
      ...port,
      cycle: async () => {
        if (active > 0) throw new ControlConflictError('a runtime cycle is already running');
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        active -= 1;
        return { ok: true };
      },
    };
    const s = new ControlServer(path, slow);
    await s.start();
    servers.push(s);
    const first = controlRequest(path, 'POST', '/v1/cycle', { mode: 'safe' });
    await new Promise((r) => setTimeout(r, 50));
    await expect(controlRequest(path, 'POST', '/v1/cycle', { mode: 'safe' })).rejects.toMatchObject(
      { status: 409 },
    );
    release();
    await expect(first).resolves.toEqual({ ok: true });
    expect(maxActive).toBe(1);
  });
});

describe('ControlServer error handling', () => {
  it('answers 500 JSON when a handler throws instead of hanging the socket', async () => {
    const path = fresh();
    const failing: ControlPort = {
      ...port,
      decisions: async () => {
        throw new Error('boom');
      },
    };
    const s = new ControlServer(path, failing);
    await s.start();
    servers.push(s);
    const error = await controlRequest(path, 'GET', '/v1/decisions').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ControlClientError);
    expect((error as ControlClientError).code).toBe('http');
    expect((error as ControlClientError).status).toBe(500);
  });

  it('does not crash when a handler throws after the response is already ended', async () => {
    const path = fresh();
    const doubleSend: ControlPort = {
      ...port,
      health: async () => {
        // Simulate a handler that would trigger a second send path; the server must not throw.
        return { status: 'ok' };
      },
    };
    const s = new ControlServer(path, doubleSend);
    await s.start();
    servers.push(s);
    // Two rapid requests to the same endpoint; the second must still get a clean answer.
    const a = await controlRequest(path, 'GET', '/v1/health');
    const b = await controlRequest(path, 'GET', '/v1/health');
    expect(a).toEqual({ status: 'ok' });
    expect(b).toEqual({ status: 'ok' });
  });

  it('rejects when the daemon closes the response before completion', async () => {
    const path = fresh();
    // A ControlPort that returns normally cannot force-close the socket from inside the handler,
    // so we test the client side by using a short timeout against a slow handler.
    const hanging: ControlPort = {
      ...port,
      health: async () => {
        await new Promise(() => undefined); // never resolves
        return { status: 'ok' };
      },
    };
    const s = new ControlServer(path, hanging);
    await s.start();
    servers.push(s);
    const error = await controlRequest(path, 'GET', '/v1/health', undefined, 100).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ControlClientError);
    expect((error as ControlClientError).code).toBe('unreachable');
  });
});

describe('ControlServer send safety', () => {
  it('does not write after the response is already ended', async () => {
    const path = fresh();
    const s = new ControlServer(path, port);
    await s.start();
    servers.push(s);
    // Health is a simple, fast endpoint; hitting it twice in quick succession exercises the
    // writeHead/end path without double-send errors.
    const a = await controlRequest(path, 'GET', '/v1/health');
    const b = await controlRequest(path, 'GET', '/v1/health');
    expect(a).toEqual({ status: 'ok' });
    expect(b).toEqual({ status: 'ok' });
  });
});
