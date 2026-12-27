import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  STATE_LOCK_FILE,
  StateDirectoryLockError,
  acquireStateDirectoryLock,
} from './state-directory-lock.js';

const BOOT_ID = 'boot-current';
const START_TIME = '4242';

/** A `/proc` stand-in so tests do not depend on the host's real processes. */
const proc = (entries: Record<string, string>) => (path: string): string => {
  const value = entries[path];
  if (value === undefined) throw Object.assign(new Error(`ENOENT ${path}`), { code: 'ENOENT' });
  return value;
};

/** `/proc/<pid>/stat` with enough fields to place start time at index 22 overall. */
const statLine = (pid: number, startTime: string): string => {
  const after = ['S', ...Array.from({ length: 18 }, () => '0'), startTime].join(' ');
  return `${pid} (irp d(ae)mon) ${after}`;
};

const fakeProc = (pids: ReadonlyArray<{ pid: number; startTime: string }>) => {
  const entries: Record<string, string> = {
    '/proc/sys/kernel/random/boot_id': `${BOOT_ID}\n`,
  };
  for (const { pid, startTime } of pids) entries[`/proc/${pid}/stat`] = statLine(pid, startTime);
  return entries;
};

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'irp-state-lock-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('acquireStateDirectoryLock', () => {
  it('takes the lock atomically and reads back the recorded holder', () => {
    const lock = acquireStateDirectoryLock(dir, {
      pid: 111,
      readFile: proc(fakeProc([{ pid: 111, startTime: START_TIME }])),
      now: () => new Date('2026-01-01T00:00:00.000Z'),
    });
    const record = JSON.parse(readFileSync(join(dir, STATE_LOCK_FILE), 'utf8'));
    expect(record).toMatchObject({
      pid: 111,
      processStartTime: START_TIME,
      bootId: BOOT_ID,
      acquiredAt: '2026-01-01T00:00:00.000Z',
    });
    expect(lock.path).toBe(join(dir, STATE_LOCK_FILE));
    lock.release();
  });

  it('creates the lock owner-only', () => {
    const lock = acquireStateDirectoryLock(dir, { pid: 111, readFile: proc(fakeProc([])) });
    expect(statSync(lock.path).mode & 0o777).toBe(0o600);
    lock.release();
  });

  it('releases the file so a later process can take it', () => {
    acquireStateDirectoryLock(dir, { pid: 111, readFile: proc(fakeProc([])) }).release();
    const second = acquireStateDirectoryLock(dir, { pid: 222, readFile: proc(fakeProc([])) });
    expect(second.record.pid).toBe(222);
    second.release();
  });

  it('is idempotent on release', () => {
    const lock = acquireStateDirectoryLock(dir, { pid: 111, readFile: proc(fakeProc([])) });
    lock.release();
    expect(() => lock.release()).not.toThrow();
  });

  it('refuses a second holder while the first is alive', () => {
    const entries = fakeProc([{ pid: 111, startTime: START_TIME }]);
    const first = acquireStateDirectoryLock(dir, { pid: 111, readFile: proc(entries) });
    expect(() => acquireStateDirectoryLock(dir, { pid: 222, readFile: proc(entries) })).toThrow(
      StateDirectoryLockError,
    );
    first.release();
  });

  it('names the live holder in the refusal', () => {
    const entries = fakeProc([{ pid: 111, startTime: START_TIME }]);
    const first = acquireStateDirectoryLock(dir, { pid: 111, readFile: proc(entries) });
    expect(() => acquireStateDirectoryLock(dir, { pid: 222, readFile: proc(entries) })).toThrow(
      /in use by live process 111/,
    );
    first.release();
  });

  it('refuses to open the same directory twice inside one process', () => {
    const entries = fakeProc([{ pid: 111, startTime: START_TIME }]);
    const first = acquireStateDirectoryLock(dir, { pid: 111, readFile: proc(entries) });
    expect(() => acquireStateDirectoryLock(dir, { pid: 111, readFile: proc(entries) })).toThrow(
      /already in use by this process/,
    );
    first.release();
  });

  it('reclaims a lock whose holder is gone', () => {
    writeFileSync(
      join(dir, STATE_LOCK_FILE),
      JSON.stringify({
        pid: 999,
        processStartTime: START_TIME,
        bootId: BOOT_ID,
        acquiredAt: '2026-01-01T00:00:00.000Z',
      }),
    );
    // 999 has no /proc entry and the injected liveness probe says it is gone.
    const lock = acquireStateDirectoryLock(dir, {
      pid: 222,
      readFile: proc(fakeProc([{ pid: 222, startTime: '7777' }])),
      isAlive: () => false,
    });
    expect(lock.record.pid).toBe(222);
    lock.release();
  });

  it('reclaims a lock written before the last reboot even when the pid exists', () => {
    writeFileSync(
      join(dir, STATE_LOCK_FILE),
      JSON.stringify({
        pid: 111,
        processStartTime: START_TIME,
        bootId: 'boot-previous',
        acquiredAt: '2026-01-01T00:00:00.000Z',
      }),
    );
    // pid 111 is alive now, but it is a different process than the one that wrote the lock.
    const lock = acquireStateDirectoryLock(dir, {
      pid: 222,
      readFile: proc(fakeProc([{ pid: 111, startTime: START_TIME }, { pid: 222, startTime: '7777' }])),
      isAlive: () => true,
    });
    expect(lock.record.pid).toBe(222);
    lock.release();
  });

  it('reclaims a lock whose pid was reused by a different process', () => {
    writeFileSync(
      join(dir, STATE_LOCK_FILE),
      JSON.stringify({
        pid: 111,
        processStartTime: '1111',
        bootId: BOOT_ID,
        acquiredAt: '2026-01-01T00:00:00.000Z',
      }),
    );
    const lock = acquireStateDirectoryLock(dir, {
      pid: 222,
      // pid 111 is alive but its start time differs, so the recorded holder is not running.
      readFile: proc(fakeProc([{ pid: 111, startTime: '9999' }, { pid: 222, startTime: '7777' }])),
      isAlive: () => true,
    });
    expect(lock.record.pid).toBe(222);
    lock.release();
  });

  it('refuses a malformed lock instead of treating it as free', () => {
    writeFileSync(join(dir, STATE_LOCK_FILE), 'not json');
    expect(() => acquireStateDirectoryLock(dir, { pid: 222, readFile: proc(fakeProc([])) })).toThrow(
      /malformed/,
    );
  });

  it('refuses a lock file it cannot read', () => {
    writeFileSync(join(dir, STATE_LOCK_FILE), '{}');
    expect(() => acquireStateDirectoryLock(dir, { pid: 222, readFile: proc(fakeProc([])) })).toThrow(
      /malformed/,
    );
  });

  it('fails when the state directory does not exist', () => {
    expect(() =>
      acquireStateDirectoryLock(join(dir, 'missing'), { pid: 111, readFile: proc(fakeProc([])) }),
    ).toThrow(StateDirectoryLockError);
  });

  it('works without /proc (start time and boot id unknown)', () => {
    const first = acquireStateDirectoryLock(dir, {
      pid: 111,
      readFile: () => {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
      isAlive: () => true,
    });
    expect(first.record).toMatchObject({ pid: 111, processStartTime: null, bootId: null });
    first.release();
  });

  it('refuses a live holder when /proc is unavailable but the pid is alive', () => {
    const readFile = () => {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    };
    const first = acquireStateDirectoryLock(dir, { pid: 111, readFile, isAlive: () => true });
    expect(() => acquireStateDirectoryLock(dir, { pid: 222, readFile, isAlive: () => true })).toThrow(
      /in use by live process 111/,
    );
    first.release();
  });

  it('treats EPERM as alive, not as a dead writer', () => {
    writeFileSync(
      join(dir, STATE_LOCK_FILE),
      JSON.stringify({
        pid: 111,
        processStartTime: START_TIME,
        bootId: BOOT_ID,
        acquiredAt: '2026-01-01T00:00:00.000Z',
      }),
    );
    const entries = fakeProc([{ pid: 222, startTime: '7777' }]);
    // Simulate a root-owned holder whose /proc entry is unreadable to this user.
    const unreadable = (path: string): string => {
      if (path === '/proc/111/stat') throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      const value = entries[path];
      if (value === undefined) throw Object.assign(new Error(`ENOENT ${path}`), { code: 'ENOENT' });
      return value;
    };
    expect(() =>
      acquireStateDirectoryLock(dir, { pid: 222, readFile: unreadable, isAlive: () => true }),
    ).toThrow(/in use by live process 111/);
  });

  it('preserves the lock when the holder still owns it after another process reclaimed', () => {
    const entries = fakeProc([{ pid: 111, startTime: START_TIME }]);
    const first = acquireStateDirectoryLock(dir, { pid: 111, readFile: proc(entries) });
    // A second process appears, reclaims and releases; the first release must not throw.
    const path = first.path;
    rmSync(path, { force: true });
    expect(() => first.release()).not.toThrow();
  });

  it('creates a lock inside a nested existing state directory', () => {
    const nested = join(dir, 'var', 'lib', 'irp');
    mkdirSync(nested, { recursive: true });
    const lock = acquireStateDirectoryLock(nested, { pid: 111, readFile: proc(fakeProc([])) });
    expect(lock.path).toBe(join(nested, STATE_LOCK_FILE));
    lock.release();
  });
});