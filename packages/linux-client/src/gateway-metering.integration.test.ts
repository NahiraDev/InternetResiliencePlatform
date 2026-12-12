/**
 * Real Linux metering and quota enforcement over a real WireGuard tunnel (network namespaces).
 *
 * The production pieces drive a real tunnel: the canonical gateway selection plane with capacity
 * evidence and entitlement read from real host files, byte counters read from the kernel's own
 * interface statistics, and the durable file ledger. Quota is then exhausted for real and the
 * kernel is inspected: the interface, the route and the ledger must agree that the allocation ended.
 *
 * What this is not: a real provider or a real external destination. The "provider" evidence and
 * the entitlement are files this test writes; the peer is a lab namespace on this host.
 *
 * Needs CAP_NET_ADMIN and CAP_SYS_ADMIN (or `unshare -Urn`). Without them it is skipped with the
 * exact reason; it is never reported as a pass.
 */
import { describe, expect, it } from 'vitest';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLinuxNetworkControlPlane } from './linux-network-control-plane.js';
import { createLinuxGatewaySelectionPlane, GATEWAY_USAGE_FILE } from './linux-gateway-selection.js';
import { createLinuxWireGuardIntegrationFromEnvironment } from './linux-wireguard.js';
import { createGatewayEgressLab, detectGatewayEgressLabSupport } from './gateway-egress-lab.js';
import { FileGatewayUsageLedger } from './gateway-usage-ledger.js';
import { createLinuxInterfaceCounterReader } from './linux-interface-counters.js';

const SCOPE = 'bandwidth.mbps.40';

describe('gateway metering and quota enforcement over a real WireGuard tunnel', () => {
  it(
    'meters real interface bytes and releases the tunnel when the entitlement is used up',
    async (ctx) => {
      const support = await detectGatewayEgressLabSupport();
      if (!support.supported) {
        ctx.skip();
        console.warn(`[gateway metering] skipped: ${support.reasons.join('; ')}. Run under \`unshare -Urn\` or as root.`);
        return;
      }
      const lab = await createGatewayEgressLab();
      const directory = await mkdtemp(join(tmpdir(), 'irp-gateway-metering-'));
      const stateDirectory = join(directory, 'state');
      const evidenceFile = join(directory, 'capacity.json');
      const entitlementFile = join(directory, 'entitlement.json');
      const writeSecure = async (file: string, value: unknown) => {
        await writeFile(file, JSON.stringify(value), { mode: 0o600 });
        await chmod(file, 0o600);
      };
      try {
        await lab.startDestinationListener();
        const integration = createLinuxWireGuardIntegrationFromEnvironment(lab.environment, {
          credentialsDirectory: lab.credentialsDirectory,
        });
        const plane = createLinuxNetworkControlPlane({
          enableLiveRouteMutation: true,
          stateDirectory,
          registerStarlink: false,
        });
        await plane.connectivity.discoverResources();
        const source = plane.connectivity
          .getAvailableSources()
          .find((candidate) => candidate.interfaceName === lab.underlayInterface);
        expect(source).toBeDefined();
        const gatewayId = source!.sourceId;

        const now = Date.now();
        await writeSecure(evidenceFile, {
          schemaVersion: 1,
          gateways: {
            [gatewayId]: {
              region: 'lab',
              throughputClassMbps: 40,
              quotaBytes: 1024 ** 3,
              termsRef: 'lab-terms',
              trustScore: 0.9,
              failureDomain: 'lab',
              entitlementScope: SCOPE,
              evidenceRef: 'lab-evidence',
              evidenceSource: 'operator-authorized',
              validatedAt: new Date(now - 1_000).toISOString(),
              expiresAt: new Date(now + 3_600_000).toISOString(),
            },
          },
        });
        const entitlement = (over: Record<string, unknown> = {}) => ({
          schemaVersion: 1,
          gateways: {
            [gatewayId]: {
              entitlementId: 'ent-lab',
              tenantId: 'tenant-lab',
              planId: 'plan-lab',
              scope: SCOPE,
              quotaBytes: 100_000_000,
              usedBytes: 0,
              expiresAt: new Date(now + 3_600_000).toISOString(),
              renewal: { autoRenew: false },
              status: 'active',
              ...over,
            },
          },
        });
        await writeSecure(entitlementFile, entitlement());

        const gatewaySelection = createLinuxGatewaySelectionPlane(plane.connectivity, {
          tunnel: integration!,
          trustedSourceIds: [gatewayId],
          destination: { kind: 'ip', value: lab.destination, family: 'ipv4', port: lab.destinationPort },
          routing: plane.routing,
          stateDirectory,
          capacityEvidenceFile: evidenceFile,
          entitlementFile,
        })!;
        expect(gatewaySelection).toBeDefined();

        await gatewaySelection.synchronize();
        const receipt = await gatewaySelection.apply(gatewayId);
        expect(receipt.egressVerified).toBe(true);
        expect(await lab.routeGet(lab.destination)).toContain(`dev ${lab.tunnelInterface}`);
        await gatewaySelection.commit(gatewayId);

        // The runtime's periodic cycle re-proves the gateway and accounts the real bytes.
        await gatewaySelection.apply(gatewayId);
        const ledger = new FileGatewayUsageLedger(join(stateDirectory, GATEWAY_USAGE_FILE));
        const [allocation] = Object.values(ledger.read().allocations);
        expect(allocation).toMatchObject({ gatewayId, entitlementId: 'ent-lab', interfaceName: lab.tunnelInterface });
        const metered = allocation!.bytesIn + allocation!.bytesOut;
        // The WireGuard handshake and the destination check crossed the tunnel.
        expect(metered).toBeGreaterThan(0);
        // Independent kernel truth: the interface's cumulative counters are at least what was charged.
        const kernel = await createLinuxInterfaceCounterReader().read(lab.tunnelInterface);
        expect(kernel.bytesIn + kernel.bytesOut).toBeGreaterThanOrEqual(metered);
        expect((await gatewaySelection.status()).usage).toMatchObject({ metering: true });

        // The issuer's entitlement is now fully consumed: quota equals what was measured.
        await writeSecure(entitlementFile, entitlement({ quotaBytes: metered, usedBytes: 0 }));
        await expect(gatewaySelection.apply(gatewayId)).rejects.toThrow(/was released: capacity ended \(entitlement-exhausted\)/);

        // Kernel truth: the tunnel interface and the route are gone.
        expect(await lab.routeGet(lab.destination)).not.toContain(lab.tunnelInterface);
        expect(await lab.clientWireguard(['dump']).catch(() => '')).not.toContain(lab.tunnelInterface);
        expect(await gatewaySelection.verifyRollback(gatewayId)).toBe(true);
        const status = await gatewaySelection.status();
        expect(status.lastEnforcement).toMatchObject({ code: 'entitlement-exhausted', released: true, tunnelRemoved: true });
        expect(status.committedGatewayId).toBeUndefined();

        // The allocation ended and its measured bytes stay charged (final sample included).
        const after = ledger.read();
        expect(after.allocations).toEqual({});
        expect(after.closedBytes['ent-lab']).toBeGreaterThanOrEqual(metered);

        // Nothing re-establishes while the entitlement is used up, and nothing is built to find out.
        await expect(gatewaySelection.apply(gatewayId)).rejects.toThrow(/entitlement-exhausted/);
        expect(await lab.clientWireguard(['dump']).catch(() => '')).not.toContain(lab.tunnelInterface);
      } finally {
        await rm(directory, { recursive: true, force: true });
        await lab.teardown();
      }
    },
    120_000,
  );
});
