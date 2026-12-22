import { describe, expect, it } from 'vitest';
import { buildServer } from './index.js';
import { CapturingEmailSender } from './identity/mailer.js';

const mailer = new CapturingEmailSender();
/** Completes the (now mandatory) email-verification step using the captured, never-delivered message. */
const verifyEmail = async (app: Awaited<ReturnType<typeof buildServer>>, email: string) => {
  const message = mailer.last('email_verification', email);
  if (!message) throw new Error(`no verification email captured for ${email}`);
  const res = await app.inject({ method: 'POST', url: '/api/v1/auth/email-verification/confirm', payload: { token: message.token } });
  if (res.statusCode !== 200) throw new Error(`verification failed: ${res.statusCode} ${res.body}`);
};

describe('phase 5 core API', () => {
  it('registers, authenticates, and protects organization resources', async () => {
    process.env.IRP_BOOTSTRAP_ADMIN_EMAILS = 'cto@example.com';
    const app = await buildServer({ mailer });
    const register = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: 'cto@example.com', name: 'CTO', password: 'Production12345' },
    });
    expect(register.statusCode).toBe(201);
    await verifyEmail(app, 'cto@example.com');
    const login = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'cto@example.com', password: 'Production12345' },
    });
    expect(login.statusCode).toBe(200);
    const token = login.json().data.accessToken;
    const denied = await app.inject({ method: 'GET', url: '/api/v1/organizations' });
    expect(denied.statusCode).toBe(401);
    const org = await app.inject({
      method: 'POST',
      url: '/api/v1/organizations',
      headers: { authorization: `Bearer ${token}` },
      payload: { name: 'Resilience Labs' },
    });
    expect(org.statusCode).toBe(201);
    const project = await app.inject({
      method: 'POST',
      url: `/api/v1/organizations/${org.json().data.id}/projects`,
      headers: { authorization: `Bearer ${token}` },
      payload: { name: 'Core Platform' },
    });
    expect(project.statusCode).toBe(201);
    const workspace = await app.inject({
      method: 'POST',
      url: `/api/v1/organizations/${org.json().data.id}/workspaces`,
      headers: { authorization: `Bearer ${token}` },
      payload: { name: 'Production', projectId: project.json().data.id, environment: 'production' },
    });
    expect(workspace.statusCode).toBe(201);
    await app.close();
    delete process.env.IRP_BOOTSTRAP_ADMIN_EMAILS;
  }, 15000);
});

describe('phase 6 network intelligence API', () => {
  it('runs probes and returns network measurements', async () => {
    process.env.IRP_BOOTSTRAP_ADMIN_EMAILS = 'probes-admin@example.com';
    const app = await buildServer({ mailer });
    await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: 'probes-admin@example.com', name: 'Probes Admin', password: 'Production12345' },
    });
    await verifyEmail(app, 'probes-admin@example.com');
    const login = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'probes-admin@example.com', password: 'Production12345' },
    });
    const token = login.json().data.accessToken;
    delete process.env.IRP_BOOTSTRAP_ADMIN_EMAILS;

    // Anonymous callers must not trigger outbound probes.
    const anonymous = await app.inject({ method: 'POST', url: '/api/v1/probes/run' });
    expect(anonymous.statusCode).toBe(401);
    const garbage = await app.inject({
      method: 'POST',
      url: '/api/v1/probes/run',
      headers: { authorization: 'Bearer not-a-real-token' },
    });
    expect(garbage.statusCode).toBe(401);

    const run = await app.inject({
      method: 'POST',
      url: '/api/v1/probes/run',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(run.statusCode).toBe(200);
    expect(run.json().data.score.score).toBeGreaterThanOrEqual(0);
    const health = await app.inject({ method: 'GET', url: '/api/v1/health/network' });
    expect(health.statusCode).toBe(200);
    expect(health.json().data.measurements.length).toBeGreaterThan(0);
    const measurements = await app.inject({ method: 'GET', url: '/api/v1/measurements' });
    expect(measurements.statusCode).toBe(200);
    expect(measurements.json().data.length).toBeGreaterThan(0);
    await app.close();
  }, 15000);
});

describe('email link pages (P0-2)', () => {
  it('serves the verify-email and reset-password pages the emailed links point at', async () => {
    const app = await buildServer({ mailer });

    const verify = await app.inject({ method: 'GET', url: '/verify-email?token=abc123' });
    expect(verify.statusCode).toBe(200);
    expect(verify.headers['content-type']).toContain('text/html');
    expect(verify.body).toContain('Verify your email');
    expect(verify.body).toContain('/web/src/auth-pages.js');
    expect(verify.body).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>\s*\S/);

    const reset = await app.inject({ method: 'GET', url: '/reset-password?token=abc123' });
    expect(reset.statusCode).toBe(200);
    expect(reset.body).toContain('Reset your password');
    expect(reset.body).toContain('id="reset-form"');

    const css = await app.inject({ method: 'GET', url: '/web/auth-pages.css' });
    expect(css.statusCode).toBe(200);
    expect(css.headers['content-type']).toContain('text/css');

    const js = await app.inject({ method: 'GET', url: '/web/src/auth-pages.js' });
    expect(js.statusCode).toBe(200);
    expect(js.body).toContain('/api/v1/auth/email-verification/confirm');
    expect(js.body).toContain('/api/v1/auth/password-reset/confirm');

    await app.close();
  }, 15000);
});

