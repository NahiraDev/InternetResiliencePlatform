/**
 * Shared local control channel client and path resolution.
 *
 * The daemon serves the channel (apps/daemon); the CLI and other local tools consume it here so
 * both sides resolve the same socket path and speak the same protocol.
 */

import { existsSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';

/** The system daemon's control socket (systemd unit, `User=irp`). */
export const SYSTEM_CONTROL_SOCKET_PATH = '/run/irp/irp.sock';

export interface ControlEnvironment {
  readonly [key: string]: string | undefined;
}

/**
 * Where durable state lives. Returns `undefined` when persistence is intentionally off, which is
 * only the case for hermetic test runs that did not name a directory.
 */
export const resolveStateDirectory = (
  env: ControlEnvironment,
  options: { readonly uid?: number; readonly home?: string } = {},
): string | undefined => {
  if (env.IRP_STATE_DIR) return env.IRP_STATE_DIR;
  if (env.VITEST) return undefined;
  const uid = options.uid ?? (typeof process.getuid === 'function' ? process.getuid() : undefined);
  if (uid === 0) return '/var/lib/irp';
  if (env.XDG_STATE_HOME) return join(env.XDG_STATE_HOME, 'irp');
  const home = options.home ?? env.HOME;
  if (home) return join(home, '.local', 'state', 'irp');
  return undefined;
};

/**
 * Unix socket for the local control channel; owner-only by default, never a network listener.
 *
 * Resolution order: explicit `IRP_CONTROL_SOCKET`; then the system daemon socket
 * when it exists (any uid — this is what a CLI user hits on a packaged install,
 * where the daemon runs as `irp` while the operator's shell does not); then the
 * historical uid/XDG rules for user-run daemons.
 */
export const resolveControlSocketPath = (
  env: ControlEnvironment,
  options: { readonly uid?: number; readonly systemSocketExists?: () => boolean } = {},
): string | undefined => {
  if (env.IRP_CONTROL_SOCKET)
    return env.IRP_CONTROL_SOCKET === 'disabled' ? undefined : env.IRP_CONTROL_SOCKET;
  if (env.VITEST) return undefined;
  const systemSocketExists =
    options.systemSocketExists ??
    (() => {
      try {
        return existsSync(SYSTEM_CONTROL_SOCKET_PATH);
      } catch {
        return false;
      }
    });
  if (systemSocketExists()) return SYSTEM_CONTROL_SOCKET_PATH;
  const uid = options.uid ?? (typeof process.getuid === 'function' ? process.getuid() : undefined);
  if (uid === 0) return SYSTEM_CONTROL_SOCKET_PATH;
  if (env.XDG_RUNTIME_DIR) return join(env.XDG_RUNTIME_DIR, 'irp', 'irp.sock');
  const state = resolveStateDirectory(env, options);
  return state ? join(state, 'irp.sock') : undefined;
};

/** Thin client used by the CLI. */
export class ControlClientError extends Error {
  constructor(
    readonly code: 'unreachable' | 'http',
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'ControlClientError';
  }
}

/**
 * Fail-closed HTTP request over the Unix control socket.
 *
 * The previous implementation resolved `undefined` when the response body was empty or not valid
 * JSON (for any status below 400), which let the CLI crash with `records.map` on `undefined`
 * instead of surfacing the transport/daemon error. This version:
 * - rejects on empty, truncated or malformed JSON bodies;
 * - listens for `res` `error`/`aborted`/`close` before `end` and rejects if the response
 *   terminates without a complete body;
 * - handles request `timeout`/`error` cleanly with a settled-state guard so resolve/reject can
 *   never fire twice;
 * - never resolves `undefined` for a successful status.
 */
export const controlRequest = (
  socketPath: string,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
  timeoutMs = 30_000,
  signal?: AbortSignal,
): Promise<unknown> =>
  new Promise((resolve, reject) => {
    let settled = false;
    const settle = (value: unknown, isReject: boolean): void => {
      if (settled) return;
      settled = true;
      if (isReject) reject(value as Error);
      else resolve(value);
    };

    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = httpRequest(
      {
        socketPath,
        method,
        path,
        timeout: timeoutMs,
        headers: payload
          ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }
          : {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        let ended = false;

        const finish = (): void => {
          if (ended) return;
          ended = true;
          const text = Buffer.concat(chunks).toString('utf8');
          if (text.length === 0) {
            settle(
              new ControlClientError(
                'http',
                'daemon returned an empty response body',
                res.statusCode,
              ),
              true,
            );
            return;
          }
          let parsed: unknown;
          try {
            parsed = JSON.parse(text);
          } catch {
            settle(
              new ControlClientError(
                'http',
                `daemon returned invalid JSON: ${text.slice(0, 200)}`,
                res.statusCode,
              ),
              true,
            );
            return;
          }
          if ((res.statusCode ?? 500) >= 400) {
            settle(
              new ControlClientError(
                'http',
                (parsed as { error?: string } | undefined)?.error ??
                  `daemon returned ${res.statusCode}`,
                res.statusCode,
              ),
              true,
            );
            return;
          }
          settle(parsed, false);
        };

        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', finish);
        // The response may terminate before `end` (reset, abort, destroy). Reject rather than
        // resolving `undefined` so the caller never treats a broken response as success.
        res.on('error', (err: Error & { code?: string }): void => {
          if (ended) return;
          settled = true;
          reject(
            new ControlClientError('http', `daemon response error: ${err.message}`, res.statusCode),
          );
        });
        res.on('aborted', (): void => {
          if (ended) return;
          settled = true;
          reject(new ControlClientError('http', 'daemon response was aborted', res.statusCode));
        });
        res.on('close', (): void => {
          if (!ended) {
            settled = true;
            reject(
              new ControlClientError(
                'http',
                'daemon response closed before completion',
                res.statusCode,
              ),
            );
          }
        });
      },
    );

    const onAbort = (): void => {
      req.destroy();
      settle(
        new ControlClientError('unreachable', `daemon did not answer within ${timeoutMs}ms`),
        true,
      );
    };

    req.on('timeout', () => {
      req.destroy();
      settle(
        new ControlClientError('unreachable', `daemon did not answer within ${timeoutMs}ms`),
        true,
      );
    });
    req.on('error', (e: NodeJS.ErrnoException): void => {
      settle(
        new ControlClientError(
          'unreachable',
          e.code === 'ENOENT' || e.code === 'ECONNREFUSED'
            ? `no daemon is listening on ${socketPath}`
            : e.code === 'EACCES'
              ? `permission denied on ${socketPath}: the system daemon socket requires root or membership of the irp group (sudo usermod -aG irp $USER, then log out and back in)`
              : e.message,
        ),
        true,
      );
    });
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) {
        onAbort();
      }
    }
    if (payload) req.write(payload);
    req.end();
  });
