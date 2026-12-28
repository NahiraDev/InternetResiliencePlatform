export type EmailKind = 'email_verification' | 'password_reset';
export interface EmailMessage {
  to: string;
  kind: EmailKind;
  subject: string;
  text: string;
  /** One-time secret, also embedded in `text`. Carried separately so a relay can template its own link. */
  token: string;
}
export interface EmailSender {
  /**
   * `webhook` really hands the message to an external relay; `development-capture` delivers nothing;
   * `unavailable` means no relay is configured and every send fails closed.
   */
  readonly mode: 'webhook' | 'development-capture' | 'unavailable';
  /** Must throw if the message was not accepted for delivery. There is no silent-success path. */
  send(message: EmailMessage): Promise<void>;
}

/** Development/test only: records messages in memory and delivers nothing. Never allowed in production. */
export class CapturingEmailSender implements EmailSender {
  readonly mode = 'development-capture' as const;
  readonly outbox: EmailMessage[] = [];
  async send(message: EmailMessage): Promise<void> {
    this.outbox.push(message);
  }
  last(kind: EmailKind, to: string): EmailMessage | undefined {
    return [...this.outbox].reverse().find((m) => m.kind === kind && m.to === to);
  }
}

/** POSTs the message as JSON to a transactional-email relay you operate; any non-2xx response is a failure. */
export class WebhookEmailSender implements EmailSender {
  readonly mode = 'webhook' as const;
  constructor(
    private readonly url: string,
    private readonly bearer?: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly timeoutMs = 8_000,
  ) {}
  async send(message: EmailMessage): Promise<void> {
    const res = await this.fetchImpl(this.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(this.bearer ? { authorization: `Bearer ${this.bearer}` } : {}),
      },
      body: JSON.stringify(message),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) throw new Error(`Email relay rejected the message (HTTP ${res.status}).`);
  }
}

/**
 * Production/staging without a relay: the deployment still runs, but no email can be delivered.
 *
 * Issue #412 requires authentication to fail closed without real email infrastructure, and that property is
 * preserved: every `send()` throws, so verification and password-reset tokens are never claimed as
 * delivered, the account stays `pending` with no privileges, and the audit trail records
 * `email.delivery_failed`. What changes is that a missing relay no longer makes the whole API refuse to
 * start — an external email provider is an optional integration, not a runtime dependency.
 */
export class UnavailableEmailSender implements EmailSender {
  readonly mode = 'unavailable' as const;
  async send(): Promise<void> {
    throw new Error(
      'No email relay is configured (IRP_EMAIL_WEBHOOK_URL is unset): refusing to report this message as delivered.',
    );
  }
}

const isProduction = (env: NodeJS.ProcessEnv) =>
  ['production', 'staging'].includes((env.NODE_ENV ?? '').toLowerCase());

/**
 * Resolves the sender for this environment. Production/staging without a relay gets `UnavailableEmailSender`
 * (fail closed per message) instead of refusing to boot; a configured relay must still be https.
 */
export const resolveEmailSender = (env: NodeJS.ProcessEnv = process.env): EmailSender => {
  const url = env.IRP_EMAIL_WEBHOOK_URL;
  if (url) {
    if (isProduction(env) && !url.startsWith('https://'))
      throw new Error('IRP_EMAIL_WEBHOOK_URL must use https:// in production or staging.');
    return new WebhookEmailSender(url, env.IRP_EMAIL_WEBHOOK_TOKEN);
  }
  if (isProduction(env)) return new UnavailableEmailSender();
  return new CapturingEmailSender();
};

/**
 * Verification and reset emails must carry a clickable link to the real site. Production/staging without a
 * valid https IRP_PUBLIC_BASE_URL refuses to start instead of mailing token-only messages (issue #412).
 */
export const resolvePublicBaseUrl = (env: NodeJS.ProcessEnv = process.env): string | undefined => {
  const raw = env.IRP_PUBLIC_BASE_URL?.trim();
  if (!isProduction(env)) return raw || undefined;
  if (!raw)
    throw new Error('IRP_PUBLIC_BASE_URL is required for production or staging: emails need a real link target.');
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('IRP_PUBLIC_BASE_URL must be an absolute https:// URL in production or staging.');
  }
  if (parsed.protocol !== 'https:' || parsed.search || parsed.hash)
    throw new Error('IRP_PUBLIC_BASE_URL must be an absolute https:// URL in production or staging.');
  return raw;
};
