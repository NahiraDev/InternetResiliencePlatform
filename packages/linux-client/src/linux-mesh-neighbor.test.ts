import { describe, expect, it } from 'vitest';
import {
  LinuxMeshNeighborObserver,
  MeshEnrollmentRegistry,
  type MeshNeighborEnrollment,
} from './linux-mesh-neighbor.js';

type CommandResult = {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
};

function buildObserver(options: {
  commandResults?: Record<string, CommandResult>;
}): LinuxMeshNeighborObserver {
  const commandResults = options.commandResults ?? {};
  const runner = async (
    _binary: string,
    args: readonly string[],
    _options: { timeoutMs: number },
  ): Promise<CommandResult> => {
    const key = args.join(' ');
    return commandResults[key] ?? { stdout: '', stderr: 'command not found', exitCode: 1 };
  };
  return new LinuxMeshNeighborObserver({ commandRunner: runner });
}

describe('LinuxMeshNeighborObserver', () => {
  it('reports empty topology when no mesh interfaces exist', async () => {
    const observer = buildObserver({
      commandResults: {
        '-j -4 neigh show': {
          stdout: '[]',
          stderr: '',
          exitCode: 0,
        },
      },
    });
    const topology = await observer.observeTopology();
    expect(topology.neighbors).toEqual([]);
    expect(topology.errors).toEqual([]);
  });

  it('discovers neighbors from IPv4 neighbor cache', async () => {
    const observer = buildObserver({
      commandResults: {
        '-j -4 neigh show': {
          stdout: JSON.stringify([
            {
              dst: '10.0.0.2',
              lladdr: 'aa:bb:cc:dd:ee:ff',
              dev: 'mesh0',
              state: 'reachable',
            },
          ]),
          stderr: '',
          exitCode: 0,
        },
      },
    });
    const topology = await observer.observeTopology();
    expect(topology.neighbors.length).toBe(1);
    const n0 = topology.neighbors[0]!;
    expect(n0.nodeId).toBe('mesh-aa:bb:cc:dd:ee:ff');
    expect(n0.interfaceName).toBe('mesh0');
    expect(n0.neighborAddress).toBe('10.0.0.2');
  });

  it('filters out unreachable neighbor states', async () => {
    const observer = buildObserver({
      commandResults: {
        '-j -4 neigh show': {
          stdout: JSON.stringify([
            { dst: '10.0.0.2', lladdr: 'aa:bb:cc:dd:ee:ff', dev: 'mesh0', state: 'failed' },
            { dst: '10.0.0.3', lladdr: '11:22:33:44:55:66', dev: 'mesh1', state: 'reachable' },
          ]),
          stderr: '',
          exitCode: 0,
        },
      },
    });
    const topology = await observer.observeTopology();
    expect(topology.neighbors.length).toBe(1);
    const n0 = topology.neighbors[0]!;
    expect(n0.neighborAddress).toBe('10.0.0.3');
  });

  it('observation provider collects mesh state', async () => {
    const observer = buildObserver({
      commandResults: {
        '-j -4 neigh show': {
          stdout: '[]',
          stderr: '',
          exitCode: 0,
        },
      },
    });
    const result = await observer.observationProvider.collect({
      correlationId: 'test',
      source: 'test',
    } as never);
    expect(result.providerId).toBe('linux-mesh-neighbor');
    expect(result.observations.length).toBeGreaterThan(0);
    expect(result.collectedAt).toBeDefined();
  });

  it('handles bridge fdb when available', async () => {
    const observer = buildObserver({
      commandResults: {
        '-j -4 neigh show': {
          stdout: '[]',
          stderr: '',
          exitCode: 0,
        },
        'fdb show': {
          stdout: 'aa:bb:cc:dd:ee:ff dev mesh0 master br0\n',
          stderr: '',
          exitCode: 0,
        },
      },
    });
    const topology = await observer.observeTopology();
    expect(topology.neighbors.length).toBe(1);
    const n0 = topology.neighbors[0]!;
    expect(n0.nodeId).toBe('mesh-bridge-aa:bb:cc:dd:ee:ff');
    expect(n0.interfaceName).toBe('br0');
  });
});

