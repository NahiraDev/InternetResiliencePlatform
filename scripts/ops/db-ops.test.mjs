#!/usr/bin/env node
/**
 * Guards for the issue #411 database operations tooling. These run anywhere (no PostgreSQL needed): they
 * prove the scripts fail closed on missing input and, most importantly, that a malformed or rejected
 * connection string can never echo a credential into stdout, stderr, an evidence file or a CI log.
 */
import { execFile, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '../..');
const CANARY = 'irp-caNary-s3cr3t-never-log-me';
const node = process.execPath;

const run = (file, args, env) =>
  spawnSync(node, [join(here, file), ...args], {
    cwd: repo,
    encoding: 'utf8',
    env: { ...process.env, ...env },
    timeout: 60_000,
  });

const leaked = (result) =>
  `${result.stdout ?? ''}\n${result.stderr ?? ''}`.includes(CANARY);

describe('issue #411 database operation scripts never disclose credentials', () => {
  it('db-preflight.mjs fails without DATABASE_URL', () => {
    const result = run('db-preflight.mjs', [], { DATABASE_URL: '' });
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/DATABASE_URL is required/);
  });

  it('db-preflight.mjs does not print the connection string when the database is unreachable', () => {
    const result = run('db-preflight.mjs', [], {
      DATABASE_URL: `postgresql://irp_runtime:${CANARY}@127.0.0.1:1/irp?sslmode=verify-full`,
      IRP_PREFLIGHT_ALLOW_LOOPBACK: '1',
    });
    expect(result.status).not.toBe(0);
    expect(leaked(result)).toBe(false);
    const evidence = JSON.parse(result.stdout.trim().split('\n').at(-1));
    expect(evidence.check).toBe('db_preflight');
    expect(evidence.status).toBe('fail');
    // the failure is reported as a code, never as driver text that could embed the host or URL
    expect(JSON.stringify(evidence.failed_checks)).not.toContain(CANARY);
  });

  it('db-preflight.mjs reports the CA parse failure without echoing the PEM', () => {
    const result = run('db-preflight.mjs', [], {
      DATABASE_URL: `postgresql://irp_runtime:${CANARY}@127.0.0.1:1/irp?sslmode=verify-full`,
      // Deliberately malformed CA text with no PEM framing: certificate material must never be copied
      // into the repository, and the check under test is that the value is never echoed back.
      DATABASE_CA_CERT: `not-a-ca-${CANARY}`,
      IRP_PREFLIGHT_ALLOW_LOOPBACK: '1',
    });
    expect(leaked(result)).toBe(false);
  });

  it.each([
    [503, 'fail'],
    [200, 'pass'],
  ])('db-connection-load-test.mjs: every response %i is a %s', async (code, verdict) => {
    const server = createServer((_request, response) => response.writeHead(code).end());
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [fileURLToPath(new URL('./db-connection-load-test.mjs', import.meta.url))],
      {
        env: {
          ...process.env,
          TARGET_BASE_URL: `http://127.0.0.1:${server.address().port}`,
          ENDPOINT: '/api/v1/ready',
          CONCURRENCY: '2',
          REQUESTS: '4',
          OBSERVE_DATABASE_URL: '',
        },
      },
    ).catch((error) => error);
    server.close();
    expect(JSON.parse(stdout.trim().split('\n').at(-1)).status).toBe(verdict);
  });

  it('db-connection-load-test.mjs fails without a target and never echoes it', () => {
    const missing = run('db-connection-load-test.mjs', [], { TARGET_BASE_URL: '' });
    expect(missing.status).toBe(2);
    const result = run('db-connection-load-test.mjs', [], {
      TARGET_BASE_URL: `http://user:${CANARY}@127.0.0.1:1`,
      CONCURRENCY: '2',
      REQUESTS: '2',
      SAMPLE_INTERVAL_MS: '500',
      MAX_LATENCY_MS: '500',
    });
    expect(result.status).toBe(1);
    expect(leaked(result)).toBe(false);
    const evidence = JSON.parse(result.stdout.trim().split('\n').at(-1));
    expect(evidence.endpoint).toBe('/api/v1/ready');
    expect(JSON.stringify(evidence)).not.toContain(CANARY);
  });
});

