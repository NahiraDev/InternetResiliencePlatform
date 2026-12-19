import { describe, expect, it } from 'vitest';
import {
  CORE_FOUNDATION_METHODS,
  SYSTEM_CONFIGURATION_METHODS,
  buildInterfaceEnumerationScript,
  discoverInterfaces,
  openCoreFoundation,
  openSystemConfiguration,
  parseInterfaceArray,
} from '../src/native/system-configuration.js';
import type { FfiNapiModule } from '../src/native/ffi.js';

const mockFfi = () => {
  const opened: Array<{ path: string; mode: number | undefined }> = [];
  const bound: Array<{ library: unknown; table: Record<string, [string, string[]]> }> = [];
  class DynamicLibrary {
    constructor(path: string, mode?: number) {
      opened.push({ path, mode });
    }
    static readonly FLAGS = { RTLD_NOW: 2 };
  }
  const ffi = {
    DynamicLibrary,
    Library: (library: unknown, table: Record<string, [string, string[]]>) => {
      bound.push({ library, table });
      return { bound: true };
    },
  } as unknown as FfiNapiModule;
  return { ffi, opened, bound, DynamicLibrary };
};

describe('SystemConfiguration native loading', () => {
  it('opens the exact extensionless framework binary instead of appending .dylib', () => {
    const { ffi, opened, bound, DynamicLibrary } = mockFfi();

    expect(openSystemConfiguration(ffi)).toEqual({ bound: true });
    expect(opened).toEqual([
      {
        path: '/System/Library/Frameworks/SystemConfiguration.framework/SystemConfiguration',
        mode: 2,
      },
    ]);
    expect(bound[0]?.library).toBeInstanceOf(DynamicLibrary);
    expect(bound[0]?.table).toBe(SYSTEM_CONFIGURATION_METHODS);
  });

  it('opens CoreFoundation with the extensionless framework binary', () => {
    const { ffi, opened, bound, DynamicLibrary } = mockFfi();

    expect(openCoreFoundation(ffi)).toEqual({ bound: true });
    expect(opened).toEqual([
      { path: '/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation', mode: 2 },
    ]);
    expect(bound[0]?.library).toBeInstanceOf(DynamicLibrary);
    expect(bound[0]?.table).toBe(CORE_FOUNDATION_METHODS);
  });
});

describe('SystemConfiguration binding tables', () => {
  // Symbols verified against the public macOS SystemConfiguration API.
  const VERIFIED_SC_SYMBOLS = new Set([
    'SCNetworkInterfaceCopyAll',
    'SCNetworkInterfaceGetBSDName',
    'SCNetworkInterfaceGetInterfaceType',
    'SCNetworkReachabilityCreateWithName',
    'SCNetworkReachabilitySetCallback',
    'SCNetworkReachabilityScheduleWithRunLoop',
    'SCDynamicStoreCreate',
    'SCDynamicStoreCopyValue',
  ]);

  it('binds the real enumeration API and never the nonexistent symbols', () => {
    expect(SYSTEM_CONFIGURATION_METHODS.SCNetworkInterfaceCopyAll).toEqual(['pointer', []]);
    // Regression guard: SystemConfiguration does not export
    // SCNetworkInterfaceGetAllInterfaces. ffi-napi dlsyms every declared
    // symbol under RTLD_NOW, so binding that name failed the whole Library
    // and made every subsystem report unavailable (the macOS CI native
    // command surface failure).
    expect(SYSTEM_CONFIGURATION_METHODS.SCNetworkInterfaceGetAllInterfaces).toBeUndefined();
    // The table only carries symbols the client calls;
    // SCNetworkInterfaceGetConfiguration is not used and not bound.
    expect(SYSTEM_CONFIGURATION_METHODS.SCNetworkInterfaceGetConfiguration).toBeUndefined();
  });

  it('binds the CFStringRef getters as opaque pointers, never as C strings', () => {
    // Regression guard: SCNetworkInterfaceGetBSDName and GetInterfaceType
    // return CFStringRef objects. Declaring 'string' made ffi-napi read the
    // CFString object's memory as a char*, which crashed the enumeration walk
    // on the macos-15 runner after SCNetworkInterfaceCopyAll succeeded.
    expect(SYSTEM_CONFIGURATION_METHODS.SCNetworkInterfaceGetBSDName).toEqual([
      'pointer',
      ['pointer'],
    ]);
    expect(SYSTEM_CONFIGURATION_METHODS.SCNetworkInterfaceGetInterfaceType).toEqual([
      'pointer',
      ['pointer'],
    ]);
  });

  it('only binds verified symbols so one bad dlsym name cannot fail the binding', () => {
    for (const name of Object.keys(SYSTEM_CONFIGURATION_METHODS)) {
      expect(VERIFIED_SC_SYMBOLS.has(name), `unverified symbol bound: ${name}`).toBe(true);
    }
  });

  it('declares the CoreFoundation array and CFString helpers with real signatures', () => {
    expect(CORE_FOUNDATION_METHODS).toEqual({
      CFArrayGetCount: ['long', ['pointer']],
      CFArrayGetValueAtIndex: ['pointer', ['pointer', 'long']],
      CFRelease: ['void', ['pointer']],
      CFStringGetLength: ['long', ['pointer']],
      CFStringGetMaximumSizeForEncoding: ['long', ['long', 'uint32']],
      CFStringGetCString: ['bool', ['pointer', 'pointer', 'long', 'uint32']],
    });
  });
});

