import { describe, expect, it } from 'vitest';
import {
  createMptcpCommandRunner,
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
  sysctlWriter?: (name: string, value: string) => Promise<void>;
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
  const manager = new LinuxMptcpManager({
    commandRunner: runner,
    sysctlReader,
    ...(options.sysctlWriter ? { sysctlWriter: options.sysctlWriter } : {}),
  });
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
          stdout: JSON.stringify([{ addr: '10.0.0.1', dev: 'eth0', flags: ['active'] }]),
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
          stdout: JSON.stringify([{ addr: '10.0.0.1', port: 51820, dev: 'eth0' }]),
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

  it('reports NetworkManager as owner when endpoints have non-IRP metadata', async () => {
    const { manager } = buildManager({
      commandResults: {
        '-j mptcp endpoint show': {
          stdout: JSON.stringify([
            { addr: '10.0.0.1', dev: 'eth0', metadata: { source: 'NetworkManager' } },
          ]),
          stderr: '',
          exitCode: 0,
        },
      },
      sysctlResults: { enabled: '1', path_manager: 'kernel' },
    });
    const ownership = await manager.probeOwnership();
    expect(ownership.networkManagerOwned).toBe(true);
    expect(ownership.blocker).toContain('NetworkManager');
  });

  it('reports mptcpd as owner when pgrep finds the process', async () => {
    const { manager } = buildManager({
      commandResults: {
        '-x mptcpd': { stdout: '1234\n', stderr: '', exitCode: 0 },
      },
      sysctlResults: { enabled: '1', path_manager: 'kernel' },
    });
    const ownership = await manager.probeOwnership();
    expect(ownership.mptcpdOwned).toBe(true);
    expect(ownership.blocker).toContain('mptcpd');
  });

  it('reports mptcpd as owner when path_manager is userspace', async () => {
    const { manager } = buildManager({
      commandResults: {},
      sysctlResults: { enabled: '1', path_manager: 'userspace' },
    });
    const ownership = await manager.probeOwnership();
    expect(ownership.mptcpdOwned).toBe(true);
    expect(ownership.blocker).toContain('mptcpd');
  });

  it('refuses addEndpoint when another manager owns MPTCP', async () => {
    const { manager } = buildManager({
      commandResults: {
        '-x mptcpd': { stdout: '1234\n', stderr: '', exitCode: 0 },
      },
      sysctlResults: { enabled: '1', path_manager: 'kernel' },
    });
    const result = await manager.addEndpoint({
      address: '10.0.0.1',
    } as unknown as LinuxMptcpEndpointConfig);
    expect(result.ok).toBe(false);
    expect(result.error).toContain('owned by');
  });

  it('rejects disallowed sysctl names', async () => {
    const { manager } = buildManager({
      commandResults: {},
      sysctlResults: { enabled: '1', path_manager: 'kernel' },
    });
    manager.claimOwnership();
    const result = await manager.setSysctl({
      name: 'net.ipv4.tcp_congestion_control',
      value: 'bbr',
    } as unknown as LinuxMptcpSysctl);
    expect(result.ok).toBe(false);
    expect(result.error).toContain('not allowed');
  });

  it('restoreSnapshot verifies endpoints match the snapshot', async () => {
    const { manager } = buildManager({
      commandResults: {
        '-j mptcp endpoint show': {
          stdout: JSON.stringify([{ addr: '10.0.0.1', dev: 'eth0' }]),
          stderr: '',
          exitCode: 0,
        },
        '-j mptcp subflow show': {
          stdout: '[]',
          stderr: '',
          exitCode: 0,
        },
      },
      sysctlResults: { enabled: '1', path_manager: 'kernel', scheduler: 'default' },
      sysctlWriter: async () => {},
    });
    const snapshot = await manager.captureSnapshot();
    expect(snapshot.endpoints).toEqual(['10.0.0.1']);
    const result = await manager.restoreSnapshot(snapshot);
    expect(result.verified).toBe(true);
    expect(result.errors).toEqual([]);
  });

  it('restoreSnapshot reports failure when endpoint removal fails', async () => {
    const { manager } = buildManager({
      commandResults: {
        '-j mptcp endpoint show': {
          stdout: JSON.stringify([
            { addr: '10.0.0.1', dev: 'eth0' },
            { addr: '10.0.0.2', dev: 'eth1' },
          ]),
          stderr: '',
          exitCode: 0,
        },
        '-j mptcp subflow show': { stdout: '[]', stderr: '', exitCode: 0 },
        'mptcp endpoint del 10.0.0.2': {
          stdout: '',
          stderr: 'Device or resource busy',
          exitCode: 1,
        },
      },
      sysctlResults: { enabled: '1' },
      sysctlWriter: async () => {},
    });
    const snapshot = { endpoints: ['10.0.0.1'], subflows: [], sysctls: {} };
    const result = await manager.restoreSnapshot(snapshot);
    expect(result.verified).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
  });

  it('restoreSnapshot verifies sysctl values match the snapshot', async () => {
    const writes: Record<string, string> = {};
    const { manager } = buildManager({
      commandResults: {
        '-j mptcp endpoint show': { stdout: '[]', stderr: '', exitCode: 0 },
        '-j mptcp subflow show': { stdout: '[]', stderr: '', exitCode: 0 },
      },
      sysctlResults: {
        enabled: '1',
        path_manager: 'kernel',
        scheduler: 'default',
      },
      sysctlWriter: async (name, value) => {
        writes[name] = value;
      },
    });
    const snapshot = {
      endpoints: [],
      subflows: [],
      sysctls: { enabled: '1', path_manager: 'kernel', scheduler: 'default' },
    };
    const result = await manager.restoreSnapshot(snapshot);
    expect(result.verified).toBe(true);
    expect(writes.enabled).toBe('1\n');
    expect(writes.path_manager).toBe('kernel\n');
    expect(writes.scheduler).toBe('default\n');
  });

  it('subflow discovery unsupported is handled honestly in observations', async () => {
    const { manager } = buildManager({
      commandResults: {
        '-j mptcp endpoint show': { stdout: '[]', stderr: '', exitCode: 0 },
        '-j mptcp subflow show': {
          stdout: '',
          stderr: "Command 'subflow' is unknown",
          exitCode: 255,
        },
      },
      sysctlResults: { enabled: '1' },
    });
    const subflows = await manager.discoverSubflows();
    expect(subflows).toEqual([]);
    const result = await manager.observationProvider.collect({
      correlationId: 'test',
      source: 'test',
    } as never);
    const subflowObs = result.observations.find((o) => o.metric === 'mptcp_subflow_count');
    expect(subflowObs).toBeDefined();
    expect(subflowObs!.metadata as Record<string, unknown>).toMatchObject({
      discovery: 'unsupported',
    });
  });

  it('createMptcpCommandRunner returns bounded results', async () => {
    const runner = createMptcpCommandRunner();
    // This binary won't exist; should return an error result, not throw.
    const result = await runner('/nonexistent/ip', ['-j', 'mptcp', 'endpoint', 'show'], {
      timeoutMs: 1000,
    });
    expect(result.exitCode).not.toBe(0);
    expect(typeof result.stdout).toBe('string');
    expect(typeof result.stderr).toBe('string');
  });

  it('validates IP literals with node:net isIP', async () => {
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
});

describe('LinuxMptcpManager mutation safety', () => {
  it('captures the pre-mutation snapshot before changing endpoints', async () => {
    const commands: string[] = [];
    let endpointState = ['10.0.0.1'];
    const sysctls: Record<string, string> = {
      enabled: '1',
      path_manager: 'kernel',
      scheduler: 'default',
    };
    const manager = new LinuxMptcpManager({
      commandRunner: async (_binary, args) => {
        const key = args.join(' ');
        commands.push(key);
        if (key === '-j mptcp endpoint show') {
          return {
            stdout: JSON.stringify(endpointState.map((addr) => ({ addr }))),
            stderr: '',
            exitCode: 0,
          };
        }
        if (key === '-j mptcp subflow show') {
          return { stdout: '[]', stderr: '', exitCode: 0 };
        }
        if (key === '-x mptcpd') return { stdout: '', stderr: '', exitCode: 1 };
        if (key === 'mptcp endpoint add 10.0.0.2 dev eth1') {
          endpointState = [...endpointState, '10.0.0.2'];
          return { stdout: '', stderr: '', exitCode: 0 };
        }
        return { stdout: '', stderr: 'unexpected command', exitCode: 1 };
      },
      sysctlReader: async (name) => {
        if (name in sysctls) return sysctls[name]!;
        throw new Error('ENOENT');
      },
    });
    const result = await manager.addEndpoint({ address: '10.0.0.2', interfaceName: 'eth1' });
    expect(result.ok).toBe(true);
    expect(result.snapshot?.endpoints).toEqual(['10.0.0.1']);
    const mutationIndex = commands.indexOf('mptcp endpoint add 10.0.0.2 dev eth1');
    expect(mutationIndex).toBeGreaterThan(-1);
    // Both discovery reads of the snapshot precede the mutating command.
    const lastSnapshotRead = commands.lastIndexOf('-j mptcp subflow show');
    expect(lastSnapshotRead).toBeLessThan(mutationIndex);
  });

  it('captures the pre-mutation snapshot before changing sysctls', async () => {
    const writes: string[] = [];
    const sysctls: Record<string, string> = {
      enabled: '1',
      path_manager: 'kernel',
      scheduler: 'default',
    };
    const manager = new LinuxMptcpManager({
      commandRunner: async (_binary, args) => {
        const key = args.join(' ');
        if (key === '-j mptcp endpoint show') return { stdout: '[]', stderr: '', exitCode: 0 };
        if (key === '-j mptcp subflow show') return { stdout: '[]', stderr: '', exitCode: 0 };
        if (key === '-x mptcpd') return { stdout: '', stderr: '', exitCode: 1 };
        return { stdout: '', stderr: 'unexpected command', exitCode: 1 };
      },
      sysctlReader: async (name) => {
        if (name in sysctls) return sysctls[name]!;
        throw new Error('ENOENT');
      },
      sysctlWriter: async (name, value) => {
        writes.push(`${name}=${value.trim()}`);
        sysctls[name] = value.trim();
      },
    });
    const result = await manager.setSysctl({ name: 'scheduler', value: 'redundant' });
    expect(result.ok).toBe(true);
    expect(result.snapshot?.sysctls.scheduler).toBe('default');
    expect(writes).toEqual(['scheduler=redundant']);
  });

  it('refuses to mutate when the pre-mutation snapshot cannot be captured', async () => {
    const commands: string[] = [];
    const writes: string[] = [];
    const manager = new LinuxMptcpManager({
      commandRunner: async (_binary, args) => {
        const key = args.join(' ');
        commands.push(key);
        if (key === '-j mptcp endpoint show') {
          return { stdout: '', stderr: 'permission denied', exitCode: 1 };
        }
        if (key === '-x mptcpd') return { stdout: '', stderr: '', exitCode: 1 };
        return { stdout: '', stderr: '', exitCode: 0 };
      },
      sysctlReader: async (name) => {
        if (name === 'enabled') return '1';
        if (name === 'path_manager') return 'kernel';
        throw new Error('ENOENT');
      },
      sysctlWriter: async (name) => {
        writes.push(name);
      },
    });
    const endpointResult = await manager.addEndpoint({ address: '10.0.0.2' });
    expect(endpointResult.ok).toBe(false);
    expect(endpointResult.error).toContain('snapshot');
    const subflowResult = await manager.addSubflow({ address: '10.0.0.2', port: 443 });
    expect(subflowResult.ok).toBe(false);
    const sysctlResult = await manager.setSysctl({ name: 'scheduler', value: 'redundant' });
    expect(sysctlResult.ok).toBe(false);
    expect(commands.some((command) => command.startsWith('mptcp endpoint add'))).toBe(false);
    expect(commands.some((command) => command.startsWith('mptcp subflow add'))).toBe(false);
    expect(writes).toEqual([]);
  });

  it('refuses every MPTCP mutation when NetworkManager owns an endpoint and never touches NetworkManager', async () => {
    const calls: string[] = [];
    const manager = new LinuxMptcpManager({
      commandRunner: async (binary, args) => {
        calls.push(`${binary} ${args.join(' ')}`);
        const key = args.join(' ');
        if (key === '-j mptcp endpoint show') {
          return {
            stdout: JSON.stringify([
              { addr: '10.0.0.1', dev: 'eth0', metadata: { source: 'NetworkManager' } },
            ]),
            stderr: '',
            exitCode: 0,
          };
        }
        if (key === '-j mptcp subflow show') return { stdout: '[]', stderr: '', exitCode: 0 };
        if (key === '-x mptcpd') return { stdout: '', stderr: '', exitCode: 1 };
        return { stdout: '', stderr: 'unexpected command', exitCode: 1 };
      },
      sysctlReader: async (name) => {
        if (name === 'enabled') return '1';
        if (name === 'path_manager') return 'kernel';
        if (name === 'scheduler') return 'default';
        throw new Error('ENOENT');
      },
    });
    const ownership = await manager.probeOwnership();
    expect(ownership.networkManagerOwned).toBe(true);
    expect(ownership.mptcpdOwned).toBe(false);
    expect(ownership.blocker).toContain('NetworkManager');

    calls.length = 0;
    const results = [
      await manager.addEndpoint({ address: '10.0.0.2', interfaceName: 'eth1' }),
      await manager.removeEndpoint('10.0.0.1'),
      await manager.addSubflow({ address: '10.0.0.2', port: 443 }),
      await manager.removeSubflow('10.0.0.1', 443),
      await manager.setSysctl({ name: 'scheduler', value: 'redundant' }),
    ];
    for (const result of results) {
      expect(result.ok).toBe(false);
      expect(result.error).toContain('NetworkManager');
    }
    expect(calls.some((call) => /endpoint (add|del)|subflow (add|del)/.test(call))).toBe(false);
    expect(calls.some((call) => /\b(nmcli|systemctl|service)\b/.test(call))).toBe(false);
    expect(calls.every((call) => call.startsWith('ip -j mptcp') || call.startsWith('pgrep '))).toBe(
      true,
    );
  });

  it('rejects invalid subflow ports before touching the host', async () => {
    const commands: string[] = [];
    const manager = new LinuxMptcpManager({
      commandRunner: async (_binary, args) => {
        commands.push(args.join(' '));
        return { stdout: '', stderr: '', exitCode: 1 };
      },
      sysctlReader: async (name) =>
        name === 'enabled'
          ? '1'
          : name === 'path_manager'
            ? 'kernel'
            : Promise.reject(new Error('ENOENT')),
    });
    const result = await manager.addSubflow({ address: '10.0.0.2', port: 0 });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('port');
    expect(commands.some((c) => c.startsWith('mptcp subflow add'))).toBe(false);
  });
});
