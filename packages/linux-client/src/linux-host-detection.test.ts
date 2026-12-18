import { describe, expect, it } from 'vitest';
import {
  detectHostNetwork,
  parseDefaultRoutes,
  parseIpLinks,
  parseResolvectlDns,
} from './linux-host-detection.js';

const linkJson = (entries: unknown[]) => JSON.stringify(entries);

describe('host detection parsers', () => {
  it('keeps only physical interfaces from ip -j link', () => {
    expect(
      parseIpLinks(
        linkJson([
          { ifname: 'lo', flags: ['LOOPBACK'], operstate: 'UNKNOWN' },
          { ifname: 'enp0s3', flags: ['BROADCAST'], operstate: 'UP' },
          {
            ifname: 'veth123',
            flags: ['BROADCAST'],
            operstate: 'UP',
            linkinfo: { info_kind: 'veth' },
          },
          {
            ifname: 'wg0',
            flags: ['POINTOPOINT'],
            operstate: 'UP',
            linkinfo: { info_kind: 'wireguard' },
          },
        ]),
      ),
    ).toEqual([{ name: 'enp0s3', operstate: 'UP' }]);
  });

  it('sorts default routes by metric and parses resolvectl dns', () => {
    expect(
      parseDefaultRoutes(
        JSON.stringify([
          { dst: 'default', dev: 'wlan0', gateway: '192.168.2.1', metric: 600 },
          { dst: 'default', dev: 'eth0', gateway: '192.168.1.1', metric: 100 },
          { dst: '10.0.0.0/8', dev: 'eth0' },
        ]),
      ).map((r) => r.dev),
    ).toEqual(['eth0', 'wlan0']);
    expect(parseResolvectlDns('Link 2 (eth0): 1.1.1.1 8.8.8.8')).toEqual(['1.1.1.1', '8.8.8.8']);
  });

  it('detectHostNetwork is read-only and shapes interfaces/routes/dns/managers', async () => {
    const calls: string[][] = [];
    const exec = async (file: string, args: readonly string[]) => {
      calls.push([file, ...args]);
      const key = `${file} ${args.join(' ')}`;
      if (key === 'ip -j link')
        return {
          stdout: linkJson([
            { ifname: 'eth0', flags: ['BROADCAST'], operstate: 'UP' },
            { ifname: 'wlan0', flags: ['BROADCAST'], operstate: 'DOWN' },
          ]),
        };
      if (key === 'ip -j addr')
        return {
          stdout: JSON.stringify([
            {
              ifname: 'eth0',
              addr_info: [
                { family: 'inet', local: '192.168.1.10' },
                { family: 'inet6', local: '2001:db8::10' },
                { family: 'inet6', local: 'fe80::1' },
              ],
            },
          ]),
        };
      if (key === 'ip -j route show default')
        return {
          stdout: JSON.stringify([
            { dst: 'default', dev: 'eth0', gateway: '192.168.1.1', metric: 100 },
          ]),
        };
      if (key === 'ip -j -6 route show default')
        return {
          stdout: JSON.stringify([
            { dst: 'default', dev: 'eth0', gateway: 'fe80::1', metric: 1024 },
          ]),
        };
      if (key.startsWith('resolvectl dns ')) return { stdout: 'Link 2 (eth0): 192.168.1.1' };
      if (key === 'systemctl is-active NetworkManager.service') throw new Error('inactive');
      if (key === 'systemctl is-active systemd-networkd.service') return { stdout: 'active\n' };
      throw new Error(`unexpected: ${key}`);
    };
    const detection = await detectHostNetwork(exec);
    expect(detection.ipAvailable).toBe(true);
    expect(detection.interfaces).toEqual([
      {
        name: 'eth0',
        operstate: 'UP',
        ipv4: ['192.168.1.10'],
        ipv6: ['2001:db8::10', 'fe80::1'],
      },
      { name: 'wlan0', operstate: 'DOWN', ipv4: [], ipv6: [] },
    ]);
    expect(detection.defaultRoutes).toEqual([{ dev: 'eth0', gateway: '192.168.1.1', metric: 100 }]);
    expect(detection.defaultRoutesIPv6).toEqual([
      { dev: 'eth0', gateway: 'fe80::1', metric: 1024 },
    ]);
    expect(detection.dnsByLink['eth0']).toEqual(['192.168.1.1']);
    expect(detection.routeManagers).toEqual({ networkManager: false, systemdNetworkd: true });
    // No mutating verbs anywhere.
    expect(calls.flat().join(' ')).not.toMatch(/\b(add|replace|del|set|flush)\b/);
  });
});
