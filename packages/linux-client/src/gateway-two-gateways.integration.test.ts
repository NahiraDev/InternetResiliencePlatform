/**
 * Two enrolled gateways over real WireGuard tunnels, in network namespaces.
 *
 * Two independent gateway peer namespaces are built (distinct underlays, tunnel
 * interfaces, tunnel addresses and credentials), each serving the same external
 * destination from behind its own WireGuard peer. The production composition —
 * enrollment file, per-gateway WireGuard providers, canonical gateway selection
 * plane, Linux routing and destination probe — must:
 *
 * 1. enroll both gateways and select one;
 * 2. prove traffic exits through the selected gateway (the destination behind
 *    *that* peer observes the tunnel source address);
 * 3. when the selected gateway's owner stops serving (peer tunnel down, listener
 *    stopped), detect the failure and switch to the other gateway, again proving
 *    egress at the second peer — with the switch time measured and reported;
 * 4. refuse a gateway revoked from the enrollment file.
 *
 * This is namespace evidence with the kernel WireGuard module where available.
 * It is not physical-hardware evidence and no real Internet destination is used:
 * the "external destination" is a listener in the peer namespace that is only
 * reachable through the tunnel, which is exactly the property under test.
 *
 * ```sh
 * unshare -Urn pnpm --filter @irp/linux-client exec vitest run src/gateway-two-gateways.integration.test.ts
 * ```
 */

import { describe, expect, it } from 'vitest';
import { chmod, copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLinuxNetworkControlPlane } from './linux-network-control-plane.js';
import { createLinuxGatewaySelectionPlane } from './linux-gateway-selection.js';
import {
  createLinuxEnrolledGatewayIntegration,
  FileLinuxGatewayEnrollmentSource,
  readLinuxGatewayEnrollmentFile,
} from './linux-gateway-enrollment.js';
import {
  createGatewayEgressLab,
  detectGatewayEgressLabSupport,
  type GatewayEgressLab,
} from './gateway-egress-lab.js';

const DESTINATION = '198.51.100.10';
const DESTINATION_PORT = 18080;

const writeEnrollmentFile = async (path: string, entries: unknown[]): Promise<void> => {
  await writeFile(path, JSON.stringify({ schemaVersion: 1, gateways: entries }, null, 2));
};

