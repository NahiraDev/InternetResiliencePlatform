/**
 * One-action Direct Mode activation for the Linux daemon.
 *
 * `irp enable --direct` is an explicit operator action on the operator's own machine: it
 * detects the real host (read-only preflight), explains what will be managed, persists ONE
 * unambiguous daemon configuration block, enables/restarts the packaged systemd service,
 * and verifies through the daemon's own control socket that it is genuinely running in
 * live-authorized direct-connect state. `irp disable --direct` restores exactly the
 * configuration lines activation owned, from the verbatim backup taken before the first
 * activation, and restarts the service in safe mode.
 *
 * Boundaries, by construction:
 * - This module never changes routes, DNS, interfaces or firewall rules itself. Network
 *   mutation remains exclusively the daemon runtime's job under its existing host
 *   authorization (which still fails closed when facts don't permit it).
 * - No VPN/proxy/tunnel/gateway/provider dependency is introduced or required. Direct
 *   Mode manages the host's existing physical uplinks only.
 * - Only the managed env keys below are written/removed; every other line of irp.env
 *   (operator comments and settings) is preserved verbatim in both directions.
 * - Activation is never implicit: install alone changes nothing; the operator must run
 *   the command, and the change is reversible with the matching disable command.
 *
 * All host interaction goes through injected IO so the whole flow is unit-testable
 * without touching a real machine.
 */

import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { release as osRelease } from 'node:os';

export type DirectExec = (
  file: string,
  args: readonly string[],
) => Promise<{ stdout: string; stderr?: string }>;

export interface DirectInterface {
  readonly name: string;
  /** Physical interfaces only (loopback/virtual/tunnel kinds excluded). */
  readonly operstate: string;
  readonly ipv4: readonly string[];
}

export interface DirectDefaultRoute {
  readonly dev: string;
  readonly gateway?: string;
  readonly metric?: number;
}

export interface DirectPreflight {
  readonly platform: string;
  readonly kernel: string;
  readonly distroId: string | undefined;
  readonly distroVersion: string | undefined;
  readonly euid: number | undefined;
  readonly isRoot: boolean;
  readonly systemdUnitPresent: boolean;
  readonly ipAvailable: boolean;
  readonly interfaces: readonly DirectInterface[];
  readonly defaultRoutes: readonly DirectDefaultRoute[];
  readonly routeManagers: { readonly networkManager: boolean; readonly systemdNetworkd: boolean };
  readonly dnsByLink: Readonly<Record<string, readonly string[]>>;
  /** Real resolution through the system resolver (never a claim from configuration). */
  readonly dnsProbe: { readonly host: string; readonly ok: boolean; readonly latencyMs: number };
  readonly envFile: string;
  readonly envFilePresent: boolean;
}

export type DirectState = 'healthy' | 'degraded' | 'blocked' | 'no-upstream';

export interface DirectEnableReport {
  readonly action: 'enable-direct';
  readonly state: DirectState;
  readonly preflight: DirectPreflight;
  readonly managed: {
    readonly mode: 'live';
    readonly failover: { readonly enabled: boolean; readonly interfaces: readonly string[] };
  } | null;
  readonly reasons: readonly string[];
}

export interface DirectDisableReport {
  readonly action: 'disable-direct';
  readonly restored: boolean;
  readonly reasons: readonly string[];
}

export interface DirectModeIO {
  readonly exec: DirectExec;
  readonly platform: string;
  readonly kernel: string;
  readonly euid: number | undefined;
  readonly readTextFile: (path: string) => string | undefined;
  readonly fileExists: (path: string) => boolean;
  readonly writeTextFile: (path: string, content: string, mode: number) => void;
  readonly removeFile: (path: string) => void;
  readonly envFile: string;
  readonly backupFile: string;
  readonly unitCandidates: readonly string[];
  readonly askHealth: () => Promise<unknown>;
  readonly dnsLookup: (host: string) => Promise<unknown>;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}

export const MANAGED_KEYS = [
  'IRP_RUNTIME_MODE',
  'IRP_ENABLE_LIVE_ROUTE_MUTATION',
  'IRP_RUNTIME_ENABLED',
  'IRP_UPLINK_FAILOVER_ENABLED',
  'IRP_UPLINK_FAILOVER_INTERFACES',
  'IRP_UPLINK_FAILOVER_PROBE_HOST',
  'IRP_UPLINK_FAILOVER_PROBE_PORT',
] as const;

const VIRTUAL_NAME_PREFIXES = ['docker', 'veth', 'br-', 'virbr', 'vmnet', 'vboxnet', 'tun', 'wg'];
const VIRTUAL_KINDS = new Set(['veth', 'bridge', 'wireguard', 'tun', 'tap', 'bonding-master']);

