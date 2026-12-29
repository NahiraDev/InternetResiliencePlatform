import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { generateKeyPairSync } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, afterEach, vi } from 'vitest';
import {
  BoundedClosedLoopController,
  createCapabilitySnapshot,
  type DecisionRecord,
  type ProvisioningSession,
} from '@irp/resilience-runtime';
import type { HostAuthorization } from './host-authorization.js';
import { createDaemon, createRuntimeDaemonHost } from './index.js';

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.IRP_TUNNEL_ENABLED;
  delete process.env.IRP_GATEWAY_SELECTION_ENABLED;
  delete process.env.IRP_LOOP_MAX_CYCLES;
  delete process.env.IRP_LOOP_INTERVAL_MS;
  delete process.env.IRP_LOOP_STOP_WHEN_HEALTHY;
  delete process.env.DATABASE_URL;
  delete process.env.IRP_TEST_DATABASE_URL;
  delete process.env.IRP_DB_SSL;
});

describe('daemon factory', () => {
  it('creates an application without starting host services', () => {
    const daemon = createDaemon();
    expect(daemon.state).toBe('created');
    expect(daemon.providers.length).toBeGreaterThan(0);
  });
});

describe('RuntimeDaemonHost', () => {
  it('binds the canonical network control plane with gateway selection and tunnel planes', async () => {
    const host = createRuntimeDaemonHost();
    const health = await host.health();
    expect(health.lifecycle).toBe('created');
    expect(health.gatewaySelection.configured).toBe(false);
    expect(health.tunnel.configured).toBe(false);
    expect(health.plugins).toEqual({ loaded: [], active: [] });
    expect(health.autoOptimization).toEqual({ bound: true, enabled: false });
    expect(health.capabilities).toEqual(expect.any(Array));
  });

  it('advertises negotiated Linux capabilities in daemon health', async () => {
    const host = createRuntimeDaemonHost();
    const health = await host.health();
    expect(health.platform.platform).toBe('linux');
    expect(health.platform.granted).toContain('dns.write');
    expect(host.platformNegotiation(['unsupported.capability']).denied).toEqual([
      'unsupported.capability',
    ]);
    expect(health.ingress.storm).toMatchObject({
      admittedTotal: expect.any(Number),
      shedTotal: expect.any(Number),
      coolingDown: expect.any(Boolean),
    });
    expect(health.ingress.duplicates).toMatchObject({
      keys: expect.any(Number),
      admittedTotal: expect.any(Number),
      duplicateHitsTotal: expect.any(Number),
    });
    expect(health.self).toMatchObject({
      level: expect.stringMatching(/^(healthy|degraded|critical)$/),
      reasons: expect.any(Array),
    });
  });

  it('wires IPv6 uplink failover from the environment into health and stops probing on shutdown', async () => {
    for (const [name, value] of Object.entries({
      IRP_UPLINK_FAILOVER_IPV6_ENABLED: '1',
      IRP_UPLINK_FAILOVER_IPV6_INTERFACES: 'eth0,eth1',
      IRP_UPLINK_FAILOVER_IPV6_PROBE_HOST: '2001:db8::10',
      IRP_UPLINK_FAILOVER_IPV6_PROBE_PORT: '443',
    }))
      vi.stubEnv(name, value);
    const host = createRuntimeDaemonHost();
    try {
      const plane = host.linuxPlane?.uplinkFailoverIPv6;
      expect(plane).toBeDefined();
      const health = await host.health();
      expect(health.configurationErrors).toEqual([]);
      expect(health.uplinkFailover).toEqual({ configured: false });
      expect(health.uplinkFailoverIPv6).toMatchObject({
        configured: true,
        reservedMetric: 60,
        kernelProtocol: 251,
        uplinks: [
          { interfaceName: 'eth0', reachable: undefined },
          { interfaceName: 'eth1', reachable: undefined },
        ],
      });
      vi.spyOn(plane!, 'stopProbing');
      await host.stop();
      expect(plane!.stopProbing).toHaveBeenCalled();
    } finally {
      host.linuxPlane?.uplinkFailoverIPv6?.stopProbing();
      vi.unstubAllEnvs();
    }
  });

  it('enables gateway selection and tunnel planes only via explicit environment opt-in', async () => {
    process.env.IRP_GATEWAY_SELECTION_ENABLED = '1';
    process.env.IRP_TUNNEL_ENABLED = '1';
    const host = createRuntimeDaemonHost();
    // Asking is not configuring: without a tunnel, trusted sources and a destination there is no
    // gateway plane, and health says which of those is missing.
    const health = await host.health();
    expect(health.gatewaySelection).toMatchObject({ requested: true, configured: false });
    expect(health.tunnel).toMatchObject({ requested: true, configured: false, connected: false });
    expect(health.configurationErrors.join('; ')).toMatch(/tunnel: |gateway selection: /);
    expect(host.gatewaySelection).toBeUndefined();
    expect(host.plugins.isRunning).toBe(false);
    await host.plugins.start();
    expect(host.plugins.isRunning).toBe(true);
    await host.plugins.stop();
    expect(host.plugins.isRunning).toBe(false);
  });
});

