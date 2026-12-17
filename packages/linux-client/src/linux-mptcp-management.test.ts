import { describe, expect, it } from 'vitest';
import {
  LinuxMptcpManager,
  type LinuxMptcpEndpointConfig,
  type LinuxMptcpSubflowConfig,
  type LinuxMptcpSysctl,
} from './linux-mptcp-management.js';

type CommandResult = {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
};

function buildManager(options: {
  commandResults?: Record<string, CommandResult>;
  sysctlResults?: Record<string, string>;
}) {
  const commandResults = options.commandResults ?? {};
  const sysctlResults = options.sysctlResults ?? {};
  const runner = async (
    _binary: string,
    args: readonly string[],
    _options: { timeoutMs: number },
  ): Promise<CommandResult> => {
    const key = args.join(' ');
    return commandResults[key] ?? { stdout: '', stderr: 'command not found', exitCode: 1 };
  };
  const sysctlReader = async (name: string): Promise<string> => {
    if (name in sysctlResults) return sysctlResults[name]!;
    throw new Error(`ENOENT: no such file or directory, open '${name}'`);
  };
  const manager = new LinuxMptcpManager({ commandRunner: runner, sysctlReader });
  return { manager, commandResults, sysctlResults };
}

describe('LinuxMptcpManager', () => {
  it('reports MPTCP unsupported when sysctl is missing', async () => {
    const { manager } = buildManager({
      commandResults: {},
      sysctlResults: {},
    });
    const ownership = await manager.probeOwnership();
    expect(ownership.irpOwned).toBe(false);
    expect(ownership.blocker).toContain('MPTCP kernel support is not available');
  });

  it('detects MPTCP as supported when enabled sysctl exists', async () => {
    const { manager } = buildManager({
      commandResults: {},
      sysctlResults: { enabled: '1', path_manager: 'kernel' },
    });
    const ownership = await manager.probeOwnership();
    expect(ownership.blocker).toBeUndefined();
  });

  it('claims and releases ownership', async () => {
    const manager = new LinuxMptcpManager({
      sysctlReader: async (name) => {
        if (name === 'enabled') return '1';
        if (name === 'path_manager') return 'kernel';
        throw new Error('ENOENT');
      },
    });
    const ownership = await manager.probeOwnership();
    expect(ownership.blocker).toBeUndefined();
    manager.claimOwnership();
    manager.releaseOwnership();
  });

  it('addEndpoint validates the address is an IP literal', async () => {
    const manager = new LinuxMptcpManager({
      sysctlReader: async (name) => {
        if (name === 'enabled') return '1';
        if (name === 'path_manager') return 'kernel';
        throw new Error('ENOENT');
      },
    });
    const result = await manager.addEndpoint({
      address: 'not-an-ip',
    } as unknown as LinuxMptcpEndpointConfig);
    expect(result.ok).toBe(false);
    expect(result.error).toContain('IP literal');
  });

  it('addEndpoint fails when MPTCP is not supported', async () => {
    const manager = new LinuxMptcpManager({
      sysctlReader: async () => {
        throw new Error('ENOENT');
      },
    });
    const result = await manager.addEndpoint({
      address: '10.0.0.1',
    } as unknown as LinuxMptcpEndpointConfig);
    expect(result.ok).toBe(false);
    expect(result.error).toContain('MPTCP kernel support is not available');
  });

  it('removeEndpoint fails when MPTCP is not supported', async () => {
    const manager = new LinuxMptcpManager({
      sysctlReader: async () => {
        throw new Error('ENOENT');
      },
    });
    const result = await manager.removeEndpoint('10.0.0.1');
    expect(result.ok).toBe(false);
    expect(result.error).toContain('MPTCP kernel support is not available');
  });

  it('addSubflow validates the address is an IP literal', async () => {
    const manager = new LinuxMptcpManager({
      sysctlReader: async (name) => {
        if (name === 'enabled') return '1';
        if (name === 'path_manager') return 'kernel';
        throw new Error('ENOENT');
      },
    });
    const result = await manager.addSubflow({
      address: 'not-an-ip',
      port: 51820,
    } as unknown as LinuxMptcpSubflowConfig);
    expect(result.ok).toBe(false);
    expect(result.error).toContain('IP literal');
  });

  it('removeSubflow fails when MPTCP is not supported', async () => {
    const manager = new LinuxMptcpManager({
      sysctlReader: async () => {
        throw new Error('ENOENT');
      },
    });
    const result = await manager.removeSubflow('10.0.0.1', 51820);
    expect(result.ok).toBe(false);
    expect(result.error).toContain('MPTCP kernel support is not available');
  });

  it('setSysctl fails when MPTCP is not supported', async () => {
    const manager = new LinuxMptcpManager({
      sysctlReader: async () => {
        throw new Error('ENOENT');
      },
    });
    const result = await manager.setSysctl({
      name: 'enabled',
      value: 1,
    } as unknown as LinuxMptcpSysctl);
    expect(result.ok).toBe(false);
    expect(result.error).toContain('MPTCP kernel support is not available');
  });

  it('discovers endpoints from command output', async () => {
    const { manager } = buildManager({
      commandResults: {
        '-j mptcp endpoint show': {
          stdout: JSON.stringify([
            { addr: '10.0.0.1', dev: 'eth0', flags: ['active'] },
          ]),
          stderr: '',
          exitCode: 0,
        },
      },
      sysctlResults: { enabled: '1' },
    });
    const endpoints = await manager.discoverEndpoints();
    expect(endpoints.length).toBe(1);
    const first = endpoints[0];
    expect(first).toBeDefined();
    expect(first!.address).toBe('10.0.0.1');
    expect(first!.interfaceName).toBe('eth0');
  });

  it('discovers subflows from command output', async () => {
    const { manager } = buildManager({
      commandResults: {
        '-j mptcp subflow show': {
          stdout: JSON.stringify([
            { addr: '10.0.0.1', port: 51820, dev: 'eth0' },
          ]),
          stderr: '',
          exitCode: 0,
        },
      },
      sysctlResults: { enabled: '1' },
    });
    const subflows = await manager.discoverSubflows();
    expect(subflows.length).toBe(1);
    const first = subflows[0];
    expect(first).toBeDefined();
    expect(first!.address).toBe('10.0.0.1');
    expect(first!.port).toBe(51820);
  });

  it('observationProvider collects MPTCP state', async () => {
    const manager = new LinuxMptcpManager({
      sysctlReader: async (name) => {
        if (name === 'enabled') return '1';
        if (name === 'path_manager') return 'kernel';
        throw new Error('ENOENT');
      },
    });
    const result = await manager.observationProvider.collect({
      correlationId: 'test',
      source: 'test',
    } as never);
    expect(result.providerId).toBe('linux-mptcp-management');
    expect(result.observations.length).toBeGreaterThan(0);
    expect(result.collectedAt).toBeDefined();
  });
});
