#!/usr/bin/env node
// Publisher-side signing and feed assembly for the community gateway feed.
// See docs/operations/linux-gateway-enrollment.md ("Publishing a gateway feed").
// Run after `pnpm build`: this imports the built @irp/gateway-registry.
import { readFileSync, writeFileSync } from 'node:fs';
import {
  buildGatewayFeedDocument,
  gatewaySignedOfferCore,
  revokeGatewayOfferConsent,
  signGatewayOffer,
} from '../packages/gateway-registry/dist/index.js';

const USAGE = `usage:
  gateway-offer.mjs sign <publisher.pem> <keyId> <offer.json> [--expires-in <duration>] [--artifact-id <id>] [--version <v>] [--out <file>]
  gateway-offer.mjs feed <signed-offer.json> [...] [--out <file>]
  gateway-offer.mjs revoke <publisher.pem> <keyId> <signed-offer.json> [--out <file>]

duration: number with optional unit ms|s|m|h|d (e.g. 30d, 720h, 3600s); default unit is ms.
sign:     signs an offer core (JSON) into a feed-ready signed offer.
feed:     assembles schemaVersion-1 feed JSON from signed offers (digest-checked).
revoke:   re-signs an offer with enabled:false (signed owner-consent withdrawal).`;

function usage(message) {
  console.error(message ? `error: ${message}\n\n${USAGE}` : USAGE);
  process.exit(2);
}

function readJson(path, what) {
  let raw;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    usage(`${what} file is not readable: ${path}`);
  }
  try {
    return JSON.parse(raw);
  } catch {
    usage(`${what} file is not valid JSON: ${path}`);
  }
}

function readKeyFile(path) {
  try {
    return readFileSync(path);
  } catch {
    usage(`publisher key file is not readable: ${path}`);
  }
}

function parseDuration(value) {
  const match = /^(\d+)(ms|s|m|h|d)?$/.exec(value);
  if (!match) usage(`invalid duration '${value}' (expected e.g. 30d, 720h, 3600s)`);
  const amount = Number(match[1]);
  const unitMs = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2] ?? 'ms'];
  return amount * unitMs;
}

function parseFlags(args, allowed) {
  const flags = {};
  const positionals = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
      if (!allowed.includes(name)) usage(`unknown flag '${arg}'`);
      let value;
      if (eq !== -1) {
        value = arg.slice(eq + 1);
      } else {
        value = args[i + 1];
        if (value === undefined || value.startsWith('--')) usage(`flag '${arg}' needs a value`);
        i += 1;
      }
      flags[name] = value;
    } else {
      positionals.push(arg);
    }
  }
  return { flags, positionals };
}

function output(json, outFile) {
  const text = `${JSON.stringify(json, null, 2)}\n`;
  if (outFile === undefined) {
    process.stdout.write(text);
    return;
  }
  writeFileSync(outFile, text, 'utf8');
}

function dispatch(command, rest) {
  if (command === 'sign') {
    const { flags, positionals } = parseFlags(rest, ['expires-in', 'artifact-id', 'version', 'out']);
    const [keyFile, keyId, offerFile] = positionals;
    if (!keyFile || !keyId || !offerFile || positionals.length !== 3)
      usage('sign needs a key, keyId and offer file');
    const privateKey = readKeyFile(keyFile);
    const signed = signGatewayOffer(readJson(offerFile, 'offer'), { keyId, privateKey }, {
      ...(flags['expires-in'] !== undefined
        ? { expiresAt: new Date(Date.now() + parseDuration(flags['expires-in'])).toISOString() }
        : {}),
      ...(flags['artifact-id'] !== undefined ? { artifactId: flags['artifact-id'] } : {}),
      ...(flags['version'] !== undefined ? { version: flags['version'] } : {}),
    });
    output(signed, flags['out']);
    const core = gatewaySignedOfferCore(signed);
    console.error(
      [
        `signed offer for gateway '${core.gatewayId}' under key '${keyId}'`,
        `artifact digest: ${signed.artifactAttestation.payload.digestSha256}`,
        `attestation window: ${signed.identityAttestation.payload.issuedAt} .. ${signed.identityAttestation.payload.expiresAt}`,
        'clients reject attestations older than 31 days: re-sign and republish the feed before then',
        'pin the publisher key on clients (IRP_GATEWAY_FEED_TRUSTED_KEYS) or in a trust bundle',
      ].join('\n'),
    );
  } else if (command === 'feed') {
    const { flags, positionals } = parseFlags(rest, ['out']);
    if (positionals.length === 0) usage('feed needs at least one signed offer file');
    const offers = positionals.map((file) => readJson(file, 'signed offer'));
    const document = buildGatewayFeedDocument(offers);
    output(document, flags['out']);
    console.error(`wrote feed with ${document.offers.length} signed offer(s)`);
  } else if (command === 'revoke') {
    const { flags, positionals } = parseFlags(rest, ['out']);
    const [keyFile, keyId, offerFile] = positionals;
    if (!keyFile || !keyId || !offerFile || positionals.length !== 3)
      usage('revoke needs a key, keyId and signed offer file');
    const privateKey = readKeyFile(keyFile);
    const revoked = revokeGatewayOfferConsent(readJson(offerFile, 'signed offer'), {
      keyId,
      privateKey,
    });
    output(revoked, flags['out']);
    console.error(
      [
        `offer for gateway '${revoked.gatewayId}' re-signed with enabled:false (owner consent withdrawn)`,
        'publish it in place of the previous offer: clients mark the enrolled entry consent-withdrawn on the next refresh',
        'to delist outright, remove the offer from the feed and revoke the publisher key in the trust bundle',
      ].join('\n'),
    );
  } else {
    usage(command ? `unknown command '${command}'` : undefined);
  }
}

const [command, ...rest] = process.argv.slice(2);
try {
  dispatch(command, rest);
} catch (error) {
  console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(2);
}