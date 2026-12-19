/**
 * End to end through the real daemon process and the production Linux composition:
 * observe -> select a trusted gateway -> establish WireGuard -> route -> verify an external
 * destination -> commit, or restore everything; then survive a restart.
 *
 * It creates interfaces and routes, so it only ever runs inside a disposable network namespace:
 *
 *   unshare -n env IRP_GATEWAY_E2E=1 IRP_REQUIRE_NETNS_E2E=1 \
 *     pnpm --filter @irp/daemon exec vitest run src/gateway-e2e.test.ts
 *
 * (after `pnpm turbo run build --filter=@irp/daemon...`). Without that it is reported as skipped,
 * and with IRP_REQUIRE_NETNS_E2E=1 an unmet requirement fails instead of skipping.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createGatewayEgressLab,
  detectGatewayEgressLabSupport,
  type GatewayEgressLab,
} from '@irp/linux-client/dist/gateway-egress-lab.js';
import { IPV6_UPLINK_RESERVED_METRIC } from '@irp/linux-client/dist/linux-uplink-failover-ipv6.js';
import { controlRequest } from '@irp/resilience-runtime';
import { LinuxTcpDestinationProbe } from '@irp/linux-client/dist/linux-destination-probe.js';

const DAEMON = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'index.js');
const requested = process.env.IRP_GATEWAY_E2E === '1';
const required = process.env.IRP_REQUIRE_NETNS_E2E === '1';
/** The scheduler's first cycle comes one 30 s interval after start. */
const CYCLE_WAIT_MS = 75_000;

/**
 * A namespace with no routes and no live interface but loopback has no network to disconnect.
 * Any real host fails this, so the test cannot run there by mistake.
 */
const isolated = (): boolean => {
  try {
    const ip = (args: string[]) =>
      JSON.parse(execFileSync('ip', ['-j', ...args], { encoding: 'utf8' }) || '[]');
    const routes = ip(['route', 'show', 'table', 'main']) as unknown[];
    const links = ip(['link', 'show']) as { ifname: string; flags: string[] }[];
    return routes.length === 0 && links.every((l) => l.ifname === 'lo' || !l.flags.includes('UP'));
  } catch {
    return false;
  }
};

type Uplink = GatewayEgressLab['uplinks'][number];

interface Health {
  lifecycle: string;
  scheduler: { runsTotal: number; failedTotal: number };
  configurationErrors: string[];
  gatewaySelection: {
    configured: boolean;
    committedGatewayId?: string;
    connectedGatewayId?: string;
    operationalGatewayId?: string;
    selectedGatewayId?: string;
  };
  tunnel: { configured: boolean; connected: boolean };
  recovery: { lastStartupGatewayRecovery: { outcome: string; operational?: boolean } | null };
}
interface Decision {
  outcome: string;
  mode?: string;
  [key: string]: unknown;
}

const cleanup: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
}, 60_000);

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function setUp(
  options: Parameters<typeof createGatewayEgressLab>[0] = {},
): Promise<{ lab: GatewayEgressLab; dir: string; env: NodeJS.ProcessEnv }> {
  const lab = await createGatewayEgressLab(options);
  const dir = mkdtempSync(join(tmpdir(), 'irp-daemon-gw-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  cleanup.push(() => lab.teardown());
  // Never let this test reach a real systemd-resolved, even by accident.
  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(
    join(bin, 'resolvectl'),
    `#!/bin/sh\necho "$@" >> '${join(dir, 'resolvectl.calls')}'\nexit 1\n`,
  );
  chmodSync(join(bin, 'resolvectl'), 0o755);
  const env: NodeJS.ProcessEnv = {
    PATH: `${bin}:${process.env.PATH ?? ''}`,
    HOME: dir,
    ...lab.environment,
    IRP_RUNTIME_MODE: 'live',
    IRP_ENABLE_LIVE_ROUTE_MUTATION: 'true',
    IRP_RUNTIME_ENABLED: '1',
    IRP_STATE_DIR: join(dir, 'state'),
    IRP_CONTROL_SOCKET: join(dir, 'run', 'irp.sock'),
    IRP_GATEWAY_SELECTION_ENABLED: '1',
    IRP_GATEWAY_TRUSTED_SOURCE_IDS: `linux-host:${lab.underlayInterface}`,
    IRP_GATEWAY_DESTINATION_HOST: lab.destination,
    IRP_GATEWAY_DESTINATION_PORT: String(lab.destinationPort),
  };
  return { lab, dir, env };
}

async function startDaemon(env: NodeJS.ProcessEnv) {
  const child: ChildProcess = spawn(process.execPath, [DAEMON], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout?.on('data', (chunk) => (logs += String(chunk)));
  child.stderr?.on('data', (chunk) => (logs += String(chunk)));
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  const stop = async (signal: NodeJS.Signals) => {
    if (child.exitCode === null && child.signalCode === null) child.kill(signal);
    await exited;
  };
  cleanup.push(() => stop('SIGKILL'));
  const socket = env.IRP_CONTROL_SOCKET!;
  const get = <T>(path: string) =>
    controlRequest(socket, 'GET', path, undefined, 10_000) as Promise<T>;
  const health = () => get<Health>('/v1/health');
  const until = async <T>(
    what: string,
    probe: () => Promise<T | undefined>,
    ms: number,
  ): Promise<T> => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) break;
      const value = await probe().catch(() => undefined);
      if (value !== undefined) return value;
      await delay(500);
    }
    throw new Error(`timed out waiting for ${what}\n${logs.slice(-6000)}\n${await diagnostics()}`);
  };
  // What a failing run needs to be understood from its CI log alone: the daemon's own view (gateway
  // status, latest decisions) and the kernel's (addresses, routes, WireGuard), with no key material.
  const diagnostics = async (): Promise<string> => {
    const parts: string[] = [];
    const tryJson = async (label: string, path: string) => {
      try {
        const value = await get<unknown>(path);
        const text = JSON.stringify(Array.isArray(value) ? value.slice(-3) : value);
        parts.push(`--- ${label}: ${text.slice(0, 3000)}`);
      } catch (error) {
        parts.push(
          `--- ${label}: unavailable (${error instanceof Error ? error.message : String(error)})`,
        );
      }
    };
    await tryJson('GET /v1/gateway', '/v1/gateway');
    try {
      const current = await health();
      const uplink = (current as Health & { uplinkFailover?: Record<string, unknown> })
        .uplinkFailover;
      parts.push(`--- runtime scheduler: ${JSON.stringify(current.scheduler)}`);
      parts.push(
        `--- runtime authorization: ${JSON.stringify((current as Health & { authorization?: unknown }).authorization)}`,
      );
      parts.push(`--- uplink failover status: ${JSON.stringify(uplink)}`);
    } catch (error) {
      parts.push(
        `--- runtime health: unavailable (${error instanceof Error ? error.message : String(error)})`,
      );
    }
    try {
      const records = await get<Decision[]>('/v1/decisions');
      const asRecord = (v: unknown): Record<string, unknown> =>
        v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
      const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
      const projected = records.slice(-10).map((record) => {
        const value = asRecord(record);
        const observations = asArray(asRecord(value.observations).observations);
        return {
          id: value.id,
          correlationId: value.correlationId,
          outcome: value.outcome,
          runtimeStateBefore: value.runtimeStateBefore,
          runtimeStateAfter: value.runtimeStateAfter,
          egressObservations: observations
            .map(asRecord)
            .filter(
              (entry) =>
                typeof entry.metric === 'string' &&
                ['destination_egress_reachable', 'quality_score', 'internet_connectivity'].includes(
                  entry.metric,
                ),
            )
            .map((entry) => ({
              metric: entry.metric,
              value: entry.value,
              status: entry.status,
              source: entry.source,
              metadata: entry.metadata,
              freshnessMs: entry.freshnessMs,
            })),
          incidents: asArray(value.incidents)
            .map(asRecord)
            .map((incident) => ({
              rootCause: incident.rootCause,
              classification: incident.classification,
              confidence: incident.confidence,
              evidence: incident.evidence,
            })),
          candidates: asArray(value.candidates)
            .map(asRecord)
            .map((candidate) => ({
              intent: candidate.intent,
              source: candidate.source,
              confidence: candidate.confidence,
              expectedBenefit: candidate.expectedBenefit,
              risk: candidate.risk,
              metadata: candidate.metadata,
              rejectionReasons: candidate.rejectionReasons,
            })),
          selectedPlan: (() => {
            const plan = asRecord(value.selectedPlan);
            const action = asRecord(plan.selectedAction);
            return Object.keys(plan).length
              ? {
                  intent: action.intent,
                  metadata: action.metadata,
                  rejectionReasons: plan.rejectionReasons,
                  policyResult: plan.policyResult,
                }
              : null;
          })(),
          validation: value.validation,
          execution: value.executionResult,
          verification: value.verificationResult,
          recovery: value.recoveryResult,
        };
      });
      parts.push(`--- recent runtime decisions: ${JSON.stringify(projected)}`);
    } catch (error) {
      parts.push(
        `--- runtime decisions: unavailable (${error instanceof Error ? error.message : String(error)})`,
      );
    }
    for (const [file, args] of [
      ['ip', ['-br', 'addr']],
      ['ip', ['route']],
      ['wg', ['show', 'all']],
    ] as const) {
      const result = spawnSync(file, [...args], { encoding: 'utf8', timeout: 5000 });
      const text = `${result.stdout ?? ''}${result.stderr ?? ''}`.replace(
        /^[A-Za-z0-9+/]{43}=\s/gm,
        '<key>',
      );
      parts.push(`--- ${file} ${args.join(' ')}: ${text.trim().slice(0, 1500)}`);
    }
    return parts.join('\n');
  };
  await until(
    'the daemon to run',
    async () => ((await health()).lifecycle === 'running' ? true : undefined),
    40_000,
  );
  const post = <T>(path: string, body: unknown) =>
    controlRequest(socket, 'POST', path, body, 60_000) as Promise<T>;
  return {
    stop,
    health,
    until,
    get,
    post,
    decisions: () => get<Decision[]>('/v1/decisions'),
    logs: () => logs,
  };
}

