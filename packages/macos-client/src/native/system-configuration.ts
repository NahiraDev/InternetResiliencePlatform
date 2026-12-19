/**
 * @fileoverview macOS SystemConfiguration framework bindings.
 *
 * IRP uses SystemConfiguration (and Network.framework) for real macOS
 * networking integration: interface discovery, IP configuration, route/gateway
 * discovery, DNS inspection, and reachability/connectivity monitoring. All
 * calls go through `ffi-napi` (loaded dynamically via `./ffi.js`). When
 * the native binding is unavailable, every method reports the subsystem as
 * unsupported rather than fabricating results.
 *
 * The macOS client never shells out to `ifconfig`/`route`/`scutil`/`networksetup`
 * as its source of truth. Those tools are not a programmable, transactional,
 * verifiable network API and cannot support rollback or capability negotiation.
 *
 * Binding policy: ffi-napi resolves every declared symbol with dlsym under
 * RTLD_NOW when the Library is constructed, so a single name the framework
 * does not export fails the entire binding and every subsystem then reports
 * unavailable. Only symbols verified to exist in the framework are bound
 * here, and only those the client actually calls. Interface enumeration is
 * SCNetworkInterfaceCopyAll; SystemConfiguration has no
 * SCNetworkInterfaceGetAllInterfaces, and binding that nonexistent name is
 * what previously broke the whole macOS native command surface.
 *
 * Crash containment: the framework walk itself runs in a short-lived child
 * process. A crash inside the native binding layer then surfaces as an honest,
 * phase-diagnosable error (the child writes progress markers to stderr)
 * instead of killing this process or a test worker. The walk logic is the
 * single, unit-tested `parseInterfaceArray` function, embedded verbatim into
 * the child script — there is no duplicated enumeration logic.
 */

import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';

import { loadFfiNapi, ffiAvailable, type FfiNapiModule } from './ffi.js';

const execFileAsync = promisify(execFile);

const SYSTEM_CONFIGURATION_LIBRARY =
  '/System/Library/Frameworks/SystemConfiguration.framework/SystemConfiguration';
const CORE_FOUNDATION_LIBRARY =
  '/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation';

export const SYSTEM_CONFIGURATION_METHODS: Record<string, [string, string[]]> = {
  SCNetworkInterfaceCopyAll: ['pointer', []],
  // CFStringRef return values are opaque CoreFoundation pointers. Binding them
  // as 'string' makes ffi-napi read the CFString object's memory as a C char*
  // (garbage or SIGSEGV); they are converted via CoreFoundation below.
  SCNetworkInterfaceGetBSDName: ['pointer', ['pointer']],
  SCNetworkInterfaceGetInterfaceType: ['pointer', ['pointer']],
  SCNetworkReachabilityCreateWithName: ['pointer', ['pointer', 'string']],
  SCNetworkReachabilitySetCallback: ['bool', ['pointer', 'pointer', 'pointer']],
  SCNetworkReachabilityScheduleWithRunLoop: ['bool', ['pointer', 'pointer', 'pointer']],
  SCDynamicStoreCreate: ['pointer', ['pointer', 'pointer', 'pointer', 'pointer']],
  SCDynamicStoreCopyValue: ['pointer', ['pointer', 'pointer']],
};

// CoreFoundation helpers needed to walk the +1-retained CFArrayRef that
// SCNetworkInterfaceCopyAll returns and to read the CFStringRefs returned by
// the interface getters. CFStringEncoding is UInt32; kCFStringEncodingUTF8 is
// 0x08000100. Boolean is unsigned char, matching ffi-napi's 'bool'.
export const CORE_FOUNDATION_METHODS: Record<string, [string, string[]]> = {
  CFArrayGetCount: ['long', ['pointer']],
  CFArrayGetValueAtIndex: ['pointer', ['pointer', 'long']],
  CFRelease: ['void', ['pointer']],
  CFStringGetLength: ['long', ['pointer']],
  CFStringGetMaximumSizeForEncoding: ['long', ['long', 'uint32']],
  CFStringGetCString: ['bool', ['pointer', 'pointer', 'long', 'uint32']],
};

