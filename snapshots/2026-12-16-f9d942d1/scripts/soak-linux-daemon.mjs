#!/usr/bin/env node
/**
 * Bounded runtime soak for the IRP daemon on Linux (#323).
 *
 * Runs the real daemon process (the built `apps/daemon/dist/index.js`, or `IRP_SOAK_DAEMON`) against
 * the dual-uplink network-namespace lab and repeats the canonical closed loop for a fixed time:
 *
 *   uplink loses upstream -> the daemon changes the default route (observation -> decision ->
 *   mutation -> destination verification -> commit) -> upstream returns -> the daemon is killed with
 *   SIGKILL -> it restarts and keeps the committed route.
 *
 * It samples the daemon's own health, memory and file descriptors the whole time, and writes a JSON
 * evidence file. It exits non-zero on any violated expectation.
 *
 * EVIDENCE LEVEL: a disposable namespace on one host. It is not physical hardware, kernel WireGuard
 * on a real uplink, or a production soak, and the report says so. It must never run on a host with a
 * real network: it refuses unless it is in an isolated namespace.
 *
 *   unshare -n env IRP_SOAK_MINUTES=30 node scripts/soak-linux-daemon.mjs
 *
 * Environment: IRP_SOAK_MINUTES (default 10), IRP_SOAK_ROUNDS_MIN (default 2),
 * IRP_SOAK_REPORT (default ./soak-report.json), IRP_SOAK_DAEMON (path to a daemon entry point).
 */
import { execFileSync, spawn } from 'node:child_process';
import { connect } from 'node:net';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const minutes = Number(process.env.IRP_SOAK_MINUTES ?? 10);
const minRounds = Number(process.env.IRP_SOAK_ROUNDS_MIN ?? 2);
const reportPath = resolve(process.env.IRP_SOAK_REPORT ?? 'soak-report.json');
const daemonEntry = resolve(process.env.IRP_SOAK_DAEMON ?? join(ROOT, 'apps/daemon/dist/index.js'));
const CYCLE_MS = 30_000; // the daemon's fixed scheduler interval
const FAILOVER_BUDGET_MS = 4 * CYCLE_MS + 30_000;
const SAMPLE_MS = 10_000;
// The lab's peer namespace must outlive the soak, including the failback scenario and teardown.
const PEER_LIFETIME_BUFFER_SECONDS = 1800;
const MIN_POSITIVE = Number.isFinite(minutes) && minutes > 0;
if (!MIN_POSITIVE) throw new Error('IRP_SOAK_MINUTES must be a positive number');

const { createGatewayEgressLab, detectGatewayEgressLabSupport } = await import(
  pathToFileURL(join(ROOT, 'packages/linux-client/dist/gateway-egress-lab.js')).href
);
const { controlRequest } = await import(
  pathToFileURL(join(ROOT, 'packages/resilience-runtime/dist/index.js')).href
);

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const violations = [];
const violate = (message) => {
  violations.push(message);
  console.error(`VIOLATION: ${message}`);
};
const log = (message) => console.log(`[soak ${new Date().toISOString()}] ${message}`);

// A namespace with no routes and no live interface but loopback has no network to disturb.
const isolated = () => {
  try {
    const ip = (args) =>
      JSON.parse(execFileSync('ip', ['-j', ...args], { encoding: 'utf8' }) || '[]');
    return (
      ip(['route', 'show', 'table', 'main']).length === 0 &&
      ip(['link', 'show']).every((l) => l.ifname === 'lo' || !l.flags.includes('UP'))
    );
  } catch {
    return false;
  }
};
if (!isolated()) {
  console.error(
    'Refusing to run: this is not an isolated network namespace (run under `unshare -n`).',
  );
  process.exit(2);
}
const support = await detectGatewayEgressLabSupport({ tunnel: false });
if (!support.supported) {
  console.error(`Lab unsupported on this host: ${support.reasons.join('; ')}`);
  process.exit(2);
}

const defaultRoutes = () =>
  JSON.parse(
    execFileSync('ip', ['-j', '-4', 'route', 'show', 'default'], { encoding: 'utf8' }) || '[]',
  );
const owned = () => defaultRoutes().filter((r) => String(r.protocol) === '250');
const carrying = () => {
  const own = owned()[0];
  if (own) return own.dev;
  return [...defaultRoutes()].sort((a, b) => a.metric - b.metric)[0]?.dev;
};

