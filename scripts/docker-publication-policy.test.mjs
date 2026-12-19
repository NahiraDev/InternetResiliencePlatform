import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { verifyPreviewPublication } from './docker-publication-policy.mjs';
import { selectPlatformManifestDigest } from './docker-image-layers.mjs';

const sha = '14499f942b679708fc63d0248c1a6d5c5c5f5577';
const image = 'ghcr.io/nimarahimloo/internetresilienceplatform';
const preview = `${image}:sha-${sha.slice(0, 7)}`;
const workflow = readFileSync(
  new URL('../.github/workflows/docker-publish.yml', import.meta.url),
  'utf8',
);

test('a successful main-branch CI commit may publish a SHA preview, never production approval', () => {
  const policy = verifyPreviewPublication({ image, sourceSha: sha, tags: preview });
  assert.equal(policy.publicationClass, 'developer-preview');
  assert.equal(policy.latestPromotion, 'BLOCKED');
  assert.equal(policy.sourceSha, sha);
});

for (const tags of [
  `${image}:latest`,
  `${preview}\n${image}:latest`,
  `${image}:v1.0.0`,
  `${image}:sha-abcdef0`,
  'ghcr.io/another/repository:sha-14499f9',
  '',
  `${preview}\n${preview}`,
]) {
  test(`rejects tags outside the exact-source preview policy: ${tags || '(empty)'}`, () => {
    assert.throws(
      () => verifyPreviewPublication({ image, sourceSha: sha, tags }),
      /Only developer-preview.*Latest promotion is BLOCKED/,
    );
  });
}

test('requires a full source SHA, not a tag or abbreviated claim', () => {
  assert.throws(
    () => verifyPreviewPublication({ image, sourceSha: '14499f9', tags: preview }),
    /exact full source commit SHA/,
  );
});

test('metadata cannot implicitly or explicitly introduce latest', () => {
  const metadata = workflow
    .split('      - name: Extract Docker metadata\n')[1]
    .split('\n      - name:')[0];
  assert.match(metadata, /flavor:\s*\|\s*\n\s*latest=false/);
  assert.match(metadata, /type=sha,prefix=sha-,format=short/);
  assert.doesNotMatch(metadata, /value=latest|enable=.*certif/i);
  assert.match(metadata, /org.opencontainers.image.revision=\$\{\{ steps.source.outputs.sha \}\}/);
});

test('policy is enforced before building; scan precedes push; signing and digest remain mandatory', () => {
  assert.ok(
    workflow.indexOf('Enforce developer-preview tag policy') <
      workflow.indexOf('Build Docker image for scanning'),
  );
  assert.match(workflow, /node --test scripts\/docker-publication-policy.test.mjs/);
  assert.match(workflow, /node scripts\/docker-publication-policy.mjs/);
  assert.match(workflow, /provenance: true/);
  assert.match(workflow, /sbom: true/);
  assert.match(workflow, /cosign sign --yes "\$\{image_tag\}@\$\{DIGEST\}"/);
  assert.match(workflow, /Signed image digest:/);
  assert.match(workflow, /workflow_run\.conclusion == 'success'/);
  assert.match(workflow, /workflow_run\.head_branch == 'main'/);
  assert.match(workflow, /workflow_run\.event == 'push'/);

  // Scan-before-push ordering: the only push-capable build runs after the scan,
  // pushes only a staging tag, and the release tag is created (promotion) only
  // after the staged layers are proven equal to the scanned layers.
  const scanBuild = workflow
    .split('      - name: Build Docker image for scanning\n')[1]
    .split('\n      - name:')[0];
  const scan = workflow
    .split('      - name: Scan built image by tag (fail-closed)\n')[1]
    .split('\n      - name:')[0];
  const publish = workflow
    .split('      - name: Publish Docker image to staging tag\n')[1]
    .split('\n      - name:')[0];
  const verifyLayers = workflow
    .split('      - name: Verify staging layers match the scanned image\n')[1]
    .split('\n      - name:')[0];
  const promote = workflow
    .split('      - name: Promote verified image to release tag\n')[1]
    .split('\n      - name:')[0];
  const report = workflow
    .split('      - name: List HIGH/CRITICAL findings in the log\n')[1]
    .split('\n      - name:')[0];

  assert.match(scanBuild, /load: true/);
  assert.match(scanBuild, /push: false/);
  assert.doesNotMatch(scanBuild, /push: true/);
  assert.ok(
    workflow.indexOf('Scan built image by tag') <
      workflow.indexOf('Publish Docker image to staging tag'),
    'scan must complete before any push',
  );
  assert.ok(
    workflow.indexOf('Publish Docker image to staging tag') <
      workflow.indexOf('Verify staging layers match the scanned image'),
  );
  assert.ok(
    workflow.indexOf('Verify staging layers match the scanned image') <
      workflow.indexOf('Promote verified image to release tag'),
    'release tag must not be created before layer verification',
  );
  assert.ok(
    workflow.indexOf('Promote verified image to release tag') <
      workflow.indexOf('Sign published Docker image'),
  );
  assert.match(publish, /push: true/);
  assert.match(publish, /tags: \$\{\{ steps\.staging\.outputs\.tag \}\}/);
  assert.doesNotMatch(publish, /tags: \$\{\{ steps\.meta\.outputs\.tags \}\}/);
  assert.match(promote, /imagetools create --tag/);
  assert.match(promote, /\$\{STAGING_TAG\}@\$\{DIGEST\}/);
  assert.match(workflow, /Remove unverified staging image/);
  assert.match(scan, /--exit-code 1/);
  assert.match(scan, /trivy image/);
  assert.match(scan, /"\$TAG"/);
  assert.doesNotMatch(scan, /continue-on-error:/);
  assert.match(scan, /scanned-layers\.json/);
  assert.match(verifyLayers, /scanned-layers\.json/);
  assert.match(verifyLayers, /docker-image-layers\.mjs select/);
  assert.match(verifyLayers, /docker-image-layers\.mjs compare/);
  assert.match(report, /if: always\(\)/);
  assert.match(report, /continue-on-error: true/);
  assert.match(report, /No Trivy report was produced/);
});

