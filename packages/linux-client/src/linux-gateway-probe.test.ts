import { describe, expect, it, vi } from 'vitest';
import {
  LinuxUnderlayGatewayProbe,
  parseMarkedIcmpOutput,
  parsePingOutput,
  type LinuxMarkedIcmpRunner,
  type LinuxPingRunner,
} from './linux-gateway-probe.js';
import type { GatewayUnderlay } from '@irp/resilience-runtime';
import { IRP_PROBE_MARK } from '@irp/tunnel';

const underlayWithPath = (found: boolean): GatewayUnderlay =>
  ({
    path: vi.fn(async () =>
      found
        ? {
            interfaceName: 'eth0',
            address: '198.51.100.10',
            family: 'ipv4' as const,
            nextHop: '10.0.0.1',
            metric: 100,
          }
        : undefined,
    ),
    routeInterface: vi.fn(async () => 'eth0'),
    hostRouteInterface: vi.fn(async () => undefined),
  }) as unknown as GatewayUnderlay;

const pingOutput = (lines: string[]) => lines.join('\n');

describe('parsePingOutput', () => {
  it('parses transmitted/received, loss and average latency from iputils output', () => {
    const parsed = parsePingOutput(
      pingOutput([
        'PING 198.51.100.10 (198.51.100.10) 56(84) bytes of data.',
        '--- 198.51.100.10 ping statistics ---',
        '3 packets transmitted, 3 received, 0% packet loss, time 2003ms',
        'rtt min/avg/max/mdev = 12.300/15.600/20.100/2.000 ms',
      ]),
    );
    expect(parsed).toEqual({
      transmitted: 3,
      received: 3,
      lossPercent: 0,
      avgLatencyMs: 15.6,
    });
  });

  it('parses partial and total loss', () => {
    expect(
      parsePingOutput('3 packets transmitted, 2 received, 33.3333% packet loss, time 2000ms'),
    ).toMatchObject({ transmitted: 3, received: 2, lossPercent: 33.3333 });
    expect(
      parsePingOutput('3 packets transmitted, 0 received, 100% packet loss, time 2040ms'),
    ).toMatchObject({ transmitted: 3, received: 0, lossPercent: 100 });
  });

  it('returns undefined for unparseable output', () => {
    expect(parsePingOutput('ping: unknown host')).toBeUndefined();
    expect(parsePingOutput('')).toBeUndefined();
  });
});

describe('parseMarkedIcmpOutput', () => {
  it('parses the marked probe JSON line with and without latency', () => {
    expect(
      parseMarkedIcmpOutput(
        '{"transmitted":3,"received":3,"lossPercent":0.000,"avgLatencyMs":1.5}',
      ),
    ).toEqual({ transmitted: 3, received: 3, lossPercent: 0, avgLatencyMs: 1.5 });
    expect(parseMarkedIcmpOutput('{"transmitted":2,"received":0,"lossPercent":100.000}')).toEqual({
      transmitted: 2,
      received: 0,
      lossPercent: 100,
    });
  });

  it('rejects malformed or out-of-range probe output instead of inventing evidence', () => {
    // The closing-brace-before-latency shape must never parse as a measurement.
    expect(
      parseMarkedIcmpOutput(
        '{"transmitted":3,"received":3,"lossPercent":0.000},"avgLatencyMs":0.0',
      ),
    ).toBeUndefined();
    expect(parseMarkedIcmpOutput('{"transmitted":0,"received":0,"lossPercent":0}')).toBeUndefined();
    expect(parseMarkedIcmpOutput('{"transmitted":2,"received":3,"lossPercent":0}')).toBeUndefined();
    expect(
      parseMarkedIcmpOutput('{"transmitted":2,"received":1,"lossPercent":101}'),
    ).toBeUndefined();
    expect(parseMarkedIcmpOutput('not json')).toBeUndefined();
    expect(parseMarkedIcmpOutput('')).toBeUndefined();
  });
});

