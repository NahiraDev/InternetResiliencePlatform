import { describe, expect, it } from 'vitest';
import { openSystemConfiguration } from '../src/native/system-configuration.js';
import type { FfiNapiModule } from '../src/native/ffi.js';

describe('SystemConfiguration native loading', () => {
  it('opens the exact extensionless framework binary instead of appending .dylib', () => {
    const opened: Array<{ path: string; mode: number | undefined }> = [];
    class DynamicLibrary {
      constructor(path: string, mode?: number) {
        opened.push({ path, mode });
      }
      static readonly FLAGS = { RTLD_NOW: 2 };
    }
    let bound: unknown;
    const ffi = {
      DynamicLibrary,
      Library: (library: unknown, methods: Record<string, [string, string[]]>) => {
        bound = { library, methods };
        return { bound: true };
      },
    } as unknown as FfiNapiModule;

    expect(openSystemConfiguration(ffi)).toEqual({ bound: true });
    expect(opened).toEqual([
      {
        path: '/System/Library/Frameworks/SystemConfiguration.framework/SystemConfiguration',
        mode: 2,
      },
    ]);
    expect(bound).toMatchObject({ library: expect.any(DynamicLibrary) });
  });
});