// Issue #11 / Phase 78: the production entrypoint drives the canonical bounded
// closed loop. These tests prove the daemon path — not just the library.
//
// Assertions below are deterministic — they match the exact contract of
// `BoundedClosedLoopController.run()`:
//   - A cycle that returns a terminal-healthy outcome (`success`, `recovered`,
//     `noop`, `simulated`) terminates with status `healthy`, stopReason `healthy`.
//   - A cycle that returns `blocked` terminates with status `blocked`.
//   - A cycle that returns `failed` terminates with status `failed`.
//   - An abort signal raised before the first cycle (or between cycles) returns
//     status `aborted`, stopReason `aborted`, with the prior completed cycles.
//   - Reaching maxCycles without any terminal-healthy/blocked/failed outcome
//     terminates with status `bounded`, stopReason `max_cycles`.
describe('RuntimeDaemonHost bounded closed loop', () => {
  it('exposes the BoundedClosedLoopController over the canonical runtime', () => {
    const host = createRuntimeDaemonHost();
    expect(host.closedLoop).toBeDefined();
    // The loop wraps the canonical runtime (no parallel authority).
    expect((host.closedLoop as unknown as { runtime: unknown }).runtime).toBe(host.runtime);
  });

  it('returns safe-by-default options when IRP_LOOP_* is unset', () => {
    const host = createRuntimeDaemonHost();
    const options = host.getClosedLoopOptions();
    // BoundedClosedLoopController defaults: maxCycles 1, intervalMs 0, stopWhenHealthy true.
    expect(options.maxCycles).toBeUndefined();
    expect(options.intervalMs).toBeUndefined();
    expect(options.stopWhenHealthy).toBeUndefined();
    expect(options.signal).toBeInstanceOf(AbortSignal);
    // The loop mode is always the host's effective mode — never undefined (which the
    // controller would run as observe-only 'safe' even on a live-authorized host).
    expect(options.mode).toBe(host.authorization.effectiveMode);
  });

  it('passes live effective mode to the closed loop on a live-authorized host', () => {
    const host = createRuntimeDaemonHost();
    (host as unknown as { authorization: HostAuthorization }).authorization = {
      ...host.authorization,
      effectiveMode: 'live',
      liveActive: true,
    };
    expect(host.getClosedLoopOptions().mode).toBe('live');
    process.env.IRP_LOOP_MAX_CYCLES = '2';
    expect(host.getClosedLoopOptions().mode).toBe('live');
  });

  it('rejects out-of-range IRP_LOOP_MAX_CYCLES with a RangeError', () => {
    process.env.IRP_LOOP_MAX_CYCLES = '20';
    const host = createRuntimeDaemonHost();
    expect(() => host.getClosedLoopOptions()).toThrow(/IRP_LOOP_MAX_CYCLES/);
    expect(() => host.getClosedLoopOptions()).toThrow(RangeError);
  });

  it('rejects non-integer IRP_LOOP_INTERVAL_MS with a RangeError', () => {
    process.env.IRP_LOOP_INTERVAL_MS = 'not-a-number';
    const host = createRuntimeDaemonHost();
    expect(() => host.getClosedLoopOptions()).toThrow(/IRP_LOOP_INTERVAL_MS/);
    expect(() => host.getClosedLoopOptions()).toThrow(RangeError);
  });

  it('rejects non-boolean IRP_LOOP_STOP_WHEN_HEALTHY with a RangeError', () => {
    process.env.IRP_LOOP_STOP_WHEN_HEALTHY = 'maybe';
    const host = createRuntimeDaemonHost();
    // Only documented '0' / '1' values are permitted; anything else fails closed.
    expect(() => host.getClosedLoopOptions()).toThrow(/IRP_LOOP_STOP_WHEN_HEALTHY/);
    expect(() => host.getClosedLoopOptions()).toThrow(RangeError);
  });

  it("returns the documented '0' value verbatim for IRP_LOOP_STOP_WHEN_HEALTHY", () => {
    process.env.IRP_LOOP_STOP_WHEN_HEALTHY = '0';
    const host = createRuntimeDaemonHost();
    const options = host.getClosedLoopOptions();
    expect(options.stopWhenHealthy).toBe(false);
    expect(options.signal).toBeInstanceOf(AbortSignal);
  });

  it("returns the documented '1' value verbatim for IRP_LOOP_STOP_WHEN_HEALTHY", () => {
    process.env.IRP_LOOP_STOP_WHEN_HEALTHY = '1';
    const host = createRuntimeDaemonHost();
    const options = host.getClosedLoopOptions();
    expect(options.stopWhenHealthy).toBe(true);
    expect(options.signal).toBeInstanceOf(AbortSignal);
  });

  it(
    'runs exactly one canonical runtime cycle with IRP_LOOP_MAX_CYCLES=1',
    { timeout: 10000 },
    async () => {
      process.env.IRP_LOOP_MAX_CYCLES = '1';
      delete process.env.DATABASE_URL;
      delete process.env.IRP_TEST_DATABASE_URL;
      const host = createRuntimeDaemonHost();
      const result = await host.runClosedLoop();
      // Deterministic: exactly one cycle executes and it terminates the loop.
      expect(result.cyclesCompleted).toBe(1);
      expect(result.records).toHaveLength(1);
      // The single cycle's outcome determines the final status precisely.
      const firstRecord = result.records[0];
      expect(firstRecord).toBeDefined();
      const outcome = firstRecord?.outcome;
      if (
        outcome === 'success' ||
        outcome === 'recovered' ||
        outcome === 'noop' ||
        outcome === 'simulated'
      ) {
        expect(result.status).toBe('healthy');
        expect(result.stopReason).toBe('healthy');
      } else if (outcome === 'blocked') {
        expect(result.status).toBe('blocked');
        expect(result.stopReason).toBe('blocked');
      } else if (outcome === 'failed') {
        expect(result.status).toBe('failed');
        expect(result.stopReason).toBe('failed');
      } else {
        expect(result.status).toBe('bounded');
        expect(result.stopReason).toBe('max_cycles');
      }
      // Every record is a canonical DecisionRecord (not a mock).
      expect(result.records.every((record) => typeof record.outcome === 'string')).toBe(true);
    },
  );

  it(
    'aborts before the first cycle when the SIGTERM signal is already set',
    { timeout: 10000 },
    async () => {
      process.env.IRP_LOOP_MAX_CYCLES = '3';
      process.env.IRP_LOOP_INTERVAL_MS = '1000';
      delete process.env.DATABASE_URL;
      delete process.env.IRP_TEST_DATABASE_URL;
      const host = createRuntimeDaemonHost();
      // The controller checks signal.aborted at the top of the loop before cycle 1,
      // so aborting before calling run() is deterministic.
      host.abortClosedLoop();
      const result = await host.runClosedLoop();
      expect(result.status).toBe('aborted');
      expect(result.stopReason).toBe('aborted');
      expect(result.cyclesCompleted).toBe(0);
      expect(result.records).toHaveLength(0);
    },
  );

  it('aborts deterministically between cycles (not during a cycle)', async () => {
    // Synchronization: resolves as soon as the first runtime cycle has actually
    // settled, so the test aborts without guessing a wall-clock delay.
    let resolveFirstCycle: () => void = () => {};
    const firstCycleCompleted = new Promise<void>((resolve) => {
      resolveFirstCycle = resolve;
    });
    // Use a minimal DecisionRecord so the loop cannot terminate early via
    // stopWhenHealthy/blocked/failed, forcing it to reach the inter-cycle
    // sleep where the abort is observed. This mirrors the factory used by
    // packages/resilience-runtime/tests/closed-loop.test.ts.
    const nonTerminalRuntime = {
      cycle: async (): Promise<DecisionRecord> => ({
        id: 'record-between-cycles',
        schemaVersion: 1,
        createdAt: '2026-10-12T00:00:00.000Z',
        source: 'closed-loop-abort-test',
        metadata: {},
        correlationId: 'closed-loop-abort-test/cycle-1',
        decisionId: 'decision-1',
        runtimeStateBefore: 'planning',
        runtimeStateAfter: 'degraded',
        runtimeContext: {
          runtimeId: 'closed-loop-abort-test',
          correlationId: 'closed-loop-abort-test/cycle-1',
          mode: 'simulation',
          deadline: '2099-01-01T00:00:00.000Z',
          policySnapshot: {
            id: 'closed-loop-abort-test-policy',
            schemaVersion: 1,
            createdAt: '2026-10-12T00:00:00.000Z',
            source: 'closed-loop-abort-test',
            metadata: {},
            policy: {
              allowedActions: ['noop'],
              deniedActions: [],
              capabilityRequirements: {},
              securityConstraints: ['trusted-context'],
              actionBudget: 1,
              maxConcurrentActions: 1,
              confidenceThreshold: 0,
              telemetryFreshnessMs: 60_000,
              simulationOnly: true,
              failClosed: true,
            },
          },
          capabilitySnapshot: createCapabilitySnapshot([], true),
          configuration: {
            enabled: true,
            mode: 'simulation',
            cycleIntervalMs: 0,
            maxActionsPerCycle: 1,
            maxConcurrentActions: 1,
            observationFreshnessMs: 1000,
            decisionTimeoutMs: 1000,
            verificationTimeoutMs: 1000,
            recoveryTimeoutMs: 1000,
            persistenceMode: 'memory',
            replayEnabled: false,
          },
        },
        observations: {
          id: 'observations-1',
          schemaVersion: 1,
          createdAt: '2026-10-12T00:00:00.000Z',
          source: 'closed-loop-abort-test',
          metadata: {},
          observations: [],
          stale: false,
          minConfidence: 1,
        },
        incidents: [],
        policyEvaluation: { allowed: true, reasons: [], requiredCapabilities: [] },
        candidates: [],
        outcome: 'degraded',
        confidence: 1,
        durationMs: 1,
        explanation: [],
      }),
    };
    const loop = new BoundedClosedLoopController({
      cycle: async () => {
        const record = await nonTerminalRuntime.cycle();
        resolveFirstCycle();
        return record;
      },
    });
    const abortController = new AbortController();
    const promise = loop.run({
      maxCycles: 3,
      intervalMs: 1000,
      stopWhenHealthy: false,
      signal: abortController.signal,
    });
    // Abort only after the first cycle has settled, so the abort is always
    // observed between cycles (cycle 1 completes, then the abort stops cycle 2).
    // No wall-clock delay, so it cannot be flaky under load or slow CI.
    await firstCycleCompleted;
    abortController.abort();
    const result = await promise;
    // Abort fires between cycle 1 and cycle 2, so exactly one cycle completed.
    expect(result.status).toBe('aborted');
    expect(result.stopReason).toBe('aborted');
    expect(result.cyclesCompleted).toBe(1);
    expect(result.records).toHaveLength(1);
  });
});

