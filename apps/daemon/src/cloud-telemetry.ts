import { NetworkMonitoringService, type MonitoringSnapshot } from '@irp/network';
import {
  readCloudCredentialSecret,
  resolveCloudCommandConfig,
  type CloudCommandConfig,
} from './cloud-commands.js';

/**
 * Device side of real network telemetry (`PUT /api/v1/remote/devices/:deviceId/telemetry`).
 *
 * The daemon captures real measurements with the canonical `@irp/network` probes and reports the
 * latest snapshot to the control plane, authenticated with the same opt-in cloud device credential
 * as the command channel (`IRP_CLOUD_API_URL`, `IRP_CLOUD_CREDENTIAL_ID`, systemd credential). Only
 * measurements collected on this device are sent; the control plane never substitutes its own
 * server probe data. Opt-in: nothing happens unless the cloud device configuration is enabled.
 */

export const MIN_TELEMETRY_SECONDS = 30;
export const MAX_TELEMETRY_SECONDS = 3600;
export const DEFAULT_TELEMETRY_SECONDS = 60;

export type CloudConnection = 'online' | 'degraded' | 'offline';

export interface DeviceTelemetryPayload {
  connection: CloudConnection;
  interfaceCount: number;
  defaultRouteAvailable: boolean;
  dnsReachable: boolean;
  sampleCount: number;
  availabilityPercent: number;
  medianLatencyMs: number | null;
  packetLossPercent: number;
  capturedAt: string;
}

export interface CloudTelemetryConfig extends CloudCommandConfig {
  readonly intervalMs: number;
}

export type CloudTelemetryConfigResult =
  | { readonly enabled: false; readonly error?: undefined }
  | { readonly enabled: false; readonly error: string }
  | { readonly enabled: true; readonly config: CloudTelemetryConfig; readonly error?: undefined };

export const resolveCloudTelemetryConfig = (
  env: NodeJS.ProcessEnv,
): CloudTelemetryConfigResult => {
  const base = resolveCloudCommandConfig(env);
  if (!base.enabled) return base.error !== undefined ? { enabled: false, error: base.error } : { enabled: false };
  const seconds = Number(env.IRP_CLOUD_TELEMETRY_INTERVAL_SECONDS ?? DEFAULT_TELEMETRY_SECONDS);
  if (!Number.isFinite(seconds))
    return { enabled: false, error: 'IRP_CLOUD_TELEMETRY_INTERVAL_SECONDS is not a number' };
  const clamped = Math.min(MAX_TELEMETRY_SECONDS, Math.max(MIN_TELEMETRY_SECONDS, seconds));
  return { enabled: true, config: { ...base.config, intervalMs: clamped * 1000 } };
};

export type TelemetryMonitor = Pick<NetworkMonitoringService, 'runOnce'>;

/** Derives the reported snapshot from real local probe measurements. */
export const createNetworkTelemetryCapture = (
  monitor: TelemetryMonitor = new NetworkMonitoringService(),
): (() => Promise<DeviceTelemetryPayload>) => {
  return async () => {
    const snapshot: MonitoringSnapshot = await monitor.runOnce();
    const { measurements } = snapshot;
    const latestDns = measurements.find((m) => m.probeType === 'dns');
    const latestInterfaces = measurements.filter((m) => m.probeType === 'ip');
    const successful = measurements.filter((m) => m.success);
    const latencies = successful
      .map((m) => m.latency)
      .filter((latency): latency is number => typeof latency === 'number')
      .sort((a, b) => a - b);
    const total = measurements.length;
    const successCount = successful.length;
    return {
      connection:
        snapshot.status === 'healthy'
          ? 'online'
          : snapshot.status === 'degraded'
            ? 'degraded'
            : 'offline',
      interfaceCount: latestInterfaces.length,
      defaultRouteAvailable: latestInterfaces.length > 0,
      dnsReachable: Boolean(latestDns?.success),
      sampleCount: total,
      availabilityPercent: total > 0 ? (successCount / total) * 100 : 0,
      medianLatencyMs: latencies.length > 0 ? latencies[Math.floor(latencies.length / 2)]! : null,
      packetLossPercent: total > 0 ? ((total - successCount) / total) * 100 : 0,
      capturedAt: new Date(snapshot.score.timestamp).toISOString(),
    };
  };
};

type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface CloudTelemetryLogger {
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
}

export interface CloudTelemetryReporterDeps {
  readonly config: CloudTelemetryConfig;
  readonly capture: () => Promise<DeviceTelemetryPayload>;
  readonly log: CloudTelemetryLogger;
  readonly fetch?: FetchLike;
  readonly readSecret?: (config: CloudCommandConfig) => Promise<string>;
  readonly now?: () => number;
}