describe('parseInterfaceArray', () => {
  const scBindings = {
    SCNetworkInterfaceGetBSDName: (item: unknown) =>
      item !== null && typeof item === 'object' ? (item as Record<string, unknown>).bsd : null,
    SCNetworkInterfaceGetInterfaceType: (item: unknown) =>
      item !== null && typeof item === 'object' ? (item as Record<string, unknown>).type : null,
  };

  const cfBindingsFor = (items: unknown[], released: unknown[], count: unknown) => ({
    CFArrayGetCount: () => count,
    CFArrayGetValueAtIndex: (_array: unknown, index: number) => items[index],
    CFRelease: (value: unknown) => {
      released.push(value);
    },
    CFStringGetLength: (value: unknown) => (typeof value === 'string' ? value.length : -1),
    CFStringGetMaximumSizeForEncoding: (length: number) => length * 4,
    CFStringGetCString: (value: unknown, buffer: Buffer, bufferSize: number) => {
      if (typeof value !== 'string') return false;
      const bytes = Buffer.from(value, 'utf8');
      if (bytes.length + 1 > bufferSize) return false;
      bytes.copy(buffer);
      buffer.writeUInt8(0, bytes.length);
      return true;
    },
  });

  it('builds one honest record per array item and releases the +1 array', () => {
    const released: unknown[] = [];
    const items: unknown[] = [
      { bsd: 'en0', type: 'IEEE8021' },
      { bsd: 'lo0', type: 'lo' },
    ];
    const arrayRef = { tag: 'cf-array' };

    const result = parseInterfaceArray(
      scBindings,
      cfBindingsFor(items, released, items.length),
      arrayRef,
    );

    expect(result).toEqual([
      { bsdName: 'en0', interfaceType: 'IEEE8021', ipv4Addresses: [], ipv6Addresses: [] },
      { bsdName: 'lo0', interfaceType: 'lo', ipv4Addresses: [], ipv6Addresses: [] },
    ]);
    expect(released).toEqual([arrayRef]);
  });

  it('skips null items and items without a usable BSD name, keeping the rest honest', () => {
    const released: unknown[] = [];
    const items: unknown[] = [
      null,
      { bsd: '', type: 'x' },
      { bsd: null, type: 'y' },
      { bsd: 'en1', type: 'IEEE8021' },
      { bsd: 'en2' },
    ];
    const arrayRef = { tag: 'cf-array' };

    const result = parseInterfaceArray(
      scBindings,
      cfBindingsFor(items, released, items.length),
      arrayRef,
    );

    expect(result).toEqual([
      { bsdName: 'en1', interfaceType: 'IEEE8021', ipv4Addresses: [], ipv6Addresses: [] },
      { bsdName: 'en2', interfaceType: '', ipv4Addresses: [], ipv6Addresses: [] },
    ]);
    expect(released).toEqual([arrayRef]);
  });

  it('returns an empty list for an empty or invalid count and still releases the array', () => {
    for (const count of [0, -1, Number.NaN, 'not-a-number']) {
      const released: unknown[] = [];
      const arrayRef = { tag: 'cf-array' };
      const result = parseInterfaceArray(scBindings, cfBindingsFor([], released, count), arrayRef);
      expect(result).toEqual([]);
      expect(released).toEqual([arrayRef]);
    }
  });

  it('propagates a getter failure but still releases the array', () => {
    const released: unknown[] = [];
    const throwingSc = {
      SCNetworkInterfaceGetBSDName: () => {
        throw new Error('dlsym failure');
      },
      SCNetworkInterfaceGetInterfaceType: () => null,
    };
    const arrayRef = { tag: 'cf-array' };

    expect(() =>
      parseInterfaceArray(throwingSc, cfBindingsFor([{ bsd: 'en0' }], released, 1), arrayRef),
    ).toThrow('dlsym failure');
    expect(released).toEqual([arrayRef]);
  });

  it('converts CFStringRef results through CoreFoundation UTF-8 APIs', () => {
    const released: unknown[] = [];
    const calls: string[] = [];
    const items = [{ bsd: 'en0', type: 'Wi‑Fi' }];
    const cf = {
      ...cfBindingsFor(items, released, items.length),
      CFStringGetLength: (value: unknown) => {
        calls.push(`length:${String(value)}`);
        return typeof value === 'string' ? value.length : -1;
      },
      CFStringGetMaximumSizeForEncoding: (length: number, encoding: number) => {
        calls.push(`max:${length}:${encoding}`);
        return length * 4;
      },
      CFStringGetCString: (
        value: unknown,
        buffer: Buffer,
        bufferSize: number,
        encoding: number,
      ) => {
        calls.push(`cstring:${String(value)}:${bufferSize}:${encoding}`);
        if (typeof value !== 'string') return false;
        const bytes = Buffer.from(value, 'utf8');
        if (bytes.length + 1 > bufferSize) return false;
        bytes.copy(buffer);
        buffer.writeUInt8(0, bytes.length);
        return true;
      },
    };

    const result = parseInterfaceArray(scBindings, cf, { tag: 'cf-array' });

    expect(result).toEqual([
      {
        bsdName: 'en0',
        interfaceType: 'Wi‑Fi',
        ipv4Addresses: [],
        ipv6Addresses: [],
      },
    ]);
    // Every string goes through the three CoreFoundation conversion calls with
    // kCFStringEncodingUTF8; none is read as a raw C string.
    expect(calls).toContain(`length:en0`);
    expect(calls).toContain(`length:Wi‑Fi`);
    expect(calls).toContain('max:3:134217984');
    expect(calls.filter((call) => call.startsWith('cstring:'))).toHaveLength(2);
    expect(calls.filter((call) => call.endsWith(':134217984'))).toHaveLength(4);
    expect(calls.some((call) => call.includes('undefined'))).toBe(false);
  });

  it('falls back honestly when CFString conversion fails', () => {
    const released: unknown[] = [];
    const items = [
      { bsd: 'en0', type: 'IEEE8021' },
      { bsd: 'en1', type: 'AirPort' },
    ];
    const cf = {
      ...cfBindingsFor(items, released, items.length),
      CFStringGetCString: (value: unknown, buffer: Buffer, bufferSize: number) => {
        // Fail conversion only for the en1 BSD name, and for all types.
        if (value === 'en1' || value === 'IEEE8021' || value === 'AirPort') return false;
        const bytes = Buffer.from(String(value), 'utf8');
        if (bytes.length + 1 > bufferSize) return false;
        bytes.copy(buffer);
        buffer.writeUInt8(0, bytes.length);
        return true;
      },
    };

    const result = parseInterfaceArray(scBindings, cf, { tag: 'cf-array' });

    expect(result).toEqual([
      { bsdName: 'en0', interfaceType: '', ipv4Addresses: [], ipv6Addresses: [] },
    ]);
    expect(released).toEqual([{ tag: 'cf-array' }]);
  });
});