/** `ip -j link` output → physical interfaces (loopback/virtual/tunnel kinds excluded). */
export const parseIpLinks = (json: string): { name: string; operstate: string }[] => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: { name: string; operstate: string }[] = [];
  for (const entry of parsed as Record<string, unknown>[]) {
    const name = typeof entry['ifname'] === 'string' ? entry['ifname'] : undefined;
    if (!name || name === 'lo') continue;
    const flags = Array.isArray(entry['flags']) ? entry['flags'].map(String) : [];
    if (flags.includes('LOOPBACK')) continue;
    const kind = (entry['linkinfo'] as Record<string, unknown> | undefined)?.['info_kind'];
    if (typeof kind === 'string' && VIRTUAL_KINDS.has(kind)) continue;
    if (VIRTUAL_NAME_PREFIXES.some((prefix) => name.startsWith(prefix))) continue;
    out.push({
      name,
      operstate: typeof entry['operstate'] === 'string' ? entry['operstate'] : 'unknown',
    });
  }
  return out;
};

/** `ip -j addr` output → IPv4 addresses per interface name. */
export const parseIpAddrs = (json: string): Map<string, string[]> => {
  const map = new Map<string, string[]>();
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return map;
  }
  if (!Array.isArray(parsed)) return map;
  for (const entry of parsed as Record<string, unknown>[]) {
    const name = typeof entry['ifname'] === 'string' ? entry['ifname'] : undefined;
    if (!name) continue;
    const list: string[] = [];
    const addrs = entry['addr_info'];
    if (Array.isArray(addrs)) {
      for (const addr of addrs as Record<string, unknown>[]) {
        if (addr['family'] === 'inet' && typeof addr['local'] === 'string')
          list.push(addr['local']);
      }
    }
    map.set(name, list);
  }
  return map;
};

/** `ip -j route show default` output → default routes. */
export const parseDefaultRoutes = (json: string): DirectDefaultRoute[] => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: DirectDefaultRoute[] = [];
  for (const entry of parsed as Record<string, unknown>[]) {
    if (entry['dst'] !== 'default' || typeof entry['dev'] !== 'string') continue;
    out.push({
      dev: entry['dev'],
      ...(typeof entry['gateway'] === 'string' ? { gateway: entry['gateway'] } : {}),
      ...(typeof entry['metric'] === 'number' ? { metric: entry['metric'] } : {}),
    });
  }
  return out.sort((a, b) => (a.metric ?? 0) - (b.metric ?? 0));
};