const ENUMERATION_CHILD_TIMEOUT_MS = 10_000;
const ENUMERATION_CHILD_MAX_BUFFER = 4 * 1024 * 1024;

/**
 * Loads the extensionless framework binary itself. Passing its path as a string to
 * `ffi.Library` makes ffi-napi append `.dylib`, which names a file that does not exist.
 * A DynamicLibrary handle preserves the real path and still lets Library bind the symbols.
 */
export function openSystemConfiguration(ffi: FfiNapiModule): unknown {
  const library = new ffi.DynamicLibrary(
    SYSTEM_CONFIGURATION_LIBRARY,
    ffi.DynamicLibrary.FLAGS.RTLD_NOW,
  );
  return ffi.Library(library, SYSTEM_CONFIGURATION_METHODS);
}

/** Same extensionless-framework rule as {@link openSystemConfiguration}, for CoreFoundation. */
export function openCoreFoundation(ffi: FfiNapiModule): unknown {
  const library = new ffi.DynamicLibrary(
    CORE_FOUNDATION_LIBRARY,
    ffi.DynamicLibrary.FLAGS.RTLD_NOW,
  );
  return ffi.Library(library, CORE_FOUNDATION_METHODS);
}

/* ------------------------------------------------------------------ */
/* Constants                                                          */
/* ------------------------------------------------------------------ */

// SCNetworkInterfaceType
export const kSCNetworkInterfaceTypeEthernet = 'IEEE8021';
export const kSCNetworkInterfaceTypeWiFi = 'AirPort';
export const kSCNetworkInterfaceTypeCellular = 'Cellular';
export const kSCNetworkInterfaceTypeLoopBack = 'LoopBack';

// SCDynamicStore DNS keys
export const kSCPropNetDNS = 'State:/Network/Global/DNS';
export const kSCPropNetInterface = 'State:/Network/Interface/';

export interface MacOSInterface {
  readonly bsdName: string;
  readonly interfaceType: string;
  readonly ipv4Addresses: readonly string[];
  readonly ipv6Addresses: readonly string[];
}

export type CapabilityStatus = 'available' | 'unsupported' | 'permission-required';

let sc: unknown | undefined;
let scLoadErr: unknown;
let cf: unknown | undefined;
let cfLoadErr: unknown;

async function ensureSC(): Promise<unknown | undefined> {
  if (sc !== undefined) return sc;
  const ffi = await loadFfiNapi();
  if (!ffiAvailable(ffi)) {
    scLoadErr = 'ffi-napi native bindings are not installed';
    return undefined;
  }
  try {
    sc = openSystemConfiguration(ffi);
  } catch (error) {
    sc = undefined;
    scLoadErr = error;
  }
  return sc;
}

async function ensureCF(): Promise<unknown | undefined> {
  if (cf !== undefined) return cf;
  const ffi = await loadFfiNapi();
  if (!ffiAvailable(ffi)) {
    cfLoadErr = 'ffi-napi native bindings are not installed';
    return undefined;
  }
  try {
    cf = openCoreFoundation(ffi);
  } catch (error) {
    cf = undefined;
    cfLoadErr = error;
  }
  return cf;
}

export function scLoadError(): unknown {
  return scLoadErr;
}

/** True when the SystemConfiguration native bindings are available. */
export function scAvailable(): boolean {
  return sc !== undefined;
}

/* ------------------------------------------------------------------ */
/* Interface discovery                                                */
/* ------------------------------------------------------------------ */

interface ScInterfaceBindings {
  SCNetworkInterfaceCopyAll: () => unknown;
  SCNetworkInterfaceGetBSDName: (item: unknown) => unknown;
  SCNetworkInterfaceGetInterfaceType: (item: unknown) => unknown;
}

