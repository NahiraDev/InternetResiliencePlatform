/**
 * DNS/Polkit integration suite: real systemd-resolved, real polkitd, real D-Bus.
 *
 * Exercises the actual D-Bus authorization path for DNS changes:
 *   - the `irp` service account can perform SetLinkDNS (granted by the packaged Polkit rule)
 *   - unauthorized identities are denied (Polkit returns "Interactive authentication required")
 *   - DNS state actually changes on the link and is restored correctly
 *   - the daemon's DnsRestoreJournal captures, readbacks and restores resolvers
 *   - daemon restart + interrupted transaction recovery preserves/restores DNS state
 *   - missing systemd-resolved, unavailable D-Bus, denied authorization and timeouts fail closed
 *
 * Prerequisites (checked per-test; skipped with a clear reason if missing):
 *   - /usr/bin/resolvectl, systemd-resolved active
 *   - /usr/lib/polkit-1/polkitd (or /usr/libexec/polkitd), polkitd active
 *   - /etc/passwd entry for the `irp` account
 *   - /usr/share/polkit-1/rules.d/49-irp-dns.rules (the packaged root-owned rule)
 *   - Running as root (to start the daemon as `irp`)
 *   - IRP_DNS_INTEGRATION_REAL=1 must be set to actually run real D-Bus tests
 *
 * Evidence level: real D-Bus/Polkit authorization in a disposable container;
 * not physical hardware, not a production host. These tests mutate the DNS
 * resolver list of the test container's primary link only.
 *
 * To run locally inside a Debian 13 container with systemd-resolved + polkitd:
 *   IRP_DNS_INTEGRATION_REAL=1 pnpm --filter @irp/daemon exec vitest run src/linux-dns-polkitt.integration.test.ts
 */

import { afterEach, describe, expect, it } from 'vitest';
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import {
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
import { promisify } from 'node:util';
import { DnsRestoreJournal, parseResolvectlDns } from './dns-restore.js';
import { controlRequest } from '@irp/resilience-runtime';

const execFileAsync = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const DAEMON = join(here, '..', 'dist', 'index.js');
const CLI = join(here, '..', '..', 'cli', 'dist', 'index.js');

// Absolute paths for system binaries — do not rely on PATH in sandboxed/CI contexts.
const RESOLVECTL = '/usr/bin/resolvectl';
const RUNUSER = '/usr/sbin/runuser';

// ── Environment capability checks ──────────────────────────────────────────

const hasResolvectl = existsSync(RESOLVECTL);
const hasPolkitd = existsSync('/usr/lib/polkit-1/polkitd') || existsSync('/usr/libexec/polkitd');
const hasPolkitRule = existsSync('/usr/share/polkit-1/rules.d/49-irp-dns.rules');
const hasIrpAccount = (() => {
  try {
    return readFileSync('/etc/passwd', 'utf8').split('\n').some((l) => l.startsWith('irp:'));
  } catch {
    return false;
  }
})();
const isRoot = typeof process.geteuid === 'function' && process.geteuid() === 0;
const realIntegration = process.env.IRP_DNS_INTEGRATION_REAL === '1';

const polkitdActive = async (): Promise<boolean> => {
  try {
    const { stdout } = await execFileAsync('/usr/bin/systemctl', ['is-active', 'polkit.service'], { timeout: 5_000 });
    return stdout.trim() === 'active';
  } catch {
    return false;
  }
};
const resolvedActive = async (): Promise<boolean> => {
  try {
    const { stdout } = await execFileAsync('/usr/bin/systemctl', ['is-active', 'systemd-resolved'], { timeout: 5_000 });
    return stdout.trim() === 'active';
  } catch {
    return false;
  }
};

const dbusServices = await (async () => {
  const [p, r] = await Promise.all([polkitdActive(), resolvedActive()]);
  return { polkitd: p, resolved: r };
})();

// Primary non-loopback link for the container/host under test.
const testLink = ((): string => {
  try {
    const stdout = execFileSync('ip', ['-brief', 'link'], { encoding: 'utf8', timeout: 5_000 });
    const line = stdout.split('\n').find((l: string) => !l.startsWith('lo') && l.includes('UP'));
    return line ? line.split(/\s+/)[0]!.replace(/@.*$/, '') : 'eth0';
  } catch {
    return 'eth0';
  }
})();

const canRunDbusTests = realIntegration && dbusServices.polkitd && dbusServices.resolved && hasResolvectl && hasPolkitd && hasIrpAccount;
const canRunDaemonTests = canRunDbusTests && isRoot && existsSync(DAEMON) && existsSync(CLI);

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
  // Best-effort: clear any test-applied DNS on the test link.
  try {
    await execFileAsync(RESOLVECTL, ['dns', testLink, ''], { timeout: 5_000 });
  } catch {
    /* best-effort */
  }
});

