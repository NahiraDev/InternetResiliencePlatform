import { describe, expect, it } from 'vitest';
import {
  assessDirectHealth,
  disableDirectMode,
  enableDirectMode,
  parseDefaultRoutes,
  parseIpLinks,
  parseResolvectlDns,
  type DirectExec,
  type DirectModeIO,
} from './direct-mode.js';

const linkJson = (entries: unknown[]) => JSON.stringify(entries);

const fakeIO = (
  overrides: {
    files?: Map<string, string>;
    euid?: number;
    daemonActive?: boolean;
    routes?: unknown[];
    links?: unknown[];
    health?: unknown;
    dnsOk?: boolean;
  } = {},
) => {
  const files = overrides.files ?? new Map<string, string>();
  files.set(
    '/etc/irp/irp.env',
    '# operator env\nIRP_RUNTIME_MODE=safe\nIRP_CUSTOM_OPERATOR_KEY=keep-me\n',
  );
  files.set('/usr/lib/systemd/system/irp-daemon.service', '[Unit]\n');
  const calls: string[][] = [];
  const state = { daemonActive: overrides.daemonActive ?? false };
  const links = overrides.links ?? [
    { ifname: 'lo', flags: ['LOOPBACK'], operstate: 'UNKNOWN' },
    { ifname: 'eth0', flags: ['BROADCAST'], operstate: 'UP' },
    { ifname: 'wlan0', flags: ['BROADCAST'], operstate: 'DOWN' },
    { ifname: 'docker0', flags: ['BROADCAST'], operstate: 'UP', linkinfo: { info_kind: 'bridge' } },
    {
      ifname: 'irpwg0',
      flags: ['POINTOPOINT'],
      operstate: 'UP',
      linkinfo: { info_kind: 'wireguard' },
    },
  ];
  const exec: DirectExec = async (file, args) => {
    calls.push([file, ...args]);
    const key = `${file} ${args.join(' ')}`;
    if (key === 'ip -j link') return { stdout: linkJson(links) };
    if (key === 'ip -j addr')
      return {
        stdout: JSON.stringify([
          {
            ifname: 'eth0',
            addr_info: [{ family: 'inet', local: '192.168.1.10' }],
          },
          {
            ifname: 'wlan0',
            addr_info: [{ family: 'inet', local: '192.168.2.10' }],
          },
        ]),
      };
    if (key === 'ip -j route show default')
      return {
        stdout: JSON.stringify(
          overrides.routes ?? [
            { dst: 'default', dev: 'eth0', gateway: '192.168.1.1', metric: 100 },
          ],
        ),
      };
    if (key.startsWith('resolvectl dns '))
      return { stdout: `Link 2 (${args[1]}): 192.168.1.1 1.1.1.1` };
    if (key === 'systemctl is-active NetworkManager.service') throw new Error('inactive');
    if (key === 'systemctl is-active systemd-networkd.service') return { stdout: 'active\n' };
    if (key === 'systemctl is-active irp-daemon')
      return { stdout: state.daemonActive ? 'active\n' : 'inactive\n' };
    if (key.startsWith('systemctl')) return { stdout: '' };
    throw new Error(`unexpected exec: ${key}`);
  };
  const healthyHealth = {
    lifecycle: 'running',
    authorization: { liveActive: true, effectiveMode: 'live', blockers: [] },
    connectivitySources: ['linux-host:eth0'],
    recovery: {
      lastStartupRouteRecovery: { failed: [], corrupt: [] },
      lastStartupGatewayRecovery: { outcome: 'recovered' },
    },
    startup: { warnings: [] },
  };
  const io: DirectModeIO = {
    exec,
    platform: 'linux',
    kernel: '6.12.0-test',
    euid: overrides.euid ?? 0,
    readTextFile: (path) => files.get(path),
    fileExists: (path) => files.has(path),
    writeTextFile: (path, content) => {
      files.set(path, content);
    },
    removeFile: (path) => {
      files.delete(path);
    },
    envFile: '/etc/irp/irp.env',
    backupFile: '/etc/irp/irp.env.irp-direct-backup',
    unitCandidates: ['/usr/lib/systemd/system/irp-daemon.service'],
    askHealth: async () => overrides.health ?? healthyHealth,
    dnsLookup: async () => {
      if (overrides.dnsOk === false) throw new Error('no resolver');
      return [{ address: '151.101.1.10' }];
    },
    sleep: async () => undefined,
    now: () => 1_000,
  };
  return { io, files, calls, state };
};

