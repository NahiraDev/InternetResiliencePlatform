import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { diagnoseLinuxProvisioning, type LinuxProvisioningHost } from './linux-provisioning.js';

const KEY = 'A'.repeat(43) + '=';
const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));
const credentials = (content?: string, mode = 0o600) => {
  const dir = mkdtempSync(join(tmpdir(), 'irp-cred-'));
  dirs.push(dir);
  if (content !== undefined) {
    writeFileSync(join(dir, 'wg-key'), content);
    chmodSync(join(dir, 'wg-key'), mode);
  }
  return dir;
};
const host = (over: Partial<{ caps: string; tools: string[]; kernelFiles: string[] }> = {}): LinuxProvisioningHost => {
  const kernelFiles = over.kernelFiles ?? ['/sys/module/wireguard'];
  return {
    readFile: (p) => (p === '/proc/self/status' ? `CapEff:\t${over.caps ?? '0000000000001000'}\n` : undefined),
    exists: (p) => kernelFiles.includes(p),
    isExecutable: async (p) => (over.tools ?? ['wg', 'ip']).some((t) => p.endsWith(`/${t}`)),
    kernelRelease: () => '6.12.0-test',
  };
};
const base = (dir: string | undefined) => ({
  env: { IRP_TUNNEL_ENABLED: '1', IRP_GATEWAY_SELECTION_ENABLED: '1', PATH: '/usr/bin', ...(dir ? { CREDENTIALS_DIRECTORY: dir } : {}) },
  configurationErrors: [],
  credentialRef: 'wg-key',
  liveActive: true,
});

describe('diagnoseLinuxProvisioning', () => {
  it('checks nothing and is ready when no tunnel or gateway was requested', async () => {
    expect(await diagnoseLinuxProvisioning({ env: {}, configurationErrors: [], liveActive: false }, host({ tools: [] })))
      .toEqual({ requested: false, ready: true, problems: [], warnings: [] });
  });

  it('is ready when everything is provisioned', async () => {
    expect(await diagnoseLinuxProvisioning(base(credentials(`${KEY}\n`)), host())).toMatchObject({ requested: true, ready: true, problems: [] });
  });

  it.each([
    ['a missing credentials directory', undefined, 'credentials-directory-missing'],
    ['a missing credential', credentials(), 'credential-unavailable'],
  ])('reports %s', async (_n, dir, code) => {
    const report = await diagnoseLinuxProvisioning(base(dir), host());
    expect(report.ready).toBe(false);
    expect(report.problems.map((p) => p.code)).toContain(code);
  });

  it('reports an unsafe or invalid credential without ever echoing its content', async () => {
    const readable = await diagnoseLinuxProvisioning(base(credentials(KEY, 0o644)), host());
    expect(readable.problems[0]).toMatchObject({ code: 'credential-unavailable' });
    const garbage = await diagnoseLinuxProvisioning(base(credentials('not-a-key-SECRETVALUE')), host());
    expect(garbage.problems[0]!.message).toMatch(/valid private key/);
    expect(JSON.stringify([readable, garbage])).not.toContain('SECRETVALUE');
    expect(JSON.stringify(readable)).not.toContain(KEY);
  });

  it('reports missing tools, capability and kernel support', async () => {
    const report = await diagnoseLinuxProvisioning(base(credentials(KEY)), host({ tools: ['ip'], caps: '0', kernelFiles: ['/lib/modules/6.12.0-test'] }));
    expect(report.problems.map((p) => [p.code, p.message.split(' ')[0]])).toEqual([
      ['tool-missing', 'wg'],
      ['capability-missing', 'CAP_NET_ADMIN'],
      ['wireguard-unavailable', 'kernel'],
    ]);
    expect(report.problems[0]!.message).toContain('wireguard-tools');
  });

  it('only warns when WireGuard support cannot be confirmed (container: no module tree)', async () => {
    const report = await diagnoseLinuxProvisioning(base(credentials(KEY)), host({ kernelFiles: [] }));
    expect(report.ready).toBe(true);
    expect(report.warnings.join()).toMatch(/could not be confirmed/);
  });

  it('accepts a module file on disk and carries configuration errors through', async () => {
    const report = await diagnoseLinuxProvisioning(
      { ...base(credentials(KEY)), configurationErrors: ['tunnel: IRP_WIREGUARD_ENDPOINT_HOST is required when IRP_TUNNEL_ENABLED=1'] },
      host({ kernelFiles: ['/lib/modules/6.12.0-test/kernel/drivers/net/wireguard/wireguard.ko.xz'] }),
    );
    expect(report.problems).toEqual([{ code: 'invalid-configuration', message: expect.stringContaining('ENDPOINT_HOST') }]);
  });

  it('warns, without failing, when live mutation is not authorized', async () => {
    const report = await diagnoseLinuxProvisioning({ ...base(credentials(KEY)), liveActive: false }, host());
    expect(report.ready).toBe(true);
    expect(report.warnings.join()).toMatch(/never established/);
  });
});
