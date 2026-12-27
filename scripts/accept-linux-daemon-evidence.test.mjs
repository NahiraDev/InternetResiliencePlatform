import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildPreflight, finalizeEvidence } from './accept-linux-daemon-evidence.mjs';

const TOOL_NAMES = [
  'ip',
  'resolvectl',
  'systemctl',
  'systemd-analyze',
  'runuser',
  'wg',
  'nsenter',
  'nft',
  'dpkg',
  'dpkg-deb',
  'dpkg-query',
  'apt-get',
  'journalctl',
  'unshare',
  'getent',
  'install',
  'sha256sum',
  'stat',
  'find',
  'grep',
  'awk',
  'sed',
  'readlink',
  'mktemp',
  'chmod',
  'chown',
  'pkill',
  'ps',
  'perl',
];

const service = (active, enabled) => ({
  active,
  activeStatus: active === 'active' ? 0 : 3,
  enabled,
  enabledStatus: enabled === 'enabled' ? 0 : 1,
});

const cleanupService = (active = 'inactive', enabled = 'disabled') => service(active, enabled);

const baseline = (overrides = {}) => {
  const base = {
    host: {
      platform: 'linux',
      kernel: '6.12.0-amd64',
      nodeArch: 'x64',
      hostname: 'irp-acceptance',
      euid: 0,
      isRoot: true,
      uname: 'Linux irp-acceptance 6.12.0-amd64',
      osRelease: {
        id: 'debian',
        versionId: '13',
        prettyName: 'Debian GNU/Linux 13 (trixie)',
        raw: 'ID=debian\nVERSION_ID="13"\n',
      },
      debianVersion: '13.1',
      dpkgArchitecture: 'amd64',
      nodeVersion: 'v24.22.3',
      systemdVersion: 'systemd 257',
      systemdBooted: true,
      systemdState: { ok: true, status: 0, stdout: 'running', stderr: '' },
      ramKb: 4096,
    },
    interfaces: {
      rawLinks: [],
      rawAddresses: [],
      ipBrLink: '1: lo UNKNOWN\n2: eth0 UP\n',
      names: ['eth0'],
    },
    routes: {
      ipv4: 'default via 192.0.2.1 dev eth0\n',
      ipv6: '',
      defaultIPv4: 'default via 192.0.2.1 dev eth0\n',
      defaultIPv6: '',
      jsonIPv4: [],
      jsonIPv6: [],
    },
    dns: {
      resolvConf: {
        path: '/etc/resolv.conf',
        target: '/run/systemd/resolve/stub-resolv.conf',
        content: '',
      },
      resolvectlAvailable: true,
      resolvectlStatus: '',
      resolvectlStatusError: '',
      byLink: {},
      dbusSocket: { path: '/run/dbus/system_bus_socket', isSocket: true },
      resolvedRuntimeSocket: { path: '/run/systemd/resolve/io.systemd.Resolve', isSocket: true },
    },
    networkManagers: {
      networkManager: cleanupService('active', 'enabled'),
      systemdNetworkd: cleanupService('inactive', 'disabled'),
      systemdResolved: cleanupService('active', 'enabled'),
      polkit: cleanupService('active', 'enabled'),
      dbus: cleanupService('active', 'enabled'),
    },
    installed: {
      'irp-daemon': 'not-installed',
      polkitd: 'install ok installed',
      'systemd-resolved': 'install ok installed',
      iproute2: 'install ok installed',
      'wireguard-tools': 'install ok installed',
      'network-manager': 'install ok installed',
    },
    hostClean: {
      clean: true,
      paths: {
        '/usr/lib/irp/daemon': false,
        '/etc/irp/irp.env': false,
      },
      irpUserPresent: false,
      buildCheckoutAbsent: true,
      buildCheckoutPath: null,
    },
    tools: Object.fromEntries(TOOL_NAMES.map((name) => [name, true])),
  };
  return {
    ...base,
    ...overrides,
    host: { ...base.host, ...(overrides.host ?? {}) },
    hostClean: { ...base.hostClean, ...(overrides.hostClean ?? {}) },
    networkManagers: { ...base.networkManagers, ...(overrides.networkManagers ?? {}) },
    installed: { ...base.installed, ...(overrides.installed ?? {}) },
    tools: { ...base.tools, ...(overrides.tools ?? {}) },
  };
};