describe('control port before startup completes', () => {
  it('reaches running with explicit degraded evidence when startup network probes hang', async () => {
    const host = createRuntimeDaemonHost();
    vi.spyOn(host.connectivity, 'discoverResources').mockImplementation(
      () =>
        new Promise<never>(() => {
          /* intentionally pending */
        }),
    );
    vi.spyOn(host.dns, 'evaluate').mockImplementation(
      () =>
        new Promise<never>(() => {
          /* intentionally pending */
        }),
    );

    await host.start();

    expect(host.lifecycle).toBe('running');
    const health = (await host.health()) as {
      startup: { warnings: string[] };
    };
    expect(health.startup.warnings).toHaveLength(2);
    expect(health.startup.warnings.join(' ')).toMatch(/connectivity-discovery/);
    expect(health.startup.warnings.join(' ')).toMatch(/dns-evaluation/);
    await host.stop();
  }, 20_000);

  it('answers health while initializing but refuses cycles with a conflict until running', async () => {
    const host = createRuntimeDaemonHost();
    const port = host.controlPort();
    expect(host.lifecycle).toBe('created');
    expect(((await port.health()) as { lifecycle: string }).lifecycle).toBe('created');
    await expect(port.cycle('safe')).rejects.toMatchObject({ status: 409 });
    await host.start();
    await expect(port.cycle('safe')).resolves.toBeDefined();
    await host.stop();
  }, 60_000);
});

