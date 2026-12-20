import { describe, expect, it } from 'vitest';
import { buildServer } from './index.js';
import { CapturingEmailSender } from './identity/mailer.js';

const mailer = new CapturingEmailSender();

const bootstrapAdminToken = async (app: Awaited<ReturnType<typeof buildServer>>) => {
  process.env.IRP_BOOTSTRAP_ADMIN_EMAILS = 'admin@example.com';
  const register = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: 'admin@example.com', name: 'Admin', password: 'Production12345' },
  });
  expect(register.statusCode).toBe(201);
  const message = mailer.last('email_verification', 'admin@example.com');
  expect(message).toBeDefined();
  const verify = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/email-verification/confirm',
    payload: { token: message!.token },
  });
  expect(verify.statusCode).toBe(200);
  const login = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    payload: { email: 'admin@example.com', password: 'Production12345' },
  });
  expect(login.statusCode).toBe(200);
  const token = login.json().data.accessToken;
  delete process.env.IRP_BOOTSTRAP_ADMIN_EMAILS;
  return token;
};

const enrollDevice = async (
  app: Awaited<ReturnType<typeof buildServer>>,
  adminToken: string,
  platform: string,
  deviceId: string,
) => {
  const enrollment = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/remote/devices/enroll',
    headers: { authorization: `Bearer ${adminToken}` },
    payload: { deviceId, platform, label: `test-${platform}`, scopes: ['runtime.read'] },
  });
  expect(enrollment.statusCode).toBe(201);
  return enrollment.json().data;
};

const exchangeCredential = async (
  app: Awaited<ReturnType<typeof buildServer>>,
  credentialId: string,
  secret: string,
) => {
  const token = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/remote/token',
    payload: { credentialId, secret },
  });
  expect(token.statusCode).toBe(200);
  return token.json().data;
};

const reportTelemetry = (
  app: Awaited<ReturnType<typeof buildServer>>,
  accessToken: string,
  deviceId: string,
  payload: Record<string, unknown>,
) =>
  app.inject({
    method: 'PUT',
    url: `/api/v1/remote/devices/${deviceId}/telemetry`,
    headers: accessToken ? { authorization: `Bearer ${accessToken}` } : {},
    payload: payload as object,
  });

const telemetryPayload = (overrides: Record<string, unknown> = {}) => ({
  connection: 'degraded',
  interfaceCount: 3,
  defaultRouteAvailable: true,
  dnsReachable: false,
  sampleCount: 5,
  availabilityPercent: 80,
  medianLatencyMs: 24.5,
  packetLossPercent: 20,
  capturedAt: '2026-12-20T10:00:00.000Z',
  ...overrides,
});

