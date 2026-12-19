import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { ControlPort } from './control-server.js';

/**
 * Device side of the cloud command channel (`apps/api/src/device-command-api.ts`).
 *
 * The daemon asks the control plane for work; it never listens for it. Each command is turned into a call on
 * the same `ControlPort` the local `irp` socket uses, so `ResilienceRuntime` stays the only authority and the
 * existing safeguards (live mutation flag, authorization, verification, rollback) apply unchanged. Only the
 * three allowlisted command types exist; anything else is reported back as failed and never executed.
 *
 * Opt-in: nothing happens unless `IRP_CLOUD_API_URL` is set. The device secret is a systemd credential, never
 * an environment value, and is not logged.
 */

export const CLOUD_COMMAND_TYPES = ['report-status', 'refresh-probes', 'revert-gateway'] as const;

export interface CloudCommandConfig {
  readonly apiUrl: string;
  readonly credentialId: string;
  readonly credentialRef: string;
  readonly credentialsDirectory: string;
  readonly pollIntervalMs: number;
}

export type CloudCommandConfigResult =
  | { readonly enabled: false; readonly error?: undefined }
  | { readonly enabled: false; readonly error: string }
  | { readonly enabled: true; readonly config: CloudCommandConfig; readonly error?: undefined };

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const REF = /^[A-Za-z0-9._-]{1,64}$/;
const ID = /^[A-Za-z0-9._:-]{1,128}$/;
const MIN_POLL_SECONDS = 10;
const MAX_POLL_SECONDS = 300;
const DEFAULT_POLL_SECONDS = 30;

export const resolveCloudCommandConfig = (env: NodeJS.ProcessEnv): CloudCommandConfigResult => {
  const raw = env.IRP_CLOUD_API_URL?.trim();
  if (!raw) return { enabled: false };
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { enabled: false, error: 'IRP_CLOUD_API_URL is not a valid URL' };
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.has(url.hostname)))
    return { enabled: false, error: 'IRP_CLOUD_API_URL must use https (http only for loopback)' };
  if (url.username || url.password || url.search || url.hash)
    return {
      enabled: false,
      error: 'IRP_CLOUD_API_URL must not carry credentials, a query or a fragment',
    };
  const credentialId = env.IRP_CLOUD_CREDENTIAL_ID?.trim() ?? '';
  if (!ID.test(credentialId))
    return { enabled: false, error: 'IRP_CLOUD_CREDENTIAL_ID is missing or malformed' };
  const credentialRef = env.IRP_CLOUD_CREDENTIAL_REF?.trim() || 'irp-cloud-device-secret';
  if (!REF.test(credentialRef))
    return {
      enabled: false,
      error: 'IRP_CLOUD_CREDENTIAL_REF must be a simple systemd credential name',
    };
  const credentialsDirectory = env.CREDENTIALS_DIRECTORY?.trim();
  if (!credentialsDirectory)
    return {
      enabled: false,
      error: `CREDENTIALS_DIRECTORY is not set: deliver the device secret as the systemd credential "${credentialRef}"`,
    };
  const seconds = Number(env.IRP_CLOUD_POLL_INTERVAL_SECONDS ?? DEFAULT_POLL_SECONDS);
  if (!Number.isFinite(seconds))
    return { enabled: false, error: 'IRP_CLOUD_POLL_INTERVAL_SECONDS is not a number' };
  const clamped = Math.min(MAX_POLL_SECONDS, Math.max(MIN_POLL_SECONDS, seconds));
  return {
    enabled: true,
    config: {
      apiUrl: url.origin + url.pathname.replace(/\/+$/, ''),
      credentialId,
      credentialRef,
      credentialsDirectory,
      pollIntervalMs: clamped * 1000,
    },
  };
};

