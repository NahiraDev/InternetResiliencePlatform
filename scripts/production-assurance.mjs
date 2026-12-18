import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import process from 'node:process';

const root = process.cwd();
const contractPath = join(root, 'ops/release/production-assurance.json');
const outputDir = resolve(
  root,
  process.env.IRP_ASSURANCE_OUTPUT ?? 'artifacts/production-assurance',
);
const contract = JSON.parse(await readFile(contractPath, 'utf8'));
const checks = [];
const failures = [];
let rootFailure = null;

const record = (id, status, detail, evidence = {}) => {
  const check = { id, status, detail, ...evidence };
  checks.push(check);
  if (status === 'fail') {
    failures.push(`${id}: ${detail}`);
    if (!rootFailure) rootFailure = { id, detail };
  }
  console.log(`${status.toUpperCase()} ${id} — ${detail}`);
  if (status === 'fail' && evidence.diagnostic) console.error(evidence.diagnostic);
};

const blocked = (id, blockedBy, detail) =>
  record(id, 'blocked', detail ?? `blocked because prerequisite ${blockedBy} failed`, {
    blockedBy: Array.isArray(blockedBy) ? blockedBy : [blockedBy],
  });

const run = (command, args) =>
  new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: root,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', (error) =>
      resolve({
        code: 1,
        stdout,
        stderr: `${stderr}${error instanceof Error ? error.message : String(error)}`,
      }),
    );
    child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });

const diagnostic = (result) => {
  const combined = `${result.stdout}\n${result.stderr}`.trim();
  return combined.length > 12000 ? combined.slice(-12000) : combined;
};

async function sha256File(path) {
  const data = await readFile(path);
  return createHash('sha256').update(data).digest('hex');
}

async function hashDirectory(directory) {
  const files = [];
  async function walk(current) {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) await walk(path);
      else files.push(path);
    }
  }
  await walk(directory);
  files.sort();
  const digest = createHash('sha256');
  for (const path of files) {
    digest.update(relative(directory, path));
    digest.update(await readFile(path));
  }
  return { sha256: digest.digest('hex'), files: files.length };
}

const startedAt = new Date().toISOString();
record('contract', 'pass', `schemaVersion=${contract.schemaVersion}`);

const build = await run('pnpm', ['build']);
const buildPassed = build.code === 0;
record(
  'runtime-build',
  buildPassed ? 'pass' : 'fail',
  buildPassed
    ? 'full workspace build completed successfully'
    : `full workspace build failed with exit ${build.code}`,
  {
    exitCode: build.code,
    diagnostic: buildPassed ? undefined : diagnostic(build),
    rootCause: !buildPassed,
  },
);

