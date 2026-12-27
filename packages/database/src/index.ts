import { Pool } from 'pg';
import { normalizeAndValidateCaCertificate } from './ca-certificate.mjs';

export type DatabaseClient = {
  $queryRaw(strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown>;
  $disconnect(): Promise<void>;
};

const taggedQuery = (strings: TemplateStringsArray, values: readonly unknown[]) => ({
  text: strings.reduce(
    (sql, part, index) => `${sql}${part}${index < values.length ? `$${index + 1}` : ''}`,
    '',
  ),
  values,
});

/** Exported for the readiness contract test only; production code reaches it through createPrismaClient. */
export const createMemoryDatabaseClientForTest = (): DatabaseClient => createMemoryDatabaseClient();

const createMemoryDatabaseClient = (): DatabaseClient => ({
  async $queryRaw(): Promise<unknown> {
    return [{ ok: 1 }];
  },
  async $disconnect(): Promise<void> {
    return undefined;
  },
});

const isProductionRuntime = (): boolean =>
  ['production', 'staging'].includes((process.env.NODE_ENV ?? '').toLowerCase());

export type IdleClientErrorHandler = (error: Error) => void;

/**
 * Default handler for errors emitted by idle pooled clients. node-postgres
 * emits 'error' on the pool when an idle client loses its connection (for
 * example a PostgreSQL restart, failover or `pg_terminate_backend`). Without a
 * listener Node treats it as an unhandled 'error' event and terminates the
 * process, turning a recoverable database outage into an API crash. The pool
 * discards the broken client and the next query reconnects; in-flight and
 * subsequent queries still reject, so readiness checks report the outage.
 */
export const reportIdleClientError: IdleClientErrorHandler = (error) => {
  process.stderr.write(
    `${JSON.stringify({ level: 'warn', msg: 'database idle client error', error: error.message })}\n`,
  );
};

export interface DatabaseClientOptions {
  onIdleClientError?: IdleClientErrorHandler;
  max?: number;
  /** How long a caller waits for a free pooled connection before failing (default 5s; never waits forever). */
  connectionTimeoutMs?: number;
  statementTimeoutMs?: number;
}

/**
 * Statement timeout for pooled connections. IRP_DB_STATEMENT_TIMEOUT_MS=0 omits the startup parameter, for
 * transaction-mode poolers that reject it; set the timeout on the role instead (ALTER ROLE ... SET statement_timeout).
 */
const resolveStatementTimeout = (explicit?: number): number | undefined => {
  const raw = explicit ?? Number(process.env.IRP_DB_STATEMENT_TIMEOUT_MS ?? 15_000);
  return Number.isFinite(raw) && raw > 0 ? raw : undefined;
};

/** URL parameters that node-postgres turns into TLS settings; superseded when DATABASE_CA_CERT is set. */
const URL_TLS_PARAMS = ['ssl', 'sslmode', 'sslrootcert', 'sslcert', 'sslkey', 'uselibpqcompat'] as const;

export interface PostgresConnectionConfig {
  connectionString: string;
  ssl?: { ca: string; rejectUnauthorized: true };
}

/**
 * Resolves how node-postgres verifies the database's TLS certificate.
 *
 * `sslrootcert=<path>` in DATABASE_URL makes node-postgres read a CA file from disk, which does not exist in a
 * serverless bundle (Vercel) unless it is explicitly shipped. DATABASE_CA_CERT carries the managed database's
 * root CA as PEM text instead (a public certificate, not a secret). When it is set, the URL's own TLS
 * parameters are removed and the connection verifies the server certificate against exactly that CA, with
 * hostname checking (equivalent to sslmode=verify-full). Without it, DATABASE_URL is used unchanged.
 */
export const resolvePostgresConnection = (
  databaseUrl: string,
  env: NodeJS.ProcessEnv = process.env,
): PostgresConnectionConfig => {
  const rawCa = env.DATABASE_CA_CERT?.trim();
  if (!rawCa) return { connectionString: databaseUrl };
  const ca = normalizeAndValidateCaCertificate(rawCa);
  let url: URL;
  try {
    url = new URL(databaseUrl);
  } catch {
    throw new Error('DATABASE_URL must be a valid PostgreSQL connection URL.');
  }
  const sslmode = url.searchParams.get('sslmode');
  if (sslmode && sslmode !== 'verify-full') {
    throw new Error('DATABASE_CA_CERT requires DATABASE_URL sslmode=verify-full (or no sslmode).');
  }
  for (const param of URL_TLS_PARAMS) url.searchParams.delete(param);
  return { connectionString: url.toString(), ssl: { ca, rejectUnauthorized: true } };
};

export const createPrismaClient = (
  databaseUrl = process.env.DATABASE_URL,
  options: DatabaseClientOptions = {},
): DatabaseClient => {
  if (!databaseUrl) {
    if (isProductionRuntime()) {
      throw new Error(
        'DATABASE_URL is required for production or staging database runtime; refusing the in-memory database fallback.',
      );
    }
    return createMemoryDatabaseClient();
  }
  const pool = new Pool({
    ...resolvePostgresConnection(databaseUrl),
    max: options.max ?? 5,
    // pg's default is to wait forever for a free connection, which turns pool exhaustion into a hung request.
    connectionTimeoutMillis: options.connectionTimeoutMs ?? 5_000,
    statement_timeout: resolveStatementTimeout(options.statementTimeoutMs),
  });
  pool.on('error', options.onIdleClientError ?? reportIdleClientError);
  return {
    async $queryRaw(strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown> {
      const query = taggedQuery(strings, values);
      const result = await pool.query(query.text, [...query.values]);
      return result.rows;
    },
    async $disconnect(): Promise<void> {
      await pool.end();
    },
  };
};

/**
 * Adapts the single shared SqlClient to the Prisma-style tagged `$queryRaw` interface used by the
 * intent repository, historical measurements and notification/incident center. It opens no pool of
 * its own and `$disconnect()` is a no-op: the owner closes the shared pool exactly once.
 */
export const createSqlDatabaseClient = (sql: Pick<SqlClient, 'query'>): DatabaseClient => ({
  async $queryRaw(strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown> {
    const query = taggedQuery(strings, values);
    return sql.query(query.text, query.values);
  },
  async $disconnect(): Promise<void> {},
});
export const createGeneratedPrismaClient = async (
  databaseUrl = process.env.DATABASE_URL,
  options: DatabaseClientOptions = {},
): Promise<DatabaseClient> => createPrismaClient(databaseUrl, options);
/**
 * Parameterised SQL access with real transactions. Unlike the tagged `$queryRaw` helper this exposes
 * `query(text, values)` (needed for dynamic ORDER BY / multi-statement atomicity) and `transaction()`.
 * There is intentionally NO in-memory fallback: callers that have no DATABASE_URL must choose an
 * explicitly-labelled in-memory repository instead of a SQL client that silently pretends to succeed.
 */
export interface SqlExecutor {
  query<T = Record<string, unknown>>(text: string, values?: readonly unknown[]): Promise<T[]>;
}
export interface PoolStats {
  total: number;
  idle: number;
  waiting: number;
  max: number;
}
export interface SqlClient extends SqlExecutor {
  transaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T>;
  end(): Promise<void>;
  /** Snapshot of the underlying pg pool; optional for test doubles. */
  poolStats?(): PoolStats;
}
export interface SqlClientOptions extends DatabaseClientOptions {
  idleTimeoutMs?: number;
}
export const createSqlClient = (databaseUrl: string, options: SqlClientOptions = {}): SqlClient => {
  if (!databaseUrl) throw new Error('createSqlClient requires a DATABASE_URL.');
  const max = options.max ?? 5;
  const pool = new Pool({
    ...resolvePostgresConnection(databaseUrl),
    max,
    connectionTimeoutMillis: options.connectionTimeoutMs ?? 5_000,
    idleTimeoutMillis: options.idleTimeoutMs ?? 10_000,
    statement_timeout: resolveStatementTimeout(options.statementTimeoutMs),
  });
  pool.on('error', options.onIdleClientError ?? reportIdleClientError);
  return {
    async query<T>(text: string, values: readonly unknown[] = []): Promise<T[]> {
      const result = await pool.query(text, [...values]);
      return result.rows as T[];
    },
    async transaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const tx: SqlExecutor = {
          async query<R>(text: string, values: readonly unknown[] = []): Promise<R[]> {
            return (await client.query(text, [...values])).rows as R[];
          },
        };
        const out = await fn(tx);
        await client.query('COMMIT');
        return out;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    },
    async end() {
      await pool.end();
    },
    poolStats() {
      return {
        total: pool.totalCount,
        idle: pool.idleCount,
        waiting: pool.waitingCount,
        max,
      };
    },
  };
};

export interface DatabaseHealth {
  ok: boolean;
  latencyMs: number;
}
export const checkDatabaseHealth = async (
  client: Pick<DatabaseClient, '$queryRaw'>,
): Promise<DatabaseHealth> => {
  const started = performance.now();
  await client.$queryRaw`SELECT 1`;
  return { ok: true, latencyMs: Math.round(performance.now() - started) };
};

/**
 * Tables whose absence means the deployed schema is not the schema this API serves (issue #411). Kept to
 * one table per durable subsystem: identity, remote clients, device plane, intents, subscriptions. A
 * database that answers `SELECT 1` but is missing these is unreachable-but-empty, i.e. a migration that
 * never ran, which must never be reported as production ready. Order is stable so evidence is diffable.
 */
export const REQUIRED_SCHEMA_TABLES = [
  'User',
  'Session',
  'RemoteClientCredential',
  'DeviceCommand',
  'DeviceTelemetry',
  'DevicePolicy',
  'NetworkIntentRecord',
  'SubscriptionPlan',
] as const;

/** Thrown by readiness when the database answers but the versioned schema is not deployed. */
export class DatabaseNotMigratedError extends Error {
  readonly code = 'DATABASE_NOT_MIGRATED';
  readonly missingTables: readonly string[];
  constructor(missingTables: readonly string[]) {
    super(
      `database is reachable but the schema is not deployed; missing table(s): ${[...missingTables].join(', ')}`,
    );
    this.name = 'DatabaseNotMigratedError';
    this.missingTables = [...missingTables];
  }
}

export interface DatabaseReadiness extends DatabaseHealth {
  missingTables: string[];
}

/**
 * Readiness probe: an authenticated round trip PLUS proof that the versioned schema is present.
 *
 * `checkDatabaseHealth` alone only shows that the credential, TLS path and server are alive, so an
 * unmigrated or freshly provisioned database reported `database: healthy` (issue #411). The table names
 * arrive as a bound `text[]` parameter and are matched through `quote_ident`, never interpolated into SQL.
 * A client that cannot answer the catalog probe (the development in-memory double) is treated as ready,
 * because that client is unreachable in production and staging (`createPrismaClient` throws there).
 */
export const checkDatabaseReady = async (
  client: Pick<DatabaseClient, '$queryRaw'>,
  tables: readonly string[] = REQUIRED_SCHEMA_TABLES,
): Promise<DatabaseReadiness> => {
  const started = performance.now();
  await client.$queryRaw`SELECT 1`;
  const rows = (await client.$queryRaw`SELECT coalesce(array_agg(t), '{}'::text[]) AS missing
    FROM unnest(${[...tables]}::text[]) AS t
    WHERE to_regclass('public.' || quote_ident(t)) IS NULL`) as { missing?: string[] | null }[];
  const missing = rows?.[0]?.missing;
  const latencyMs = Math.round(performance.now() - started);
  if (missing === undefined || missing === null) return { ok: true, latencyMs, missingTables: [] };
  if (missing.length > 0) throw new DatabaseNotMigratedError(missing);
  return { ok: true, latencyMs, missingTables: [] };
};

export interface IntentRecordRow {
  id: string;
  version: number;
  status: string;
  priority: string;
  spec: unknown;
  createdAt: Date | string;
  updatedAt: Date | string;
  effectiveFrom?: Date | string | null;
  expiresAt?: Date | string | null;
  supersedes?: string | null;
  metadata: unknown;
  provenance?: string | null;
  confidence?: number | null;
  autonomy?: string | null;
  ownerPrincipalId: string;
  organizationId?: string | null;
  ownerScopeKey: string;
  idempotencyKey?: string | null;
  idempotencyFingerprint?: string | null;
}

const jsonValue = (value: unknown): string => JSON.stringify(value ?? {});

export class IntentRepositoryConflictError extends Error {
  readonly code = 'INTENT_REPOSITORY_CONFLICT';
  constructor(message = 'Intent repository conflict') {
    super(message);
    this.name = 'IntentRepositoryConflictError';
  }
}

export interface IntentConflictRow {
  id: string;
  intentAId: string;
  intentBId: string;
  reason: string;
  resolution: string;
  ownerScopeKey: string;
  recordedAt: Date | string;
}

export interface IntentRepository {
  get(id: string, ownerScopeKey: string): Promise<IntentRecordRow | undefined>;
  list(
    status: string | undefined,
    ownerScopeKey: string,
    limit?: number,
  ): Promise<readonly IntentRecordRow[]>;
  put(row: IntentRecordRow, expectedVersion?: number): Promise<void>;
  findByIdempotency(ownerScopeKey: string, key: string): Promise<IntentRecordRow | undefined>;
  recordConflict(row: IntentConflictRow): Promise<void>;
  listConflicts(
    ownerScopeKey: string,
    limit?: number,
    since?: Date | string,
  ): Promise<readonly IntentConflictRow[]>;
  getConflict(id: string, ownerScopeKey: string): Promise<IntentConflictRow | undefined>;
}

export const createIntentRepository = (
  client: Pick<DatabaseClient, '$queryRaw'>,
): IntentRepository => ({
  async get(id, ownerScopeKey) {
    const rows =
      await client.$queryRaw`SELECT * FROM "NetworkIntentRecord" WHERE "id" = ${id} AND "ownerScopeKey" = ${ownerScopeKey} LIMIT 1`;
    return (rows as IntentRecordRow[])[0];
  },
  async list(status, ownerScopeKey, limit = 100) {
    const bounded = Math.min(100, Math.max(1, limit));
    if (status)
      return (await client.$queryRaw`SELECT * FROM "NetworkIntentRecord" WHERE "ownerScopeKey" = ${ownerScopeKey} AND "status" = ${status} ORDER BY "updatedAt" DESC LIMIT ${bounded}`) as IntentRecordRow[];
    return (await client.$queryRaw`SELECT * FROM "NetworkIntentRecord" WHERE "ownerScopeKey" = ${ownerScopeKey} ORDER BY "updatedAt" DESC LIMIT ${bounded}`) as IntentRecordRow[];
  },
  async put(row, expectedVersion) {
    if (expectedVersion === undefined) {
      const inserted =
        await client.$queryRaw`INSERT INTO "NetworkIntentRecord" ("id","version","status","priority","spec","createdAt","updatedAt","effectiveFrom","expiresAt","supersedes","metadata","provenance","confidence","autonomy","ownerPrincipalId","organizationId","ownerScopeKey","idempotencyKey","idempotencyFingerprint") VALUES (${row.id},${row.version},${row.status},${row.priority},${jsonValue(row.spec)}::jsonb,${row.createdAt},${row.updatedAt},${row.effectiveFrom ?? null},${row.expiresAt ?? null},${row.supersedes ?? null},${jsonValue(row.metadata)}::jsonb,${row.provenance ?? null},${row.confidence ?? null},${row.autonomy ?? null},${row.ownerPrincipalId},${row.organizationId ?? null},${row.ownerScopeKey},${row.idempotencyKey ?? null},${row.idempotencyFingerprint ?? null}) ON CONFLICT DO NOTHING RETURNING "id"`;
      if (!Array.isArray(inserted) || inserted.length === 0)
        throw new IntentRepositoryConflictError('Intent id or idempotency key is already in use.');
      return;
    }
    const updated =
      await client.$queryRaw`UPDATE "NetworkIntentRecord" SET "version"=${row.version},"status"=${row.status},"priority"=${row.priority},"spec"=${jsonValue(row.spec)}::jsonb,"updatedAt"=${row.updatedAt},"effectiveFrom"=${row.effectiveFrom ?? null},"expiresAt"=${row.expiresAt ?? null},"supersedes"=${row.supersedes ?? null},"metadata"=${jsonValue(row.metadata)}::jsonb,"provenance"=${row.provenance ?? null},"confidence"=${row.confidence ?? null},"autonomy"=${row.autonomy ?? null} WHERE "id"=${row.id} AND "ownerScopeKey"=${row.ownerScopeKey} AND "version"=${expectedVersion} RETURNING "id"`;
    if (!Array.isArray(updated) || updated.length === 0)
      throw new IntentRepositoryConflictError('Intent version or ownership conflict.');
  },
  async findByIdempotency(ownerScopeKey, key) {
    const rows =
      await client.$queryRaw`SELECT * FROM "NetworkIntentRecord" WHERE "ownerScopeKey" = ${ownerScopeKey} AND "idempotencyKey" = ${key} LIMIT 1`;
    return (rows as IntentRecordRow[])[0];
  },
  async recordConflict(row) {
    await client.$queryRaw`INSERT INTO "IntentConflictRecord" ("id","intentAId","intentBId","reason","resolution","ownerScopeKey","recordedAt") VALUES (${row.id},${row.intentAId},${row.intentBId},${row.reason},${row.resolution},${row.ownerScopeKey},${row.recordedAt}) ON CONFLICT ("id") DO NOTHING`;
  },
  async listConflicts(ownerScopeKey, limit = 100, since?) {
    const bounded = Math.min(100, Math.max(1, limit));
    if (since)
      return (await client.$queryRaw`SELECT * FROM "IntentConflictRecord" WHERE "ownerScopeKey" = ${ownerScopeKey} AND "recordedAt" > ${since} ORDER BY "recordedAt" DESC LIMIT ${bounded}`) as IntentConflictRow[];
    return (await client.$queryRaw`SELECT * FROM "IntentConflictRecord" WHERE "ownerScopeKey" = ${ownerScopeKey} ORDER BY "recordedAt" DESC LIMIT ${bounded}`) as IntentConflictRow[];
  },
  async getConflict(id, ownerScopeKey) {
    const rows =
      await client.$queryRaw`SELECT * FROM "IntentConflictRecord" WHERE "id" = ${id} AND "ownerScopeKey" = ${ownerScopeKey} LIMIT 1`;
    return (rows as IntentConflictRow[])[0];
  },
});