const pkg = (overrides = {}) => ({
  path: '/root/artifact/irp-daemon_0.3.0~prerelease_amd64.deb',
  fileName: 'irp-daemon_0.3.0~prerelease_amd64.deb',
  package: 'irp-daemon',
  version: '0.3.0~prerelease',
  architecture: 'amd64',
  sha256: 'a'.repeat(64),
  dpkgDebError: null,
  ...overrides,
});

const preflight = ({ baseline: b = baseline(), pkg: p = pkg(), env = {} } = {}) =>
  buildPreflight({
    baseline: b,
    pkg: p,
    debPath: p.path,
    packagePresent: true,
    env,
    now: '2026-12-19T00:00:00.000Z',
  });

describe('accept-linux-daemon-evidence preflight', () => {
  it('validates a clean Debian 13 amd64 host and captures read-only baseline evidence', () => {
    const record = preflight();
    expect(record.result).toBe('READY');
    expect(record.readyForDestructiveAcceptance).toBe(true);
    expect(record.readOnly).toBe(true);
    expect(record.mode).toBe('preflight');
    expect(record.authorization.destructiveAuthorized).toBe(false);
    expect(record.authorization.requiredForMutation.flag).toBe('--authorize-destructive');
    expect(record.subject).toMatchObject({ package: 'irp-daemon', architecture: 'amd64' });
    expect(record.baseline.networkManagers.networkManager.active).toBe('active');
    expect(record.baseline.dns.dbusSocket.isSocket).toBe(true);
    expect(record.baseline.dns.resolvedRuntimeSocket.isSocket).toBe(true);
    expect(record.recovery.join('\n')).toMatch(/NetworkManager or systemd-networkd/);
    expect(record.blockers).toEqual([]);
  });

  it('keeps all required host tools in the baseline and blocks when any is missing', () => {
    const record = preflight({
      baseline: baseline({ tools: { getent: false, sha256sum: false } }),
    });
    expect(record.result).toBe('BLOCKED');
    expect(record.blockers.map((check) => check.id)).toEqual(
      expect.arrayContaining(['tool-getent', 'tool-sha256sum']),
    );
    expect(record.baseline.tools.getent).toBe(false);
    expect(record.baseline.tools.sha256sum).toBe(false);
  });

  it('fails closed on a host with an existing install, env file or irp account', () => {
    const record = preflight({
      baseline: baseline({
        hostClean: {
          clean: false,
          irpUserPresent: true,
          paths: { '/etc/irp/irp.env': true, '/usr/lib/irp/daemon': true },
        },
      }),
    });
    expect(record.result).toBe('BLOCKED');
    const blocker = record.blockers.find((check) => check.id === 'host-clean');
    expect(blocker?.detail).toContain('/etc/irp/irp.env');
    expect(blocker?.detail).toContain('account:irp');
  });

  it('fails closed when the package identity or architecture is wrong', () => {
    const record = preflight({ pkg: pkg({ package: 'other', architecture: 'arm64' }) });
    expect(record.result).toBe('BLOCKED');
    expect(record.blockers.map((check) => check.id)).toContain('package-identity');
  });

  it('requires gateway tools only when IRP_ACCEPT_REQUIRE_GATEWAY=1', () => {
    const b = baseline({ tools: { wg: false, nft: false, ps: false } });
    expect(preflight({ baseline: b }).result).toBe('READY');
    const required = preflight({ baseline: b, env: { IRP_ACCEPT_REQUIRE_GATEWAY: '1' } });
    expect(required.result).toBe('BLOCKED');
    expect(required.blockers.map((check) => check.id)).toEqual(
      expect.arrayContaining(['tool-nft', 'tool-ps']),
    );
    // wg is installed by the package's wireguard-tools dependency during apt installation.
    expect(required.blockers.map((check) => check.id)).not.toContain('tool-wg');
  });

  it('requires wg up front only when apt installation is disabled', () => {
    const b = baseline({ tools: { wg: false } });
    const required = preflight({
      baseline: b,
      env: { IRP_ACCEPT_REQUIRE_GATEWAY: '1', IRP_ACCEPT_USE_APT: '0' },
    });
    expect(required.result).toBe('BLOCKED');
    expect(required.blockers.map((check) => check.id)).toContain('tool-wg');
  });

  it('fails closed when gateway acceptance is required but cannot run', () => {
    const disabled = preflight({
      env: { IRP_ACCEPT_REQUIRE_GATEWAY: '1', IRP_ACCEPT_GATEWAY: '0' },
    });
    expect(disabled.result).toBe('BLOCKED');
    expect(disabled.blockers.find((check) => check.id === 'gateway-runnable')?.detail).toContain(
      'IRP_ACCEPT_GATEWAY=0',
    );

    const noSystemd = preflight({
      baseline: baseline({ host: { systemdBooted: false } }),
      env: { IRP_ACCEPT_REQUIRE_GATEWAY: '1' },
    });
    expect(noSystemd.result).toBe('BLOCKED');
    expect(noSystemd.blockers.find((check) => check.id === 'gateway-runnable')?.detail).toContain(
      'systemd-booted host',
    );
  });

  it('requires systemd when requested and blocks on a non-systemd host', () => {
    const b = baseline({ host: { systemdBooted: false } });
    const required = preflight({ baseline: b, env: { IRP_ACCEPT_REQUIRE_SYSTEMD: '1' } });
    expect(required.result).toBe('BLOCKED');
    expect(required.blockers.map((check) => check.id)).toContain('systemd');
  });
});

