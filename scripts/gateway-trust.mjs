#!/usr/bin/env node
// Offline key generation and signing for the gateway publisher trust bundle.
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { canonicalSecurityPayload } from '../packages/gateway-registry/dist/index.js';

const [command, ...args] = process.argv.slice(2);
const publicDer = (key) => key.export({ type: 'spki', format: 'der' }).toString('base64');

if (command === 'keygen' && args.length === 1) {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  // 'wx' never overwrites an existing private key.
  writeFileSync(args[0], privateKey.export({ type: 'pkcs8', format: 'pem' }), {
    mode: 0o600,
    flag: 'wx',
  });
  console.log(publicDer(publicKey));
} else if (command === 'sign' && args.length === 3) {
  const [keyFile, rootKeyId, payloadFile] = args;
  const privateKey = createPrivateKey(readFileSync(keyFile));
  createPublicKey(privateKey);
  const payload = JSON.parse(readFileSync(payloadFile, 'utf8'));
  const signature = sign(
    null,
    Buffer.from(canonicalSecurityPayload(payload)),
    privateKey,
  ).toString('base64');
  console.log(JSON.stringify({ schemaVersion: 1, payload, rootKeyId, signature }, null, 2));
} else {
  console.error('usage: gateway-trust.mjs keygen <private.pem> | sign <root.pem> <rootKeyId> <payload.json>');
  process.exit(2);
}