describe('daemon network composition', () => {
  it('hands the runtime the Linux composition itself, with no second tunnel or gateway object', () => {
    const directory = mkdtempSync(join(tmpdir(), 'irp-daemon-composition-'));
    for (const [name, value] of Object.entries({
      IRP_TUNNEL_ENABLED: '1',
      IRP_WIREGUARD_ENDPOINT_HOST: '192.0.2.10',
      IRP_WIREGUARD_ENDPOINT_PORT: '51820',
      IRP_WIREGUARD_PEER_PUBLIC_KEY: `${'A'.repeat(43)}=`,
      IRP_WIREGUARD_CREDENTIAL_REF: 'peer-key',
      IRP_WIREGUARD_ADDRESS_CIDR: '10.90.0.2/32',
      IRP_WIREGUARD_ALLOWED_IPS: '198.51.100.0/24',
      CREDENTIALS_DIRECTORY: directory,
      IRP_GATEWAY_SELECTION_ENABLED: '1',
      IRP_GATEWAY_TRUSTED_SOURCE_IDS: 'linux-host:eth-test',
      IRP_GATEWAY_DESTINATION_HOST: '198.51.100.10',
      IRP_GATEWAY_DESTINATION_PORT: '443',
    }))
      vi.stubEnv(name, value);
    try {
      const host = createRuntimeDaemonHost();
      expect(host.linuxPlane?.gatewayPlane).toBeDefined();
      expect(host.networkControlPlane).toBe(host.linuxPlane?.controlPlane);
      expect(host.networkControlPlane?.gatewaySelection).toBe(host.linuxPlane?.gatewayPlane);
      expect(host.gatewaySelection).toBe(host.linuxPlane?.gatewayPlane);
      expect(host.tunnelPlane).toBe(host.linuxPlane?.wireGuard?.controlPlane);
      expect(host.tunnelPlane).toBeDefined();
    } finally {
      vi.unstubAllEnvs();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('wires a missing feed-maintained enrollment file into the daemon gateway plane for fresh-host bootstrap', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'irp-daemon-feed-bootstrap-'));
    const enrollmentPath = join(directory, 'gateways.json');
    const publisher = generateKeyPairSync('ed25519').publicKey;
    const publisherDer = publisher.export({ type: 'spki', format: 'der' }).toString('base64');
    for (const [name, value] of Object.entries({
      CREDENTIALS_DIRECTORY: directory,
      IRP_GATEWAY_SELECTION_ENABLED: '1',
      IRP_GATEWAY_ENROLLMENT_FILE: enrollmentPath,
      IRP_GATEWAY_DESTINATION_HOST: '198.51.100.10',
      IRP_GATEWAY_DESTINATION_PORT: '443',
      IRP_GATEWAY_FEED_URL: 'https://feed.example.test/gateways.json',
      IRP_GATEWAY_FEED_TRUSTED_KEYS: `publisher-1=${publisherDer}`,
      IRP_GATEWAY_FEED_UNDERLAY_SOURCE_ID: 'linux-host:eth-test',
    }))
      vi.stubEnv(name, value);
    try {
      const host = createRuntimeDaemonHost();
      expect(host.networking.gatewaySelection?.gatewayEnrollmentFile).toBe(enrollmentPath);
      expect(host.networking.gatewaySelection?.gatewayFeed?.url).toBe(
        'https://feed.example.test/gateways.json',
      );
      expect(host.linuxPlane?.gatewayFeedIngester).toBeDefined();
      expect(host.linuxPlane?.enrolledGateways?.providers).toEqual([]);
      expect(host.gatewaySelection).toBe(host.linuxPlane?.gatewayPlane);
      host.lifecycle = 'running';
      await expect(host.controlPort().gatewayStatus()).resolves.toMatchObject({
        requested: true,
        configured: true,
        configurationErrors: [],
        enrollment: { error: null },
      });
    } finally {
      vi.unstubAllEnvs();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('reports unconfigured gateway status and refuses gateway revert/resume through the runtime', async () => {
    const host = createRuntimeDaemonHost();
    host.lifecycle = 'running';
    const port = host.controlPort();

    await expect(port.gatewayStatus()).resolves.toMatchObject({
      requested: false,
      configured: false,
      configurationErrors: [],
      revertAuthorized: false,
    });
    await expect(port.gatewayRevert({ gatewayId: 'gw-1' })).resolves.toMatchObject({
      gatewayId: 'gw-1',
      outcome: 'refused',
      code: 'not-configured',
      reason: 'gateway selection is not configured',
      remaining: [],
    });
    await expect(port.gatewayResume('gw-1')).resolves.toMatchObject({
      gatewayId: 'gw-1',
      resumed: false,
      code: 'not-configured',
    });
  });
});

describe('RuntimeDaemonHost capacity control', () => {
  const capacitySession = (overrides: Partial<ProvisioningSession> = {}): ProvisioningSession =>
    ({
      sessionId: 'prov-1',
      tenantId: 'tenant-1',
      planId: 'plan-1',
      state: 'ACTIVE',
      correlationId: 'corr-1',
      decisionEpoch: 3,
      createdAt: '2026-12-15T00:00:00.000Z',
      updatedAt: '2026-12-15T00:05:00.000Z',
      offer: {
        offerId: 'offer-1',
        providerId: 'provider-1',
        region: 'us',
        model: 'shared-infrastructure',
        protocols: ['wireguard'],
        throughputClassMbps: 10,
        quotaBytes: 1000,
        expiresAt: '2026-12-16T00:00:00.000Z',
        termsRef: 'terms-1',
        trust: 0.9,
        failureDomain: 'domain-1',
        entitlementScope: 'bandwidth.mbps.10.region.us',
        providerMetadata: { evidenceRef: 'internal-proof' },
      },
      entitlement: {
        entitlementId: 'ent-1',
        tenantId: 'tenant-1',
        planId: 'plan-1',
        scope: 'bandwidth.mbps.10.region.us',
        quotaBytes: 1000,
        usedBytes: 25,
        expiresAt: '2026-12-16T00:00:00.000Z',
        renewal: { autoRenew: false },
        status: 'active',
      },
      allocation: {
        allocationId: 'alloc-1',
        offerId: 'offer-1',
        entitlementId: 'ent-1',
        tenantId: 'tenant-1',
        reservedThroughputMbps: 10,
        reservedBytes: 100,
        startAt: '2026-12-15T00:00:00.000Z',
        expiresAt: '2026-12-16T00:00:00.000Z',
        fencingToken: 'secret-fencing-token',
        decisionEpoch: 3,
        status: 'active',
      },
      acquisitionResult: {
        acquisitionId: 'acq-1',
        providerResourceId: 'gateway-1',
        credentialsRef: 'secret-credentials-ref',
        tunnelConfig: {
          protocol: 'wireguard',
          localEndpoint: { host: '0.0.0.0', port: 0, family: 'ipv4' },
          remoteEndpoint: { host: '198.51.100.10', port: 51820, family: 'ipv4' },
          parameters: { credentialRef: 'secret-credential-ref' },
        },
        acquiredAt: '2026-12-15T00:00:00.000Z',
        providerMetadata: {},
      },
      adapterId: 'shared-infrastructure',
      tunnelId: 'tunnel-1',
      tunnelInterfaceName: 'wg0',
      destinationPrefix: '198.51.100.0/24',
      tunnelConfig: {
        protocol: 'wireguard',
        localEndpoint: { host: '0.0.0.0', port: 0, family: 'ipv4' },
        remoteEndpoint: { host: '198.51.100.10', port: 51820, family: 'ipv4' },
        parameters: { credentialRef: 'secret-credential-ref' },
      },
      usageGap: true,
      providerReleaseConfirmed: true,
      ...overrides,
    }) as ProvisioningSession;

  it('projects safe capacity session summaries without credentials or raw tunnel config', async () => {
    const host = createRuntimeDaemonHost();
    const service = host.capacityIntegration.service;
    const active = capacitySession();
    const releasedWithoutCleanup = capacitySession({
      sessionId: 'prov-released',
      state: 'RELEASED',
      updatedAt: '2026-12-15T00:01:00.000Z',
      usageGap: false,
    });
    const failed = capacitySession({
      sessionId: 'prov-failed',
      state: 'FAILED',
      updatedAt: '2026-12-15T00:02:00.000Z',
      usageGap: false,
      rollbackResult: { success: false, failures: ['route-rollback-failed:tunnel-2'] },
    });
    delete failed.tunnelId;
    const sessions = [active, releasedWithoutCleanup, failed];
    vi.spyOn(service, 'listSessions').mockResolvedValue(sessions);
    vi.spyOn(service, 'getSession').mockImplementation(async (sessionId) =>
      sessions.find((session) => session.sessionId === sessionId),
    );

    const port = host.controlPort();
    const status = (await port.capacityStatus()) as Record<string, unknown>;
    expect(status).toMatchObject({
      liveAuthorized: false,
      total: 3,
      active: 1,
      released: 1,
      failed: 1,
      usageGaps: 1,
      networkCleanupRequired: 1,
      failedRollbacks: 1,
      operatorActionRequired: 3,
    });

    const listed = (await port.capacitySessions()) as {
      sessions: Array<Record<string, unknown>>;
      count: number;
    };
    expect(listed.count).toBe(3);
    expect(listed.sessions.map((session) => session.sessionId)).toEqual([
      'prov-1',
      'prov-failed',
      'prov-released',
    ]);
    const serialized = JSON.stringify(listed);
    expect(serialized).not.toContain('secret-credential-ref');
    expect(serialized).not.toContain('secret-credentials-ref');
    expect(serialized).not.toContain('secret-fencing-token');
    expect(serialized).not.toContain('tunnelConfig');
    expect(serialized).not.toContain('credentialRef');
    expect(serialized).not.toContain('fencingToken');
    expect(listed.sessions[0]).toMatchObject({
      sessionId: 'prov-1',
      state: 'ACTIVE',
      usageGap: true,
      providerReleaseConfirmed: true,
      destinationPrefix: '198.51.100.0/24',
      adapterId: 'shared-infrastructure',
      tunnel: { tunnelId: 'tunnel-1', interfaceName: 'wg0' },
      acquisition: { acquisitionId: 'acq-1', providerResourceId: 'gateway-1' },
      allocation: { allocationId: 'alloc-1', decisionEpoch: 3 },
      rollbackResult: null,
    });
    expect(listed.sessions[1]).toMatchObject({
      sessionId: 'prov-failed',
      rollbackResult: { success: false, failures: ['route-rollback-failed:tunnel-2'] },
    });

    const detail = (await port.capacitySession('prov-1')) as Record<string, unknown>;
    expect(detail).toMatchObject({ sessionId: 'prov-1', state: 'ACTIVE' });
    await expect(port.capacitySession('missing')).rejects.toMatchObject({ status: 404 });
  });

  it('refuses capacity mutations until running and requires live authorization', async () => {
    const host = createRuntimeDaemonHost();
    const port = host.controlPort();
    const release = vi.spyOn(host.capacityIntegration.service, 'release');
    expect(host.lifecycle).toBe('created');
    await expect(port.capacityRelease('prov-1')).rejects.toMatchObject({ status: 409 });

    host.lifecycle = 'running';
    await expect(port.capacityRollback('prov-1')).rejects.toMatchObject({ status: 403 });
    await expect(port.capacityRecover()).rejects.toMatchObject({ status: 403 });
    expect(release).not.toHaveBeenCalled();
  });

  it('runs release, rollback and recovery through the canonical service when live-authorized', async () => {
    const host = createRuntimeDaemonHost();
    host.lifecycle = 'running';
    (host as unknown as { authorization: HostAuthorization }).authorization = {
      ...host.authorization,
      effectiveMode: 'live',
      liveActive: true,
    };
    const service = host.capacityIntegration.service;
    const active = capacitySession();
    const released = capacitySession({ state: 'RELEASED' });
    const getSession = vi
      .spyOn(service, 'getSession')
      .mockResolvedValueOnce(active)
      .mockResolvedValueOnce(released);
    const release = vi.spyOn(service, 'release').mockResolvedValue(undefined);
    const port = host.controlPort();

    const releaseResult = (await port.capacityRelease('prov-1')) as Record<string, unknown>;
    expect(release).toHaveBeenCalledWith('prov-1');
    expect(releaseResult).toMatchObject({
      sessionId: 'prov-1',
      released: true,
      state: 'RELEASED',
      networkCleanupRequired: true,
    });
    expect(String(releaseResult.note)).toMatch(/does not remove the tunnel or route/);
    expect(getSession).toHaveBeenCalledTimes(2);

    getSession.mockResolvedValueOnce(released).mockResolvedValueOnce({
      ...released,
      rollbackResult: { success: true, failures: [] },
    });
    const rollbackProvisioning = vi
      .spyOn(service, 'rollbackProvisioning')
      .mockResolvedValue({ success: true, failures: [] });
    const verifyRollback = vi.spyOn(service, 'verifyRollback').mockResolvedValue(true);
    const rollbackResult = (await port.capacityRollback('prov-1')) as Record<string, unknown>;
    expect(rollbackProvisioning).toHaveBeenCalledWith('prov-1');
    expect(verifyRollback).toHaveBeenCalledWith('prov-1');
    expect(rollbackResult).toMatchObject({ sessionId: 'prov-1', success: true, verified: true });

    const recover = vi.spyOn(service, 'recoverActiveSessions').mockResolvedValue([
      { sessionId: 'prov-1', outcome: 'recovered', reason: 'reconciled' },
      { sessionId: 'prov-2', outcome: 'failed', reason: 'rollback incomplete' },
      { sessionId: 'prov-3', outcome: 'released', reason: 'draining confirmed' },
      { sessionId: 'prov-4', outcome: 'skipped', reason: 'terminal' },
    ]);
    const recovery = (await port.capacityRecover()) as Record<string, unknown>;
    expect(recover).toHaveBeenCalledTimes(1);
    expect(recovery).toMatchObject({
      total: 4,
      recovered: 1,
      failed: 1,
      released: 1,
      skipped: 1,
    });
  });

  it('maps missing sessions to 404, overlapping cleanup to 409, and rollback failure truthfully', async () => {
    const host = createRuntimeDaemonHost();
    host.lifecycle = 'running';
    (host as unknown as { authorization: HostAuthorization }).authorization = {
      ...host.authorization,
      effectiveMode: 'live',
      liveActive: true,
    };
    const service = host.capacityIntegration.service;
    const port = host.controlPort();
    vi.spyOn(service, 'getSession').mockResolvedValue(undefined);
    await expect(port.capacityRelease('missing')).rejects.toMatchObject({ status: 404 });

    const active = capacitySession();
    vi.spyOn(service, 'getSession').mockResolvedValue(active);
    vi.spyOn(service, 'release').mockRejectedValue(
      new Error(
        'capacity session prov-1 already has release in progress; cannot rollback until it finishes',
      ),
    );
    await expect(port.capacityRelease('prov-1')).rejects.toMatchObject({ status: 409 });

    vi.spyOn(service, 'getSession').mockResolvedValueOnce(active).mockResolvedValueOnce(active);
    vi.spyOn(service, 'rollbackProvisioning').mockResolvedValue({
      success: false,
      failures: ['route-rollback-failed:tunnel-1'],
    });
    vi.spyOn(service, 'verifyRollback').mockResolvedValue(false);
    const result = (await port.capacityRollback('prov-1')) as Record<string, unknown>;
    expect(result).toMatchObject({
      sessionId: 'prov-1',
      success: false,
      verified: false,
      failures: ['route-rollback-failed:tunnel-1'],
    });
  });

  it('does not mask committed mutations when post-mutation reads or the audit sink fail', async () => {
    const host = createRuntimeDaemonHost();
    host.lifecycle = 'running';
    (host as unknown as { authorization: HostAuthorization }).authorization = {
      ...host.authorization,
      effectiveMode: 'live',
      liveActive: true,
    };
    const service = host.capacityIntegration.service;
    const port = host.controlPort();
    const active = capacitySession();

    // Release commits; the follow-up read and the audit emit both fail. The caller still
    // receives the committed release outcome (grounded in the pre-release read), in-band.
    vi.spyOn(service, 'getSession')
      .mockResolvedValueOnce(active)
      .mockRejectedValueOnce(new Error('session store unavailable'));
    vi.spyOn(service, 'release').mockResolvedValue(undefined);
    vi.spyOn(host.runtime.events, 'emit').mockRejectedValue(new Error('audit sink unavailable'));
    const releaseResult = (await port.capacityRelease('prov-1')) as Record<string, unknown>;
    expect(releaseResult).toMatchObject({
      sessionId: 'prov-1',
      released: true,
      state: 'RELEASED',
      networkCleanupRequired: true,
      session: null,
    });
    expect(String(releaseResult.sessionReadError)).toContain('session store unavailable');

    // Rollback commits; verification throws. Verified stays false (never claimed) with
    // the reason named, and the session summary is still reported.
    vi.spyOn(service, 'getSession')
      .mockResolvedValueOnce(active)
      .mockResolvedValueOnce({
        ...active,
        state: 'FAILED',
        rollbackResult: { success: true, failures: [] },
      } as ProvisioningSession);
    vi.spyOn(service, 'rollbackProvisioning').mockResolvedValue({ success: true, failures: [] });
    vi.spyOn(service, 'verifyRollback').mockRejectedValue(
      new Error('allocation store unavailable'),
    );
    const rollbackResult = (await port.capacityRollback('prov-1')) as Record<string, unknown>;
    expect(rollbackResult).toMatchObject({
      sessionId: 'prov-1',
      success: true,
      verified: false,
      failures: [],
    });
    expect(String(rollbackResult.verificationError)).toContain('allocation store unavailable');
    expect(rollbackResult.session).toMatchObject({ sessionId: 'prov-1', state: 'FAILED' });

    // Recovery commits; only the audit emit fails. The report is returned unchanged.
    vi.spyOn(service, 'recoverActiveSessions').mockResolvedValue([
      { sessionId: 'prov-1', outcome: 'recovered', reason: 'reconciled' },
    ]);
    const recovery = (await port.capacityRecover()) as Record<string, unknown>;
    expect(recovery).toMatchObject({ total: 1, recovered: 1, failed: 0 });
  });

  it('refuses capacity provision until running and live-authorized', async () => {
    const host = createRuntimeDaemonHost();
    const port = host.controlPort();
    const provision = vi.spyOn(host.runtime, 'provisionCapacity');
    const request = {
      tenantId: 'tenant-1',
      planId: 'plan-1',
      targetThroughputMbps: 10,
      durationDays: 7,
    };
    expect(host.lifecycle).toBe('created');
    await expect(port.capacityProvision(request)).rejects.toMatchObject({ status: 409 });

    host.lifecycle = 'running';
    await expect(port.capacityProvision(request)).rejects.toMatchObject({ status: 403 });
    expect(provision).not.toHaveBeenCalled();
  });

  it('bridges issuer entitlements from the gateway file and delegates activation to the runtime', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'irp-capacity-provision-'));
    vi.stubEnv('IRP_GATEWAY_TRUSTED_SOURCE_IDS', 'gw-1');
    try {
      const entitlementFile = join(directory, 'entitlements.json');
      writeFileSync(
        entitlementFile,
        JSON.stringify({
          schemaVersion: 1,
          gateways: {
            'gw-1': {
              entitlementId: 'ent-1',
              tenantId: 'tenant-1',
              planId: 'plan-1',
              scope: 'bandwidth.mbps.10.region.us',
              quotaBytes: 10_000_000_000_000,
              usedBytes: 0,
              expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
              renewal: { autoRenew: false },
              status: 'active',
            },
          },
        }),
        { mode: 0o600 },
      );
      const host = createRuntimeDaemonHost();
      expect(host.authorizedGatewayIds()).toEqual(['gw-1']);
      host.lifecycle = 'running';
      (host as unknown as { authorization: HostAuthorization }).authorization = {
        ...host.authorization,
        effectiveMode: 'live',
        liveActive: true,
      };
      (host as unknown as { networking: { gatewaySelection?: unknown } }).networking = {
        gatewaySelection: { entitlementFile },
      };
      const provisionCapacity = vi
        .spyOn(host.runtime, 'provisionCapacity')
        .mockResolvedValue({ outcome: 'provisioned', sessionId: 'prov-1' });
      const port = host.controlPort();

      const result = (await port.capacityProvision({
        tenantId: 'tenant-1',
        planId: 'plan-1',
        targetThroughputMbps: 10,
        durationDays: 7,
        region: 'us',
      })) as Record<string, unknown>;

      expect(provisionCapacity).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId: 'tenant-1',
          planId: 'plan-1',
          targetThroughputMbps: 10,
          durationDays: 7,
          region: 'us',
        }),
      );
      expect(result).toMatchObject({
        outcome: 'provisioned',
        sessionId: 'prov-1',
        entitlementsImported: 1,
      });
      // The issuer record was replicated into the capacity store provisioning reads.
      const stored = await host.capacityIntegration.entitlementStore.getByTenantAndScope(
        'tenant-1',
        'bandwidth.mbps.10.region.us',
      );
      expect(stored).toMatchObject({ entitlementId: 'ent-1', tenantId: 'tenant-1' });
    } finally {
      vi.unstubAllEnvs();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('reports entitlement bridge refusals in-band instead of hiding them', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'irp-capacity-provision-'));
    vi.stubEnv('IRP_GATEWAY_TRUSTED_SOURCE_IDS', 'gw-1');
    try {
      const entitlementFile = join(directory, 'entitlements.json');
      writeFileSync(entitlementFile, JSON.stringify({ schemaVersion: 1, gateways: {} }), {
        mode: 0o600,
      });
      const host = createRuntimeDaemonHost();
      host.lifecycle = 'running';
      (host as unknown as { authorization: HostAuthorization }).authorization = {
        ...host.authorization,
        effectiveMode: 'live',
        liveActive: true,
      };
      (host as unknown as { networking: { gatewaySelection?: unknown } }).networking = {
        gatewaySelection: { entitlementFile },
      };
      vi.spyOn(host.runtime, 'provisionCapacity').mockResolvedValue({
        outcome: 'failed',
        reason: 'no plan-issued entitlement exists for this tenant and scope',
      });
      const port = host.controlPort();

      const result = (await port.capacityProvision({
        tenantId: 'tenant-1',
        planId: 'plan-1',
        targetThroughputMbps: 10,
        durationDays: 7,
      })) as Record<string, unknown>;

      expect(result).toMatchObject({ outcome: 'failed', entitlementsImported: 0 });
      expect(String((result.entitlementUnavailable as string[])[0])).toContain('gw-1');
    } finally {
      vi.unstubAllEnvs();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('persists capacity events to capacity-audit.jsonl via FileCapacityAuditLog (issue #463 gate G10)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'irp-capacity-audit-host-'));
    process.env.IRP_STATE_DIR = dir;
    try {
      const host = createRuntimeDaemonHost();
      expect(host.stateDirectory).toBe(dir);
      expect((host as unknown as { capacityAuditLog: unknown }).capacityAuditLog).toBeDefined();

      host.lifecycle = 'running';
      (host as unknown as { authorization: HostAuthorization }).authorization = {
        ...host.authorization,
        effectiveMode: 'live',
        liveActive: true,
      };

      const service = host.capacityIntegration.service;
      vi.spyOn(service, 'getSession').mockResolvedValue(undefined);
      vi.spyOn(host.runtime, 'provisionCapacity').mockResolvedValue({
        outcome: 'provisioned',
        sessionId: 'prov-1',
      });

      const port = host.controlPort();
      const result = await port.capacityProvision({
        tenantId: 'tenant-1',
        planId: 'plan-1',
        targetThroughputMbps: 10,
        durationDays: 7,
      });

      expect(result).toMatchObject({ outcome: 'provisioned', sessionId: 'prov-1' });

      // The durable audit file must exist and contain the curated event record.
      const auditFile = join(dir, 'capacity-audit.jsonl');
      expect(existsSync(auditFile)).toBe(true);
      const content = readFileSync(auditFile, 'utf8').trim();
      const lines = content.split('\n').filter((line) => line.trim().length > 0);
      expect(lines.length).toBeGreaterThan(0);

      const lastLine = lines[lines.length - 1];
      expect(lastLine).toBeDefined();
      const lastRecord = JSON.parse(lastLine!);
      expect(lastRecord.event).toBe('daemon.capacity-provision');
      expect(lastRecord.payload).toMatchObject({
        tenantId: 'tenant-1',
        planId: 'plan-1',
        outcome: 'provisioned',
        sessionId: 'prov-1',
      });

      // No secrets, credentials, or tunnel configuration in the audit record.
      const serialized = JSON.stringify(lastRecord);
      expect(serialized).not.toContain('secret');
      expect(serialized).not.toContain('credential');
      expect(serialized).not.toContain('token');
      expect(serialized).not.toContain('fencing');
      expect(serialized).not.toContain('tunnelConfig');

      // The audit file is owner-only (0600).
      expect(statSync(auditFile).mode & 0o777).toBe(0o600);
    } finally {
      delete process.env.IRP_STATE_DIR;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
