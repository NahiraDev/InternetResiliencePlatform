#!/usr/bin/env node
/**
 * Assemble relocatable, self-contained trees for the IRP daemon and CLI:
 *
 *   <target>/daemon/{package.json,config,dist,node_modules}
 *   <target>/cli/{package.json,config,dist,node_modules}
 *
 * `pnpm deploy --legacy` cannot be used here: it links workspace packages back
 * into the build checkout and resolves registry versions afresh. Instead this
 * installs the repository lockfile (frozen) into a throwaway copy of the
 * workspace with a flat node_modules, then copies only what each app can reach
 * at runtime. The result contains no symlinks at all.
 *
 * Usage: node scripts/assemble-linux-daemon-package.mjs <target-dir>
 * Requires: built workspace (@irp/daemon... and @irp/cli...) and pnpm.
 */
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const APPS = ['daemon', 'cli'];

const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));

/** name -> repository-relative directory for every workspace package. */
const workspaceIndex = (root) => {
  const index = new Map();
  for (const group of ['apps', 'packages']) {
    for (const entry of readdirSync(join(root, group))) {
      const manifest = join(root, group, entry, 'package.json');
      if (existsSync(manifest)) index.set(readJson(manifest).name, join(group, entry));
    }
  }
  return index;
};

/** Node's lookup: the nearest node_modules/<name> walking up to the stage root. */
const lookup = (stage, from, name) => {
  for (let dir = from; ; dir = dirname(dir)) {
    const candidate = join(dir, 'node_modules', name);
    if (existsSync(join(candidate, 'package.json'))) return candidate;
    if (dir === stage || dir === dirname(dir)) return null;
  }
};

/**
 * Every directory an app needs at runtime, as a map of destination (relative to
 * the app's install directory) -> source directory in the staged workspace.
 * A missing required dependency is an error; missing optional ones are not.
 */
export const planAppTree = (stage, workspace, appDir) => {
  const appRoot = join(stage, appDir);
  const plan = new Map();
  const seen = new Set();

  const destinationFor = (source) => {
    const [group, entry, ...rest] = relative(stage, source).split(sep);
    if (group === 'node_modules') return relative(stage, source);
    // A dependency nested under the app itself sits at the app's top level.
    if (join(group, entry) === appDir) return rest.join(sep);
    const owner = readJson(join(stage, group, entry, 'package.json')).name;
    return join('node_modules', owner, ...rest);
  };

  const visit = (dir) => {
    if (seen.has(dir)) return;
    seen.add(dir);
    const manifest = readJson(join(dir, 'package.json'));
    const optional = new Set(Object.keys(manifest.optionalDependencies ?? {}));
    const peers = Object.keys(manifest.peerDependencies ?? {}).filter(
      (name) => !manifest.peerDependenciesMeta?.[name]?.optional,
    );
    for (const name of new Set([
      ...Object.keys(manifest.dependencies ?? {}),
      ...optional,
      ...peers,
    ])) {
      let source;
      if (workspace.has(name)) {
        source = join(stage, workspace.get(name));
      } else {
        source = lookup(stage, dir, name);
      }
      if (!source) {
        if (optional.has(name) || peers.includes(name)) continue;
        throw new Error(`${manifest.name}: required dependency ${name} is not installed`);
      }
      const destination = workspace.has(name) ? join('node_modules', name) : destinationFor(source);
      const existing = plan.get(destination);
      if (existing && existing !== source) {
        throw new Error(`conflicting copies of ${destination}: ${existing} and ${source}`);
      }
      plan.set(destination, source);
      visit(source);
    }
  };

  visit(appRoot);
  return plan;
};

const isTestArtifact = (path) => /\.test\.[^/\\]+$/.test(path);

/** Our own packages ship their manifest and built output only. */
const copyBuilt = (source, destination) => {
  if (!existsSync(join(source, 'dist'))) throw new Error(`${source} is not built (no dist/)`);
  mkdirSync(destination, { recursive: true });
  cpSync(join(source, 'package.json'), join(destination, 'package.json'));
  cpSync(join(source, 'dist'), join(destination, 'dist'), {
    recursive: true,
    filter: (path) => !isTestArtifact(path),
  });
};

/** Registry packages ship whole; their nested dependencies are planned separately. */
const copyExternal = (source, destination) => {
  cpSync(source, destination, {
    recursive: true,
    dereference: true,
    filter: (path) => path === source || basename(path) !== 'node_modules',
  });
};

export const assemble = (root, target) => {
  const workspace = workspaceIndex(root);
  const stage = mkdtempSync(join(tmpdir(), 'irp-daemon-package-'));
  try {
    for (const file of ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml']) {
      cpSync(join(root, file), join(stage, file));
    }
    // patch files are part of the install inputs: the frozen lockfile records their hash
    // and pnpm reads them by path from the staged workspace.
    if (existsSync(join(root, 'patches'))) {
      cpSync(join(root, 'patches'), join(stage, 'patches'), { recursive: true });
    }
    for (const dir of workspace.values()) {
      mkdirSync(join(stage, dir), { recursive: true });
      cpSync(join(root, dir, 'package.json'), join(stage, dir, 'package.json'));
      if (existsSync(join(root, dir, 'dist'))) {
        cpSync(join(root, dir, 'dist'), join(stage, dir, 'dist'), { recursive: true });
      }
    }
    execFileSync(
      'pnpm',
      [
        'install',
        '--prod',
        '--frozen-lockfile',
        '--ignore-scripts',
        '--prefer-offline',
        '--config.node-linker=hoisted',
      ],
      { cwd: stage, stdio: ['ignore', 'inherit', 'inherit'], env: { ...process.env, CI: 'true' } },
    );

    rmSync(target, { recursive: true, force: true });
    for (const app of APPS) {
      const appDir = join('apps', app);
      const destinationRoot = join(target, app);
      copyBuilt(join(stage, appDir), destinationRoot);
      // @irp/config finds these by walking up from its own install directory;
      // without them neither app can load its configuration outside a checkout.
      cpSync(join(root, 'config'), join(destinationRoot, 'config'), { recursive: true });
      const plan = planAppTree(stage, workspace, appDir);
      const ownSources = new Set([...workspace.values()].map((dir) => join(stage, dir)));
      // Sorted, so a parent is always copied before anything nested inside it.
      for (const destination of [...plan.keys()].sort()) {
        const source = plan.get(destination);
        const copy = ownSources.has(source) ? copyBuilt : copyExternal;
        copy(source, join(destinationRoot, destination));
      }
      console.log(`assembled ${app}: ${plan.size} runtime packages`);
    }
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const target = process.argv[2];
  if (!target) {
    console.error('usage: assemble-linux-daemon-package.mjs <target-dir>');
    process.exit(2);
  }
  assemble(join(dirname(fileURLToPath(import.meta.url)), '..'), resolve(target));
}
