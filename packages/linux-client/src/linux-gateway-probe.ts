/**
 * Read-only Linux observations used by gateway selection.
 */
import { execFile } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { promisify } from 'node:util';
import type { ConnectivityManager } from '@irp/connectivity';
import type {
  GatewayEndpoint,
  GatewayHealthProbe,
  GatewayHealthSample,
} from '@irp/gateway-registry';
import type { GatewayUnderlay } from '@irp/resilience-runtime';

const execFileAsync = promisify(execFile);
const COMMAND_TIMEOUT_MS = 3_000;

const ip = async (args: readonly string[], netns?: string): Promise<string> =>
  (
    await execFileAsync('ip', [...(netns ? ['-n', netns] : []), ...args], {
      timeout: COMMAND_TIMEOUT_MS,
      maxBuffer: 256 * 1024,
    })
  ).stdout;

interface IpRoute {
  readonly dst?: string;
  readonly gateway?: string;
  readonly dev?: string;
  readonly metric?: number;
  readonly flags?: readonly string[];
}

const prefixLength = (dst = 'default'): number =>
  dst === 'default' ? 0 : Number(dst.split('/')[1] ?? (dst.includes(':') ? 128 : 32));

/**
 * The paths each connectivity source has to a tunnel endpoint, read from the main routing table.
 *
 * `ip route get ... oif` is deliberately not used: it answers even for an interface that has no
 * route to the address.
 */
export function createLinuxGatewayUnderlay(
  connectivity: ConnectivityManager,
  netns?: string,
): GatewayUnderlay {
  const show = async (family: 'ipv4' | 'ipv6', args: readonly string[]) =>
    JSON.parse(
      await ip(
        [
          '-j',
          '-f',
          family === 'ipv6' ? 'inet6' : 'inet',
          'route',
          'show',
          'table',
          'main',
          ...args,
        ],
        netns,
      ),
    ) as IpRoute[];
  const familyOf = (address: string) => (isIP(address) === 6 ? 'ipv6' : 'ipv4');
  return {
    async path(sourceId, host) {
      const interfaceName = connectivity
        .getAvailableSources()
        .find((source) => source.sourceId === sourceId)?.interfaceName;
      if (!interfaceName) return undefined;
      const literal = isIP(host) !== 0;
      const address = literal ? host : (await lookup(host)).address;
      const family = familyOf(address);
      const [best] = (await show(family, ['match', address, 'dev', interfaceName]))
        .filter((route) => !route.flags?.some((flag) => flag === 'linkdown' || flag === 'dead'))
        .sort(
          (a, b) => prefixLength(b.dst) - prefixLength(a.dst) || (a.metric ?? 0) - (b.metric ?? 0),
        );
      if (!best) return undefined;
      return {
        interfaceName,
        address,
        family,
        // A host name may resolve differently for the tunnel, so no route is pinned for one.
        ...(best.gateway && literal ? { nextHop: best.gateway } : {}),
        metric: best.metric ?? 0,
      };
    },
    async routeInterface(address) {
      const [route] = JSON.parse(await ip(['-j', 'route', 'get', address], netns)) as IpRoute[];
      return route?.dev;
    },
    async hostRouteInterface(address) {
      const family = familyOf(address);
      const [route] = await show(family, ['exact', `${address}/${family === 'ipv6' ? 128 : 32}`]);
      return route?.dev;
    },
  };
}

/** One bound ICMP measurement of a gateway endpoint. */
export interface LinuxPingProbeResult {
  readonly transmitted: number;
  readonly received: number;
  readonly lossPercent: number;
  readonly avgLatencyMs?: number;
}

export interface LinuxPingRequest {
  readonly host: string;
  readonly interfaceName?: string;
  readonly netns?: string;
  readonly count: number;
  readonly timeoutSeconds: number;
}

/** Runs one ping and returns its stdout. Rejects with `code: 'ENOENT'` when ping is absent. */
export type LinuxPingRunner = (request: LinuxPingRequest) => Promise<string>;

const PING_COUNT = 3;
const PING_TIMEOUT_SECONDS = 1;

const defaultPingRunner: LinuxPingRunner = async (request) => {
  const pingArgs = ['-c', String(request.count), '-W', String(request.timeoutSeconds)];
  if (request.interfaceName) pingArgs.push('-I', request.interfaceName);
  pingArgs.push(request.host);
  const [file, args] = request.netns
    ? (['ip', ['-n', request.netns, 'exec', 'ping', ...pingArgs]] as const)
    : (['ping', pingArgs] as const);
  try {
    const { stdout } = await execFileAsync(file, [...args], {
      timeout: (request.count * request.timeoutSeconds + 2) * 1000,
      maxBuffer: 256 * 1024,
    });
    return stdout;
  } catch (error) {
    // ping exits non-zero when all packets are lost but still prints statistics;
    // anything else (missing binary, exec failure) propagates to the caller.
    const stdout = (error as { stdout?: unknown })?.stdout;
    const code = (error as { code?: unknown })?.code;
    if (code !== 'ENOENT' && typeof stdout === 'string' && stdout) return stdout;
    throw error;
  }
};