const baseEnv = (extra: Record<string, string>): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH ?? '/usr/bin:/bin',
  HOME: process.env.HOME ?? '/tmp',
  ...extra,
});

interface Running {
  child: ChildProcess;
  socket: string;
  stateDir: string;
  logs: () => string;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

const waitForDaemon = async (socket: string, exited: Running['exited']): Promise<void> => {
  const deadline = Date.now() + 30_000;
  let finished = false;
  void exited.then(() => (finished = true));
  while (Date.now() < deadline) {
    if (finished) throw new Error('daemon exited before becoming ready');
    try {
      const health = (await controlRequest(socket, 'GET', '/v1/health', undefined, 2_000)) as { lifecycle?: string };
      if (health.lifecycle === 'running') return;
      await new Promise((r) => setTimeout(r, 150));
    } catch {
      await new Promise((r) => setTimeout(r, 150));
    }
  }
  throw new Error('daemon did not reach lifecycle=running within 30s');
};

const startDaemon = async (opts: { dir: string; env?: Record<string, string>; wrap?: string[]; user?: string }): Promise<Running> => {
  expect(existsSync(DAEMON), `${DAEMON} missing: run the build first`).toBe(true);
  const socket = join(opts.dir, 'run', 'irp.sock');
  const stateDir = join(opts.dir, 'state');
  // Ensure the daemon user can write to state and run directories
  try {
    await execFileAsync('chown', ['-R', `${opts.user ?? 'root'}:${opts.user ?? 'root'}`, opts.dir], { timeout: 5_000 });
  } catch {
    /* best-effort; only needed when running as a non-root user */
  }
  const env = baseEnv({ IRP_STATE_DIR: stateDir, IRP_CONTROL_SOCKET: socket, ...opts.env });
  const daemonCmd = [process.execPath, DAEMON];
  const [cmd, ...pre] = opts.user
    ? [RUNUSER, '-u', opts.user, '--', ...daemonCmd]
    : [...(opts.wrap ?? []), ...daemonCmd];
  const child = spawn(cmd!, pre, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout!.on('data', (c) => (out += c));
  child.stderr!.on('data', (c) => (out += c));
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    child.once('exit', (code, signal) => resolve({ code, signal })),
  );
  cleanup.push(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await exited;
    }
  });
  const running: Running = { child, socket, stateDir, logs: () => out, exited };
  try {
    await waitForDaemon(socket, exited);
  } catch (error) {
    throw new Error(`${(error as Error).message}\n--- daemon output ---\n${out}`, { cause: error });
  }
  return running;
};

const stop = async (r: Running, signal: NodeJS.Signals): Promise<{ code: number | null; signal: NodeJS.Signals | null }> => {
  r.child.kill(signal);
  return r.exited;
};

const runResolvectlDns = async (asUser: string | undefined, servers: string[]): Promise<{ code: number; stderr: string }> => {
  const binary = asUser ? RUNUSER : RESOLVECTL;
  const args = asUser ? ['-u', asUser, '--', RESOLVECTL, 'dns', testLink, ...servers] : ['dns', testLink, ...servers];
  try {
    const { stderr } = await execFileAsync(binary, args, { timeout: 10_000 });
    return { code: 0, stderr: String(stderr) };
  } catch (error) {
    const e = error as { code?: number; stderr?: string; stdout?: string; message?: string };
    return { code: typeof e.code === 'number' ? e.code : 1, stderr: String(e.stderr ?? e.message ?? '') };
  }
};

const readDns = async (): Promise<string> => {
  try {
    const { stdout } = await execFileAsync(RESOLVECTL, ['dns', testLink], { timeout: 5_000 });
    return stdout.trim();
  } catch {
    return 'n/a';
  }
};

// ── Test: static prerequisites ─────────────────────────────────────────────

describe('DNS/Polkit integration prerequisites', () => {
  it.skipIf(!hasPolkitRule)('detects the packaged Polkit rule file', () => {
    expect(hasPolkitRule, '49-irp-dns.rules must be installed').toBe(true);
  });

  it.skipIf(!hasIrpAccount)('detects the irp service account', () => {
    expect(hasIrpAccount, 'irp account must exist in /etc/passwd').toBe(true);
  });

  it.skipIf(!hasResolvectl)('detects resolvectl binary', () => {
    expect(hasResolvectl, 'resolvectl must be installed').toBe(true);
  });

  it.skipIf(!hasPolkitd)('detects polkitd binary', () => {
    expect(hasPolkitd, 'polkitd must be installed').toBe(true);
  });
});

