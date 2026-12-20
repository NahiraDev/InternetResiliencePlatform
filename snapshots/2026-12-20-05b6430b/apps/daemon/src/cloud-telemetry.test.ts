import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MonitoringSnapshot } from '@irp/network';
import {
  CloudTelemetryReporter,
  createNetworkTelemetryCapture,
  resolveCloudTelemetryConfig,
  type CloudTelemetryConfig,
  type DeviceTelemetryPayload,
} from './cloud-telemetry.js';

const baseEnv = {
  IRP_CLOUD_API_URL: 'https://api.example.test',
  IRP_CLOUD_CREDENTIAL_ID: 'cred-1',
  CREDENTIALS_DIRECTORY: '/run/credentials/irp-daemon.service',
};

const payload = (overrides: Partial<DeviceTelemetryPayload> = {}): DeviceTelemetryPayload => ({
  connection: 'online',
  interfaceCount: 2,
  defaultRouteAvailable: true,
  dnsReachable: true,
  sampleCount: 4,
  availabilityPercent: 100,
  medianLatencyMs: 12,
  packetLossPercent: 0,
  capturedAt: '2026-12-20T10:00:00.000Z',
  ...overrides,
});

describe('cloud telemetry configuration', () => {
  it('is off unless the cloud device configuration is enabled', () => {
    expect(resolveCloudTelemetryConfig({})).toEqual({ enabled: false });
    expect(
      resolveCloudTelemetryConfig({ ...baseEnv, IRP_CLOUD_API_URL: 'http://api.example.test' }),
    ).toMatchObject({ enabled: false, error: expect.stringMatching(/https/) });
  });

  it('defaults to 60 s and clamps the telemetry interval between 30 s and 1 h', () => {
    expect(resolveCloudTelemetryConfig(baseEnv)).toMatchObject({
      enabled: true,
      config: { apiUrl: 'https://api.example.test', intervalMs: 60_000 },
    });
    expect(
      resolveCloudTelemetryConfig({ ...baseEnv, IRP_CLOUD_TELEMETRY_INTERVAL_SECONDS: '1' }),
    ).toMatchObject({ enabled: true, config: { intervalMs: 30_000 } });
    expect(
      resolveCloudTelemetryConfig({ ...baseEnv, IRP_CLOUD_TELEMETRY_INTERVAL_SECONDS: '9999' }),
    ).toMatchObject({ enabled: true, config: { intervalMs: 3_600_000 } });
  });

  it('rejects a non-numeric telemetry interval', () => {
    const result = resolveCloudTelemetryConfig({
      ...baseEnv,
      IRP_CLOUD_TELEMETRY_INTERVAL_SECONDS: 'soon',
    });
    expect(result.enabled).toBe(false);
    expect(result.error).toMatch(/not a number/);
  });
});