describe('two enrolled gateways over real WireGuard tunnels', () => {
  it('selects a gateway, proves egress there, switches to the second on failure, and refuses a revoked gateway', async (ctx) => {
    const support = await detectGatewayEgressLabSupport();
    if (!support.supported) {
      // IRP_REQUIRE_NETNS_E2E=1 (required CI jobs) turns an incapable host into a
      // failure, never a silent skip — a green job must mean this test ran.
      if (process.env.IRP_REQUIRE_NETNS_E2E === '1')
        throw new Error(`two-gateway lab unavailable: ${support.reasons.join('; ')}`);
      ctx.skip();
      console.warn(
        `[two-gateway] skipped: ${support.reasons.join('; ')}. Run under ` +
          '`unshare -Urn` (or as root) to execute the real two-gateway verification.',
      );
      return;
    }

    const labFast = await createGatewayEgressLab();
    let labSlow: GatewayEgressLab | undefined;
    const stateDirectory = await mkdtemp(join(tmpdir(), 'irp-two-gateway-state-'));
    const credentialsDirectory = await mkdtemp(join(tmpdir(), 'irp-two-gateway-creds-'));
    const enrollmentPath = join(stateDirectory, 'gateways.json');
    try {
      labSlow = await createGatewayEgressLab({
        tunnelInterface: 'irpwg1',
        peerTunnelInterface: 'irpwgs1',
        underlayInterface: 'irpv2',
        peerUnderlayInterface: 'irpv3',
        clientUnderlayAddress: '10.202.0.1',
        peerUnderlayAddress: '10.202.0.2',
        clientTunnelAddress: '10.91.0.2',
        peerTunnelAddress: '10.91.0.1',
        destination: DESTINATION,
        destinationPort: DESTINATION_PORT,
        peerPort: 51821,
        credentialRef: 'irp-wireguard-peer-key-2',
      });
      await labFast.startDestinationListener();
      await labSlow.startDestinationListener();

      // One credential directory holding both gateway credentials (the systemd
      // credential-store shape the production providers read).
      await copyFile(
        join(labFast.credentialsDirectory, labFast.credentialRef),
        join(credentialsDirectory, labFast.credentialRef),
      );
      // The lab writes its client key under the fixed default credential name
      // even when a different credentialRef is configured for the environment.
      await copyFile(
        join(labSlow.credentialsDirectory, 'irp-wireguard-peer-key'),
        join(credentialsDirectory, labSlow.credentialRef),
      );
      // The credential store refuses group/world-accessible key files.
      await chmod(join(credentialsDirectory, labFast.credentialRef), 0o600);
      await chmod(join(credentialsDirectory, labSlow.credentialRef), 0o600);

      const plane = createLinuxNetworkControlPlane({
        enableLiveRouteMutation: true,
        stateDirectory,
        registerStarlink: false,
      });
      await plane.connectivity.discoverResources();
      const sourceFor = (lab: GatewayEgressLab) => {
        const source = plane.connectivity
          .getAvailableSources()
          .find((candidate) => candidate.interfaceName === lab.underlayInterface);
        if (!source) throw new Error(`no connectivity source for ${lab.underlayInterface}`);
        return source.sourceId;
      };
      const entryFor = (gatewayId: string, lab: GatewayEgressLab, credentialRef: string) => ({
        gatewayId,
        ownerId: `${gatewayId}-owner`,
        endpointHost: lab.peerUnderlayAddress,
        endpointPort: lab.peerPort,
        peerPublicKey: lab.peerPublicKey,
        credentialRef,
        interfaceName: lab.tunnelInterface,
        addressCidr: `${lab.clientTunnelAddress}/32`,
        allowedIPs: [lab.allowedDestinationCidr],
        underlaySourceId: sourceFor(lab),
        enabled: true,
        trusted: true,
      });

      await writeEnrollmentFile(enrollmentPath, [
        entryFor('gw-fast', labFast, labFast.credentialRef),
        entryFor('gw-slow', labSlow, labSlow.credentialRef),
      ]);
      const integration = createLinuxEnrolledGatewayIntegration(
        readLinuxGatewayEnrollmentFile(enrollmentPath),
        { credentialsDirectory },
        new FileLinuxGatewayEnrollmentSource(enrollmentPath),
      );
      const gatewaySelection = createLinuxGatewaySelectionPlane(plane.connectivity, {
        enrolled: integration,
        destination: { kind: 'ip', value: DESTINATION, family: 'ipv4', port: DESTINATION_PORT },
        destinationTransferBytes: 262144,
        routing: plane.routing,
        stateDirectory,
      });
      expect(gatewaySelection).toBeDefined();

      await gatewaySelection!.synchronize();
      const first = await gatewaySelection!.probeAndEvaluate();
      expect(first.selectedGatewayId).toBeDefined();
      const firstGatewayId = first.selectedGatewayId!;
      const firstLab = firstGatewayId === 'gw-fast' ? labFast : labSlow;
      const secondLab = firstGatewayId === 'gw-fast' ? labSlow : labFast;
      const secondGatewayId = firstGatewayId === 'gw-fast' ? 'gw-slow' : 'gw-fast';

      const receipt = await gatewaySelection!.apply(firstGatewayId);
      expect(receipt.egressVerified).toBe(true);
      // Measured throughput: the full bounded transfer echoed back through the tunnel.
      expect(receipt.throughputBps).toBeGreaterThan(0);
      console.log(`[two-gateway] throughput_bps=${receipt.throughputBps} via=${firstGatewayId}`);

      // Egress proof at the selected gateway's peer, and only there.
      expect(await labFast.observedPeerAddresses()).toContain(firstLab.clientTunnelAddress);
      expect(await secondLab.observedPeerAddresses()).not.toContain(firstLab.clientTunnelAddress);
      expect(await labFast.routeGet(DESTINATION)).toContain(`dev ${firstLab.tunnelInterface}`);

      // The selected gateway's owner stops serving: peer tunnel down, listener gone.
      const switchStartedAt = Date.now();
      await firstLab.peer(['ip', 'link', 'set', firstLab.peerTunnelInterface, 'down']);
      await firstLab.stopDestinationListener();

      const second = await gatewaySelection!.probeAndEvaluate();
      expect(second.selectedGatewayId).toBe(secondGatewayId);
      const receiptSecond = await gatewaySelection!.apply(secondGatewayId);
      const switchMs = Date.now() - switchStartedAt;
      console.log(
        `[two-gateway] switch_ms=${switchMs} from=${firstGatewayId} to=${secondGatewayId}`,
      );
      expect(receiptSecond.egressVerified).toBe(true);
      expect(receiptSecond.throughputBps).toBeGreaterThan(0);
      expect(switchMs).toBeLessThan(120_000);

      // Traffic now verifiably exits through the second gateway.
      expect(await secondLab.observedPeerAddresses()).toContain(secondLab.clientTunnelAddress);
      expect(await labFast.routeGet(DESTINATION)).toContain(`dev ${secondLab.tunnelInterface}`);
      const status = await gatewaySelection!.status();
      const active = status.gateways?.find((g) => g.gatewayId === secondGatewayId);
      expect(active).toMatchObject({ trust: 'trusted', lifecycle: 'active', connected: true });

      // Revoke the second gateway in the enrollment file: the plane must refuse it.
      await writeEnrollmentFile(enrollmentPath, [
        entryFor('gw-fast', labFast, labFast.credentialRef),
      ]);
      await gatewaySelection!.synchronize();
      const revoked = (await gatewaySelection!.status()).gateways?.find(
        (g) => g.gatewayId === secondGatewayId,
      );
      expect(revoked?.trust).toBe('revoked');
      await expect(gatewaySelection!.apply(secondGatewayId)).rejects.toThrow(
        /not active|not trusted/,
      );
    } finally {
      await rm(stateDirectory, { recursive: true, force: true });
      await rm(credentialsDirectory, { recursive: true, force: true });
      await labSlow?.teardown().catch(() => undefined);
      await labFast.teardown();
    }
  }, 300_000);
});