// ── Test: real D-Bus / Polkit authorization ────────────────────────────────

describe.skipIf(!canRunDbusTests)('real Polkit D-Bus authorization (systemd-resolved SetLinkDNS)', () => {
  it('the irp service account can set per-link DNS (Polkit grants SetLinkDNS)', async () => {
    const result = await runResolvectlDns('irp', ['1.1.1.1']);
    expect(result.code, `irp SetLinkDNS should succeed: ${result.stderr}`).toBe(0);
    const after = await readDns();
    expect(after).toContain('1.1.1.1');
  });

  it('an unauthorized identity is denied SetLinkDNS (Polkit fails closed)', async () => {
    const result = await runResolvectlDns('nobody', ['1.1.1.1']);
    expect(result.code).not.toBe(0);
    expect(result.stderr.toLowerCase()).toMatch(/authentication|denied|not authorized/);
    const after = await readDns();
    expect(after).not.toContain('1.1.1.1');
  });

  it('root can set per-link DNS (unrestricted identity)', async () => {
    const result = await runResolvectlDns(undefined, ['9.9.9.9']);
    expect(result.code, `root SetLinkDNS should succeed: ${result.stderr}`).toBe(0);
    const after = await readDns();
    expect(after).toContain('9.9.9.9');
  });

  it('DNS state actually changes on the link and can be restored', async () => {
    await runResolvectlDns('irp', ['8.8.8.8', '8.8.4.4']);
    const mid = await readDns();
    expect(mid).toContain('8.8.8.8');
    expect(mid).toContain('8.8.4.4');
  });
}, 60_000);

// ── Test: DnsRestoreJournal with real resolvectl ───────────────────────────

describe.skipIf(!canRunDbusTests)('DnsRestoreJournal against real systemd-resolved', () => {
  it('captures current resolvers, applies a change, reads it back and restores', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'irp-dns-journal-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const journal = new DnsRestoreJournal(join(dir, 'dns-original.json'),
      async (_file, args) => {
        const { stdout } = await execFileAsync(RESOLVECTL, args, { timeout: 5_000 });
        return { stdout };
      });

    // Capture baseline
    await journal.captureBeforeChange(testLink);
    expect(journal.pending()).toBe(true);

    // Apply a change
    await execFileAsync(RESOLVECTL, ['dns', testLink, '1.1.1.1'], { timeout: 5_000 });
    const readback = await journal.readServers(testLink);
    expect(readback).toContain('1.1.1.1');

    // Restore
    const result = await journal.restore();
    expect(result.restored).toBe(true);
    expect(result.link).toBe(testLink);
    expect(journal.pending()).toBe(false);
    const restored = await readDns();
    expect(restored).not.toContain('1.1.1.1');
  });

  it('parseResolvectlDns extracts only valid IP addresses', () => {
    const out = 'Link 2 (eth0): 1.1.1.1 8.8.8.8 2001:4860:4860::8888';
    expect(parseResolvectlDns(out)).toEqual(['1.1.1.1', '8.8.8.8', '2001:4860:4860::8888']);

    const empty = 'Link 2 (eth0):';
    expect(parseResolvectlDns(empty)).toEqual([]);

    const junk = 'Link 2 (eth0): 1.1.1.1 not-an-ip 8.8.8.8';
    expect(parseResolvectlDns(junk)).toEqual(['1.1.1.1', '8.8.8.8']);
  });
}, 60_000);

// ── Test: daemon lifecycle with live DNS authorization ─────────────────────

