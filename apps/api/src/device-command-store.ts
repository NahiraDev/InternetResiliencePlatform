import { randomUUID } from 'node:crypto';
import type { SqlExecutor } from '@irp/database';

/**
 * Durable cloud-to-device command queue (control plane).
 *
 * The queue only carries requests. A device decides what it executes, and on a Linux device every
 * action still goes through `@irp/resilience-runtime`, the sole control authority; nothing here is a
 * second control plane. Only the allowlisted command types below can exist: the API validates them
 * and the PostgreSQL table enforces the same list with a CHECK constraint.
 */

export const DEVICE_COMMAND_TYPES = ['report-status', 'refresh-probes', 'revert-gateway'] as const;
export type DeviceCommandType = (typeof DEVICE_COMMAND_TYPES)[number];
export type DeviceCommandStatus = 'queued' | 'leased' | 'succeeded' | 'failed' | 'expired';

export interface DeviceCommand {
  id: string;
  deviceId: string;
  type: DeviceCommandType;
  payload: Record<string, unknown>;
  status: DeviceCommandStatus;
  attempts: number;
  maxAttempts: number;
  createdBy: string;
  createdAt: string;
  expiresAt: string;
  leasedAt?: string;
  leaseExpiresAt?: string;
  completedAt?: string;
  result?: Record<string, unknown>;
}

export interface EnqueueCommandInput {
  deviceId: string;
  type: DeviceCommandType;
  payload?: Record<string, unknown>;
  createdBy: string;
  ttlSeconds: number;
  maxAttempts?: number;
}

export const DEFAULT_LEASE_SECONDS = 60;
export const MAX_RESULT_BYTES = 16 * 1024;

export interface DeviceCommandStore {
  readonly kind: 'postgres' | 'development-memory';
  enqueue(input: EnqueueCommandInput): Promise<DeviceCommand>;
  /**
   * Atomically hands the oldest runnable command of this device to exactly one caller and starts its lease.
   * Expired queued commands become `expired`; a command whose lease ran out is retried until `maxAttempts`,
   * then marked `failed`. Returns null when nothing is runnable.
   */
  lease(deviceId: string, leaseSeconds?: number): Promise<DeviceCommand | null>;
  /** Only the device that holds an unexpired lease can finish a command. Null otherwise (including a repeated ack). */
  complete(
    deviceId: string,
    commandId: string,
    outcome: { status: 'succeeded' | 'failed'; result?: Record<string, unknown> },
  ): Promise<DeviceCommand | null>;
  get(commandId: string): Promise<DeviceCommand | null>;
  listForDevice(deviceId: string, limit?: number): Promise<DeviceCommand[]>;
}

const iso = (value: unknown): string | undefined =>
  value === null || value === undefined
    ? undefined
    : new Date(value as string | Date).toISOString();

interface Row {
  id: string;
  deviceId: string;
  type: DeviceCommandType;
  payload: Record<string, unknown>;
  status: DeviceCommandStatus;
  attempts: number;
  maxAttempts: number;
  createdBy: string;
  createdAt: Date | string;
  expiresAt: Date | string;
  leasedAt: Date | string | null;
  leaseExpiresAt: Date | string | null;
  completedAt: Date | string | null;
  result: Record<string, unknown> | null;
}

const fromRow = (row: Row): DeviceCommand => ({
  id: row.id,
  deviceId: row.deviceId,
  type: row.type,
  payload: row.payload ?? {},
  status: row.status,
  attempts: row.attempts,
  maxAttempts: row.maxAttempts,
  createdBy: row.createdBy,
  createdAt: iso(row.createdAt)!,
  expiresAt: iso(row.expiresAt)!,
  ...(row.leasedAt ? { leasedAt: iso(row.leasedAt)! } : {}),
  ...(row.leaseExpiresAt ? { leaseExpiresAt: iso(row.leaseExpiresAt)! } : {}),
  ...(row.completedAt ? { completedAt: iso(row.completedAt)! } : {}),
  ...(row.result ? { result: row.result } : {}),
});

const COLUMNS = `"id","deviceId","type","payload","status","attempts","maxAttempts","createdBy","createdAt","expiresAt","leasedAt","leaseExpiresAt","completedAt","result"`;

