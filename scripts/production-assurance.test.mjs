import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

describe('production assurance prerequisite reporting', () => {
  it('reports a failed build as the root failure and marks downstream checks blocked', () => {
    const workDir = mkdtempSync(join(tmpdir(), 'irp-assurance-'));
    const binDir = join(workDir, 'bin');
    const outputDir = join(workDir, 'output');
    try {
      const fakePnpm = join(binDir, 'pnpm');
      mkdirSync(binDir, { recursive: true });
      writeFileSync(fakePnpm, '#!/bin/sh\nexit 23\n', 'utf8');
      chmodSync(fakePnpm, 0o755);
      const script = fileURLToPath(new URL('./production-assurance.mjs', import.meta.url));
      const result = spawnSync(process.execPath, [script], {
        cwd: process.cwd(),
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH ?? ''}`,
          IRP_ASSURANCE_OUTPUT: outputDir,
        },
        encoding: 'utf8',
      });
      expect(result.status).toBe(1);
      expect(result.stdout).toContain('FAIL runtime-build');
      expect(result.stdout).toContain('BLOCKED package-integration');
      expect(result.stdout).not.toContain('FAIL package-integration');

      const reportBytes = readFileSync(join(outputDir, 'assurance-report.json'));
      const manifest = readFileSync(join(outputDir, 'assurance-report.sha256'), 'utf8');
      expect(manifest).toBe(
        `${createHash('sha256').update(reportBytes).digest('hex')}  assurance-report.json\n`,
      );
      const report = JSON.parse(reportBytes.toString('utf8'));
      expect(report.schemaVersion).toBe(2);
      expect(report.verdict).toBe('FAIL');
      expect(report.rootFailure).toMatchObject({
        id: 'runtime-build',
        detail: 'full workspace build failed with exit 23',
      });
      const byId = new Map(report.checks.map((check) => [check.id, check]));
      expect(byId.get('runtime-build')?.status).toBe('fail');
      expect(byId.get('package-integration')?.status).toBe('blocked');
      expect(byId.get('phase76-transaction-integration')?.status).toBe('blocked');
      expect(byId.get('canonical-runtime-validation')?.status).toBe('blocked');
      expect(byId.get('runtime-artifact-integrity')?.status).toBe('blocked');
      for (const id of [
        'package-integration',
        'phase76-transaction-integration',
        'canonical-runtime-validation',
        'runtime-artifact-integrity',
      ]) {
        expect(byId.get(id)?.blockedBy).toContain('runtime-build');
      }
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });
});
