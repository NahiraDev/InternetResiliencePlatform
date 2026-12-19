#!/usr/bin/env node
/**
 * Read-only preflight and machine-readable evidence writer for
 * scripts/accept-linux-daemon-deb.sh.
 *
 * `preflight` collects the host baseline (OS, kernel, interfaces, routes, DNS,
 * route managers and resolver sockets), validates acceptance prerequisites and
 * prints one JSON document. It never installs, removes, starts, stops or
 * reconfigures anything.
 *
 * `finalize` combines that baseline with the acceptance script's pass/fail
 * events and a read-only post-run snapshot so every run produces evidence.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  accessSync,
  constants,
  existsSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import os from 'node:os';
import process from 'node:process';

const TOOL = 'scripts/accept-linux-daemon-deb.sh';
const SCHEMA_VERSION = 1;
const DBUS_SOCKET = '/run/dbus/system_bus_socket';
const RESOLVED_SOCKET = '/run/systemd/resolve/io.systemd.Resolve';

const TOOL_CANDIDATES = [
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

const RECOVERY = [
  'Stop IRP before restoring host state: systemctl stop irp-daemon (if the unit exists).',
  'Restore /etc/irp/irp.env verbatim from the pre-activation backup or the packaged example; never leave live opt-ins behind.',
  'Compare current routes with baseline.routes (ip -4 route show table main and ip -6 route show table main). Remove only an IRP-tagged default route you explicitly enabled (ip route del default metric <reserved> proto 250 or ip -6 route del default metric <reserved> proto 251).',
  'Compare resolvectl status and per-link DNS with baseline.dns. Restore a link with resolvectl dns <link> <baseline servers>, or resolvectl dns <link> "" when baseline had none. Do not run broad resolvectl revert without checking the baseline.',
  'Do not disable, stop or reconfigure NetworkManager or systemd-networkd to recover; IRP only owns its explicitly delegated, tagged resources and leaves host-manager configuration intact.',
  'Keep local console recovery available and re-check connectivity before resuming normal use.',
];

const run = (command, args, timeout = 5_000) => {
  try {
    const stdout = execFileSync(command, args, {
      encoding: 'utf8',
      timeout,
      maxBuffer: 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, status: 0, stdout: stdout.trimEnd(), stderr: '' };
  } catch (error) {
    const status = typeof error?.status === 'number' ? error.status : null;
    const stdout = typeof error?.stdout === 'string' ? error.stdout.trimEnd() : '';
    const stderr =
      typeof error?.stderr === 'string'
        ? error.stderr.trimEnd()
        : String(error?.message ?? error ?? 'command failed');
    return { ok: false, status, stdout, stderr };
  }
};

const readText = (path, maxBytes = 65_536) => {
  try {
    return readFileSync(path, 'utf8').slice(0, maxBytes);
  } catch {
    return null;
  }
};

const parseJson = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

const parseOsRelease = (text) => {
  const out = {};
  for (const line of (text ?? '').split(/\r?\n/)) {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(line);
    if (!match) continue;
    out[match[1]] = match[2].replace(/^"(.*)"$/, '$1');
  }
  return out;
};

const isUnixSocket = (path) => {
  try {
    return statSync(path).isSocket();
  } catch {
    return false;
  }
};

const realPath = (path) => {
  try {
    return realpathSync(path);
  } catch {
    try {
      return readlinkSync(path);
    } catch {
      return null;
    }
  }
};

const onPath = (name) =>
  (process.env.PATH ?? '')
    .split(':')
    .filter(Boolean)
    .some((dir) => {
      try {
        accessSync(join(dir, name), constants.X_OK);
        return true;
      } catch {
        return false;
      }
    });

const serviceState = (service) => {
  const active = run('systemctl', ['is-active', service]);
  const enabled = run('systemctl', ['is-enabled', service]);
  return {
    active: active.stdout.trim() || (active.status === null ? 'unavailable' : 'inactive'),
    activeStatus: active.status,
    enabled: enabled.stdout.trim() || (enabled.status === null ? 'unavailable' : 'disabled'),
    enabledStatus: enabled.status,
  };
};

const packageStatus = (name) => {
  const result = run('dpkg-query', ['-W', '-f=${Status}', name]);
  if (!result.ok || !result.stdout.trim()) return 'not-installed';
  return result.stdout.trim();
};

/** Strictly read-only host/network snapshot. */
export const collectBaseline = () => {
  const osReleaseText = readText('/etc/os-release') ?? '';
  const osRelease = parseOsRelease(osReleaseText);
  const linksRun = run('ip', ['-j', 'link']);
  const links = parseJson(linksRun.stdout);
  const addressesRun = run('ip', ['-j', 'addr']);
  const addresses = parseJson(addressesRun.stdout);
  const linkNames = Array.isArray(links)
    ? links.map((link) => link?.ifname).filter((name) => typeof name === 'string' && name !== 'lo')
    : [];
  const dnsByLink = {};
  for (const name of linkNames) {
    const result = run('resolvectl', ['dns', name], 3_000);
    dnsByLink[name] = {
      command: `resolvectl dns ${name}`,
      ok: result.ok,
      output: result.stdout || result.stderr,
    };
  }
  const resolvConfContent = readText('/etc/resolv.conf', 16_384);
  const installed = {};
  for (const name of [
    'irp-daemon',
    'polkitd',
    'systemd-resolved',
    'iproute2',
    'wireguard-tools',
    'network-manager',
  ]) {
    installed[name] = packageStatus(name);
  }
  const passwd = readText('/etc/passwd') ?? '';
  const irpUserInPasswd = /^irp:/m.test(passwd);
  const getentIrp = run('getent', ['passwd', 'irp']);
  const cleanPaths = {
    '/usr/lib/irp/daemon': existsSync('/usr/lib/irp/daemon'),
    '/usr/lib/irp/cli': existsSync('/usr/lib/irp/cli'),
    '/etc/irp/irp.env': existsSync('/etc/irp/irp.env'),
    '/var/lib/irp': existsSync('/var/lib/irp'),
    '/usr/lib/systemd/system/irp-daemon.service': existsSync(
      '/usr/lib/systemd/system/irp-daemon.service',
    ),
    '/etc/systemd/system/irp-daemon.service': existsSync('/etc/systemd/system/irp-daemon.service'),
  };
  const buildCheckout = process.env.IRP_ACCEPT_ABSENT || null;
  return {
    host: {
      platform: process.platform,
      kernel: os.release(),
      nodeArch: os.arch(),
      hostname: os.hostname(),
      euid: typeof process.geteuid === 'function' ? process.geteuid() : null,
      isRoot: typeof process.geteuid === 'function' && process.geteuid() === 0,
      uname: run('uname', ['-a']).stdout,
      osRelease: {
        id: osRelease.ID ?? null,
        versionId: osRelease.VERSION_ID ?? null,
        prettyName: osRelease.PRETTY_NAME ?? null,
        raw: osReleaseText,
      },
      debianVersion: readText('/etc/debian_version')?.trim() ?? null,
      dpkgArchitecture: run('dpkg', ['--print-architecture']).stdout || null,
      nodeVersion: existsSync('/usr/bin/node')
        ? run('/usr/bin/node', ['--version']).stdout || null
        : null,
      systemdVersion: run('systemctl', ['--version']).stdout.split('\n')[0] || null,
      systemdBooted: existsSync('/run/systemd/system'),
      systemdState: run('systemctl', ['is-system-running']),
      ramKb: (() => {
        const meminfo = readText('/proc/meminfo') ?? '';
        const match = /^MemTotal:\s+(\d+)\s+kB$/m.exec(meminfo);
        return match ? Number(match[1]) : null;
      })(),
    },
    interfaces: {
      rawLinks: linksRun.ok ? links : null,
      rawAddresses: addressesRun.ok ? addresses : null,
      ipBrLink: run('ip', ['-br', 'link']).stdout,
      names: linkNames,
    },
    routes: {
      ipv4: run('ip', ['route', 'show', 'table', 'main']).stdout,
      ipv6: run('ip', ['-6', 'route', 'show', 'table', 'main']).stdout,
      defaultIPv4: run('ip', ['route', 'show', 'default']).stdout,
      defaultIPv6: run('ip', ['-6', 'route', 'show', 'default']).stdout,
      jsonIPv4: parseJson(run('ip', ['-j', 'route', 'show', 'table', 'main']).stdout),
      jsonIPv6: parseJson(run('ip', ['-j', '-6', 'route', 'show', 'table', 'main']).stdout),
    },
    dns: {
      resolvConf: {
        path: '/etc/resolv.conf',
        target: realPath('/etc/resolv.conf'),
        content: resolvConfContent,
      },
      resolvectlAvailable: onPath('resolvectl'),
      resolvectlStatus: run('resolvectl', ['status'], 5_000).stdout,
      resolvectlStatusError: run('resolvectl', ['status'], 5_000).stderr,
      byLink: dnsByLink,
      dbusSocket: { path: DBUS_SOCKET, isSocket: isUnixSocket(DBUS_SOCKET) },
      resolvedRuntimeSocket: {
        path: RESOLVED_SOCKET,
        isSocket: isUnixSocket(RESOLVED_SOCKET),
      },
    },
    networkManagers: {
      networkManager: serviceState('NetworkManager.service'),
      systemdNetworkd: serviceState('systemd-networkd.service'),
      systemdResolved: serviceState('systemd-resolved.service'),
      polkit: serviceState('polkit.service'),
      dbus: serviceState('dbus.service'),
    },
    installed,
    hostClean: {
      clean:
        Object.values(cleanPaths).every((present) => !present) && !irpUserInPasswd && !getentIrp.ok,
      paths: cleanPaths,
      irpUserPresent: irpUserInPasswd || getentIrp.ok,
      buildCheckoutAbsent: buildCheckout ? !existsSync(buildCheckout) : true,
      buildCheckoutPath: buildCheckout,
    },
    tools: Object.fromEntries(TOOL_CANDIDATES.map((name) => [name, onPath(name)])),
  };
};

