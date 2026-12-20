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

import {
  chmodSync,
  existsSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { detectHostNetwork } from '@irp/linux-client';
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
  readonly ipv6: readonly string[];
}

export interface DirectDefaultRoute {
  readonly dev: string;
  readonly gateway?: string;
  readonly metric?: number;
}

export interface DirectFailoverConfig {
  readonly interfaces: readonly string[];
  readonly probeHost: string;
  readonly probePort: number;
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
  readonly defaultRoutesIPv6: readonly DirectDefaultRoute[];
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
    readonly failoverIPv6: { readonly enabled: boolean; readonly interfaces: readonly string[] };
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
  readonly renameFile: (from: string, to: string) => void;
  readonly removeFile: (path: string) => void;
  /** Permission bits of an existing file, or undefined when it cannot be stat'ed. */
  readonly fileMode?: (path: string) => number | undefined;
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
  'IRP_UPLINK_FAILOVER_IPV6_ENABLED',
  'IRP_UPLINK_FAILOVER_IPV6_INTERFACES',
  'IRP_UPLINK_FAILOVER_IPV6_PROBE_HOST',
  'IRP_UPLINK_FAILOVER_IPV6_PROBE_PORT',
] as const;

/** Read-only host detection. Runs before anything is modified. */
export const detectDirectPreflight = async (io: DirectModeIO): Promise<DirectPreflight> => {
  const detection = await detectHostNetwork(io.exec);
  const osRelease = io.readTextFile('/etc/os-release') ?? '';
  const distroField = (key: string): string | undefined =>
    new RegExp(`^${key}=(.*)$`, 'm').exec(osRelease)?.[1]?.replace(/^"|"$/g, '');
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
    ipAvailable: detection.ipAvailable,
    interfaces: detection.interfaces,
    defaultRoutes: detection.defaultRoutes,
    defaultRoutesIPv6: detection.defaultRoutesIPv6,
    routeManagers: detection.routeManagers,
    dnsByLink: detection.dnsByLink,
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
    return { state: 'no-upstream', reasons: [...reasons, ...warnings] };
  if (authorization['liveActive'] !== true) return { state: 'blocked', reasons };
  return { state: 'degraded', reasons: [...reasons, ...warnings] };
};

const MANAGED = new Set<string>(MANAGED_KEYS);
const MANAGED_HEADER =
  '# IRP Direct Mode — written by `irp enable --direct`; restore with `irp disable --direct`.';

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
      if (line.trim() === MANAGED_HEADER) return false;
      const match = /^#?\s*([A-Z_]+)=/.exec(line.trim());
      return !(match && MANAGED.has(match[1]!));
    })
    .join('\n');
  return kept.endsWith('\n') || kept === '' ? kept : `${kept}\n`;
};

