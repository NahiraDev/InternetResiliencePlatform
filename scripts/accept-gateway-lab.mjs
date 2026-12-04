// Package acceptance helper (test only). Runs the gateway egress lab that ships inside the
// installed irp-daemon package: a disposable peer network namespace holding the WireGuard gateway
// and the external destination, plus two uplinks in THIS machine's namespace (the disposable
// acceptance container). The client private key is not known here: only its public key is, and
// the daemon receives the private key through systemd, exactly as an operator would provision it.
//
//   node accept-gateway-lab.mjs --public-key <44 chars> --credential-ref <name> --out <file.json>
//
// Writes the lab description to --out once ready, runs until SIGTERM, then tears everything down.
import { writeFileSync } from 'node:fs';

const arg = (name) => {
  const at = process.argv.indexOf(name);
  return at > 0 ? process.argv[at + 1] : undefined;
};
const publicKey = arg('--public-key');
const credentialRef = arg('--credential-ref') ?? 'irp-wireguard-key';
const out = arg('--out');
const root = process.env.IRP_PACKAGE_ROOT ?? '/usr/lib/irp/daemon';
if (!publicKey || !out) {
  console.error('usage: accept-gateway-lab.mjs --public-key <key> [--credential-ref <name>] --out <file>');
  process.exit(2);
}

const lab = await import(`${root}/node_modules/@irp/linux-client/dist/gateway-egress-lab.js`);
const support = await lab.detectGatewayEgressLabSupport();
if (!support.supported) {
  console.error(`gateway lab unsupported here: ${support.reasons.join('; ')}`);
  process.exit(3);
}

const instance = await lab.createGatewayEgressLab({ dualUplink: true, clientPublicKey: publicKey, credentialRef });
let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  await instance.teardown().catch((error) => console.error(`teardown: ${error}`));
  process.exit(0);
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);

await instance.startDestinationListener();
writeFileSync(
  out,
  JSON.stringify({
    environment: instance.environment,
    tunnelInterface: instance.tunnelInterface,
    peerTunnelInterface: instance.peerTunnelInterface,
    destination: instance.destination,
    destinationPort: instance.destinationPort,
    clientTunnelAddress: instance.clientTunnelAddress,
    peerNamespacePid: instance.peerNamespacePid,
    uplinks: instance.uplinks,
    endpoint: instance.environment.IRP_WIREGUARD_ENDPOINT_HOST,
  }),
);
console.log('lab ready');
setInterval(() => {}, 1 << 30);
