import type { RuntimeMode } from '@irp/resilience-runtime';
import {
  readCloudCredentialSecret,
  resolveCloudCommandConfig,
  type CloudCommandConfig,
} from './cloud-commands.js';

/**
 * Device side of per-device policy push (`apps/api/src/device-policy-api.ts`).
 *
 * The control plane stores policy as configuration; it never grants authority. A device fetches
 * only its own policy with its opt-in cloud credential and treats `autonomousMode: false` as a
 * restriction upper bound: a locally safe/simulation host stays safe, a locally live host is
 * narrowed to safe, and a pushed `true` can never elevate a host beyond its own host
 * authorization. Control-plane outages leave the last applied restriction in place or fall back
 * to local configuration; they never fail the daemon open.
 *
 * Opt-in: nothing runs unless the same cloud device configuration as the command channel is set.
 */

export const MIN_POLICY_SECONDS = 10;
export const MAX_POLICY_SECONDS = 300;
export const DEFAULT_POLICY_SECONDS = 60;

export interface CloudPolicyConfig extends CloudCommandConfig {
  readonly intervalMs: number;
}

export type CloudPolicyConfigResult =
  | { readonly enabled: false; readonly error?: undefined }
  | { readonly enabled: false; readonly error: string }
  | { readonly enabled: true; readonly config: CloudPolicyConfig; readonly error?: undefined };

export const resolveCloudPolicyConfig = (env: NodeJS.ProcessEnv): CloudPolicyConfigResult => {
  const base = resolveCloudCommandConfig(env);
  if (!base.enabled)
    return base.error !== undefined ? { enabled: false, error: base.error } : { enabled: false };
  const seconds = Number(env.IRP_CLOUD_POLICY_INTERVAL_SECONDS ?? DEFAULT_POLICY_SECONDS);
  if (!Number.isFinite(seconds))
    return { enabled: false, error: 'IRP_CLOUD_POLICY_INTERVAL_SECONDS is not a number' };
  const clamped = Math.min(MAX_POLICY_SECONDS, Math.max(MIN_POLICY_SECONDS, seconds));
  return { enabled: true, config: { ...base.config, intervalMs: clamped * 1000 } };
};

export interface RemoteDevicePolicy {
  readonly autonomousMode: boolean;
  readonly policyVersion: number;
  readonly updatedBy?: string;
  readonly updatedAt?: string;
}

const POLICY_FIELDS = new Set([
  'deviceId',
  'autonomousMode',
  'policyVersion',
  'updatedBy',
  'updatedAt',
]);

/** Validates the API policy payload field-by-field; anything unexpected is refused, not guessed. */
export const parseRemoteDevicePolicy = (value: unknown): RemoteDevicePolicy => {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Error('policy payload is not an object');
  const fields = value as Record<string, unknown>;
  for (const key of Object.keys(fields))
    if (!POLICY_FIELDS.has(key)) throw new Error(`policy payload has unknown field ${key}`);
  if (typeof fields.autonomousMode !== 'boolean')
    throw new Error('policy autonomousMode must be a boolean');
  if (
    typeof fields.policyVersion !== 'number' ||
    !Number.isSafeInteger(fields.policyVersion) ||
    fields.policyVersion < 0
  )
    throw new Error('policy policyVersion must be a non-negative integer');
  for (const field of ['deviceId', 'updatedBy'] as const) {
    const raw = fields[field];
    if (raw !== undefined && (typeof raw !== 'string' || raw.length === 0 || raw.length > 128))
      throw new Error(`policy ${field} must be a non-empty string of at most 128 characters`);
  }
  const updatedAt = fields.updatedAt;
  if (
    updatedAt !== undefined &&
    (typeof updatedAt !== 'string' || !Number.isFinite(Date.parse(updatedAt)))
  )
    throw new Error('policy updatedAt must be an ISO timestamp');
  return {
    autonomousMode: fields.autonomousMode,
    policyVersion: fields.policyVersion,
    ...(typeof fields.updatedBy === 'string' ? { updatedBy: fields.updatedBy } : {}),
    ...(typeof updatedAt === 'string' ? { updatedAt } : {}),
  };
};

