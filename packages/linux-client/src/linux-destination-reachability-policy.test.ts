import { describe, expect, it, vi } from 'vitest';
import type { RoutingPolicyContext } from '@irp/routing';
import type { HttpsProbeResult } from './linux-https-destination-probe.js';
import {
  LinuxDestinationReachabilityPolicyProvider,
  type LinuxDestinationPathProbe,
} from './linux-destination-reachability-policy.js';

function context(
  overrides: {
    destination?: Partial<RoutingPolicyContext['destination']>;
    interfaceName?: string;
  } = {},
): RoutingPolicyContext {
  const destination = {
    kind: 'hostname' as const,
    value: 'www.example.test',
    port: 443,
    ...overrides.destination,
  };
  const route = {
    id: 'route-1',
    interfaceName: overrides.interfaceName ?? 'wlan0',
  };
  const path = { id: 'path-1', type: 'direct' as const, route };
  return { destination, route, path } as unknown as RoutingPolicyContext;
}

function probeResult(
  overrides: Partial<HttpsProbeResult> = {},
): HttpsProbeResult {
  return {
    outcome: 'ok',
    host: 'www.example.test',
    port: 443,
    ip: '203.0.113.10',
    interface: 'wlan0',
    latencyMs: 85,
    ...overrides,
  };
}

describe('LinuxDestinationReachabilityPolicyProvider', () => {
  it('rewards an HTTPS destination verified from the candidate interface', async () => {
    const probe = vi.fn<LinuxDestinationPathProbe>(async () => probeResult());
    const provider = new LinuxDestinationReachabilityPolicyProvider({ probe });
    const decision = await provider.evaluate(context());

    expect(probe).toHaveBeenCalledWith('www.example.test', 443, 'wlan0');
    expect(decision).toMatchObject({ allowed: true, scoreAdjustment: 12 });
  });

  it(
    'strongly penalizes a concrete connection failure without rejecting the candidate outright',
    async () => {
      const probe = vi.fn<LinuxDestinationPathProbe>(async () =>
        probeResult({ outcome: 'error', code: 'CONNECTION_FAILED' }),
      );
      const provider = new LinuxDestinationReachabilityPolicyProvider({ probe });
      const decision = await provider.evaluate(context());

      expect(decision).toMatchObject({ allowed: true, scoreAdjustment: -60 });
    },
  );

  it('keeps DNS, TLS, HTTP and probe availability failures neutral', async () => {
    const probe = vi.fn<LinuxDestinationPathProbe>(async () =>
      probeResult({ outcome: 'unavailable', code: 'DNS_FAILURE' }),
    );
    const provider = new LinuxDestinationReachabilityPolicyProvider({ probe });
    const decision = await provider.evaluate(context());

    expect(decision).toEqual({ allowed: true });
  });

  it('does not probe destinations that cannot be safely bound to an interface', async () => {
    const probe = vi.fn<LinuxDestinationPathProbe>(async () => probeResult());
    const provider = new LinuxDestinationReachabilityPolicyProvider({ probe });

    await provider.evaluate(context({ interfaceName: '   ' }));
    await provider.evaluate(context({ destination: { kind: 'cidr', value: '203.0.113.0/24' } }));

    expect(probe).not.toHaveBeenCalled();
  });

  it('coalesces concurrent probes and caches by destination, port and interface', async () => {
    let resolveProbe!: (value: HttpsProbeResult) => void;
    const pendingResult = new Promise<HttpsProbeResult>((resolve) => {
      resolveProbe = resolve;
    });
    const probe = vi.fn<LinuxDestinationPathProbe>(() => pendingResult);
    const provider = new LinuxDestinationReachabilityPolicyProvider({ probe });
    const first = provider.evaluate(context());
    const second = provider.evaluate(context());
    expect(probe).toHaveBeenCalledTimes(1);
    resolveProbe(probeResult());

    await expect(Promise.all([first, second])).resolves.toEqual([
      {
        allowed: true,
        scoreAdjustment: 12,
        reason: 'HTTPS destination reachability verified on wlan0',
      },
      {
        allowed: true,
        scoreAdjustment: 12,
        reason: 'HTTPS destination reachability verified on wlan0',
      },
    ]);
    await provider.evaluate(context());
    await provider.evaluate(context({ interfaceName: 'eth0' }));
    await provider.evaluate(context({ destination: { port: 8443 } }));
    expect(probe).toHaveBeenCalledTimes(3);
    expect(provider.getCacheSize()).toBe(3);
  });

  it('expires stale evidence and evicts the least-recently-used entry when full', async () => {
    let now = 1_000;
    const probe = vi.fn<LinuxDestinationPathProbe>(async () => probeResult());
    const provider = new LinuxDestinationReachabilityPolicyProvider({
      probe,
      now: () => now,
      cacheTtlMs: 500,
      maxCacheEntries: 2,
    });

    await provider.evaluate(context());
    await provider.evaluate(context({ interfaceName: 'eth0' }));
    await provider.evaluate(context());
    await provider.evaluate(context({ interfaceName: 'lo0' }));
    expect(provider.getCacheSize()).toBe(2);
    await provider.evaluate(context());
    expect(probe).toHaveBeenCalledTimes(3);

    // eth0 was least recently used and should have been evicted by lo0.
    await provider.evaluate(context({ interfaceName: 'eth0' }));
    expect(probe).toHaveBeenCalledTimes(4);

    now += 501;
    await provider.evaluate(context({ interfaceName: 'eth0' }));
    expect(probe).toHaveBeenCalledTimes(5);
  });

  it('keeps unexpected probe exceptions neutral', async () => {
    const probe = vi.fn<LinuxDestinationPathProbe>(async () => {
      throw new Error('curl is unavailable');
    });
    const provider = new LinuxDestinationReachabilityPolicyProvider({ probe });
    await expect(provider.evaluate(context())).resolves.toEqual({ allowed: true });
  });
});
