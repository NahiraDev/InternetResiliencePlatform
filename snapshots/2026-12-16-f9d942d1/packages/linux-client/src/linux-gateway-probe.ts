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

/**
 * Underlay probe for a UDP tunnel peer.
 *
 * A WireGuard peer answers nothing but a handshake, and a handshake needs an interface, which is a
 * mutation. So the only thing that can be observed beforehand is whether the candidate source has a
 * route to the endpoint. That is transport evidence and nothing more: the handshake and the
 * destination are proven during establishment.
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
  ) {}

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
    return {
      reachable: device !== undefined,
      applicable: true,
      evidence: 'transport' as const,
      ...(device ? { detail: `kernel routes the endpoint through ${device}` } : {}),
    };
  }

  async probeGateways(
    gateways: { id: string; endpoint: GatewayEndpoint }[],
  ): Promise<GatewayHealthSample[]> {
    return Promise.all(
      gateways.map(async ({ id, endpoint }) => ({
        gatewayId: id,
        checkedAt: new Date().toISOString(),
        reachable:
          (await this.underlay
            .path(this.sourceIdFor?.(id) ?? id, endpoint.host)
            .catch(() => undefined)) !== undefined,
        applicable: true,
        evidence: 'transport' as const,
      })),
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
