import { describe, expect, it } from 'vitest';
import {
  assessDirectHealth,
  disableDirectMode,
  enableDirectMode,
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
    routesIPv6?: unknown[];
    health?: unknown;
    dnsOk?: boolean;
    routeManagers?: { networkManager?: boolean; systemdNetworkd?: boolean };
  } = {},
) => {
  const files = overrides.files ?? new Map<string, string>();
  files.set(
    '/etc/irp/irp.env',
    '# operator env\nIRP_RUNTIME_MODE=safe\nIRP_CUSTOM_OPERATOR_KEY=keep-me\n',
  );
  files.set('/usr/lib/systemd/system/irp-daemon.service', '[Unit]\n');
  const calls: string[][] = [];
  const modes = new Map<string, number>();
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
            addr_info: [
              { family: 'inet', local: '192.168.1.10' },
              { family: 'inet6', local: '2001:db8:1::10' },
            ],
          },
          {
            ifname: 'wlan0',
            addr_info: [
              { family: 'inet', local: '192.168.2.10' },
              { family: 'inet6', local: '2001:db8:2::10' },
            ],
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
    if (key === 'ip -j -6 route show default')
      return { stdout: JSON.stringify(overrides.routesIPv6 ?? []) };
    if (key.startsWith('resolvectl dns '))
      return { stdout: `Link 2 (${args[1]}): 192.168.1.1 1.1.1.1` };
    if (key === 'systemctl is-active NetworkManager.service')
      return { stdout: overrides.routeManagers?.networkManager ? 'active\n' : 'inactive\n' };
    if (key === 'systemctl is-active systemd-networkd.service')
      return {
        stdout: overrides.routeManagers?.systemdNetworkd === false ? 'inactive\n' : 'active\n',
      };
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
    writeTextFile: (path, content, mode) => {
      files.set(path, content);
      modes.set(path, mode);
    },
    renameFile: (from, to) => {
      const content = files.get(from);
      if (content === undefined) throw new Error(`rename source missing: ${from}`);
      files.set(to, content);
      files.delete(from);
      const stagedMode = modes.get(from);
      if (stagedMode !== undefined) modes.set(to, stagedMode);
    },
    fileMode: (path) => modes.get(path),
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
  return { io, files, calls, state, modes };
};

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

  it('reports active host route managers without disabling, stopping or reconfiguring them', async () => {
    const { io, calls } = fakeIO({
      routeManagers: { networkManager: true, systemdNetworkd: true },
    });
    const report = await enableDirectMode(io);
    expect(report.state).toBe('healthy');
    expect(report.preflight.routeManagers).toEqual({
      networkManager: true,
      systemdNetworkd: true,
    });
    const note = report.reasons.find((reason) => reason.includes('active on this host'));
    expect(note).toContain('NetworkManager and systemd-networkd');
    expect(note).toContain('will not stop, disable or reconfigure');
    expect(note).toContain('foreign routes are left untouched');
    const manager = /NetworkManager|systemd-networkd|systemd-resolved/;
    const managerCalls = calls.filter((call) => call.slice(1).some((arg) => manager.test(arg)));
    const mutatingVerbs = ['stop', 'disable', 'mask', 'restart', 'reload', 'set-property'];
    expect(managerCalls.filter((call) => mutatingVerbs.includes(call[1] ?? ''))).toEqual([]);
    // The only manager queries are read-only is-active checks.
    expect(managerCalls).toEqual([
      ['systemctl', 'is-active', 'NetworkManager.service'],
      ['systemctl', 'is-active', 'systemd-networkd.service'],
    ]);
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

describe('IPv6 Direct Mode failover', () => {
  it('configures IPv6 failover only with two independent IPv6 uplinks and an IPv6 probe', async () => {
    const routes = [
      { dst: 'default', dev: 'eth0', gateway: '192.168.1.1', metric: 100 },
      { dst: 'default', dev: 'wlan0', gateway: '192.168.2.1', metric: 600 },
    ];
    const routesIPv6 = [
      { dst: 'default', dev: 'eth0', gateway: 'fe80::1', metric: 100 },
      { dst: 'default', dev: 'wlan0', gateway: 'fe80::2', metric: 600 },
    ];
    const links = [
      { ifname: 'eth0', flags: ['BROADCAST'], operstate: 'UP' },
      { ifname: 'wlan0', flags: ['BROADCAST'], operstate: 'UP' },
    ];
    const configured = fakeIO({ routes, routesIPv6, links });
    const report = await enableDirectMode(configured.io, {
      probeHostIPv6: '2001:db8:ffff::1',
      probePortIPv6: 443,
    });
    expect(report.state).toBe('healthy');
    expect(report.managed?.failoverIPv6).toEqual({
      enabled: true,
      interfaces: ['eth0', 'wlan0'],
    });
    expect(report.managed?.failover.enabled).toBe(false);
    const env = configured.files.get('/etc/irp/irp.env')!;
    expect(env).toContain('IRP_UPLINK_FAILOVER_IPV6_ENABLED=1');
    expect(env).toContain('IRP_UPLINK_FAILOVER_IPV6_INTERFACES=eth0,wlan0');
    expect(env).toContain('IRP_UPLINK_FAILOVER_IPV6_PROBE_HOST=2001:db8:ffff::1');
    expect(env).toContain('IRP_UPLINK_FAILOVER_IPV6_PROBE_PORT=443');
    expect(env).not.toContain('IRP_UPLINK_FAILOVER_ENABLED=1');

    const notConfigured = fakeIO({ routes, routesIPv6, links });
    const noteOnly = await enableDirectMode(notConfigured.io);
    expect(noteOnly.state).toBe('healthy');
    expect(noteOnly.managed?.failoverIPv6.enabled).toBe(false);
    expect(noteOnly.reasons.join(' ')).toContain('--probe-host-ipv6');
    expect(notConfigured.files.get('/etc/irp/irp.env')).not.toContain(
      'IRP_UPLINK_FAILOVER_IPV6_ENABLED=1',
    );
  });

  it('configures only IPv6 failover when IPv4 has a single upstream', async () => {
    const configured = fakeIO({
      routesIPv6: [
        { dst: 'default', dev: 'eth0', gateway: 'fe80::1', metric: 100 },
        { dst: 'default', dev: 'wlan0', gateway: 'fe80::2', metric: 600 },
      ],
      links: [
        { ifname: 'eth0', flags: ['BROADCAST'], operstate: 'UP' },
        { ifname: 'wlan0', flags: ['BROADCAST'], operstate: 'UP' },
      ],
    });
    const report = await enableDirectMode(configured.io, {
      probeHostIPv6: '2001:db8:ffff::1',
      probePortIPv6: 443,
    });
    expect(report.managed?.failover).toEqual({ enabled: false, interfaces: [] });
    expect(report.managed?.failoverIPv6).toEqual({
      enabled: true,
      interfaces: ['eth0', 'wlan0'],
    });
    expect(report.reasons.join(' ')).not.toContain('single upstream');
  });

  it('accepts an IPv6-only upstream host without an IPv4 default route', async () => {
    const configured = fakeIO({
      links: [{ ifname: 'eth0', flags: ['BROADCAST'], operstate: 'UP' }],
      routesIPv6: [{ dst: 'default', dev: 'eth0', gateway: 'fe80::1', metric: 100 }],
    });
    const report = await enableDirectMode(configured.io);
    expect(report.state).toBe('healthy');
    expect(report.preflight.defaultRoutesIPv6).toHaveLength(1);
    expect(report.reasons.join(' ')).toContain('single upstream');
  });

  it('treats the host as no-upstream when neither address family has a default route', async () => {
    const harness = fakeIO({ routes: [], routesIPv6: [] });
    const report = await enableDirectMode(harness.io);
    expect(report.state).toBe('no-upstream');
    expect(report.managed).toBeNull();
    expect(harness.files.get('/etc/irp/irp.env')).toContain('IRP_RUNTIME_MODE=safe');
  });
});

describe('env file publishing', () => {
  it('publishes with at most 0600 even when the existing file was 0644', async () => {
    const { io, files, modes } = fakeIO();
    modes.set('/etc/irp/irp.env', 0o644);
    await enableDirectMode(io);
    expect(modes.get('/etc/irp/irp.env')).toBe(0o600);
    expect(files.get('/etc/irp/irp.env')).toContain('IRP_RUNTIME_MODE=live');
  });
});

describe('enable failure rollback', () => {
  const failingSystemctlIO = () => {
    const harness = fakeIO();
    const exec = async (file: string, args: readonly string[]) => {
      if (file === 'systemctl' && args[0] === 'enable')
        throw new Error('Failed to enable unit: Unit file does not exist');
      return harness.io.exec(file, args);
    };
    return { ...harness, io: { ...harness.io, exec } };
  };

  it('restores the pre-activation file verbatim when service control fails', async () => {
    const { io, files } = failingSystemctlIO();
    const report = await enableDirectMode(io);
    expect(report.state).toBe('blocked');
    expect(report.managed).toBeNull();
    expect(files.get('/etc/irp/irp.env')).toBe(
      '# operator env\nIRP_RUNTIME_MODE=safe\nIRP_CUSTOM_OPERATOR_KEY=keep-me\n',
    );
    expect(report.reasons.join(' ')).toContain('pre-activation configuration was restored');
  });

  it('removes a newly created env file when service control fails and none existed before', async () => {
    const { io, files } = failingSystemctlIO();
    files.delete('/etc/irp/irp.env'); // no pre-existing env file
    const report = await enableDirectMode(io);
    expect(report.state).toBe('blocked');
    expect(files.has('/etc/irp/irp.env')).toBe(false);
  });

  it('reports honestly when the configuration rollback itself fails', async () => {
    const harness = failingSystemctlIO();
    let writes = 0;
    const io: DirectModeIO = {
      ...harness.io,
      writeTextFile: (path, content, mode) => {
        writes += 1;
        // Fail only the rollback publish (the atomic write after the failed enable).
        if (writes > 2) throw new Error('disk full');
        harness.io.writeTextFile(path, content, mode);
      },
    };
    const report = await enableDirectMode(io);
    expect(report.state).toBe('blocked');
    expect(report.reasons.join(' ')).toContain('configuration rollback FAILED');
    expect(report.reasons.join(' ')).toContain('remains on disk');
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

  it('confirms a failed service restart instead of claiming safe mode is live', async () => {
    const harness = fakeIO();
    await enableDirectMode(harness.io);
    harness.state.daemonActive = true;
    const exec = async (file: string, args: readonly string[]) => {
      if (file === 'systemctl' && args[0] === 'restart')
        throw new Error('daemon restart timed out');
      return harness.io.exec(file, args);
    };
    const report = await disableDirectMode({ ...harness.io, exec });
    expect(report.restored).toBe(true);
    expect(report.reasons.join(' ')).toContain('service restart failed');
    // The configuration was restored even though the restart failed.
    expect(harness.files.get('/etc/irp/irp.env')).toContain('IRP_RUNTIME_MODE=safe');
  });

  it('restores packaged safe defaults when no backup exists and reports it', async () => {
    const harness = fakeIO();
    harness.files.set(
      '/etc/irp/irp.env',
      'IRP_RUNTIME_MODE=live\nIRP_ENABLE_LIVE_ROUTE_MUTATION=true\nIRP_CUSTOM_OPERATOR_KEY=keep-me\n',
    );
    const report = await disableDirectMode(harness.io);
    expect(report.reasons.join(' ')).toContain('no pre-activation backup found');
    const env = harness.files.get('/etc/irp/irp.env')!;
    expect(env).toContain('IRP_RUNTIME_MODE=safe');
    expect(env).not.toContain('IRP_RUNTIME_MODE=live');
    expect(env).toContain('IRP_CUSTOM_OPERATOR_KEY=keep-me');
  });

  it('is idempotent: a second disable leaves the same restored configuration', async () => {
    const { io, files } = fakeIO();
    await enableDirectMode(io);
    await disableDirectMode(io);
    const once = files.get('/etc/irp/irp.env');
    await disableDirectMode(io);
    expect(files.get('/etc/irp/irp.env')).toBe(once);
    expect(files.has('/etc/irp/irp.env.irp-direct-backup')).toBe(false);
  });
});

describe('activation and restoration matrix', () => {
  it('repeated activation is idempotent and never overwrites the original backup', async () => {
    const { io, files, calls } = fakeIO();
    const original = files.get('/etc/irp/irp.env');
    await enableDirectMode(io);
    const first = files.get('/etc/irp/irp.env');
    await enableDirectMode(io);
    const second = files.get('/etc/irp/irp.env');
    expect(second).toBe(first);
    expect(second!.match(/^IRP_RUNTIME_MODE=live$/gm)).toHaveLength(1);
    expect(second!.match(/^# IRP Direct Mode/gm)).toHaveLength(1);
    expect(files.get('/etc/irp/irp.env.irp-direct-backup')).toBe(original);
    expect(files.has('/etc/irp/irp.env.tmp')).toBe(false);
    expect(files.has('/etc/irp/irp.env.irp-direct-backup.tmp')).toBe(false);
    expect(calls.filter((c) => c[0] === 'systemctl' && c[1] === 'enable')).toHaveLength(2);
  });

  it('restarts an already active daemon instead of re-enabling it', async () => {
    const { io, calls } = fakeIO({ daemonActive: true });
    await enableDirectMode(io);
    expect(calls).toContainEqual(['systemctl', 'restart', 'irp-daemon']);
    expect(calls).not.toContainEqual(['systemctl', 'enable', '--now', 'irp-daemon']);
  });

  it('a failed publish leaves the pre-activation env untouched and never touches the service', async () => {
    const harness = fakeIO();
    const before = harness.files.get('/etc/irp/irp.env');
    const io: DirectModeIO = {
      ...harness.io,
      writeTextFile: (path, content, mode) => {
        if (path === '/etc/irp/irp.env.tmp') throw new Error('read-only file system');
        harness.io.writeTextFile(path, content, mode);
      },
    };
    await expect(enableDirectMode(io)).rejects.toThrow('read-only file system');
    expect(harness.files.get('/etc/irp/irp.env')).toBe(before);
    expect(harness.calls.filter((c) => c[0] === 'systemctl' && c.includes('irp-daemon'))).toEqual(
      [],
    );
  });

  it('an interrupted activation leaves the live env intact and a rerun completes', async () => {
    const harness = fakeIO();
    const before = harness.files.get('/etc/irp/irp.env');
    let failRename = true;
    const io: DirectModeIO = {
      ...harness.io,
      renameFile: (from, to) => {
        if (to === '/etc/irp/irp.env' && failRename) {
          failRename = false;
          throw new Error('power loss before rename');
        }
        harness.io.renameFile(from, to);
      },
    };
    await expect(enableDirectMode(io)).rejects.toThrow('power loss before rename');
    // The published env is still the complete pre-activation file; only a staged temp remains.
    expect(harness.files.get('/etc/irp/irp.env')).toBe(before);
    expect(harness.files.has('/etc/irp/irp.env.tmp')).toBe(true);
    const report = await enableDirectMode(harness.io);
    expect(report.state).toBe('healthy');
    expect(harness.files.get('/etc/irp/irp.env')).toContain('IRP_RUNTIME_MODE=live');
    expect(harness.files.has('/etc/irp/irp.env.tmp')).toBe(false);
    expect(harness.files.get('/etc/irp/irp.env.irp-direct-backup')).toBe(before);
  });

  it('stages the backup atomically before replacing the env file', async () => {
    const harness = fakeIO();
    const renames: string[] = [];
    const io: DirectModeIO = {
      ...harness.io,
      renameFile: (from, to) => {
        renames.push(`${from}->${to}`);
        harness.io.renameFile(from, to);
      },
    };
    await enableDirectMode(io);
    expect(renames).toEqual([
      '/etc/irp/irp.env.irp-direct-backup.tmp->/etc/irp/irp.env.irp-direct-backup',
      '/etc/irp/irp.env.tmp->/etc/irp/irp.env',
    ]);
  });

  it('a failed backup write leaves no partial backup and does not publish live config', async () => {
    const harness = fakeIO();
    const before = harness.files.get('/etc/irp/irp.env');
    const io: DirectModeIO = {
      ...harness.io,
      writeTextFile: (path, content, mode) => {
        if (path === '/etc/irp/irp.env.irp-direct-backup.tmp') throw new Error('disk full');
        harness.io.writeTextFile(path, content, mode);
      },
    };
    await expect(enableDirectMode(io)).rejects.toThrow('disk full');
    expect(harness.files.has('/etc/irp/irp.env.irp-direct-backup')).toBe(false);
    expect(harness.files.get('/etc/irp/irp.env')).toBe(before);
  });
});