const lab = await createGatewayEgressLab({
  dualUplink: true,
  uplinksOnly: true,
  peerLifetimeSeconds: Math.ceil(minutes * 60 + PEER_LIFETIME_BUFFER_SECONDS),
});
const dir = mkdtempSync(join(tmpdir(), 'irp-soak-'));
await lab.startDestinationListener();
const [primary, secondary] = lab.uplinks;
const env = {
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
  IRP_UPLINK_FAILOVER_PROBE_TIMEOUT_MS: '900',
};

let child;
let logs = '';
const health = () => controlRequest(env.IRP_CONTROL_SOCKET, 'GET', '/v1/health', undefined, 10_000);
const startDaemon = () => {
  child = spawn(process.execPath, [daemonEntry], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (c) => (logs = (logs + c).slice(-8000)));
  child.stderr.on('data', (c) => (logs = (logs + c).slice(-8000)));
  child.once('exit', (code, signal) => {
    if (!stopping) log(`daemon exited code=${code} signal=${signal}`);
  });
};
let stopping = false;
const killDaemon = async () => {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const gone = new Promise((r) => child.once('exit', r));
  child.kill('SIGKILL');
  await gone;
};
const until = async (what, probe, ms) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = await Promise.resolve(probe()).catch(() => undefined);
    if (value !== undefined && value !== false) return value;
    await delay(1000);
  }
  throw new Error(`timed out waiting for ${what}\n${logs.slice(-3000)}`);
};
const procStats = (pid) => {
  try {
    const status = readFileSync(`/proc/${pid}/status`, 'utf8');
    const rssKb = Number(/VmRSS:\s+(\d+)/.exec(status)?.[1] ?? NaN);
    return {
      rssKb,
      fds: readdirSync(`/proc/${pid}/fd`).length,
      threads: Number(/Threads:\s+(\d+)/.exec(status)?.[1]),
    };
  } catch {
    return undefined;
  }
};

const report = {
  evidenceLevel:
    'disposable network namespace on one host (userspace-free: plain veth uplinks, no WireGuard); not physical hardware, not a production soak',
  host: {
    kernel: execFileSync('uname', ['-r'], { encoding: 'utf8' }).trim(),
    node: process.version,
  },
  daemon: daemonEntry,
  requestedMinutes: minutes,
  startedAt: new Date().toISOString(),
  rounds: [],
  samples: [],
};

const endsAt = Date.now() + minutes * 60_000;
const sampler = setInterval(async () => {
  if (!child || child.exitCode !== null || child.signalCode !== null || !child.pid) return;
  const stats = procStats(child.pid);
  try {
    const h = await health();
    report.samples.push({
      at: new Date().toISOString(),
      pid: child.pid,
      runsTotal: h.scheduler?.runsTotal,
      failedTotal: h.scheduler?.failedTotal,
      lifecycle: h.lifecycle,
      configurationErrors: h.configurationErrors?.length ?? 0,
      ...stats,
    });
    if ((h.configurationErrors?.length ?? 0) > 0)
      violate(`configuration errors: ${h.configurationErrors}`);
  } catch {
    /* during a deliberate kill/restart the socket is briefly unavailable */
  }
}, SAMPLE_MS);

