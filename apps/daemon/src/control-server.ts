/**
 * Local control channel for the running daemon.
 *
 * The CLI used to build its own throwaway runtime, so `irp status` described a process that was
 * not the daemon. This server exposes the *running* daemon over a Unix domain socket instead.
 *
 * Security model:
 * - Unix socket only; the daemon never opens a TCP port for control.
 * - By default the parent directory is 0700 and the socket 0600, so only the daemon's user
 *   (root for a user-run daemon, `irp` for the system service) can connect. The packaged
 *   system service instead sets the socket mode to 0660 with a group-traversable runtime
 *   directory, granting the `irp` group (operators) CLI access; there is no token because
 *   filesystem permissions are the authentication boundary. A stale socket from a dead
 *   process is replaced, a live one is not.
 * - Requests cannot request live mutation. `cycle` accepts only `simulation` or `safe`; the mode
 *   the daemon mutates in is fixed by its own configuration. Every cycle still runs through
 *   `ResilienceRuntime`, which stays the sole mutation authority.
 * - Gateway revert is the one request that changes the host. It grants no authority: it runs only
 *   when the daemon is already live-authorized, through the same privileged boundary as a cycle,
 *   and names the exact gateway to remove.
 * - Capacity reads project safe session summaries. Capacity provisioning is an operator
 *   activation request that enters only through the canonical runtime's privileged boundary
 *   (never a direct socket-to-service call). Capacity release/rollback/recovery mutations
 *   require the daemon to be running and live-authorized, name one exact session (or trigger
 *   canonical recovery), and are serialized by the capacity service.
 * - Bodies are size-limited and JSON-only.
 */