describe('issue #411 SQL and shell assets contain no committed secrets', () => {
  const assets = [
    'infra/postgres/roles.sql',
    'infra/postgres/runtime-grants.sql',
    'infra/postgres/verify.sql',
    'scripts/ops/db-backup.sh',
    'scripts/ops/db-restore-rehearsal.sh',
    'scripts/ops/verify-migrations.sh',
    'docs/guides/production-database.md',
  ];

  it.each(assets)('%s has no literal credential', (asset) => {
    const path = join(repo, asset);
    expect(existsSync(path), `${asset} is missing`).toBe(true);
    const text = readFileSync(path, 'utf8');
    // PASSWORD may only ever be a psql variable, a format placeholder, a shell expansion or a documented
    // '<placeholder>'; a real value would be a quoted literal of secret-looking entropy.
    for (const match of text.matchAll(/PASSWORD\s+([^\n;,)]+)/g)) {
      const value = match[1].trim();
      const allowed =
        value.startsWith(":'") || // psql quoted variable
        value.includes('%L') || // format placeholder
        value.includes('$') || // shell expansion
        /^'<?[^'>]{0,60}>?'$/.test(value) || // documented '<new random value>' placeholder
        value.startsWith('IF NOT') ||
        value === '' ||
        /^(PGPASSWORD|rolpassword|password_is_set)/.test(value);
      expect(allowed, `${asset}: suspicious PASSWORD literal ${JSON.stringify(value)}`).toBe(true);
    }
    // No URL with embedded credentials, no private key material, no PEM blobs.
    expect(text).not.toMatch(/postgres(ql)?:\/\/[^\s/'"]+:[^\s/'"]@/);
    expect(text).not.toMatch(/BEGIN (RSA |EC |OPENSSH |DSA )?PRIVATE KEY/);
  });

  it('roles.sql refuses to half-provision without both password variables', () => {
    const text = readFileSync(join(repo, 'infra/postgres/roles.sql'), 'utf8');
    for (const variable of ['irp_migrator_password', 'irp_runtime_password']) {
      expect(text, `${variable} has no fail-closed guard`).toContain(
        `${variable} is not set; pass -v ${variable}=`,
      );
    }
    expect(text).toMatch(/\\set ON_ERROR_STOP on/);
    // every statement that could carry a secret is a variable or a format placeholder
    expect(text).toMatch(/PASSWORD %L/);
  });

  it('roles.sql refuses to provision a superuser migrator', () => {
    // Regression guard: the original default pointed the migrator at the provider's administrative
    // account, which would rotate a superuser password and defeat least privilege.
    const text = readFileSync(join(repo, 'infra/postgres/roles.sql'), 'utf8');
    expect(text).toContain('it is a SUPERUSER role');
    expect(text).toMatch(/rolsuper/);
    expect(text).not.toMatch(/\\set irp_migrator_role postgres\b/);
  });

  it('verify.sql is read-only and reports no credential-bearing columns', () => {
    const text = readFileSync(join(repo, 'infra/postgres/verify.sql'), 'utf8');
    expect(text).toMatch(/\\set ON_ERROR_STOP on/);
    expect(text).toContain('ROLLBACK');
    for (const forbidden of ['rolpassword,', 'rolpassword\n', 'select rolpassword', 'password IS NOT NULL FROM pg_authid']) {
      expect(text, `verify.sql must not select a password column: ${forbidden}`).not.toContain(forbidden);
    }
    // it must still assert that a credential exists, without reading it
    expect(text).toMatch(/rolpassword IS NULL/);
  });

  it('CI expands the restore rehearsal runtime password instead of passing a literal', () => {
    const workflow = readFileSync(join(repo, '.github/workflows/ci.yml'), 'utf8');
    expect(workflow).toContain(
      'RUNTIME_TARGET_DATABASE_URL="postgresql://irp_runtime:$IRP_CI_RUNTIME_PASSWORD@127.0.0.1:5432/irp_ci_target"',
    );
    expect(workflow).not.toContain(
      'RUNTIME_TARGET_DATABASE_URL="postgresql://irp_runtime:\\$IRP_CI_RUNTIME_PASSWORD',
    );
  });
});

describe('issue #411 alert rules match the metric surface the API exports', () => {
  const telemetry = readFileSync(join(repo, 'packages/telemetry/src/index.ts'), 'utf8');
  const ruleFiles = [
    'ops/observability/prometheus/irp-database-alerts.yml',
    'ops/observability/prometheus/irp-database-backup-alerts.yml',
  ];

  it.each(ruleFiles)('%s references only metrics that exist', (file) => {
    const path = join(repo, file);
    expect(existsSync(path), `${file} is missing`).toBe(true);
    // Series names may only come from the API surface (packages/telemetry) or the backup job contract,
    // so prose (comments, summaries, descriptions) is excluded before scanning for metric names.
    const text = readFileSync(path, 'utf8')
      .split('\n')
      .filter((line) => !/^\s*[#-]/.test(line) && !/^\s*(summary|description):/.test(line))
      .join('\n');
    const exported = new Set([...telemetry.matchAll(/name: '(irp_[a-z_]+)'/g)].map((m) => m[1]));
    const jobContract = ['irp_db_backup_last_run_success', 'irp_db_backup_run_duration_seconds',
      'irp_db_backup_last_size_bytes', 'irp_db_backup_files_retained',
      'irp_db_backup_last_success_timestamp_seconds', 'irp_db_restore_drill_last_success_timestamp_seconds'];
    const names = new Set([...text.matchAll(/\b(irp_[a-z_]+)(?=\{|[ \),[])/g)].map((m) => m[0]));
    expect(names.size).toBeGreaterThan(2);
    for (const name of names) {
      if (name === 'irp_db_backup' || name === 'irp_db_restore_drill' || name === 'irp_api') continue;
      // prom-client emits histogram series as <name>_bucket/_sum/_count.
      const base = name.replace(/_(bucket|sum|count|created)$/, '');
      expect(
        exported.has(base) || jobContract.some((metric) => name.startsWith(metric)) || name === 'up',
        `${name} is neither exported by @irp/telemetry nor published by the backup job`,
      ).toBe(true);
    }
    // and the API metrics the alerts depend on must exist in code
    for (const metric of ['irp_dependency_ready', 'irp_dependency_pool_connections', 'irp_dependency_pool_max']) {
      expect(telemetry).toContain(`name: '${metric}'`);
    }
    expect(text).toMatch(/severity: critical/);
    expect(text).not.toMatch(/postgres(ql)?:\/\//);
  });

  it('the Prometheus config loads both rule files', () => {
    const config = readFileSync(join(repo, 'ops/observability/prometheus/prometheus.yml'), 'utf8');
    expect(config).toContain('irp-database-alerts.yml');
    expect(config).toContain('irp-database-backup-alerts.yml');
  });
});