export const createPostgresDeviceCommandStore = (sql: SqlExecutor): DeviceCommandStore => ({
  kind: 'postgres',
  async enqueue(input) {
    const rows = await sql.query<Row>(
      `INSERT INTO "DeviceCommand" ("deviceId","type","payload","createdBy","expiresAt","maxAttempts")
       VALUES ($1,$2,$3::jsonb,$4, now() + make_interval(secs => $5), $6)
       RETURNING ${COLUMNS}`,
      [
        input.deviceId,
        input.type,
        JSON.stringify(input.payload ?? {}),
        input.createdBy,
        input.ttlSeconds,
        input.maxAttempts ?? 3,
      ],
    );
    return fromRow(rows[0]!);
  },
  async lease(deviceId, leaseSeconds = DEFAULT_LEASE_SECONDS) {
    // One statement, so concurrent pollers (several API instances) can never lease the same command:
    // FOR UPDATE SKIP LOCKED makes the second poller skip a row the first one holds.
    const rows = await sql.query<Row>(
      `WITH housekeeping_expired AS (
         UPDATE "DeviceCommand" SET "status"='expired', "completedAt"=now()
          WHERE "deviceId"=$1 AND "status"='queued' AND "expiresAt" <= now()
          RETURNING 1
       ), housekeeping_exhausted AS (
         UPDATE "DeviceCommand"
            SET "status"='failed', "completedAt"=now(), "result"='{"error":"lease-expired"}'::jsonb
          WHERE "deviceId"=$1 AND "status"='leased' AND "leaseExpiresAt" <= now() AND "attempts" >= "maxAttempts"
          RETURNING 1
       ), candidate AS (
         SELECT "id" FROM "DeviceCommand"
          WHERE "deviceId"=$1 AND "expiresAt" > now()
            AND ("status"='queued' OR ("status"='leased' AND "leaseExpiresAt" <= now() AND "attempts" < "maxAttempts"))
          ORDER BY "createdAt", "id"
          LIMIT 1
          FOR UPDATE SKIP LOCKED
       )
       UPDATE "DeviceCommand" c
          SET "status"='leased', "attempts"=c."attempts"+1, "leasedAt"=now(),
              "leaseExpiresAt"=now() + make_interval(secs => $2)
         FROM candidate WHERE c."id"=candidate."id"
       RETURNING ${COLUMNS.replace(/"(\w+)"/g, 'c."$1"')}`,
      [deviceId, leaseSeconds],
    );
    return rows[0] ? fromRow(rows[0]) : null;
  },
  async complete(deviceId, commandId, outcome) {
    const rows = await sql.query<Row>(
      `UPDATE "DeviceCommand"
          SET "status"=$3, "completedAt"=now(), "result"=$4::jsonb
        WHERE "id"=$1 AND "deviceId"=$2 AND "status"='leased' AND "leaseExpiresAt" > now()
        RETURNING ${COLUMNS}`,
      [commandId, deviceId, outcome.status, outcome.result ? JSON.stringify(outcome.result) : null],
    );
    return rows[0] ? fromRow(rows[0]) : null;
  },
  async get(commandId) {
    const rows = await sql.query<Row>(`SELECT ${COLUMNS} FROM "DeviceCommand" WHERE "id"=$1`, [
      commandId,
    ]);
    return rows[0] ? fromRow(rows[0]) : null;
  },
  async listForDevice(deviceId, limit = 50) {
    const rows = await sql.query<Row>(
      `SELECT ${COLUMNS} FROM "DeviceCommand" WHERE "deviceId"=$1 ORDER BY "createdAt" DESC, "id" DESC LIMIT $2`,
      [deviceId, Math.min(Math.max(1, limit), 200)],
    );
    return rows.map(fromRow);
  },
});

/** Development and tests only: production and staging refuse it (see durability.ts). */
export const createMemoryDeviceCommandStore = (
  now: () => number = Date.now,
): DeviceCommandStore => {
  const commands = new Map<string, DeviceCommand>();
  const copy = (c: DeviceCommand): DeviceCommand => structuredClone(c);
  return {
    kind: 'development-memory',
    async enqueue(input) {
      const created = now();
      const command: DeviceCommand = {
        id: randomUUID(),
        deviceId: input.deviceId,
        type: input.type,
        payload: input.payload ?? {},
        status: 'queued',
        attempts: 0,
        maxAttempts: input.maxAttempts ?? 3,
        createdBy: input.createdBy,
        createdAt: new Date(created).toISOString(),
        expiresAt: new Date(created + input.ttlSeconds * 1000).toISOString(),
      };
      commands.set(command.id, command);
      return copy(command);
    },
    async lease(deviceId, leaseSeconds = DEFAULT_LEASE_SECONDS) {
      const t = now();
      const mine = [...commands.values()]
        .filter((c) => c.deviceId === deviceId)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
      for (const c of mine) {
        if (c.status === 'queued' && Date.parse(c.expiresAt) <= t) {
          c.status = 'expired';
          c.completedAt = new Date(t).toISOString();
        } else if (
          c.status === 'leased' &&
          Date.parse(c.leaseExpiresAt!) <= t &&
          c.attempts >= c.maxAttempts
        ) {
          c.status = 'failed';
          c.completedAt = new Date(t).toISOString();
          c.result = { error: 'lease-expired' };
        }
      }
      const next = mine.find(
        (c) =>
          Date.parse(c.expiresAt) > t &&
          (c.status === 'queued' ||
            (c.status === 'leased' &&
              Date.parse(c.leaseExpiresAt!) <= t &&
              c.attempts < c.maxAttempts)),
      );
      if (!next) return null;
      next.status = 'leased';
      next.attempts += 1;
      next.leasedAt = new Date(t).toISOString();
      next.leaseExpiresAt = new Date(t + leaseSeconds * 1000).toISOString();
      return copy(next);
    },
    async complete(deviceId, commandId, outcome) {
      const c = commands.get(commandId);
      if (
        !c ||
        c.deviceId !== deviceId ||
        c.status !== 'leased' ||
        Date.parse(c.leaseExpiresAt!) <= now()
      )
        return null;
      c.status = outcome.status;
      c.completedAt = new Date(now()).toISOString();
      if (outcome.result) c.result = outcome.result;
      return copy(c);
    },
    async get(commandId) {
      const c = commands.get(commandId);
      return c ? copy(c) : null;
    },
    async listForDevice(deviceId, limit = 50) {
      return [...commands.values()]
        .filter((c) => c.deviceId === deviceId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, Math.min(Math.max(1, limit), 200))
        .map(copy);
    },
  };
};