const packageInfo = (debPath) => {
  const field = (name) => run('dpkg-deb', ['-f', debPath, name]);
  const pkg = field('Package');
  const version = field('Version');
  const arch = field('Architecture');
  let sha256 = null;
  try {
    sha256 = createHash('sha256').update(readFileSync(debPath)).digest('hex');
  } catch {
    // The evidence record keeps sha256 null when the artifact cannot be read.
  }
  return {
    path: debPath,
    fileName: debPath.split('/').pop() ?? debPath,
    package: pkg.ok ? pkg.stdout.trim() : null,
    version: version.ok ? version.stdout.trim() : null,
    architecture: arch.ok ? arch.stdout.trim() : null,
    sha256,
    dpkgDebError: pkg.ok ? null : pkg.stderr,
  };
};

export const buildPreflight = (options = {}) => {
  const now = options.now ?? new Date().toISOString();
  const baseline = options.baseline ?? collectBaseline();
  const env = options.env ?? process.env;
  const debPath = options.debPath ?? env.IRP_EVIDENCE_DEB ?? '';
  const pkg = options.pkg ?? packageInfo(debPath);
  const packagePresent = options.packagePresent ?? (Boolean(debPath) && existsSync(debPath));
  const requireSystemd = env.IRP_ACCEPT_REQUIRE_SYSTEMD === '1';
  const requireGateway = env.IRP_ACCEPT_REQUIRE_GATEWAY === '1';
  const useApt = env.IRP_ACCEPT_USE_APT !== '0';
  const aptRequired = useApt || baseline.host.systemdBooted;
  const gatewayDisabled = env.IRP_ACCEPT_GATEWAY === '0';
  const gatewayRunnable = baseline.host.systemdBooted && !gatewayDisabled;
  const gatewayRequired = requireGateway && gatewayRunnable;
  const checks = [];
  const add = (id, ok, required, detail) =>
    checks.push({ id, ok: Boolean(ok), required: Boolean(required), detail: String(detail) });

  add(
    'platform-linux',
    baseline.host.platform === 'linux',
    true,
    `platform=${baseline.host.platform}`,
  );
  add(
    'debian-13',
    baseline.host.osRelease.id === 'debian' && baseline.host.osRelease.versionId === '13',
    true,
    `ID=${baseline.host.osRelease.id ?? 'unknown'} VERSION_ID=${baseline.host.osRelease.versionId ?? 'unknown'}`,
  );
  add(
    'architecture-amd64',
    baseline.host.dpkgArchitecture === 'amd64',
    true,
    `dpkg=${baseline.host.dpkgArchitecture ?? 'unknown'} node=${baseline.host.nodeArch}`,
  );
  add('root', baseline.host.isRoot, true, `euid=${baseline.host.euid}`);
  add(
    'node-runtime-at-/usr/bin/node',
    Boolean(baseline.host.nodeVersion),
    true,
    `/usr/bin/node ${baseline.host.nodeVersion ?? 'missing'}`,
  );
  add('package-readable', packagePresent, true, debPath || 'no package path');
  add(
    'package-identity',
    pkg.package === 'irp-daemon' && pkg.architecture === 'amd64',
    true,
    pkg.dpkgDebError
      ? `dpkg-deb failed: ${pkg.dpkgDebError}`
      : `Package=${pkg.package ?? 'unknown'} Version=${pkg.version ?? 'unknown'} Architecture=${pkg.architecture ?? 'unknown'} SHA-256=${pkg.sha256 ?? 'unavailable'}`,
  );
  add(
    'host-clean',
    baseline.hostClean.clean,
    true,
    baseline.hostClean.clean
      ? 'no existing irp-daemon install, state, env file or service account'
      : `existing irp-daemon residue: ${[
          ...Object.entries(baseline.hostClean.paths)
            .filter(([, present]) => present)
            .map(([path]) => path),
          ...(baseline.hostClean.irpUserPresent ? ['account:irp'] : []),
        ].join(', ')}`,
  );
  add(
    'build-checkout-absent',
    baseline.hostClean.buildCheckoutAbsent,
    Boolean(baseline.hostClean.buildCheckoutPath),
    baseline.hostClean.buildCheckoutPath
      ? baseline.hostClean.buildCheckoutAbsent
        ? `absent: ${baseline.hostClean.buildCheckoutPath}`
        : `present: ${baseline.hostClean.buildCheckoutPath}`
      : 'IRP_ACCEPT_ABSENT not set (check skipped)',
  );
  add(
    'systemd',
    requireSystemd ? baseline.host.systemdBooted : true,
    requireSystemd,
    requireSystemd
      ? baseline.host.systemdBooted
        ? 'systemd is booted; unit lifecycle will be verified'
        : 'IRP_ACCEPT_REQUIRE_SYSTEMD=1 but this host is not booted with systemd'
      : `IRP_ACCEPT_REQUIRE_SYSTEMD not set; systemd booted=${baseline.host.systemdBooted}`,
  );
  const requiredTools = [
    'dpkg',
    'dpkg-deb',
    'dpkg-query',
    'sha256sum',
    'stat',
    'find',
    'grep',
    'awk',
    'sed',
    'readlink',
    'mktemp',
    'install',
    'chmod',
    'chown',
    'getent',
    'runuser',
    'ip',
  ];
  for (const tool of requiredTools) {
    add(`tool-${tool}`, baseline.tools[tool], true, baseline.tools[tool] ? 'available' : 'missing');
  }
  add(
    'gateway-runnable',
    !requireGateway || gatewayRunnable,
    requireGateway,
    requireGateway
      ? gatewayRunnable
        ? 'systemd is booted and the gateway section is enabled'
        : gatewayDisabled
          ? 'IRP_ACCEPT_REQUIRE_GATEWAY=1 conflicts with IRP_ACCEPT_GATEWAY=0'
          : 'IRP_ACCEPT_REQUIRE_GATEWAY=1 requires a systemd-booted host'
      : gatewayRunnable
        ? 'gateway acceptance will run (IRP_ACCEPT_REQUIRE_GATEWAY not set)'
        : 'gateway acceptance will be skipped',
  );
  for (const tool of ['nsenter', 'nft', 'ps', 'journalctl', 'perl', 'unshare']) {
    const present = Boolean(baseline.tools[tool]);
    add(
      `tool-${tool}`,
      present,
      gatewayRequired,
      present
        ? 'available'
        : gatewayRequired
          ? 'missing; required by IRP_ACCEPT_REQUIRE_GATEWAY=1'
          : 'missing; gateway acceptance will skip unless present',
    );
  }
  add(
    'tool-wg',
    Boolean(baseline.tools.wg),
    gatewayRequired && !useApt,
    baseline.tools.wg
      ? 'available'
      : useApt
        ? 'not installed yet; apt install of irp-daemon provides the wireguard-tools dependency'
        : 'missing; required by IRP_ACCEPT_REQUIRE_GATEWAY=1 when IRP_ACCEPT_USE_APT=0',
  );
  add(
    'tool-apt-get',
    aptRequired ? baseline.tools['apt-get'] : true,
    aptRequired,
    aptRequired
      ? baseline.tools['apt-get']
        ? `available; required for ${
            useApt
              ? baseline.host.systemdBooted
                ? 'package installation and the systemd-resolved DNS section'
                : 'package installation'
              : 'the systemd-resolved DNS section'
          }`
        : `missing; required for ${
            useApt
              ? baseline.host.systemdBooted
                ? 'package installation and the systemd-resolved DNS section'
                : 'package installation'
              : 'the systemd-resolved DNS section'
          }`
      : 'IRP_ACCEPT_USE_APT=0 on a non-systemd host (apt not required; dependencies must already exist)',
  );
  add(
    'tool-systemctl',
    baseline.host.systemdBooted ? baseline.tools.systemctl : true,
    baseline.host.systemdBooted || requireSystemd,
    baseline.host.systemdBooted
      ? baseline.tools.systemctl
        ? 'available'
        : 'missing'
      : 'systemd not booted',
  );
  add(
    'tool-systemd-analyze',
    baseline.host.systemdBooted ? baseline.tools['systemd-analyze'] : true,
    baseline.host.systemdBooted,
    baseline.host.systemdBooted
      ? baseline.tools['systemd-analyze']
        ? 'available'
        : 'missing; required to verify the installed unit with systemd-analyze'
      : 'systemd not booted',
  );
  add(
    'tool-pkill',
    baseline.host.systemdBooted ? true : baseline.tools.pkill,
    !baseline.host.systemdBooted,
    baseline.host.systemdBooted
      ? 'not required: systemd service lifecycle will be used'
      : baseline.tools.pkill
        ? 'available'
        : 'missing; required to stop the hand-started non-systemd daemon',
  );
  add(
    'network-interface',
    baseline.interfaces.names.length > 0,
    true,
    baseline.interfaces.names.length > 0
      ? `non-loopback links: ${baseline.interfaces.names.join(', ')}`
      : 'no non-loopback network link found',
  );
  add(
    'polkitd-and-resolver-installable-or-present',
    baseline.installed.polkitd === 'install ok installed' ||
      baseline.installed['systemd-resolved'] === 'install ok installed' ||
      Boolean(baseline.tools['apt-get']),
    false,
    `polkitd=${baseline.installed.polkitd}; systemd-resolved=${baseline.installed['systemd-resolved']}; apt-get=${baseline.tools['apt-get'] ? 'available' : 'missing'}`,
  );

  const blockers = checks.filter((check) => check.required && !check.ok);
  const ready = blockers.length === 0;
  const record = {
    schemaVersion: SCHEMA_VERSION,
    tool: TOOL,
    generatedAt: now,
    mode: 'preflight',
    result: ready ? 'READY' : 'BLOCKED',
    readOnly: true,
    authorization: {
      destructiveAuthorized: false,
      requiredForMutation: {
        flag: '--authorize-destructive',
        environment: 'IRP_ACCEPT_AUTHORIZE_DESTRUCTIVE=1',
      },
      note: 'No package, service, route, DNS or network-manager change is performed in preflight mode.',
    },
    subject: pkg,
    baseline,
    checks,
    blockers,
    readyForDestructiveAcceptance: ready,
    recovery: RECOVERY,
    evidenceLevel:
      'Read-only host preflight; does not establish physical-device or production acceptance.',
  };
  return record;
};

