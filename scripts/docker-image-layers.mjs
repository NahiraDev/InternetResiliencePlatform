#!/usr/bin/env node
/**
 * Layer-identity checks for the Docker publication workflow.
 *
 * The workflow publishes to a staging tag first, then uses this script to
 * prove the published image is exactly the image that passed the Trivy scan
 * (same layer diff_ids) before the release tag is created. Keeping the
 * manifest-selection logic here (instead of inline jq in YAML) lets
 * docker-publication-policy.test.mjs execute it against fixtures.
 *
 * Usage:
 *   node scripts/docker-image-layers.mjs select <imagetools-index.json> <arch>
 *     Prints the linux/<arch> image manifest digest from
 *     `docker buildx imagetools inspect --format '{{json .}}'` output.
 *     Attestation manifests are skipped. Exits 1 when none matches.
 *   node scripts/docker-image-layers.mjs compare <scanned.json> <published.json>
 *     Both files contain a JSON array of layer digests (diff_ids). Exits 0
 *     when they are identical, 1 otherwise (or on malformed input).
 */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/**
 * @param {unknown} index parsed `imagetools inspect --format '{{json .}}'`
 * @param {string} arch e.g. 'amd64'
 * @returns {string | null} digest of the linux/<arch> image manifest
 */
export const selectPlatformManifestDigest = (index, arch) => {
  const manifest = index && typeof index === 'object' ? index.manifest : undefined;
  if (!manifest || typeof manifest !== 'object') return null;
  const manifests = Array.isArray(manifest.manifests) ? manifest.manifests : [manifest];
  const candidates = manifests.filter(
    (m) => m && typeof m === 'object' && (m.annotations?.['vnd.docker.reference.type'] ?? '') !== 'attestation-manifest',
  );
  const match = candidates.find(
    (m) => !m.platform || (m.platform.os === 'linux' && m.platform.architecture === arch),
  );
  return typeof match?.digest === 'string' && match.digest ? match.digest : null;
};

/**
 * @param {unknown} value parsed JSON that must be an array of strings
 * @returns {string[]} the validated array
 */
export const asLayerList = (value) => {
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) {
    throw new Error('expected a JSON array of layer digest strings');
  }
  return value;
};

const fail = (message) => {
  console.error(`::error::${message}`);
  process.exit(1);
};

const main = (argv) => {
  const [command, ...args] = argv;
  if (command === 'select') {
    const [indexFile, arch] = args;
    if (!indexFile || !arch) fail('usage: select <imagetools-index.json> <arch>');
    let index;
    try {
      index = JSON.parse(readFileSync(indexFile, 'utf8'));
    } catch (error) {
      fail(`cannot read index ${indexFile}: ${error.message}`);
    }
    const digest = selectPlatformManifestDigest(index, arch);
    if (!digest) fail(`no linux/${arch} image manifest found in ${indexFile} (attestations excluded)`);
    console.log(digest);
    return;
  }
  if (command === 'compare') {
    const [scannedFile, publishedFile] = args;
    if (!scannedFile || !publishedFile) fail('usage: compare <scanned.json> <published.json>');
    let scanned;
    let published;
    try {
      scanned = asLayerList(JSON.parse(readFileSync(scannedFile, 'utf8')));
      published = asLayerList(JSON.parse(readFileSync(publishedFile, 'utf8')));
    } catch (error) {
      fail(`cannot read layer lists: ${error.message}`);
    }
    if (JSON.stringify(scanned) !== JSON.stringify(published)) {
      fail(
        `layer mismatch: scanned=${JSON.stringify(scanned)} published=${JSON.stringify(published)}`,
      );
    }
    console.log('layers match');
    return;
  }
  fail(`unknown command ${command ?? ''}; expected 'select' or 'compare'`);
};

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) main(process.argv.slice(2));
