import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'scripts', 'irp-provision-wireguard-key.sh');
const PRIVATE = 'GBCpq1ahvOlA2bd3pIoBIGnbbAS1qXs8mG4Vv3dqhHM=';
const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

/** A fake `wg` that records its argv, so the test can prove no key was ever passed on it. */
const setup = () => {
  const dir = mkdtempSync(join(tmpdir(), 'irp-prov-'));
  dirs.push(dir);
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(
    join(bin, 'wg'),
    `#!/bin/sh\necho "$@" >> '${join(dir, 'wg.argv')}'\ncase "$1" in genkey) echo '${PRIVATE}' ;; pubkey) cat >/dev/null; echo 'PUBLICKEYPUBLICKEYPUBLICKEYPUBLICKEYPUBLIC1=' ;; esac\n`,
  );
  chmodSync(join(bin, 'wg'), 0o755);
  const store = join(dir, 'credstore');
  const run = (args: string[], input = '') =>
    spawnSync('sh', [SCRIPT, ...args], {
      input,
      encoding: 'utf8',
      env: { PATH: `${bin}:${process.env.PATH}`, IRP_CREDSTORE_DIR: store },
    });
  return { dir, store, run };
};

describe('irp-provision-wireguard-key', () => {
  it('is valid shell', () => {
    expect(() => execFileSync('sh', ['-n', SCRIPT])).not.toThrow();
  });

  it('imports a key from stdin privately and prints only the public key', () => {
    const { dir, store, run } = setup();
    const result = run([], `${PRIVATE}\n`);
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe('PUBLICKEYPUBLICKEYPUBLICKEYPUBLICKEYPUBLIC1=');
    expect(result.stdout + result.stderr).not.toContain(PRIVATE);
    const file = join(store, 'irp-wireguard-key');
    expect(readFileSync(file, 'utf8')).toBe(`${PRIVATE}\n`);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(store).mode & 0o777).toBe(0o700);
    expect(readdirSync(store)).toEqual(['irp-wireguard-key']);
    expect(readFileSync(join(dir, 'wg.argv'), 'utf8')).not.toContain(PRIVATE);
  });

  it('generates a key and never shows the private half', () => {
    const { store, run } = setup();
    const result = run(['--generate']);
    expect(result.status).toBe(0);
    expect(result.stdout + result.stderr).not.toContain(PRIVATE);
    expect(readFileSync(join(store, 'irp-wireguard-key'), 'utf8')).toBe(`${PRIVATE}\n`);
  });

  it('keeps an existing credential unless forced', () => {
    const { store, run } = setup();
    run([], `${PRIVATE}\n`);
    const other = 'B'.repeat(43) + '=';
    const refused = run([], `${other}\n`);
    expect(refused.status).toBe(3);
    expect(readFileSync(join(store, 'irp-wireguard-key'), 'utf8')).toBe(`${PRIVATE}\n`);
    expect(run(['--force'], `${other}\n`).status).toBe(0);
    expect(readFileSync(join(store, 'irp-wireguard-key'), 'utf8')).toBe(`${other}\n`);
  });

  it.each([['garbage', 'not a key\n'], ['empty', ''], ['too short', 'AAAA=\n']])('rejects %s without writing', (_n, input) => {
    const { store, run } = setup();
    const result = run([], input);
    expect(result.status).toBe(1);
    expect(existsSync(join(store, 'irp-wireguard-key'))).toBe(false);
  });

  it('rejects a credential name that is not a plain name', () => {
    const { run } = setup();
    expect(run(['--name', '../escape'], `${PRIVATE}\n`).status).toBe(2);
    expect(run(['--name', 'a.b'], `${PRIVATE}\n`).status).toBe(2);
  });
});
