import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CliError, createProgram, printJson } from './index.js';

const cleanup: Array<() => void> = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

const serve = async (
  handler: (url: string, method: string, body: string) => unknown,
): Promise<string> => {
  const dir = mkdtempSync(join(tmpdir(), 'irp-cli-'));
  const path = join(dir, 'irp.sock');
  const server: Server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const out = handler(req.url ?? '', req.method ?? '', body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out));
    });
  });
  await new Promise<void>((r) => server.listen(path, r));
  cleanup.push(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return path;
};

const run = async (...args: string[]): Promise<string> => {
  const lines: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((m: unknown) => void lines.push(String(m)));
  await createProgram().parseAsync(['node', 'irp', ...args]);
  return lines.join('\n');
};

describe('CLI command registration', () => {
  it('registers core commands without parsing process argv at import time', () => {
    const commands = createProgram().commands.map((command) => command.name());
    expect(commands).toEqual(
      expect.arrayContaining([
        'version',
        'status',
        'config',
        'providers',
        'benchmark',
        'metrics',
        'events',
        'reload',
        'network',
        'runtime',
        'gateway',
        'capacity',
        'enable',
        'disable',
        'doctor',
      ]),
    );
  });
  it('no longer ships commands that only pretended to act', () => {
    const commands = createProgram().commands.map((command) => command.name());
    expect(commands).not.toContain('autopilot');
    const runtime = createProgram().commands.find((c) => c.name() === 'runtime')!;
    expect(runtime.commands.map((c) => c.name())).not.toContain('conflicts');
  });
  it('serializes command output as stable pretty JSON', () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    printJson({ status: 'created' });
    expect(spy).toHaveBeenCalledWith('{\n  "status": "created"\n}');
  });
  it('reports the shipped package version, not a stale hardcoded one', async () => {
    const { readFileSync } = await import('node:fs');
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      version: string;
    };
    expect(pkg.version).not.toBe('0.1.0');
    expect(await run('version')).toContain(`InternetResiliencePlatform ${pkg.version}`);
  });
});

describe('CLI talks to the running daemon', () => {
  it('status/decisions read from the daemon socket', async () => {
    const socket = await serve((url) => {
      if (url === '/v1/health')
        return {
          lifecycle: 'running',
          authorization: {
            requestedMode: 'safe',
            effectiveMode: 'safe',
            liveActive: false,
            blockers: [],
          },
          storage: { persistent: true },
          scheduler: { enabled: true },
        };
      if (url === '/v1/snapshot') return { health: { status: 'healthy' } };
      return [{ decisionId: 'd1', outcome: 'noop' }];
    });
    const status = JSON.parse(await run('status', '--socket', socket));
    expect(status).toMatchObject({
      reachable: true,
      state: 'healthy',
      effectiveMode: 'safe',
      storage: 'persistent',
    });
    expect(process.exitCode).toBe(0);
    expect(JSON.parse(await run('runtime', 'decisions', '--socket', socket))).toEqual([
      expect.objectContaining({
        decisionId: 'd1',
        outcome: 'noop',
        execution: 'none',
        executedAndVerified: false,
      }),
    ]);
  });

  it('cycle posts safe by default, simulation on request', async () => {
    const seen: string[] = [];
    const socket = await serve((url, method, body) => {
      seen.push(`${method} ${url} ${body}`);
      return { ok: true };
    });
    await run('runtime', 'cycle', '--socket', socket);
    await run('runtime', 'cycle', '--simulate', '--socket', socket);
    expect(seen).toEqual([
      'POST /v1/cycle {"mode":"safe"}',
      'POST /v1/cycle {"mode":"simulation"}',
    ]);
  });

  it('refuses a live cycle without contacting the daemon', async () => {
    const seen: string[] = [];
    const socket = await serve((url) => {
      seen.push(url);
      return {};
    });
    await expect(run('runtime', 'cycle', '--live', '--socket', socket)).rejects.toThrow(CliError);
    expect(seen).toEqual([]);
  });

  it('fails loudly (not with fake output) when no daemon is running', async () => {
    const socket = join(tmpdir(), 'irp-cli-missing', 'none.sock');
    await expect(run('status', '--socket', socket)).rejects.toThrow(/no daemon is listening/);
  });

  it('doctor reports unreachable daemon and exits non-zero', async () => {
    const socket = join(tmpdir(), 'irp-cli-missing', 'none.sock');
    const out = JSON.parse(await run('doctor', '--socket', socket)) as {
      running: boolean;
      state: string;
    };
    expect(out.running).toBe(false);
    expect(out.state).toBe('unreachable');
    expect(process.exitCode).toBe(3);
  });
});