export type TelemetryReportOutcome = 'reported' | 'error';

interface TelemetryEnvelope {
  data?: {
    accessToken?: unknown;
    expiresIn?: unknown;
    device?: { deviceId?: unknown };
  };
}

const REQUEST_TIMEOUT_MS = 15_000;
const CAPTURE_TIMEOUT_MS = 30_000;
const MAX_RESPONSE_BYTES = 16 * 1024;
const MAX_BACKOFF_MS = 5 * 60_000;
const DEVICE_ID = /^[A-Za-z0-9._:-]{1,128}$/;

const readBoundedJson = async (response: Response): Promise<TelemetryEnvelope | undefined> => {
  if (!response.body) return undefined;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => undefined);
        return undefined;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as TelemetryEnvelope;
  } catch {
    return undefined;
  }
};

const withTimeout = async <T>(work: Promise<T>, ms: number, what: string): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};

export class CloudTelemetryReporter {
  private readonly fetchImpl: FetchLike;
  private readonly readSecret: (config: CloudCommandConfig) => Promise<string>;
  private readonly now: () => number;
  private token: { value: string; deviceId: string; expiresAt: number } | undefined;
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private inFlight: Promise<unknown> = Promise.resolve();
  private failures = 0;

  constructor(private readonly deps: CloudTelemetryReporterDeps) {
    this.fetchImpl = deps.fetch ?? ((input, init) => fetch(input, init));
    this.readSecret = deps.readSecret ?? readCloudCredentialSecret;
    this.now = deps.now ?? Date.now;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.schedule(0);
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    await this.inFlight.catch(() => undefined);
  }

  private schedule(delayMs: number): void {
    if (!this.running) return;
    this.timer = setTimeout(() => {
      this.inFlight = this.reportOnce().then((outcome) => {
        const next =
          outcome === 'error'
            ? Math.min(
                MAX_BACKOFF_MS,
                this.deps.config.intervalMs * 2 ** Math.min(this.failures, 4),
              )
            : this.deps.config.intervalMs;
        this.schedule(next);
      });
    }, delayMs);
    this.timer.unref?.();
  }

  private async request(
    method: 'POST' | 'PUT',
    path: string,
    body: unknown,
    token?: string,
  ): Promise<{ status: number; json: TelemetryEnvelope | undefined }> {
    const response = await this.fetchImpl(`${this.deps.config.apiUrl}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      redirect: 'error',
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const json = await readBoundedJson(response);
    return { status: response.status, json };
  }

  private async accessToken(): Promise<{ value: string; deviceId: string }> {
    if (this.token && this.token.expiresAt - 60_000 > this.now())
      return { value: this.token.value, deviceId: this.token.deviceId };
    const secret = await this.readSecret(this.deps.config);
    const { status, json } = await this.request('POST', '/api/v1/auth/remote/token', {
      credentialId: this.deps.config.credentialId,
      secret,
    });
    const value = json?.data?.accessToken;
    const deviceId = json?.data?.device?.deviceId;
    if (
      status !== 200 ||
      typeof value !== 'string' ||
      typeof deviceId !== 'string' ||
      !DEVICE_ID.test(deviceId)
    )
      throw new Error(`device authentication was refused (HTTP ${status})`);
    const expiresIn = typeof json?.data?.expiresIn === 'number' ? json.data.expiresIn : 300;
    this.token = { value, deviceId, expiresAt: this.now() + expiresIn * 1000 };
    return { value, deviceId };
  }

  /** One report: capture real local measurements and send the latest snapshot to the control plane. */
  async reportOnce(): Promise<TelemetryReportOutcome> {
    try {
      const payload = await withTimeout(this.deps.capture(), CAPTURE_TIMEOUT_MS, 'telemetry capture');
      const pathFor = (deviceId: string) =>
        `/api/v1/remote/devices/${encodeURIComponent(deviceId)}/telemetry`;
      const first = await this.accessToken();
      let response = await this.request('PUT', pathFor(first.deviceId), payload, first.value);
      if (response.status === 401) {
        this.token = undefined;
        const renewed = await this.accessToken();
        response = await this.request('PUT', pathFor(renewed.deviceId), payload, renewed.value);
      }
      if (response.status !== 200)
        throw new Error(`telemetry report failed (HTTP ${response.status})`);
      this.failures = 0;
      this.deps.log.info('cloud telemetry reported', {
        deviceId: first.deviceId,
        connection: payload.connection,
        sampleCount: payload.sampleCount,
      });
      return 'reported';
    } catch (error) {
      this.failures += 1;
      this.deps.log.warn('cloud telemetry report failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      return 'error';
    }
  }
}
