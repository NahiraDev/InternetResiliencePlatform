/**
 * Wiring tests proving the production Linux runtime constructs a real
 * ResilienceRuntime with a KernelRuntime, production routing contract, real
 * route discovery provider, connectivity manager with Starlink, and a
 * CanonicalNetworkRuntimeAdapter with supportsLive: true.
 *
 * These tests do NOT mutate host networking. They prove the wiring is real,
 * not simulated.
 */

import { describe, expect, it, vi } from 'vitest';
import { parseDestination } from '@irp/routing';
import { authorizeLinuxHost, CAP_NET_ADMIN } from './linux-host-authorization.js';
import type { KillSwitch } from '@irp/tunnel';
import {
  LinuxProductionRuntime,
  LinuxClientServer,
  LinuxSystem,
  type LinuxSystemAdapter,
  type LinuxRuntime,
  type NetworkSnapshot,
} from './index.js';

class StubLinuxSystem implements LinuxSystemAdapter {
  policy = { autonomousMode: false };

  async snapshot(): Promise<NetworkSnapshot> {
    return {
      interfaces: 'eth0 UP 192.0.2.10/24',
      routes: 'default via 192.0.2.1 dev eth0',
      dns: 'Global DNS Servers: 1.1.1.1',
      capturedAt: '2026-10-07T00:00:00.000Z',
    };
  }

  async setAutonomousMode(enabled: boolean): Promise<void> {
    this.policy = { autonomousMode: enabled };
  }

  getPolicy() {
    return { ...this.policy };
  }
}