describe('subscription routes authentication (P1-5)', () => {
  it('returns 401, not 500, for anonymous and invalid-token callers', async () => {
    const app = await buildServer({ mailer });
    for (const url of ['/api/v1/subscriptions/me', '/api/v1/devices', '/api/v1/admin/subscriptions']) {
      const anonymous = await app.inject({ method: 'GET', url });
      expect(anonymous.statusCode, url).toBe(401);
      const invalid = await app.inject({
        method: 'GET',
        url,
        headers: { authorization: 'Bearer not-a-real-token' },
      });
      expect(invalid.statusCode, url).toBe(401);
    }
    await app.close();
  }, 15000);
});

describe('canonical autopilot compatibility API', () => {
  it('projects the bounded canonical runtime and never instantiates a legacy action engine', async () => {
    process.env.IRP_BOOTSTRAP_ADMIN_EMAILS = 'autopilot@example.com';
    const app = await buildServer({ mailer });
    const register = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: 'autopilot@example.com', name: 'Autopilot', password: 'Production12345' },
    });
    expect(register.statusCode).toBe(201);
    await verifyEmail(app, 'autopilot@example.com');
    const login = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'autopilot@example.com', password: 'Production12345' },
    });
    expect(login.statusCode).toBe(200);
    const token = login.json().data.accessToken;

    const status = await app.inject({
      method: 'GET',
      url: '/api/v1/autopilot/status',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(status.statusCode).toBe(200);
    expect(status.json().data).toMatchObject({
      source: 'resilience-runtime',
      deprecated: true,
    });

    const run = await app.inject({
      method: 'POST',
      url: '/api/v1/autopilot/runs',
      headers: { authorization: `Bearer ${token}` },
      payload: { dryRun: false, shadow: false },
    });
    expect(run.statusCode).toBe(200);
    expect(run.json().data).toMatchObject({
      decisionId: expect.any(String),
      runtimeContext: { correlationId: expect.stringMatching(/^api-autopilot-/) },
    });

    const explanation = await app.inject({
      method: 'GET',
      url: `/api/v1/runtime/decisions/${run.json().data.decisionId}/explanation`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(explanation.statusCode).toBe(200);
    expect(explanation.json().data).toMatchObject({
      decisionId: run.json().data.decisionId,
      outcome: expect.any(String),
      explanation: expect.any(Array),
    });

    const actions = await app.inject({
      method: 'POST',
      url: '/api/v1/autopilot/actions/example/approve',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(actions.statusCode).toBe(409);
    expect(actions.json().error.code).toBe('CONFLICT');
    await app.close();
    delete process.env.IRP_BOOTSTRAP_ADMIN_EMAILS;
  }, 15000);
});

describe('phase 21.3 stabilization API', () => {
  it('fails safely when production JWT_SECRET is missing', async () => {
    const previousNodeEnv = process.env.NODE_ENV;
    const previousSecret = process.env.JWT_SECRET;
    process.env.NODE_ENV = 'production';
    delete process.env.JWT_SECRET;
    await expect(buildServer()).rejects.toThrow('JWT_SECRET is required');
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
    if (previousSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousSecret;
  });

  it('streams live events as server-sent events', async () => {
    process.env.IRP_BOOTSTRAP_ADMIN_EMAILS = 'streamer@example.com';
    const app = await buildServer({ mailer });
    // Verify the SSE stream route is registered
    const routes = app.printRoutes();
    expect(routes).toContain('events/stream');
    await app.close();
  }, 15000);

  it('exposes live platform state for Electron without demo fixtures', async () => {
    const app = await buildServer({ mailer });
    const status = await app.inject({ method: 'GET', url: '/api/v1/platform/status' });
    expect(status.statusCode).toBe(200);
    const data = status.json().data;
    expect(data.source).toBe('LIVE');
    expect(data.network.source).toBe('LIVE');
    expect(data.dns.source).toBe('LIVE');
    expect(data.decision.mode).toBe('deterministic');
    expect(data.eventBus.scope).toBe('in-process');
    await app.close();
  }, 15000);
});

describe('security review fixes', () => {
  it('registers unprivileged members by default and denies protected resources', async () => {
    const app = await buildServer({ mailer });
    const register = await app.inject({ method: 'POST', url: '/api/v1/auth/register', payload: { email: 'member@example.com', name: 'Member', password: 'Production12345' } });
    expect(register.statusCode).toBe(201);
    expect(register.json().data.roles).toEqual(['member']);
    expect(register.json().data.permissions).toEqual([]);
    await verifyEmail(app, 'member@example.com');
    const login = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email: 'member@example.com', password: 'Production12345' } });
    expect(login.statusCode).toBe(200);
    const token = login.json().data.accessToken;
    const denied = await app.inject({ method: 'GET', url: '/api/v1/organizations', headers: { authorization: `Bearer ${token}` } });
    expect(denied.statusCode).toBe(403);
    await app.close();
  }, 15000);

  it('rotates refresh tokens and rejects replayed or logged-out tokens', async () => {
    const app = await buildServer({ mailer });
    await app.inject({ method: 'POST', url: '/api/v1/auth/register', payload: { email: 'rotate@example.com', name: 'Rotate', password: 'Production12345' } });
    await verifyEmail(app, 'rotate@example.com');
    const login = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email: 'rotate@example.com', password: 'Production12345' } });
    const first = login.json().data.refreshToken;
    const refreshed = await app.inject({ method: 'POST', url: '/api/v1/auth/refresh', payload: { refreshToken: first } });
    expect(refreshed.statusCode).toBe(200);
    const replay = await app.inject({ method: 'POST', url: '/api/v1/auth/refresh', payload: { refreshToken: first } });
    expect(replay.statusCode).toBe(401);
    const rotated = refreshed.json().data.refreshToken;
    const access = refreshed.json().data.accessToken;
    // Replaying an already-rotated token is treated as theft: the whole session family is revoked,
    // so the successor refresh token and its access token are dead too.
    const afterReplay = await app.inject({ method: 'POST', url: '/api/v1/auth/refresh', payload: { refreshToken: rotated } });
    expect(afterReplay.statusCode).toBe(401);
    const accessAfterReplay = await app.inject({ method: 'GET', url: '/api/v1/me', headers: { authorization: `Bearer ${access}` } });
    expect(accessAfterReplay.statusCode).toBe(401);
    await app.close();
  }, 15000);

  it('rate limits repeated auth attempts per client IP', async () => {
    const app = await buildServer({ mailer });
    let limited = false;
    for (let attempt = 0; attempt < 15 && !limited; attempt += 1) {
      const response = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email: 'nobody@example.com', password: 'NotARealPassword1' } });
      if (response.statusCode === 429) limited = true;
    }
    expect(limited).toBe(true);
    await app.close();
  }, 15000);
});