const buildManagedBlock = (
  failover: DirectFailoverConfig | null,
  failoverIPv6: DirectFailoverConfig | null,
): string => {
  const lines = [
    MANAGED_HEADER,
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
  if (failoverIPv6) {
    lines.push(
      'IRP_UPLINK_FAILOVER_IPV6_ENABLED=1',
      `IRP_UPLINK_FAILOVER_IPV6_INTERFACES=${failoverIPv6.interfaces.join(',')}`,
      `IRP_UPLINK_FAILOVER_IPV6_PROBE_HOST=${failoverIPv6.probeHost}`,
      `IRP_UPLINK_FAILOVER_IPV6_PROBE_PORT=${failoverIPv6.probePort}`,
    );
  }
  return `${lines.join('\n')}\n`;
};

const writeFileAtomic = (io: DirectModeIO, path: string, content: string): void => {
  // Stage beside the target and rename over it: rename is atomic on the same
  // filesystem, so a crash mid-write leaves either the complete old or the complete new
  // configuration — never a truncated env file. Rename preserves the staged inode's
  // mode, so the staged file gets the *tighter* of the target's existing bits and 0600:
  // publishing can never loosen a file the operator kept private (irp.env retains
  // arbitrary operator lines verbatim and may contain secrets).
  const existing = io.fileMode?.(path);
  const mode = existing === undefined ? 0o600 : existing & 0o600;
  io.writeTextFile(`${path}.tmp`, content, mode);
  io.renameFile(`${path}.tmp`, path);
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
  opts: {
    probeHost?: string;
    probePort?: number;
    probeHostIPv6?: string;
    probePortIPv6?: number;
  } = {},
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
    (iface) => iface.operstate === 'UP' && (iface.ipv4.length > 0 || iface.ipv6.length > 0),
  );
  const hasDefaultRoute =
    preflight.defaultRoutes.length > 0 || preflight.defaultRoutesIPv6.length > 0;
  if (upInterfaces.length === 0)
    blocked.push('no physical interface is up with an IPv4 or IPv6 address');
  if (!hasDefaultRoute)
    blocked.push('no default route exists (no upstream reachability to manage)');
  if (blocked.length > 0) {
    return {
      action: 'enable-direct',
      state: upInterfaces.length === 0 || !hasDefaultRoute ? 'no-upstream' : 'blocked',
      preflight,
      managed: null,
      reasons: blocked,
    };
  }

  // Failover only with two genuinely independent uplinks (distinct devices each carrying
  // a default route for that family) AND an explicit family-specific probe. Anything less
  // is reported, never faked.
  const upByName = new Map(upInterfaces.map((iface) => [iface.name, iface]));
  const independentV4 = [...new Set(preflight.defaultRoutes.map((route) => route.dev))].filter(
    (dev) => (upByName.get(dev)?.ipv4.length ?? 0) > 0,
  );
  const independentV6 = [...new Set(preflight.defaultRoutesIPv6.map((route) => route.dev))].filter(
    (dev) => (upByName.get(dev)?.ipv6.length ?? 0) > 0,
  );
  const failover: DirectFailoverConfig | null =
    independentV4.length >= 2 && opts.probeHost && opts.probePort
      ? { interfaces: independentV4, probeHost: opts.probeHost, probePort: opts.probePort }
      : null;
  const failoverIPv6: DirectFailoverConfig | null =
    independentV6.length >= 2 && opts.probeHostIPv6 && opts.probePortIPv6
      ? {
          interfaces: independentV6,
          probeHost: opts.probeHostIPv6,
          probePort: opts.probePortIPv6,
        }
      : null;
  const notes: string[] = [];
  if (independentV4.length >= 2 && !failover)
    notes.push(
      'second independent IPv4 upstream detected, but IPv4 failover was not configured: rerun with --probe-host <ipv4> --probe-port <port> (an IPv4 literal reachable via both uplinks) to enable it',
    );
  if (independentV6.length >= 2 && !failoverIPv6)
    notes.push(
      'two independent IPv6 upstreams detected, but IPv6 failover was not configured: rerun with --probe-host-ipv6 <ipv6> --probe-port-ipv6 <port> (an IPv6 literal reachable via both uplinks) to enable it',
    );
  if (independentV4.length < 2 && independentV6.length < 2)
    notes.push(
      'single upstream: Direct Mode monitors and recovers this connection; no failover capacity exists to claim',
    );
  if (!preflight.dnsProbe.ok)
    notes.push(
      `system resolver did not resolve ${preflight.dnsProbe.host} during preflight; IRP does not change DNS policy, investigate the existing resolver before relying on name resolution`,
    );
  const activeRouteManagers = [
    preflight.routeManagers.networkManager ? 'NetworkManager' : null,
    preflight.routeManagers.systemdNetworkd ? 'systemd-networkd' : null,
  ].filter((manager): manager is string => manager !== null);
  if (activeRouteManagers.length > 0)
    notes.push(
      `${activeRouteManagers.join(' and ')} active on this host: IRP will not stop, disable or reconfigure the host route manager and manages only its own IRP-tagged default route(s); foreign routes are left untouched, and route-manager interaction is not verified by this activation`,
    );

  // Persist: verbatim backup of the pre-activation file (once), then managed block only.
  // The backup is staged and renamed like the env file: a crash mid-write must never leave
  // a truncated backup that the next activation would then treat as the original.
  const original = io.readTextFile(io.envFile);
  if (original !== undefined && !io.fileExists(io.backupFile))
    writeFileAtomic(io, io.backupFile, original);
  const base = withoutManagedKeys(original ?? '');
  const enabledContent = `${base}${buildManagedBlock(failover, failoverIPv6)}`;
  writeFileAtomic(io, io.envFile, enabledContent);

  // Service control failure must not escape as an unhandled rejection with the new live
  // configuration left live on disk: roll the file back to its pre-activation content and
  // report blocked with the reason.
  try {
    const active =
      (
        await io.exec('systemctl', ['is-active', 'irp-daemon']).catch(() => ({ stdout: '' }))
      ).stdout.trim() === 'active';
    if (active) await systemctl(io, ['restart', 'irp-daemon']);
    else await systemctl(io, ['enable', '--now', 'irp-daemon']);
  } catch (error) {
    const reason = `service control failed: ${error instanceof Error ? error.message : String(error)}`;
    // Roll the file back to its exact pre-activation state. With no pre-existing env
    // file that means removing the file activation created — never rewriting the new
    // live content back. Only claim restoration when the rollback actually succeeded.
    let rollbackNote: string;
    try {
      if (original === undefined) io.removeFile(io.envFile);
      else writeFileAtomic(io, io.envFile, original);
      rollbackNote =
        'the pre-activation configuration was restored; fix the service problem and rerun';
    } catch (rollbackError) {
      rollbackNote = `configuration rollback FAILED (${
        rollbackError instanceof Error ? rollbackError.message : String(rollbackError)
      }); the new live configuration remains on disk — run 'irp disable --direct' to restore safe defaults`;
    }
    return {
      action: 'enable-direct',
      state: 'blocked',
      preflight,
      managed: null,
      reasons: [...notes, reason, rollbackNote],
    };
  }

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
      failoverIPv6: {
        enabled: failoverIPv6 !== null,
        interfaces: failoverIPv6?.interfaces ?? [],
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
  const PACKAGED_SAFE_DEFAULTS = [
    'IRP_RUNTIME_MODE=safe',
    '#IRP_ENABLE_LIVE_ROUTE_MUTATION=true',
    'IRP_RUNTIME_ENABLED=1',
  ];
  let restoredBlock: string[];
  if (backup !== undefined) {
    restoredBlock = managedLines(backup);
  } else {
    const currentManaged = managedLines(current);
    const alreadySafe = currentManaged.some((line) => line.trim() === 'IRP_RUNTIME_MODE=safe');
    const grantsLive = currentManaged.some((line) => {
      const trimmed = line.trim();
      return (
        trimmed === 'IRP_RUNTIME_MODE=live' || trimmed === 'IRP_ENABLE_LIVE_ROUTE_MUTATION=true'
      );
    });
    // Without a backup, never leave live authorization behind; an already-safe managed block
    // is kept as-is so repeated deactivation is idempotent.
    restoredBlock = alreadySafe && !grantsLive ? currentManaged : PACKAGED_SAFE_DEFAULTS;
  }
  writeFileAtomic(io, io.envFile, `${withoutManagedKeys(current)}${restoredBlock.join('\n')}\n`);
  if (backup !== undefined) io.removeFile(io.backupFile);
  else reasons.push('no pre-activation backup found; packaged safe defaults were restored or kept');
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
  renameFile: (from, to) => {
    renameSync(from, to);
  },
  fileMode: (path) => {
    try {
      return statSync(path).mode & 0o777;
    } catch {
      return undefined;
    }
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