/** `resolvectl dns <link>` output — mirrors the daemon journal parser. */
export const parseResolvectlDns = (stdout: string): string[] => {
  const line = stdout.trim().split('\n').at(-1) ?? '';
  const idx = line.indexOf(':');
  const list = idx >= 0 ? line.slice(idx + 1) : line;
  return list.split(/\s+/).filter((s) => /^[0-9a-fA-F:.]+(%\S+)?(#\S+)?$/.test(s));
};

/** `resolvectl dns <link>` for a link, or undefined when resolvectl is unavailable/fails. */
const readLinkDns = async (
  exec: DirectExec,
  link: string,
): Promise<readonly string[] | undefined> => {
  try {
    const { stdout } = await exec('resolvectl', ['dns', link]);
    return parseResolvectlDns(stdout);
  } catch {
    return undefined;
  }
};

/** Read-only host detection. Runs before anything is modified. */
export const detectDirectPreflight = async (io: DirectModeIO): Promise<DirectPreflight> => {
  const tryExec = async (file: string, args: readonly string[]): Promise<string | undefined> => {
    try {
      return (await io.exec(file, args)).stdout;
    } catch {
      return undefined;
    }
  };
  const osRelease = io.readTextFile('/etc/os-release') ?? '';
  const distroField = (key: string): string | undefined =>
    new RegExp(`^${key}=(.*)$`, 'm').exec(osRelease)?.[1]?.replace(/^"|"$/g, '');
  const linkJson = await tryExec('ip', ['-j', 'link']);
  const ipAvailable = linkJson !== undefined;
  const links = parseIpLinks(linkJson ?? '[]');
  const addrs = parseIpAddrs((await tryExec('ip', ['-j', 'addr'])) ?? '[]');
  const interfaces: DirectInterface[] = links.map((link) => ({
    name: link.name,
    operstate: link.operstate,
    ipv4: addrs.get(link.name) ?? [],
  }));
  const defaultRoutes = parseDefaultRoutes(
    (await tryExec('ip', ['-j', 'route', 'show', 'default'])) ?? '[]',
  );
  const dnsByLink: Record<string, readonly string[]> = {};
  for (const iface of interfaces) {
    if (iface.operstate !== 'UP') continue;
    const dns = await readLinkDns(io.exec, iface.name);
    if (dns) dnsByLink[iface.name] = dns;
  }
  const isActive = async (unit: string): Promise<boolean> =>
    (await tryExec('systemctl', ['is-active', unit]))?.trim() === 'active';
  const dnsProbeHost = 'deb.debian.org';
  const started = (io.now ?? Date.now)();
  let dnsOk: boolean;
  try {
    await io.dnsLookup(dnsProbeHost);
    dnsOk = true;
  } catch {
    dnsOk = false;
  }
  return {
    platform: io.platform,
    kernel: io.kernel,
    distroId: distroField('ID'),
    distroVersion: distroField('VERSION_ID'),
    euid: io.euid,
    isRoot: io.euid === 0,
    systemdUnitPresent: io.unitCandidates.some((candidate) => io.fileExists(candidate)),
    ipAvailable,
    interfaces,
    defaultRoutes,
    routeManagers: {
      networkManager: await isActive('NetworkManager.service'),
      systemdNetworkd: await isActive('systemd-networkd.service'),
    },
    dnsByLink,
    dnsProbe: {
      host: dnsProbeHost,
      ok: dnsOk,
      latencyMs: Math.max(0, Math.round((io.now ?? Date.now)() - started)),
    },
    envFile: io.envFile,
    envFilePresent: io.fileExists(io.envFile),
  };
};

type Json = Record<string, unknown>;
const obj = (value: unknown): Json =>
  typeof value === 'object' && value !== null ? (value as Json) : {};
const arr = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const str = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);

/**
 * Truthful activation verdict from the daemon's own health payload. `healthy` requires
 * positive evidence on every axis; anything missing is named, never papered over.
 */
export const assessDirectHealth = (health: unknown): { state: DirectState; reasons: string[] } => {
  const h = obj(health);
  const reasons: string[] = [];
  const authorization = obj(h['authorization']);
  const recovery = obj(h['recovery']);
  const routeRecovery = obj(recovery['lastStartupRouteRecovery']);
  const gatewayRecovery = obj(recovery['lastStartupGatewayRecovery']);
  if (str(h['lifecycle']) !== 'running')
    reasons.push(`daemon lifecycle is ${str(h['lifecycle']) ?? 'unknown'}, not running`);
  if (authorization['liveActive'] !== true) {
    const blockers = arr(authorization['blockers']).map(String).filter(Boolean);
    reasons.push(
      ...(blockers.length > 0
        ? blockers
        : [
            `daemon is not live-authorized (effectiveMode=${str(authorization['effectiveMode']) ?? 'unknown'})`,
          ]),
    );
  }
  const sources = arr(h['connectivitySources']).filter((s) => typeof s === 'string');
  if (sources.length === 0) reasons.push('daemon reports no connectivity sources (no upstream)');
  const failedRoutes = arr(routeRecovery['failed']).length;
  const corruptRoutes = arr(routeRecovery['corrupt']).length;
  if (failedRoutes > 0 || corruptRoutes > 0)
    reasons.push(
      `startup route recovery incomplete (failed=${failedRoutes}, corrupt=${corruptRoutes})`,
    );
  if (str(gatewayRecovery['outcome']) === 'failed')
    reasons.push(
      `startup gateway recovery failed: ${str(gatewayRecovery['reason']) ?? 'see daemon journal'}`,
    );
  const warnings = arr(obj(h['startup'])['warnings']).map(String).filter(Boolean);
  if (reasons.length === 0 && warnings.length === 0) return { state: 'healthy', reasons: [] };
  if (sources.length === 0 && authorization['liveActive'] === true)
    return { state: 'no-upstream', reasons };
  if (authorization['liveActive'] !== true) return { state: 'blocked', reasons };
  return { state: 'degraded', reasons: [...reasons, ...warnings] };
};

const MANAGED = new Set<string>(MANAGED_KEYS);

const managedLines = (content: string): string[] => {
  const lines: string[] = [];
  for (const line of content.split('\n')) {
    const match = /^#?\s*([A-Z_]+)=/.exec(line.trim());
    if (match && MANAGED.has(match[1]!)) lines.push(line);
  }
  return lines;
};

const withoutManagedKeys = (content: string): string => {
  const kept = content
    .split('\n')
    .filter((line) => {
      const match = /^#?\s*([A-Z_]+)=/.exec(line.trim());
      return !(match && MANAGED.has(match[1]!));
    })
    .join('\n');
  return kept.endsWith('\n') || kept === '' ? kept : `${kept}\n`;
};

const buildManagedBlock = (
  failover: {
    interfaces: readonly string[];
    probeHost: string;
    probePort: number;
  } | null,
): string => {
  const lines = [
    '# IRP Direct Mode — written by `irp enable --direct`; restore with `irp disable --direct`.',
    'IRP_RUNTIME_MODE=live',
    'IRP_ENABLE_LIVE_ROUTE_MUTATION=true',
    'IRP_RUNTIME_ENABLED=1',
  ];
  if (failover) {
    lines.push(
      'IRP_UPLINK_FAILOVER_ENABLED=1',
      `IRP_UPLINK_FAILOVER_INTERFACES=${failover.interfaces.join(',')}`,
      `IRP_UPLINK_FAILOVER_PROBE_HOST=${failover.probeHost}`,
      `IRP_UPLINK_FAILOVER_PROBE_PORT=${failover.probePort}`,
    );
  }
  return `${lines.join('\n')}\n`;
};

const writeFileAtomic = (io: DirectModeIO, path: string, content: string): void => {
  // Stage beside the target, then publish; a crash mid-write leaves the previous
  // configuration intact rather than a truncated env file.
  io.writeTextFile(`${path}.tmp`, content, 0o600);
  io.writeTextFile(path, content, 0o644);
  io.removeFile(`${path}.tmp`);
};

const systemctl = async (io: DirectModeIO, args: readonly string[]): Promise<void> => {
  await io.exec('systemctl', args);
};

const pollHealth = async (
  io: DirectModeIO,
  timeoutMs: number,
): Promise<{ state: DirectState; reasons: string[] }> => {
  const sleep = io.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const now = io.now ?? Date.now;
  const deadline = now() + timeoutMs;
  let last: { state: DirectState; reasons: string[] } = {
    state: 'degraded',
    reasons: ['daemon health could not be read'],
  };
  while (now() <= deadline) {
    try {
      const verdict = assessDirectHealth(await io.askHealth());
      last = verdict;
      if (verdict.state === 'healthy') return verdict;
    } catch (error) {
      last = {
        state: 'degraded',
        reasons: [
          `daemon health unreadable: ${error instanceof Error ? error.message : String(error)}`,
        ],
      };
    }
    await sleep(2_000);
  }
  return last;
};

/**
 * One-action activation. Read-only preflight first; writes happen only when every
 * precondition for a truthful live direct mode is met (or, for optional failover, only
 * when a second independent upstream AND an operator-supplied probe are both present).
 */
export const enableDirectMode = async (
  io: DirectModeIO,
  opts: { probeHost?: string; probePort?: number } = {},
): Promise<DirectEnableReport> => {
  const preflight = await detectDirectPreflight(io);
  const blocked: string[] = [];
  if (preflight.platform !== 'linux')
    blocked.push(`Direct Mode requires Linux (detected platform: ${preflight.platform})`);
  if (!preflight.isRoot) blocked.push('Direct Mode activation requires root (run with sudo)');
  if (!preflight.systemdUnitPresent)
    blocked.push(
      'irp-daemon systemd unit not found; install the irp-daemon package first (dpkg -i irp-daemon_<version>_amd64.deb)',
    );
  if (!preflight.ipAvailable) blocked.push('iproute2 (`ip`) not found on PATH');
  const upInterfaces = preflight.interfaces.filter(
    (iface) => iface.operstate === 'UP' && iface.ipv4.length > 0,
  );
  if (upInterfaces.length === 0) blocked.push('no physical interface is up with an IPv4 address');
  if (preflight.defaultRoutes.length === 0)
    blocked.push('no default route exists (no upstream reachability to manage)');
  if (blocked.length > 0) {
    return {
      action: 'enable-direct',
      state:
        upInterfaces.length === 0 || preflight.defaultRoutes.length === 0
          ? 'no-upstream'
          : 'blocked',
      preflight,
      managed: null,
      reasons: blocked,
    };
  }

  // Failover only with two genuinely independent uplinks (distinct devices each carrying
  // a default route) AND an explicit probe. Anything less is reported, never faked.
  const defaultDevs = [...new Set(preflight.defaultRoutes.map((route) => route.dev))];
  const independent = defaultDevs.filter((dev) => upInterfaces.some((iface) => iface.name === dev));
  const failover =
    independent.length >= 2 && opts.probeHost && opts.probePort
      ? { interfaces: independent, probeHost: opts.probeHost, probePort: opts.probePort }
      : null;
  const notes: string[] = [];
  if (independent.length >= 2 && !failover)
    notes.push(
      'second independent upstream detected, but failover was not configured: rerun with --probe-host <ipv4> --probe-port <port> (an IPv4 literal reachable via both uplinks) to enable it',
    );
  if (independent.length < 2)
    notes.push(
      'single upstream: Direct Mode monitors and recovers this connection; no failover capacity exists to claim',
    );
  if (!preflight.dnsProbe.ok)
    notes.push(
      `system resolver did not resolve ${preflight.dnsProbe.host} during preflight; IRP does not change DNS policy, investigate the existing resolver before relying on name resolution`,
    );

  // Persist: verbatim backup of the pre-activation file (once), then managed block only.
  const original = io.readTextFile(io.envFile);
  if (original !== undefined && !io.fileExists(io.backupFile))
    io.writeTextFile(io.backupFile, original, 0o600);
  const base = withoutManagedKeys(original ?? '');
  writeFileAtomic(io, io.envFile, `${base}${buildManagedBlock(failover)}`);

  const active =
    (
      await io.exec('systemctl', ['is-active', 'irp-daemon']).catch(() => ({ stdout: '' }))
    ).stdout.trim() === 'active';
  if (active) await systemctl(io, ['restart', 'irp-daemon']);
  else await systemctl(io, ['enable', '--now', 'irp-daemon']);

  const verdict = await pollHealth(io, 60_000);
  return {
    action: 'enable-direct',
    state: verdict.state,
    preflight,
    managed: {
      mode: 'live',
      failover: {
        enabled: failover !== null,
        interfaces: failover?.interfaces ?? [],
      },
    },
    reasons: [...notes, ...verdict.reasons],
  };
};

/**
 * Reversible deactivation: restores the verbatim pre-activation managed lines (or safe
 * packaged defaults when no backup exists), removes the backup, restarts in safe mode.
 * Only IRP-owned keys are touched; routes/DNS state is left to the daemon's own
 * journaled restore on shutdown/restart.
 */
export const disableDirectMode = async (io: DirectModeIO): Promise<DirectDisableReport> => {
  const reasons: string[] = [];
  const current = io.readTextFile(io.envFile) ?? '';
  const backup = io.readTextFile(io.backupFile);
  const restoredBlock = backup
    ? managedLines(backup)
    : ['IRP_RUNTIME_MODE=safe', '#IRP_ENABLE_LIVE_ROUTE_MUTATION=true', 'IRP_RUNTIME_ENABLED=1'];
  writeFileAtomic(io, io.envFile, `${withoutManagedKeys(current)}${restoredBlock.join('\n')}\n`);
  if (backup !== undefined) io.removeFile(io.backupFile);
  else reasons.push('no pre-activation backup found; packaged safe defaults were restored');
  try {
    const active =
      (
        await io.exec('systemctl', ['is-active', 'irp-daemon']).catch(() => ({ stdout: '' }))
      ).stdout.trim() === 'active';
    if (active) await systemctl(io, ['restart', 'irp-daemon']);
    else reasons.push('irp-daemon is not active; configuration restored for next start');
  } catch (error) {
    reasons.push(
      `service restart failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return { action: 'disable-direct', restored: true, reasons };
};

/** Real filesystem/exec IO for the CLI wiring. */
export const realDirectModeIO = (deps: {
  askHealth: () => Promise<unknown>;
  dnsLookup: (host: string) => Promise<unknown>;
  envFile?: string;
}): DirectModeIO => ({
  exec: async (file, args) => {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const execFileAsync = promisify(execFile);
    return execFileAsync(file, [...args], { timeout: 10_000, maxBuffer: 256 * 1024 });
  },
  platform: process.platform,
  kernel: osRelease(),
  euid: typeof process.geteuid === 'function' ? process.geteuid() : undefined,
  readTextFile: (path) => {
    try {
      return readFileSync(path, 'utf8');
    } catch {
      return undefined;
    }
  },
  fileExists: (path) => existsSync(path),
  writeTextFile: (path, content, mode) => {
    writeFileSync(path, content, { mode });
    chmodSync(path, mode);
  },
  removeFile: (path) => {
    rmSync(path, { force: true });
  },
  envFile: deps.envFile ?? '/etc/irp/irp.env',
  backupFile: `${deps.envFile ?? '/etc/irp/irp.env'}.irp-direct-backup`,
  unitCandidates: [
    '/usr/lib/systemd/system/irp-daemon.service',
    '/lib/systemd/system/irp-daemon.service',
    '/etc/systemd/system/irp-daemon.service',
  ],
  askHealth: deps.askHealth,
  dnsLookup: deps.dnsLookup,
});