describe('daemon gateway execution in a disposable network namespace', () => {
  const guard = async (skip: () => void): Promise<boolean> => {
    const support = await detectGatewayEgressLabSupport();
    const reasons = [
      ...(requested ? [] : ['IRP_GATEWAY_E2E=1 was not set']),
      ...(isolated() ? [] : ['not inside an empty network namespace (run under `unshare -n`)']),
      ...(existsSync(DAEMON) ? [] : ['the daemon is not built']),
      // Only probe for privileges where creating an interface is allowed.
      ...(requested && isolated() ? support.reasons : []),
    ];
    if (reasons.length === 0) return true;
    if (required) throw new Error(`required gateway E2E cannot run: ${reasons.join('; ')}`);
    console.warn(`[daemon gateway e2e] skipped: ${reasons.join('; ')}`);
    skip();
    return false;
  };

  it('establishes, verifies and commits a trusted gateway, and keeps it across a crash', async (ctx) => {
    if (!(await guard(() => ctx.skip()))) return;
    const { lab, dir, env } = await setUp();
    await lab.startDestinationListener();
    expect(await lab.routeGet(lab.destination)).not.toContain(lab.tunnelInterface);

    const first = await startDaemon(env);
    const before = await first.health();
    expect(before.configurationErrors).toEqual([]);
    expect(before.gatewaySelection.configured).toBe(true);
    expect(before.gatewaySelection.operationalGatewayId).toBeUndefined();
    expect(before.tunnel).toMatchObject({ configured: true, connected: false });

    const gateway = `linux-host:${lab.underlayInterface}`;
    await first.until(
      'a committed gateway',
      async () =>
        (await first.health()).gatewaySelection.committedGatewayId === gateway ? true : undefined,
      CYCLE_WAIT_MS,
    );
    const after = await first.health();
    expect(after.gatewaySelection).toMatchObject({
      connectedGatewayId: gateway,
      operationalGatewayId: gateway,
    });
    expect(after.tunnel.connected).toBe(true);
    // The decision is recorded just after the commit becomes visible, so wait for it (bounded).
    await first.until(
      'a success decision',
      async () =>
        (await first.decisions()).some((d) => d.outcome === 'success') ? true : undefined,
      15_000,
    );
    // Facts from outside the daemon: kernel route and the source address the destination saw.
    expect(await lab.routeGet(lab.destination)).toContain(`dev ${lab.tunnelInterface}`);
    expect(await lab.observedPeerAddresses()).toContain(lab.clientTunnelAddress);

    // Crash after commit: the next process must adopt, not revert.
    await first.stop('SIGKILL');
    const second = await startDaemon(env);
    const restarted = await second.health();
    expect(restarted.recovery.lastStartupGatewayRecovery).toMatchObject({ outcome: 'restored' });
    expect(restarted.gatewaySelection.committedGatewayId).toBe(gateway);
    expect(restarted.tunnel.connected).toBe(true);
    expect(await lab.routeGet(lab.destination)).toContain(`dev ${lab.tunnelInterface}`);

    // A graceful service restart keeps it too.
    await second.stop('SIGTERM');
    expect(await lab.routeGet(lab.destination)).toContain(`dev ${lab.tunnelInterface}`);
    const third = await startDaemon(env);
    expect((await third.health()).recovery.lastStartupGatewayRecovery).toMatchObject({
      outcome: 'restored',
    });
    expect(existsSync(join(dir, 'resolvectl.calls'))).toBe(false);
    await third.stop('SIGTERM');
  }, 300_000);

  it('restores route and tunnel when the destination cannot be verified, and keeps cycling', async (ctx) => {
    if (!(await guard(() => ctx.skip()))) return;
    const { lab, dir, env } = await setUp();
    // Tunnel and peer are real and healthy; nothing serves the destination.
    const before = await lab.routeGet(lab.destination);
    const daemon = await startDaemon(env);
    await daemon.until(
      'two scheduled cycles',
      async () => {
        const health = await daemon.health();
        return health.scheduler.runsTotal >= 2 && (await daemon.decisions()).length >= 2
          ? true
          : undefined;
      },
      CYCLE_WAIT_MS + 45_000,
    );
    const health = await daemon.health();
    const outcomes = (await daemon.decisions()).map((d) => d.outcome);
    expect(outcomes).not.toContain('success');
    expect(outcomes.filter((o) => o === 'recovered').length).toBeGreaterThanOrEqual(2);
    expect(health.scheduler.failedTotal).toBe(0);
    expect(health.gatewaySelection.committedGatewayId).toBeUndefined();
    expect(health.gatewaySelection.operationalGatewayId).toBeUndefined();
    expect(health.tunnel.connected).toBe(false);
    expect(await lab.routeGet(lab.destination)).toBe(before);
    expect(await lab.clientWireguard(['dump']).catch(() => 'absent')).toBe('absent');
    expect(existsSync(join(dir, 'state', 'gateway-transaction.json'))).toBe(false);
    expect(existsSync(join(dir, 'resolvectl.calls'))).toBe(false);
    await daemon.stop('SIGTERM');
  }, 240_000);

  it('reverts a gateway that was established but never committed when the process died', async (ctx) => {
    if (!(await guard(() => ctx.skip()))) return;
    const { lab, dir, env } = await setUp();
    await lab.startDestinationListener();
    const before = await lab.routeGet(lab.destination);
    // The production composition applies the gateway, then the process ends before any commit.
    const script = `
      const { createRuntimeDaemonHost } = await import(${JSON.stringify(DAEMON)});
      const host = createRuntimeDaemonHost();
      await host.initialize();
      await host.gatewaySelection.synchronize();
      const receipt = await host.gatewaySelection.apply('linux-host:${lab.underlayInterface}');
      if (!receipt.egressVerified) process.exit(2);
      process.kill(process.pid, 'SIGKILL');
    `;
    const signal = await new Promise<NodeJS.Signals | number | null>((resolve) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
        env,
        stdio: 'ignore',
      });
      child.once('exit', (code, killed) => resolve(killed ?? code));
    });
    expect(signal).toBe('SIGKILL');
    expect(await lab.routeGet(lab.destination)).toContain(`dev ${lab.tunnelInterface}`);
    expect(existsSync(join(dir, 'state', 'gateway-transaction.json'))).toBe(true);

    // No scheduler: only startup recovery may act.
    const daemon = await startDaemon({ ...env, IRP_RUNTIME_ENABLED: '0' });
    const health = await daemon.health();
    expect(health.recovery.lastStartupGatewayRecovery).toMatchObject({ outcome: 'reverted' });
    expect(health.gatewaySelection.committedGatewayId).toBeUndefined();
    expect(health.tunnel.connected).toBe(false);
    expect(await lab.routeGet(lab.destination)).toBe(before);
    expect(await lab.clientWireguard(['dump']).catch(() => 'absent')).toBe('absent');
    expect(existsSync(join(dir, 'state', 'gateway-transaction.json'))).toBe(false);
    await daemon.stop('SIGTERM');
  }, 180_000);

  it('changes nothing on the host in simulation mode', async (ctx) => {
    if (!(await guard(() => ctx.skip()))) return;
    const { lab, dir, env } = await setUp();
    await lab.startDestinationListener();
    // `tentative` is the kernel's own IPv6 duplicate-address-detection flag on a fresh link-local
    // address; it clears by itself and says nothing about what the daemon changed.
    const snapshot = () =>
      ['link', 'addr', 'route'].map((object) =>
        execFileSync('ip', ['-o', object, 'show'], { encoding: 'utf8' }).replaceAll(
          ' tentative',
          '',
        ),
      );
    const before = snapshot();
    const daemon = await startDaemon({ ...env, IRP_RUNTIME_MODE: 'simulation' });
    await daemon.until(
      'a simulated cycle',
      async () => ((await daemon.decisions()).length >= 1 ? true : undefined),
      CYCLE_WAIT_MS,
    );
    expect((await daemon.decisions()).map((d) => d.outcome)).not.toContain('success');
    expect((await daemon.health()).gatewaySelection.committedGatewayId).toBeUndefined();
    await daemon.stop('SIGTERM');
    expect(snapshot()).toEqual(before);
    expect(existsSync(join(dir, 'state', 'gateway-transaction.json'))).toBe(false);
    expect(existsSync(join(dir, 'resolvectl.calls'))).toBe(false);
  }, 180_000);

  it('leaves a committed gateway alone in simulation and reverts it once trust is revoked', async (ctx) => {
    if (!(await guard(() => ctx.skip()))) return;
    const { lab, dir, env } = await setUp();
    await lab.startDestinationListener();
    const before = await lab.routeGet(lab.destination);
    const gateway = `linux-host:${lab.underlayInterface}`;
    const record = join(dir, 'state', 'gateway-transaction.json');
    const live = await startDaemon(env);
    await live.until(
      'a committed gateway',
      async () =>
        (await live.health()).gatewaySelection.committedGatewayId === gateway ? true : undefined,
      CYCLE_WAIT_MS,
    );
    await live.stop('SIGTERM');

    // `tentative` is the kernel's own IPv6 duplicate-address-detection flag on a fresh link-local
    // address; it clears by itself and says nothing about what the daemon changed.
    const snapshot = () =>
      ['link', 'addr', 'route'].map((object) =>
        execFileSync('ip', ['-o', object, 'show'], { encoding: 'utf8' }).replaceAll(
          ' tentative',
          '',
        ),
      );
    const committed = snapshot();
    const written = readFileSync(record, 'utf8');
    const simulated = await startDaemon({ ...env, IRP_RUNTIME_MODE: 'simulation' });
    await simulated.until(
      'a simulated cycle',
      async () => ((await simulated.health()).scheduler.runsTotal >= 1 ? true : undefined),
      CYCLE_WAIT_MS,
    );
    await simulated.stop('SIGTERM');
    expect(snapshot()).toEqual(committed);
    expect(readFileSync(record, 'utf8')).toBe(written);

    const revoked = await startDaemon({
      ...env,
      IRP_RUNTIME_ENABLED: '0',
      IRP_GATEWAY_TRUSTED_SOURCE_IDS: 'linux-host:not-this-one',
    });
    expect((await revoked.health()).recovery.lastStartupGatewayRecovery).toMatchObject({
      outcome: 'reverted',
    });
    expect(await lab.routeGet(lab.destination)).toBe(before);
    expect(await lab.clientWireguard(['dump']).catch(() => 'absent')).toBe('absent');
    expect(existsSync(record)).toBe(false);
    await revoked.stop('SIGTERM');
  }, 300_000);

  it('lets an operator inspect and revert a committed gateway, across restarts', async (ctx) => {
    if (!(await guard(() => ctx.skip()))) return;
    const { lab, dir, env } = await setUp();
    await lab.startDestinationListener();
    const gateway = `linux-host:${lab.underlayInterface}`;
    const record = () =>
      JSON.parse(readFileSync(join(dir, 'state', 'gateway-transaction.json'), 'utf8')) as {
        state: string;
      };
    const hostState = () =>
      ['link', 'route'].map((object) =>
        execFileSync('ip', ['-o', object, 'show'], { encoding: 'utf8' }),
      );
    const before = await lab.routeGet(lab.destination);
    const clean = hostState();
    const committed = (daemon: Awaited<ReturnType<typeof startDaemon>>) =>
      daemon.until(
        'a committed gateway',
        async () =>
          (await daemon.health()).gatewaySelection.committedGatewayId === gateway
            ? true
            : undefined,
        CYCLE_WAIT_MS,
      );
    // A cycle may hold the runtime; the daemon says so and the operator retries.
    const revert = (
      daemon: Awaited<ReturnType<typeof startDaemon>>,
      body: object = { gatewayId: gateway },
    ) =>
      daemon.until(
        'the revert to run',
        async () => {
          try {
            return await daemon.post<{ outcome: string; remaining: string[] }>(
              '/v1/gateway/revert',
              body,
            );
          } catch (error) {
            if (String(error).includes('busy:')) return undefined;
            return { outcome: String(error), remaining: [] };
          }
        },
        60_000,
      );
    const expectClean = async () => {
      expect(await lab.routeGet(lab.destination)).toBe(before);
      expect(await lab.clientWireguard(['dump']).catch(() => 'absent')).toBe('absent');
      expect(hostState()).toEqual(clean);
    };

    const first = await startDaemon(env);
    await committed(first);
    const inspected = await first.get<{ record: { revision: string } }>('/v1/gateway');
    expect(inspected).toMatchObject({
      revertAuthorized: true,
      record: { state: 'committed', gatewayId: gateway, interfaceName: lab.tunnelInterface },
      interface: 'owned',
      destinationUsesTunnel: true,
      routes: expect.arrayContaining([
        expect.objectContaining({ role: 'tunnel', state: 'present-or-unproven' }),
      ]),
    });
    const live = hostState();
    expect((await revert(first, { gatewayId: 'linux-host:nope' })).outcome).toContain(
      'gateway-mismatch',
    );
    expect((await revert(first, { gatewayId: gateway, revision: 'stale' })).outcome).toContain(
      'stale-revision',
    );
    expect(hostState()).toEqual(live);

    expect(
      await revert(first, { gatewayId: gateway, revision: inspected.record.revision }),
    ).toMatchObject({
      outcome: 'reverted',
      remaining: [],
    });
    await expectClean();
    expect(record().state).toBe('held');
    expect((await revert(first)).outcome).toBe('already-reverted');
    // Live cycles keep running and must not bring it back.
    const runs = (await first.health()).scheduler.runsTotal;
    await first.until(
      'another scheduled cycle',
      async () => ((await first.health()).scheduler.runsTotal >= runs + 1 ? true : undefined),
      CYCLE_WAIT_MS,
    );
    await delay(5_000);
    await expectClean();

    await first.stop('SIGKILL');
    const second = await startDaemon(env);
    expect((await second.health()).recovery.lastStartupGatewayRecovery).toMatchObject({
      outcome: 'held',
    });
    expect((await revert(second)).outcome).toBe('already-reverted');
    await expectClean();
    await second.post('/v1/gateway/resume', { gatewayId: gateway });
    await committed(second);

    // A gateway adopted by a new process can be reverted just the same.
    await second.stop('SIGKILL');
    const third = await startDaemon(env);
    expect((await third.health()).recovery.lastStartupGatewayRecovery).toMatchObject({
      outcome: 'restored',
    });
    expect((await revert(third)).outcome).toBe('reverted');
    await expectClean();
    await third.stop('SIGTERM');
  }, 420_000);

  it('refuses to remove an interface of the same name that it does not own', async (ctx) => {
    if (!(await guard(() => ctx.skip()))) return;
    const { lab, env } = await setUp();
    await lab.startDestinationListener();
    const gateway = `linux-host:${lab.underlayInterface}`;
    const first = await startDaemon(env);
    await first.until(
      'a committed gateway',
      async () =>
        (await first.health()).gatewaySelection.committedGatewayId === gateway ? true : undefined,
      CYCLE_WAIT_MS,
    );
    await first.stop('SIGTERM');
    // Someone else now uses the interface name.
    execFileSync('ip', ['link', 'del', 'dev', lab.tunnelInterface]);
    execFileSync('ip', ['link', 'add', lab.tunnelInterface, 'type', 'bridge']);
    cleanup.push(() => execFileSync('ip', ['link', 'del', 'dev', lab.tunnelInterface]));
    execFileSync('ip', ['link', 'set', lab.tunnelInterface, 'up']);
    execFileSync('ip', [
      'route',
      'add',
      `${lab.destination}/32`,
      'dev',
      lab.tunnelInterface,
      'metric',
      '10',
    ]);

    const second = await startDaemon({ ...env, IRP_RUNTIME_ENABLED: '0' });
    await expect(second.post('/v1/gateway/revert', { gatewayId: gateway })).rejects.toThrow(
      /foreign-interface/,
    );
    expect(
      execFileSync('ip', ['-o', 'link', 'show', lab.tunnelInterface], { encoding: 'utf8' }),
    ).toContain(lab.tunnelInterface);
    expect(execFileSync('ip', ['route', 'show', lab.destination], { encoding: 'utf8' })).toContain(
      lab.tunnelInterface,
    );
    await second.stop('SIGTERM');
  }, 300_000);

  it('moves to the other uplink when the preferred one fails upstream with its link still up', async (ctx) => {
    if (!(await guard(() => ctx.skip()))) return;
    const { lab, env } = await setUp({ dualUplink: true });
    await lab.startDestinationListener();
    const [primary, secondary] = lab.uplinks as [Uplink, Uplink];
    const ids = [primary, secondary].map((u) => `linux-host:${u.interfaceName}`);
    const endpoint = env.IRP_WIREGUARD_ENDPOINT_HOST!;
    const daemon = await startDaemon({ ...env, IRP_GATEWAY_TRUSTED_SOURCE_IDS: ids.join(',') });
    const committedOn = (id: string, ms: number) =>
      daemon.until(
        `a gateway committed on ${id}`,
        async () =>
          (await daemon.health()).gatewaySelection.operationalGatewayId === id ? true : undefined,
        ms,
      );

    // The preferred (lower metric) uplink is used first.
    await committedOn(ids[0]!, CYCLE_WAIT_MS);
    expect(await lab.routeGet(endpoint)).toContain(`dev ${primary.interfaceName}`);

    // Carrier and the default route stay; only the path beyond the next hop dies.
    await lab.failUpstream(primary.interfaceName);
    await committedOn(ids[1]!, 3 * CYCLE_WAIT_MS);
    expect(await lab.routeGet(endpoint)).toContain(`dev ${secondary.interfaceName}`);
    expect(await lab.routeGet(lab.destination)).toContain(`dev ${lab.tunnelInterface}`);
    expect((await lab.observedPeerAddresses()).length).toBeGreaterThan(0);

    // A restart keeps the choice, including the endpoint route.
    await daemon.stop('SIGKILL');
    const second = await startDaemon({
      ...env,
      IRP_GATEWAY_TRUSTED_SOURCE_IDS: ids.join(','),
      IRP_RUNTIME_ENABLED: '0',
    });
    expect((await second.health()).recovery.lastStartupGatewayRecovery).toMatchObject({
      outcome: 'restored',
      operational: true,
    });
    expect(await lab.routeGet(endpoint)).toContain(`dev ${secondary.interfaceName}`);
    await second.stop('SIGTERM');

    // Revoking trust removes the tunnel route, the interface and the endpoint route.
    const revoked = await startDaemon({
      ...env,
      IRP_RUNTIME_ENABLED: '0',
      IRP_GATEWAY_TRUSTED_SOURCE_IDS: 'linux-host:none',
    });
    expect(execFileSync('ip', ['route', 'show', endpoint], { encoding: 'utf8' }).trim()).toBe('');
    expect(await lab.clientWireguard(['dump']).catch(() => 'absent')).toBe('absent');
    await revoked.stop('SIGTERM');
  }, 600_000);

  it('leaves an uplink whose link goes down, although the kernel already dropped its routes', async (ctx) => {
    if (!(await guard(() => ctx.skip()))) return;
    const { lab, env } = await setUp({ dualUplink: true });
    await lab.startDestinationListener();
    const [primary, secondary] = lab.uplinks as [Uplink, Uplink];
    const ids = [primary, secondary].map((u) => `linux-host:${u.interfaceName}`);
    const endpoint = env.IRP_WIREGUARD_ENDPOINT_HOST!;
    const daemon = await startDaemon({ ...env, IRP_GATEWAY_TRUSTED_SOURCE_IDS: ids.join(',') });
    const committedOn = (id: string) =>
      daemon.until(
        `a gateway committed on ${id}`,
        async () =>
          (await daemon.health()).gatewaySelection.operationalGatewayId === id ? true : undefined,
        3 * CYCLE_WAIT_MS,
      );
    await committedOn(ids[0]!);

    execFileSync('ip', ['link', 'set', primary.interfaceName, 'down']);
    await committedOn(ids[1]!);
    expect(await lab.routeGet(endpoint)).toContain(`dev ${secondary.interfaceName}`);
    expect(await lab.routeGet(lab.destination)).toContain(`dev ${lab.tunnelInterface}`);
    await daemon.stop('SIGTERM');
  }, 600_000);
});

