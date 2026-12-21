import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSqlClient } from '@irp/database';
import { buildServer } from './index.js';
import { CapturingEmailSender } from './identity/mailer.js';
import { createPostgresIdentityRepositories } from './identity/postgres.js';
import { createPostgresSettingsStore } from './durability.js';
import { resolveRemoteClientKeys } from './remote-client-api.js';
import { createPostgresRemoteClientStore } from './remote-client-store.js';
import { createPostgresDeviceCommandStore } from './device-command-store.js';
import { createPostgresDeviceTelemetryStore } from './device-telemetry-store.js';
import { createPostgresDevicePolicyStore } from './device-policy-store.js';

/**
 * P0-5 (issue #673): manual administrator subscription activation.
 *
 * Requires a real PostgreSQL (IRP_TEST_DATABASE_URL) and is skipped locally when
 * no database is available, but required in CI. Verifies the seeded first-release
 * plans, the platform-admin activation transaction, and that a production-mode
 * customer obtains a connect entitlement and can enroll a device.
 */
const adminUrl = process.env.IRP_TEST_DATABASE_URL ?? '';
if (!adminUrl && process.env.CI)
  throw new Error(
    'IRP_TEST_DATABASE_URL is required in CI for the manual subscription activation tests.',
  );
const maybe = adminUrl ? describe : describe.skip;

const PW = 'Production12345';
const PROD_ENV = {
  NODE_ENV: 'production',
  JWT_SECRET: 'j'.repeat(48),
  REMOTE_CLIENT_CREDENTIAL_KEY: 'c'.repeat(48),
  REMOTE_CLIENT_REFRESH_KEY: 'r'.repeat(48),
  IRP_PUBLIC_BASE_URL: 'https://irp.example',
} as const;

