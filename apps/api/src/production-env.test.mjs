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

describe('Vercel production API environment preflight', () => {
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

    expect(message).toContain('IRP_EMAIL_WEBHOOK_URL is required');
    expect(message).toContain('IRP_PUBLIC_BASE_URL is required');
    expect(message).toContain('managed database');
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

  it('requires the Supabase transaction pooler endpoint', () => {
    expect(() => validateProductionApiEnvironment({
      ...productionEnv,
      DATABASE_URL: 'postgresql://irp_runtime.project:secret@db.project.supabase.co:5432/postgres?sslmode=verify-full&sslrootcert=%2Fvar%2Ftask%2Froot.crt',
    })).toThrow(/Supabase transaction pooler/);
  });

  it('rejects insecure email and public URLs', () => {
    expect(() => validateProductionApiEnvironment({
      ...productionEnv,
      IRP_EMAIL_WEBHOOK_URL: 'http://mail.example.test/send',
      IRP_PUBLIC_BASE_URL: 'http://app.example.test',
    })).toThrow(/must use https/);
  });

  it('requires the database root CA as PEM text because sslrootcert files are not bundled on Vercel', () => {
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