describe('Direct Mode parsers', () => {
  it('keeps only physical interfaces from ip -j link', () => {
    expect(
      parseIpLinks(
        linkJson([
          { ifname: 'lo', flags: ['LOOPBACK'], operstate: 'UNKNOWN' },
          { ifname: 'enp0s3', flags: ['BROADCAST'], operstate: 'UP' },
          {
            ifname: 'veth123',
            flags: ['BROADCAST'],
            operstate: 'UP',
            linkinfo: { info_kind: 'veth' },
          },
          {
            ifname: 'wg0',
            flags: ['POINTOPOINT'],
            operstate: 'UP',
            linkinfo: { info_kind: 'wireguard' },
          },
        ]),
      ),
    ).toEqual([{ name: 'enp0s3', operstate: 'UP' }]);
  });

  it('sorts default routes by metric and parses resolvectl dns', () => {
    expect(
      parseDefaultRoutes(
        JSON.stringify([
          { dst: 'default', dev: 'wlan0', gateway: '192.168.2.1', metric: 600 },
          { dst: 'default', dev: 'eth0', gateway: '192.168.1.1', metric: 100 },
          { dst: '10.0.0.0/8', dev: 'eth0' },
        ]),
      ).map((r) => r.dev),
    ).toEqual(['eth0', 'wlan0']);
    expect(parseResolvectlDns('Link 2 (eth0): 1.1.1.1 8.8.8.8')).toEqual(['1.1.1.1', '8.8.8.8']);
  });
});

describe('assessDirectHealth', () => {
  const base = {
    lifecycle: 'running',
    authorization: { liveActive: true, effectiveMode: 'live', blockers: [] },
    connectivitySources: ['linux-host:eth0'],
    recovery: {
      lastStartupRouteRecovery: { failed: [], corrupt: [] },
      lastStartupGatewayRecovery: { outcome: 'ok' },
    },
    startup: { warnings: [] as string[] },
  };
  it('healthy requires positive lifecycle, live authorization and sources', () => {
    expect(assessDirectHealth(base).state).toBe('healthy');
  });
  it('blocked names authorization blockers; no-upstream names missing sources', () => {
    expect(
      assessDirectHealth({
        ...base,
        authorization: { liveActive: false, effectiveMode: 'safe', blockers: ['no CAP_NET_ADMIN'] },
      }),
    ).toMatchObject({ state: 'blocked', reasons: ['no CAP_NET_ADMIN'] });
    expect(assessDirectHealth({ ...base, connectivitySources: [] }).state).toBe('no-upstream');
  });
  it('degraded names failed startup recovery', () => {
    const verdict = assessDirectHealth({
      ...base,
      recovery: {
        lastStartupRouteRecovery: { failed: ['eth0'], corrupt: [] },
        lastStartupGatewayRecovery: { outcome: 'ok' },
      },
    });
    expect(verdict.state).toBe('degraded');
    expect(verdict.reasons.join(' ')).toContain('startup route recovery incomplete');
  });
});