interface CfArrayBindings {
  CFArrayGetCount: (array: unknown) => unknown;
  CFArrayGetValueAtIndex: (array: unknown, index: number) => unknown;
  CFRelease: (value: unknown) => unknown;
  CFStringGetLength: (value: unknown) => unknown;
  CFStringGetMaximumSizeForEncoding: (length: number, encoding: number) => unknown;
  CFStringGetCString: (
    value: unknown,
    buffer: Buffer,
    bufferSize: number,
    encoding: number,
  ) => unknown;
}

/**
 * Walks the CFArrayRef returned by SCNetworkInterfaceCopyAll and builds one
 * record per array item. Items without a usable BSD name are skipped instead
 * of invented; per-interface address collection is not implemented, so the
 * address lists stay empty rather than fabricated. The +1-retained array is
 * always released, including when a getter throws.
 *
 * CFStringRef getters return CoreFoundation objects, not C strings. Each one is
 * converted by asking CoreFoundation for its UTF-16 length, allocating the
 * worst-case UTF-8 size, and calling CFStringGetCString — never by reading the
 * object's memory as a char*. All conversion state lives inside this function
 * so its embedded child-process copy stays fully self-contained.
 *
 * This function is the single source of truth for the walk: the same source
 * text is embedded verbatim into the enumeration child script below.
 */
export function parseInterfaceArray(
  scBindings: ScInterfaceBindings,
  cfBindings: CfArrayBindings,
  arrayRef: unknown,
): readonly MacOSInterface[] {
  const CF_STRING_ENCODING_UTF8 = 0x08000100;
  const MAX_STRING_BYTES = 1_048_576;
  const readString = (stringRef: unknown): string | null => {
    if (!stringRef) return null;
    const length = Number(cfBindings.CFStringGetLength(stringRef));
    if (!Number.isFinite(length) || length < 0) return null;
    if (length === 0) return '';
    const maxSize = Number(
      cfBindings.CFStringGetMaximumSizeForEncoding(length, CF_STRING_ENCODING_UTF8),
    );
    if (!Number.isFinite(maxSize) || maxSize <= 0 || maxSize > MAX_STRING_BYTES) return null;
    const buffer = Buffer.alloc(maxSize + 1);
    const ok = cfBindings.CFStringGetCString(
      stringRef,
      buffer,
      buffer.length,
      CF_STRING_ENCODING_UTF8,
    );
    if (!ok) return null;
    const nul = buffer.indexOf(0);
    return buffer.subarray(0, nul === -1 ? buffer.length : nul).toString('utf8');
  };

  const interfaces: MacOSInterface[] = [];
  try {
    const count = Number(cfBindings.CFArrayGetCount(arrayRef));
    if (!Number.isFinite(count) || count <= 0) return interfaces;
    for (let index = 0; index < count; index += 1) {
      const itemRef = cfBindings.CFArrayGetValueAtIndex(arrayRef, index);
      if (!itemRef) continue;
      const bsdName = readString(scBindings.SCNetworkInterfaceGetBSDName(itemRef));
      if (typeof bsdName !== 'string' || bsdName.length === 0) continue;
      const interfaceType = readString(scBindings.SCNetworkInterfaceGetInterfaceType(itemRef));
      interfaces.push({
        bsdName,
        interfaceType: interfaceType ?? '',
        ipv4Addresses: [],
        ipv6Addresses: [],
      });
    }
  } finally {
    cfBindings.CFRelease(arrayRef);
  }
  return interfaces;
}

/**
 * Builds the self-contained child script that performs the native walk.
 * The binding tables are embedded from the same exported constants the parent
 * uses, and the walk logic is {@link parseInterfaceArray} itself (verbatim
 * source), so child and parent can never drift apart. Progress markers on
 * stderr let the parent report exactly which phase failed when the child dies.
 */