/**
 * The pushed policy can only tighten the host's own authorized runtime mode. `live` narrows to
 * `safe` when remote autonomy is disabled; `safe`/`simulation` are never promoted.
 */
export const resolveRestrictedCycleMode = (
  baseMode: RuntimeMode,
  remoteAutonomousMode: boolean | undefined,
): RuntimeMode => (baseMode === 'live' && remoteAutonomousMode === false ? 'safe' : baseMode);

type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface CloudPolicyLogger {
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
}

export interface CloudPolicyPollerDeps {
  readonly config: CloudPolicyConfig;
  readonly onPolicy: (policy: RemoteDevicePolicy) => void | Promise<void>;
  readonly log: CloudPolicyLogger;
  readonly fetch?: FetchLike;
  readonly readSecret?: (config: CloudCommandConfig) => Promise<string>;
  readonly now?: () => number;
}

export type PolicyPollOutcome = 'applied' | 'error';

interface PolicyEnvelope {
  data?: {
    accessToken?: unknown;
    expiresIn?: unknown;
    device?: { deviceId?: unknown };
  } & Record<string, unknown>;
}

const REQUEST_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 16 * 1024;
const MAX_BACKOFF_MS = 5 * 60_000;
const DEVICE_ID = /^[A-Za-z0-9._:-]{1,128}$/;

const readBoundedJson = async (response: Response): Promise<PolicyEnvelope | undefined> => {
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
    return JSON.parse(new TextDecoder().decode(bytes)) as PolicyEnvelope;
  } catch {
    return undefined;
  }
};

export class CloudPolicyPoller {
  private readonly fetchImpl: FetchLike;
  private readonly readSecret: (config: CloudCommandConfig) => Promise<string>;
  private readonly now: () => number;
  private token: { value: string; deviceId: string; expiresAt: number } | undefined;
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private inFlight: Promise<unknown> = Promise.resolve();
  private failures = 0;

  constructor(private readonly deps: CloudPolicyPollerDeps) {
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
      this.inFlight = this.pollOnce().then((outcome) => {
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
    method: 'GET' | 'POST',
    path: string,
    body: unknown | undefined,
    token?: string,
  ): Promise<{ status: number; json: PolicyEnvelope | undefined }> {
    const response = await this.fetchImpl(`${this.deps.config.apiUrl}${path}`, {
      method,
      headers: {
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      redirect: 'error',
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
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

  /** One poll: fetch this device's own policy and hand it to the host unchanged. */
  async pollOnce(): Promise<PolicyPollOutcome> {
    try {
      const pathFor = (deviceId: string) =>
        `/api/v1/remote/devices/${encodeURIComponent(deviceId)}/policy`;
      const first = await this.accessToken();
      let response = await this.request('GET', pathFor(first.deviceId), undefined, first.value);
      if (response.status === 401) {
        this.token = undefined;
        const renewed = await this.accessToken();
        response = await this.request('GET', pathFor(renewed.deviceId), undefined, renewed.value);
      }
      if (response.status !== 200)
        throw new Error(`policy fetch failed (HTTP ${response.status})`);
      const data = response.json?.data;
      if (data === undefined) throw new Error('policy response carried no data');
      const policy = parseRemoteDevicePolicy(data);
      // The API legitimately includes the target device id; it must never become another device.
      const rawDeviceId = (data as Record<string, unknown>).deviceId;
      if (typeof rawDeviceId === 'string' && rawDeviceId !== first.deviceId)
        throw new Error('policy response is for a different device');
      await this.deps.onPolicy(policy);
      this.failures = 0;
      return 'applied';
    } catch (error) {
      this.failures += 1;
      this.deps.log.warn('cloud policy poll failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      return 'error';
    }
  }
}