if (!buildPassed) {
  for (const [id, purpose] of [
    ['package-integration', 'package integration discovery/loading'],
    ['phase76-transaction-integration', 'transaction integration suite'],
    ['canonical-runtime-validation', 'canonical runtime closed-loop scenarios'],
    ['runtime-artifact-integrity', 'runtime artifact hashing'],
  ]) {
    blocked(id, 'runtime-build', `blocked: runtime-build failed before ${purpose} could run`);
  }
} else {
  const integration = await run('pnpm', ['runtime:integration:strict']);
  record(
    'package-integration',
    integration.code === 0 ? 'pass' : 'fail',
    integration.code === 0
      ? 'all discovered package integrations passed'
      : `package integration failed with exit ${integration.code}`,
    {
      exitCode: integration.code,
      diagnostic: integration.code === 0 ? undefined : diagnostic(integration),
    },
  );

  const transactionIntegration = await run('pnpm', [
    '--filter',
    '@irp/resilience-runtime',
    'exec',
    'vitest',
    'run',
    'tests/action-transaction.integration.test.ts',
  ]);
  record(
    'phase76-transaction-integration',
    transactionIntegration.code === 0 ? 'pass' : 'fail',
    transactionIntegration.code === 0
      ? 'Phase 76 transaction engine passed against the real coordinated executor path'
      : `Phase 76 transaction integration failed with exit ${transactionIntegration.code}`,
    {
      exitCode: transactionIntegration.code,
      diagnostic:
        transactionIntegration.code === 0 ? undefined : diagnostic(transactionIntegration),
    },
  );

  let validation = null;
  const runtimeModule = join(root, 'packages/resilience-runtime/dist/e2e-validation.js');
  if (existsSync(runtimeModule)) {
    try {
      const { runPhase40Validation } = await import(`${runtimeModule}?assurance=${Date.now()}`);
      validation = await runPhase40Validation();
      const scenarioNames = new Set(validation.scenarios.map((scenario) => scenario.name));
      const missingScenarios = contract.requiredScenarios.filter(
        (name) => !scenarioNames.has(name),
      );
      const missingStages = contract.canonicalStages.filter(
        (stage) => !validation.scenarios.some((scenario) => scenario.stages.includes(stage)),
      );
      const missingAcceptance = contract.requiredAcceptance.filter(
        (criterion) => validation.acceptance[criterion] !== true,
      );
      if (missingScenarios.length)
        record(
          'canonical-runtime-validation',
          'fail',
          `missing required scenarios: ${missingScenarios.join(', ')}`,
          { validation },
        );
      else if (missingStages.length)
        record(
          'canonical-runtime-validation',
          'fail',
          `missing canonical stages: ${missingStages.join(', ')}`,
          { validation },
        );
      else if (missingAcceptance.length)
        record(
          'canonical-runtime-validation',
          'fail',
          `failed acceptance criteria: ${missingAcceptance.join(', ')}`,
          { validation },
        );
      else if (validation.status !== 'passed')
        record(
          'canonical-runtime-validation',
          'fail',
          `runtime validation returned ${validation.status}`,
          { validation },
        );
      else
        record(
          'canonical-runtime-validation',
          'pass',
          'canonical runtime closed-loop scenarios passed',
          { validation },
        );
    } catch (error) {
      record(
        'canonical-runtime-validation',
        'fail',
        error instanceof Error ? error.message : String(error),
      );
    }
  } else {
    record(
      'canonical-runtime-validation',
      'fail',
      'canonical runtime validation module is missing after a successful full workspace build',
    );
  }

  let artifact = null;
  const distDir = join(root, 'packages/resilience-runtime/dist');
  if (existsSync(distDir)) {
    artifact = await hashDirectory(distDir);
    record(
      'runtime-artifact-integrity',
      'pass',
      `hashed ${artifact.files} runtime artifact files`,
      artifact,
    );
  } else {
    record(
      'runtime-artifact-integrity',
      'fail',
      'runtime artifact directory is missing after a successful full workspace build',
    );
  }

  const verdict = failures.length ? 'FAIL' : 'PASS';
  const finishedAt = new Date().toISOString();
  const report = {
    schemaVersion: 2,
    verdict,
    generatedAt: finishedAt,
    startedAt,
    commitSha: process.env.GITHUB_SHA ?? 'unknown',
    contractSha256: createHash('sha256').update(JSON.stringify(contract)).digest('hex'),
    rootFailure,
    checks,
    artifact,
    validation,
    productionCertificationBoundary:
      'This assurance report proves executable repository/runtime integration only. It does not claim real regional, device, backup/restore, upgrade/rollback, chaos/soak, or production infrastructure evidence.',
  };

  await mkdir(outputDir, { recursive: true });
  await writeReport(report);
  process.exitCode = verdict === 'PASS' ? 0 : 1;
}

async function writeReport(report) {
  await writeFile(
    join(outputDir, 'assurance-report.json'),
    `${JSON.stringify(report, null, 2)}\n`,
    'utf8',
  );
  await writeFile(
    join(outputDir, 'assurance-report.sha256'),
    `${await sha256File(join(outputDir, 'assurance-report.json'))}  assurance-report.json\n`,
    'utf8',
  );
  console.log(`\nSYSTEM ASSURANCE: ${report.verdict}`);
  console.log(`Report: ${join(outputDir, 'assurance-report.json')}`);
}

if (!buildPassed) {
  const verdict = 'FAIL';
  const finishedAt = new Date().toISOString();
  const report = {
    schemaVersion: 2,
    verdict,
    generatedAt: finishedAt,
    startedAt,
    commitSha: process.env.GITHUB_SHA ?? 'unknown',
    contractSha256: createHash('sha256').update(JSON.stringify(contract)).digest('hex'),
    rootFailure,
    checks,
    artifact: null,
    validation: null,
    productionCertificationBoundary:
      'This assurance report proves executable repository/runtime integration only. It does not claim real regional, device, backup/restore, upgrade/rollback, chaos/soak, or production infrastructure evidence.',
  };
  await mkdir(outputDir, { recursive: true });
  await writeReport(report);
  process.exitCode = 1;
}
