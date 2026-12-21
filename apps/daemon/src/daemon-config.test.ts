import { describe, expect, it } from 'vitest';
import {
  DaemonConfigError,
  resolveCapacityDestinationTransferBytes,
  resolveControlSocketMode,
  resolveControlSocketPath,
  resolveRuntimeMode,
  resolveStateDirectory,
} from './daemon-config.js';

describe('resolveRuntimeMode', () => {
  it('defaults to safe with no live mutation', () => {
    expect(resolveRuntimeMode({})).toEqual({ mode: 'safe', liveRouteMutation: false });
  });
  it('refuses live without the second opt-in', () => {
    expect(() => resolveRuntimeMode({ IRP_RUNTIME_MODE: 'live' })).toThrow(DaemonConfigError);
    expect(() =>
      resolveRuntimeMode({ IRP_RUNTIME_MODE: 'live', IRP_ENABLE_LIVE_ROUTE_MUTATION: '1' }),
    ).toThrow(DaemonConfigError);
  });
  it('enables live only with both opt-ins', () => {
    expect(
      resolveRuntimeMode({ IRP_RUNTIME_MODE: 'live', IRP_ENABLE_LIVE_ROUTE_MUTATION: 'true' }),
    ).toEqual({ mode: 'live', liveRouteMutation: true });
  });
  it('does not enable live from the second flag alone', () => {
    expect(resolveRuntimeMode({ IRP_ENABLE_LIVE_ROUTE_MUTATION: 'true' }).liveRouteMutation).toBe(
      false,
    );
  });
  it('rejects unknown modes', () => {
    expect(() => resolveRuntimeMode({ IRP_RUNTIME_MODE: 'yolo' })).toThrow(
      /safe, simulation or live/,
    );
  });
});

describe('resolveStateDirectory / resolveControlSocketPath', () => {
  it('honours explicit overrides', () => {
    expect(resolveStateDirectory({ IRP_STATE_DIR: '/x' })).toBe('/x');
    expect(resolveControlSocketPath({ IRP_CONTROL_SOCKET: '/y.sock' })).toBe('/y.sock');
    expect(resolveControlSocketPath({ IRP_CONTROL_SOCKET: 'disabled' })).toBeUndefined();
  });
  it('uses system paths for root and per-user paths otherwise', () => {
    expect(resolveStateDirectory({}, { uid: 0 })).toBe('/var/lib/irp');
    expect(resolveControlSocketPath({}, { uid: 0, systemSocketExists: () => false })).toBe(
      '/run/irp/irp.sock',
    );
    expect(resolveStateDirectory({ HOME: '/home/u' }, { uid: 1000 })).toBe(
      '/home/u/.local/state/irp',
    );
    expect(
      resolveControlSocketPath(
        { XDG_RUNTIME_DIR: '/run/user/1000' },
        { uid: 1000, systemSocketExists: () => false },
      ),
    ).toBe('/run/user/1000/irp/irp.sock');
  });
  it('prefers the system socket when one exists, for any uid (packaged install)', () => {
    expect(
      resolveControlSocketPath(
        { XDG_RUNTIME_DIR: '/run/user/1000' },
        { uid: 1000, systemSocketExists: () => true },
      ),
    ).toBe('/run/irp/irp.sock');
    // An explicit env path still wins over the system socket.
    expect(
      resolveControlSocketPath(
        { IRP_CONTROL_SOCKET: '/y.sock' },
        { uid: 1000, systemSocketExists: () => true },
      ),
    ).toBe('/y.sock');
  });
  it('is off under test unless a directory is named', () => {
    expect(resolveStateDirectory({ VITEST: 'true' }, { uid: 0 })).toBeUndefined();
    expect(resolveControlSocketPath({ VITEST: 'true' }, { uid: 0 })).toBeUndefined();
  });
});

describe('resolveCapacityDestinationTransferBytes', () => {
  it('is unset unless explicitly configured', () => {
    expect(resolveCapacityDestinationTransferBytes({})).toBeUndefined();
    expect(resolveCapacityDestinationTransferBytes({ IRP_CAPACITY_DESTINATION_TRANSFER_BYTES: '  ' })).toBeUndefined();
  });
  it('accepts 0 and bounded positive integers', () => {
    expect(
      resolveCapacityDestinationTransferBytes({ IRP_CAPACITY_DESTINATION_TRANSFER_BYTES: '0' }),
    ).toBe(0);
    expect(
      resolveCapacityDestinationTransferBytes({ IRP_CAPACITY_DESTINATION_TRANSFER_BYTES: '1048576' }),
    ).toBe(1_048_576);
  });
  it('rejects malformed, negative and oversized values', () => {
    for (const raw of ['-1', '1.5', '1e6', '16MiB', String(16 * 1024 * 1024 + 1)]) {
      expect(() =>
        resolveCapacityDestinationTransferBytes({
          IRP_CAPACITY_DESTINATION_TRANSFER_BYTES: raw,
        }),
      ).toThrow(DaemonConfigError);
    }
  });
});

describe('resolveControlSocketMode', () => {
  it('defaults to owner-only 0600', () => {
    expect(resolveControlSocketMode({})).toBe(0o600);
  });
  it('accepts the packaged group-access mode 0660', () => {
    expect(resolveControlSocketMode({ IRP_CONTROL_SOCKET_MODE: '0660' })).toBe(0o660);
    expect(resolveControlSocketMode({ IRP_CONTROL_SOCKET_MODE: '660' })).toBe(0o660);
  });
  it('rejects malformed modes and modes that lock out the owner', () => {
    expect(() => resolveControlSocketMode({ IRP_CONTROL_SOCKET_MODE: 'banana' })).toThrow(
      DaemonConfigError,
    );
    expect(() => resolveControlSocketMode({ IRP_CONTROL_SOCKET_MODE: '0777' })).not.toThrow();
    expect(() => resolveControlSocketMode({ IRP_CONTROL_SOCKET_MODE: '0440' })).toThrow(
      /owner read\+write/,
    );
    expect(() => resolveControlSocketMode({ IRP_CONTROL_SOCKET_MODE: '10660' })).toThrow(
      DaemonConfigError,
    );
  });
});
