import { describe, expect, it } from 'vitest';
// @ts-expect-error plain ESM script without type declarations
import { verify } from '../../../scripts/require-test-results.mjs';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const report = (file: string, results: Array<[string, string]>) => ({
  testResults: [
    {
      name: join(ROOT, file),
      status: 'passed',
      assertionResults: results.map(([fullName, status]) => ({ fullName, status })),
    },
  ],
});
const manifest = {
  suites: [
    { file: 'a.test.ts', tests: ['x', 'y'] },
    { file: 'b.test.ts', minTests: 2 },
  ],
};
const both = (a: Array<[string, string]>, b: Array<[string, string]>) => [
  report('a.test.ts', a),
  report('b.test.ts', b),
];

describe('require-test-results', () => {
  it('accepts a complete passing run', () => {
    expect(
      verify(
        manifest,
        both(
          [
            ['x', 'passed'],
            ['y', 'passed'],
          ],
          [
            ['p', 'passed'],
            ['q', 'passed'],
          ],
        ),
        ROOT,
      ).problems,
    ).toEqual([]);
  });
  it.each(['skipped', 'pending', 'todo', 'failed'])('rejects a %s required test', (status) => {
    const { problems } = verify(
      manifest,
      both(
        [
          ['x', 'passed'],
          ['y', status],
        ],
        [
          ['p', 'passed'],
          ['q', 'passed'],
        ],
      ),
      ROOT,
    );
    expect(problems.join('\n')).toContain(`"y" is ${status}`);
  });
  it('rejects a suite that was not discovered', () => {
    expect(
      verify(
        manifest,
        [
          report('a.test.ts', [
            ['x', 'passed'],
            ['y', 'passed'],
          ]),
        ],
        ROOT,
      ).problems,
    ).toContain('b.test.ts: not discovered / no tests ran');
  });
  it('rejects a required test that is missing and an unlisted new one', () => {
    const { problems } = verify(
      manifest,
      both(
        [
          ['x', 'passed'],
          ['z', 'passed'],
        ],
        [
          ['p', 'passed'],
          ['q', 'passed'],
        ],
      ),
      ROOT,
    );
    expect(problems.join('\n')).toContain('required test not run: "y"');
    expect(problems.join('\n')).toContain('"z" is not in the manifest');
  });
  it('rejects a suite that shrank below its minimum', () => {
    expect(
      verify(
        manifest,
        both(
          [
            ['x', 'passed'],
            ['y', 'passed'],
          ],
          [['p', 'passed']],
        ),
        ROOT,
      ).problems.join('\n'),
    ).toContain('at least 2 required');
  });
  it('rejects a file that failed to load', () => {
    const broken = {
      testResults: [
        { name: join(ROOT, 'a.test.ts'), status: 'failed', message: 'boom', assertionResults: [] },
      ],
    };
    expect(
      verify({ suites: [{ file: 'a.test.ts', minTests: 1 }] }, [broken], ROOT).problems.join('\n'),
    ).toContain('failed to load');
  });
  it('the checked-in manifest lists real files', () => {
    const real = JSON.parse(
      readFileSync(join(ROOT, 'infra/ci/gateway-e2e-required.json'), 'utf8'),
    ) as { suites: Array<{ file: string }> };
    for (const suite of real.suites)
      expect(() => readFileSync(join(ROOT, suite.file))).not.toThrow();
  });

  const missing = (path: string, error = 'file not found') => ({
    __missingReport: path,
    __error: error,
  });
  it('classifies suites whose only evidence is a missing report as blocked, not discovered-failures', () => {
    const { problems } = verify(
      manifest,
      [
        report('a.test.ts', [
          ['x', 'passed'],
          ['y', 'passed'],
        ]),
        missing('/tmp/gateway-two.json'),
      ],
      ROOT,
    );
    const joined = problems.join('\n');
    expect(joined).toContain('b.test.ts: BLOCKED');
    expect(joined).toContain('/tmp/gateway-two.json');
    expect(joined).not.toContain('not discovered');
  });
  it('preserves failures found in loaded reports when another report is missing', () => {
    const { problems } = verify(
      manifest,
      [
        report('a.test.ts', [
          ['x', 'passed'],
          ['y', 'failed'],
        ]),
        missing('/tmp/gateway-two.json'),
      ],
      ROOT,
    );
    const joined = problems.join('\n');
    expect(joined).toContain('"y" is failed, must be passed');
    expect(joined).toContain('b.test.ts: BLOCKED');
  });
  it('classifies an unreadable report the same as a missing one', () => {
    const { problems } = verify(
      manifest,
      [
        report('a.test.ts', [
          ['x', 'passed'],
          ['y', 'passed'],
        ]),
        missing('/tmp/broken.json', 'Unexpected end of JSON input'),
      ],
      ROOT,
    );
    expect(problems.join('\n')).toContain('b.test.ts: BLOCKED');
    expect(problems.join('\n')).toContain('Unexpected end of JSON input');
  });
  it('does not mark a suite blocked when its evidence loaded, even if another report is missing', () => {
    const { problems } = verify(
      manifest,
      [
        ...both(
          [
            ['x', 'passed'],
            ['y', 'passed'],
          ],
          [
            ['p', 'passed'],
            ['q', 'passed'],
          ],
        ),
        missing('/tmp/extra.json'),
      ],
      ROOT,
    );
    expect(problems).toEqual([]);
  });
});