const readEvents = (file) => {
  const text = readText(file, 16 * 1024 * 1024) ?? '';
  return text
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const idx = line.indexOf('\t');
      return idx === -1
        ? { kind: 'INFO', message: line }
        : { kind: line.slice(0, idx), message: line.slice(idx + 1) };
    });
};

export const finalizeEvidence = ({
  preflight,
  events,
  result,
  failureReason,
  startedAt,
  hostAfter = collectBaseline(),
  env = process.env,
  finishedAt = new Date().toISOString(),
}) => {
  const beforeManagers = preflight?.baseline?.networkManagers ?? {};
  const afterManagers = hostAfter.networkManagers;
  const managerPreservation = {};
  for (const key of ['networkManager', 'systemdNetworkd']) {
    const before = beforeManagers[key]?.active ?? 'unknown';
    const after = afterManagers[key]?.active ?? 'unknown';
    managerPreservation[key] = { before, after, preserved: before === after };
  }
  const resolvedBefore = beforeManagers.systemdResolved?.active ?? 'unknown';
  const resolvedAfter = afterManagers.systemdResolved?.active ?? 'unknown';
  const summary = {
    passed: events.filter((event) => event.kind === 'PASS').length,
    failed: events.filter((event) => event.kind === 'FAIL').length,
    skipped: events.filter((event) => event.kind === 'SKIP').length,
    totalRecorded: events.length,
  };
  return {
    schemaVersion: SCHEMA_VERSION,
    tool: TOOL,
    generatedAt: finishedAt,
    startedAt: startedAt ?? null,
    finishedAt,
    mode: 'destructive',
    result,
    failureReason: failureReason || null,
    authorization: {
      destructiveAuthorized: true,
      evidenceMechanism: env.IRP_EVIDENCE_AUTH_MECHANISM ?? '--authorize-destructive',
    },
    preflight,
    events,
    summary,
    hostAfter,
    managerPreservation: {
      ...managerPreservation,
      systemdResolved: {
        before: resolvedBefore,
        after: resolvedAfter,
        note: 'The disposable DNS/Polkit section installs and starts systemd-resolved when absent; this is recorded separately from NetworkManager/systemd-networkd preservation.',
      },
    },
    recovery: preflight?.recovery ?? RECOVERY,
    evidenceLevel:
      'Disposable Debian 13 package acceptance machine/container; not physical-hardware acceptance.',
  };
};

