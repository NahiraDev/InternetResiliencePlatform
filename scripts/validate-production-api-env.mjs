#!/usr/bin/env node

import { pathToFileURL } from 'node:url';
import { normalizeAndValidateCaCertificate } from '../packages/database/src/ca-certificate.mjs';

/**
 * Fail a production API build before publishing a deployment that cannot start safely.
 *
 * The check is provider-agnostic on purpose: the API must be deployable on any PostgreSQL and any
 * Node host (including a single self-hosted machine), so it never requires a specific managed
 * provider, pooler host or port. What it does require is the security posture: verified TLS, a
 * pinned CA, a dedicated least-privilege runtime role and no loopback database unless the operator
 * explicitly declares a single-host deployment.
 *
 * It runs for a Vercel production build and for any self-hosted production build that sets
 * IRP_DEPLOYMENT_ENV=production. Preview/local builds remain usable without production credentials.
 * Never print credential values.
 */
const isProductionDeployment = (env) =>
  (env.VERCEL === '1' && env.VERCEL_ENV === 'production') ||
  (env.IRP_DEPLOYMENT_ENV ?? '').trim().toLowerCase() === 'production';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '0.0.0.0']);

export function validateProductionApiEnvironment(env = process.env) {
  if (!isProductionDeployment(env)) return [];

  const errors = [];
  // IRP_EMAIL_WEBHOOK_URL is deliberately NOT required: an external email relay is an optional
  // integration. Without it the API still starts and every email-dependent flow fails closed
  // (no message is ever reported as delivered). When it is set it must be https.
  const required = [
    'DATABASE_URL',
    'JWT_SECRET',
    'REMOTE_CLIENT_CREDENTIAL_KEY',
    'REMOTE_CLIENT_REFRESH_KEY',
    'IRP_PUBLIC_BASE_URL',
  ];

  for (const name of required) {
    if (!env[name]?.trim()) errors.push(`${name} is required`);
  }

  if (env.DATABASE_URL?.trim()) {
    try {
      const databaseUrl = new URL(env.DATABASE_URL);
      if (!['postgres:', 'postgresql:'].includes(databaseUrl.protocol)) {
        errors.push('DATABASE_URL must use PostgreSQL');
      }
      const databaseHost = databaseUrl.hostname.toLowerCase();
      if (LOOPBACK_HOSTS.has(databaseHost) && env.IRP_ALLOW_LOOPBACK_DATABASE !== 'true') {
        errors.push(
          'DATABASE_URL must be a reachable database, not a loopback host, unless IRP_ALLOW_LOOPBACK_DATABASE=true declares a single-host self-hosted deployment',
        );
      }
      // Any host and any port are accepted: a managed pooler, a self-hosted PostgreSQL or a
      // container on the same machine. Only the role and the TLS posture are constrained.
      const runtimeRole = (env.IRP_DB_RUNTIME_ROLE ?? 'irp_runtime').trim() || 'irp_runtime';
      const databaseUser = decodeURIComponent(databaseUrl.username);
      if (databaseUser !== runtimeRole && !databaseUser.startsWith(`${runtimeRole}.`)) {
        errors.push(
          `DATABASE_URL must authenticate as the least-privilege ${runtimeRole} role (override the expected role with IRP_DB_RUNTIME_ROLE)`,
        );
      }
      if (databaseUrl.searchParams.get('sslmode') !== 'verify-full') {
        errors.push('DATABASE_URL must enable sslmode=verify-full');
      }
      // A serverless bundle does not contain a CA file referenced by sslrootcert=<path>.
      // Use the same X.509 parser as the runtime database connection.
      const caCert = env.DATABASE_CA_CERT?.trim();
      if (!caCert) {
        errors.push(
          'DATABASE_CA_CERT is required: the database root CA as PEM text (sslrootcert file paths are not available in a serverless bundle)',
        );
      } else {
        try {
          normalizeAndValidateCaCertificate(caCert);
        } catch {
          errors.push('DATABASE_CA_CERT must contain one or more valid X.509 CA certificates in PEM format');
        }
      }
    } catch {
      errors.push('DATABASE_URL must be a valid PostgreSQL connection URL');
    }
  }

  for (const name of ['IRP_EMAIL_WEBHOOK_URL', 'IRP_PUBLIC_BASE_URL']) {
    const value = env[name]?.trim();
    if (!value) continue;
    try {
      const parsed = new URL(value);
      if (parsed.protocol !== 'https:') errors.push(`${name} must use https://`);
      if (name === 'IRP_PUBLIC_BASE_URL' && (parsed.search || parsed.hash)) {
        errors.push('IRP_PUBLIC_BASE_URL must not contain a query string or fragment');
      }
    } catch {
      errors.push(`${name} must be an absolute HTTPS URL`);
    }
  }

  if (errors.length) {
    throw new Error(
      `[irp-api] Production environment preflight failed:\n- ${errors.join('\n- ')}\nConfigure the production environment (hosting provider or self-hosted); secret values are never printed.`,
    );
  }

  return [];
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly && isProductionDeployment(process.env)) {
  validateProductionApiEnvironment();
  process.stdout.write('[irp-api] Production environment preflight: PASS (values redacted).\n');
}
