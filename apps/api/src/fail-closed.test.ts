import { describe, expect, it } from 'vitest';
import { resolveEmailSender } from './identity/mailer.js';
import { resolveIdentityRepositories } from './identity/resolve.js';

describe('production fails closed', () => {
  for (const env of ['production', 'staging']) {
    it(`${env}: refuses the in-memory identity store without DATABASE_URL`, () => {
      expect(() => resolveIdentityRepositories({ NODE_ENV: env })).toThrow(
        /DATABASE_URL is required/,
      );
    });
    it(`${env}: without a relay every send fails closed instead of pretending to deliver`, async () => {
      const sender = resolveEmailSender({ NODE_ENV: env });
      expect(sender.mode).toBe('unavailable');
      await expect(
        sender.send({ to: 'a@b.co', kind: 'email_verification', subject: 's', text: 't', token: 't' }),
      ).rejects.toThrow(/refusing to report this message as delivered/);
      expect(() =>
        resolveEmailSender({ NODE_ENV: env, IRP_EMAIL_WEBHOOK_URL: 'http://relay.local' }),
      ).toThrow(/https/);
    });
  }
  it('non-production uses explicitly labelled development stores and warns', () => {
    const warnings: string[] = [];
    const repos = resolveIdentityRepositories({ NODE_ENV: 'development' }, (m) => warnings.push(m));
    expect(repos.kind).toBe('development-memory');
    expect(warnings.join('')).toMatch(/NON-DURABLE/);
    expect(resolveEmailSender({ NODE_ENV: 'development' }).mode).toBe('development-capture');
  });
});
