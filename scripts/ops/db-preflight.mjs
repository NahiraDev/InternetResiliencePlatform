#!/usr/bin/env node
/**
 * Live pre-flight verification of the hosted API's database (issue #411).
 *
 * Runs as the APPLICATION role (the same DATABASE_URL / DATABASE_CA_CERT the deployed API uses, e.g.
 * `vercel env pull .env.local && node scripts/ops/db-preflight.mjs`) and proves the properties that
 * readiness depends on: TLS is real and hostname-verified, the credential is the least-privilege role,
 * the role can actually reach the application tables, and the connection budget has headroom.
 *
 * It deliberately does NOT read Prisma's migration history: infra/postgres/runtime-grants.sql denies
 * _prisma_migrations to irp_runtime on purpose. Schema version is checked by scripts/ops/verify-migrations.sh
 * and infra/postgres/verify.sql with an administrative URL.
 *
 * Output: exactly one JSON object on stdout whose fields are non-sensitive (versions, counts, booleans,
 * durations). The connection URL, host, user, password, query string and CA text are never serialised, and
 * a failed TLS/auth error is reduced to its SQLSTATE. Exit code 0 = all checks passed, 1 = a check failed,
 * 2 = the script could not run (missing inputs).
 *
 * Environment:
 *   DATABASE_URL                 required (never printed)
 *   DATABASE_CA_CERT             optional PEM text, exactly as the API uses it (verify-full)
 *   IRP_EXPECTED_DB_ROLE         default irp_runtime
 *   IRP_DB_POOL_MAX              default 5 (the API's per-instance bound)
 *   IRP_DB_STATEMENT_TIMEOUT_MS  default 15000, as in the API; 0 sends no startup parameter
 *   IRP_WARM_INSTANCE_ASSUMPTION default 6 (instances assumed warm when sizing the budget)
 *   IRP_MIN_TLS_PROTOCOL         default 1.2
 *   IRP_PREFLIGHT_ALLOW_LOOPBACK set to 1 only for a local harness
 */
import { createRequire } from 'node:module';

const require_ = createRequire(import.meta.url);

const fail = (message) => {
  process.stderr.write(`db-preflight: ${message}\n`);
  process.exit(2);
};

const databaseUrl = process.env.DATABASE_URL?.trim();
if (!databaseUrl) fail('DATABASE_URL is required (value never printed).');

let Pool;
let resolvePostgresConnection;
try {
  ({ Pool } = require_('pg'));
  ({ resolvePostgresConnection } = await import(
    new URL('../../packages/database/dist/index.js', import.meta.url).href
  ));
} catch (error) {
  fail(`cannot load pg and @irp/database (${error.message}); run pnpm --filter @irp/database build`);
}

const expectedRole = process.env.IRP_EXPECTED_DB_ROLE ?? 'irp_runtime';
const poolMax = Number(process.env.IRP_DB_POOL_MAX ?? 5);
const warmInstances = Number(process.env.IRP_WARM_INSTANCE_ASSUMPTION ?? 6);
const minTls = process.env.IRP_MIN_TLS_PROTOCOL ?? '1.2';
const allowLoopback = process.env.IRP_PREFLIGHT_ALLOW_LOOPBACK === '1';
const checks = [];
const add = (name, passed, detail = {}) => checks.push({ check: name, passed, ...detail });

// --- URL hygiene (inspected locally, never included in the output) -------------------------------
let parsed;
try {
  parsed = new URL(databaseUrl);
} catch {
  fail('DATABASE_URL is not a valid URL.');
}
add(
  'url_protocol',
  ['postgres:', 'postgresql:'].includes(parsed.protocol),
  { expected: 'postgresql' },
);
const loopback = ['localhost', '127.0.0.1', '::1', '0.0.0.0'].includes(parsed.hostname);
add('url_not_loopback', allowLoopback ? true : !loopback, { loopback_host: loopback });
const sslmode = parsed.searchParams.get('sslmode');
add('url_sslmode_verify_full', sslmode === 'verify-full' || sslmode === null, { sslmode: sslmode ?? 'unset' });
if (parsed.searchParams.get('sslrootcert')) {
  process.stderr.write(
    'note: sslrootcert path in DATABASE_URL is replaced by DATABASE_CA_CERT in serverless runtimes\n',
  );
}
const caPem = process.env.DATABASE_CA_CERT?.trim();
add('ca_certificate_present', Boolean(caPem), { source: 'DATABASE_CA_CERT' });

