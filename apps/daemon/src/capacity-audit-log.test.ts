import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileCapacityAuditLog, type CapacityAuditRecord } from './capacity-audit-log.js';

const dirs: string[] = [];
const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'irp-capacity-audit-'));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const record = (event: string, over: Record<string, unknown> = {}): CapacityAuditRecord => ({
  at: '2026-12-21T00:00:00.000Z',
  event,
  payload: { sessionId: 'prov-1', ...over },
});

describe('FileCapacityAuditLog (issue #463 gate G10 durable audit sink)', () => {
  it('appends records as JSON lines in order and reads them back', () => {
    const file = join(tempDir(), 'capacity-audit.jsonl');
    const log = new FileCapacityAuditLog(file);

    log.append(record('daemon.capacity-provision', { state: 'ACTIVE' }));
    log.append(record('daemon.capacity-release', { released: true }));
    log.append(record('daemon.capacity-replace', { replaced: false, breach: 'quota-exhausted' }));

    const recent = log.recent();
    expect(recent.map((r) => r.event)).toEqual([
      'daemon.capacity-provision',
      'daemon.capacity-release',
      'daemon.capacity-replace',
    ]);
    expect(recent[0]?.payload).toMatchObject({ sessionId: 'prov-1', state: 'ACTIVE' });

    // The raw file is one JSON object per line.
    const lines = readFileSync(file, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(3);
    expect(() => JSON.parse(lines[0]!)).not.toThrow();
  });

  it('is durable across process restarts (a new instance reads prior records)', () => {
    const file = join(tempDir(), 'capacity-audit.jsonl');
    new FileCapacityAuditLog(file).append(record('daemon.capacity-rollback', { success: true }));

    // Simulate a restart: a fresh instance over the same file sees the record.
    const reopened = new FileCapacityAuditLog(file);
    expect(reopened.recent().map((r) => r.event)).toEqual(['daemon.capacity-rollback']);
  });

  it('respects the recent(limit) window, oldest first', () => {
    const file = join(tempDir(), 'capacity-audit.jsonl');
    const log = new FileCapacityAuditLog(file);
    for (let i = 0; i < 5; i += 1) log.append(record(`e${i}`));
    expect(log.recent(2).map((r) => r.event)).toEqual(['e3', 'e4']);
    expect(log.recent(0)).toEqual([]);
  });

  it('skips a torn or corrupt trailing line instead of fabricating a record', () => {
    const dir = tempDir();
    const file = join(dir, 'capacity-audit.jsonl');
    new FileCapacityAuditLog(file).append(record('daemon.capacity-release'));
    // Append a torn line (partial JSON, cut mid-value) as a crash would leave.
    const tornLine = '{"at":"2026-12-21T00:00:00.000Z","event":"torn';
    writeFileSync(file, tornLine, { flag: 'a' });

    const recent = new FileCapacityAuditLog(file).recent();
    expect(recent.map((r) => r.event)).toEqual(['daemon.capacity-release']);
  });

  it('returns no records when the file does not exist yet', () => {
    const dir = tempDir();
    const log = new FileCapacityAuditLog(join(dir, 'sub', 'capacity-audit.jsonl'));
    expect(log.recent()).toEqual([]);
    // The constructor created the parent directory even before the first append.
    expect(existsSync(join(dir, 'sub'))).toBe(true);
  });

  it('writes the audit file owner-only (0600)', () => {
    const file = join(tempDir(), 'capacity-audit.jsonl');
    const log = new FileCapacityAuditLog(file);
    log.append(record('daemon.capacity-recovery'));
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });
});