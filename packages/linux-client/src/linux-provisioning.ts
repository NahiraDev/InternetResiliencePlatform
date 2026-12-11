import { constants as fsConstants, existsSync, readFileSync } from 'node:fs';
import { access } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { release } from 'node:os';
import { SystemdWireGuardCredentialStore } from './linux-wireguard.js';

/** CAP_NET_ADMIN is capability number 12. */
const CAP_NET_ADMIN_BIT = 12n;

export type ProvisioningProblemCode =
  | 'invalid-configuration'
  | 'credentials-directory-missing'
  | 'credential-unavailable'
  | 'tool-missing'
  | 'capability-missing'
  | 'wireguard-unavailable'
  | 'not-live';

export interface ProvisioningProblem {
  readonly code: ProvisioningProblemCode;
  /** Actionable and free of key material. */
  readonly message: string;
}

export interface LinuxProvisioningReport {
  /** The operator asked for a tunnel or a gateway; nothing is checked otherwise. */
  readonly requested: boolean;
  readonly ready: boolean;
  readonly problems: readonly ProvisioningProblem[];
  readonly warnings: readonly string[];
}

export interface LinuxProvisioningHost {
  readFile(path: string): string | undefined;
  exists(path: string): boolean;
  isExecutable(path: string): Promise<boolean>;
  kernelRelease(): string;
}

const realHost: LinuxProvisioningHost = {
  readFile: (path) => {
    try {
      return readFileSync(path, 'utf8');
    } catch {
      return undefined;
    }
  },
  exists: (path) => existsSync(path),
  isExecutable: (path) =>
    access(path, fsConstants.X_OK).then(
      () => true,
      () => false,
    ),
  kernelRelease: () => release(),
};

const effectiveCapabilities = (host: LinuxProvisioningHost): bigint | undefined => {
  const match = /^CapEff:\s*([0-9a-fA-F]+)$/m.exec(host.readFile('/proc/self/status') ?? '');
  return match ? BigInt(`0x${match[1]}`) : undefined;
};

/**
 * Read-only preflight for WireGuard gateway mode. It reports what is missing so the operator can
 * fix the installation; it changes nothing and never reads a secret into a message. A wrong or
 * missing piece is a problem, not a reason to enable something else.
 */
export async function diagnoseLinuxProvisioning(
  input: {
    readonly env: Readonly<Record<string, string | undefined>>;
    /** Errors already found while parsing the IRP_WIREGUARD_* / IRP_GATEWAY_* variables. */
    readonly configurationErrors: readonly string[];
    readonly credentialRef?: string | undefined;
    readonly liveActive: boolean;
  },
  host: LinuxProvisioningHost = realHost,
): Promise<LinuxProvisioningReport> {
  const { env } = input;
  const requested =
    env.IRP_TUNNEL_ENABLED === '1' ||
    ['1', 'true', 'yes', 'on'].includes((env.IRP_GATEWAY_SELECTION_ENABLED ?? '').trim().toLowerCase());
  if (!requested) return { requested, ready: true, problems: [], warnings: [] };

  const problems: ProvisioningProblem[] = input.configurationErrors.map((message) => ({
    code: 'invalid-configuration',
    message,
  }));
  const warnings: string[] = [];

  if (input.credentialRef) {
    const directory = env.CREDENTIALS_DIRECTORY?.trim();
    if (!directory)
      problems.push({
        code: 'credentials-directory-missing',
        message:
          'CREDENTIALS_DIRECTORY is not set: the WireGuard key is delivered by systemd. Place it in /etc/credstore ' +
          `as "${input.credentialRef}" (root, mode 0600) and restart irp-daemon`,
      });
    else
      try {
        await new SystemdWireGuardCredentialStore(directory).getPrivateKey(input.credentialRef);
      } catch (error) {
        const reason = error instanceof Error ? error.message : 'unreadable';
        problems.push({
          code: 'credential-unavailable',
          message: `${reason}. Provision the key as the systemd credential "${input.credentialRef}" ` +
            '(see docs/operations/debian-wireguard-gateway.md)',
        });
      }
  }

  const path = (env.PATH ?? '/usr/sbin:/usr/bin:/sbin:/bin').split(delimiter).filter(Boolean);
  for (const tool of ['wg', 'ip'] as const) {
    let found = false;
    for (const dir of path) if (await host.isExecutable(join(dir, tool))) { found = true; break; }
    if (!found)
      problems.push({
        code: 'tool-missing',
        message: `${tool} was not found on PATH (${tool === 'wg' ? 'package wireguard-tools' : 'package iproute2'})`,
      });
  }

  const capabilities = effectiveCapabilities(host);
  if (capabilities === undefined) warnings.push('effective capabilities could not be read from /proc/self/status');
  else if ((capabilities & (1n << CAP_NET_ADMIN_BIT)) === 0n)
    problems.push({
      code: 'capability-missing',
      message:
        'CAP_NET_ADMIN is not available to the daemon: creating the WireGuard interface and routes is impossible. ' +
        'Run it through the packaged irp-daemon.service (AmbientCapabilities=CAP_NET_ADMIN)',
    });

  const kernel = host.kernelRelease();
  const wireguardKnown =
    host.exists('/sys/module/wireguard') ||
    ['.ko', '.ko.xz', '.ko.zst', '.ko.gz'].some((ext) =>
      host.exists(`/lib/modules/${kernel}/kernel/drivers/net/wireguard/wireguard${ext}`),
    );
  if (!wireguardKnown) {
    const builtin = host.readFile(`/lib/modules/${kernel}/modules.builtin`) ?? '';
    if (/(^|\/)wireguard\.ko$/m.test(builtin)) {
      // built into the kernel
    } else if (host.exists(`/lib/modules/${kernel}`)) {
      // The module tree is visible and has no WireGuard: it cannot be loaded on demand either.
      problems.push({
        code: 'wireguard-unavailable',
        message: `kernel ${kernel} has no WireGuard support (module wireguard not found); install a kernel with it`,
      });
    } else {
      // A container shares the host kernel and has no module tree: absence of evidence only. The
      // module loads on first use (CAP_NET_ADMIN is enough), so do not block on a guess.
      warnings.push(
        `WireGuard kernel support could not be confirmed for ${kernel} (no module tree visible); ` +
          'if creating the interface fails, load the wireguard module on the host',
      );
    }
  }

  if (!input.liveActive)
    warnings.push(
      'live mutation is not authorized (IRP_RUNTIME_MODE=live and IRP_ENABLE_LIVE_ROUTE_MUTATION=true): ' +
        'the gateway is observed and evaluated but never established',
    );

  return { requested, ready: problems.length === 0, problems, warnings };
}