/**
 * Local uplink failover: the host's IPv4 default route moves from an uplink that stopped reaching
 * the probe target to one that still does. No tunnel and no gateway: only two existing uplinks.
 */
describe('daemon uplink failover in a disposable network namespace', () => {
  const guard = async (skip: () => void): Promise<boolean> => {
    const support = await detectGatewayEgressLabSupport({ tunnel: false });
    const reasons = [
      ...(requested ? [] : ['IRP_GATEWAY_E2E=1 was not set']),
      ...(isolated() ? [] : ['not inside an empty network namespace (run under `unshare -n`)']),
      ...(existsSync(DAEMON) ? [] : ['the daemon is not built']),
      ...(requested && isolated() ? support.reasons : []),
    ];
    if (reasons.length === 0) return true;
    if (required) throw new Error(`required uplink failover E2E cannot run: ${reasons.join('; ')}`);
    console.warn(`[daemon uplink failover e2e] skipped: ${reasons.join('; ')}`);
    skip();
    return false;
  };

  async function setUpUplinks() {
    const lab = await createGatewayEgressLab({ dualUplink: true, uplinksOnly: true });
    const dir = mkdtempSync(join(tmpdir(), 'irp-daemon-uplink-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    cleanup.push(() => lab.teardown());
    await lab.startDestinationListener();
    const [primary, secondary] = lab.uplinks as [Uplink, Uplink];
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? '',
      HOME: dir,
      IRP_RUNTIME_MODE: 'live',
      IRP_ENABLE_LIVE_ROUTE_MUTATION: 'true',
      IRP_RUNTIME_ENABLED: '1',
      IRP_STATE_DIR: join(dir, 'state'),
      IRP_CONTROL_SOCKET: join(dir, 'run', 'irp.sock'),
      IRP_UPLINK_FAILOVER_ENABLED: '1',
      IRP_UPLINK_FAILOVER_INTERFACES: `${primary.interfaceName},${secondary.interfaceName}`,
      IRP_UPLINK_FAILOVER_PROBE_HOST: lab.destination,
      IRP_UPLINK_FAILOVER_PROBE_PORT: String(lab.destinationPort),
      IRP_UPLINK_FAILOVER_PROBE_TIMEOUT_MS: '2000',
    };
    const defaultRoutes = () =>
      JSON.parse(
        execFileSync('ip', ['-j', '-4', 'route', 'show', 'default'], { encoding: 'utf8' }) || '[]',
      ) as {
        dev: string;
        gateway?: string;
        metric: number;
        protocol?: string;
      }[];
    const preferredDev = () => [...defaultRoutes()].sort((a, b) => a.metric - b.metric)[0]?.dev;
    return { lab, dir, env, primary, secondary, defaultRoutes, preferredDev };
  }

  it('moves the default route to the working uplink when the preferred one loses upstream', async (ctx) => {
    if (!(await guard(() => ctx.skip()))) return;
    const { lab, env, primary, secondary, defaultRoutes, preferredDev } = await setUpUplinks();
    expect(preferredDev()).toBe(primary.interfaceName);
    const daemon = await startDaemon(env);
    expect((await daemon.health()).configurationErrors).toEqual([]);
    // Healthy: nothing is changed, and IRP owns no route.
    await delay(CYCLE_WAIT_MS);
    expect(defaultRoutes().filter((r) => r.protocol === '250')).toEqual([]);

    // The link and carrier stay up; only the upstream beyond the next hop is gone.
    await lab.failUpstream(primary.interfaceName);
    await daemon.until(
      'the default route to move to the secondary uplink',
      async () => (preferredDev() === secondary.interfaceName ? true : undefined),
      4 * CYCLE_WAIT_MS,
    );
    const owned = defaultRoutes().find((r) => r.protocol === '250');
    expect(owned).toMatchObject({ dev: secondary.interfaceName, metric: 10 });
    // Both native routes are untouched.
    expect(
      defaultRoutes()
        .filter((r) => r.protocol !== '250')
        .map((r) => [r.dev, r.metric])
        .sort(),
    ).toEqual(
      [
        [primary.interfaceName, 100],
        [secondary.interfaceName, 200],
      ].sort(),
    );
    // Proven from outside: the target is reachable through the host's own routing.
    expect(await lab.routeGet(lab.destination)).toContain(`dev ${secondary.interfaceName}`);
    await daemon.stop('SIGTERM');
  }, 600_000);

  type UplinkHealth = Health & {
    uplinkFailover: {
      configured: boolean;
      activeUplink?: string;
      owned?: { interfaceName: string; metric: number };
      blocker?: string;
      uplinks?: { interfaceName: string; reachable?: boolean; consecutiveSuccesses?: number }[];
      failback?: { enabled: boolean; preferredUplink: string; eligible: boolean };
    };
  };
  const ownedRoutes = (routes: { protocol?: string }[]) =>
    routes.filter((r) => r.protocol === '250');
  const intentOf = (d: Decision) =>
    (d as { selectedPlan?: { selectedAction?: { intent?: string } } }).selectedPlan?.selectedAction
      ?.intent;
  const routeChangesApplied = async (daemon: Awaited<ReturnType<typeof startDaemon>>) =>
    (await daemon.decisions()).filter(
      (d) => intentOf(d) === 'route_change' && d.outcome === 'success',
    );

  it('rolls the default route back when the new path cannot be verified, and keeps cycling', async (ctx) => {
    if (!(await guard(() => ctx.skip()))) return;
    const { lab, env, primary, secondary, defaultRoutes } = await setUpUplinks();
    const before = JSON.stringify(defaultRoutes());
    const secondaryAddress = '10.201.0.1';

    // Control measurement: prove that the interface-bound probe and peer listener work before
    // introducing policy rules. The same probe is repeated after the rules are installed below.
    const baselineSecondaryProbe = await new LinuxTcpDestinationProbe({
      port: lab.destinationPort,
      timeoutMs: 2_000,
      interfaceName: secondary.interfaceName,
    }).probe(lab.destination);
    expect(['connected', 'refused']).toContain(baselineSecondaryProbe.outcome);

    // A bound probe names its output interface, so it can be steered by an `oif` rule, whereas the
    // verification of the changed default route is not bound. Bound probes through the secondary
    // succeed; unbound traffic to the target is prohibited, so the new default route cannot be proved.
    execFileSync('ip', [
      'route',
      'add',
      'default',
      'via',
      secondary.nextHop,
      'dev',
      secondary.interfaceName,
      'table',
      '102',
    ]);
    execFileSync('ip', [
      'rule',
      'add',
      'priority',
      '10',
      'oif',
      secondary.interfaceName,
      'lookup',
      '102',
    ]);
    // Replies arrive on the secondary. A strict reverse-path filter (rp_filter=2, the default on
    // GitHub runners) looks the reply's source up with the local address as the lookup source and
    // would hit the prohibit rule below, silently dropping the reply. Lookups made from the
    // secondary's own address use the same table; the unbound verification has no source yet.
    execFileSync('ip', [
      'rule',
      'add',
      'priority',
      '9',
      'from',
      secondaryAddress,
      'to',
      `${lab.destination}/32`,
      'lookup',
      '102',
    ]);
    execFileSync('ip', [
      'rule',
      'add',
      'priority',
      '50',
      'to',
      `${lab.destination}/32`,
      'prohibit',
    ]);
    cleanup.push(() => {
      for (const args of [
        ['rule', 'del', 'priority', '9'],
        ['rule', 'del', 'priority', '10'],
        ['rule', 'del', 'priority', '50'],
      ])
        spawnSync('ip', args);
    });

    // Prove the fault-injection rules before involving IRP. The interface-bound secondary probe
    // must reach the listener, while ordinary destination traffic must be rejected by the
    // explicit prohibit rule. This prevents a broken test topology from masquerading as a
    // successful fail-closed rollback.
    const secondaryProbe = await new LinuxTcpDestinationProbe({
      port: lab.destinationPort,
      timeoutMs: 2_000,
      interfaceName: secondary.interfaceName,
    }).probe(lab.destination);
    const diagnostic = (file: string, args: string[]): string => {
      const result = spawnSync(file, args, { encoding: 'utf8' });
      return JSON.stringify({
        status: result.status,
        stdout: result.stdout?.trim(),
        stderr: result.stderr?.trim(),
      });
    };
    const secondaryProbeDiagnostics = {
      probe: secondaryProbe,
      rules: diagnostic('ip', ['-4', 'rule', 'show']),
      mainRoutes: diagnostic('ip', ['-4', 'route', 'show', 'table', 'main']),
      probeRoutes: diagnostic('ip', ['-4', 'route', 'show', 'table', '102']),
      boundRouteLookup: diagnostic('ip', [
        '-4',
        'route',
        'get',
        lab.destination,
        'oif',
        secondary.interfaceName,
      ]),
      unboundRouteLookup: diagnostic('ip', ['-4', 'route', 'get', lab.destination]),
      rpFilterAll: diagnostic('sysctl', ['-n', 'net.ipv4.conf.all.rp_filter']),
      rpFilterDefault: diagnostic('sysctl', ['-n', 'net.ipv4.conf.default.rp_filter']),
      rpFilterSecondary: diagnostic('sysctl', [
        '-n',
        `net.ipv4.conf.${secondary.interfaceName}.rp_filter`,
      ]),
      neighbors: diagnostic('ip', ['neigh', 'show', 'dev', secondary.interfaceName]),
      linkCounters: diagnostic('ip', ['-s', 'link', 'show', 'dev', secondary.interfaceName]),
      observedPeerAddresses: await lab.observedPeerAddresses(),
      peerAddresses: await lab.peer(['ip', '-4', '-j', 'addr', 'show']),
      peerRoutes: await lab.peer(['ip', '-4', 'route', 'show', 'table', 'main']),
      peerRouteToSecondarySource: await lab.peer(['ip', '-4', 'route', 'get', '10.201.0.1']),
      peerRules: await lab.peer(['ip', '-4', 'rule', 'show']),
      peerRpFilterAll: await lab.peer(['sysctl', '-n', 'net.ipv4.conf.all.rp_filter']),
      peerRpFilterSecondary: await lab.peer(['sysctl', '-n', 'net.ipv4.conf.irpu3.rp_filter']),
      peerFirewall: await lab.peer(['nft', 'list', 'ruleset']),
      peerListeningSockets: await lab.peer(['ss', '-ltnp']),
      peerTcpStates: await lab.peer(['ss', '-tn']),
    };
    expect(['connected', 'refused'], JSON.stringify(secondaryProbeDiagnostics)).toContain(
      secondaryProbe.outcome,
    );
    const unboundProbe = await new LinuxTcpDestinationProbe({
      port: lab.destinationPort,
      timeoutMs: 2_000,
    }).probe(lab.destination);
    expect(unboundProbe).toMatchObject({ outcome: 'error', code: 'EACCES' });

    const daemon = await startDaemon(env);
    await lab.failUpstream(primary.interfaceName);
    // Confirm only the preferred underlay is broken; the secondary is still independently usable.
    const primaryAfterFailure = await new LinuxTcpDestinationProbe({
      port: lab.destinationPort,
      timeoutMs: 2_000,
      interfaceName: primary.interfaceName,
    }).probe(lab.destination);
    expect(['timeout', 'unreachable', 'error']).toContain(primaryAfterFailure.outcome);
    const secondaryAfterFailure = await new LinuxTcpDestinationProbe({
      port: lab.destinationPort,
      timeoutMs: 2_000,
      interfaceName: secondary.interfaceName,
    }).probe(lab.destination);
    expect(['connected', 'refused']).toContain(secondaryAfterFailure.outcome);
    await daemon.until(
      'a route change that failed verification',
      async () =>
        (await daemon.decisions()).some(
          (d) =>
            intentOf(d) === 'route_change' && d.outcome !== 'success' && d.outcome !== 'simulated',
        )
          ? true
          : undefined,
      4 * CYCLE_WAIT_MS,
    );
    // Rolled back: no IRP route remains and both native routes are exactly as before.
    expect(JSON.stringify(defaultRoutes())).toBe(before);
    expect(ownedRoutes(defaultRoutes())).toEqual([]);
    // The daemon keeps cycling and did not report a change it could not prove.
    const runs = (await daemon.health()).scheduler.runsTotal;
    await daemon.until(
      'another scheduler cycle',
      async () => ((await daemon.health()).scheduler.runsTotal > runs ? true : undefined),
      2 * CYCLE_WAIT_MS,
    );
    expect(await routeChangesApplied(daemon)).toEqual([]);
    expect(ownedRoutes(defaultRoutes())).toEqual([]);
    await daemon.stop('SIGTERM');
  }, 600_000);

  it('keeps the failed-over default route across a crash and does not fail back by itself', async (ctx) => {
    if (!(await guard(() => ctx.skip()))) return;
    const { lab, env, primary, secondary, defaultRoutes, preferredDev } = await setUpUplinks();
    const first = await startDaemon(env);
    await lab.failUpstream(primary.interfaceName);
    await first.until(
      'the default route to move to the secondary uplink',
      async () => (preferredDev() === secondary.interfaceName ? true : undefined),
      4 * CYCLE_WAIT_MS,
    );
    const owned = JSON.stringify(ownedRoutes(defaultRoutes()));
    expect(owned).toContain(secondary.interfaceName);

    // The kernel route is observable as soon as the executor applies it, while the runtime
    // appends the successful decision immediately after the transaction completes. Wait for
    // that durable evidence before SIGKILL; reading it in the same tick as the route change races
    // the decision-store append and can intermittently return an empty list.
    await first.until(
      'the successful route-change decision to be recorded',
      async () => {
        const applied = await routeChangesApplied(first);
        return applied.length > 0 ? applied : undefined;
      },
      15_000,
    );
    const appliedBefore = (await routeChangesApplied(first)).length;
    expect(appliedBefore).toBeGreaterThan(0);

    // Crash, and the primary uplink recovers while the daemon is down.
    await first.stop('SIGKILL');
    await lab.restoreUpstream();
    const second = await startDaemon(env);
    await delay(2 * CYCLE_WAIT_MS);
    // Adopted, not reverted, not re-applied, and the recovered primary does not take the route back.
    expect(JSON.stringify(ownedRoutes(defaultRoutes()))).toBe(owned);
    expect(preferredDev()).toBe(secondary.interfaceName);
    expect(await routeChangesApplied(second)).toHaveLength(appliedBefore);
    const health = (await second.health()) as UplinkHealth;
    expect(health.uplinkFailover).toMatchObject({
      configured: true,
      activeUplink: secondary.interfaceName,
      owned: { interfaceName: secondary.interfaceName, metric: 10 },
    });
    expect(health.uplinkFailover.uplinks?.every((u) => u.reachable === true)).toBe(true);
    await second.stop('SIGTERM');
  }, 900_000);

  it('returns to the preferred uplink only after opt-in failback stability gates pass', async (ctx) => {
    if (!(await guard(() => ctx.skip()))) return;
    const { lab, env, primary, secondary, defaultRoutes, preferredDev } = await setUpUplinks();
    env.IRP_UPLINK_FAILBACK_ENABLED = '1';
    env.IRP_UPLINK_FAILBACK_SUCCESS_THRESHOLD = '2';
    env.IRP_UPLINK_FAILBACK_MIN_DWELL_MS = '0';

    const daemon = await startDaemon(env);
    expect((await daemon.health()).configurationErrors).toEqual([]);
    await lab.failUpstream(primary.interfaceName);
    await daemon.until(
      'the default route to fail over to the secondary uplink',
      async () => (preferredDev() === secondary.interfaceName ? true : undefined),
      4 * CYCLE_WAIT_MS,
    );
    expect(defaultRoutes().find((route) => route.protocol === '250')).toMatchObject({
      dev: secondary.interfaceName,
      metric: 10,
    });

    await lab.restoreUpstream();
    await daemon.until(
      'the default route to fail back to the recovered preferred uplink',
      async () => (preferredDev() === primary.interfaceName ? true : undefined),
      6 * CYCLE_WAIT_MS,
    );
    // The kernel route moves when the change is applied; its decision is recorded only after the
    // change was verified. Wait for that record instead of racing it (a slow runner lost this race).
    await daemon.until(
      'both route changes to be recorded as verified decisions',
      async () => ((await routeChangesApplied(daemon)).length >= 2 ? true : undefined),
      CYCLE_WAIT_MS,
    );

    expect(defaultRoutes().find((route) => route.protocol === '250')).toMatchObject({
      dev: primary.interfaceName,
      metric: 10,
    });
    expect(await lab.routeGet(lab.destination)).toContain(`dev ${primary.interfaceName}`);
    const decisions = await daemon.decisions();
    const appliedRouteChanges = decisions.filter(
      (decision) => intentOf(decision) === 'route_change' && decision.outcome === 'success',
    );
    const decisionAudit = decisions.map((decision) => {
      const record = decision as Decision & {
        executionResult?: { status?: string };
        verificationResult?: { status?: string };
        recoveryResult?: { status?: string };
        selectedPlan?: { selectedAction?: { source?: string } };
      };
      return {
        outcome: record.outcome,
        intent: intentOf(record),
        actionSource: record.selectedPlan?.selectedAction?.source,
        execution: record.executionResult?.status,
        verification: record.verificationResult?.status,
        recovery: record.recoveryResult?.status,
      };
    });
    expect(
      appliedRouteChanges.length,
      `expected two verified route-change decisions; audit=${JSON.stringify(decisionAudit)}`,
    ).toBeGreaterThanOrEqual(2);
    const health = (await daemon.health()) as UplinkHealth;
    expect(health.uplinkFailover).toMatchObject({
      configured: true,
      activeUplink: primary.interfaceName,
      owned: { interfaceName: primary.interfaceName, metric: 10 },
      failback: {
        enabled: true,
        preferredUplink: primary.interfaceName,
        eligible: false,
      },
    });
    await daemon.stop('SIGTERM');
  }, 900_000);

  it('rolls back a default-route change that was applied but never verified when the process died', async (ctx) => {
    if (!(await guard(() => ctx.skip()))) return;
    const { lab, dir, env, primary, secondary, defaultRoutes } = await setUpUplinks();
    const before = JSON.stringify(defaultRoutes());
    await lab.failUpstream(primary.interfaceName);
    // The production composition applies the route change; the process ends before verifying it.
    const script = `
      const { createRuntimeDaemonHost } = await import(${JSON.stringify(DAEMON)});
      const host = createRuntimeDaemonHost();
      await host.initialize();
      const plane = host.linuxPlane;
      await plane.uplinkFailover.measure();
      await plane.uplinkFailover.measure();
      await plane.connectivity.discoverResources();
      const decision = await plane.routing.decide({
        destination: { kind: 'default', value: 'default', family: 'dual' },
        connectivitySources: plane.connectivity.getAvailableSources(),
      });
      if (decision.selected?.route.interfaceName !== ${JSON.stringify(secondary.interfaceName)}) process.exit(2);
      const result = await plane.routeExecutor.applyRoutePlan(decision.plan);
      if (!result.ok) process.exit(3);
      process.kill(process.pid, 'SIGKILL');
    `;
    const signal = await new Promise<NodeJS.Signals | number | null>((resolve) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
        env,
        stdio: 'inherit',
      });
      child.once('exit', (code, killed) => resolve(killed ?? code));
    });
    expect(signal).toBe('SIGKILL');
    expect(ownedRoutes(defaultRoutes())).toHaveLength(1);
    expect(existsSync(join(dir, 'state', 'route-journal'))).toBe(true);

    // No scheduler: only startup recovery may act.
    const daemon = await startDaemon({ ...env, IRP_RUNTIME_ENABLED: '0' });
    expect(daemon.logs()).toMatch(/"rolledBack":\["[^"]+"\]/);
    expect(ownedRoutes(defaultRoutes())).toEqual([]);
    expect(JSON.stringify(defaultRoutes())).toBe(before);
    await daemon.stop('SIGTERM');
  }, 180_000);

  it('does not touch a default route it did not install, and says why', async (ctx) => {
    if (!(await guard(() => ctx.skip()))) return;
    const { lab, env, primary, defaultRoutes } = await setUpUplinks();
    // Someone else owns a default route at the metric IRP would need, through the preferred uplink.
    execFileSync('ip', [
      'route',
      'add',
      'default',
      'via',
      primary.nextHop,
      'dev',
      primary.interfaceName,
      'metric',
      '10',
    ]);
    const before = JSON.stringify(defaultRoutes());
    const daemon = await startDaemon(env);
    await lab.failUpstream(primary.interfaceName);
    const health = await daemon.until(
      'the daemon to explain why it will not manage the default route',
      async () => {
        const h = (await daemon.health()) as UplinkHealth;
        return h.uplinkFailover.blocker ? h : undefined;
      },
      3 * CYCLE_WAIT_MS,
    );
    expect(health.uplinkFailover.blocker).toContain('metric 10');
    await delay(CYCLE_WAIT_MS);
    expect(JSON.stringify(defaultRoutes())).toBe(before);
    expect(ownedRoutes(defaultRoutes())).toEqual([]);
    expect(await routeChangesApplied(daemon)).toEqual([]);
    await daemon.stop('SIGTERM');
  }, 600_000);

  it('adds no route when an uplink loses its link, because the kernel already moved the traffic', async (ctx) => {
    if (!(await guard(() => ctx.skip()))) return;
    const { env, primary, secondary, defaultRoutes, preferredDev } = await setUpUplinks();
    const daemon = await startDaemon(env);
    execFileSync('ip', ['link', 'set', primary.interfaceName, 'down']);
    await delay(2 * CYCLE_WAIT_MS);
    expect(preferredDev()).toBe(secondary.interfaceName);
    expect(ownedRoutes(defaultRoutes())).toEqual([]);
    expect(await routeChangesApplied(daemon)).toEqual([]);
    expect((await daemon.health()).scheduler.failedTotal).toBe(0);
    await daemon.stop('SIGTERM');
  }, 600_000);
});