describe('network telemetry capture', () => {
  it('derives the report from real local probe measurements', async () => {
    const snapshot: MonitoringSnapshot = {
      status: 'degraded',
      score: { id: 'score-1', timestamp: '2026-12-20T10:00:00.000Z', score: 60, factors: {} },
      measurements: [
        {
          id: 'm1',
          timestamp: '2026-12-20T09:59:59.000Z',
          probeType: 'dns',
          latency: 10,
          success: true,
          error: null,
          metadata: {},
        },
        {
          id: 'm2',
          timestamp: '2026-12-20T09:59:59.000Z',
          probeType: 'ip',
          latency: 5,
          success: true,
          error: null,
          metadata: {},
        },
        {
          id: 'm3',
          timestamp: '2026-12-20T09:59:59.000Z',
          probeType: 'ip',
          latency: 15,
          success: true,
          error: null,
          metadata: {},
        },
        {
          id: 'm4',
          timestamp: '2026-12-20T09:59:59.000Z',
          probeType: 'tcp',
          latency: null,
          success: false,
          error: 'refused',
          metadata: {},
        },
      ],
      failures: { tcp: 1 },
      issues: ['tcp failed'],
    };
    const capture = createNetworkTelemetryCapture({ runOnce: async () => snapshot });
    expect(await capture()).toEqual({
      connection: 'degraded',
      interfaceCount: 2,
      defaultRouteAvailable: true,
      dnsReachable: true,
      sampleCount: 4,
      availabilityPercent: 75,
      medianLatencyMs: 10,
      packetLossPercent: 25,
      capturedAt: '2026-12-20T10:00:00.000Z',
    });
  });

  it('reports an offline snapshot with no measurements honestly', async () => {
    const capture = createNetworkTelemetryCapture({
      runOnce: async () => ({
        status: 'unhealthy',
        score: { id: 's', timestamp: '2026-12-20T10:00:00.000Z', score: 0, factors: {} },
        measurements: [],
        failures: {},
        issues: [],
      }),
    });
    expect(await capture()).toMatchObject({
      connection: 'offline',
      interfaceCount: 0,
      defaultRouteAvailable: false,
      dnsReachable: false,
      sampleCount: 0,
      availabilityPercent: 0,
      medianLatencyMs: null,
      packetLossPercent: 0,
    });
  });
});

interface ReportRecord {
  method: string;
  path: string;
  auth: string | undefined;
  body: Record<string, unknown>;
}

interface Faults {
  rotateOnce: boolean;
  failReport: number;
}

const startFakeApi = async () => {
  const faults: Faults = { rotateOnce: false, failReport: 0 };
  const seen = { tokenCalls: 0, reports: [] as ReportRecord[] };
  let issued = 0;
  const server: Server = createServer(async (req: IncomingMessage, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = chunks.length ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>) : {};
    const send = (status: number, json: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(json));
    };
    if (req.url === '/api/v1/auth/remote/token') {
      seen.tokenCalls += 1;
      if (body.credentialId !== 'cred-1' || body.secret !== 'device-secret')
        return send(401, { success: false });
      issued += 1;
      return send(200, {
        success: true,
        data: {
          accessToken: `access-${issued}`,
          expiresIn: 900,
          device: { credentialId: 'cred-1', deviceId: 'device-xyz' },
        },
      });
    }
    const match = /^\/api\/v1\/remote\/devices\/([^/]+)\/telemetry$/.exec(req.url ?? '');
    if (match && req.method === 'PUT') {
      if (faults.rotateOnce) {
        faults.rotateOnce = false;
        return send(401, { success: false });
      }
      if (req.headers.authorization !== `Bearer access-${issued}`)
        return send(401, { success: false });
      if (faults.failReport > 0) {
        faults.failReport -= 1;
        return send(500, { success: false });
      }
      seen.reports.push({
        method: req.method ?? '',
        path: req.url ?? '',
        auth: req.headers.authorization,
        body,
      });
      return send(200, { success: true, data: { deviceId: match[1], connection: body.connection } });
    }
    return send(404, {});
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    seen,
    faults,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
};

const makeLogger = () => {
  const infos: Array<{ message: string; fields?: Record<string, unknown> }> = [];
  const warns: Array<{ message: string; fields?: Record<string, unknown> }> = [];
  return {
    infos,
    warns,
    log: {
      info: (message: string, fields?: Record<string, unknown>) =>
        infos.push(fields === undefined ? { message } : { message, fields }),
      warn: (message: string, fields?: Record<string, unknown>) =>
        warns.push(fields === undefined ? { message } : { message, fields }),
    },
  };
};

const telemetryConfig = (apiUrl: string, intervalMs = 60_000): CloudTelemetryConfig => ({
  apiUrl,
  credentialId: 'cred-1',
  credentialRef: 'irp-cloud-device-secret',
  credentialsDirectory: '/unused',
  pollIntervalMs: 30_000,
  intervalMs,
});

