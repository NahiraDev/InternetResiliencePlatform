import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CloudPolicyPoller,
  parseRemoteDevicePolicy,
  resolveCloudPolicyConfig,
  resolveRestrictedCycleMode,
  type CloudPolicyConfig,
} from './cloud-policy.js';

const baseEnv = {
  IRP_CLOUD_API_URL: 'https://api.example.test',
  IRP_CLOUD_CREDENTIAL_ID: 'cred-1',
  CREDENTIALS_DIRECTORY: '/run/credentials/irp-daemon.service',
};

const log = { info: vi.fn(), warn: vi.fn() };

describe('cloud policy configuration', () => {
  it('is off unless the cloud device configuration is enabled', () => {
    expect(resolveCloudPolicyConfig({})).toEqual({ enabled: false });
    expect(resolveCloudPolicyConfig({ IRP_CLOUD_API_URL: 'http://api.example.test' }).enabled).toBe(
      false,
    );
  });

  it('clamps the poll interval and rejects non-numeric values', () => {
    expect(
      resolveCloudPolicyConfig({ ...baseEnv, IRP_CLOUD_POLICY_INTERVAL_SECONDS: '1' }),
    ).toMatchObject({ enabled: true, config: { intervalMs: 10_000 } });
    expect(
      resolveCloudPolicyConfig({ ...baseEnv, IRP_CLOUD_POLICY_INTERVAL_SECONDS: '9999' }),
    ).toMatchObject({ enabled: true, config: { intervalMs: 300_000 } });
    expect(
      resolveCloudPolicyConfig({ ...baseEnv, IRP_CLOUD_POLICY_INTERVAL_SECONDS: 'soon' }),
    ).toMatchObject({ enabled: false });
  });
});

describe('remote device policy semantics', () => {
  it('parses a strict policy payload and refuses unknown fields', () => {
    expect(parseRemoteDevicePolicy({ autonomousMode: false, policyVersion: 2 })).toEqual({
      autonomousMode: false,
      policyVersion: 2,
    });
    expect(() => parseRemoteDevicePolicy({ autonomousMode: true, policyVersion: 1, extra: 1 }))
      .toThrow(/unknown field/);
    expect(() => parseRemoteDevicePolicy({ autonomousMode: 'yes', policyVersion: 1 })).toThrow();
    expect(() => parseRemoteDevicePolicy({ autonomousMode: true, policyVersion: -1 })).toThrow();
    expect(() => parseRemoteDevicePolicy({ autonomousMode: true })).toThrow();
  });

  it('can only restrict the host mode, never elevate it', () => {
    expect(resolveRestrictedCycleMode('live', false)).toBe('safe');
    expect(resolveRestrictedCycleMode('live', true)).toBe('live');
    expect(resolveRestrictedCycleMode('safe', true)).toBe('safe');
    expect(resolveRestrictedCycleMode('simulation', true)).toBe('simulation');
    expect(resolveRestrictedCycleMode('safe', undefined)).toBe('safe');
  });
});

interface FakePolicyApi {
  url: string;
  seen: { tokenCalls: number; policyCalls: number; policyMethods: string[] };
  close: () => Promise<void>;
}

const startFakeApi = async (policy: Record<string, unknown>): Promise<FakePolicyApi> => {
  const seen = { tokenCalls: 0, policyCalls: 0, policyMethods: [] as string[] };
  let issued = 0;
  const server: Server = createServer(async (req: IncomingMessage, res) => {
    for await (const _chunk of req) {
      // drain
    }
    const send = (status: number, json: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(json));
    };
    if (req.url === '/api/v1/auth/remote/token') {
      seen.tokenCalls += 1;
      issued += 1;
      return send(200, {
        success: true,
        data: {
          accessToken: `access-${issued}`,
          expiresIn: 900,
          device: { deviceId: 'device-1' },
        },
      });
    }
    if (req.headers.authorization !== `Bearer access-${issued}`)
      return send(401, { success: false });
    if (req.url === '/api/v1/remote/devices/device-1/policy') {
      seen.policyMethods.push(req.method ?? '');
      if (req.method !== 'GET') return send(405, { success: false });
      seen.policyCalls += 1;
      return send(200, { success: true, data: policy });
    }
    return send(404, {});
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    seen,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
};

const configFor = (url: string): CloudPolicyConfig => ({
  apiUrl: url,
  credentialId: 'cred-1',
  credentialRef: 'irp-cloud-device-secret',
  credentialsDirectory: '/unused',
  pollIntervalMs: 10_000,
  intervalMs: 10_000,
});

let closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(closers.map((close) => close()));
  closers = [];
  vi.clearAllMocks();
});

describe('cloud policy poller', () => {
  it('fetches the device policy with its own credential and hands it over unchanged', async () => {
    const api = await startFakeApi({
      deviceId: 'device-1',
      autonomousMode: false,
      policyVersion: 3,
      updatedBy: 'admin-1',
      updatedAt: '2026-12-20T10:00:00.000Z',
    });
    closers.push(api.close);
    const onPolicy = vi.fn();
    const poller = new CloudPolicyPoller({
      config: configFor(api.url),
      onPolicy,
      log,
      readSecret: async () => 'device-secret',
    });
    expect(await poller.pollOnce()).toBe('applied');
    expect(await poller.pollOnce()).toBe('applied');
    expect(api.seen.tokenCalls).toBe(1);
    expect(api.seen.policyMethods).toEqual(['GET', 'GET']);
    expect(onPolicy).toHaveBeenCalledWith({
      autonomousMode: false,
      policyVersion: 3,
      updatedBy: 'admin-1',
      updatedAt: '2026-12-20T10:00:00.000Z',
    });
  });

  it('refuses malformed or another-device policy payloads without applying them', async () => {
    const api = await startFakeApi({
      deviceId: 'device-2',
      autonomousMode: true,
      policyVersion: 1,
    });
    closers.push(api.close);
    const onPolicy = vi.fn();
    const poller = new CloudPolicyPoller({
      config: configFor(api.url),
      onPolicy,
      log,
      readSecret: async () => 'device-secret',
    });
    expect(await poller.pollOnce()).toBe('error');
    expect(onPolicy).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalled();
  });
});