/**
 * Local IPv6 uplink failover: two real IPv6 uplinks, an IPv6 target reachable through either
 * one, the host's IPv6 default route moved by the production daemon, and the same
 * journal/verification/rollback path as IPv4.
 */
describe('daemon IPv6 uplink failover in a disposable network namespace', () => {
  const intentOf = (decision: Decision) =>
    (decision as { selectedPlan?: { selectedAction?: { intent?: string } } }).selectedPlan
      ?.selectedAction?.intent;
  const guard = async (skip: () => void): Promise<boolean> => {
    const support = await detectGatewayEgressLabSupport({ tunnel: false });
    const reasons = [
      ...(requested ? [] : ['IRP_GATEWAY_E2E=1 was not set']),
      ...(isolated() ? [] : ['not inside an empty network namespace (run under `unshare -n`)']),
      ...(existsSync(DAEMON) ? [] : ['the daemon is not built']),
      ...(requested && isolated() ? support.reasons : []),
    ];
    if (reasons.length === 0) return true;
    if (required)
      throw new Error(`required IPv6 uplink failover E2E cannot run: ${reasons.join('; ')}`);
    console.warn(`[daemon IPv6 uplink failover e2e] skipped: ${reasons.join('; ')}`);
    skip();
    return false;
  };

  async function setUpIpv6Uplinks(failback = false) {
    const lab = await createGatewayEgressLab({
      dualUplink: true,
      uplinksOnly: true,
      addressFamily: 'ipv6',
    });
    const dir = mkdtempSync(join(tmpdir(), 'irp-daemon-uplink6-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    cleanup.push(() => lab.teardown());
    await lab.startDestinationListener();
    const [primary, secondary] = lab.uplinks as [Uplink, Uplink];
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? '',
      HOME: dir,
      IRP_RUNTIME_MODE: 'live',
      IRP_ENABLE_LIVE_ROUTE_MUTATION: 'true',
      IRP_RUNTIME_ENABLED: '1',
      IRP_STATE_DIR: join(dir, 'state'),
      IRP_CONTROL_SOCKET: join(dir, 'run', 'irp.sock'),
      IRP_UPLINK_FAILOVER_IPV6_ENABLED: '1',
      IRP_UPLINK_FAILOVER_IPV6_INTERFACES: `${primary.interfaceName},${secondary.interfaceName}`,
      IRP_UPLINK_FAILOVER_IPV6_PROBE_HOST: lab.destination,
      IRP_UPLINK_FAILOVER_IPV6_PROBE_PORT: String(lab.destinationPort),
      IRP_UPLINK_FAILOVER_IPV6_PROBE_TIMEOUT_MS: '2000',
      ...(failback
        ? {
            IRP_UPLINK_FAILBACK_IPV6_ENABLED: '1',
            IRP_UPLINK_FAILBACK_IPV6_SUCCESS_THRESHOLD: '2',
            IRP_UPLINK_FAILBACK_IPV6_MIN_DWELL_MS: '0',
          }
        : {}),
    };
    const defaultRoutes = () =>
      JSON.parse(
        execFileSync('ip', ['-j', '-6', 'route', 'show', 'default'], { encoding: 'utf8' }) || '[]',
      ) as { dev: string; gateway?: string; metric: number; protocol?: string }[];
    const preferredDev = () => [...defaultRoutes()].sort((a, b) => a.metric - b.metric)[0]?.dev;
    const routeGet = (target: string) =>
      execFileSync('ip', ['-6', 'route', 'get', target], { encoding: 'utf8' }).trim();
    return { lab, env, primary, secondary, defaultRoutes, preferredDev, routeGet };
  }

  type IPv6UplinkHealth = Health & {
    uplinkFailoverIPv6: {
      configured: boolean;
      activeUplink?: string;
      owned?: { interfaceName: string; metric: number };
      blocker?: string;
      uplinks?: { interfaceName: string; reachable?: boolean; consecutiveSuccesses?: number }[];
      failback?: { enabled: boolean; preferredUplink: string; eligible: boolean };
    };
  };

  it('moves the IPv6 default route to the working uplink when the preferred one loses upstream', async (ctx) => {
    if (!(await guard(() => ctx.skip()))) return;
    const { lab, env, primary, secondary, defaultRoutes, preferredDev, routeGet } =
      await setUpIpv6Uplinks();
    expect(preferredDev()).toBe(primary.interfaceName);
    const daemon = await startDaemon(env);
    expect((await daemon.health()).configurationErrors).toEqual([]);
    await delay(CYCLE_WAIT_MS);
    expect(defaultRoutes().filter((route) => route.protocol === '251')).toEqual([]);

    await lab.failUpstream(primary.interfaceName);
    await daemon.until(
      'the IPv6 default route to move to the secondary uplink',
      async () => (preferredDev() === secondary.interfaceName ? true : undefined),
      4 * CYCLE_WAIT_MS,
    );
    expect(defaultRoutes().find((route) => route.protocol === '251')).toMatchObject({
      dev: secondary.interfaceName,
      metric: IPV6_UPLINK_RESERVED_METRIC,
    });
    expect(
      defaultRoutes()
        .filter((route) => route.protocol !== '251')
        .map((route) => [route.dev, route.metric])
        .sort(),
    ).toEqual(
      [
        [primary.interfaceName, 100],
        [secondary.interfaceName, 200],
      ].sort(),
    );
    expect(routeGet(lab.destination)).toContain(`dev ${secondary.interfaceName}`);
    const health = (await daemon.health()) as IPv6UplinkHealth;
    expect(health.uplinkFailoverIPv6).toMatchObject({
      configured: true,
      activeUplink: secondary.interfaceName,
      owned: { interfaceName: secondary.interfaceName, metric: 60 },
    });
    await daemon.stop('SIGTERM');
  }, 600_000);

  it('rolls back an unverifiable IPv6 default-route change and keeps cycling', async (ctx) => {
    if (!(await guard(() => ctx.skip()))) return;
    const { lab, env, primary, secondary, defaultRoutes } = await setUpIpv6Uplinks();
    const before = JSON.stringify(defaultRoutes());
    // Steer verification traffic to a prohibit rule while the interface-bound probes still work.
    execFileSync('ip', [
      '-6',
      'route',
      'add',
      'default',
      'via',
      secondary.nextHop,
      'dev',
      secondary.interfaceName,
      'table',
      '102',
    ]);
    execFileSync('ip', [
      '-6',
      'rule',
      'add',
      'priority',
      '10',
      'oif',
      secondary.interfaceName,
      'lookup',
      '102',
    ]);
    execFileSync('ip', [
      '-6',
      'rule',
      'add',
      'priority',
      '50',
      'to',
      `${lab.destination}/128`,
      'prohibit',
    ]);
    cleanup.push(() => {
      for (const args of [
        ['-6', 'rule', 'del', 'priority', '10'],
        ['-6', 'rule', 'del', 'priority', '50'],
      ])
        spawnSync('ip', args);
    });
    const secondaryProbe = await new LinuxTcpDestinationProbe({
      port: lab.destinationPort,
      timeoutMs: 2_000,
      interfaceName: secondary.interfaceName,
    }).probe(lab.destination);
    expect(['connected', 'refused']).toContain(secondaryProbe.outcome);

    await lab.failUpstream(primary.interfaceName);
    const daemon = await startDaemon(env);
    await daemon.until(
      'the IPv6 route change to be rejected as unverifiable',
      async () =>
        (await daemon.decisions()).some(
          (decision) =>
            intentOf(decision) === 'route_change' &&
            decision.outcome !== 'success' &&
            decision.outcome !== 'simulated',
        )
          ? true
          : undefined,
      4 * CYCLE_WAIT_MS,
    );
    expect(JSON.stringify(defaultRoutes())).toBe(before);
    expect(defaultRoutes().filter((route) => route.protocol === '251')).toEqual([]);
    const health = (await daemon.health()) as IPv6UplinkHealth;
    expect(health.scheduler.failedTotal).toBe(0);
    await daemon.stop('SIGTERM');
  }, 600_000);

  it('returns to the preferred IPv6 uplink only after opt-in failback stability gates pass', async (ctx) => {
    if (!(await guard(() => ctx.skip()))) return;
    const { lab, env, primary, secondary, defaultRoutes, preferredDev } =
      await setUpIpv6Uplinks(true);
    const daemon = await startDaemon(env);
    expect((await daemon.health()).configurationErrors).toEqual([]);
    await lab.failUpstream(primary.interfaceName);
    await daemon.until(
      'the IPv6 default route to fail over to the secondary uplink',
      async () => (preferredDev() === secondary.interfaceName ? true : undefined),
      4 * CYCLE_WAIT_MS,
    );
    await lab.restoreUpstream();
    await daemon.until(
      'the IPv6 default route to fail back to the recovered preferred uplink',
      async () => (preferredDev() === primary.interfaceName ? true : undefined),
      6 * CYCLE_WAIT_MS,
    );
    const health = (await daemon.health()) as IPv6UplinkHealth;
    expect(health.uplinkFailoverIPv6).toMatchObject({
      configured: true,
      activeUplink: primary.interfaceName,
      owned: { interfaceName: primary.interfaceName, metric: IPV6_UPLINK_RESERVED_METRIC },
      failback: {
        enabled: true,
        preferredUplink: primary.interfaceName,
        eligible: false,
      },
    });
    expect(defaultRoutes().find((route) => route.protocol === '251')).toMatchObject({
      dev: primary.interfaceName,
      metric: IPV6_UPLINK_RESERVED_METRIC,
    });
    await daemon.stop('SIGTERM');
  }, 900_000);
});
