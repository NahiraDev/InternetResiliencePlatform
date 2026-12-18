/**
 * MPTCP contract for the {@link KernelRuntime}.
 *
 * Registers MPTCP management operations under the `mptcp` namespace, invoked
 * through `kernel.execute('mptcp', '<operation>', input)`. All operations
 * require the `network.mptcp` capability, enforced by the kernel's
 * {@link CapabilityAuthorizer} before dispatch.
 *
 * This is the concrete data-plane contract for MPTCP management. It owns no
 * policy, safety, or transaction authority — it is the `apply` step behind the
 * canonical {@link PrivilegedMutationBoundary}.
 */

import { createContract, type KernelContract } from '@irp/kernel';
import {
  LinuxMptcpManager,
  type LinuxMptcpEndpointConfig,
  type LinuxMptcpSubflowConfig,
  type LinuxMptcpSysctl,
  // type MptcpMutationResult, // Unused
  type MptcpMutationSnapshot,
} from './linux-mptcp-management.js';

export interface MptcpContractOptions {
  readonly manager: LinuxMptcpManager;
}

export function createMptcpContract(
  options: MptcpContractOptions,
): { contract: KernelContract; manager: LinuxMptcpManager } {
  const { manager } = options;

  const contract = createContract({
    namespace: 'mptcp',
    version: '1.0.0',
    operations: {
      mptcpProbeOwnership: {
        capability: 'network.mptcp',
        execute: async () => {
          const ownership = await manager.probeOwnership();
          return ownership;
        },
      },
      mptcpClaimOwnership: {
        capability: 'network.mptcp',
        execute: async () => {
          manager.claimOwnership();
          return { claimed: true };
        },
      },
      mptcpReleaseOwnership: {
        capability: 'network.mptcp',
        execute: async () => {
          manager.releaseOwnership();
          return { released: true };
        },
      },
      mptcpAddEndpoint: {
        capability: 'network.mptcp',
        execute: async (input: unknown) => {
          const config = input as LinuxMptcpEndpointConfig;
          const result = await manager.addEndpoint(config);
          if (!result.ok) throw new Error(result.error ?? 'add endpoint failed');
          return { ok: true, snapshot: result.snapshot };
        },
      },
      mptcpRemoveEndpoint: {
        capability: 'network.mptcp',
        execute: async (input: unknown) => {
          const { address } = input as { address: string };
          const result = await manager.removeEndpoint(address);
          if (!result.ok) throw new Error(result.error ?? 'remove endpoint failed');
          return { ok: true, snapshot: result.snapshot };
        },
      },
      mptcpAddSubflow: {
        capability: 'network.mptcp',
        execute: async (input: unknown) => {
          const config = input as LinuxMptcpSubflowConfig;
          const result = await manager.addSubflow(config);
          if (!result.ok) throw new Error(result.error ?? 'add subflow failed');
          return { ok: true, snapshot: result.snapshot };
        },
      },
      mptcpRemoveSubflow: {
        capability: 'network.mptcp',
        execute: async (input: unknown) => {
          const { address, port } = input as { address: string; port: number };
          const result = await manager.removeSubflow(address, port);
          if (!result.ok) throw new Error(result.error ?? 'remove subflow failed');
          return { ok: true, snapshot: result.snapshot };
        },
      },
      mptcpSetSysctl: {
        capability: 'network.mptcp',
        execute: async (input: unknown) => {
          const config = input as LinuxMptcpSysctl;
          const result = await manager.setSysctl(config);
          if (!result.ok) throw new Error(result.error ?? 'set sysctl failed');
          return { ok: true, snapshot: result.snapshot };
        },
      },
      mptcpDiscoverEndpoints: {
        capability: 'network.mptcp',
        execute: async () => {
          const endpoints = await manager.discoverEndpoints();
          return { endpoints };
        },
      },
      mptcpDiscoverSubflows: {
        capability: 'network.mptcp',
        execute: async () => {
          const subflows = await manager.discoverSubflows();
          return { subflows };
        },
      },
      mptcpRestoreSnapshot: {
        capability: 'network.mptcp',
        execute: async (input: unknown) => {
          const snapshot = input as MptcpMutationSnapshot;
          if (
            typeof snapshot !== 'object' ||
            snapshot === null ||
            !Array.isArray(snapshot.endpoints) ||
            !Array.isArray(snapshot.subflows) ||
            typeof snapshot.sysctls !== 'object' ||
            snapshot.sysctls === null
          ) {
            throw new Error('restore requires a full MPTCP mutation snapshot');
          }
          const result = await manager.restoreSnapshot(snapshot);
          if (!result.verified) {
            throw new Error(
              `MPTCP rollback verification failed: ${result.errors.join('; ') || 'state did not match snapshot'}`,
            );
          }
          return { restored: true, verified: result.verified };
        },
      },
    },
  });

  return { contract, manager };
}
