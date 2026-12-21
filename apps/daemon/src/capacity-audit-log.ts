/**
 * Durable, append-only audit sink for capacity events (issue #463, gate G10).
 *
 * The runtime's `EvidencePreservingEventSink` retains events only in a bounded in-memory ring
 * buffer for the life of the process, so a restart loses the trail. This log persists every
 * capacity operator/mutation event the daemon emits to a JSON-lines file on the host
 * (owner-only 0600, fsync before the append resolves), giving a durable, reviewable audit trail
 * of capacity provisioning, release, rollback, recovery and replacement that survives restarts.
 *
 * It adds no authority and is not a second event bus: it only records events the daemon already
 * emitted through the canonical runtime path. Payloads are the same curated, non-sensitive
 * operator-facing fields the runtime sink receives (session ids, states, outcomes, reasons) —
 * never credentials, keys, tunnel configuration or fencing tokens. A corrupt or torn line is
 * skipped on read, never guessed into a record.
 */

import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeSync,
} from 'node:fs';
import { dirname } from 'node:path';

export interface CapacityAuditRecord {
  /** ISO 8601 timestamp when the event was recorded. */
  readonly at: string;
  /** Event name, e.g. `daemon.capacity-release`. */
  readonly event: string;
  /** The curated, non-sensitive event payload. */
  readonly payload: Readonly<Record<string, unknown>>;
}

export class FileCapacityAuditLog {
  constructor(private readonly file: string) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  }

  /**
   * Appends one record and fsyncs it before resolving, so an acknowledged audit record is on
   * durable storage. Throws on a write failure; the caller decides how to surface it (the
   * capacity event itself has already committed and must not be failed by the audit write).
   */
  append(record: CapacityAuditRecord): void {
    const line = `${JSON.stringify(record)}\n`;
    const fd = openSync(this.file, 'a', 0o600);
    try {
      writeSync(fd, line);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }

  /**
   * The most recent records, oldest first, for operator inspection and tests. Torn or corrupt
   * trailing lines are skipped rather than fabricated into records.
   */
  recent(limit = 100): CapacityAuditRecord[] {
    if (limit <= 0 || !existsSync(this.file)) return [];
    const lines = readFileSync(this.file, 'utf8')
      .split('\n')
      .filter((line) => line.trim().length > 0);
    const records: CapacityAuditRecord[] = [];
    for (const line of lines.slice(-limit)) {
      try {
        records.push(JSON.parse(line) as CapacityAuditRecord);
      } catch {
        // Skip a corrupt line; an audit trail never invents a record to fill a gap.
      }
    }
    return records;
  }
}