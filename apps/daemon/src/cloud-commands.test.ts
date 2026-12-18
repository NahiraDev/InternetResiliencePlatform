import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CloudCommandPoller,
  resolveCloudCommandConfig,
  type CloudCommandConfig,
} from './cloud-commands.js';

const baseEnv = {
  IRP_CLOUD_API_URL: 'https://api.example.test',
  IRP_CLOUD_CREDENTIAL_ID: 'cred-1',
  CREDENTIALS_DIRECTORY: '/run/credentials/irp-daemon.service',
};

describe('cloud command configuration', () => {
  it('is off unless an API URL is configured', () => {
    expect(resolveCloudCommandConfig({})).toEqual({ enabled: false });
  });

  it('accepts https and loopback http, and clamps the poll interval', () => {
    const ok = resolveCloudCommandConfig({ ...baseEnv, IRP_CLOUD_POLL_INTERVAL_SECONDS: '1' });
    expect(ok).toMatchObject({
      enabled: true,
      config: { apiUrl: 'https://api.example.test', pollIntervalMs: 10_000 },
    });
    expect(
      resolveCloudCommandConfig({
        ...baseEnv,
        IRP_CLOUD_API_URL: 'http://127.0.0.1:8080/',
        IRP_CLOUD_POLL_INTERVAL_SECONDS: '9999',
      }),
    ).toMatchObject({
      enabled: true,
      config: { apiUrl: 'http://127.0.0.1:8080', pollIntervalMs: 300_000 },
    });
  });

  it.each([
    ['plain http to a remote host', { IRP_CLOUD_API_URL: 'http://api.example.test' }],
    ['credentials in the URL', { IRP_CLOUD_API_URL: 'https://user:pw@api.example.test' }],
    ['a missing credential id', { IRP_CLOUD_CREDENTIAL_ID: '' }],
    ['a path-like credential reference', { IRP_CLOUD_CREDENTIAL_REF: '../etc/shadow' }],
    ['a missing credentials directory', { CREDENTIALS_DIRECTORY: '' }],
    ['a non-numeric interval', { IRP_CLOUD_POLL_INTERVAL_SECONDS: 'soon' }],
  ])('refuses %s', (_name, override) => {
    const result = resolveCloudCommandConfig({ ...baseEnv, ...override });
    expect(result.enabled).toBe(false);
    expect(result.error).toBeTruthy();
  });
});

interface QueuedCommand {
  id: string;
  type: string;
  payload?: Record<string, unknown>;
  expiresAt?: string;
}

/** Faults a test can switch on in the stand-in API. */
interface Faults {
  dropResults: number;
  rotateTokenOnce: boolean;
  revoked: boolean;
}

/** A small stand-in for the control-plane API with the real route shapes. */
const startFakeApi = async (commands: QueuedCommand[]) => {
  const seen = {
    tokenCalls: 0,
    results: [] as { id: string; body: { status: string; result?: Record<string, unknown> } }[],
    badAuth: 0,
  };
  const faults: Faults = { dropResults: 0, rotateTokenOnce: false, revoked: false };
  let issued = 0;
  const server: Server = createServer(async (req: IncomingMessage, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    const send = (status: number, json: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(json));
    };
    if (req.url === '/api/v1/auth/remote/token') {
      seen.tokenCalls += 1;
      if (faults.revoked || body.secret !== 'device-secret') return send(401, { success: false });
      issued += 1;
      return send(200, {
        success: true,
        data: { accessToken: `access-${issued}`, expiresIn: 900 },
      });
    }
    if (faults.rotateTokenOnce && req.url === '/api/v1/remote/commands/pull') {
      faults.rotateTokenOnce = false;
      return send(401, { success: false });
    }
    if (req.headers.authorization !== `Bearer access-${issued}`) {
      seen.badAuth += 1;
      return send(401, { success: false });
    }
    if (req.url === '/api/v1/remote/commands/pull')
      return send(200, { success: true, data: commands.shift() ?? null });
    const match = /^\/api\/v1\/remote\/commands\/([^/]+)\/result$/.exec(req.url ?? '');
    if (match && faults.dropResults > 0) {
      faults.dropResults -= 1;
      return req.socket.destroy();
    }
    if (match) {
      seen.results.push({ id: match[1]!, body });
      return send(200, { success: true, data: { id: match[1], status: body.status } });
    }
    return send(404, {});
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    seen,
    faults,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
};

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
const fakePort = () => ({
  health: vi.fn(async (): Promise<unknown> => ({ lifecycle: 'running' })),
  cycle: vi.fn(async (_mode: 'simulation' | 'safe') => ({ outcome: 'observed' })),
  gatewayRevert: vi.fn(
    async (_request: { gatewayId: string }) => ({ outcome: 'reverted' }) as Record<string, unknown>,
  ),
});

let closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(closers.map((close) => close()));
  closers = [];
  vi.clearAllMocks();
});