type RuntimePort = Pick<ControlPort, 'health' | 'cycle' | 'gatewayRevert'>;
type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface CloudCommandLogger {
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

export interface CloudCommandPollerDeps {
  readonly config: CloudCommandConfig;
  readonly port: RuntimePort;
  readonly log: CloudCommandLogger;
  readonly fetch?: FetchLike;
  readonly readSecret?: (config: CloudCommandConfig) => Promise<string>;
  readonly now?: () => number;
  /** Where finished command outcomes are remembered so a re-delivered command is acknowledged, not re-run. */
  readonly journalPath?: string;
}

export type PollOutcome = 'idle' | 'handled' | 'error';

const REQUEST_TIMEOUT_MS = 15_000;
// The API leases a command for 60 s; finishing and acknowledging after that is refused, so stop earlier.
const COMMAND_TIMEOUT_MS = 40_000;
const MAX_RESULT_BYTES = 12 * 1024;
const MAX_RESPONSE_BYTES = 64 * 1024;
const MAX_BACKOFF_MS = 5 * 60_000;

export const readCloudCredentialSecret = async (config: CloudCommandConfig): Promise<string> => {
  const value = (
    await readFile(join(config.credentialsDirectory, config.credentialRef), 'utf8')
  ).trim();
  if (!value) throw new Error(`systemd credential "${config.credentialRef}" is empty`);
  return value;
};

const bounded = (value: unknown): Record<string, unknown> => {
  const result = (typeof value === 'object' && value !== null ? value : { value }) as Record<
    string,
    unknown
  >;
  const text = JSON.stringify(result);
  return Buffer.byteLength(text) <= MAX_RESULT_BYTES
    ? result
    : { truncated: true, bytes: Buffer.byteLength(text) };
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

interface ApiEnvelope {
  data?: { accessToken?: unknown; expiresIn?: unknown } & Partial<LeasedCommand>;
}

/**
 * Read an API response with a hard byte ceiling before JSON parsing. Content-Length is
 * an early rejection hint only: the streamed byte count is authoritative because
 * responses may be chunked, compressed, or have a missing/incorrect length header.
 */
const readBoundedJson = async (response: Response): Promise<ApiEnvelope | undefined> => {
  const contentLength = response.headers.get('content-length');
  if (contentLength !== null && /^\d+$/.test(contentLength)) {
    const declaredBytes = Number(contentLength);
    if (!Number.isSafeInteger(declaredBytes) || declaredBytes > MAX_RESPONSE_BYTES) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`cloud command API response exceeds ${MAX_RESPONSE_BYTES} bytes`);
    }
  }

  if (!response.body) return undefined;

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new Error(`cloud command API response exceeds ${MAX_RESPONSE_BYTES} bytes`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as ApiEnvelope;
  } catch {
    return undefined;
  }
};

interface LeasedCommand {
  id: string;
  type: string;
  payload?: Record<string, unknown>;
  expiresAt?: string;
}

interface CommandOutcome {
  status: 'succeeded' | 'failed';
  result: Record<string, unknown>;
}

const JOURNAL_MAX_ENTRIES = 64;
const JOURNAL_MAX_AGE_MS = 24 * 60 * 60_000;

/**
 * Outcomes of commands this daemon already ran, keyed by command id. The control plane delivers at least
 * once (a lost acknowledgement, an expired lease or a restart re-leases the same command), so the device is
 * what makes execution happen at most once per delivery id. Bounded, written atomically with mode 0600
 * before the acknowledgement is sent, and best effort: an unreadable file starts empty.
 */
class CommandJournal {
  private entries = new Map<string, { outcome: CommandOutcome; at: number }>();
  private loaded = false;

  constructor(
    private readonly path: string | undefined,
    private readonly now: () => number,
    private readonly log: CloudCommandLogger,
  ) {}