describe('LinuxUnderlayGatewayProbe endpoint measurement', () => {
  const endpoint = { host: '198.51.100.10', port: 51820, family: 'ipv4' as const };
  // Tests inject a fake ping runner; the marked probe must not fall through to a real raw
  // socket (which on a privileged/root test host would really ping TEST-NET).
  const noMarkedIcmp: LinuxMarkedIcmpRunner = vi.fn(async () => undefined);

  it('reports unreachable without pinging when the source has no route', async () => {
    const runner: LinuxPingRunner = vi.fn(async () => '');
    const probe = new LinuxUnderlayGatewayProbe(
      underlayWithPath(false),
      undefined,
      undefined,
      runner,
      noMarkedIcmp,
    );
    const [sample] = await probe.probeGateways([{ id: 'gw-1', endpoint }]);
    expect(sample).toMatchObject({ gatewayId: 'gw-1', reachable: false, packetLossPercent: 100 });
    expect(runner).not.toHaveBeenCalled();
  });

  it('measures latency and zero loss through the underlay interface', async () => {
    const runner: LinuxPingRunner = vi.fn(async () =>
      pingOutput([
        '3 packets transmitted, 3 received, 0% packet loss, time 2003ms',
        'rtt min/avg/max/mdev = 12.300/15.600/20.100/2.000 ms',
      ]),
    );
    const probe = new LinuxUnderlayGatewayProbe(
      underlayWithPath(true),
      undefined,
      undefined,
      runner,
      noMarkedIcmp,
    );
    const [sample] = await probe.probeGateways([{ id: 'gw-1', endpoint }]);
    expect(sample).toMatchObject({
      gatewayId: 'gw-1',
      reachable: true,
      evidence: 'transport',
      latencyMs: 15.6,
      packetLossPercent: 0,
    });
    expect(runner).toHaveBeenCalledWith(
      expect.objectContaining({ host: '198.51.100.10', interfaceName: 'eth0', count: 3 }),
    );
  });

  it('records full ICMP loss as scored evidence without excluding the gateway', async () => {
    const runner: LinuxPingRunner = vi.fn(
      async () => '3 packets transmitted, 0 received, 100% packet loss, time 2040ms',
    );
    const probe = new LinuxUnderlayGatewayProbe(
      underlayWithPath(true),
      undefined,
      undefined,
      runner,
      noMarkedIcmp,
    );
    const [sample] = await probe.probeGateways([{ id: 'gw-1', endpoint }]);
    // Route exists: still a candidate (tunnel establishment is the real proof),
    // but 100% loss scores it last against measurable peers.
    expect(sample).toMatchObject({ reachable: true, packetLossPercent: 100 });
    expect(sample?.latencyMs).toBeUndefined();
  });

  it('falls back to route-only evidence when ping is unavailable', async () => {
    const runner: LinuxPingRunner = vi.fn(async () => {
      throw Object.assign(new Error('spawn ping ENOENT'), { code: 'ENOENT' });
    });
    const probe = new LinuxUnderlayGatewayProbe(
      underlayWithPath(true),
      undefined,
      undefined,
      runner,
      noMarkedIcmp,
    );
    const [sample] = await probe.probeGateways([{ id: 'gw-1', endpoint }]);
    expect(sample).toMatchObject({ reachable: true, evidence: 'transport' });
    expect(sample?.latencyMs).toBeUndefined();
    expect(sample?.packetLossPercent).toBeUndefined();
  });

  it('resolves enrolled gateway ids to their underlay source for the route check', async () => {
    const underlay = underlayWithPath(true);
    const runner: LinuxPingRunner = vi.fn(
      async () => '3 packets transmitted, 3 received, 0% packet loss, time 2003ms',
    );
    const probe = new LinuxUnderlayGatewayProbe(
      underlay,
      undefined,
      (gatewayId) => (gatewayId === 'gw-enrolled' ? 'linux-host:eth0' : undefined),
      runner,
      noMarkedIcmp,
    );
    const [sample] = await probe.probeGateways([{ id: 'gw-enrolled', endpoint }]);
    expect(underlay.path).toHaveBeenCalledWith('linux-host:eth0', '198.51.100.10');
    expect(sample?.gatewayId).toBe('gw-enrolled');
    expect(sample?.packetLossPercent).toBe(0);
  });

  it('prefers the marked probe so the measurement survives an active kill switch', async () => {
    const runner: LinuxPingRunner = vi.fn(async () => '');
    const marked: LinuxMarkedIcmpRunner = vi.fn(async () => ({
      transmitted: 3,
      received: 3,
      lossPercent: 0,
      avgLatencyMs: 8.5,
    }));
    const probe = new LinuxUnderlayGatewayProbe(
      underlayWithPath(true),
      undefined,
      undefined,
      runner,
      marked,
    );
    const [sample] = await probe.probeGateways([{ id: 'gw-1', endpoint }]);
    expect(marked).toHaveBeenCalledWith(
      expect.objectContaining({
        host: '198.51.100.10',
        interfaceName: 'eth0',
        mark: IRP_PROBE_MARK,
        count: 3,
      }),
    );
    expect(runner).not.toHaveBeenCalled();
    expect(sample).toMatchObject({
      gatewayId: 'gw-1',
      reachable: true,
      latencyMs: 8.5,
      packetLossPercent: 0,
    });
  });
});