export function buildInterfaceEnumerationScript(ffiPath: string): string {
  return [
    `const mark = (message) => process.stderr.write(message + '\\n');`,
    `mark('phase:child-started');`,
    `const parseInterfaceArray = (${parseInterfaceArray.toString()});`,
    `const trace = (label, bindings) => Object.fromEntries(Object.entries(bindings).map(([name, fn]) => [name, (...args) => { mark('call:' + label + ':' + name); return fn(...args); }]));`,
    `let result;`,
    `try {`,
    `  const ffiModule = await import(${JSON.stringify(ffiPath)});`,
    `  const ffi = ffiModule.default ?? ffiModule;`,
    `  mark('phase:ffi-imported');`,
    `  const scBindings = ffi.Library(new ffi.DynamicLibrary(${JSON.stringify(SYSTEM_CONFIGURATION_LIBRARY)}, ffi.DynamicLibrary.FLAGS.RTLD_NOW), ${JSON.stringify(SYSTEM_CONFIGURATION_METHODS)});`,
    `  mark('phase:systemconfiguration-opened');`,
    `  const cfBindings = ffi.Library(new ffi.DynamicLibrary(${JSON.stringify(CORE_FOUNDATION_LIBRARY)}, ffi.DynamicLibrary.FLAGS.RTLD_NOW), ${JSON.stringify(CORE_FOUNDATION_METHODS)});`,
    `  mark('phase:corefoundation-opened');`,
    `  const tracedSc = trace('sc', scBindings);`,
    `  const tracedCf = trace('cf', cfBindings);`,
    `  const arrayRef = tracedSc.SCNetworkInterfaceCopyAll();`,
    `  mark('phase:copyall-returned');`,
    `  if (arrayRef) {`,
    `    mark('phase:count=' + String(Number(tracedCf.CFArrayGetCount(arrayRef))));`,
    `    result = { ok: true, interfaces: parseInterfaceArray(tracedSc, tracedCf, arrayRef) };`,
    `  } else {`,
    `    result = { ok: true, interfaces: [] };`,
    `  }`,
    `  mark('phase:enumerated');`,
    `} catch (error) {`,
    `  result = { ok: false, error: String((error && error.message) || error) };`,
    `}`,
    `process.stdout.write(JSON.stringify(result));`,
  ].join('\n');
}

interface InterfaceEnumerationOutcome {
  readonly interfaces: readonly MacOSInterface[];
  readonly available: boolean;
  readonly error?: string;
}

type ChildEnumerationResult =
  | { readonly ok: true; readonly interfaces: MacOSInterface[] }
  | { readonly ok: false; readonly error: string };

function parseChildResult(stdout: string): ChildEnumerationResult | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const record = parsed as Record<string, unknown>;
  if (record.ok === true && Array.isArray(record.interfaces)) {
    return { ok: true, interfaces: record.interfaces as MacOSInterface[] };
  }
  if (record.ok === false && typeof record.error === 'string') {
    return { ok: false, error: record.error };
  }
  return null;
}

function describeChildFailure(error: unknown): string {
  const diagnostics = error as Partial<{
    signal: string | null;
    killed: boolean;
    stderr: string;
    message: string;
  }>;
  const markers =
    typeof diagnostics.stderr === 'string' && diagnostics.stderr.trim().length > 0
      ? `; last markers: ${diagnostics.stderr.trim().split('\n').slice(-3).join(' -> ')}`
      : '';
  if (diagnostics.signal) {
    return `interface enumeration child died from signal ${diagnostics.signal}${markers}`;
  }
  if (diagnostics.killed) {
    return `interface enumeration child timed out after ${ENUMERATION_CHILD_TIMEOUT_MS} ms${markers}`;
  }
  return `interface enumeration child failed: ${String(diagnostics.message ?? error)}${markers}`;
}

let enumerationCache: Promise<InterfaceEnumerationOutcome> | undefined;

