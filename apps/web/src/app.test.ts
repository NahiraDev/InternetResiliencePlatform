/**
 * Web Control Center static asset tests.
 *
 * Verifies the IRP web app ships with well-formed HTML, CSS, and JS that
 * reference the correct design tokens and API endpoints. No mock data; these
 * tests only assert the production assets are present and consistent.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const WEB_DIR = fileURLToPath(new URL('..', import.meta.url));

describe('IRP Web Control Center', () => {
  it('ships an index.html', () => {
    const html = readFileSync(join(WEB_DIR, 'index.html'), 'utf8');
    expect(html).toContain('<title>IRP Super Admin Control Center</title>');
    expect(html).toContain('/web/style.css');
    expect(html).toContain('/web/src/app.js');
  });

  it('uses IRP design tokens in CSS', () => {
    const css = readFileSync(join(WEB_DIR, 'style.css'), 'utf8');
    expect(css).toContain('--bg: #0A0F1C');
    expect(css).toContain('--primary: #6AA9FF');
    expect(css).toContain('--ok: #4ADE9A');
    expect(css).toContain('--warn: #F5C26B');
    expect(css).toContain('--danger: #FF7A85');
  });

  it('ships the email-link pages the API emails point at', () => {
    const verify = readFileSync(join(WEB_DIR, 'verify-email.html'), 'utf8');
    const reset = readFileSync(join(WEB_DIR, 'reset-password.html'), 'utf8');
    const js = readFileSync(join(WEB_DIR, 'src/auth-pages.js'), 'utf8');

    expect(verify).toContain('/web/auth-pages.css');
    expect(verify).toContain('/web/src/auth-pages.js');
    expect(reset).toContain('/web/src/auth-pages.js');
    expect(reset).toContain('id="reset-form"');
    // One-time token handling plus both same-origin confirm endpoints.
    expect(js).toContain("params.get('token')");
    expect(js).toContain('/api/v1/auth/email-verification/confirm');
    expect(js).toContain('/api/v1/auth/password-reset/confirm');
  });

  it('connects to real API endpoints (no mock data)', () => {
    const js = readFileSync(join(WEB_DIR, 'src/app.js'), 'utf8');
    expect(js).toContain('/api/v1/platform/status');
    expect(js).toContain('/api/v1/auth/login');
    expect(js).toContain('/api/v1/auth/register');
    expect(js).toContain('/api/v1/capacity/provision');
    expect(js).toContain('/api/v1/capacity/sessions');
    expect(js).toContain('/api/v1/subscriptions/plans');
    expect(js).toContain('accessToken');
    // Must not contain actual mock data generation patterns
    expect(js).not.toMatch(/Math\.random\(\)/);
    expect(js).not.toMatch(/mockData|sampleData|demoData|fakeData/);
  });

  it('loads data when platform views are selected', () => {
    const js = readFileSync(join(WEB_DIR, 'src/app.js'), 'utf8');
    expect(js).toContain("if (name === 'system-map') renderTopology();");
    expect(js).toContain("if (name === 'components') renderComponents();");
    expect(js).toContain("if (name === 'capabilities') renderCapabilities();");
    expect(js).toContain("if (name === 'providers') renderProvidersView();");
    expect(js).toContain("if (name === 'devices') renderDevicesView();");
  });
});