const poller = async (
  commands: QueuedCommand[],
  port = fakePort(),
  secret = 'device-secret',
  journalPath?: string,
) => {
  const api = await startFakeApi(commands);
  closers.push(api.close);
  const config: CloudCommandConfig = {
    apiUrl: api.url,
    credentialId: 'cred-1',
    credentialRef: 'irp-cloud-device-secret',
    credentialsDirectory: '/unused',
    pollIntervalMs: 10_000,
  };
  return {
    api,
    port,
    poller: new CloudCommandPoller({
      config,
      port,
      log,
      readSecret: async () => secret,
      ...(journalPath ? { journalPath } : {}),
    }),
  };
};

describe('cloud command poller', () => {
  it('reports idle when there is no work and authenticates once for several polls', async () => {
    const { api, poller: p } = await poller([]);
    expect(await p.pollOnce()).toBe('idle');
    expect(await p.pollOnce()).toBe('idle');
    expect(api.seen.tokenCalls).toBe(1);
  });

  it('runs report-status and refresh-probes through the control port and acknowledges each', async () => {
    const {
      api,
      port,
      poller: p,
    } = await poller([
      { id: 'c1', type: 'report-status' },
      { id: 'c2', type: 'refresh-probes' },
    ]);
    expect(await p.pollOnce()).toBe('handled');
    expect(await p.pollOnce()).toBe('handled');
    expect(port.health).toHaveBeenCalledTimes(1);
    expect(port.cycle).toHaveBeenCalledWith('safe');
    expect(api.seen.results).toEqual([
      { id: 'c1', body: { status: 'succeeded', result: { lifecycle: 'running' } } },
      { id: 'c2', body: { status: 'succeeded', result: { outcome: 'observed' } } },
    ]);
  });

  it('reverts a gateway only through the runtime and reports a refusal as failed', async () => {
    const port = fakePort();
    port.gatewayRevert
      .mockResolvedValueOnce({ outcome: 'reverted' })
      .mockResolvedValueOnce({ outcome: 'refused', reason: 'mutation disabled' })
      .mockResolvedValueOnce({ outcome: 'already-reverted' })
      .mockResolvedValueOnce({ code: 'not-authorized', reason: 'mutation disabled' });
    const { api, poller: p } = await poller(
      [
        { id: 'g1', type: 'revert-gateway', payload: { gatewayId: 'gw-1' } },
        { id: 'g2', type: 'revert-gateway', payload: { gatewayId: 'gw-1' } },
        { id: 'g3', type: 'revert-gateway', payload: { gatewayId: 'gw-1' } },
        { id: 'g4', type: 'revert-gateway', payload: { gatewayId: 'gw-1' } },
      ],
      port,
    );
    await p.pollOnce();
    await p.pollOnce();
    await p.pollOnce();
    await p.pollOnce();
    expect(port.gatewayRevert).toHaveBeenNthCalledWith(1, { gatewayId: 'gw-1' });
    expect(api.seen.results.map((r) => r.body.status)).toEqual([
      'succeeded',
      'failed',
      'succeeded',
      'failed',
    ]);
    expect(api.seen.results[3]!.body.result).toMatchObject({ code: 'not-authorized' });
  });

  it('rejects a redirect before the credential-bearing token request can be forwarded', async () => {
    const forwarded = { count: 0 };
    const receiver: Server = createServer((_req, res) => {
      forwarded.count += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ success: true, data: { accessToken: 'stolen' } }));
    });
    await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve));
    const receiverUrl = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/capture`;

    const redirector: Server = createServer((_req, res) => {
      res.writeHead(307, { location: receiverUrl });
      res.end();
    });
    await new Promise<void>((resolve) => redirector.listen(0, '127.0.0.1', resolve));
    closers.push(() => new Promise<void>((resolve) => redirector.close(() => resolve())));
    closers.push(() => new Promise<void>((resolve) => receiver.close(() => resolve())));

    const config: CloudCommandConfig = {
      apiUrl: `http://127.0.0.1:${(redirector.address() as AddressInfo).port}`,
      credentialId: 'cred-1',
      credentialRef: 'irp-cloud-device-secret',
      credentialsDirectory: '/unused',
      pollIntervalMs: 10_000,
    };
    const port = fakePort();
    const p = new CloudCommandPoller({
      config,
      port,
      log,
      readSecret: async () => 'device-secret',
    });

    expect(await p.pollOnce()).toBe('error');
    expect(forwarded.count).toBe(0);
    expect(port.health).not.toHaveBeenCalled();
  });

  it('rejects an oversized response stream before attempting JSON parsing', async () => {
    const port = fakePort();
    const oversizedFetch = vi.fn(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode('{"success":true}'.padEnd(64 * 1024 + 1, ' ')),
              );
              controller.close();
            },
          }),
          { status: 200 },
        ),
    );
    const p = new CloudCommandPoller({
      config: {
        apiUrl: 'https://api.example.test',
        credentialId: 'cred-1',
        credentialRef: 'irp-cloud-device-secret',
        credentialsDirectory: '/unused',
        pollIntervalMs: 10_000,
      },
      port,
      log,
      readSecret: async () => 'device-secret',
      fetch: oversizedFetch,
    });

    const parse = vi.spyOn(JSON, 'parse');
    try {
      expect(await p.pollOnce()).toBe('error');
      expect(parse).not.toHaveBeenCalled();
    } finally {
      parse.mockRestore();
    }
    expect(oversizedFetch).toHaveBeenCalledTimes(1);
    expect(port.health).not.toHaveBeenCalled();
  });

  it('never executes an unknown type or a malformed revert, and reports why', async () => {
    const {
      api,
      port,
      poller: p,
    } = await poller([
      { id: 'x1', type: 'run-shell', payload: { cmd: 'id' } },
      { id: 'x2', type: 'revert-gateway', payload: {} },
    ]);
    await p.pollOnce();
    await p.pollOnce();
    expect(port.gatewayRevert).not.toHaveBeenCalled();
    expect(port.cycle).not.toHaveBeenCalled();
    expect(api.seen.results.map((r) => r.body.status)).toEqual(['failed', 'failed']);
  });

  it('turns a runtime exception into a failed result instead of crashing', async () => {
    const port = fakePort();
    port.health.mockRejectedValueOnce(new Error('daemon is stopping'));
    const { api, poller: p } = await poller([{ id: 'e1', type: 'report-status' }], port);
    expect(await p.pollOnce()).toBe('handled');
    expect(api.seen.results[0]).toEqual({
      id: 'e1',
      body: { status: 'failed', result: { error: 'daemon is stopping' } },
    });
  });

  it('bounds a large result instead of sending it', async () => {
    const port = fakePort();
    port.health.mockResolvedValueOnce({ blob: 'x'.repeat(50_000) });
    const { api, poller: p } = await poller([{ id: 'b1', type: 'report-status' }], port);
    await p.pollOnce();
    expect(api.seen.results[0]!.body.result).toMatchObject({ truncated: true });
  });

  it('reports an error and runs nothing when the device secret is refused', async () => {
    const {
      api,
      port,
      poller: p,
    } = await poller([{ id: 'n1', type: 'report-status' }], fakePort(), 'wrong-secret');
    expect(await p.pollOnce()).toBe('error');
    expect(port.health).not.toHaveBeenCalled();
    expect(api.seen.results).toEqual([]);
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain('wrong-secret');
  });

  it('keeps running when the API is unreachable', async () => {
    const api = await startFakeApi([]);
    const url = api.url;
    await api.close();
    const p = new CloudCommandPoller({
      config: {
        apiUrl: url,
        credentialId: 'cred-1',
        credentialRef: 'r',
        credentialsDirectory: '/unused',
        pollIntervalMs: 10_000,
      },
      port: fakePort(),
      log,
      readSecret: async () => 'device-secret',
    });
    expect(await p.pollOnce()).toBe('error');
  });
});