import { chmodSync, existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { connect } from 'node:net';
import { dirname } from 'node:path';

export { ControlClientError, controlRequest } from '@irp/resilience-runtime';

export interface ControlPort {
  health(): Promise<unknown>;
  snapshot(): Promise<unknown>;
  decisions(): Promise<unknown>;
  incidents(): Promise<unknown>;
  capabilities(): unknown;
  cycle(mode: 'simulation' | 'safe'): Promise<unknown>;
  reload(): Promise<unknown>;
  events(): Promise<unknown>;
  topology(): Promise<unknown>;
  connectDevice(deviceId: string): Promise<unknown>;
  disconnectDevice(deviceId: string): Promise<unknown>;
  gatewayStatus(): Promise<unknown>;
  gatewayRevert(request: { gatewayId: string; revision?: string }): Promise<GatewayOperationResult>;
  gatewayResume(gatewayId: string): Promise<GatewayOperationResult>;
  capacityProvision(request: CapacityProvisionRequest): Promise<GatewayOperationResult>;
  capacityStatus(): Promise<unknown>;
  capacitySessions(): Promise<unknown>;
  capacitySession(sessionId: string): Promise<unknown>;
  capacityRelease(sessionId: string): Promise<unknown>;
  capacityRollback(sessionId: string): Promise<unknown>;
  capacityRecover(): Promise<unknown>;
  capacityReplace(sessionId: string): Promise<unknown>;
}

export interface GatewayOperationResult {
  readonly code?: string;
  readonly reason?: string;
  readonly [key: string]: unknown;
}

/** Operator activation request for authorized capacity; validated field-by-field below. */
export interface CapacityProvisionRequest {
  readonly tenantId: string;
  readonly planId: string;
  readonly targetThroughputMbps: number;
  readonly durationDays: number;
  readonly region?: string;
  readonly destinationPrefix?: string;
  readonly correlationId?: string;
}

const GATEWAY_REFUSAL_STATUS: Readonly<Record<string, number>> = {
  'not-authorized': 403,
  'unknown-gateway': 404,
};

/** Only the named fields, all non-empty strings: anything else is ambiguous and refused. */
const gatewayRequest = (body: unknown, optional: readonly string[] = []) => {
  const fields = typeof body === 'object' && body !== null ? Object.entries(body) : [];
  const valid =
    fields.every(
      ([key, value]) =>
        (key === 'gatewayId' || optional.includes(key)) &&
        typeof value === 'string' &&
        value.length > 0 &&
        value.length <= 128,
    ) && fields.some(([key]) => key === 'gatewayId');
  if (!valid)
    throw Object.assign(
      new Error(`expected only ${['gatewayId', ...optional].join(', ')} as non-empty strings`),
      { status: 400 },
    );
  return Object.fromEntries(fields) as { gatewayId: string; revision?: string };
};

/** A refusal is an error status that still carries the whole result. */
const sendGatewayResult = (res: ServerResponse, result: GatewayOperationResult): void => {
  if (result.code === undefined || result.outcome === 'incomplete') return send(res, 200, result);
  send(res, GATEWAY_REFUSAL_STATUS[result.code] ?? 409, {
    ...result,
    error: `${result.code}: ${result.reason ?? 'refused'}`,
  });
};

/** Thrown by a ControlPort when the request is valid but conflicts with current runtime state. */
export class ControlConflictError extends Error {
  readonly status = 409;
  constructor(message: string) {
    super(message);
    this.name = 'ControlConflictError';
  }
}

/** Thrown by a ControlPort when the request is valid but not authorized on this host. */
export class ControlForbiddenError extends Error {
  readonly status = 403;
  constructor(message: string) {
    super(message);
    this.name = 'ControlForbiddenError';
  }
}

const SESSION_ID_PATTERN = /^[A-Za-z0-9._:-]+$/;

const sessionIdRequest = (body: unknown): { sessionId: string } => {
  const entries =
    typeof body === 'object' && body !== null && !Array.isArray(body) ? Object.entries(body) : [];
  const value = entries[0]?.[1];
  const valid =
    entries.length === 1 &&
    entries[0]?.[0] === 'sessionId' &&
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 128 &&
    SESSION_ID_PATTERN.test(value);
  if (!valid)
    throw Object.assign(
      new Error('expected only sessionId as a non-empty identifier string (max 128 chars)'),
      { status: 400 },
    );
  return { sessionId: value };
};

const emptyRequest = (body: unknown): void => {
  const valid =
    typeof body === 'object' &&
    body !== null &&
    !Array.isArray(body) &&
    Object.keys(body).length === 0;
  if (!valid) throw Object.assign(new Error('expected an empty JSON object'), { status: 400 });
};

const REGION_PATTERN = /^[A-Za-z0-9._-]+$/;
const DESTINATION_PATTERN = /^[A-Za-z0-9._:/-]+$/;

/**
 * Exact-field validation for an activation request. Numeric bounds mirror the capacity
 * service's own (`targetThroughputMbps` finite positive, `durationDays` a positive safe
 * integer); the service re-validates and fails closed without an issued entitlement.
 * Unknown fields are refused so a mistyped option can never silently mean something else.
 */
const capacityProvisionRequest = (body: unknown): CapacityProvisionRequest => {
  const fail = (): never => {
    throw Object.assign(
      new Error(
        'expected tenantId, planId, targetThroughputMbps and durationDays (optional region, destinationPrefix, correlationId) with valid values',
      ),
      { status: 400 },
    );
  };
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return fail();
  const fields = body as Record<string, unknown>;
  const allowed = new Set([
    'tenantId',
    'planId',
    'targetThroughputMbps',
    'durationDays',
    'region',
    'destinationPrefix',
    'correlationId',
  ]);
  if (Object.keys(fields).some((key) => !allowed.has(key))) return fail();
  const identifier = (value: unknown): string | undefined =>
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 128 &&
    SESSION_ID_PATTERN.test(value)
      ? value
      : undefined;
  const tenantId = identifier(fields['tenantId']);
  const planId = identifier(fields['planId']);
  const targetThroughputMbps = fields['targetThroughputMbps'];
  const durationDays = fields['durationDays'];
  if (
    tenantId === undefined ||
    planId === undefined ||
    typeof targetThroughputMbps !== 'number' ||
    !Number.isFinite(targetThroughputMbps) ||
    targetThroughputMbps <= 0 ||
    typeof durationDays !== 'number' ||
    !Number.isSafeInteger(durationDays) ||
    durationDays < 1
  )
    return fail();
  let region: string | undefined;
  const rawRegion = fields['region'];
  if (rawRegion !== undefined) {
    if (typeof rawRegion === 'string' && rawRegion.length <= 64 && REGION_PATTERN.test(rawRegion))
      region = rawRegion;
    else return fail();
  }
  let destinationPrefix: string | undefined;
  const rawDestination = fields['destinationPrefix'];
  if (rawDestination !== undefined) {
    if (
      typeof rawDestination === 'string' &&
      rawDestination.length > 0 &&
      rawDestination.length <= 128 &&
      DESTINATION_PATTERN.test(rawDestination)
    )
      destinationPrefix = rawDestination;
    else return fail();
  }
  let correlationId: string | undefined;
  const rawCorrelation = identifier(fields['correlationId']);
  if (fields['correlationId'] !== undefined) {
    if (rawCorrelation !== undefined) correlationId = rawCorrelation;
    else return fail();
  }
  return {
    tenantId,
    planId,
    targetThroughputMbps,
    durationDays,
    ...(region !== undefined ? { region } : {}),
    ...(destinationPrefix !== undefined ? { destinationPrefix } : {}),
    ...(correlationId !== undefined ? { correlationId } : {}),
  };
};

const MAX_BODY_BYTES = 4 * 1024;

const send = (response: ServerResponse, status: number, body: unknown): void => {
  if (response.writableEnded) return;
  const text = JSON.stringify(body);
  response.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
  });
  response.end(text);
};

