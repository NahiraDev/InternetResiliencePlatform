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
//
// A report file that could not be read at all (the step that produces it failed or was cancelled
// before vitest wrote the JSON) is classified as BLOCKED evidence, not as "tests ran and failed":
// suites covered only by that report are reported as blocked with the missing file named, and
// every problem found in the reports that did load is still listed in full. The primary failure
// is therefore never hidden behind a missing-artifact crash.
import { readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';

/**
 * @param {{ suites: Array<{ file: string; tests?: string[]; minTests?: number }> }} manifest
 * @param {Array<Record<string, any> | { __missingReport: string; __error?: string }>} reports
 * @param {string} root
 */
export function verify(manifest, reports, root = process.cwd()) {
  const problems = [];
  const missingReports = [];
  const byFile = new Map();
  for (const report of reports) {
    if (typeof report.__missingReport === 'string') {
      missingReports.push(`${report.__missingReport} (${report.__error ?? 'unreadable'})`);
      continue;
    }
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
      if (missingReports.length > 0) {
        // The evidence for this suite never arrived: the step that should have produced it did
        // not run or crashed first. Classify as blocked, never as a passing or failing suite.
        problems.push(
          `${suite.file}: BLOCKED — no test evidence; report file(s) missing or unreadable: ${missingReports.join('; ')}`,
        );
      } else {
        problems.push(`${suite.file}: not discovered / no tests ran`);
      }
      continue;
    }
    const notPassed = results.filter((r) => r.status !== 'passed');
    for (const r of notPassed)
      problems.push(`${suite.file}: "${r.fullName}" is ${r.status}, must be passed`);
    if (suite.tests) {
      const ran = new Set(results.map((r) => r.fullName));
      for (const name of suite.tests)
        if (!ran.has(name)) problems.push(`${suite.file}: required test not run: "${name}"`);
      const listed = new Set(suite.tests);
      for (const name of ran)
        if (!listed.has(name))
          problems.push(`${suite.file}: test "${name}" is not in the manifest (add it)`);
    }
    if (suite.minTests !== undefined && results.length < suite.minTests) {
      problems.push(
        `${suite.file}: ${results.length} tests ran, at least ${suite.minTests} required`,
      );
    }
    summary.push(`${suite.file}: ${results.length - notPassed.length}/${results.length} passed`);
  }
  if (missingReports.length > 0) {
    summary.push(`missing report file(s): ${missingReports.join('; ')}`);
  }
  return { problems, summary };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [manifestPath, ...reportPaths] = process.argv.slice(2);
  if (!manifestPath || reportPaths.length === 0) {
    console.error('usage: require-test-results.mjs <manifest.json> <vitest-report.json>...');
    process.exit(2);
  }
  const reports = [];
  for (const path of reportPaths) {
    try {
      reports.push(JSON.parse(readFileSync(path, 'utf8')));
    } catch (error) {
      // Never crash on a missing artifact: the primary failure (a failed test step) must stay
      // visible, and the absent evidence is classified as blocked, not disguised as a pass.
      const reason =
        error?.code === 'ENOENT'
          ? 'file not found — the step that produces it did not run or failed before writing it'
          : (error?.message ?? String(error));
      console.error(`BLOCKED ${path}: ${reason}`);
      reports.push({ __missingReport: path, __error: reason });
    }
  }
  const { problems, summary } = verify(JSON.parse(readFileSync(manifestPath, 'utf8')), reports);
  for (const line of summary)
    console.log(line.startsWith('missing') ? `note  ${line}` : `ok   ${line}`);
  for (const line of problems) console.error(`FAIL ${line}`);
  if (problems.length > 0) {
    const blocked = problems.filter((line) => line.includes('BLOCKED')).length;
    console.error(
      `${problems.length} required-test problem(s)${blocked > 0 ? ` (${blocked} blocked by missing evidence)` : ''}`,
    );
    process.exit(1);
  }
  console.log('all required tests ran and passed');
}