describe('LinuxProductionRuntime wiring', () => {
  it('constructs a real KernelRuntime with the production routing contract', () => {
    const runtime = new LinuxProductionRuntime(new StubLinuxSystem(), {
      enableLiveRouteMutation: true,
    });

    expect(runtime.controlPlane.kernel).toBeDefined();
    expect(runtime.controlPlane.kernel.state).toBe('created');
  });

  it('constructs a RoutingEngine with a real Linux route discovery provider', () => {
    const runtime = new LinuxProductionRuntime(new StubLinuxSystem(), {
      enableLiveRouteMutation: true,
    });

    expect(runtime.controlPlane.routing).toBeDefined();
    const providers = (
      runtime.controlPlane.routing as unknown as {
        providers: unknown[];
      }
    ).providers;
    expect(providers).toBeDefined();
    expect(providers.length).toBeGreaterThan(0);
  });

  it('constructs a ConnectivityManager with Starlink registered', () => {
    const runtime = new LinuxProductionRuntime(new StubLinuxSystem(), {
      enableLiveRouteMutation: true,
    });

    const providers = runtime.controlPlane.connectivity.getProviders();
    const starlink = providers.find((p) => p.id === 'starlink');
    expect(starlink).toBeDefined();
    expect(starlink!.capabilities()).toContain('monitor');
    expect(starlink!.capabilities()).toContain('health-check');
    // Starlink is monitor-only — does not own dish power lifecycle
    expect(starlink!.capabilities()).not.toContain('connect');
  });

  it('uses executionMode real with a CanonicalNetworkControlPlane', () => {
    const runtime = new LinuxProductionRuntime(new StubLinuxSystem(), {
      enableLiveRouteMutation: true,
    });

    expect(runtime.composition.executionMode).toBe('real');
  });

  it('registers a CanonicalNetworkRuntimeAdapter with supportsLive: true', () => {
    const runtime = new LinuxProductionRuntime(new StubLinuxSystem(), {
      enableLiveRouteMutation: true,
    });

    const capabilities = runtime.runtime.capabilities();
    const networkAdapter = capabilities.find(
      (c) => c.adapterId === 'canonical-network-control-plane',
    );
    expect(networkAdapter).toBeDefined();
    expect(networkAdapter!.supportsLive).toBe(true);
    expect(networkAdapter!.supportedActions).toContain('route_change');
  });

  it('composes existing DNS, tunnel, gateway and destination-verification ports into the canonical runtime', async () => {
    const tunnelPlane = {
      configured: true,
      getKillSwitch: () => ({} as unknown as KillSwitch),
      connect: async () => ({
        tunnelId: 'tunnel-1',
        providerId: 'wireguard',
        connectionId: 'connection-1',
      }),
      verify: async () => true,
      rollback: async () => true,
    };
    const dnsPlane = {
      engine: { evaluate: async () => [], status: () => ({ activeProviderId: undefined }) },
      applyProvider: async () => undefined,
    };
    const gatewayPlane = {
      configured: true,
      currentGatewayId: undefined,
      gateways: () => [],
      synchronize: async () => undefined,
      evaluate: async () => ({ switched: false, reason: 'no switch required', candidates: [] }),
      apply: async () => undefined,
    };
    const verifyDestination = async () => ({ status: 'reachable' as const });
    const runtime = new LinuxProductionRuntime(new StubLinuxSystem(), {
      enableLiveRouteMutation: true,
      canonicalExtensions: {
        dns: dnsPlane as never,
        tunnel: tunnelPlane as never,
        gatewaySelection: gatewayPlane as never,
        destination: parseDestination('203.0.113.10'),
        verifyDestination,
      },
    });
    expect(runtime.controlPlane.controlPlane.dns).toBe(dnsPlane);
    expect(runtime.controlPlane.controlPlane.tunnel).toBe(tunnelPlane);
    expect(runtime.controlPlane.controlPlane.gatewaySelection).toBe(gatewayPlane);
    // No uplink failover configured: verifyDestination delegates to the provided verifier.
    const outcome = await runtime.controlPlane.controlPlane.verifyDestination!(
      { kind: 'ip', value: '203.0.113.10', family: 'ipv4' },
      {} as never,
    );
    expect(outcome).toEqual({ status: 'reachable' });
    expect(runtime.controlPlane.controlPlane.destination).toEqual(parseDestination('203.0.113.10'));
    expect(
      runtime.runtime.capabilities().some((d) => d.adapterId === 'canonical-tunnel-control-plane'),
    ).toBe(true);
  });

  it('reports active tunnel state and disconnects the tunnel on production runtime shutdown', async () => {
    let activeTunnel: string | undefined = 'wg-test';
    let rollbackCalls = 0;
    const tunnelPlane = {
      configured: true,
      getKillSwitch: () => ({} as unknown as KillSwitch),
      get activeTunnel() {
        return activeTunnel;
      },
      connect: async () => ({
        tunnelId: 'wg-test',
        providerId: 'wireguard',
        connectionId: 'wg-conn-test',
      }),
      verify: async () => true,
      rollback: async () => {
        rollbackCalls += 1;
        activeTunnel = undefined;
        return true;
      },
    };
    const runtime = new LinuxProductionRuntime(new StubLinuxSystem(), {
      enableLiveRouteMutation: false,
      registerHostConnectivity: false,
      registerStarlink: false,
      canonicalExtensions: { tunnel: tunnelPlane },
    });
    await runtime.start();
    expect(await runtime.status()).toMatchObject({
      tunnelConfigured: true,
      tunnelActive: true,
      activeTunnel: 'wg-test',
    });
    expect(runtime.controlPlane.controlPlane.tunnel).toBe(tunnelPlane);
    await runtime.stop();
    expect(rollbackCalls).toBe(1);
    expect(await runtime.status()).toMatchObject({
      tunnelConfigured: true,
      tunnelActive: false,
    });
  });

  it('fails production runtime shutdown when an active tunnel cannot be rolled back', async () => {
    const tunnelPlane = {
      configured: true,
      getKillSwitch: () => ({} as unknown as KillSwitch),
      activeTunnel: 'wg-unrecoverable',
      connect: async () => ({
        tunnelId: 'wg-unrecoverable',
        providerId: 'wireguard',
        connectionId: 'wg-conn-failed',
      }),
      verify: async () => false,
      rollback: async () => false,
    };
    const runtime = new LinuxProductionRuntime(new StubLinuxSystem(), {
      enableLiveRouteMutation: false,
      registerHostConnectivity: false,
      registerStarlink: false,
      canonicalExtensions: { tunnel: tunnelPlane },
    });
    await runtime.start();
    await expect(runtime.stop()).rejects.toThrow(/failed to disconnect the active tunnel/);
  });

  it('recovers the route journal before the first runtime cycle', async () => {
    const runtime = new LinuxProductionRuntime(new StubLinuxSystem(), {
      enableLiveRouteMutation: false,
      registerHostConnectivity: false,
      registerStarlink: false,
    });
    await runtime.start();
    expect((await runtime.status()).routeRecovery).toMatchObject({
      rolledBack: [],
      failed: [],
      pruned: [],
      corrupt: [],
    });
    await runtime.stop();
  });

  it('injects only verified host authorization into live canonical tunnel policy', async () => {
    const authorization = authorizeLinuxHost(
      { requestedLive: true, wireGuardConfigured: true },
      {
        platform: 'linux',
        euid: 1000,
        effectiveCapabilities: 1n << CAP_NET_ADMIN,
        hasIp: true,
        hasWireGuard: true,
        credentialsDirectoryAvailable: true,
      },
    );
    const tunnelPlane = {
      configured: true,
      getKillSwitch: () => ({} as unknown as KillSwitch),
      activeTunnel: undefined,
      managedTunnel: undefined,
      connect: async () => ({
        tunnelId: 'wg-authorized',
        providerId: 'wireguard',
        connectionId: 'wg-authorized-connection',
      }),
      reconnect: async () => ({
        tunnelId: 'wg-authorized',
        providerId: 'wireguard',
        connectionId: 'wg-authorized-reconnect',
      }),
      verify: async () => true,
      rollback: async () => true,
    };
    const runtime = new LinuxProductionRuntime(new StubLinuxSystem(), {
      executionMode: 'real',
      enableLiveRouteMutation: true,
      registerHostConnectivity: false,
      registerStarlink: false,
      hostAuthorization: authorization,
      canonicalExtensions: { tunnel: tunnelPlane },
    });

    await runtime.start();
    const status = await runtime.status();
    expect(status.authorization).toMatchObject({
      effectiveMode: 'real',
      liveActive: true,
      tunnelActive: true,
      blockers: [],
    });
    expect(status.runtime.policySnapshot.policy.allowedActions).toContain('tunnel_switch');
    expect(status.runtime.policySnapshot.policy.allowedActions).toContain('route_change');
    expect(
      status.capabilities.some((item) => item.adapterId === 'canonical-tunnel-control-plane'),
    ).toBe(true);
    await runtime.stop();
  });

  it('does not expose tunnel mutation in the default fail-closed runtime policy', async () => {
    const runtime = new LinuxProductionRuntime(new StubLinuxSystem(), {
      executionMode: 'simulation',
      enableLiveRouteMutation: false,
      registerHostConnectivity: false,
      registerStarlink: false,
    });
    await runtime.start();
    const status = await runtime.status();
    expect(status.runtime.policySnapshot.policy.allowedActions).not.toContain('tunnel_switch');
    expect(status.runtime.mode).toBe('simulation');
    await runtime.stop();
  });

  it('runs recurring canonical cycles only after autonomy is explicitly enabled', async () => {
    const runtime = new LinuxProductionRuntime(new StubLinuxSystem(), {
      enableLiveRouteMutation: false,
      registerHostConnectivity: false,
      registerStarlink: false,
      scheduler: { cycleIntervalMs: 60_000, cooldownMs: 0, executionBudgetMs: 10_000 },
    });
    await runtime.start();
    expect((await runtime.status()).scheduler).toBeUndefined();
    await runtime.setAutonomousMode(true);
    expect((await runtime.status()).scheduler).toMatchObject({ enabled: true, active: 0 });
    await runtime.setAutonomousMode(false);
    expect((await runtime.status()).scheduler).toBeUndefined();
    await runtime.stop();
  });

  it('runs the one-shot autonomy cycle in live mode for a real execution mode', async () => {
    const runtime = new LinuxProductionRuntime(new StubLinuxSystem(), {
      enableLiveRouteMutation: false,
      registerHostConnectivity: false,
      registerStarlink: false,
      scheduler: { cycleIntervalMs: 60_000, cooldownMs: 0, executionBudgetMs: 10_000 },
    });
    await runtime.start();
    const cycle = vi.spyOn(runtime.runtime, 'cycle');
    await runtime.setAutonomousMode(true);
    const autonomyCall = cycle.mock.calls.find(([input]) =>
      String((input as { correlationId?: unknown }).correlationId ?? '').includes(
        'linux-production-autonomy',
      ),
    );
    // The one-shot cycle must carry the same mode the scheduler uses; omitting it ran
    // observe-only even in 'real' execution mode.
    expect(autonomyCall?.[0]?.mode).toBe('live');
    await runtime.setAutonomousMode(false);
    await runtime.stop();
  });

  it('wires IPv6 uplink failover into the canonical routing engine and stops probing on shutdown', async () => {
    const runtime = new LinuxProductionRuntime(new StubLinuxSystem(), {
      enableLiveRouteMutation: false,
      registerHostConnectivity: false,
      registerStarlink: false,
      uplinkFailoverIPv6: {
        uplinks: ['eth0', 'eth1'],
        probeHost: '2001:db8::10',
        probePort: 443,
        probe: async () =>
          ({
            outcome: 'connected',
            latencyMs: 1,
            host: '2001:db8::10',
            port: 443,
          }) as never,
        ipRunner: async () => ({ stdout: '[]', exitCode: 0 }),
      },
    });
    const ipv6 = runtime.controlPlane.uplinkFailoverIPv6;
    expect(ipv6).toBeDefined();
    expect(ipv6!.status()).toMatchObject({
      configured: true,
      reservedMetric: 60,
      kernelProtocol: 251,
      uplinks: [
        { interfaceName: 'eth0', reachable: undefined },
        { interfaceName: 'eth1', reachable: undefined },
      ],
    });
    const stopProbing = vi.spyOn(ipv6!, 'stopProbing');
    await runtime.stop();
    expect(stopProbing).toHaveBeenCalled();
  });

  it('refuses IPv6 uplink failover combined with gateway selection', () => {
    expect(
      () =>
        new LinuxProductionRuntime(new StubLinuxSystem(), {
          enableLiveRouteMutation: false,
          registerHostConnectivity: false,
          registerStarlink: false,
          uplinkFailoverIPv6: {
            uplinks: ['eth0', 'eth1'],
            probeHost: '2001:db8::10',
            probePort: 443,
          },
          gatewaySelection: {
            trustedSourceIds: ['linux-host:eth0'],
            destination: parseDestination('203.0.113.10'),
          },
        }),
    ).toThrow(/IPv6 uplink failover and gateway selection both manage routes/);
  });

  it('exposes route mutation capability status', () => {
    const runtime = new LinuxProductionRuntime(new StubLinuxSystem(), {
      enableLiveRouteMutation: true,
    });

    const cap = runtime.getRouteMutationCapability();
    expect(cap.kernelId).toBeDefined();
    expect(cap.routingContractRegistered).toBe(true);
    expect(cap.capabilityStatus).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ subsystem: 'routing' }),
        expect.objectContaining({ subsystem: 'connectivity' }),
      ]),
    );
  });

  it('starts a canonical runtime cycle without host mutation', async () => {
    const runtime = new LinuxProductionRuntime(new StubLinuxSystem(), {
      enableLiveRouteMutation: false,
      registerHostConnectivity: false,
      registerStarlink: false,
    });

    await runtime.start();
    const status = await runtime.status();

    expect(status.runtime.mode).toBe('live');
    expect(status.runtime.counters.cyclesTotal).toBeGreaterThanOrEqual(1);
  });
});

