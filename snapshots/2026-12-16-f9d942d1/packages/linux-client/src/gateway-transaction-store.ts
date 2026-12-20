/**
 * Crash-safe record of the one gateway establishment this host is making or has committed.
 *
 * It complements the route journal: that one undoes a single route change, this one says which
 * tunnel interface, route and source belong together and whether they were ever committed.
 * It never contains key material.
 */
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname } from 'node:path';
import type { GatewayTransactionRecord, GatewayTransactionStore } from '@irp/resilience-runtime';

const INTERFACE_NAME_PATTERN = /^[A-Za-z0-9_.-]{1,15}$/;

const isRecord = (value: unknown): value is GatewayTransactionRecord => {
  if (typeof value !== 'object' || value === null) return false;
  const r = value as Record<string, unknown>;
  return (
    r.schemaVersion === 1 &&
    ['establishing', 'committed', 'reverting', 'held'].includes(r.state as string) &&
    typeof r.gatewayId === 'string' &&
    typeof r.interfaceName === 'string' &&
    INTERFACE_NAME_PATTERN.test(r.interfaceName)
  );
};

export class FileGatewayTransactionStore implements GatewayTransactionStore {
  constructor(private readonly file: string) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  }

  read(): GatewayTransactionRecord | undefined {
    let text: string;
    try {
      text = readFileSync(this.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed)) throw new Error('gateway transaction record is not valid');
    return parsed;
  }

  write(record: GatewayTransactionRecord): void {
    const temp = `${this.file}.${process.pid}.tmp`;
    const fd = openSync(temp, 'w', 0o600);
    try {
      writeSync(fd, JSON.stringify(record));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, this.file);
    this.syncDirectory();
  }

  clear(): void {
    try {
      unlinkSync(this.file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    this.syncDirectory();
  }

  private syncDirectory(): void {
    const fd = openSync(dirname(this.file), 'r');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }
}
