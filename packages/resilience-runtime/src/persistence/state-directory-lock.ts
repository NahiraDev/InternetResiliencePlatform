/**
 * Single-writer lock for a daemon state directory (issue #734, gate G3).
 *
 * The durable capacity, decision and incident stores are append-only JSON-lines logs that keep
 * the newest record per key in memory and rewrite the file from that in-memory map when they
 * compact or repair a torn tail. That is correct for one writer and corrupting for two: a second
 * process would append to a file the first process believes it owns, and the first process's next
 * compaction would silently drop the second process's rows. The in-process guarantees are
 * therefore only sound while exactly one process opens the directory.
 *
 * This module makes that precondition explicit instead of assumed. A process takes an exclusive
 * `O_EXCL` lock file in the state directory before it opens any durable store. A lock left behind
 * by a crashed process is reclaimed only when the holder is provably dead (PID reused is detected
 * through the kernel start time and boot id), so a stale file never blocks an operator restart and
 * a live writer is never displaced. It adds no authority and no new state model: it only refuses to
 * let a second writer in.
 *
 * Failure is always closed: an unreadable or unwritable state directory, a live holder, or a
 * lock whose holder cannot be proven dead is a refusal that names the problem. It never guesses
 * that the directory is free.
 */
import { closeSync, fsyncSync, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs';
import { join } from 'node:path';

/** File name inside the state directory. Hidden and owner-only like the stores it protects. */
export const STATE_LOCK_FILE = 'daemon.lock';

/** How many times a stale lock is reclaimed before giving up. A live race must not spin. */
const RECLAIM_ATTEMPTS = 3;

export interface StateDirectoryLockRecord {
  readonly pid: number;
  /** Kernel start time of the holder in clock ticks since boot; detects PID reuse (`null` off Linux). */
  readonly processStartTime: string | null;
  /** Boot id, so a reboot makes every earlier lock provably stale (`null` when unavailable). */
  readonly bootId: string | null;
  readonly acquiredAt: string;
}

export interface StateDirectoryLockOptions {
  /** Process id to record. Defaults to this process. */
  readonly pid?: number;
  /** Clock used for `acquiredAt`, so tests are not time-dependent. */
  readonly now?: () => Date;
  /** Injected for tests; real default reads `/proc`. */
  readonly readFile?: (path: string) => string;
  /** Injected for tests; real default is `process.kill(pid, 0)`. */
  readonly isAlive?: (pid: number) => boolean;
}

export class StateDirectoryLockError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StateDirectoryLockError';
  }
}

export interface StateDirectoryLockHandle {
  readonly path: string;
  readonly record: StateDirectoryLockRecord;
  /** Removes the lock file only if this process still owns it. Safe to call more than once. */
  release(): void;
}

/** Locks held by this process, keyed by absolute lock path, so one process cannot take it twice. */
const heldInProcess = new Map<string, number>();

const errnoCode = (error: unknown): string | undefined =>
  error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;

const defaultReadFile = (path: string): string => readFileSync(path, 'utf8');

/**
 * `process.kill(pid, 0)` reports liveness without signalling. `EPERM` means the process exists but
 * belongs to another user, which is still alive; only `ESRCH` proves it is gone.
 */
const defaultIsAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errnoCode(error) !== 'ESRCH';
  }
};

/** Field 22 of `/proc/<pid>/stat`: start time in clock ticks since boot. */
const readProcessStartTime = (pid: number, readFile: (path: string) => string): string | null => {
  let stat: string;
  try {
    stat = readFile(`/proc/${pid}/stat`);
  } catch {
    return null;
  }
  // The command name is parenthesised and may contain spaces or parentheses, so parse from the
  // last `)` and count fields from there; start time is field 22 overall, 20 after `state`.
  const close = stat.lastIndexOf(')');
  if (close === -1) return null;
  const fields = stat.slice(close + 2).trim().split(/\s+/);
  const startTime = fields[19];
  return startTime !== undefined && /^\d+$/.test(startTime) ? startTime : null;
};

const readBootId = (readFile: (path: string) => string): string | null => {
  try {
    const id = readFile('/proc/sys/kernel/random/boot_id').trim();
    return id.length > 0 ? id : null;
  } catch {
    return null;
  }
};

const parseRecord = (raw: string): StateDirectoryLockRecord | undefined => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // A malformed lock is not free state to steal; it is reported below.
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const candidate = parsed as {
    pid?: unknown;
    processStartTime?: unknown;
    bootId?: unknown;
    acquiredAt?: unknown;
  };
  if (
    typeof candidate.pid !== 'number' ||
    !Number.isSafeInteger(candidate.pid) ||
    candidate.pid <= 0 ||
    typeof candidate.acquiredAt !== 'string'
  )
    return undefined;
  return {
    pid: candidate.pid,
    processStartTime:
      typeof candidate.processStartTime === 'string' ? candidate.processStartTime : null,
    bootId: typeof candidate.bootId === 'string' ? candidate.bootId : null,
    acquiredAt: candidate.acquiredAt,
  };
};