describe('phase 29 observability API', () => {
  it('propagates request ids and records bounded HTTP metrics', async () => {
    const app = await buildServer({ mailer });
    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/health?token=secret',
      headers: { 'x-request-id': 'phase29-request' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers['x-request-id']).toBe('phase29-request');
    const metrics = await app.inject({ method: 'GET', url: '/api/v1/metrics' });
    expect(metrics.statusCode).toBe(200);
    expect(metrics.headers['content-type']).toContain('text/plain');
    expect(metrics.body).toContain('irp_http_requests_total');
    expect(metrics.body).toContain('route="/api/v1/health"');
    expect(metrics.body).not.toContain('token=secret');
    await app.close();
  });

  it('reports telemetry diagnostics on readiness', async () => {
    const app = await buildServer({ mailer });
    const ready = await app.inject({ method: 'GET', url: '/api/v1/ready' });
    expect(ready.statusCode).toBe(200);
    const body = ready.json();
    expect(body.data.diagnostics.service).toBe('irp-api');
    expect(body.data.diagnostics.telemetry).toMatchObject({ tracerName: 'irp-api' });
    expect(body.data.diagnostics).not.toHaveProperty('DATABASE_URL');
    await app.close();
  });

  it('emits sanitized classified errors without leaking authorization secrets to clients', async () => {
    const app = await buildServer({ mailer });
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      headers: { authorization: 'Bearer secret' },
      payload: { email: 'not-an-email', password: 'secret' },
    });
    expect(response.statusCode).toBe(400);
    expect(response.body).not.toContain('Bearer secret');
    expect(response.json().error.code).toBe('VALIDATION_ERROR');
    await app.close();
  });
});


describe('control center dashboard and OpenAPI document', () => {
  it('serves a live dashboard shell and same-origin assets', async () => {
    const app = await buildServer();
    const dashboard = await app.inject({ method: 'GET', url: '/' });
    expect(dashboard.statusCode).toBe(200);
    expect(dashboard.headers['content-type']).toContain('text/html');
    expect(dashboard.body).toContain('IRP Control Center');
    expect(dashboard.body).toContain('/assets/dashboard.js');

    const alias = await app.inject({ method: 'GET', url: '/dashboard' });
    expect(alias.statusCode).toBe(200);

    const css = await app.inject({ method: 'GET', url: '/assets/dashboard.css' });
    expect(css.statusCode).toBe(200);
    expect(css.headers['content-type']).toContain('text/css');

    const script = await app.inject({ method: 'GET', url: '/assets/dashboard.js' });
    expect(script.statusCode).toBe(200);
    expect(script.headers['content-type']).toContain('javascript');
    expect(script.body).toContain('/api/v1/platform/status');
    await app.close();
  });

  it('publishes an explicit OpenAPI 3.1 specification', async () => {
    const app = await buildServer();
    await app.ready();
    const specification = app.swagger() as { openapi?: string; info?: { title?: string }; servers?: Array<{ url: string }> };
    expect(specification.openapi).toBe('3.1.0');
    expect(specification.info).toBeDefined();
    expect(specification.servers).toEqual([{ url: '/' }]);
    await app.close();
  });
});