const readJson = async (request: IncomingMessage): Promise<unknown> => {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES)
      throw Object.assign(new Error('request body too large'), { status: 413 });
    chunks.push(chunk as Buffer);
  }
  if (size === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw Object.assign(new Error('request body is not valid JSON'), { status: 400 });
  }
};

/** True when something is accepting connections on the socket path. */
const isLive = (path: string): Promise<boolean> =>
  new Promise((resolve) => {
    const probe = connect(path);
    probe.once('connect', () => {
      probe.destroy();
      resolve(true);
    });
    probe.once('error', () => resolve(false));
  });

export interface ControlServerOptions {
  /** Socket permission bits after listen (default owner-only `0600`). */
  readonly socketMode?: number;
}

export class ControlServer {
  private server: Server | undefined;

  constructor(
    private readonly socketPath: string,
    private readonly port: ControlPort,
    private readonly options: ControlServerOptions = {},
  ) {}

  async start(): Promise<void> {
    mkdirSync(dirname(this.socketPath), { recursive: true, mode: 0o700 });
    if (existsSync(this.socketPath)) {
      if (await isLive(this.socketPath))
        throw new Error(`another daemon is already listening on ${this.socketPath}`);
      unlinkSync(this.socketPath); // stale socket from a crashed process
    }
    this.server = createServer((req, res) => {
      // Never fire-and-forget: a handler rejection must never leave the socket hanging or crash
      // the process. Always answer with a JSON error, and never write after the response is done.
      this.handle(req, res).catch((error) => {
        if (res.writableEnded) return;
        send(res, (error as { status?: number }).status ?? 500, {
          error: error instanceof Error ? error.message : 'internal error',
        });
      });
    });
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(this.socketPath, () => resolve());
    });
    chmodSync(this.socketPath, this.options.socketMode ?? 0o600);
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (existsSync(this.socketPath)) unlinkSync(this.socketPath);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const pathname = req.url?.split('?')[0] ?? '/';
      const route = `${req.method} ${pathname}`;
      switch (route) {
        case 'GET /v1/health':
          return send(res, 200, await this.port.health());
        case 'GET /v1/snapshot':
          return send(res, 200, await this.port.snapshot());
        case 'GET /v1/decisions':
          return send(res, 200, await this.port.decisions());
        case 'GET /v1/incidents':
          return send(res, 200, await this.port.incidents());
        case 'GET /v1/capabilities':
          return send(res, 200, this.port.capabilities());
        case 'GET /v1/events':
          return send(res, 200, await this.port.events());
        case 'GET /v1/topology':
          return send(res, 200, await this.port.topology());
        case 'POST /v1/connect-device': {
          const body = (await readJson(req)) as { deviceId?: unknown };
          const deviceId = typeof body.deviceId === 'string' ? body.deviceId : undefined;
          if (!deviceId) return send(res, 400, { error: 'deviceId is required' });
          return send(res, 200, await this.port.connectDevice(deviceId));
        }
        case 'POST /v1/disconnect-device': {
          const body = (await readJson(req)) as { deviceId?: unknown };
          const deviceId = typeof body.deviceId === 'string' ? body.deviceId : undefined;
          if (!deviceId) return send(res, 400, { error: 'deviceId is required' });
          return send(res, 200, await this.port.disconnectDevice(deviceId));
        }
        case 'POST /v1/reload':
          return send(res, 200, await this.port.reload());
        case 'POST /v1/cycle': {
          const body = (await readJson(req)) as { mode?: unknown };
          const mode = body.mode ?? 'safe';
          if (mode !== 'simulation' && mode !== 'safe')
            return send(res, 400, {
              error:
                'mode must be simulation or safe; live execution is configured on the daemon, not requested over the socket',
            });
          return send(res, 200, await this.port.cycle(mode));
        }
        case 'GET /v1/gateway':
          return send(res, 200, await this.port.gatewayStatus());
        case 'POST /v1/gateway/revert':
          return sendGatewayResult(
            res,
            await this.port.gatewayRevert(gatewayRequest(await readJson(req), ['revision'])),
          );
        case 'POST /v1/gateway/resume':
          return sendGatewayResult(
            res,
            await this.port.gatewayResume(gatewayRequest(await readJson(req)).gatewayId),
          );
        case 'POST /v1/capacity/provision':
          return sendGatewayResult(
            res,
            await this.port.capacityProvision(capacityProvisionRequest(await readJson(req))),
          );
        case 'GET /v1/capacity':
          return send(res, 200, await this.port.capacityStatus());
        case 'GET /v1/capacity/sessions':
          return send(res, 200, await this.port.capacitySessions());
        case 'POST /v1/capacity/release':
          return send(
            res,
            200,
            await this.port.capacityRelease(sessionIdRequest(await readJson(req)).sessionId),
          );
        case 'POST /v1/capacity/rollback':
          return send(
            res,
            200,
            await this.port.capacityRollback(sessionIdRequest(await readJson(req)).sessionId),
          );
        case 'POST /v1/capacity/replace':
          return send(
            res,
            200,
            await this.port.capacityReplace(sessionIdRequest(await readJson(req)).sessionId),
          );
        case 'POST /v1/capacity/recovery': {
          emptyRequest(await readJson(req));
          return send(res, 200, await this.port.capacityRecover());
        }
        default: {
          if (req.method === 'GET' && pathname.startsWith('/v1/capacity/sessions/')) {
            const raw = pathname.slice('/v1/capacity/sessions/'.length);
            if (!raw) return send(res, 400, { error: 'sessionId is required' });
            let decoded: string;
            try {
              decoded = decodeURIComponent(raw);
            } catch {
              return send(res, 400, { error: 'sessionId is not valid URL encoding' });
            }
            if (raw.includes('/') || !SESSION_ID_PATTERN.test(decoded) || decoded.length > 128)
              return send(res, 400, { error: 'invalid sessionId' });
            return send(res, 200, await this.port.capacitySession(decoded));
          }
          return send(res, 404, { error: 'not found' });
        }
      }
    } catch (error) {
      const status = (error as { status?: number }).status ?? 500;
      send(res, status, { error: error instanceof Error ? error.message : 'internal error' });
    }
  }
}