describe('cloud command delivery guarantees', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'irp-cloud-journal-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const revert = { id: 'dup-1', type: 'revert-gateway', payload: { gatewayId: 'gw-1' } };

  it('runs a command delivered twice once and acknowledges both deliveries with the same outcome', async () => {
    const port = fakePort();
    const { api, poller: p } = await poller([revert, revert], port);
    expect(await p.pollOnce()).toBe('handled');
    expect(await p.pollOnce()).toBe('handled');
    expect(port.gatewayRevert).toHaveBeenCalledTimes(1);
    expect(api.seen.results).toHaveLength(2);
    expect(api.seen.results[1]).toEqual(api.seen.results[0]);
  });

  it('recovers from a dropped connection during the acknowledgement without running the command again', async () => {
    const port = fakePort();
    const { api, poller: p } = await poller([revert, revert], port);
    api.faults.dropResults = 1;
    expect(await p.pollOnce()).toBe('error');
    expect(api.seen.results).toEqual([]);
    // The connection is back and the control plane re-leases the unacknowledged command.
    expect(await p.pollOnce()).toBe('handled');
    expect(port.gatewayRevert).toHaveBeenCalledTimes(1);
    expect(api.seen.results).toEqual([
      { id: 'dup-1', body: { status: 'succeeded', result: { outcome: 'reverted' } } },
    ]);
  });

  it('does not run a command twice after the daemon restarts before it was acknowledged', async () => {
    const journal = join(dir, 'state', 'cloud-commands.json');
    const first = fakePort();
    const a = await poller([revert], first, 'device-secret', journal);
    a.api.faults.dropResults = 1;
    expect(await a.poller.pollOnce()).toBe('error');
    expect(first.gatewayRevert).toHaveBeenCalledTimes(1);
    expect((await stat(journal)).mode & 0o777).toBe(0o600);

    // A new process, a fresh poller, the same state directory.
    const second = fakePort();
    const b = await poller([revert], second, 'device-secret', journal);
    expect(await b.poller.pollOnce()).toBe('handled');
    expect(second.gatewayRevert).not.toHaveBeenCalled();
    expect(b.api.seen.results).toEqual([
      { id: 'dup-1', body: { status: 'succeeded', result: { outcome: 'reverted' } } },
    ]);
  });

  it('keeps working when the journal is corrupt', async () => {
    const journal = join(dir, 'cloud-commands.json');
    await writeFile(journal, '{not json');
    const port = fakePort();
    const { api, poller: p } = await poller(
      [{ id: 'r1', type: 'report-status' }],
      port,
      'device-secret',
      journal,
    );
    expect(await p.pollOnce()).toBe('handled');
    expect(port.health).toHaveBeenCalledTimes(1);
    expect(api.seen.results).toHaveLength(1);
    expect(JSON.parse(await readFile(journal, 'utf8')).entries.r1.outcome.status).toBe('succeeded');
  });

  it('never executes a command whose expiry has passed and reports it as failed', async () => {
    const port = fakePort();
    const { api, poller: p } = await poller(
      [{ ...revert, id: 'old-1', expiresAt: new Date(Date.now() - 1000).toISOString() }],
      port,
    );
    expect(await p.pollOnce()).toBe('handled');
    expect(port.gatewayRevert).not.toHaveBeenCalled();
    expect(api.seen.results).toEqual([
      {
        id: 'old-1',
        body: { status: 'failed', result: { error: 'command expired before execution' } },
      },
    ]);
  });

  it('renews a rotated access token once and carries on', async () => {
    const { api, poller: p } = await poller([{ id: 'r1', type: 'report-status' }]);
    api.faults.rotateTokenOnce = true;
    expect(await p.pollOnce()).toBe('handled');
    expect(api.seen.tokenCalls).toBe(2);
    expect(api.seen.results).toHaveLength(1);
  });

  it('stops executing once the device credential is revoked and backs off instead of hammering', async () => {
    const port = fakePort();
    const { api, poller: p } = await poller(
      [
        { id: 'a', type: 'report-status' },
        { id: 'b', type: 'report-status' },
      ],
      port,
    );
    expect(await p.pollOnce()).toBe('handled');
    api.faults.revoked = true;
    api.faults.rotateTokenOnce = true; // the cached token stops working, and the secret is no longer accepted
    expect(await p.pollOnce()).toBe('error');
    expect(port.health).toHaveBeenCalledTimes(1);
    expect(api.seen.results.map((r) => r.id)).toEqual(['a']);
  });
});