const writeRecord = (fd: number, record: StateDirectoryLockRecord): void => {
  writeSync(fd, `${JSON.stringify(record)}\n`);
  fsyncSync(fd);
};

/**
 * Takes the exclusive writer lock for `stateDirectory`, or throws naming the live holder.
 *
 * `O_EXCL` makes the create atomic, so two processes racing for the same directory cannot both
 * succeed. A stale lock (dead holder, previous boot, or a holder that no longer matches its
 * recorded start time) is removed and the create retried a bounded number of times.
 */
export function acquireStateDirectoryLock(
  stateDirectory: string,
  options: StateDirectoryLockOptions = {},
): StateDirectoryLockHandle {
  const path = join(stateDirectory, STATE_LOCK_FILE);
  const pid = options.pid ?? process.pid;
  const now = options.now ?? (() => new Date());
  const readFile = options.readFile ?? defaultReadFile;
  const isAlive = options.isAlive ?? defaultIsAlive;
  const alreadyHeld = heldInProcess.get(path);
  if (alreadyHeld !== undefined && alreadyHeld === pid)
    throw new StateDirectoryLockError(
      `state directory ${stateDirectory} is already in use by this process; one daemon may open it`,
    );
  const bootId = readBootId(readFile);
  const processStartTime = readProcessStartTime(pid, readFile);
  const record: StateDirectoryLockRecord = {
    pid,
    processStartTime,
    bootId,
    acquiredAt: now().toISOString(),
  };
  for (let attempt = 0; attempt < RECLAIM_ATTEMPTS; attempt += 1) {
    let fd: number | undefined;
    try {
      fd = openSync(path, 'wx', 0o600);
    } catch (error) {
      const code = errnoCode(error);
      if (code !== 'EEXIST')
        throw new StateDirectoryLockError(
          `cannot create the state lock ${path}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      let raw: string;
      try {
        raw = readFileSync(path, 'utf8');
      } catch (readError) {
        if (errnoCode(readError) === 'ENOENT') continue; // released meanwhile
        throw new StateDirectoryLockError(
          `state lock ${path} exists but cannot be read: ${
            readError instanceof Error ? readError.message : String(readError)
          }`,
        );
      }
      const holder = parseRecord(raw);
      if (holder === undefined)
        throw new StateDirectoryLockError(
          `state lock ${path} is malformed; refusing to guess whether its writer is live. Remove it only after confirming no IRP daemon is running.`,
        );
      if (holder.pid === pid)
        throw new StateDirectoryLockError(
          `state directory ${stateDirectory} is already in use by this process (pid ${pid})`,
        );
      // A different boot means the recorded pid cannot be the live holder.
      const differentBoot = holder.bootId !== null && bootId !== null && holder.bootId !== bootId;
      const liveStartTime = differentBoot ? null : readProcessStartTime(holder.pid, readFile);
      const startTimeMismatch =
        !differentBoot &&
        holder.processStartTime !== null &&
        liveStartTime !== null &&
        holder.processStartTime !== liveStartTime;
      const alive =
        !differentBoot && !startTimeMismatch && (liveStartTime !== null || isAlive(holder.pid));
      if (alive)
        throw new StateDirectoryLockError(
          `state directory ${stateDirectory} is in use by live process ${holder.pid} (since ${holder.acquiredAt}); one daemon may open it`,
        );
      try {
        unlinkSync(path);
      } catch (unlinkError) {
        if (errnoCode(unlinkError) !== 'ENOENT')
          throw new StateDirectoryLockError(
            `stale state lock ${path} could not be removed: ${
              unlinkError instanceof Error ? unlinkError.message : String(unlinkError)
            }`,
          );
      }
      continue; // retry the exclusive create
    }
    try {
      writeRecord(fd, record);
    } catch (error) {
      closeSync(fd);
      try {
        unlinkSync(path);
      } catch {
        // The create failed before the record was durable; the next start reclaims it.
      }
      throw error;
    }
    closeSync(fd);
    heldInProcess.set(path, pid);
    let released = false;
    return {
      path,
      record,
      release: (): void => {
        if (released) return;
        released = true;
        heldInProcess.delete(path);
        try {
          unlinkSync(path);
        } catch (error) {
          if (errnoCode(error) !== 'ENOENT') throw error;
        }
      },
    };
  }
  throw new StateDirectoryLockError(
    `state lock ${path} changed ${RECLAIM_ATTEMPTS} times while being reclaimed; refusing to start`,
  );
}