describe('accept-linux-daemon-evidence finalize', () => {
  const events = [
    { kind: 'PASS', message: 'preflight READY' },
    { kind: 'SKIP', message: 'gateway skipped' },
    { kind: 'FAIL', message: 'example failure' },
  ];

  it('records manager preservation before/after without claiming manager interaction', () => {
    const record = preflight();
    const evidence = finalizeEvidence({
      preflight: record,
      events,
      result: 'FAIL',
      failureReason: 'example failure',
      startedAt: '2026-12-19T00:00:00.000Z',
      finishedAt: '2026-12-19T00:05:00.000Z',
      env: { IRP_EVIDENCE_AUTH_MECHANISM: '--authorize-destructive' },
      hostAfter: {
        networkManagers: {
          networkManager: service('active', 'enabled'),
          systemdNetworkd: service('inactive', 'disabled'),
          systemdResolved: service('active', 'enabled'),
        },
      },
    });
    expect(evidence.result).toBe('FAIL');
    expect(evidence.authorization).toEqual({
      destructiveAuthorized: true,
      evidenceMechanism: '--authorize-destructive',
    });
    expect(evidence.summary).toEqual({
      passed: 1,
      failed: 1,
      skipped: 1,
      totalRecorded: 3,
    });
    expect(evidence.managerPreservation.networkManager).toEqual({
      before: 'active',
      after: 'active',
      preserved: true,
    });
    expect(evidence.managerPreservation.systemdNetworkd).toEqual({
      before: 'inactive',
      after: 'inactive',
      preserved: true,
    });
    expect(evidence.managerPreservation.systemdResolved).toMatchObject({
      before: 'active',
      after: 'active',
      note: expect.stringContaining('installs and starts systemd-resolved'),
    });
  });

  it('records a successful run as PASS with event counts and preserved managers', () => {
    const record = preflight();
    const evidence = finalizeEvidence({
      preflight: record,
      events: [
        { kind: 'PASS', message: 'purged; user, group, state and configuration removed' },
        { kind: 'SKIP', message: 'optional gateway skipped' },
      ],
      result: 'PASS',
      failureReason: '',
      startedAt: '2026-12-19T00:00:00.000Z',
      finishedAt: '2026-12-19T00:05:00.000Z',
      env: { IRP_EVIDENCE_AUTH_MECHANISM: '--authorize-destructive' },
      hostAfter: {
        networkManagers: {
          networkManager: service('active', 'enabled'),
          systemdNetworkd: service('inactive', 'disabled'),
          systemdResolved: service('active', 'enabled'),
        },
      },
    });
    expect(evidence.result).toBe('PASS');
    expect(evidence.failureReason).toBeNull();
    expect(evidence.summary).toEqual({ passed: 1, failed: 0, skipped: 1, totalRecorded: 2 });
    expect(evidence.managerPreservation.networkManager.preserved).toBe(true);
    expect(evidence.managerPreservation.systemdNetworkd.preserved).toBe(true);
  });

  it('reports a manager state change as not preserved', () => {
    const record = preflight();
    const evidence = finalizeEvidence({
      preflight: record,
      events: [],
      result: 'PASS',
      failureReason: '',
      startedAt: null,
      hostAfter: {
        networkManagers: {
          networkManager: service('inactive', 'disabled'),
          systemdNetworkd: service('active', 'enabled'),
          systemdResolved: service('active', 'enabled'),
        },
      },
    });
    expect(evidence.managerPreservation.networkManager.preserved).toBe(false);
    expect(evidence.managerPreservation.systemdNetworkd.preserved).toBe(false);
  });
});