  private async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    if (!this.path) return;
    try {
      const parsed = JSON.parse(await readFile(this.path, 'utf8')) as {
        entries?: Record<string, { outcome?: CommandOutcome; at?: number }>;
      };
      for (const [id, entry] of Object.entries(parsed.entries ?? {})) {
        if (
          entry?.outcome &&
          (entry.outcome.status === 'succeeded' || entry.outcome.status === 'failed') &&
          typeof entry.at === 'number'
        )
          this.entries.set(id, { outcome: entry.outcome, at: entry.at });
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        this.log.warn('cloud command journal unreadable, starting empty', {
          error: error instanceof Error ? error.message : String(error),
        });
    }
  }

  async find(id: string): Promise<CommandOutcome | undefined> {
    await this.load();
    return this.entries.get(id)?.outcome;
  }

  async record(id: string, outcome: CommandOutcome): Promise<void> {
    await this.load();
    const cutoff = this.now() - JOURNAL_MAX_AGE_MS;
    this.entries.set(id, { outcome, at: this.now() });
    for (const [key, entry] of this.entries) if (entry.at < cutoff) this.entries.delete(key);
    while (this.entries.size > JOURNAL_MAX_ENTRIES)
      this.entries.delete(this.entries.keys().next().value as string);
    if (!this.path) return;
    try {
      await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
      const temporary = `${this.path}.tmp`;
      await writeFile(temporary, JSON.stringify({ entries: Object.fromEntries(this.entries) }), {
        mode: 0o600,
      });
      await rename(temporary, this.path);
    } catch (error) {
      this.log.warn('cloud command journal could not be written', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

export class CloudCommandPoller {
  private readonly fetchImpl: FetchLike;
  private readonly readSecret: (config: CloudCommandConfig) => Promise<string>;
  private readonly now: () => number;
  private token: { value: string; expiresAt: number } | undefined;
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private inFlight: Promise<unknown> = Promise.resolve();
  private failures = 0;
  private readonly journal: CommandJournal;

  constructor(private readonly deps: CloudCommandPollerDeps) {
    this.fetchImpl = deps.fetch ?? ((input, init) => fetch(input, init));
    this.readSecret = deps.readSecret ?? readCloudCredentialSecret;
    this.now = deps.now ?? Date.now;
    this.journal = new CommandJournal(deps.journalPath, this.now, deps.log);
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
        // A handled command may be followed by more work: check again soon instead of waiting a full interval.
        const next =
          outcome === 'handled'
            ? 1_000
            : outcome === 'error'
              ? Math.min(
                  MAX_BACKOFF_MS,
                  this.deps.config.pollIntervalMs * 2 ** Math.min(this.failures, 4),
                )
              : this.deps.config.pollIntervalMs;
        this.schedule(next);
      });
    }, delayMs);
    this.timer.unref?.();
  }

