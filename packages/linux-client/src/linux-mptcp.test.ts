import { describe, expect, it } from 'vitest';
import {
  LinuxMptcpObservationProvider,
  type LinuxMptcpCommandRunner,
} from './linux-mptcp.js';

const context = { correlationId: 'mptcp-test' } as never;

const sysctls: Record<string, string> = {
  enabled: '1',
  path_manager: 'kernel',
  scheduler: 'default',
  available_path_managers: 'kernel userspace',
  available_schedulers: 'default',
};

const runner = (
  endpoints = [{ id: 1, addr: '192.0.2.20', dev: 'wlan0', flags: ['subflow'] }],
  limits = [{ subflows: 4, add_addr_accepted: 4 }],
): LinuxMptcpCommandRunner => ({
  run: async (_binary, args) => ({
    stdout: JSON.stringify(args.includes('endpoint') ? endpoints : limits),
    stderr: '',
    exitCode: 0,
  }),
});

describe('LinuxMptcpObservationProvider', () => {
  it('reports kernel readiness, path manager, endpoints and limits without mutation', async () => {
    const provider = new LinuxMptcpObservationProvider({
      platform: 'linux',
      sysctlReader: async (name) => {
        const value = sysctls[name];
        if (value === undefined) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
        return value;
      },
      commandRunner: runner(),
    });

    const status = await provider.status();
    expect(status).toMatchObject({
      supported: true,
      enabled: true,
      pathManager: 'kernel',
      scheduler: 'default',
      availablePathManagers: ['kernel', 'userspace'],
      endpoints: [{ id: 1, address: '192.0.2.20', interfaceName: 'wlan0', flags: ['subflow'] }],
      endpointDiscoveryAvailable: true,
      subflowsLimit: 4,
      addAddressLimit: 4,
      errors: [],
    });

    const collected = await provider.collect(context);
    expect(collected.providerId).toBe('linux-mptcp');
    expect(collected.observations.map((item) => item.metric)).toContain('mptcp_kernel_available');
    expect(collected.observations.find((item) => item.metric === 'mptcp_endpoint_count')?.value).toBe(1);
  });

  it('distinguishes supported-but-disabled MPTCP from an unsupported kernel', async () => {
    const provider = new LinuxMptcpObservationProvider({
      platform: 'linux',
      sysctlReader: async (name) => {
        if (name === 'enabled') return '0';
        if (name === 'path_manager') return 'kernel';
        throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      },
      commandRunner: runner([], [{ subflows: 2, add_addr_accepted: 2 }]),
    });

    const status = await provider.status();
    expect(status.supported).toBe(true);
    expect(status.enabled).toBe(false);
    const enabledObservation = (await provider.collect(context)).observations.find(
      (item) => item.metric === 'mptcp_enabled',
    );
    expect(enabledObservation).toMatchObject({ value: 0, status: 'degraded' });
  });

  it('reports an unsupported kernel without executing iproute2 commands', async () => {
    let commands = 0;
    const provider = new LinuxMptcpObservationProvider({
      platform: 'linux',
      sysctlReader: async () => {
        throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      },
      commandRunner: {
        run: async () => {
          commands += 1;
          return { stdout: '', stderr: '', exitCode: 1 };
        },
      },
    });

    const status = await provider.status();
    expect(status.supported).toBe(false);
    expect(status.enabled).toBeNull();
    expect(status.endpointDiscoveryAvailable).toBe(false);
    expect(commands).toBe(0);
  });

  it('does not run host commands on non-Linux platforms', async () => {
    let commands = 0;
    const provider = new LinuxMptcpObservationProvider({
      platform: 'darwin',
      commandRunner: {
        run: async () => {
          commands += 1;
          return { stdout: '[]', stderr: '', exitCode: 0 };
        },
      },
      sysctlReader: async () => '1',
    });

    const result = await provider.collect(context);
    expect(result.observations).toEqual([]);
    expect(result.errors).toContain('MPTCP host observation is available only on Linux');
    expect(commands).toBe(0);
  });


  it('contains command-runner exceptions and reports them as diagnostics', async () => {
    const provider = new LinuxMptcpObservationProvider({
      platform: 'linux',
      sysctlReader: async (name) => {
        if (name === 'enabled') return '1';
        if (name === 'path_manager') return 'kernel';
        throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      },
      commandRunner: {
        run: async () => {
          throw new Error('iproute2 execution timed out');
        },
      },
    });

    const status = await provider.status();
    expect(status.supported).toBe(true);
    expect(status.errors).toEqual(
      expect.arrayContaining([
        expect.stringContaining('ip mptcp endpoint show: iproute2 execution timed out'),
        expect.stringContaining('ip mptcp limits show: iproute2 execution timed out'),
      ]),
    );
  });

  it('reports iproute2 failures as diagnostics instead of claiming endpoints are empty', async () => {
    const provider = new LinuxMptcpObservationProvider({
      platform: 'linux',
      sysctlReader: async (name) => {
        if (name === 'enabled') return '1';
        if (name === 'path_manager') return 'kernel';
        throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      },
      commandRunner: {
        run: async (_binary, args) => ({
          stdout: '',
          stderr: args.includes('endpoint') ? 'Object not found' : 'not supported',
          exitCode: 2,
        }),
      },
    });

    const status = await provider.status();
    expect(status.endpointDiscoveryAvailable).toBe(false);
    expect(status.endpoints).toEqual([]);
    expect(status.errors).toEqual(
      expect.arrayContaining([
        expect.stringContaining('ip mptcp endpoint show: Object not found'),
        expect.stringContaining('ip mptcp limits show: not supported'),
      ]),
    );
  });
});