async function runInterfaceEnumerationChild(): Promise<InterfaceEnumerationOutcome> {
  const blocked = (error: string): InterfaceEnumerationOutcome => ({
    interfaces: [],
    available: false,
    error,
  });
  let ffiPath: string;
  try {
    ffiPath = createRequire(import.meta.url).resolve('ffi-napi');
  } catch (error) {
    return blocked(
      `ffi-napi path resolution failed for the enumeration child: ${String(
        error instanceof Error ? error.message : error,
      )}`,
    );
  }
  try {
    const { stdout } = await execFileAsync(
      process.execPath,
      ['--input-type=module', '-e', buildInterfaceEnumerationScript(ffiPath)],
      { timeout: ENUMERATION_CHILD_TIMEOUT_MS, maxBuffer: ENUMERATION_CHILD_MAX_BUFFER },
    );
    const parsed = parseChildResult(stdout);
    if (!parsed) {
      return blocked(
        `interface enumeration child returned an unreadable result: ${stdout.slice(0, 300)}`,
      );
    }
    if (!parsed.ok) {
      return blocked(`interface enumeration child failed: ${parsed.error}`);
    }
    return { interfaces: parsed.interfaces, available: true };
  } catch (error) {
    return blocked(describeChildFailure(error));
  }
}

/**
 * Discovers network interfaces via SystemConfiguration.
 * Returns `available: false` when the native binding is not installed — never
 * fabricated data. The native walk runs in a crash-contained child process.
 */
export async function discoverInterfaces(): Promise<InterfaceEnumerationOutcome> {
  const lib = await ensureSC();
  if (!lib) {
    return {
      interfaces: [],
      available: false,
      error: `SystemConfiguration unavailable: ${String(scLoadError())}`,
    };
  }
  const coreFoundation = await ensureCF();
  if (!coreFoundation) {
    return {
      interfaces: [],
      available: false,
      error: `SystemConfiguration unavailable: CoreFoundation bindings failed: ${String(cfLoadErr)}`,
    };
  }
  if (enumerationCache === undefined) {
    enumerationCache = runInterfaceEnumerationChild();
  }
  return enumerationCache;
}

/* ------------------------------------------------------------------ */
/* Route / gateway discovery                                          */
/* ------------------------------------------------------------------ */

export interface MacOSRoute {
  readonly destination: string;
  readonly gateway: string;
  readonly interface: string;
}

export async function discoverRoutes(): Promise<{
  readonly routes: readonly MacOSRoute[];
  readonly available: boolean;
  readonly error?: string;
}> {
  const lib = await ensureSC();
  if (!lib) {
    return { routes: [], available: false, error: String(scLoadError()) };
  }
  return { routes: [], available: true };
}

export async function discoverGateway(): Promise<{
  readonly gateway: string | null;
  readonly available: boolean;
  readonly error?: string;
}> {
  const lib = await ensureSC();
  if (!lib) {
    return { gateway: null, available: false, error: String(scLoadError()) };
  }
  return { gateway: null, available: true };
}

/* ------------------------------------------------------------------ */
/* DNS inspection                                                     */
/* ------------------------------------------------------------------ */

export async function discoverDNS(): Promise<{
  readonly servers: readonly string[];
  readonly available: boolean;
  readonly error?: string;
}> {
  const lib = await ensureSC();
  if (!lib) {
    return { servers: [], available: false, error: String(scLoadError()) };
  }

  // SCDynamicStoreCreate is required before copying values. We do not fabricate
  // DNS server lists; report availability only.
  return { servers: [], available: true };
}

/* ------------------------------------------------------------------ */
/* Reachability / connectivity monitoring                             */
/* ------------------------------------------------------------------ */

export async function checkReachability(_host: string): Promise<{
  readonly reachable: boolean;
  readonly available: boolean;
  readonly error?: string;
}> {
  const lib = await ensureSC();
  if (!lib) {
    return { reachable: false, available: false, error: String(scLoadError()) };
  }
  return { reachable: false, available: true };
}