// --- Controlled failback (opt-in, PR #580) -----------------------------------------------------
// One bounded scenario on the same packaged daemon, restarted with failback enabled. The default
// rounds above run with failback OFF and are unchanged. Gates: 3 consecutive successful probes on the
// preferred uplink AND 120 s on the current IRP-owned route (a restart opens a fresh dwell window).
const FAILBACK_THRESHOLD = 3;
const FAILBACK_DWELL_MS = 120_000;
// A route that has just appeared in the kernel may still be an applied-but-uncommitted transaction;
// killing the daemon then is the documented interrupted-transaction case (rolled back at startup), not
// a crash of a committed route. Let the verification and commit finish before every deliberate kill.
const COMMIT_SETTLE_MS = 20_000;
const FAILBACK_RETURN_BUDGET_MS = 4 * CYCLE_MS + 30_000;
const failbackReport = {
  evidenceLevel:
    'network-namespace testing on one host; not physical hardware acceptance, not a production soak',
  config: { successThreshold: FAILBACK_THRESHOLD, minDwellMs: FAILBACK_DWELL_MS },
  checks: [],
  passed: null,
};
report.failback = failbackReport;
const ownedOn = (dev) => owned().some((r) => r.dev === dev && r.metric === 10);
const failbackStatus = async () => (await health()).uplinkFailover?.failback;
const check = (name, ok, detail = {}) => {
  failbackReport.checks.push({ name, ok, at: new Date().toISOString(), ...detail });
  if (!ok) violate(`failback: ${name} ${JSON.stringify(detail)}`);
  else log(`failback ok: ${name}`);
};
// Fails the moment the committed route leaves `dev` before `untilMs`, or the kernel shows a duplicate
// IRP-owned default route or a changed foreign route.
const holdRoute = async (name, dev, untilMs, foreignBefore) => {
  const heldFrom = Date.now();
  while (Date.now() < untilMs) {
    if (!ownedOn(dev)) return check(name, false, { expected: dev, owned: owned() });
    if (owned().length > 1) return check(name, false, { duplicateOwned: owned() });
    if (JSON.stringify(foreignRoutes()) !== foreignBefore)
      return check(name, false, { foreignChanged: foreignRoutes() });
    await delay(1000);
  }
  check(name, true, { route: dev, heldForMs: Date.now() - heldFrom });
};
const foreignRoutes = () => defaultRoutes().filter((r) => String(r.protocol) !== '250');
async function failbackScenario() {
  const preferred = primary.interfaceName;
  const backup = secondary.interfaceName;
  log(`failback scenario: preferred ${preferred}, backup ${backup}`);
  // Known starting point through the documented operator recovery: drop IRP's own route, nothing else.
  await killDaemon();
  if (owned().length > 0)
    execFileSync('ip', ['route', 'del', 'default', 'metric', '10', 'proto', '250']);
  env.IRP_UPLINK_FAILBACK_ENABLED = '1';
  env.IRP_UPLINK_FAILBACK_SUCCESS_THRESHOLD = String(FAILBACK_THRESHOLD);
  env.IRP_UPLINK_FAILBACK_MIN_DWELL_MS = String(FAILBACK_DWELL_MS);
  startDaemon();
  await until(
    'the daemon to answer with failback enabled',
    async () => (await health()).lifecycle,
    60_000,
  );
  await delay(CYCLE_MS + 15_000);
  const foreign = JSON.stringify(foreignRoutes());
  check(
    'the preferred uplink carries the traffic and IRP owns no route yet',
    carrying() === preferred && owned().length === 0,
    { carrying: carrying(), owned: owned() },
  );
  const configured = await failbackStatus();
  check(
    'failback is enabled in the daemon status with the configured gates',
    configured?.enabled === true &&
      configured.preferredUplink === preferred &&
      configured.successThreshold === FAILBACK_THRESHOLD &&
      configured.minDwellMs === FAILBACK_DWELL_MS,
    { status: configured },
  );

  // A. The preferred uplink fails and the route moves; it returns and must NOT fail back early.
  await lab.failUpstream(preferred);
  await until(
    `the route to move to ${backup}`,
    () => (ownedOn(backup) ? true : undefined),
    FAILOVER_BUDGET_MS,
  );
  const committedAt = Date.now();
  check(
    'failure of the preferred uplink moved the IRP-owned default route to the backup',
    ownedOn(backup) && owned().length === 1,
    { route: owned() },
  );
  await lab.restoreUpstream();
  // The probe gate (3 cycles) is satisfied well inside the dwell window, so the dwell gate is the
  // binding one: no return before it has elapsed, though the preferred uplink is healthy again.
  await holdRoute(
    'no failback while the dwell gate is still open',
    backup,
    committedAt + FAILBACK_DWELL_MS - 15_000,
    foreign,
  );
  failbackReport.afterRecovery = { ...(await failbackStatus()), at: new Date().toISOString() };
  await until(
    `the route to return to ${preferred}`,
    () => (ownedOn(preferred) ? true : undefined),
    FAILBACK_RETURN_BUDGET_MS,
  );
  const returnedAfterMs = Date.now() - committedAt;
  failbackReport.firstReturnMs = returnedAfterMs;
  check(
    'the route returned to the preferred uplink only after the dwell gate',
    returnedAfterMs >= FAILBACK_DWELL_MS - 5000 && owned().length === 1,
    { returnedAfterMs, dwellMs: FAILBACK_DWELL_MS, route: owned() },
  );

  // B. Preferred fails again; the daemon is killed while it is down; dwell passes while it stays down
  //    (never a failback to a dead uplink); then the probe gate alone must hold the return.
  await lab.failUpstream(preferred);
  await until(
    `the route to move to ${backup} again`,
    () => (ownedOn(backup) ? true : undefined),
    FAILOVER_BUDGET_MS,
  );
  await delay(COMMIT_SETTLE_MS);
  await killDaemon();
  const routeBefore = JSON.stringify(owned());
  startDaemon();
  await until(
    'the daemon to answer after the kill',
    async () => (await health()).lifecycle,
    60_000,
  );
  check(
    'the committed backup route is unchanged immediately after SIGKILL and restart',
    JSON.stringify(owned()) === routeBefore,
    { before: routeBefore, after: owned() },
  );
  const restartedAt = Date.now();
  await holdRoute(
    'no failback to a failed preferred uplink after the dwell gate passes',
    backup,
    restartedAt + FAILBACK_DWELL_MS + CYCLE_MS + 15_000,
    foreign,
  );
  check(
    'the committed route is unchanged after the restart window',
    JSON.stringify(owned()) === routeBefore,
    { before: routeBefore, after: owned() },
  );
  await lab.restoreUpstream();
  const restoredAt = Date.now();
  // Dwell has long passed; only the consecutive-success gate remains. With the dedicated
  // 1 s probe loop, 3 successes take ~3 s, so the meaningful bound is that the return
  // cannot happen instantly (the gate needs real consecutive probes) while the 120 s
  // dwell — the operator-visible protection — is asserted separately above. Assert the
  // route holds for a short window past gate maturity, then that it returns promptly.
  const PROBE_GATE_HOLD_MS = 8_000;
  await holdRoute(
    'no failback before the probe gate is satisfied',
    backup,
    restoredAt + PROBE_GATE_HOLD_MS,
    foreign,
  );
  await until(
    `the route to return to ${preferred} after the probe gate`,
    () => (ownedOn(preferred) ? true : undefined),
    FAILBACK_RETURN_BUDGET_MS,
  );
  const secondReturnMs = Date.now() - restoredAt;
  failbackReport.secondReturnMs = secondReturnMs;
  check(
    'the route returned to the preferred uplink only after the probe gate',
    secondReturnMs >= FAILBACK_THRESHOLD * 1_000 - 500 && owned().length === 1,
    { secondReturnMs, route: owned() },
  );

  // C. The returned route survives a crash, and nothing foreign was touched.
  await delay(COMMIT_SETTLE_MS);
  await killDaemon();
  const returned = JSON.stringify(owned());
  startDaemon();
  await until(
    'the daemon to answer after the final kill',
    async () => (await health()).lifecycle,
    60_000,
  );
  await holdRoute(
    'the returned route is unchanged after SIGKILL and restart',
    preferred,
    Date.now() + CYCLE_MS + 15_000,
    foreign,
  );
  check(
    'no duplicate IRP-owned default route and no foreign default route modified',
    owned().length === 1 &&
      JSON.stringify(foreignRoutes()) === foreign &&
      JSON.stringify(owned()) === returned,
    { owned: owned(), foreign: foreignRoutes() },
  );
  failbackReport.passed = failbackReport.checks.every((c) => c.ok);
}