describe('acceptance script and CI wiring', () => {
  it('marks a completed destructive acceptance run PASS only after the final purge check', () => {
    const script = readFileSync(new URL('./accept-linux-daemon-deb.sh', import.meta.url), 'utf8');
    const purgeIndex = script.indexOf(
      "pass 'purged; user, group, state and configuration removed'",
    );
    const passIndex = script.indexOf('EVIDENCE_RESULT=PASS');
    const finalEchoIndex = script.indexOf("echo '== all acceptance checks passed'");
    expect(purgeIndex).toBeGreaterThan(-1);
    expect(passIndex).toBeGreaterThan(purgeIndex);
    expect(finalEchoIndex).toBeGreaterThan(passIndex);
    expect(script).toContain('trap finalize_evidence EXIT');
  });

  it('initializes the pkcheck subprocess status before capturing its authorization result', () => {
    const script = readFileSync(new URL('./accept-linux-daemon-deb.sh', import.meta.url), 'utf8');
    expect(script).toContain(`bash -c '
          rc=0
          sleep 15 & probe=\$!
          pkcheck --action-id "\$IRP_PKCHECK_ACTION" --process "\$probe" >/dev/null 2>&1 || rc=\$?
          kill "\$probe" 2>/dev/null
          exit "\$rc"
        '`);
  });

  it('keeps CI explicitly authorized, ships the evidence helper and uploads evidence JSON', () => {
    const workflow = readFileSync(
      new URL('../.github/workflows/linux-daemon-package.yml', import.meta.url),
      'utf8',
    );
    expect(workflow).toContain('--authorize-destructive --evidence-json');
    expect(workflow).toContain(
      'cp ../../scripts/accept-linux-daemon-deb.sh ../../scripts/accept-linux-daemon-evidence.mjs',
    );
    expect(workflow).toContain('name: irp-daemon-accept-evidence-${{ github.sha }}');
    expect(workflow).toContain('path: artifact/irp-accept-evidence.json');
    expect(workflow).toContain('procps');
  });
});