function verifySource({ local = sha, gated = sha, compareStatus = 'identical', ghFail = false } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'irp-docker-policy-'));
  try {
    writeFileSync(join(directory, 'git'), '#!/bin/sh\nprintf "%s\\n" "$MOCK_LOCAL_SHA"\n', {
      mode: 0o755,
    });
    // Mock `gh api .../compare/<gated>...main --jq .status` (gh applies --jq itself).
    // MOCK_GH_FAIL simulates an API error/rate limit: the step's `set -e` must
    // fail closed before any step output is written.
    writeFileSync(
      join(directory, 'gh'),
      '#!/bin/sh\nif [ "$MOCK_GH_FAIL" = "1" ]; then exit 1; fi\ncase "$*" in *"/compare/"*) printf "%s\\n" "$MOCK_COMPARE_STATUS" ;; *) exit 1 ;; esac\n',
      { mode: 0o755 },
    );
    const output = join(directory, 'output');
    writeFileSync(output, '');
    const step = workflow
      .split('      - name: Verify successful main CI commit\n')[1]
      .split('\n      - name:')[0];
    const script = step.split('        run: |\n')[1].replace(/^ {10}/gm, '');
    const result = spawnSync('bash', ['-c', script], {
      encoding: 'utf8',
      timeout: 3000,
      env: {
        ...process.env,
        PATH: `${directory}:${process.env.PATH}`,
        GITHUB_REPOSITORY: 'nimarahimloo/InternetResiliencePlatform',
        GATED_SHA: gated,
        GITHUB_OUTPUT: output,
        MOCK_LOCAL_SHA: local,
        MOCK_COMPARE_STATUS: compareStatus,
        MOCK_GH_FAIL: ghFail ? '1' : '0',
      },
    });
    assert.equal(result.error, undefined);
    return { code: result.status, output: readFileSync(output, 'utf8'), stderr: result.stderr };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test('publication source must be the gated CI SHA and an ancestor of current main', () => {
  // Identical (gated sha is still main tip) and ahead (main advanced since CI)
  // both publish the gated commit; it is checked out by SHA, not by branch.
  assert.deepEqual(verifySource(), { code: 0, output: `sha=${sha}\nshort_sha=14499f9\n`, stderr: '' });
  assert.equal(verifySource({ compareStatus: 'ahead' }).code, 0);
  // Checkout drift, a rewritten/diverged history, or a gated commit behind
  // main (not an ancestor — e.g. from a force-push) must fail closed.
  for (const mismatch of [
    { local: 'a'.repeat(40) },
    { gated: 'a'.repeat(40) },
    { compareStatus: 'diverged' },
    { compareStatus: 'behind' },
    { compareStatus: '' },
    { ghFail: true },
  ]) {
    const result = verifySource(mismatch);
    assert.equal(result.code, 1, JSON.stringify(mismatch));
    assert.equal(result.output, '');
  }
  assert.match(
    workflow.split('      - name: Checkout gated CI commit\n')[1].split('\n      - name:')[0],
    /ref: \$\{\{ github\.event\.workflow_run\.head_sha \}\}/,
  );
});

const multiArchIndex = {
  manifest: {
    manifests: [
      {
        digest: 'sha256:attest-amd64',
        annotations: { 'vnd.docker.reference.type': 'attestation-manifest' },
        platform: { os: 'linux', architecture: 'amd64' },
      },
      { digest: 'sha256:arm64img', platform: { os: 'linux', architecture: 'arm64' } },
      { digest: 'sha256:amd64img', platform: { os: 'linux', architecture: 'amd64' } },
      {
        digest: 'sha256:attest-unknown',
        annotations: { 'vnd.docker.reference.type': 'attestation-manifest' },
        platform: { os: 'unknown', architecture: 'unknown' },
      },
    ],
  },
};

test('layer selection skips attestations and picks the requested platform', () => {
  assert.equal(selectPlatformManifestDigest(multiArchIndex, 'amd64'), 'sha256:amd64img');
  assert.equal(selectPlatformManifestDigest(multiArchIndex, 'arm64'), 'sha256:arm64img');
  assert.equal(selectPlatformManifestDigest(multiArchIndex, 'riscv64'), null);
});

test('layer selection handles single-manifest output and rejects wrong platforms', () => {
  assert.equal(
    selectPlatformManifestDigest({ manifest: { digest: 'sha256:single' } }, 'amd64'),
    'sha256:single',
  );
  assert.equal(
    selectPlatformManifestDigest(
      { manifest: { manifests: [{ digest: 'sha256:win', platform: { os: 'windows', architecture: 'amd64' } }] } },
      'amd64',
    ),
    null,
  );
  assert.equal(
    selectPlatformManifestDigest(
      {
        manifest: {
          manifests: [
            {
              digest: 'sha256:attest-only',
              annotations: { 'vnd.docker.reference.type': 'attestation-manifest' },
              platform: { os: 'unknown', architecture: 'unknown' },
            },
          ],
        },
      },
      'amd64',
    ),
    null,
  );
  assert.equal(selectPlatformManifestDigest({}, 'amd64'), null);
  assert.equal(selectPlatformManifestDigest(null, 'amd64'), null);
});

test('layer CLI select/compare execute against fixture files', () => {
  const layersScript = fileURLToPath(new URL('./docker-image-layers.mjs', import.meta.url));
  const run = (args) => spawnSync(process.execPath, [layersScript, ...args], { encoding: 'utf8' });
  const directory = mkdtempSync(join(tmpdir(), 'irp-docker-layers-'));
  try {
    const indexFile = join(directory, 'index.json');
    writeFileSync(indexFile, JSON.stringify(multiArchIndex));
    const selected = run(['select', indexFile, 'amd64']);
    assert.equal(selected.status, 0, selected.stderr);
    assert.equal(selected.stdout.trim(), 'sha256:amd64img');
    assert.equal(run(['select', indexFile, 'sparc']).status, 1);

    const layers = (name, value) => {
      const file = join(directory, name);
      writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
      return file;
    };
    const a = layers('a.json', ['sha256:layer1', 'sha256:layer2']);
    const b = layers('b.json', ['sha256:layer1', 'sha256:layer2']);
    const different = layers('different.json', ['sha256:layer1']);
    const malformed = layers('malformed.json', 'not json');
    assert.equal(run(['compare', a, b]).status, 0);
    assert.equal(run(['compare', a, different]).status, 1);
    assert.equal(run(['compare', a, malformed]).status, 1);
    assert.equal(run(['compare', a, layers('notarray.json', { layers: [] })]).status, 1);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('an environment flag claiming certification cannot authorize latest', () => {
  const result = spawnSync(process.execPath, ['scripts/docker-publication-policy.mjs'], {
    encoding: 'utf8',
    env: {
      ...process.env,
      IMAGE: image,
      SOURCE_SHA: sha,
      TAGS: `${image}:latest`,
      PRODUCTION_CERTIFIED: 'true',
      CI_GATE_PASSED: 'true',
    },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Latest promotion is BLOCKED/);
});
