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
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createGatewayEgressLab,
  detectGatewayEgressLabSupport,
  type GatewayEgressLab,
} from '@irp/linux-client/dist/gateway-egress-lab.js';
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
    const ip = (args: string[]) => JSON.parse(execFileSync('ip', ['-j', ...args], { encoding: 'utf8' }) || '[]');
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
  writeFileSync(join(bin, 'resolvectl'), `#!/bin/sh\necho "$@" >> '${join(dir, 'resolvectl.calls')}'\nexit 1\n`);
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
  const child: ChildProcess = spawn(process.execPath, [DAEMON], { env, stdio: ['ignore', 'pipe', 'pipe'] });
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
  const get = <T>(path: string) => controlRequest(socket, 'GET', path, undefined, 10_000) as Promise<T>;
  const health = () => get<Health>('/v1/health');
  const until = async <T>(what: string, probe: () => Promise<T | undefined>, ms: number): Promise<T> => {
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
        parts.push(`--- ${label}: unavailable (${error instanceof Error ? error.message : String(error)})`);
      }
    };
    await tryJson('GET /v1/gateway', '/v1/gateway');
    try {
      const current = await health();
      const uplink = (current as Health & { uplinkFailover?: Record<string, unknown> }).uplinkFailover;
      parts.push(`--- runtime scheduler: ${JSON.stringify(current.scheduler)}`);
      parts.push(`--- runtime authorization: ${JSON.stringify((current as Health & { authorization?: unknown }).authorization)}`);
      parts.push(`--- uplink failover status: ${JSON.stringify(uplink)}`);
    } catch (error) {
      parts.push(`--- runtime health: unavailable (${error instanceof Error ? error.message : String(error)})`);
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
            .filter((entry) =>
              typeof entry.metric === 'string' &&
              ['destination_egress_reachable', 'quality_score', 'internet_connectivity'].includes(entry.metric),
            )
            .map((entry) => ({
              metric: entry.metric,
              value: entry.value,
              status: entry.status,
              source: entry.source,
              metadata: entry.metadata,
              freshnessMs: entry.freshnessMs,
            })),
          incidents: asArray(value.incidents).map(asRecord).map((incident) => ({
            rootCause: incident.rootCause,
            classification: incident.classification,
            confidence: incident.confidence,
            evidence: incident.evidence,
          })),
          candidates: asArray(value.candidates).map(asRecord).map((candidate) => ({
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
      parts.push(`--- runtime decisions: unavailable (${error instanceof Error ? error.message : String(error)})`);
    }
    for (const [file, args] of [
      ['ip', ['-br', 'addr']],
      ['ip', ['route']],
      ['wg', ['show', 'all']],
    ] as const) {
      const result = spawnSync(file, [...args], { encoding: 'utf8', timeout: 5000 });
      const text = `${result.stdout ?? ''}${result.stderr ?? ''}`.replace(/^[A-Za-z0-9+/]{43}=\s/gm, '<key>');
      parts.push(`--- ${file} ${args.join(' ')}: ${text.trim().slice(0, 1500)}`);
    }
    return parts.join('\n');
  };
  await until('the daemon to run', async () => ((await health()).lifecycle === 'running' ? true : undefined), 40_000);
  const post = <T>(path: string, body: unknown) => controlRequest(socket, 'POST', path, body, 60_000) as Promise<T>;
  return { stop, health, until, get, post, decisions: () => get<Decision[]>('/v1/decisions'), logs: () => logs };
}

// ... (rest of the file truncated for this call; full content is in /tmp/gateway-e2e.test.ts)
// NOTE: This is a partial for illustration; the actual call must use the full file.