describe('irp gateway', () => {
  it('inspects, reverts and resumes through the daemon', async () => {
    const seen: string[] = [];
    const socket = await serve((url, method, body) => {
      seen.push(`${method} ${url} ${body}`);
      return url.endsWith('/revert') ? { outcome: 'reverted' } : { ok: true };
    });
    await run('gateway', 'status', '--socket', socket);
    await run('gateway', 'revert', 'gw', '--revision', 'r1', '--socket', socket);
    await run('gateway', 'resume', 'gw', '--socket', socket);
    expect(seen).toEqual([
      'GET /v1/gateway ',
      'POST /v1/gateway/revert {"gatewayId":"gw","revision":"r1"}',
      'POST /v1/gateway/resume {"gatewayId":"gw"}',
    ]);
    expect(process.exitCode).toBeUndefined();
  });

  it('exits non-zero when the revert is incomplete', async () => {
    const socket = await serve(() => ({ outcome: 'incomplete', remaining: ['interface'] }));
    expect(await run('gateway', 'revert', 'gw', '--socket', socket)).toContain('incomplete');
    expect(process.exitCode).toBe(1);
  });

  it('lists enrolled gateways with their selection state', async () => {
    const socket = await serve(() => ({
      configured: true,
      selection: {
        selectedGatewayId: 'gw-fast',
        operationalGatewayId: 'gw-fast',
        gateways: [
          {
            gatewayId: 'gw-fast',
            underlaySourceId: 'linux-host:eth0',
            endpoint: '198.51.100.10:51820',
            protocol: 'wireguard',
            trust: 'trusted',
            lifecycle: 'active',
            selected: true,
            connected: true,
            operational: true,
            committed: true,
          },
        ],
      },
    }));
    const output = await run('gateway', 'list', '--socket', socket);
    expect(output).toContain('"gatewayId": "gw-fast"');
    expect(output).toContain('"operationalGatewayId": "gw-fast"');
    expect(process.exitCode).toBeUndefined();
  });

  it('validates gateway configuration and exits non-zero when invalid', async () => {
    const socket = await serve(() => ({
      configured: false,
      requested: true,
      configurationErrors: ['gateway enrollment: schemaVersion must be 1'],
      enrollment: { error: 'gateway enrollment: schemaVersion must be 1' },
      selection: { gateways: [] },
    }));
    const output = await run('gateway', 'validate', '--socket', socket);
    expect(output).toContain('"valid": false');
    expect(output).toContain('schemaVersion must be 1');
    expect(output).toContain(
      'enrollment file problem: gateway enrollment: schemaVersion must be 1',
    );
    expect(output).toContain('provisioned client WireGuard key is required');
    expect(process.exitCode).toBe(1);
  });

  it('lists exact prerequisites when gateway selection was never requested', async () => {
    const socket = await serve(() => ({
      configured: false,
      requested: false,
      configurationErrors: [],
      selection: { gateways: [] },
    }));
    const output = await run('gateway', 'validate', '--socket', socket);
    expect(output).toContain('gateway selection is not requested');
    expect(output).toContain('IRP_GATEWAY_ENROLLMENT_FILE');
    expect(process.exitCode).toBe(1);
  });
});

describe('irp enable/disable --direct', () => {
  it('refuses activation without the explicit --direct acknowledgement', async () => {
    await expect(run('enable')).rejects.toThrow(/--direct/);
    await expect(run('disable')).rejects.toThrow(/--direct/);
  });

  it('refuses a non-IPv4 failover probe before doing anything', async () => {
    await expect(
      run('enable', '--direct', '--probe-host', 'deb.debian.org', '--probe-port', '443'),
    ).rejects.toThrow(/IPv4 literal/);
    await expect(
      run('enable', '--direct', '--probe-host', '2001:db8::1', '--probe-port', '443'),
    ).rejects.toThrow(/IPv4 literal/);
  });

  it('validates IPv6 failover probe literals and ports before doing anything', async () => {
    await expect(
      run('enable', '--direct', '--probe-host-ipv6', '192.0.2.1', '--probe-port-ipv6', '443'),
    ).rejects.toThrow(/IPv6 literal/);
    await expect(
      run(
        'enable',
        '--direct',
        '--probe-host-ipv6',
        'probe.example.com',
        '--probe-port-ipv6',
        '443',
      ),
    ).rejects.toThrow(/IPv6 literal/);
    await expect(
      run('enable', '--direct', '--probe-host-ipv6', '2001:db8::1', '--probe-port-ipv6', '0'),
    ).rejects.toThrow(/--probe-port-ipv6/);
    await expect(
      run('enable', '--direct', '--probe-host-ipv6', '2001:db8::1', '--probe-port-ipv6', '70000'),
    ).rejects.toThrow(/--probe-port-ipv6/);
  });
});

