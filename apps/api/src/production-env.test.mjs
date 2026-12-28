import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { validateProductionApiEnvironment } from '../../../scripts/validate-production-api-env.mjs';

const testCaPem = readFileSync(new URL('../../../packages/database/src/fixtures/test-ca.pem', import.meta.url), 'utf8').trim();
const testLeafPem = readFileSync(new URL('../../../packages/database/src/fixtures/test-leaf.pem', import.meta.url), 'utf8').trim();

const productionEnv = {
  VERCEL: '1',
  VERCEL_ENV: 'production',
  DATABASE_URL: 'postgresql://irp_runtime.gsckqqpwuqzpfedpeojb:secret@aws-0-eu-central-1.pooler.supabase.com:6543/postgres?sslmode=verify-full',
  DATABASE_CA_CERT: testCaPem,
  JWT_SECRET: 'jwt-secret-not-printed',
  REMOTE_CLIENT_CREDENTIAL_KEY: 'credential-key-not-printed',
  REMOTE_CLIENT_REFRESH_KEY: 'refresh-key-not-printed',
  IRP_EMAIL_WEBHOOK_URL: 'https://mail-relay.example.test/send',
  IRP_PUBLIC_BASE_URL: 'https://app.example.test',
};

describe('production API environment preflight (provider-agnostic)', () => {
  it('runs from the root build command before Turbo can restore a cached task', () => {
    const rootPackage = JSON.parse(
      readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'),
    );

    expect(rootPackage.scripts.build).toBe(
      'node scripts/validate-production-api-env.mjs && turbo run build',
    );
  });

  it('does not block local or preview builds', () => {
    expect(validateProductionApiEnvironment({ NODE_ENV: 'production' })).toEqual([]);
    expect(validateProductionApiEnvironment({ VERCEL: '1', VERCEL_ENV: 'preview' })).toEqual([]);
  });

  it('also gates a self-hosted production deployment', () => {
    expect(() =>
      validateProductionApiEnvironment({ IRP_DEPLOYMENT_ENV: 'production' }),
    ).toThrow(/DATABASE_URL is required/);
    expect(validateProductionApiEnvironment({ IRP_DEPLOYMENT_ENV: 'staging' })).toEqual([]);
  });

  it('accepts complete production configuration without exposing values', () => {
    expect(validateProductionApiEnvironment(productionEnv)).toEqual([]);
  });

  it('reports every missing production dependency together without exposing credentials', () => {
    const databasePassword = 'db-password-must-not-leak-9f4d2a';
    const databaseUrl = `postgresql://postgres:${databasePassword}@127.0.0.1:5432/postgres`;
    const env = {
      VERCEL: '1',
      VERCEL_ENV: 'production',
      DATABASE_URL: databaseUrl,
    };

    expect(() => validateProductionApiEnvironment(env)).toThrow(/JWT_SECRET is required/);

    let message = '';
    try {
      validateProductionApiEnvironment(env);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }

    expect(message).toContain('IRP_PUBLIC_BASE_URL is required');
    // The email relay is optional: it must never appear as a missing hard requirement.
    expect(message).not.toContain('IRP_EMAIL_WEBHOOK_URL is required');
    expect(message).toContain('loopback host');
    expect(message).not.toContain(databasePassword);
    expect(message).not.toContain(databaseUrl);
  });

  // Issue #411: the deployed Production value was a loopback placeholder, which made
  // /api/v1/ready return 503 forever while the build still succeeded. Catching that shape at build
  // time - with everything else configured - is what keeps a placeholder from shipping again.
  it('rejects a loopback placeholder even when every other production variable is valid', () => {
    const placeholder = `postgresql://irp_runtime.project:${'placeholder-secret-8f21c'}@127.0.0.1:6543/postgres?sslmode=verify-full`;
    const env = { ...productionEnv, DATABASE_URL: placeholder };

    let message = '';
    try {
      validateProductionApiEnvironment(env);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }

    expect(message).toContain('not a loopback host');
    expect(message).not.toContain('placeholder-secret-8f21c');
    expect(message).not.toContain(placeholder);
  });

  it('rejects non-runtime roles, unverified TLS and missing CA references', () => {
    expect(() => validateProductionApiEnvironment({
      ...productionEnv,
      DATABASE_URL: 'postgresql://postgres:secret@db.example.test:5432/postgres',
    })).toThrow(/least-privilege irp_runtime role/);
  });

  it('accepts any self-hosted PostgreSQL host and port (no provider lock-in)', () => {
    expect(validateProductionApiEnvironment({
      ...productionEnv,
      DATABASE_URL: 'postgresql://irp_runtime:secret@db.internal.example.test:5432/irp?sslmode=verify-full',
    })).toEqual([]);
  });

  it('accepts a pooler-style role name on a non-managed host', () => {
    expect(validateProductionApiEnvironment({
      ...productionEnv,
      DATABASE_URL: 'postgresql://irp_runtime.project:secret@pooler.internal.example.test:6543/irp?sslmode=verify-full',
    })).toEqual([]);
  });

  it('honours an operator-declared runtime role', () => {
    const env = {
      ...productionEnv,
      IRP_DB_RUNTIME_ROLE: 'irp_app',
      DATABASE_URL: 'postgresql://irp_app:secret@db.internal.example.test:5432/irp?sslmode=verify-full',
    };
    expect(validateProductionApiEnvironment(env)).toEqual([]);
    expect(() => validateProductionApiEnvironment({
      ...env,
      DATABASE_URL: 'postgresql://irp_runtime:secret@db.internal.example.test:5432/irp?sslmode=verify-full',
    })).toThrow(/least-privilege irp_app role/);
  });

  it('refuses a loopback database unless the single-host deployment is declared', () => {
    const loopback = {
      ...productionEnv,
      DATABASE_URL: 'postgresql://irp_runtime:secret@127.0.0.1:5432/irp?sslmode=verify-full',
    };
    expect(() => validateProductionApiEnvironment(loopback)).toThrow(/IRP_ALLOW_LOOPBACK_DATABASE/);
    expect(validateProductionApiEnvironment({
      ...loopback,
      IRP_ALLOW_LOOPBACK_DATABASE: 'true',
    })).toEqual([]);
  });

  it('treats the email relay as optional and validates it only when it is set', () => {
    const { IRP_EMAIL_WEBHOOK_URL: _omitted, ...withoutRelay } = productionEnv;
    expect(validateProductionApiEnvironment(withoutRelay)).toEqual([]);
    expect(() =>
      validateProductionApiEnvironment({ ...productionEnv, IRP_EMAIL_WEBHOOK_URL: 'http://relay.example.test' }),
    ).toThrow(/must use https/);
  });

  it('rejects insecure email and public URLs', () => {
    expect(() => validateProductionApiEnvironment({
      ...productionEnv,
      IRP_EMAIL_WEBHOOK_URL: 'http://mail.example.test/send',
      IRP_PUBLIC_BASE_URL: 'http://app.example.test',
    })).toThrow(/must use https/);
  });

  it('requires the database root CA as PEM text because sslrootcert files are not in a serverless bundle', () => {
    const { DATABASE_CA_CERT: _omitted, ...withoutCa } = productionEnv;
    expect(() => validateProductionApiEnvironment({
      ...withoutCa,
      DATABASE_URL: `${productionEnv.DATABASE_URL}&sslrootcert=%2Fvar%2Ftask%2Froot.crt`,
    })).toThrow(/DATABASE_CA_CERT is required/);
    expect(() => validateProductionApiEnvironment({
      ...productionEnv,
      DATABASE_CA_CERT: 'not-a-certificate',
    })).toThrow(/valid X.509 CA certificates/);
  });

  it('rejects malformed X.509 data even when PEM markers are present', () => {
    expect(() => validateProductionApiEnvironment({
      ...productionEnv,
      DATABASE_CA_CERT: '-----BEGIN CERTIFICATE-----\\nnot-a-real-certificate\\n-----END CERTIFICATE-----',
    })).toThrow(/valid X.509 CA certificates/);
  });

  it('rejects a valid X.509 leaf certificate that is not a CA', () => {
    expect(() => validateProductionApiEnvironment({
      ...productionEnv,
      DATABASE_CA_CERT: testLeafPem,
    })).toThrow(/valid X.509 CA certificates/);
  });

  it('accepts a PEM stored with escaped newlines', () => {
    expect(validateProductionApiEnvironment({
      ...productionEnv,
      DATABASE_CA_CERT: testCaPem.replace(/\n/g, '\\n'),
    })).toEqual([]);
  });
});