let exitCode = 0;
try {
  log(
    `soak for ${minutes} min; uplinks ${primary.interfaceName} (preferred), ${secondary.interfaceName}`,
  );
  startDaemon();
  await until('the daemon to answer', async () => (await health()).lifecycle, 60_000);
  await delay(CYCLE_MS + 15_000);
  if (owned().length !== 0) violate('IRP installed a route while both uplinks were healthy');

  let round = 0;
  while (Date.now() < endsAt || round < minRounds) {
    round += 1;
    const from = carrying();
    const other = lab.uplinks.find((u) => u.interfaceName !== from)?.interfaceName;
    const entry = { round, failedUplink: from, expectedUplink: other };
    log(`round ${round}: ${from} loses upstream`);
    const t0 = Date.now();
    await lab.failUpstream(from);
    try {
      // Phase 1: detection → wake → route apply (owned route present on the new uplink).
      await until(
        `the default route to move to ${other}`,
        () => {
          const route = owned().find((r) => r.dev === other && r.metric === 10);
          return route ? true : undefined;
        },
        FAILOVER_BUDGET_MS,
      );
      entry.routeMovedMs = Date.now() - t0;
      // Phase 2: the new default route actually carries traffic to the destination
      // listener in the peer namespace (user-visible recovery, not route presence).
      const reachable = () =>
        new Promise((resolve) => {
          const socket = connect(
            { host: String(lab.destination), port: Number(lab.destinationPort) },
            () => {
              socket.destroy();
              resolve(true);
            },
          );
          socket.setTimeout(1_500);
          socket.once('error', () => resolve(false));
          socket.once('timeout', () => {
            socket.destroy();
            resolve(false);
          });
        });
      await until(`real reachability via ${other}`, reachable, FAILOVER_BUDGET_MS);
      entry.failoverMs = Date.now() - t0;
      log(
        `round ${round}: route moved in ${entry.routeMovedMs} ms, reachability restored in ${entry.failoverMs} ms`,
      );
    } catch (error) {
      violate(`round ${round}: no failover to ${other}: ${error.message.split('\n')[0]}`);
      entry.failoverMs = null;
    }
    if (owned().length > 1) violate(`round ${round}: more than one IRP-owned default route`);
    await lab.restoreUpstream();
    // No automatic failback: the committed route must stay where it is once the old uplink returns.
    await delay(CYCLE_MS + 15_000);
    if (entry.failoverMs !== null && carrying() !== other)
      violate(`round ${round}: route moved back without a cause`);

    log(`round ${round}: SIGKILL, then restart`);
    await killDaemon();
    const routeBefore = JSON.stringify(owned());
    startDaemon();
    try {
      await until(
        'the daemon to answer after the kill',
        async () => (await health()).lifecycle,
        60_000,
      );
    } catch (error) {
      violate(`round ${round}: daemon did not come back: ${error.message.split('\n')[0]}`);
    }
    if (JSON.stringify(owned()) !== routeBefore)
      violate(`round ${round}: committed route changed across the crash`);
    await delay(CYCLE_MS + 15_000);
    if (JSON.stringify(owned()) !== routeBefore)
      violate(`round ${round}: committed route changed after the restart`);
    // Both uplinks work again, so the next round can fail whichever one currently carries the route.
    entry.completedAt = new Date().toISOString();
    report.rounds.push(entry);
  }

  await failbackScenario();
} catch (error) {
  violate(`soak aborted: ${error.stack ?? error}`);
} finally {
  clearInterval(sampler);
  stopping = true;
  await killDaemon().catch(() => undefined);
  const final = report.samples.filter((s) => Number.isFinite(s.rssKb));
  const hasSamples = final.length > 0;
  report.finishedAt = new Date().toISOString();
  report.violations = violations;
  report.summary = {
    rounds: report.rounds.length,
    failoversVerified: report.rounds.filter((r) => typeof r.failoverMs === 'number').length,
    maxFailoverMs: Math.max(0, ...report.rounds.map((r) => r.failoverMs ?? 0)),
    samples: report.samples.length,
    maxSchedulerFailures: Math.max(0, ...report.samples.map((s) => s.failedTotal ?? 0)),
    rssKbFirst: hasSamples ? final[0].rssKb : null,
    rssKbMax: hasSamples ? Math.max(...final.map((s) => s.rssKb)) : null,
    fdsFirst: hasSamples ? final[0].fds : null,
    fdsMax: hasSamples ? Math.max(...final.map((s) => s.fds)) : null,
  };
  if (failbackReport.passed === null) violate('the failback scenario did not complete');
  failbackReport.passed =
    failbackReport.passed === true && failbackReport.checks.every((c) => c.ok);
  report.summary.failback = {
    passed: failbackReport.passed,
    checks: failbackReport.checks.length,
    firstReturnMs: failbackReport.firstReturnMs ?? null,
    secondReturnMs: failbackReport.secondReturnMs ?? null,
  };
  if (report.rounds.length < minRounds)
    violate(`only ${report.rounds.length} rounds completed (< ${minRounds})`);
  // A daemon that keeps allocating over a bounded loop is a defect: bound growth within one process.
  const byPid = new Map();
  for (const s of final) byPid.set(s.pid, [...(byPid.get(s.pid) ?? []), s]);
  for (const [pid, list] of byPid) {
    if (list.length < 6) continue;
    const warm = list[Math.floor(list.length / 4)];
    const last = list[list.length - 1];
    if (last.rssKb > warm.rssKb * 1.5 + 20_000)
      violate(`pid ${pid}: RSS grew ${warm.rssKb} -> ${last.rssKb} kB`);
    if (last.fds > warm.fds + 8)
      violate(`pid ${pid}: file descriptors grew ${warm.fds} -> ${last.fds}`);
  }
  // Capacity state snapshot before teardown deletes the state dir: durable-store
  // configuration and session counts as the packaged daemon itself reports them. Zero
  // sessions is expected — provisioning needs a real authorized provider (#463).
  try {
    report.capacity = await controlRequest(
      env.IRP_CONTROL_SOCKET,
      'GET',
      '/v1/capacity',
      undefined,
      10_000,
    );
  } catch (error) {
    report.capacity = { unavailable: error instanceof Error ? error.message : String(error) };
  }
  try {
    report.stateFiles = readdirSync(join(dir, 'state')).sort();
  } catch {
    report.stateFiles = [];
  }
  report.passed = violations.length === 0;
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  log(`report: ${reportPath}`);
  log(JSON.stringify(report.summary));
  await lab.teardown().catch(() => undefined);
  rmSync(dir, { recursive: true, force: true });
  exitCode = report.passed ? 0 : 1;
}
process.exit(exitCode);