describe('interface enumeration child script', () => {
  it('embeds the real binding tables, the walk source and the phase markers', () => {
    const script = buildInterfaceEnumerationScript('/fake/store/ffi-napi/lib/index.js');

    // The resolved ffi-napi entry point is embedded for the child to import.
    expect(script).toContain('"/fake/store/ffi-napi/lib/index.js"');
    // The same exported tables the parent binds, serialized into the child.
    expect(script).toContain('SCNetworkInterfaceCopyAll');
    expect(script).toContain('CFArrayGetCount');
    expect(script).toContain('CFArrayGetValueAtIndex');
    expect(script).toContain('CFRelease');
    expect(script).toContain(
      '/System/Library/Frameworks/SystemConfiguration.framework/SystemConfiguration',
    );
    expect(script).toContain('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation');
    // The single-source-of-truth walk is embedded verbatim, not duplicated.
    expect(script).toContain('parseInterfaceArray');
    expect(script).toContain(parseInterfaceArray.toString());
    expect(script).toContain('SCNetworkInterfaceGetBSDName');
    expect(script).toContain('CFStringGetLength');
    expect(script).toContain('CFStringGetMaximumSizeForEncoding');
    expect(script).toContain('CFStringGetCString');
    // Every native call is traced so a crash pinpoints the exact function.
    expect(script).toContain(`mark('call:' + label + ':' + name)`);
    // Failure diagnostics depend on these markers.
    expect(script).toContain('phase:child-started');
    expect(script).toContain('phase:ffi-imported');
    expect(script).toContain('phase:systemconfiguration-opened');
    expect(script).toContain('phase:corefoundation-opened');
    expect(script).toContain('phase:copyall-returned');
    expect(script).toContain('phase:enumerated');
    // The child reports exactly one JSON result on stdout.
    expect(script).toContain('process.stdout.write(JSON.stringify(result))');
  });
});

describe('discoverInterfaces without a usable native macOS stack', () => {
  it('reports unavailable instead of fabricating interfaces where the frameworks cannot load', async () => {
    const result = await discoverInterfaces();
    expect(Array.isArray(result.interfaces)).toBe(true);
    if (process.platform !== 'darwin') {
      // Linux/Windows hosts can never dlopen the macOS frameworks: the honest
      // result is unavailable with an error, never fabricated records.
      expect(result.interfaces).toEqual([]);
      expect(result.available).toBe(false);
      expect(result.error).toBeTruthy();
    } else {
      // On the macOS runner the bindings must load after the symbol fix.
      // The error text is part of the assertion so a runner failure carries
      // its own child-process diagnostics (phase markers, signals, messages).
      expect(
        result.available,
        `discoverInterfaces must enumerate on darwin; error: ${result.error ?? '(none)'}`,
      ).toBe(true);
    }
  });
});