const main = () => {
  const mode = process.argv[2];
  if (mode === 'preflight') {
    const record = buildPreflight();
    process.stdout.write(`${JSON.stringify(record, null, 2)}\n`);
    process.exitCode = record.readyForDestructiveAcceptance ? 0 : 1;
    return;
  }
  if (mode === 'finalize') {
    const [, , , preflightFile, eventsFile, outputFile] = process.argv;
    const preflight = parseJson(readText(preflightFile, 16 * 1024 * 1024) ?? '') ?? null;
    const events = readEvents(eventsFile);
    const evidence = finalizeEvidence({
      preflight,
      events,
      result: process.env.IRP_EVIDENCE_RESULT || 'FAIL',
      failureReason: process.env.IRP_EVIDENCE_REASON || '',
      startedAt: process.env.IRP_EVIDENCE_STARTED || null,
    });
    if (outputFile) {
      writeFileSync(outputFile, `${JSON.stringify(evidence, null, 2)}\n`, { mode: 0o644 });
    } else {
      process.stdout.write(`${JSON.stringify(evidence, null, 2)}\n`);
    }
    return;
  }
  process.stderr.write(
    'usage: accept-linux-daemon-evidence.mjs preflight | finalize <preflight.json> <events.tsv> [output.json]\n',
  );
  process.exitCode = 2;
};

if (import.meta.url === `file://${process.argv[1]}`) main();