// --- live, authenticated probe over the exact production code path -------------------------------
const connection = resolvePostgresConnection(databaseUrl, process.env);
if (caPem && !connection.ssl) fail('DATABASE_CA_CERT was provided but the resolver produced no TLS settings.');

const started = Date.now();
const pool = new Pool({ ...connection, max: 1, connectionTimeoutMillis: 10_000 });
let probe;
try {
  const result = await pool.query(`
    select current_database()::text                          as database_name,
           current_user::text                                as role_name,
           (select version from pg_stat_ssl where pid = pg_backend_pid()) as tls_version,
           (select cipher  from pg_stat_ssl where pid = pg_backend_pid()) as tls_cipher,
           (select rolsuper      from pg_roles where rolname = current_user) as role_is_superuser,
           (select rolconnlimit  from pg_roles where rolname = current_user) as role_connection_limit,
           (select setting::int  from pg_settings where name = 'max_connections') as server_max_connections,
           (select setting       from pg_settings where name = 'server_version') as server_version,
           (select setting       from pg_settings where name = 'statement_timeout') as statement_timeout_ms,
           (select count(*)::int from pg_stat_activity where usename = current_user) as role_backends_now
  `);
  probe = result.rows[0];
} catch (error) {
  // SQLSTATE + the driver's own short reason only: pg embeds no credentials in these, but the message is
  // still reduced to minimize accidental exposure. Never log the stack here.
  add('authenticated_connection', false, { sqlstate: error.code ?? 'unknown' });
  await pool.end().catch(() => undefined);
  process.stdout.write(
    `${JSON.stringify({
      check: 'db_preflight',
      status: 'fail',
      failed_checks: checks.filter((entry) => !entry.passed).map((entry) => entry.check),
      checks,
      latency_ms: Date.now() - started,
    })}\n`,
  );
  process.exit(1);
}
const connectMs = Date.now() - started;
add('authenticated_connection', true, { latency_ms: connectMs });

// --- the API also sends statement_timeout as a startup parameter --------------------------------
// Transaction-mode poolers may reject it, which fails every API query although the probe above passes.
const appTimeout = Number(process.env.IRP_DB_STATEMENT_TIMEOUT_MS ?? 15_000);
if (Number.isFinite(appTimeout) && appTimeout > 0) {
  const appPool = new Pool({
    ...connection,
    max: 1,
    connectionTimeoutMillis: 10_000,
    statement_timeout: appTimeout,
  });
  try {
    await appPool.query('select 1');
    add('api_connection_parameters_accepted', true, { statement_timeout_parameter_ms: appTimeout });
  } catch (error) {
    add('api_connection_parameters_accepted', false, {
      sqlstate: error.code ?? 'unknown',
      hint: 'if the pooler rejects statement_timeout, set IRP_DB_STATEMENT_TIMEOUT_MS=0 (the role still enforces it)',
    });
  }
  await appPool.end().catch(() => undefined);
}

// --- assertions on the live session -------------------------------------------------------------
add('tls_active', Boolean(probe.tls_version), { tls_version: probe.tls_version ?? null });
const tlsOk =
  !!probe.tls_version && Number(probe.tls_version.replace(/^TLSv/, '')) >= Number(minTls);
