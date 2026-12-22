import type { SqlExecutor } from '@irp/database';

/**
 * Latest device-reported network telemetry (P1-2).
 *
 * One row per enrolled device: the device captures real measurements with its own probes and reports
 * them; the latest report overwrites the previous one. The control plane never substitutes its own
 * server-side probe data for a device's report. Durable in PostgreSQL and shared across API instances.
 */

export const DEVICE_CONNECTIONS = ['online', 'degraded', 'offline'] as const;
export type DeviceConnection = (typeof DEVICE_CONNECTIONS)[number];

export interface DeviceTelemetryReport {
  deviceId: string;
  connection: DeviceConnection;
  interfaceCount: number;
  defaultRouteAvailable: boolean;
  dnsReachable: boolean;
  sampleCount: number;
  availabilityPercent: number;
  medianLatencyMs: number | null;
  packetLossPercent: number;
  capturedAt: string;
}

export interface DeviceTelemetry extends DeviceTelemetryReport {
  reportedAt: string;
}

export interface DeviceTelemetryStore {
  readonly kind: 'postgres' | 'development-memory';
  /** Insert or replace the device's latest report. */
  save(report: DeviceTelemetryReport): Promise<DeviceTelemetry>;
  /** The device's latest report, or null if the device has never reported telemetry. */
  get(deviceId: string): Promise<DeviceTelemetry | null>;
}

const iso = (value: unknown): string | undefined =>
  value === null || value === undefined
    ? undefined
    : new Date(value as string | Date).toISOString();

interface Row {
  deviceId: string;
  connection: DeviceConnection;
  interfaceCount: number | string;
  defaultRouteAvailable: boolean;
  dnsReachable: boolean;
  sampleCount: number | string;
  availabilityPercent: number | string;
  medianLatencyMs: number | string | null;
  packetLossPercent: number | string;
  capturedAt: Date | string;
  reportedAt: Date | string;
}

const fromRow = (row: Row): DeviceTelemetry => ({
  deviceId: row.deviceId,
  connection: row.connection,
  interfaceCount: Number(row.interfaceCount),
  defaultRouteAvailable: Boolean(row.defaultRouteAvailable),
  dnsReachable: Boolean(row.dnsReachable),
  sampleCount: Number(row.sampleCount),
  availabilityPercent: Number(row.availabilityPercent),
  medianLatencyMs:
    row.medianLatencyMs === null || row.medianLatencyMs === undefined
      ? null
      : Number(row.medianLatencyMs),
  packetLossPercent: Number(row.packetLossPercent),
  capturedAt: iso(row.capturedAt)!,
  reportedAt: iso(row.reportedAt)!,
});

const COLUMNS = `"deviceId","connection","interfaceCount","defaultRouteAvailable","dnsReachable","sampleCount","availabilityPercent","medianLatencyMs","packetLossPercent","capturedAt","reportedAt"`;

export const createPostgresDeviceTelemetryStore = (sql: SqlExecutor): DeviceTelemetryStore => ({
  kind: 'postgres',
  async save(report) {
    const rows = await sql.query<Row>(
      `INSERT INTO "DeviceTelemetry" (${COLUMNS})
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,CURRENT_TIMESTAMP)
       ON CONFLICT ("deviceId") DO UPDATE SET
         "connection" = EXCLUDED."connection",
         "interfaceCount" = EXCLUDED."interfaceCount",
         "defaultRouteAvailable" = EXCLUDED."defaultRouteAvailable",
         "dnsReachable" = EXCLUDED."dnsReachable",
         "sampleCount" = EXCLUDED."sampleCount",
         "availabilityPercent" = EXCLUDED."availabilityPercent",
         "medianLatencyMs" = EXCLUDED."medianLatencyMs",
         "packetLossPercent" = EXCLUDED."packetLossPercent",
         "capturedAt" = EXCLUDED."capturedAt",
         "reportedAt" = CURRENT_TIMESTAMP
       RETURNING ${COLUMNS}`,
      [
        report.deviceId,
        report.connection,
        report.interfaceCount,
        report.defaultRouteAvailable,
        report.dnsReachable,
        report.sampleCount,
        report.availabilityPercent,
        report.medianLatencyMs,
        report.packetLossPercent,
        report.capturedAt,
      ],
    );
    return fromRow(rows[0]!);
  },
  async get(deviceId) {
    const rows = await sql.query<Row>(
      `SELECT ${COLUMNS} FROM "DeviceTelemetry" WHERE "deviceId" = $1`,
      [deviceId],
    );
    const row = rows[0];
    return row ? fromRow(row) : null;
  },
});

export const createMemoryDeviceTelemetryStore = (
  now: () => number = Date.now,
): DeviceTelemetryStore => {
  const reports = new Map<string, DeviceTelemetry>();
  return {
    kind: 'development-memory',
    async save(report) {
      const saved: DeviceTelemetry = {
        ...report,
        capturedAt: new Date(report.capturedAt).toISOString(),
        reportedAt: new Date(now()).toISOString(),
      };
      reports.set(report.deviceId, saved);
      return structuredClone(saved);
    },
    async get(deviceId) {
      const saved = reports.get(deviceId);
      return saved ? structuredClone(saved) : null;
    },
  };
};
