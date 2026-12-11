#!/usr/bin/env node
// Fails CI when a *required* test did not actually run and pass.
//
//   node scripts/require-test-results.mjs <manifest.json> <vitest-report.json>...
//
// A green exit code from the test runner is not enough: a suite that is skipped, not discovered
// (wrong path, renamed file) or silently shrunk still exits 0. This compares the JSON report of
// one or more `vitest run --reporter=json` runs with a manifest of what must have run:
//
//   { "suites": [ { "file": "apps/daemon/src/gateway-e2e.test.ts", "tests": ["full test name", ...] },
//                 { "file": "packages/.../x.test.ts", "minTests": 17 } ] }
//
// - `tests`  : the exact set of tests in that file; every one must be `passed`, and a test in the
//              file that is not listed is an error too, so adding a test forces it into the manifest.
// - `minTests`: every test in that file must be `passed` and there must be at least this many.
// - skipped / pending / todo / failed tests, a missing file, or zero tests are all errors.
import { readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';

export function verify(manifest, reports, root = process.cwd()) {
  const problems = [];
  const byFile = new Map();
  for (const report of reports) {
    for (const file of report.testResults ?? []) {
      const key = relative(root, resolve(file.name)).split('\\').join('/');
      byFile.set(key, [...(byFile.get(key) ?? []), ...(file.assertionResults ?? [])]);
      if (file.status === 'failed' && (file.assertionResults ?? []).length === 0) {
        problems.push(`${key}: the file failed to load (${(file.message ?? '').split('\n')[0]})`);
      }
    }
  }
  const summary = [];
  for (const suite of manifest.suites) {
    const results = byFile.get(suite.file);
    if (!results || results.length === 0) {
      problems.push(`${suite.file}: not discovered / no tests ran`);
      continue;
    }
    const notPassed = results.filter((r) => r.status !== 'passed');
    for (const r of notPassed) problems.push(`${suite.file}: "${r.fullName}" is ${r.status}, must be passed`);
    if (suite.tests) {
      const ran = new Set(results.map((r) => r.fullName));
      for (const name of suite.tests) if (!ran.has(name)) problems.push(`${suite.file}: required test not run: "${name}"`);
      const listed = new Set(suite.tests);
      for (const name of ran) if (!listed.has(name)) problems.push(`${suite.file}: test "${name}" is not in the manifest (add it)`);
    }
    if (suite.minTests !== undefined && results.length < suite.minTests) {
      problems.push(`${suite.file}: ${results.length} tests ran, at least ${suite.minTests} required`);
    }
    summary.push(`${suite.file}: ${results.length - notPassed.length}/${results.length} passed`);
  }
  return { problems, summary };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [manifestPath, ...reportPaths] = process.argv.slice(2);
  if (!manifestPath || reportPaths.length === 0) {
    console.error('usage: require-test-results.mjs <manifest.json> <vitest-report.json>...');
    process.exit(2);
  }
  const { problems, summary } = verify(
    JSON.parse(readFileSync(manifestPath, 'utf8')),
    reportPaths.map((p) => JSON.parse(readFileSync(p, 'utf8'))),
  );
  for (const line of summary) console.log(`ok   ${line}`);
  for (const line of problems) console.error(`FAIL ${line}`);
  if (problems.length > 0) {
    console.error(`${problems.length} required-test problem(s)`);
    process.exit(1);
  }
  console.log('all required tests ran and passed');
}
