import { describe, expect, it } from 'vitest';
import { resolvePostgresConnection } from './index.js';

const pem = '-----BEGIN CERTIFICATE-----\nMIIBtestonly\n-----END CERTIFICATE-----';
const url =
  'postgresql://irp_runtime.ref:pw@aws-0-eu-central-1.pooler.supabase.com:6543/postgres?sslmode=verify-full&sslrootcert=%2Fmissing%2Froot.crt';

describe('resolvePostgresConnection', () => {
  it('leaves DATABASE_URL unchanged when no PEM CA is configured', () => {
    expect(resolvePostgresConnection(url, {})).toEqual({ connectionString: url });
  });

  it('verifies against the PEM CA and drops file-based TLS parameters', () => {
    const config = resolvePostgresConnection(url, { DATABASE_CA_CERT: pem });
    expect(config.ssl).toEqual({ ca: pem, rejectUnauthorized: true });
    const parsed = new URL(config.connectionString);
    expect(parsed.searchParams.has('sslrootcert')).toBe(false);
    expect(parsed.searchParams.has('sslmode')).toBe(false);
    expect(parsed.hostname).toBe('aws-0-eu-central-1.pooler.supabase.com');
    expect(parsed.port).toBe('6543');
    expect(decodeURIComponent(parsed.username)).toBe('irp_runtime.ref');
  });

  it('accepts a PEM stored with escaped newlines', () => {
    const config = resolvePostgresConnection(url, { DATABASE_CA_CERT: pem.replace(/\n/g, '\\n') });
    expect(config.ssl?.ca).toBe(pem);
  });

  it('refuses a weaker sslmode or a non-PEM value instead of silently downgrading', () => {
    expect(() =>
      resolvePostgresConnection(url.replace('verify-full', 'require'), { DATABASE_CA_CERT: pem }),
    ).toThrow(/sslmode=verify-full/);
    expect(() => resolvePostgresConnection(url, { DATABASE_CA_CERT: 'nope' })).toThrow(/PEM certificate/);
  });

  it('never echoes the connection string in errors', () => {
    let message = '';
    try {
      resolvePostgresConnection('not a url with pw-secret', { DATABASE_CA_CERT: pem });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).not.toContain('pw-secret');
  });

  it('produces a node-postgres client config that verifies TLS with the PEM CA', async () => {
    const { Client } = await import('pg');
    const client = new Client(resolvePostgresConnection(url, { DATABASE_CA_CERT: pem }));
    const params = (client as unknown as { connectionParameters: { ssl: unknown; port: number } })
      .connectionParameters;
    expect(params.ssl).toEqual({ ca: pem, rejectUnauthorized: true });
    expect(params.port).toBe(6543);
  });
});