describe('enableDirectMode', () => {
  it('activates single-uplink direct mode: backup, managed block, service enable, verified healthy', async () => {
    const { io, files, calls } = fakeIO();
    const report = await enableDirectMode(io);
    expect(report.state).toBe('healthy');
    expect(report.managed).toMatchObject({ mode: 'live', failover: { enabled: false } });
    expect(report.reasons.join(' ')).toContain('single upstream');
    const env = files.get('/etc/irp/irp.env')!;
    expect(env).toContain('# operator env');
    expect(env).toContain('IRP_CUSTOM_OPERATOR_KEY=keep-me');
    expect(env).toContain('IRP_RUNTIME_MODE=live');
    expect(env).toContain('IRP_ENABLE_LIVE_ROUTE_MUTATION=true');
    expect(env).not.toContain('IRP_RUNTIME_MODE=safe');
    expect(files.get('/etc/irp/irp.env.irp-direct-backup')).toContain('IRP_RUNTIME_MODE=safe');
    expect(calls).toContainEqual(['systemctl', 'enable', '--now', 'irp-daemon']);
    expect(report.preflight.interfaces.map((i) => i.name)).toEqual(['eth0', 'wlan0']);
    expect(report.preflight.dnsByLink['eth0']).toEqual(['192.168.1.1', '1.1.1.1']);
    expect(report.preflight.dnsProbe.ok).toBe(true);
  });

  it('refuses activation without root and modifies nothing', async () => {
    const { io, files, calls } = fakeIO({ euid: 1000 });
    const before = files.get('/etc/irp/irp.env');
    const report = await enableDirectMode(io);
    expect(report.state).toBe('blocked');
    expect(report.managed).toBeNull();
    expect(files.get('/etc/irp/irp.env')).toBe(before);
    expect(files.has('/etc/irp/irp.env.irp-direct-backup')).toBe(false);
    expect(calls.filter((c) => c[0] === 'systemctl' && c[1] !== 'is-active')).toEqual([]);
  });

  it('reports no-upstream truthfully when no default route exists', async () => {
    const { io, files } = fakeIO({ routes: [] });
    const report = await enableDirectMode(io);
    expect(report.state).toBe('no-upstream');
    expect(report.managed).toBeNull();
    expect(files.get('/etc/irp/irp.env')).toContain('IRP_RUNTIME_MODE=safe');
  });

  it('configures failover only with two independent uplinks and an explicit probe', async () => {
    const withProbe = fakeIO({
      routes: [
        { dst: 'default', dev: 'eth0', gateway: '192.168.1.1', metric: 100 },
        { dst: 'default', dev: 'wlan0', gateway: '192.168.2.1', metric: 600 },
      ],
      links: [
        { ifname: 'eth0', flags: ['BROADCAST'], operstate: 'UP' },
        { ifname: 'wlan0', flags: ['BROADCAST'], operstate: 'UP' },
      ],
    });
    const enabled = await enableDirectMode(withProbe.io, {
      probeHost: '203.0.113.1',
      probePort: 443,
    });
    expect(enabled.managed?.failover).toMatchObject({
      enabled: true,
      interfaces: ['eth0', 'wlan0'],
    });
    const env = withProbe.files.get('/etc/irp/irp.env')!;
    expect(env).toContain('IRP_UPLINK_FAILOVER_INTERFACES=eth0,wlan0');
    expect(env).toContain('IRP_UPLINK_FAILOVER_PROBE_HOST=203.0.113.1');

    const withoutProbe = fakeIO({
      routes: [
        { dst: 'default', dev: 'eth0', gateway: '192.168.1.1', metric: 100 },
        { dst: 'default', dev: 'wlan0', gateway: '192.168.2.1', metric: 600 },
      ],
      links: [
        { ifname: 'eth0', flags: ['BROADCAST'], operstate: 'UP' },
        { ifname: 'wlan0', flags: ['BROADCAST'], operstate: 'UP' },
      ],
    });
    const notEnabled = await enableDirectMode(withoutProbe.io);
    expect(notEnabled.managed?.failover.enabled).toBe(false);
    expect(notEnabled.reasons.join(' ')).toContain('--probe-host');
    expect(withoutProbe.files.get('/etc/irp/irp.env')).not.toContain(
      'IRP_UPLINK_FAILOVER_ENABLED=1',
    );
  });
});

describe('disableDirectMode', () => {
  it('restores the verbatim pre-activation configuration and restarts the service', async () => {
    const { io, files, calls, state } = fakeIO();
    await enableDirectMode(io);
    state.daemonActive = true;
    const report = await disableDirectMode(io);
    expect(report.restored).toBe(true);
    const env = files.get('/etc/irp/irp.env')!;
    expect(env).toContain('IRP_RUNTIME_MODE=safe');
    expect(env).toContain('IRP_CUSTOM_OPERATOR_KEY=keep-me');
    expect(env).not.toContain('IRP_ENABLE_LIVE_ROUTE_MUTATION=true');
    expect(files.has('/etc/irp/irp.env.irp-direct-backup')).toBe(false);
    expect(calls).toContainEqual(['systemctl', 'restart', 'irp-daemon']);
  });
});
