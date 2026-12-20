import { describe, expect, it } from 'vitest';
// @ts-expect-error plain ESM script without type declarations
import { verify } from '../../../scripts/require-test-results.mjs';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const report = (file: string, results: Array<[string, string]>) => ({
  testResults: [{ name: join(ROOT, file), status: 'passed', assertionResults: results.map(([fullName, status]) => ({ fullName, status })) }],
});
const manifest = { suites: [{ file: 'a.test.ts', tests: ['x', 'y'] }, { file: 'b.test.ts', minTests: 2 }] };
const both = (a: Array<[string, string]>, b: Array<[string, string]>) => [report('a.test.ts', a), report('b.test.ts', b)];

describe('require-test-results', () => {
  it('accepts a complete passing run', () => {
    expect(verify(manifest, both([['x', 'passed'], ['y', 'passed']], [['p', 'passed'], ['q', 'passed']]), ROOT).problems).toEqual([]);
  });
  it.each(['skipped', 'pending', 'todo', 'failed'])('rejects a %s required test', (status) => {
    const { problems } = verify(manifest, both([['x', 'passed'], ['y', status]], [['p', 'passed'], ['q', 'passed']]), ROOT);
    expect(problems.join('\n')).toContain(`"y" is ${status}`);
  });
  it('rejects a suite that was not discovered', () => {
    expect(verify(manifest, [report('a.test.ts', [['x', 'passed'], ['y', 'passed']])], ROOT).problems).toContain('b.test.ts: not discovered / no tests ran');
  });
  it('rejects a required test that is missing and an unlisted new one', () => {
    const { problems } = verify(manifest, both([['x', 'passed'], ['z', 'passed']], [['p', 'passed'], ['q', 'passed']]), ROOT);
    expect(problems.join('\n')).toContain('required test not run: "y"');
    expect(problems.join('\n')).toContain('"z" is not in the manifest');
  });
  it('rejects a suite that shrank below its minimum', () => {
    expect(verify(manifest, both([['x', 'passed'], ['y', 'passed']], [['p', 'passed']]), ROOT).problems.join('\n')).toContain('at least 2 required');
  });
  it('rejects a file that failed to load', () => {
    const broken = { testResults: [{ name: join(ROOT, 'a.test.ts'), status: 'failed', message: 'boom', assertionResults: [] }] };
    expect(verify({ suites: [{ file: 'a.test.ts', minTests: 1 }] }, [broken], ROOT).problems.join('\n')).toContain('failed to load');
  });
  it('the checked-in manifest lists real files', () => {
    const real = JSON.parse(readFileSync(join(ROOT, 'infra/ci/gateway-e2e-required.json'), 'utf8')) as { suites: Array<{ file: string }> };
    for (const suite of real.suites) expect(() => readFileSync(join(ROOT, suite.file))).not.toThrow();
  });
});
