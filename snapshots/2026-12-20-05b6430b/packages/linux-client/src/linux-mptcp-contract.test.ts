import { describe, expect, it } from 'vitest';
import { KernelRuntime } from '@irp/kernel';
import { createMptcpContract } from './linux-mptcp-contract.js';
import { LinuxMptcpManager } from './linux-mptcp-management.js';

function buildContract() {
  const commands: string[] = [];
  const manager = new LinuxMptcpManager({
    commandRunner: async (_binary, args) => {
      const key = args.join(' ');
      commands.push(key);
      if (key === '-j mptcp endpoint show') {
        return { stdout: '[]', stderr: '', exitCode: 0 };
      }
      if (key === '-j mptcp subflow show') {
        return { stdout: '[]', stderr: '', exitCode: 0 };
      }
      if (key === '-x mptcpd') return { stdout: '', stderr: '', exitCode: 1 };
      return { stdout: '', stderr: '', exitCode: 0 };
    },
    sysctlReader: async (name) => {
      if (name === 'enabled') return '1';
      if (name === 'path_manager') return 'kernel';
      if (name === 'scheduler') return 'default';
      throw new Error('ENOENT');
    },
    sysctlWriter: async () => undefined,
  });
  const { contract } = createMptcpContract({ manager });
  const kernel = new KernelRuntime();
  kernel.registerContract(contract);
  return { kernel, commands };
}

describe('mptcp kernel contract', () => {
  it('requires the network.mptcp capability for mutations', async () => {
    const { kernel, commands } = buildContract();
    await expect(
      kernel.execute(
        'mptcp',
        'mptcpAddEndpoint',
        { address: '10.0.0.2' },
        { principal: { id: 'untrusted', capabilities: [] } },
      ),
    ).rejects.toThrow(/network\.mptcp|Missing capability/i);
    expect(commands.some((command) => command.startsWith('mptcp endpoint add'))).toBe(false);
  });

  it('exposes mutations with a pre-mutation snapshot to an authorized principal', async () => {
    const { kernel } = buildContract();
    const result = await kernel.execute<{ address: string }, { ok: boolean; snapshot: unknown }>(
      'mptcp',
      'mptcpAddEndpoint',
      { address: '10.0.0.2' },
      { principal: { id: 'operator', capabilities: ['network.mptcp'] } },
    );
    expect(result.ok).toBe(true);
    expect(result.snapshot).toEqual({ endpoints: [], subflows: [], sysctls: expect.any(Object) });
  });

  it('rejects malformed restore snapshots without touching the host', async () => {
    const { kernel } = buildContract();
    await expect(
      kernel.execute(
        'mptcp',
        'mptcpRestoreSnapshot',
        { endpoints: [] },
        { principal: { id: 'operator', capabilities: ['network.mptcp'] } },
      ),
    ).rejects.toThrow(/full MPTCP mutation snapshot/);
  });
});
