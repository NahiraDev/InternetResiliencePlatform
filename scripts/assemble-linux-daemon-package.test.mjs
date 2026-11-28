import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { planAppTree } from './assemble-linux-daemon-package.mjs';

let stage;
const pkg = (dir, manifest) => {
  mkdirSync(join(stage, dir), { recursive: true });
  writeFileSync(join(stage, dir, 'package.json'), JSON.stringify(manifest));
};
const workspace = new Map([
  ['@irp/daemon', 'apps/daemon'],
  ['@irp/a', 'packages/a'],
]);
const plan = () =>
  Object.fromEntries(
    [...planAppTree(stage, workspace, 'apps/daemon')].map(([to, from]) => [
      to,
      from.slice(stage.length + 1),
    ]),
  );

beforeEach(() => {
  stage = mkdtempSync(join(tmpdir(), 'irp-plan-test-'));
  pkg('apps/daemon', { name: '@irp/daemon', dependencies: { '@irp/a': 'workspace:*' } });
});
afterEach(() => rmSync(stage, { recursive: true, force: true }));

describe('planAppTree', () => {
  it('follows workspace and registry dependencies and keeps nested versions nested', () => {
    pkg('packages/a', { name: '@irp/a', dependencies: { x: '1', y: '2' } });
    pkg('node_modules/x', { name: 'x', dependencies: { y: '1' } });
    pkg('node_modules/x/node_modules/y', { name: 'y', version: '1.0.0' });
    pkg('node_modules/y', { name: 'y', version: '2.0.0' });
    pkg('node_modules/unrelated', { name: 'unrelated' });

    expect(plan()).toEqual({
      'node_modules/@irp/a': 'packages/a',
      'node_modules/x': 'node_modules/x',
      'node_modules/x/node_modules/y': 'node_modules/x/node_modules/y',
      'node_modules/y': 'node_modules/y',
    });
  });

  it("places a workspace package's private dependency under that package", () => {
    pkg('packages/a', { name: '@irp/a', dependencies: { y: '1' } });
    pkg('packages/a/node_modules/y', { name: 'y' });

    expect(plan()['node_modules/@irp/a/node_modules/y']).toBe('packages/a/node_modules/y');
  });

  it('skips absent optional dependencies and optional peers', () => {
    pkg('packages/a', {
      name: '@irp/a',
      optionalDependencies: { 'native-thing': '1' },
      peerDependencies: { tooling: '1' },
      peerDependenciesMeta: { tooling: { optional: true } },
    });
    pkg('node_modules/tooling', { name: 'tooling' });

    expect(Object.keys(plan())).toEqual(['node_modules/@irp/a']);
  });

  it('fails closed when a required dependency is missing', () => {
    pkg('packages/a', { name: '@irp/a', dependencies: { gone: '1' } });

    expect(() => plan()).toThrow('@irp/a: required dependency gone is not installed');
  });

  it('refuses two different packages competing for one install path', () => {
    pkg('apps/daemon', { name: '@irp/daemon', dependencies: { '@irp/a': 'workspace:*', y: '2' } });
    pkg('apps/daemon/node_modules/y', { name: 'y', version: '2.0.0' });
    pkg('packages/a', { name: '@irp/a', dependencies: { x: '1' } });
    pkg('node_modules/x', { name: 'x', dependencies: { y: '1' } });
    pkg('node_modules/y', { name: 'y', version: '1.0.0' });

    expect(() => plan()).toThrow('conflicting copies of node_modules/y');
  });
});