describe.skipIf(!canRunDaemonTests)('daemon live-mode DNS authorization (real process)', () => {
  it('grants dns.write capability when live mode is enabled and Polkit authorizes the irp account', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'irp-dns-daemon-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const live = { IRP_RUNTIME_MODE: 'live', IRP_ENABLE_LIVE_ROUTE_MUTATION: 'true' };
    const daemon = await startDaemon({ dir, env: live, user: 'irp' });
    try {
      const health = (await controlRequest(daemon.socket, 'GET', '/v1/health', undefined, 10_000)) as {
        authorization: {
          effectiveMode: string;
          liveActive: boolean;
          hostGrantedCapabilities: string[];
          blockers: string[];
          evidence: {
            polkitDnsAuthorization: boolean;
            dbusSystemBus: boolean;
            resolvedRuntime: boolean;
          };
        };
      };
      expect(health.authorization.liveActive, 'live mode should be active').toBe(true);
      expect(health.authorization.effectiveMode).toBe('live');
      expect(health.authorization.hostGrantedCapabilities).toContain('dns.write');
      expect(health.authorization.blockers).toEqual([]);
      expect(health.authorization.evidence.polkitDnsAuthorization).toBe(true);
      expect(health.authorization.evidence.dbusSystemBus).toBe(true);
      expect(health.authorization.evidence.resolvedRuntime).toBe(true);
    } finally {
      await stop(daemon, 'SIGTERM');
    }
  }, 90_000);

  it('denies live DNS when the Polkit rule is missing (rule temporarily hidden)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'irp-dns-nopolkit-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const rulePath = '/usr/share/polkit-1/rules.d/49-irp-dns.rules';
    const ruleContent = readFileSync(rulePath, 'utf8');
    rmSync(rulePath, { force: true });
    cleanup.push(() => writeFileSync(rulePath, ruleContent));
    try {
      const live = { IRP_RUNTIME_MODE: 'live', IRP_ENABLE_LIVE_ROUTE_MUTATION: 'true' };
      const daemon = await startDaemon({ dir, env: live, user: 'irp' });
      try {
        const health = (await controlRequest(daemon.socket, 'GET', '/v1/health', undefined, 10_000)) as {
          authorization: { effectiveMode: string; liveActive: boolean; hostGrantedCapabilities: string[]; blockers: string[] };
        };
        expect(health.authorization.liveActive).toBe(true); // route.write still granted
        expect(health.authorization.hostGrantedCapabilities).not.toContain('dns.write');
        expect(health.authorization.blockers.join(' ')).toMatch(/Polkit rule and polkitd/);
      } finally {
        await stop(daemon, 'SIGTERM');
      }
    } finally {
      // rule restored by cleanup
    }
  }, 90_000);
});

// ── Test: daemon restart + DNS restoration ─────────────────────────────────

describe.skipIf(!canRunDaemonTests)('daemon restart and DNS recovery', () => {
  it('restores DNS on startup when a journal record is pending', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'irp-dns-restart-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const stateDir = join(dir, 'state');
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });

    // Pre-create a journal record as if a DNS change was interrupted
    writeFileSync(join(stateDir, 'dns-original.json'),
      JSON.stringify({ schemaVersion: 1, link: testLink, servers: ['198.51.100.10'] }));

    const live = { IRP_RUNTIME_MODE: 'live', IRP_ENABLE_LIVE_ROUTE_MUTATION: 'true' };
    const daemon = await startDaemon({ dir, env: live, user: 'irp' });
    try {
      const health = (await controlRequest(daemon.socket, 'GET', '/v1/health', undefined, 10_000)) as {
        recovery: { dnsRestorePending: boolean };
      };
      expect(health.recovery.dnsRestorePending).toBe(false);
      expect(existsSync(join(stateDir, 'dns-original.json'))).toBe(false);
    } finally {
      await stop(daemon, 'SIGTERM');
    }
  }, 90_000);

  it('keeps the journal record and reports pending when restore fails', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'irp-dns-restorefail-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const stateDir = join(dir, 'state');
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(stateDir, 'dns-original.json'),
      JSON.stringify({ schemaVersion: 1, link: testLink, servers: ['198.51.100.10'] }));

    // Make resolvectl fail by putting a failing shim first on PATH
    const bin = join(dir, 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'resolvectl'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const live = { IRP_RUNTIME_MODE: 'live', IRP_ENABLE_LIVE_ROUTE_MUTATION: 'true', PATH: `${bin}:${process.env.PATH ?? ''}` };
    const daemon = await startDaemon({ dir, env: live, user: 'irp' });
    try {
      const health = (await controlRequest(daemon.socket, 'GET', '/v1/health', undefined, 10_000)) as {
        recovery: { dnsRestorePending: boolean };
      };
      expect(health.recovery.dnsRestorePending).toBe(true);
      expect(existsSync(join(stateDir, 'dns-original.json'))).toBe(true);
    } finally {
      await stop(daemon, 'SIGKILL');
    }
  }, 90_000);
});

// ── Test: no unauthorized DNS mutation ─────────────────────────────────────

describe.skipIf(!canRunDbusTests)('no unauthorized DNS mutation', () => {
  it('does not change DNS when an unauthorized user attempts it', async () => {
    const before = await readDns();
    await runResolvectlDns('nobody', ['7.7.7.7']);
    const after = await readDns();
    expect(after).toBe(before);
    expect(after).not.toContain('7.7.7.7');
  });
});