describe('LinuxClientServer with production runtime', () => {
  it('disables autonomous mode and closes the server even when runtime shutdown fails', async () => {
    const system = new StubLinuxSystem();
    const runtime: LinuxRuntime = {
      start: async () => undefined,
      status: async () => ({}) as never,
      setAutonomousMode: async () => undefined,
      stop: async () => {
        throw new Error('simulated tunnel rollback failure');
      },
    };
    const server = new LinuxClientServer(system, runtime);
    await server.start(0);
    await system.setAutonomousMode(true);
    await expect(server.stop()).rejects.toThrow(/simulated tunnel rollback failure/);
    expect(system.getPolicy().autonomousMode).toBe(false);
    expect(server.address()).toBeNull();
  });

  it('serves production runtime status over the local client boundary', async () => {
    const system = new StubLinuxSystem();
    const runtime = new LinuxProductionRuntime(system, {
      enableLiveRouteMutation: false,
      registerHostConnectivity: false,
      registerStarlink: false,
    });
    const server = new LinuxClientServer(system, runtime);
    await server.start(0);

    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('expected TCP server address');
      const response = await fetch(`http://127.0.0.1:${address.port}/health`);
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.runtime.mode).toBe('live');
      expect(body.capabilities).toEqual(expect.any(Array));
      expect(body.capabilityStatus).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            subsystem: 'connectivity',
            status: 'live',
          }),
        ]),
      );
    } finally {
      await server.stop();
    }
  });
});

describe('LinuxSystem real network observation', () => {
  it('reads real network state from the host', async () => {
    const system = new LinuxSystem();
    const snapshot = await system.snapshot();

    // In any Linux environment, ip -brief address should produce output.
    // If the command is unavailable, it returns 'unavailable: ...' which
    // is still a valid observation (the provider reports it as a warning).
    expect(snapshot).toBeDefined();
    expect(snapshot.capturedAt).toBeDefined();
    expect(typeof snapshot.interfaces).toBe('string');
    expect(typeof snapshot.routes).toBe('string');
    expect(typeof snapshot.dns).toBe('string');
  });
});