describe('cloud telemetry reporter', () => {
  let closeServer: (() => Promise<void>) | undefined;
  afterEach(async () => {
    if (closeServer) await closeServer();
    closeServer = undefined;
  });

  const reporter = async (overrides: { intervalMs?: number; capture?: () => Promise<DeviceTelemetryPayload> } = {}) => {
    const api = await startFakeApi();
    closeServer = api.close;
    const logger = makeLogger();
    const instance = new CloudTelemetryReporter({
      config: telemetryConfig(api.url, overrides.intervalMs ?? 60_000),
      capture: overrides.capture ?? (async () => payload()),
      log: logger.log,
      readSecret: async () => 'device-secret',
    });
    return { api, logger, instance };
  };

  it('authenticates with the device credential and PUTs the real report to its own device path', async () => {
    const { api, logger, instance } = await reporter();
    expect(await instance.reportOnce()).toBe('reported');
    expect(api.seen.tokenCalls).toBe(1);
    expect(api.seen.reports).toEqual([
      {
        method: 'PUT',
        path: '/api/v1/remote/devices/device-xyz/telemetry',
        auth: 'Bearer access-1',
        body: payload(),
      },
    ]);
    expect(logger.infos.at(-1)).toMatchObject({
      message: 'cloud telemetry reported',
      fields: { deviceId: 'device-xyz', connection: 'online', sampleCount: 4 },
    });
    expect(JSON.stringify(logger.infos) + JSON.stringify(logger.warns)).not.toContain('device-secret');

    // The cached access token is reused on the next report.
    expect(await instance.reportOnce()).toBe('reported');
    expect(api.seen.tokenCalls).toBe(1);
    expect(api.seen.reports).toHaveLength(2);
  });

  it('renews the device token once on 401 and retries the report', async () => {
    const { api, logger, instance } = await reporter();
    api.faults.rotateOnce = true;
    expect(await instance.reportOnce()).toBe('reported');
    expect(api.seen.tokenCalls).toBe(2);
    expect(api.seen.reports).toHaveLength(1);
    expect(api.seen.reports[0]).toMatchObject({ auth: 'Bearer access-2', path: '/api/v1/remote/devices/device-xyz/telemetry' });
    expect(logger.warns).toHaveLength(0);
  });

  it('logs a bounded failure without leaking the credential when capture or the API fails', async () => {
    const failing = await reporter({
      capture: async () => {
        throw new Error('all probes timed out');
      },
    });
    expect(await failing.instance.reportOnce()).toBe('error');
    expect(failing.api.seen.tokenCalls).toBe(0);
    expect(failing.logger.warns.at(-1)).toMatchObject({
      message: 'cloud telemetry report failed',
      fields: { error: 'all probes timed out' },
    });

    const refused = await reporter();
    refused.api.faults.failReport = 1;
    expect(await refused.instance.reportOnce()).toBe('error');
    expect(refused.logger.warns.at(-1)).toMatchObject({
      message: 'cloud telemetry report failed',
      fields: { error: 'telemetry report failed (HTTP 500)' },
    });
    expect(refused.api.seen.reports).toHaveLength(0);
  });

  it('reports periodically after start, retries after a failure, and stops cleanly', async () => {
    let calls = 0;
    const { api, instance } = await reporter({
      intervalMs: 20,
      capture: async () => {
        calls += 1;
        if (calls === 1) throw new Error('transient capture failure');
        return payload();
      },
    });
    instance.start();
    await vi.waitFor(() => expect(api.seen.reports.length).toBeGreaterThanOrEqual(2), {
      timeout: 2_000,
    });
    await instance.stop();
    const afterStop = calls;
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(calls).toBe(afterStop);
    expect(api.seen.tokenCalls).toBe(1);
    instance.start();
    await vi.waitFor(() => expect(calls).toBeGreaterThan(afterStop), { timeout: 2_000 });
    await instance.stop();
  });
});