/** Parses iputils ping statistics. Returns undefined when nothing measurable was printed. */
export function parsePingOutput(stdout: string): LinuxPingProbeResult | undefined {
  const transmitted = /(\d+) packets transmitted/.exec(stdout)?.[1];
  const received =
    /(\d+) (?:packets )?received/.exec(stdout)?.[1] ?? /(\d+) received/.exec(stdout)?.[1];
  const loss = /(\d+(?:\.\d+)?)% packet loss/.exec(stdout)?.[1];
  if (transmitted === undefined || received === undefined) return undefined;
  const sent = Number(transmitted);
  const got = Number(received);
  const avgSummary = /=\s*[\d.]+\/([\d.]+)\/[\d.]+\/[\d.]+ ms/.exec(stdout)?.[1];
  const replies = [...stdout.matchAll(/time=([\d.]+) ms/g)].map((m) => Number(m[1]));
  const avg =
    avgSummary !== undefined
      ? Number(avgSummary)
      : replies.length > 0
        ? replies.reduce((a, b) => a + b, 0) / replies.length
        : undefined;
  return {
    transmitted: sent,
    received: got,
    lossPercent: loss !== undefined ? Number(loss) : sent > 0 ? ((sent - got) / sent) * 100 : 100,
    ...(avg !== undefined && Number.isFinite(avg) ? { avgLatencyMs: avg } : {}),
  };
}

/**
 * Underlay probe for a UDP tunnel peer.
 *
 * A WireGuard peer answers nothing but a handshake, and a handshake needs an interface, which is a
 * mutation. So beforehand we can observe: (1) whether the candidate source has a route to the
 * endpoint, and (2) a bound ICMP ping to the endpoint measuring latency and loss. Both are
 * transport evidence and nothing more: the handshake and the destination are proven during
 * establishment. ICMP loss alone never excludes a gateway (its host may filter ping while the
 * UDP tunnel works) — it is recorded as scored evidence so selection can prefer measurably
 * better endpoints; when ping is unavailable the route-only result is kept.
 */
export class LinuxUnderlayGatewayProbe implements GatewayHealthProbe {
  readonly transport = 'udp' as const;

  constructor(
    private readonly underlay: GatewayUnderlay,
    private readonly netns?: string,
    /**
     * Maps an enrolled gateway id to the underlay source reaching it. Unset means
     * the gateway id is itself the source id (legacy composition).
     */
    private readonly sourceIdFor?: (gatewayId: string) => string | undefined,
    private readonly pingRunner: LinuxPingRunner = defaultPingRunner,
  ) {}

  private async ping(
    host: string,
    interfaceName: string,
  ): Promise<LinuxPingProbeResult | undefined> {
    try {
      const stdout = await this.pingRunner({
        host,
        interfaceName,
        ...(this.netns ? { netns: this.netns } : {}),
        count: PING_COUNT,
        timeoutSeconds: PING_TIMEOUT_SECONDS,
      });
      return parsePingOutput(stdout);
    } catch {
      return undefined;
    }
  }

  async probe(endpoint: GatewayEndpoint) {
    const address = isIP(endpoint.host)
      ? endpoint.host
      : await lookup(endpoint.host).then(
          (r) => r.address,
          () => undefined,
        );
    const routes = address
      ? await ip(['-j', 'route', 'get', address], this.netns).catch(() => '[]')
      : '[]';
    const device = (JSON.parse(routes) as IpRoute[])[0]?.dev;
    if (device === undefined || address === undefined) {
      return {
        reachable: false,
        applicable: true,
        evidence: 'transport' as const,
        packetLossPercent: 100,
      };
    }
    const ping = await this.ping(address, device);
    return {
      reachable: true,
      applicable: true,
      evidence: 'transport' as const,
      detail: `kernel routes the endpoint through ${device}`,
      ...(ping?.avgLatencyMs !== undefined ? { latencyMs: ping.avgLatencyMs } : {}),
      ...(ping ? { packetLossPercent: ping.lossPercent } : {}),
    };
  }

  async probeGateways(
    gateways: { id: string; endpoint: GatewayEndpoint }[],
  ): Promise<GatewayHealthSample[]> {
    return Promise.all(
      gateways.map(async ({ id, endpoint }) => {
        const path = await this.underlay
          .path(this.sourceIdFor?.(id) ?? id, endpoint.host)
          .catch(() => undefined);
        if (path === undefined) {
          return {
            gatewayId: id,
            checkedAt: new Date().toISOString(),
            reachable: false,
            applicable: true,
            evidence: 'transport' as const,
            packetLossPercent: 100,
          };
        }
        const address = isIP(endpoint.host)
          ? endpoint.host
          : await lookup(endpoint.host).then(
              (r) => r.address,
              () => path.address,
            );
        const ping = await this.ping(address, path.interfaceName);
        return {
          gatewayId: id,
          checkedAt: new Date().toISOString(),
          // A route exists, so the endpoint is a candidate; measured ICMP loss is
          // scored evidence, not exclusion (the UDP tunnel is proven at apply time).
          reachable: true,
          applicable: true,
          evidence: 'transport' as const,
          ...(ping?.avgLatencyMs !== undefined ? { latencyMs: ping.avgLatencyMs } : {}),
          ...(ping ? { packetLossPercent: ping.lossPercent } : {}),
        };
      }),
    );
  }
}

/** True only when the kernel reports that the interface does not exist. */
export const createLinuxInterfaceRemovedCheck =
  (netns?: string) =>
  async (interfaceName: string): Promise<boolean> => {
    try {
      await ip(['link', 'show', 'dev', interfaceName], netns);
      return false;
    } catch (error) {
      return /does not exist|cannot find device/i.test(
        String((error as { stderr?: string }).stderr),
      );
    }
  };

/** True when the kernel currently sends packets for the destination out of the interface. */
export const createLinuxRouteUsesInterfaceCheck =
  (netns?: string) =>
  async (destination: { readonly value: string }, interfaceName: string): Promise<boolean> => {
    const routes = JSON.parse(await ip(['-j', 'route', 'get', destination.value], netns)) as {
      dev?: string;
    }[];
    return routes[0]?.dev === interfaceName;
  };
