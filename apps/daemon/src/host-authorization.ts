/**
 * Host-owned authorization for the daemon's runtime.
 *
 * Trust is not a flag. It is the intersection of three independent facts, all established by the
 * daemon process itself, never by a caller:
 *
 *   1. The operator asked for it: `IRP_RUNTIME_MODE=live` AND `IRP_ENABLE_LIVE_ROUTE_MUTATION=true`.
 *   2. The host permits it: this process really holds CAP_NET_ADMIN (from /proc/self/status CapEff),
 *      the `ip` binary exists, and — for DNS — the process is root or the dedicated `irp` account with the exact root-owned Polkit rule, `resolvectl`, the system D-Bus socket and the running systemd-resolved socket present.
 *   3. The platform supports it: Linux only.
 *
 * Anything missing fails closed: the runtime is granted observe-only trust and the missing
 * requirement is reported as a blocker, so an operator can see exactly why live mode is not active.
 */
import { accessSync, constants, lstatSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { ActionIntent, HostTrust } from '@irp/resilience-runtime';
import type { DaemonModeResolution } from './daemon-config.js';

/** Linux capability bit numbers (include/uapi/linux/capability.h). */
export const CAP_NET_ADMIN = 12n;

export interface HostFacts {
  readonly platform: NodeJS.Platform;
  readonly euid: number | undefined;
  /** Effective capability bitmask of this process; undefined when it cannot be read. */
  readonly effectiveCapabilities: bigint | undefined;
  readonly hasIp: boolean;
  readonly hasResolvectl: boolean;
  /** True only when the system D-Bus socket exists and is a Unix socket. */
  readonly hasDbusSystemBus: boolean;
  /** True only when systemd-resolved's runtime socket exists and is a Unix socket. */
  readonly hasResolvedRuntime: boolean;
  /** True only for the dedicated local irp account used by the shipped systemd unit. */
  readonly isIrpServiceUser: boolean;
  /** True only when the root-owned IRP Polkit rule and polkitd are installed. */
  readonly hasPolkitDnsAuthorization: boolean;
}

export interface HostAuthorization {
  readonly requestedMode: DaemonModeResolution['mode'];
  /** What the runtime actually runs as. Live requests that the host cannot honour fall back to safe. */
  readonly effectiveMode: DaemonModeResolution['mode'];
  readonly liveActive: boolean;
  readonly trust: HostTrust;
  /** Why live (or individual live capabilities) are not authorized. Empty when nothing is blocked. */
  readonly blockers: readonly string[];
  readonly evidence: {
    readonly platform: string;
    readonly euid: number | null;
    readonly capNetAdmin: boolean | null;
    readonly ipBinary: boolean;
    readonly resolvectl: boolean;
    readonly dbusSystemBus: boolean;
    readonly resolvedRuntime: boolean;
    readonly irpServiceUser: boolean;
    readonly polkitDnsAuthorization: boolean;
  };
}

export const readEffectiveCapabilities = (statusText: string): bigint | undefined => {
  const match = /^CapEff:\s*([0-9a-fA-F]+)\s*$/m.exec(statusText);
  return match?.[1] ? BigInt(`0x${match[1]}`) : undefined;
};

/** True when an executable called `name` is on PATH. Looks only; never runs anything. */
export const onPath = (name: string, pathVariable: string = process.env.PATH ?? ''): boolean =>
  pathVariable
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

const IRP_PASSWD = '/etc/passwd';
const IRP_POLKIT_RULE = '/usr/share/polkit-1/rules.d/49-irp-dns.rules';
const POLKITD_BINARIES = ['/usr/lib/polkit-1/polkitd', '/usr/libexec/polkitd'] as const;
const DBUS_SYSTEM_BUS_SOCKET = '/run/dbus/system_bus_socket';
const SYSTEMD_RESOLVED_RUNTIME_SOCKET = '/run/systemd/resolve/io.systemd.Resolve';

/** True only for an existing Unix domain socket; never creates or connects to it. */
export const isUnixSocket = (path: string): boolean => {
  try {
    return statSync(path).isSocket();
  } catch {
    return false;
  }
};

const EXPECTED_IRP_DNS_POLKIT_RULE = `// IRP daemon: permit only per-link DNS server updates for the dedicated service account.
// This does not grant route, firewall, DNS-domain, DNSSEC, DNS-over-TLS, or service-management rights.
polkit.addRule(function (action, subject) {
  if (
    subject.user === "irp" &&
    action.id === "org.freedesktop.resolve1.set-dns-servers"
  ) {
    return polkit.Result.YES;
  }
});
`;

export const hasExactIrpDnsPolkitRule = (rule: string): boolean =>
  rule.trim() === EXPECTED_IRP_DNS_POLKIT_RULE.trim();

/** Match the service account by its local passwd entry; never assume a fixed numeric UID. */
export const isAccountUid = (
  passwdText: string,
  account: string,
  uid: number | undefined,
): boolean => {
  if (uid === undefined) return false;
  return passwdText.split(/\r?\n/).some((line) => {
    const fields = line.split(':');
    return fields[0] === account && fields.length >= 4 && Number(fields[2]) === uid;
  });
};

/**
 * The rule is deliberately narrow: it permits only systemd-resolved SetLinkDNS for the irp
 * service account. Require the exact root-owned packaged file and an installed polkitd binary;
 * a missing, writable, or untrusted rule keeps DNS mutation disabled.
 */
export const probePolkitDnsAuthorization = (): boolean => {
  if (process.platform !== 'linux') return false;
  try {
    const ruleStat = lstatSync(IRP_POLKIT_RULE);
    if (!ruleStat.isFile() || ruleStat.uid !== 0 || (ruleStat.mode & 0o022) !== 0) return false;
    const rule = readFileSync(IRP_POLKIT_RULE, 'utf8');
    if (!hasExactIrpDnsPolkitRule(rule)) return false;
    return POLKITD_BINARIES.some((binary) => {
      try {
        accessSync(binary, constants.X_OK);
        return true;
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
};

export const probeHostFacts = (): HostFacts => {
  let effectiveCapabilities: bigint | undefined;
  let isIrpServiceUser = false;
  if (process.platform === 'linux') {
    try {
      effectiveCapabilities = readEffectiveCapabilities(readFileSync('/proc/self/status', 'utf8'));
    } catch {
      effectiveCapabilities = undefined;
    }
    try {
      const euid = typeof process.geteuid === 'function' ? process.geteuid() : undefined;
      isIrpServiceUser = isAccountUid(readFileSync(IRP_PASSWD, 'utf8'), 'irp', euid);
    } catch {
      isIrpServiceUser = false;
    }
  }
  return {
    platform: process.platform,
    euid: typeof process.geteuid === 'function' ? process.geteuid() : undefined,
    effectiveCapabilities,
    hasIp: process.platform === 'linux' && onPath('ip'),
    hasResolvectl: process.platform === 'linux' && onPath('resolvectl'),
    hasDbusSystemBus: process.platform === 'linux' && isUnixSocket(DBUS_SYSTEM_BUS_SOCKET),
    hasResolvedRuntime:
      process.platform === 'linux' && isUnixSocket(SYSTEMD_RESOLVED_RUNTIME_SOCKET),
    isIrpServiceUser,
    hasPolkitDnsAuthorization: probePolkitDnsAuthorization(),
  };
};

const SAFE_ACTIONS: readonly ActionIntent[] = [
  'health_reprobe',
  'noop',
  'degraded_mode',
  'recovery',
  'rollback',
];

export const authorizeHost = (
  request: DaemonModeResolution,
  facts: HostFacts,
): HostAuthorization => {
  const blockers: string[] = [];
  const capNetAdmin =
    facts.effectiveCapabilities === undefined
      ? null
      : (facts.effectiveCapabilities & (1n << CAP_NET_ADMIN)) !== 0n;
  const evidence = {
    platform: facts.platform,
    euid: facts.euid ?? null,
    capNetAdmin,
    ipBinary: facts.hasIp,
    resolvectl: facts.hasResolvectl,
    dbusSystemBus: facts.hasDbusSystemBus,
    resolvedRuntime: facts.hasResolvedRuntime,
    irpServiceUser: facts.isIrpServiceUser,
    polkitDnsAuthorization: facts.hasPolkitDnsAuthorization,
  };

  const capabilities = ['network.observe'];
  const actions: ActionIntent[] = [...SAFE_ACTIONS];

  if (request.mode === 'live') {
    if (facts.platform !== 'linux')
      blockers.push(`live mutation is only implemented for Linux, not ${facts.platform}`);
    if (capNetAdmin === null)
      blockers.push('cannot read /proc/self/status, so CAP_NET_ADMIN cannot be confirmed');
    else if (!capNetAdmin)
      blockers.push('process lacks CAP_NET_ADMIN (route changes would be refused by the kernel)');
    if (!facts.hasIp) blockers.push('the `ip` (iproute2) binary is not available');

    const routingAllowed = facts.platform === 'linux' && capNetAdmin === true && facts.hasIp;
    if (routingAllowed) {
      // Tunnel establishment and capacity route installation need the same kernel
      // privilege (CAP_NET_ADMIN + iproute2) as plain route writes. Granting the
      // capability is not configuring a tunnel: execution still fails closed without a
      // configured WireGuard plane, an authorized gateway with fresh evidence and an
      // issued entitlement.
      capabilities.push('route.write', 'connectivity.failover', 'tunnel.write', 'network.route');
      actions.push('route_change', 'connectivity_failover', 'gateway_revert', 'tunnel_switch');
    }

    // systemd-resolved authorizes SetLinkDNS over D-Bus through Polkit, not CAP_NET_ADMIN.
    // Root remains valid; the dedicated service account is granted only by IRP's exact rule.
    const dnsIdentityAllowed =
      facts.euid === 0 || (facts.isIrpServiceUser && facts.hasPolkitDnsAuthorization);
    if (
      routingAllowed &&
      facts.hasResolvectl &&
      facts.hasDbusSystemBus &&
      facts.hasResolvedRuntime &&
      dnsIdentityAllowed
    ) {
      capabilities.push('dns.write');
      actions.push('dns_switch');
    } else if (routingAllowed) {
      blockers.push(
        !facts.hasResolvectl
          ? 'dns.write not granted: `resolvectl` (systemd-resolved) is not available'
          : !facts.hasDbusSystemBus
            ? 'dns.write not granted: the system D-Bus socket is not available'
            : !facts.hasResolvedRuntime
              ? 'dns.write not granted: systemd-resolved is not running (runtime socket unavailable)'
              : !facts.isIrpServiceUser && facts.euid !== 0
                ? 'dns.write not granted: only root or the dedicated irp service account may change DNS'
                : 'dns.write not granted: the root-owned IRP Polkit rule and polkitd are required',
      );
    }
  }

  const liveActive = request.mode === 'live' && capabilities.includes('route.write');
  const effectiveMode: DaemonModeResolution['mode'] =
    request.mode === 'live' && !liveActive ? 'safe' : request.mode;
  return {
    requestedMode: request.mode,
    effectiveMode,
    liveActive,
    trust: { principal: 'irp-daemon', capabilities, allowedActions: actions },
    blockers,
    evidence,
  };
};

export interface AdapterAuthorization {
  readonly adapterId: string;
  readonly subsystem: string;
  /** What the adapter's own descriptor claims. A claim, not evidence. */
  readonly declaresLive: boolean;
  /** What this daemon will actually let it do right now. */
  readonly effective: 'live-authorized' | 'host-blocked' | 'safe-only';
  readonly missingHostCapabilities: readonly string[];
}

const isPrivileged = (capability: string): boolean =>
  capability !== 'network.observe' && !capability.endsWith('.read');

/**
 * An adapter declaring `supportsLive` is not operational by itself: live is only effective when the
 * daemon's host authorization is live-active and covers every privileged capability it needs.
 */
export const classifyAdapters = (
  adapters: readonly {
    adapterId: string;
    subsystem: string;
    capabilities: readonly string[];
    supportsLive: boolean;
  }[],
  authorization: HostAuthorization,
): readonly AdapterAuthorization[] =>
  adapters.map((adapter) => {
    const granted = new Set(authorization.trust.capabilities);
    const missing = adapter.capabilities.filter((c) => isPrivileged(c) && !granted.has(c));
    const effective: AdapterAuthorization['effective'] = !adapter.supportsLive
      ? 'safe-only'
      : authorization.liveActive && missing.length === 0
        ? 'live-authorized'
        : 'host-blocked';
    return {
      adapterId: adapter.adapterId,
      subsystem: adapter.subsystem,
      declaresLive: adapter.supportsLive,
      effective,
      missingHostCapabilities: adapter.supportsLive ? missing : [],
    };
  });
