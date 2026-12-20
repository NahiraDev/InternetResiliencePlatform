import { X509Certificate } from 'node:crypto';

const certificateBlockPattern = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;

const invalidCertificateMessage =
  'DATABASE_CA_CERT must contain one or more valid X.509 CA certificates in PEM format.';

/**
 * Normalize dashboard-escaped PEM newlines and parse every certificate in the bundle.
 * node-postgres still performs the TLS trust and hostname checks at connection time.
 */
export function normalizeAndValidateCaCertificate(value) {
  const normalized = value.trim().replace(/\\n/g, '\n');
  const blocks = [...normalized.matchAll(certificateBlockPattern)].map(([block]) => block);
  const remainder = normalized.replace(certificateBlockPattern, '').trim();

  if (blocks.length === 0 || remainder.length > 0) {
    throw new Error(invalidCertificateMessage);
  }

  for (const block of blocks) {
    let certificate;
    try {
      certificate = new X509Certificate(block);
    } catch {
      throw new Error(invalidCertificateMessage);
    }

    if (!certificate.ca) {
      throw new Error('DATABASE_CA_CERT must contain CA certificates only.');
    }
  }

  return blocks.join('\n');
}
