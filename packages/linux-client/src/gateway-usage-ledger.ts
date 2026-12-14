/**
 * Durable, local usage ledger for gateway allocations.
 *
 * Plain local file, crash-safe (write temp, fsync, rename), never a database: accounting must
 * survive a database, cloud or network outage and a daemon restart. It holds only byte counts and
 * identifiers, never key material. An unreadable or invalid file is an error, not an empty ledger:
 * a ledger that cannot be read cannot prove quota, so enforcement fails closed.
 */
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';
import { emptyUsageState, type GatewayUsageLedger, type GatewayUsageState } from '@irp/resilience-runtime';

const isCounter = (value: unknown): boolean => Number.isSafeInteger(value) && (value as number) >= 0;

function assertState(value: unknown): GatewayUsageState {
  const state = value as GatewayUsageState;
  if (
    typeof value !== 'object' ||
    value === null ||
    state.schemaVersion !== 1 ||
    typeof state.allocations !== 'object' ||
    state.allocations === null ||
    typeof state.closedBytes !== 'object' ||
    state.closedBytes === null
  )
    throw new Error('gateway usage ledger is not valid');
  for (const [id, allocation] of Object.entries(state.allocations)) {
    if (
      allocation?.allocationId !== id ||
      (allocation.owner !== undefined &&
        allocation.owner !== 'gateway-selection' &&
        allocation.owner !== 'capacity-provisioning') ||
      typeof allocation.gatewayId !== 'string' ||
      typeof allocation.interfaceName !== 'string' ||
      !isCounter(allocation.bytesIn) ||
      !isCounter(allocation.bytesOut) ||
      !isCounter(allocation.lastSnapshot?.bytesIn) ||
      !isCounter(allocation.lastSnapshot?.bytesOut) ||
      !Number.isFinite(Date.parse(allocation.lastSnapshot?.measuredAt))
    )
      throw new Error(`gateway usage ledger allocation ${id} is not valid`);
  }
  for (const [id, bytes] of Object.entries(state.closedBytes))
    if (!isCounter(bytes)) throw new Error(`gateway usage ledger total for ${id} is not valid`);
  return state;
}

export class FileGatewayUsageLedger implements GatewayUsageLedger {
  constructor(private readonly file: string) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  }

  read(): GatewayUsageState {
    let text: string;
    try {
      text = readFileSync(this.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyUsageState();
      throw error;
    }
    return assertState(JSON.parse(text));
  }

  write(state: GatewayUsageState): void {
    assertState(state);
    const temp = `${this.file}.${process.pid}.tmp`;
    const fd = openSync(temp, 'w', 0o600);
    try {
      writeSync(fd, JSON.stringify(state));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, this.file);
    const directory = openSync(dirname(this.file), 'r');
    try {
      fsyncSync(directory);
    } finally {
      closeSync(directory);
    }
  }
}