  private async request(
    path: string,
    body: unknown,
    token?: string,
  ): Promise<{ status: number; json: ApiEnvelope | undefined }> {
    const response = await this.fetchImpl(`${this.deps.config.apiUrl}${path}`, {
      method: 'POST',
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

  /** An authenticated call. A 401 means the token was rotated or expired early: renew it once and retry. */
  private async authorized(
    path: string,
    body: unknown,
  ): Promise<{ status: number; json: ApiEnvelope | undefined }> {
    let response = await this.request(path, body, await this.accessToken());
    if (response.status === 401) {
      this.token = undefined;
      response = await this.request(path, body, await this.accessToken());
    }
    return response;
  }

  private async accessToken(): Promise<string> {
    if (this.token && this.token.expiresAt - 60_000 > this.now()) return this.token.value;
    const secret = await this.readSecret(this.deps.config);
    const { status, json } = await this.request('/api/v1/auth/remote/token', {
      credentialId: this.deps.config.credentialId,
      secret,
    });
    const value = json?.data?.accessToken;
    if (status !== 200 || typeof value !== 'string')
      throw new Error(`device authentication was refused (HTTP ${status})`);
    const expiresIn = typeof json?.data?.expiresIn === 'number' ? json.data.expiresIn : 300;
    this.token = { value, expiresAt: this.now() + expiresIn * 1000 };
    return value;
  }

  /** One poll: authenticate if needed, lease at most one command, run it once, acknowledge it. */
  async pollOnce(): Promise<PollOutcome> {
    try {
      const pulled = await this.authorized('/api/v1/remote/commands/pull', {});
      if (pulled.status === 401 || pulled.status === 403) {
        this.token = undefined;
        throw new Error(`command pull was refused (HTTP ${pulled.status})`);
      }
      if (pulled.status !== 200) throw new Error(`command pull failed (HTTP ${pulled.status})`);
      const command = pulled.json?.data as LeasedCommand | null | undefined;
      if (!command) {
        this.failures = 0;
        return 'idle';
      }
      // Re-delivery (lost acknowledgement, expired lease, daemon restart): replay the recorded outcome.
      let outcome = await this.journal.find(command.id);
      if (outcome) {
        this.deps.log.info('cloud command already executed, re-acknowledging', {
          commandId: command.id,
        });
      } else {
        outcome = await this.run(command);
        // Written before the acknowledgement so a crash or a dropped connection cannot cause a second run.
        await this.journal.record(command.id, outcome);
      }
      const ack = await this.authorized(
        `/api/v1/remote/commands/${encodeURIComponent(command.id)}/result`,
        outcome,
      );
      if (ack.status !== 200)
        this.deps.log.warn('cloud command acknowledgement refused', {
          commandId: command.id,
          status: ack.status,
        });
      this.failures = 0;
      return 'handled';
    } catch (error) {
      this.failures += 1;
      this.deps.log.warn('cloud command poll failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      return 'error';
    }
  }

  private async run(command: LeasedCommand): Promise<CommandOutcome> {
    // The control plane refuses to lease an expired command; a clock-skewed or replayed one is still not run.
    const expiresAt = command.expiresAt ? Date.parse(command.expiresAt) : undefined;
    if (expiresAt !== undefined && Number.isFinite(expiresAt) && expiresAt <= this.now())
      return { status: 'failed', result: { error: 'command expired before execution' } };
    return this.execute(command);
  }

  private async execute(
    command: LeasedCommand,
  ): Promise<{ status: 'succeeded' | 'failed'; result: Record<string, unknown> }> {
    const { port } = this.deps;
    try {
      switch (command.type) {
        case 'report-status':
          return {
            status: 'succeeded',
            result: bounded(
              await withTimeout(
                Promise.resolve(port.health()),
                COMMAND_TIMEOUT_MS,
                'report-status',
              ),
            ),
          };
        case 'refresh-probes':
          // Safe mode observes and decides; live mutation stays governed by the daemon's own configuration.
          return {
            status: 'succeeded',
            result: bounded(
              await withTimeout(
                Promise.resolve(port.cycle('safe')),
                COMMAND_TIMEOUT_MS,
                'refresh-probes',
              ),
            ),
          };
        case 'revert-gateway': {
          const gatewayId = command.payload?.gatewayId;
          if (typeof gatewayId !== 'string' || gatewayId.length === 0 || gatewayId.length > 128)
            return { status: 'failed', result: { error: 'gatewayId is required' } };
          const result = await withTimeout(
            port.gatewayRevert({ gatewayId }),
            COMMAND_TIMEOUT_MS,
            'revert-gateway',
          );
          // Only explicit terminal success outcomes count as a successful revert. In
          // particular, a refusal may legitimately omit its optional refusal code.
          const ok =
            result.code === undefined &&
            (result.outcome === 'reverted' || result.outcome === 'already-reverted');
          return { status: ok ? 'succeeded' : 'failed', result: bounded(result) };
        }
        default:
          return { status: 'failed', result: { error: 'unsupported command type' } };
      }
    } catch (error) {
      return {
        status: 'failed',
        result: { error: error instanceof Error ? error.message : String(error) },
      };
    }
  }
}