describe('device data plane API', () => {
  it('reads the device-reported snapshot and analytics after the device reports telemetry', async () => {
    const app = await buildServer({ mailer });
    const adminToken = await bootstrapAdminToken(app);
    const device = await enrollDevice(app, adminToken, 'android', 'device-android-1');
    const issued = await exchangeCredential(app, device.credentialId, device.secret);
    const accessToken = issued.accessToken;

    // No report yet: the API never substitutes its own server probe data for the device.
    const beforeSnapshot = await app.inject({
      method: 'GET',
      url: '/api/v1/remote/devices/device-android-1/snapshot',
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(beforeSnapshot.statusCode).toBe(404);
    const beforeAnalytics = await app.inject({
      method: 'GET',
      url: '/api/v1/remote/devices/device-android-1/analytics',
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(beforeAnalytics.statusCode).toBe(404);

    const reported = await reportTelemetry(
      app,
      accessToken,
      'device-android-1',
      telemetryPayload(),
    );
    expect(reported.statusCode).toBe(200);
    expect(reported.json().data).toMatchObject({
      deviceId: 'device-android-1',
      connection: 'degraded',
      interfaceCount: 3,
      dnsReachable: false,
      availabilityPercent: 80,
    });

    const snapshot = await app.inject({
      method: 'GET',
      url: '/api/v1/remote/devices/device-android-1/snapshot',
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(snapshot.statusCode).toBe(200);
    expect(snapshot.json().data).toMatchObject({
      connection: 'degraded',
      interfaceCount: 3,
      defaultRouteAvailable: true,
      dnsReachable: false,
      capturedAt: '2026-12-20T10:00:00.000Z',
    });
    expect(snapshot.json().data.reportedAt).toBeTypeOf('string');

    const analytics = await app.inject({
      method: 'GET',
      url: '/api/v1/remote/devices/device-android-1/analytics',
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(analytics.statusCode).toBe(200);
    expect(analytics.json().data).toMatchObject({
      sampleCount: 5,
      availabilityPercent: 80,
      medianLatencyMs: 24.5,
      packetLossPercent: 20,
      capturedAt: '2026-12-20T10:00:00.000Z',
    });

    const policy = await app.inject({
      method: 'GET',
      url: '/api/v1/remote/devices/device-android-1/policy',
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(policy.statusCode).toBe(200);
    expect(policy.json().data.autonomousMode).toBeTypeOf('boolean');

    await app.close();
  }, 15000);

  it('rejects requests without authentication', async () => {
    const app = await buildServer({ mailer });
    const adminToken = await bootstrapAdminToken(app);
    const device = await enrollDevice(app, adminToken, 'android', 'device-android-2');
    await exchangeCredential(app, device.credentialId, device.secret);

    // No auth header at all
    const snapshot = await app.inject({
      method: 'GET',
      url: '/api/v1/remote/devices/device-android-2/snapshot',
    });
    expect(snapshot.statusCode).toBe(401);

    const analytics = await app.inject({
      method: 'GET',
      url: '/api/v1/remote/devices/device-android-2/analytics',
    });
    expect(analytics.statusCode).toBe(401);

    const policy = await app.inject({
      method: 'GET',
      url: '/api/v1/remote/devices/device-android-2/policy',
    });
    expect(policy.statusCode).toBe(401);

    const setPolicy = await app.inject({
      method: 'POST',
      url: '/api/v1/remote/devices/device-android-2/policy',
      payload: { autonomousMode: true },
    });
    expect(setPolicy.statusCode).toBe(401);

    const telemetry = await reportTelemetry(
      app,
      '',
      'device-android-2',
      telemetryPayload(),
    );
    expect(telemetry.statusCode).toBe(401);

    await app.close();
  }, 15000);

  it('enforces device ownership: client cannot access another device', async () => {
    const app = await buildServer({ mailer });
    const adminToken = await bootstrapAdminToken(app);

    // Enroll two devices under the same admin
    const deviceA = await enrollDevice(app, adminToken, 'android', 'device-owner-a');
    const deviceB = await enrollDevice(app, adminToken, 'ios', 'device-owner-b');

    // Client A gets its own token
    const issuedA = await exchangeCredential(app, deviceA.credentialId, deviceA.secret);

    // Client A tries to access device B's snapshot (deviceId mismatch -> 403)
    const snapshotB = await app.inject({
      method: 'GET',
      url: '/api/v1/remote/devices/device-owner-b/snapshot',
      headers: { authorization: `Bearer ${issuedA.accessToken}` },
    });
    expect(snapshotB.statusCode).toBe(403);

    // Client A tries to report telemetry for device B (deviceId mismatch -> 403)
    const telemetryB = await reportTelemetry(
      app,
      issuedA.accessToken,
      'device-owner-b',
      telemetryPayload(),
    );
    expect(telemetryB.statusCode).toBe(403);

    // Client A tries to set device B's policy (deviceId mismatch -> 403)
    const setPolicyB = await app.inject({
      method: 'POST',
      url: '/api/v1/remote/devices/device-owner-b/policy',
      headers: { authorization: `Bearer ${issuedA.accessToken}` },
      payload: { autonomousMode: true },
    });
    expect(setPolicyB.statusCode).toBe(403);

    // Client A can report and read its own device only.
    const telemetryA = await reportTelemetry(
      app,
      issuedA.accessToken,
      'device-owner-a',
      telemetryPayload(),
    );
    expect(telemetryA.statusCode).toBe(200);
    const snapshotA = await app.inject({
      method: 'GET',
      url: '/api/v1/remote/devices/device-owner-a/snapshot',
      headers: { authorization: `Bearer ${issuedA.accessToken}` },
    });
    expect(snapshotA.statusCode).toBe(200);

    // Device B has no report of its own even though device A reported.
    const issuedB = await exchangeCredential(app, deviceB.credentialId, deviceB.secret);
    const snapshotBOwn = await app.inject({
      method: 'GET',
      url: '/api/v1/remote/devices/device-owner-b/snapshot',
      headers: { authorization: `Bearer ${issuedB.accessToken}` },
    });
    expect(snapshotBOwn.statusCode).toBe(404);

    await app.close();
  }, 15000);

  it('policy POST by an administrator reaches ResilienceRuntime and changes mode', async () => {
    const app = await buildServer({ mailer });
    const adminToken = await bootstrapAdminToken(app);
    const device = await enrollDevice(app, adminToken, 'android', 'device-policy-1');
    const issued = await exchangeCredential(app, device.credentialId, device.secret);
    const accessToken = issued.accessToken;

    // Get initial policy (should be safe mode by default)
    const initial = await app.inject({
      method: 'GET',
      url: '/api/v1/remote/devices/device-policy-1/policy',
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(initial.statusCode).toBe(200);

    // Enable autonomous mode: an admin session with runtime.execute writes it.
    const enable = await app.inject({
      method: 'POST',
      url: '/api/v1/remote/devices/device-policy-1/policy',
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { autonomousMode: true },
    });
    expect(enable.statusCode).toBe(200);
    expect(enable.json().data.autonomousMode).toBe(true);

    // Disable autonomous mode
    const disable = await app.inject({
      method: 'POST',
      url: '/api/v1/remote/devices/device-policy-1/policy',
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { autonomousMode: false },
    });
    expect(disable.statusCode).toBe(200);
    expect(disable.json().data.autonomousMode).toBe(false);

    await app.close();
  }, 15000);

  it('rejects a device-token policy write and leaves the runtime mode unchanged', async () => {
    const app = await buildServer({ mailer });
    const adminToken = await bootstrapAdminToken(app);
    const device = await enrollDevice(app, adminToken, 'android', 'device-policy-ro');
    const issued = await exchangeCredential(app, device.credentialId, device.secret);

    const write = await app.inject({
      method: 'POST',
      url: '/api/v1/remote/devices/device-policy-ro/policy',
      headers: { authorization: `Bearer ${issued.accessToken}` },
      payload: { autonomousMode: true },
    });
    expect(write.statusCode).toBe(403);

    // Read-only device access still works, and the mode was not flipped.
    const read = await app.inject({
      method: 'GET',
      url: '/api/v1/remote/devices/device-policy-ro/policy',
      headers: { authorization: `Bearer ${issued.accessToken}` },
    });
    expect(read.statusCode).toBe(200);
    expect(read.json().data.autonomousMode).toBe(false);

    await app.close();
  }, 15000);

  it('revoked device credential stops working immediately, before its access token expires', async () => {
    const app = await buildServer({ mailer });
    const adminToken = await bootstrapAdminToken(app);
    const device = await enrollDevice(app, adminToken, 'android', 'device-revoked-1');
    const issued = await exchangeCredential(app, device.credentialId, device.secret);

    const report = await reportTelemetry(
      app,
      issued.accessToken,
      'device-revoked-1',
      telemetryPayload(),
    );
    expect(report.statusCode).toBe(200);
    const before = await app.inject({
      method: 'GET',
      url: '/api/v1/remote/devices/device-revoked-1/snapshot',
      headers: { authorization: `Bearer ${issued.accessToken}` },
    });
    expect(before.statusCode).toBe(200);

    const revoke = await app.inject({
      method: 'POST',
      url: `/api/v1/auth/remote/devices/${device.credentialId}/revoke`,
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(revoke.statusCode).toBe(200);
    expect(revoke.json().data.revoked).toBe(true);

    const after = await app.inject({
      method: 'GET',
      url: '/api/v1/remote/devices/device-revoked-1/snapshot',
      headers: { authorization: `Bearer ${issued.accessToken}` },
    });
    expect(after.statusCode).toBe(401);
    const reportAfter = await reportTelemetry(
      app,
      issued.accessToken,
      'device-revoked-1',
      telemetryPayload(),
    );
    expect(reportAfter.statusCode).toBe(401);

    await app.close();
  }, 15000);

  it('rejects non-remote_client tokens', async () => {
    const app = await buildServer({ mailer });
    const adminToken = await bootstrapAdminToken(app);
    await enrollDevice(app, adminToken, 'android', 'device-non-rc');

    // Create a regular user token (not remote_client)
    const login = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: 'regular@example.com', name: 'Regular', password: 'Production12345' },
    });
    expect(login.statusCode).toBe(201);
    const message = mailer.last('email_verification', 'regular@example.com');
    expect(message).toBeDefined();
    await app.inject({
      method: 'POST',
      url: '/api/v1/auth/email-verification/confirm',
      payload: { token: message!.token },
    });
    const regularLogin = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'regular@example.com', password: 'Production12345' },
    });
    expect(regularLogin.statusCode).toBe(200);
    const regularToken = regularLogin.json().data.accessToken;

    const snapshot = await app.inject({
      method: 'GET',
      url: '/api/v1/remote/devices/device-non-rc/snapshot',
      headers: { authorization: `Bearer ${regularToken}` },
    });
    expect(snapshot.statusCode).toBe(403);

    const telemetry = await reportTelemetry(
      app,
      regularToken,
      'device-non-rc',
      telemetryPayload(),
    );
    expect(telemetry.statusCode).toBe(403);

    await app.close();
  }, 15000);

  it('returns data for the enrolled device (deviceId matches token sub)', async () => {
    const app = await buildServer({ mailer });
    const adminToken = await bootstrapAdminToken(app);
    const device = await enrollDevice(app, adminToken, 'android', 'device-matched-1');
    const issued = await exchangeCredential(app, device.credentialId, device.secret);

    const report = await reportTelemetry(
      app,
      issued.accessToken,
      'device-matched-1',
      telemetryPayload({ connection: 'online', availabilityPercent: 100, packetLossPercent: 0 }),
    );
    expect(report.statusCode).toBe(200);
    const snapshot = await app.inject({
      method: 'GET',
      url: '/api/v1/remote/devices/device-matched-1/snapshot',
      headers: { authorization: `Bearer ${issued.accessToken}` },
    });
    // Same deviceId as token sub -> 200
    expect(snapshot.statusCode).toBe(200);

    await app.close();
  }, 15000);

  it('keeps each device report separate, replaces the latest, and validates measurements', async () => {
    const app = await buildServer({ mailer });
    const adminToken = await bootstrapAdminToken(app);
    const deviceA = await enrollDevice(app, adminToken, 'android', 'device-latest-a');
    const deviceB = await enrollDevice(app, adminToken, 'linux', 'device-latest-b');
    const tokenA = (await exchangeCredential(app, deviceA.credentialId, deviceA.secret)).accessToken;
    const tokenB = (await exchangeCredential(app, deviceB.credentialId, deviceB.secret)).accessToken;

    expect(
      (
        await reportTelemetry(
          app,
          tokenA,
          'device-latest-a',
          telemetryPayload({ connection: 'online', availabilityPercent: 100, packetLossPercent: 0 }),
        )
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await reportTelemetry(
          app,
          tokenB,
          'device-latest-b',
          telemetryPayload({
            connection: 'offline',
            interfaceCount: 0,
            defaultRouteAvailable: false,
            dnsReachable: false,
            sampleCount: 0,
            availabilityPercent: 0,
            medianLatencyMs: null,
            packetLossPercent: 0,
            capturedAt: '2026-12-20T09:00:00.000Z',
          }),
        )
      ).statusCode,
    ).toBe(200);

    const snapshotA = await app.inject({
      method: 'GET',
      url: '/api/v1/remote/devices/device-latest-a/snapshot',
      headers: { authorization: `Bearer ${tokenA}` },
    });
    expect(snapshotA.json().data).toMatchObject({ connection: 'online', interfaceCount: 3 });
    const analyticsB = await app.inject({
      method: 'GET',
      url: '/api/v1/remote/devices/device-latest-b/analytics',
      headers: { authorization: `Bearer ${tokenB}` },
    });
    expect(analyticsB.json().data).toMatchObject({
      sampleCount: 0,
      availabilityPercent: 0,
      medianLatencyMs: null,
      packetLossPercent: 0,
    });

    // A later report from device A replaces its previous latest measurements.
    const updated = await reportTelemetry(
      app,
      tokenA,
      'device-latest-a',
      telemetryPayload({
        connection: 'degraded',
        interfaceCount: 1,
        defaultRouteAvailable: false,
        dnsReachable: true,
        sampleCount: 7,
        availabilityPercent: 50,
        medianLatencyMs: 12.25,
        packetLossPercent: 50,
        capturedAt: '2026-12-20T11:30:00.000Z',
      }),
    );
    expect(updated.statusCode).toBe(200);
    const latestAnalyticsA = await app.inject({
      method: 'GET',
      url: '/api/v1/remote/devices/device-latest-a/analytics',
      headers: { authorization: `Bearer ${tokenA}` },
    });
    expect(latestAnalyticsA.json().data).toMatchObject({
      sampleCount: 7,
      availabilityPercent: 50,
      medianLatencyMs: 12.25,
      packetLossPercent: 50,
      capturedAt: '2026-12-20T11:30:00.000Z',
    });
    const latestSnapshotA = await app.inject({
      method: 'GET',
      url: '/api/v1/remote/devices/device-latest-a/snapshot',
      headers: { authorization: `Bearer ${tokenA}` },
    });
    expect(latestSnapshotA.json().data).toMatchObject({
      connection: 'degraded',
      interfaceCount: 1,
      defaultRouteAvailable: false,
      dnsReachable: true,
    });

    // Device B's stored report is untouched by A's update.
    const snapshotB = await app.inject({
      method: 'GET',
      url: '/api/v1/remote/devices/device-latest-b/snapshot',
      headers: { authorization: `Bearer ${tokenB}` },
    });
    expect(snapshotB.json().data).toMatchObject({ connection: 'offline', interfaceCount: 0 });

    // Inconsistent, out-of-range, unknown and malformed reports are rejected.
    const invalid = [
      telemetryPayload({ availabilityPercent: 70, packetLossPercent: 20 }),
      telemetryPayload({ sampleCount: 0, availabilityPercent: 10, packetLossPercent: 0 }),
      telemetryPayload({ availabilityPercent: 120, packetLossPercent: 0 }),
      telemetryPayload({ medianLatencyMs: -1, availabilityPercent: 100, packetLossPercent: 0 }),
      telemetryPayload({ connection: 'unknown' }),
      telemetryPayload({ sampleCount: 1.5 }),
      telemetryPayload({ capturedAt: 'not-a-date' }),
      telemetryPayload({ deviceId: 'device-latest-b' }),
      {},
    ];
    for (const payload of invalid) {
      const response = await reportTelemetry(app, tokenA, 'device-latest-a', payload);
      expect(response.statusCode).toBe(400);
    }

    await app.close();
  }, 15000);
});
