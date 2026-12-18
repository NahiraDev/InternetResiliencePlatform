/**
 * Real cumulative byte counters of a tunnel interface, read from the kernel (`ip -s -j link`).
 *
 * `rx` is what the interface received (bytes in) and `tx` what it sent (bytes out). Values are
 * the kernel's own 64-bit counters; nothing is estimated, and any unreadable or malformed answer
 * is an error rather than a zero. The counters belong to the interface, so they restart when the
 * interface is recreated; the usage accounting treats that as a reset, not as usage.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { GatewayInterfaceCounterReader, UsageCounterSnapshot } from '@irp/resilience-runtime';

const execFileAsync = promisify(execFile);
const INTERFACE_NAME_PATTERN = /^[A-Za-z0-9_.-]{1,15}$/;
const COMMAND_TIMEOUT_MS = 5_000;

export type LinuxLinkStatisticsRunner = (interfaceName: string, netns?: string) => Promise<string>;

const runIp: LinuxLinkStatisticsRunner = async (interfaceName, netns) =>
  (
    await execFileAsync(
      'ip',
      [...(netns ? ['-n', netns] : []), '-s', '-j', 'link', 'show', 'dev', interfaceName],
      { timeout: COMMAND_TIMEOUT_MS, maxBuffer: 256 * 1024 },
    )
  ).stdout;

export function createLinuxInterfaceCounterReader(
  netns?: string,
  options: { run?: LinuxLinkStatisticsRunner; now?: () => Date } = {},
): GatewayInterfaceCounterReader {
  const run = options.run ?? runIp;
  const now = options.now ?? (() => new Date());
  return {
    async read(interfaceName: string): Promise<UsageCounterSnapshot> {
      if (!INTERFACE_NAME_PATTERN.test(interfaceName))
        throw new Error(`invalid interface name for byte counters: ${JSON.stringify(interfaceName)}`);
      const stdout = await run(interfaceName, netns);
      const measuredAt = now().toISOString();
      let parsed: unknown;
      try {
        parsed = JSON.parse(stdout);
      } catch {
        throw new Error(`interface ${interfaceName}: the kernel link statistics are not valid JSON`);
      }
      const link = Array.isArray(parsed) ? (parsed[0] as Record<string, unknown> | undefined) : undefined;
      const stats = link?.stats64 as { rx?: { bytes?: unknown }; tx?: { bytes?: unknown } } | undefined;
      const bytesIn = stats?.rx?.bytes;
      const bytesOut = stats?.tx?.bytes;
      if (link?.ifname !== interfaceName)
        throw new Error(`interface ${interfaceName}: the kernel answered for a different interface`);
      if (!Number.isSafeInteger(bytesIn) || !Number.isSafeInteger(bytesOut))
        throw new Error(`interface ${interfaceName}: the kernel reported no usable byte counters`);
      return { bytesIn: bytesIn as number, bytesOut: bytesOut as number, measuredAt, source: 'tunnel-counter' };
    },
  };
}
