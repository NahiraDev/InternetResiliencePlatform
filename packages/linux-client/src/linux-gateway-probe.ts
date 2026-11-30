/**
 * Read-only Linux observations used by gateway selection.
 */
import { execFile } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { promisify } from 'node:util';
import type { ConnectivityManager } from '@irp/connectivity';
import type { GatewayEndpoint, GatewayHealthProbe, GatewayHealthSample } from '@irp/gateway-registry';

const execFileAsync = promisify(execFile);
const COMMAND_TIMEOUT_MS = 3_000;

const ip = async (args: readonly string[], netns?: string): Promise<string> =>
  (
    await execFileAsync('ip', [...(netns ? ['-n', netns] : []), ...args], {
      timeout: COMMAND_TIMEOUT_MS,
      maxBuffer: 256 * 1024,
    })
  ).stdout;

/**
 * Underlay probe for a UDP tunnel peer.
 *
 * A WireGuard peer answers nothing but a handshake, and a handshake needs an interface, which is a
 * mutation. So the only thing that can be observed beforehand is whether the kernel would send
 * packets for the endpoint out of the candidate source's interface. That is transport evidence
 * and nothing more: the handshake and the destination are proven during establishment.
 */
export class LinuxUnderlayGatewayProbe implements GatewayHealthProbe {
  readonly transport = 'udp' as const;

  constructor(
    private readonly connectivity: ConnectivityManager,
    private readonly netns?: string,
  ) {}

  private async routeInterface(host: string): Promise<string | undefined> {
    const address = isIP(host) ? host : (await lookup(host)).address;
    const routes = JSON.parse(await ip(['-j', 'route', 'get', address], this.netns)) as {
      dev?: string;
    }[];
    return routes[0]?.dev;
  }

  async probe(endpoint: GatewayEndpoint) {
    const device = await this.routeInterface(endpoint.host).catch(() => undefined);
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
    const sources = this.connectivity.getAvailableSources();
    return Promise.all(
      gateways.map(async ({ id, endpoint }) => {
        const wanted = sources.find((source) => source.sourceId === id)?.interfaceName;
        const device = await this.routeInterface(endpoint.host).catch(() => undefined);
        return {
          gatewayId: id,
          checkedAt: new Date().toISOString(),
          reachable: wanted !== undefined && device === wanted,
          applicable: true,
          evidence: 'transport' as const,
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
      return /does not exist|cannot find device/i.test(String((error as { stderr?: string }).stderr));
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
