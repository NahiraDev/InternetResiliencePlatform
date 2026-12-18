/**
 * Read-only Linux host detection for Direct Mode preflight.
 *
 * This lives in the Linux domain owner package (not the CLI) because the architecture
 * guard forbids `ip`/`resolvectl` process invocation from interface layers: host
 * inspection is a Linux-client capability, like the route executor and connectivity
 * providers. Everything here is strictly read-only — link/address/route queries,
 * `resolvectl dns` reads, `systemctl is-active` checks. Nothing mutates host state.
 */

export type HostDetectExec = (
  file: string,
  args: readonly string[],
) => Promise<{ stdout: string; stderr?: string }>;

export interface DetectedInterface {
  readonly name: string;
  readonly operstate: string;
  readonly ipv4: readonly string[];
  readonly ipv6: readonly string[];
}

export interface DetectedDefaultRoute {
  readonly dev: string;
  readonly gateway?: string;
  readonly metric?: number;
}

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

/** `ip -j addr` output → addresses of one family per interface name. */
export const parseIpAddrs = (
  json: string,
  family: 'inet' | 'inet6' = 'inet',
): Map<string, string[]> => {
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
    const list: string[] = map.get(name) ?? [];
    const addrs = entry['addr_info'];
    if (Array.isArray(addrs)) {
      for (const addr of addrs as Record<string, unknown>[]) {
        if (addr['family'] === family && typeof addr['local'] === 'string')
          list.push(addr['local']);
      }
    }
    if (list.length > 0 || !map.has(name)) map.set(name, list);
  }
  return map;
};

/** `ip -j route show default` output → default routes, lowest metric first. */
export const parseDefaultRoutes = (json: string): DetectedDefaultRoute[] => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: DetectedDefaultRoute[] = [];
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

export interface HostDetection {
  readonly ipAvailable: boolean;
  readonly interfaces: readonly DetectedInterface[];
  readonly defaultRoutes: readonly DetectedDefaultRoute[];
  readonly defaultRoutesIPv6: readonly DetectedDefaultRoute[];
  readonly routeManagers: { readonly networkManager: boolean; readonly systemdNetworkd: boolean };
  readonly dnsByLink: Readonly<Record<string, readonly string[]>>;
}

/** Read-only network detection via the host's own tools. Runs no mutating command. */
export const detectHostNetwork = async (exec: HostDetectExec): Promise<HostDetection> => {
  const tryExec = async (file: string, args: readonly string[]): Promise<string | undefined> => {
    try {
      return (await exec(file, args)).stdout;
    } catch {
      return undefined;
    }
  };
  const linkJson = await tryExec('ip', ['-j', 'link']);
  const addrJson = (await tryExec('ip', ['-j', 'addr'])) ?? '[]';
  const ipv4 = parseIpAddrs(addrJson, 'inet');
  const ipv6 = parseIpAddrs(addrJson, 'inet6');
  const interfaces: DetectedInterface[] = parseIpLinks(linkJson ?? '[]').map((link) => ({
    name: link.name,
    operstate: link.operstate,
    ipv4: ipv4.get(link.name) ?? [],
    ipv6: ipv6.get(link.name) ?? [],
  }));
  const dnsByLink: Record<string, readonly string[]> = {};
  for (const iface of interfaces) {
    if (iface.operstate !== 'UP') continue;
    const out = await tryExec('resolvectl', ['dns', iface.name]);
    if (out !== undefined) dnsByLink[iface.name] = parseResolvectlDns(out);
  }
  const isActive = async (unit: string): Promise<boolean> =>
    (await tryExec('systemctl', ['is-active', unit]))?.trim() === 'active';
  return {
    ipAvailable: linkJson !== undefined,
    interfaces,
    defaultRoutes: parseDefaultRoutes(
      (await tryExec('ip', ['-j', 'route', 'show', 'default'])) ?? '[]',
    ),
    defaultRoutesIPv6: parseDefaultRoutes(
      (await tryExec('ip', ['-j', '-6', 'route', 'show', 'default'])) ?? '[]',
    ),
    routeManagers: {
      networkManager: await isActive('NetworkManager.service'),
      systemdNetworkd: await isActive('systemd-networkd.service'),
    },
    dnsByLink,
  };
};