describe('MeshEnrollmentRegistry', () => {
  it('enrolls a neighbor with consent', () => {
    const registry = new MeshEnrollmentRegistry();
    const enrollment: MeshNeighborEnrollment = {
      nodeId: 'node-1',
      interfaceName: 'mesh0',
      neighborAddress: '10.0.0.2',
      owner: true,
      enabled: true,
      trusted: true,
      consentedAt: new Date().toISOString(),
      policies: ['split-tunnel'],
    };
    registry.enroll(enrollment);
    const check = registry.checkEligibility('node-1');
    expect(check.eligible).toBe(true);
    expect(check.enrollment).toMatchObject({ nodeId: 'node-1', owner: true });
  });

  it('rejects enrollment without explicit consent', () => {
    const registry = new MeshEnrollmentRegistry();
    expect(() =>
      registry.enroll({
        nodeId: 'node-1',
        interfaceName: 'mesh0',
        neighborAddress: '10.0.0.2',
        owner: true,
        enabled: true,
        trusted: true,
        policies: [],
      }),
    ).toThrow(/consent/);
    expect(registry.listEnrollments()).toEqual([]);
  });

  it('revokes enrollment', () => {
    const registry = new MeshEnrollmentRegistry();
    const enrollment: MeshNeighborEnrollment = {
      nodeId: 'node-1',
      interfaceName: 'mesh0',
      neighborAddress: '10.0.0.2',
      owner: true,
      enabled: true,
      trusted: true,
      consentedAt: new Date().toISOString(),
      policies: [],
    };
    registry.enroll(enrollment);
    expect(registry.checkEligibility('node-1').eligible).toBe(true);
    registry.revoke('node-1', 'policy violation');
    expect(registry.checkEligibility('node-1').eligible).toBe(false);
    expect(registry.checkEligibility('node-1').reason).toContain('revoked');
  });

  it('quarantines a neighbor', () => {
    const registry = new MeshEnrollmentRegistry();
    const enrollment: MeshNeighborEnrollment = {
      nodeId: 'node-1',
      interfaceName: 'mesh0',
      neighborAddress: '10.0.0.2',
      owner: true,
      enabled: true,
      trusted: true,
      consentedAt: new Date().toISOString(),
      policies: [],
    };
    registry.enroll(enrollment);
    const future = new Date(Date.now() + 86_400_000).toISOString();
    registry.quarantine('node-1', future, 'suspicious behavior');
    const check = registry.checkEligibility('node-1');
    expect(check.eligible).toBe(false);
    expect(check.reason).toContain('quarantined');
  });

  it('rejects unknown node', () => {
    const registry = new MeshEnrollmentRegistry();
    const check = registry.checkEligibility('unknown-node');
    expect(check.eligible).toBe(false);
    expect(check.reason).toContain('no enrollment record');
  });

  it('lists enrollments', () => {
    const registry = new MeshEnrollmentRegistry();
    registry.enroll({
      nodeId: 'node-1',
      interfaceName: 'mesh0',
      neighborAddress: '10.0.0.2',
      owner: true,
      enabled: true,
      trusted: true,
      consentedAt: new Date().toISOString(),
      policies: [],
    });
    const list = registry.listEnrollments();
    expect(list.length).toBe(1);
    expect(list[0]!.nodeId).toBe('node-1');
  });

  it('getEnrollment returns copy', () => {
    const registry = new MeshEnrollmentRegistry();
    const enrollment: MeshNeighborEnrollment = {
      nodeId: 'node-1',
      interfaceName: 'mesh0',
      neighborAddress: '10.0.0.2',
      owner: true,
      enabled: true,
      trusted: true,
      consentedAt: new Date().toISOString(),
      policies: [],
    };
    registry.enroll(enrollment);
    const copy = registry.getEnrollment('node-1');
    expect(copy).toMatchObject(enrollment);
    expect(copy?.enabled).toBe(true);
    const original = registry.getEnrollment('node-1');
    expect(original?.enabled).toBe(true);
  });
});

describe('LinuxMeshNeighborObserver default runner', () => {
  it('executes read-only ip/bridge commands through the default runner', async () => {
    const { chmod, mkdtemp, rm, writeFile } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = await mkdtemp(join(tmpdir(), 'irp-mesh-bin-'));
    const previousPath = process.env.PATH;
    try {
      await writeFile(
        join(dir, 'ip'),
        '#!/bin/sh\nif [ "$1 $2 $3 $4" = "-j -4 neigh show" ]; then printf \'%s\' \'[]\'; exit 0; fi\nexit 1\n',
      );
      await writeFile(join(dir, 'bridge'), '#!/bin/sh\nexit 1\n');
      await chmod(join(dir, 'ip'), 0o755);
      await chmod(join(dir, 'bridge'), 0o755);
      process.env.PATH = `${dir}:${previousPath ?? ''}`;
      const observer = new LinuxMeshNeighborObserver();
      const topology = await observer.observeTopology();
      expect(topology.neighbors).toEqual([]);
      expect(topology.errors).toEqual([]);
    } finally {
      process.env.PATH = previousPath;
      await rm(dir, { recursive: true, force: true });
    }
  });
});
