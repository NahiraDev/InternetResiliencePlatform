import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  BabelRouteEligibilityEvaluator,
  LinuxBabelObserver,
  type BabelRoute,
} from './linux-babel-observer.js';

type CommandResult = {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
};

function buildObserver(
  commandRunner: (
    binary: string,
    args: readonly string[],
    options: { timeoutMs: number },
  ) => Promise<CommandResult>,
) {
  return new LinuxBabelObserver({ commandRunner });
}

describe('LinuxBabelObserver', () => {
  it('parses babeld routes with deterministic IDs', async () => {
    const output = JSON.stringify({
      neighbors: [
        { interface: 'eth0', address: '10.0.0.2', rxcost: 96, txcost: 96, rtt: 3, cost: 96 },
      ],
      routes: [
        { prefix: '203.0.113.0/24', gateway: '10.0.0.2', interface: 'eth0', metric: 1024 },
        { prefix: '203.0.113.0/24', gateway: '10.0.0.2', interface: 'eth0', metric: 1024 },
      ],
    });
    const calls: string[] = [];
    const observer = buildObserver(async (binary, args) => {
      calls.push(`${binary} ${args.join(' ')}`);
      return { stdout: output, stderr: '', exitCode: 0 };
    });
    const first = await observer.observe();
    const second = await observer.observe();
    expect(first.babeldAvailable).toBe(true);
    expect(first.errors).toEqual([]);
    expect(first.neighbors).toHaveLength(1);
    expect(first.routes).toHaveLength(2);
    expect(first.routes[0]!.id).not.toBe(first.routes[1]!.id);
    expect(first.routes.map((route) => route.id)).toEqual(second.routes.map((route) => route.id));
    expect(calls).toEqual(['babeld show json', 'babeld show json']);
  });

  it('falls back to the kernel Babel table when babeld is absent', async () => {
    const calls: string[] = [];
    const observer = buildObserver(async (binary, args): Promise<CommandResult> => {
      const key = `${binary} ${args.join(' ')}`;
      calls.push(key);
      if (binary === 'babeld') return { stdout: '', stderr: 'not found', exitCode: 127 };
      if (key === 'ip -j route show table 42') {
        return {
          stdout: JSON.stringify([
            {
              dst: '198.51.100.0',
              prefixlen: 24,
              gateway: '10.0.0.2',
              dev: 'eth0',
              metric: 65535,
            },
          ]),
          stderr: '',
          exitCode: 0,
        };
      }
      return { stdout: '', stderr: 'unexpected', exitCode: 1 };
    });
    const first = await observer.observe();
    const second = await observer.observe();
    expect(first.babeldAvailable).toBe(false);
    expect(first.errors).toEqual([]);
    expect(first.routes).toEqual([
      {
        prefix: '198.51.100.0/24',
        gateway: '10.0.0.2',
        interfaceName: 'eth0',
        metric: 65535,
        id: 'babel-kernel-0-198.51.100.0/24-eth0-65535',
        source: 'babel',
      },
    ]);
    expect(second.routes).toEqual(first.routes);
    expect(calls).toContain('babeld show json');
    expect(calls).toContain('ip -j route show table 42');
    expect(calls.some((c) => /table 42\s+table 42/.test(c))).toBe(false);
  });

  it('reports invalid kernel table JSON as an observation error', async () => {
    const observer = buildObserver(async (binary, _args) => {
      if (binary === 'babeld') return { stdout: '', stderr: '', exitCode: 127 };
      return { stdout: 'not json', stderr: '', exitCode: 0 };
    });
    const result = await observer.observe();
    expect(result.routes).toEqual([]);
    expect(result.errors.join(' ')).toContain('invalid JSON');
  });

  it('observation provider carries the correlation id and errors', async () => {
    const observer = buildObserver(async (binary) => {
      if (binary === 'babeld') return { stdout: '', stderr: '', exitCode: 127 };
      return { stdout: '', stderr: 'permission denied', exitCode: 1 };
    });
    const collected = await observer.observationProvider.collect({
      correlationId: 'corr-babel',
    } as never);
    expect(collected.providerId).toBe('linux-babel-observer');
    expect(collected.observations.map((o) => o.id)).toContain('babel-neighbors-corr-babel');
    expect(collected.observations.every((o) => o.correlationId === 'corr-babel')).toBe(true);
    expect(collected.errors.join(' ')).toContain('exit 1');
  });

  it('uses the real read-only command runner by default', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'irp-babel-bin-'));
    const previousPath = process.env.PATH;
    try {
      await writeFile(
        join(dir, 'babeld'),
        '#!/bin/sh\nif [ "$1 $2" = "show json" ]; then printf \'%s\' \'{"neighbors":[],"routes":[]}\'; exit 0; fi\nexit 1\n',
      );
      await writeFile(join(dir, 'ip'), '#!/bin/sh\nexit 0\n');
      await chmod(join(dir, 'babeld'), 0o755);
      await chmod(join(dir, 'ip'), 0o755);
      process.env.PATH = `${dir}:${previousPath ?? ''}`;
      const observer = new LinuxBabelObserver();
      const result = await observer.observe();
      expect(result.babeldAvailable).toBe(true);
      expect(result.errors).toEqual([]);
    } finally {
      process.env.PATH = previousPath;
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('BabelRouteEligibilityEvaluator', () => {
  const route: BabelRoute = {
    prefix: '203.0.113.0/24',
    gateway: '10.0.0.2',
    interfaceName: 'eth0',
    metric: 100,
    id: 'babel-1',
  };

  it('never treats propagation or installation as verified egress', () => {
    const evaluator = new BabelRouteEligibilityEvaluator();
    expect(evaluator.evaluate(route, {}).eligible).toBe(false);
    expect(evaluator.evaluate(route, {}).reason).toContain('verification');
    expect(evaluator.evaluate(route, { destination: '203.0.113.1' }).eligible).toBe(false);
    expect(evaluator.requiresVerification(route)).toBe(true);
  });

  it('requires a gateway, bounded metric and explicit independent verification', () => {
    const evaluator = new BabelRouteEligibilityEvaluator();
    const { gateway: _gateway, ...withoutGateway } = route;
    expect(evaluator.evaluate(withoutGateway, { verified: true }).eligible).toBe(false);
    expect(evaluator.evaluate({ ...route, metric: 1025 }, { verified: true }).eligible).toBe(false);
    expect(evaluator.evaluate({ ...route, metric: 1024 }, { verified: true })).toEqual({
      eligible: true,
    });
  });
});