maybe('manual administrator subscription activation (real database)', () => {
  const dbName = `irp_sub_manual_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  let url = '';
  const pools: Array<{ end(): Promise<void> }> = [];

  const applyMigrations = async (target: string) => {
    const client = new pg.Client({ connectionString: target });
    await client.connect();
    await client.query(`CREATE DATABASE ${dbName}`);
    await client.end();
    const dbUrl = new URL(adminUrl);
    dbUrl.pathname = `/${dbName}`;
    url = dbUrl.toString();
    const root = join(dirname(fileURLToPath(import.meta.url)), '../../../packages/database/prisma');
    const { readdirSync, readFileSync } = await import('node:fs');
    const migrations = readdirSync(join(root, 'migrations'), { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
    const mClient = new pg.Client({ connectionString: url });
    await mClient.connect();
    for (const m of migrations) {
      await mClient.query(readFileSync(join(root, 'migrations', m, 'migration.sql'), 'utf8'));
    }
    await mClient.end();
  };

  const instance = async (envOverride: Record<string, string> = {}) => {
    const origEnv = { ...process.env };
    Object.assign(process.env, { DATABASE_URL: url }, envOverride);
    const sql = createSqlClient(url, { max: 4 });
    const repos = createPostgresIdentityRepositories(sql);
    pools.push(sql);
    const mailer = new CapturingEmailSender();
    const app = await buildServer({
      identity: repos,
      mailer,
      remoteClientStore: createPostgresRemoteClientStore(sql, resolveRemoteClientKeys()),
      settings: createPostgresSettingsStore(sql),
      deviceCommandStore: createPostgresDeviceCommandStore(sql),
      deviceTelemetryStore: createPostgresDeviceTelemetryStore(sql),
      devicePolicyStore: createPostgresDevicePolicyStore(sql),
    });
    await sql.query(`DELETE FROM \"RateLimitBucket\"`);
    return { repos, mailer, app, sql, restore: () => (process.env = origEnv) };
  };

  const registerAndVerifyUser = async (
    e: Awaited<ReturnType<typeof instance>>,
    email: string,
  ) => {
    const reg = await e.app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email, name: 'Customer', password: PW },
    });
    expect(reg.statusCode).toBe(201);
    const userId = reg.json().data.id as string;
    const msg = e.mailer.last('email_verification', email)!;
    await e.app.inject({
      method: 'POST',
      url: '/api/v1/auth/email-verification/confirm',
      payload: { token: msg.token },
    });
    const login = await e.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email, password: PW },
    });
    expect(login.statusCode).toBe(200);
    return { userId, token: login.json().data.accessToken as string };
  };

  beforeAll(async () => {
    await applyMigrations(adminUrl);
  });

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end().catch(() => undefined)));
  });

  it('production: seeded plans, admin activation issues entitlement and device enrollment works', async () => {
    const adminEmail = `admin-${randomUUID()}@example.com`;
    const e = await instance({ ...PROD_ENV, IRP_BOOTSTRAP_ADMIN_EMAILS: adminEmail });
    try {
      const admin = await registerAndVerifyUser(e, adminEmail);
      const customer = await registerAndVerifyUser(e, `cust-${randomUUID()}@example.com`);

      // The seeded catalog is visible and production does not offer self-serve checkout.
      const plans = await e.app.inject({
        method: 'GET',
        url: '/api/v1/subscriptions/plans',
        headers: { authorization: `Bearer ${customer.token}` },
        payload: {},
      });
      expect(plans.statusCode).toBe(200);
      expect(plans.json().data.selfServePayments).toBe(false);
      const slugs = (plans.json().data.plans as Array<{ slug: string }>).map((p) => p.slug);
      expect(slugs).toEqual(expect.arrayContaining(['starter', 'pro-monthly']));

      // Production refuses the development test provider before creating a pending purchase.
      const purchase = await e.app.inject({
        method: 'POST',
        url: '/api/v1/subscriptions/purchase',
        headers: { authorization: `Bearer ${customer.token}` },
        payload: { planSlug: 'starter', paymentProvider: 'test' },
      });
      expect(purchase.statusCode).toBe(403);

      // A non-admin cannot activate a subscription.
      const refused = await e.app.inject({
        method: 'POST',
        url: '/api/v1/admin/subscriptions/activate',
        headers: { authorization: `Bearer ${customer.token}` },
        payload: { userId: customer.userId, planSlug: 'starter' },
      });
      expect(refused.statusCode).toBe(403);

      // Unknown plan/user and malformed bodies are rejected.
      const unknownPlan = await e.app.inject({
        method: 'POST',
        url: '/api/v1/admin/subscriptions/activate',
        headers: { authorization: `Bearer ${admin.token}` },
        payload: { userId: customer.userId, planSlug: 'does-not-exist' },
      });
      expect(unknownPlan.statusCode).toBe(404);
      const unknownUser = await e.app.inject({
        method: 'POST',
        url: '/api/v1/admin/subscriptions/activate',
        headers: { authorization: `Bearer ${admin.token}` },
        payload: { userId: randomUUID(), planSlug: 'starter' },
      });
      expect(unknownUser.statusCode).toBe(404);
      const badBody = await e.app.inject({
        method: 'POST',
        url: '/api/v1/admin/subscriptions/activate',
        headers: { authorization: `Bearer ${admin.token}` },
        payload: { userId: customer.userId, email: 'x@example.com', planSlug: 'starter' },
      });
      expect(badBody.statusCode).toBe(400);

      // Platform admin activates by email; an unknown email is rejected first.
      const unknownEmail = await e.app.inject({
        method: 'POST',
        url: '/api/v1/admin/subscriptions/activate',
        headers: { authorization: `Bearer ${admin.token}` },
        payload: { email: `nobody-${randomUUID()}@example.com`, planSlug: 'starter' },
      });
      expect(unknownEmail.statusCode).toBe(404);
      const customerEmail = (await e.sql.query(`SELECT \"email\" FROM \"User\" WHERE \"id\" = $1`, [
        customer.userId,
      ]))[0]!.email as string;
      const activated = await e.app.inject({
        method: 'POST',
        url: '/api/v1/admin/subscriptions/activate',
        headers: { authorization: `Bearer ${admin.token}` },
        payload: { email: customerEmail, planSlug: 'starter' },
      });
      expect(activated.statusCode).toBe(200);
      const activation = activated.json().data;
      expect(activation.status).toBe('ACTIVE');
      expect(activation.userId).toBe(customer.userId);
      expect(activation.planSlug).toBe('starter');
      expect(activation.entitlements).toContain('connect');
      expect(Date.parse(activation.expiresAt)).toBeGreaterThan(Date.now());

      // The payment ledger records the manual settlement.
      const ledger = await e.sql.query(
        `SELECT \"status\",\"provider\",\"amountUsd\",\"currency\" FROM \"PaymentTransaction\" WHERE \"id\" = $1`,
        [activation.paymentTransactionId],
      );
      expect(ledger[0]).toMatchObject({
        status: 'SUCCEEDED',
        provider: 'manual',
        amountUsd: 0,
        currency: 'usd',
      });

      // A second activation is refused while the subscription is active.
      const again = await e.app.inject({
        method: 'POST',
        url: '/api/v1/admin/subscriptions/activate',
        headers: { authorization: `Bearer ${admin.token}` },
        payload: { userId: customer.userId, planSlug: 'pro-monthly' },
      });
      expect(again.statusCode).toBe(409);

      // The customer sees the active subscription and entitlement.
      const me = await e.app.inject({
        method: 'GET',
        url: '/api/v1/subscriptions/me',
        headers: { authorization: `Bearer ${customer.token}` },
      });
      expect(me.statusCode).toBe(200);
      expect(me.json().data.subscription.status).toBe('ACTIVE');
      expect(
        (me.json().data.entitlements as Array<{ feature: string; status: string }>).some(
          (ent) => ent.feature === 'connect' && ent.status === 'ACTIVE',
        ),
      ).toBe(true);

      // Device enrollment now succeeds in production mode.
      const enrolled = await e.app.inject({
        method: 'POST',
        url: '/api/v1/devices/enroll',
        headers: { authorization: `Bearer ${customer.token}` },
        payload: { deviceId: `device-${randomUUID()}`, label: 'Linux box', platform: 'linux' },
      });
      expect(enrolled.statusCode).toBe(200);
      expect(enrolled.json().data.status).toBe('ENROLLED');

      // The audit trail records who activated the subscription.
      const audit = await e.sql.query(
        `SELECT \"actorUserId\",\"action\",\"resourceId\" FROM \"AuditLog\" WHERE \"action\" = 'admin.subscription.activated' AND \"resourceId\" = $1`,
        [activation.subscriptionId],
      );
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({
        actorUserId: admin.userId,
        resourceId: activation.subscriptionId,
      });
    } finally {
      e.restore();
      await e.app.close();
    }
  });

  it('manual activation supersedes unpaid pending purchases so they can never be verified later', async () => {
    const adminEmail = `admin-dev-${randomUUID()}@example.com`;
    const e = await instance({
      NODE_ENV: 'development',
      IRP_BOOTSTRAP_ADMIN_EMAILS: adminEmail,
    });
    try {
      const admin = await registerAndVerifyUser(e, adminEmail);
      const customer = await registerAndVerifyUser(e, `cust-dev-${randomUUID()}@example.com`);

      const purchase = await e.app.inject({
        method: 'POST',
        url: '/api/v1/subscriptions/purchase',
        headers: { authorization: `Bearer ${customer.token}` },
        payload: { planSlug: 'starter', paymentProvider: 'test' },
      });
      expect(purchase.statusCode).toBe(200);
      const pending = purchase.json().data;

      const activated = await e.app.inject({
        method: 'POST',
        url: '/api/v1/admin/subscriptions/activate',
        headers: { authorization: `Bearer ${admin.token}` },
        payload: { userId: customer.userId, planSlug: 'pro-monthly', durationDays: 10 },
      });
      expect(activated.statusCode).toBe(200);
      expect(activated.json().data.entitlements).toEqual(
        expect.arrayContaining(['connect', 'multi-device']),
      );

      const oldSub = await e.sql.query(
        `SELECT \"status\",\"canceledAt\" FROM \"Subscription\" WHERE \"id\" = $1`,
        [pending.subscriptionId],
      );
      expect(oldSub[0]!.status).toBe('CANCELLED');
      expect(oldSub[0]!.canceledAt).not.toBeNull();
      const oldTx = await e.sql.query(
        `SELECT \"status\",\"failureReason\" FROM \"PaymentTransaction\" WHERE \"id\" = $1`,
        [pending.paymentTransactionId],
      );
      expect(oldTx[0]!.status).toBe('FAILED');
      expect(String(oldTx[0]!.failureReason)).toMatch(/superseded/);

      // The superseded pending transaction is no longer payable.
      const verify = await e.app.inject({
        method: 'POST',
        url: '/api/v1/subscriptions/verify-payment',
        headers: { authorization: `Bearer ${customer.token}` },
        payload: { paymentTransactionId: pending.paymentTransactionId },
      });
      expect(verify.statusCode).toBe(409);
    } finally {
      e.restore();
      await e.app.close();
    }
  });
});