add('tls_protocol_at_least', tlsOk, { version: probe.tls_version ?? null, required: minTls });
add('role_matches_expected', probe.role_name === expectedRole, { actual: probe.role_name });
add('role_is_not_superuser', probe.role_is_superuser === false, { superuser: probe.role_is_superuser });
add(
  'role_connection_limit_bounded',
  Number(probe.role_connection_limit) > 0,
  { role_connection_limit: probe.role_connection_limit },
);
add(
  'pool_bound_within_role_limit',
  poolMax <= Number(probe.role_connection_limit),
  { irp_db_pool_max: poolMax, role_connection_limit: probe.role_connection_limit },
);
const projected = warmInstances * poolMax;
add(
  'instance_budget_fits_role_limit',
  projected <= Number(probe.role_connection_limit),
  {
    assumed_warm_instances: warmInstances,
    projected_connections: projected,
    role_connection_limit: probe.role_connection_limit,
    headroom: Number(probe.role_connection_limit) - projected,
  },
);
add('server_max_connections_headroom', projected < Number(probe.server_max_connections), {
  server_max_connections: Number(probe.server_max_connections),
  projected_connections: projected,
});
add(
  'statement_timeout_enforced',
  Number(probe.statement_timeout_ms) > 0,
  { statement_timeout_ms: Number(probe.statement_timeout_ms) },
);

// --- the application role must actually reach the application tables ----------------------------
// RLS on a table without a policy for this role returns zero rows silently, so reachability is proven by
// selecting, not by privileges alone. Every public base table is probed with a bounded query.
const tables = await pool.query(`
  select c.relname::text as name, c.relrowsecurity as rls
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'public' and c.relkind = 'r' and c.relname <> '_prisma_migrations'
   order by 1
`);
const unreachable = [];
const rlsWithoutPolicy = [];
for (const row of tables.rows) {
  const quoted = `"${row.name.replace(/"/g, '""')}"`;
  try {
    await pool.query(`select 1 from public.${quoted} limit 1`);
  } catch (error) {
    if (error.code === '42501' /* insufficient_privilege */ || error.code === '42P01') unreachable.push(row.name);
    else unreachable.push(`${row.name}:${error.code ?? 'error'}`);
    continue;
  }
  if (row.rls) {
    const policies = await pool.query(
      `select count(*)::int as n from pg_policies where schemaname = 'public' and tablename = $1
         and roles::text[] && array[current_user::text, 'public']`,
      [row.name],
    );
    if (Number(policies.rows[0].n) === 0) rlsWithoutPolicy.push(row.name);
  }
}
add('all_application_tables_selectable', unreachable.length === 0, {
  tables_probed: tables.rows.length,
  unreachable_tables: unreachable,
});
add('no_table_with_rls_but_no_runtime_policy', rlsWithoutPolicy.length === 0, {
  tables_without_policy: rlsWithoutPolicy,
});

// --- transaction control, without row locks (transaction-mode pooling compatible) ---------------
let tx = { passed: true };
try {
  const client = await pool.connect();
  try {
    await client.query('begin');
    await client.query('select 1');
    await client.query('rollback');
  } finally {
    client.release();
  }
} catch (error) {
  tx = { passed: false, sqlstate: error.code ?? 'error' };
}
add('transaction_round_trip', tx.passed, tx.passed ? {} : { sqlstate: tx.sqlstate });

// --- the application role must NOT see Prisma's migration history (least privilege is real) -----
let historyHidden;
try {
  await pool.query('select count(*) from public._prisma_migrations');
  historyHidden = false;
} catch (error) {
  historyHidden = error.code === '42501';
}
add('migration_history_denied_to_application_role', historyHidden === true, {
  note: 'infra/postgres/runtime-grants.sql revokes _prisma_migrations from irp_runtime',
});

await pool.end();

const failed = checks.filter((check) => !check.passed);
process.stdout.write(
  `${JSON.stringify({
    check: 'db_preflight',
    status: failed.length === 0 ? 'pass' : 'fail',
    database_name: probe.database_name,
    server_version: probe.server_version,
    role: probe.role_name,
    role_connection_limit: Number(probe.role_connection_limit),
    server_max_connections: Number(probe.server_max_connections),
    role_backends_at_probe_time: Number(probe.role_backends_now),
    irp_db_pool_max: poolMax,
    connect_latency_ms: connectMs,
    tables_probed: tables.rows.length,
    failed_checks: failed.map((check) => check.check),
    checks,
  })}\n`,
);
process.exit(failed.length === 0 ? 0 : 1);