describe('irp capacity', () => {
  it('inspects, releases, rolls back and recovers through the daemon', async () => {
    const seen: string[] = [];
    const socket = await serve((url, method, body) => {
      seen.push(`${method} ${url} ${body}`);
      if (url === '/v1/capacity') return { total: 1, operatorActionRequired: 0 };
      if (url === '/v1/capacity/sessions') return { sessions: [{ sessionId: 'prov-1' }], count: 1 };
      if (url.startsWith('/v1/capacity/sessions/')) return { sessionId: 'prov-1', state: 'ACTIVE' };
      if (url === '/v1/capacity/release')
        return { sessionId: 'prov-1', released: true, state: 'RELEASED' };
      if (url === '/v1/capacity/rollback')
        return { sessionId: 'prov-1', success: true, verified: true, failures: [] };
      return { total: 1, recovered: 1, released: 0, failed: 0, skipped: 0, reports: [] };
    });
    await run('capacity', 'status', '--socket', socket);
    await run('capacity', 'list', '--socket', socket);
    await run('capacity', 'show', 'prov/1', '--socket', socket);
    await run('capacity', 'release', 'prov-1', '--socket', socket);
    await run('capacity', 'rollback', 'prov-1', '--socket', socket);
    await run('capacity', 'recover', '--socket', socket);
    expect(seen).toEqual([
      'GET /v1/capacity ',
      'GET /v1/capacity/sessions ',
      'GET /v1/capacity/sessions/prov%2F1 ',
      'POST /v1/capacity/release {"sessionId":"prov-1"}',
      'POST /v1/capacity/rollback {"sessionId":"prov-1"}',
      'POST /v1/capacity/recovery {}',
    ]);
    expect(process.exitCode).toBeUndefined();
  });

  it('exits non-zero when release is unconfirmed or rollback is unverified', async () => {
    const releaseSocket = await serve(() => ({
      sessionId: 'prov-1',
      released: false,
      state: 'DRAINING',
    }));
    await run('capacity', 'release', 'prov-1', '--socket', releaseSocket);
    expect(process.exitCode).toBe(1);
    process.exitCode = undefined;

    const rollbackSocket = await serve(() => ({
      sessionId: 'prov-1',
      success: false,
      verified: false,
      failures: ['route-rollback-failed:tunnel-1'],
    }));
    expect(await run('capacity', 'rollback', 'prov-1', '--socket', rollbackSocket)).toContain(
      'route-rollback-failed',
    );
    expect(process.exitCode).toBe(1);
  });

  it('activates capacity through the daemon with validated numeric options', async () => {
    const seen: string[] = [];
    const socket = await serve((url, method, body) => {
      seen.push(`${method} ${url} ${body}`);
      return { outcome: 'provisioned', sessionId: 'prov-1', entitlementsImported: 1 };
    });
    await run(
      'capacity',
      'provision',
      'tenant-1',
      'plan-1',
      '--throughput',
      '10',
      '--days',
      '7',
      '--region',
      'us',
      '--destination',
      '198.51.100.0/24',
      '--correlation',
      'corr-1',
      '--socket',
      socket,
    );
    expect(seen).toEqual([
      'POST /v1/capacity/provision {"tenantId":"tenant-1","planId":"plan-1","targetThroughputMbps":10,"durationDays":7,"region":"us","destinationPrefix":"198.51.100.0/24","correlationId":"corr-1"}',
    ]);
    expect(process.exitCode).toBeUndefined();
  });

  it('exits non-zero when activation fails closed', async () => {
    const socket = await serve(() => ({
      outcome: 'failed',
      reason: 'no plan-issued entitlement exists for this tenant and scope',
    }));
    expect(
      await run(
        'capacity',
        'provision',
        'tenant-1',
        'plan-1',
        '--throughput',
        '10',
        '--days',
        '7',
        '--socket',
        socket,
      ),
    ).toContain('no plan-issued entitlement');
    expect(process.exitCode).toBe(1);
  });

  it('refuses invalid throughput/duration without contacting the daemon', async () => {
    const seen: string[] = [];
    const socket = await serve((url) => {
      seen.push(url);
      return { outcome: 'provisioned' };
    });
    await expect(
      run(
        'capacity',
        'provision',
        't',
        'p',
        '--throughput',
        '0',
        '--days',
        '7',
        '--socket',
        socket,
      ),
    ).rejects.toThrow(CliError);
    await expect(
      run(
        'capacity',
        'provision',
        't',
        'p',
        '--throughput',
        '10',
        '--days',
        '1.5',
        '--socket',
        socket,
      ),
    ).rejects.toThrow(CliError);
    expect(seen).toEqual([]);
  });

  it('exits non-zero when recovery reports failed sessions', async () => {
    const socket = await serve(() => ({
      total: 1,
      recovered: 0,
      released: 0,
      failed: 1,
      skipped: 0,
      reports: [],
    }));
    await run('capacity', 'recover', '--socket', socket);
    expect(process.exitCode).toBe(1);
  });
});

  it('replaces an ended capacity session through the daemon', async () => {
    const seen: string[] = [];
    const socket = await serve((url, method, body) => {
      seen.push(`${method} ${url} ${body}`);
      if (url === '/v1/capacity/replace')
        return {
          sessionId: 'prov-1',
          replaced: true,
          newSessionId: 'prov-2',
          teardownVerified: true,
          reason: 'entitlement-exhausted',
        };
      return {};
    });
    const output = await run('capacity', 'replace', 'prov-1', '--socket', socket);
    expect(seen).toEqual(['POST /v1/capacity/replace {"sessionId":"prov-1"}']);
    expect(output).toContain('"replaced": true');
    expect(output).toContain('"newSessionId": "prov-2"');
    expect(process.exitCode).toBeUndefined();
  });
