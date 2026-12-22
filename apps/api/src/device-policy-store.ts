import type { SqlExecutor } from '@irp/database';

/**
 * Durable per-device policy pushed from the control plane (issue #463/#411).
 *
 * A policy is configuration data, never authority: the device applies only restrictions that its
 * own host authorization already permits and continues operating locally when the control plane is
 * unreachable. One row per enrolled logical device; each administrator write increments the version
 * so a device (and an operator) can tell which policy it last applied.
 */

export interface DevicePolicy {
  deviceId: string;
  autonomousMode: boolean;
  policyVersion: number;
  updatedBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface DevicePolicyUpsert {
  autonomousMode: boolean;
  updatedBy: string;
}

export interface DevicePolicyStore {
  readonly kind: 'postgres' | 'development-memory' | 'development-memory-injected';
  get(deviceId: string): Promise<DevicePolicy | null>;
  /** Insert or replace the device's policy; an update always increments `policyVersion`. */
  upsert(deviceId: string, input: DevicePolicyUpsert): Promise<DevicePolicy>;
}

const iso = (value: unknown): string => new Date(value as string | Date).toISOString();

interface Row {
  deviceId: string;
  autonomousMode: boolean;
  policyVersion: number | string;
  updatedBy: string;
  createdAt: Date | string;
  updatedAt: Date | string;
}

const fromRow = (row: Row): DevicePolicy => ({
  deviceId: row.deviceId,
  autonomousMode: Boolean(row.autonomousMode),
  policyVersion: Number(row.policyVersion),
  updatedBy: row.updatedBy,
  createdAt: iso(row.createdAt),
  updatedAt: iso(row.updatedAt),
});

const COLUMNS = `"deviceId","autonomousMode","policyVersion","updatedBy","createdAt","updatedAt"`;

export const createPostgresDevicePolicyStore = (sql: SqlExecutor): DevicePolicyStore => ({
  kind: 'postgres',
  async get(deviceId) {
    const rows = await sql.query<Row>(
      `SELECT ${COLUMNS} FROM "DevicePolicy" WHERE "deviceId" = $1`,
      [deviceId],
    );
    return rows[0] ? fromRow(rows[0]) : null;
  },
  async upsert(deviceId, input) {
    const rows = await sql.query<Row>(
      `INSERT INTO "DevicePolicy" (${COLUMNS})
       VALUES ($1,$2,1,$3,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
       ON CONFLICT ("deviceId") DO UPDATE SET
         "autonomousMode" = EXCLUDED."autonomousMode",
         "policyVersion" = "DevicePolicy"."policyVersion" + 1,
         "updatedBy" = EXCLUDED."updatedBy",
         "updatedAt" = CURRENT_TIMESTAMP
       RETURNING ${COLUMNS}`,
      [deviceId, input.autonomousMode, input.updatedBy],
    );
    return fromRow(rows[0]!);
  },
});

/** Development and tests only: production and staging refuse it (see durability.ts). */
export const createMemoryDevicePolicyStore = (
  now: () => number = Date.now,
): DevicePolicyStore => {
  const policies = new Map<string, DevicePolicy>();
  const copy = (policy: DevicePolicy): DevicePolicy => structuredClone(policy);
  return {
    kind: 'development-memory',
    async get(deviceId) {
      const policy = policies.get(deviceId);
      return policy ? copy(policy) : null;
    },
    async upsert(deviceId, input) {
      const existing = policies.get(deviceId);
      const at = new Date(now()).toISOString();
      const policy: DevicePolicy = {
        deviceId,
        autonomousMode: input.autonomousMode,
        policyVersion: (existing?.policyVersion ?? 0) + 1,
        updatedBy: input.updatedBy,
        createdAt: existing?.createdAt ?? at,
        updatedAt: at,
      };
      policies.set(deviceId, policy);
      return copy(policy);
    },
  };
};
