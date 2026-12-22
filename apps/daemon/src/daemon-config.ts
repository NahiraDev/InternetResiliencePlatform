/**
 * Resolution of daemon paths and execution mode from the environment.
 *
 * These are pure functions of `env` and the platform so they can be tested without touching the
 * filesystem. Live network mutation needs two independent opt-ins, mirroring the Linux client:
 * a single stray variable can never switch the daemon from observing to changing the host.
 */

import type { RuntimeMode } from '@irp/resilience-runtime';

export interface DaemonEnvironment {
  readonly [key: string]: string | undefined;
}

export interface DaemonModeResolution {
  readonly mode: RuntimeMode;
  readonly liveRouteMutation: boolean;
}

export class DaemonConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DaemonConfigError';
  }
}

/**
 * `IRP_RUNTIME_MODE` is `safe` (default), `simulation` or `live`. `live` is refused unless
 * `IRP_ENABLE_LIVE_ROUTE_MUTATION=true` is also set, so a typo or a copied unit file cannot
 * start mutating routes silently.
 */
export const resolveRuntimeMode = (env: DaemonEnvironment): DaemonModeResolution => {
  const raw = (env.IRP_RUNTIME_MODE ?? 'safe').trim().toLowerCase();
  if (raw !== 'safe' && raw !== 'simulation' && raw !== 'live')
    throw new DaemonConfigError(`IRP_RUNTIME_MODE must be safe, simulation or live, got: ${raw}`);
  if (raw === 'live' && env.IRP_ENABLE_LIVE_ROUTE_MUTATION !== 'true')
    throw new DaemonConfigError(
      'IRP_RUNTIME_MODE=live also requires IRP_ENABLE_LIVE_ROUTE_MUTATION=true',
    );
  return { mode: raw, liveRouteMutation: raw === 'live' };
};

export { resolveControlSocketPath, resolveStateDirectory } from '@irp/resilience-runtime';

/**
 * `IRP_CONTROL_SOCKET_MODE` is an octal permission string for the control socket
 * (default `0600`, owner-only). The packaged systemd unit sets `0660` together
 * with a group-traversable runtime directory, granting CLI access to members of
 * the `irp` group (operators) while state files stay owner-only. The owner must
 * always keep read+write, or the daemon itself could be locked out of its socket.
 */
/**
 * `IRP_CAPACITY_DESTINATION_TRANSFER_BYTES` bounds the response-body transfer used to measure
 * egress throughput during capacity provisioning verification (issue #463 gate G6). It is an
 * optional non-negative integer up to 16 MiB, matching the probe's own bound; unset means the
 * probe performs its ordinary bounded-time GET without issuing a Range request. An invalid
 * value fails daemon startup closed instead of silently running an unbounded transfer.
 */
const MAX_CAPACITY_DESTINATION_TRANSFER_BYTES = 16 * 1024 * 1024;
export const resolveCapacityDestinationTransferBytes = (
  env: DaemonEnvironment,
): number | undefined => {
  const raw = env.IRP_CAPACITY_DESTINATION_TRANSFER_BYTES?.trim();
  if (raw === undefined || raw === '') return undefined;
  if (!/^\d+$/.test(raw))
    throw new DaemonConfigError(
      `IRP_CAPACITY_DESTINATION_TRANSFER_BYTES must be a non-negative integer, got: ${raw}`,
    );
  const bytes = Number(raw);
  if (!Number.isSafeInteger(bytes) || bytes > MAX_CAPACITY_DESTINATION_TRANSFER_BYTES)
    throw new DaemonConfigError(
      `IRP_CAPACITY_DESTINATION_TRANSFER_BYTES must be at most ${MAX_CAPACITY_DESTINATION_TRANSFER_BYTES}, got: ${raw}`,
    );
  return bytes;
};

export const resolveControlSocketMode = (env: DaemonEnvironment): number => {
  const raw = (env.IRP_CONTROL_SOCKET_MODE ?? '0600').trim();
  if (!/^[0-7]{3,4}$/.test(raw))
    throw new DaemonConfigError(
      `IRP_CONTROL_SOCKET_MODE must be an octal mode like 0600 or 0660, got: ${raw}`,
    );
  const mode = Number.parseInt(raw, 8);
  if ((mode & ~0o777) !== 0)
    throw new DaemonConfigError(
      `IRP_CONTROL_SOCKET_MODE must not set bits beyond 0777, got: ${raw}`,
    );
  if ((mode & 0o600) !== 0o600)
    throw new DaemonConfigError(
      `IRP_CONTROL_SOCKET_MODE must keep owner read+write (0600 bits), got: ${raw}`,
    );
  return mode;
};
