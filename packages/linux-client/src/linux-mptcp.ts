/**
 * Read-only Linux MPTCP capability and path-manager evidence.
 *
 * This adapter deliberately does not configure sysctls, endpoints, path managers or schedulers.
 * NetworkManager and mptcpd may already own those settings; IRP must observe first rather than
 * competing with a host networking service. All future MPTCP execution must enter the canonical
 * ResilienceRuntime mutation boundary.
 */
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import type {
  Observation,
  ObservationProvider,
  ObservationProviderResult,
  RuntimeContext,
} from '@irp/resilience-runtime';

const execFileAsync = promisify(execFile);
const IP_BINARY = 'ip';
const SYSCTL_ROOT = '/proc/sys/net/mptcp';
const DEFAULT_TIMEOUT_MS = 2_500;

type CommandResult = {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
};

export interface LinuxMptcpCommandRunner {
  run(
    binary: string,
    args: readonly string[],
    options: { timeoutMs: number },
  ): Promise<CommandResult>;
}

export interface LinuxMptcpEndpoint {
  readonly id?: number;
  readonly address?: string;
  readonly interfaceName?: string;
  readonly flags: readonly string[];
}

export interface LinuxMptcpStatus {
  /** True when the kernel exposes the MPTCP sysctl interface. */
  readonly supported: boolean;
  /** null means the kernel capability could not be determined. */
  readonly enabled: boolean | null;
  readonly pathManager?: string;
  readonly scheduler?: string;
  readonly availablePathManagers: readonly string[];
  readonly availableSchedulers: readonly string[];
  readonly endpoints: readonly LinuxMptcpEndpoint[];
  readonly endpointDiscoveryAvailable: boolean;
  readonly subflowsLimit?: number;
  readonly addAddressLimit?: number;
  readonly observedAt: string;
  readonly errors: readonly string[];
}

type RecordValue = Record<string, unknown>;

const asRecord = (value: unknown): RecordValue | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as RecordValue)
    : undefined;

const readNumber = (value: unknown): number | undefined => {
  const parsed =
    typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
};

const readStrings = (value: string | undefined): string[] =>
  value?.trim() ? value.trim().split(/\s+/).filter(Boolean) : [];

const errorMessage = (error: unknown): string => {
  if (error instanceof Error) return error.message;
  return String(error);
};

const errorCode = (error: unknown): string | undefined =>
  typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code?: unknown }).code)
    : undefined;

function parseCollection(output: string): RecordValue[] {
  const parsed: unknown = JSON.parse(output);
  if (Array.isArray(parsed))
    return parsed.map(asRecord).filter((item): item is RecordValue => !!item);
  const record = asRecord(parsed);
  if (!record) return [];
  for (const key of ['endpoint', 'endpoints', 'limits']) {
    const nested = record[key];
    if (Array.isArray(nested))
      return nested.map(asRecord).filter((item): item is RecordValue => !!item);
  }
  return [record];
}

function parseEndpoint(value: RecordValue): LinuxMptcpEndpoint {
  const id = readNumber(value.id);
  const address =
    typeof value.addr === 'string'
      ? value.addr
      : typeof value.address === 'string'
        ? value.address
        : undefined;
  const interfaceName =
    typeof value.dev === 'string'
      ? value.dev
      : typeof value.ifname === 'string'
        ? value.ifname
        : undefined;
  const flags = Array.isArray(value.flags)
    ? value.flags.filter((flag): flag is string => typeof flag === 'string')
    : typeof value.flags === 'string'
      ? value.flags.split(',').filter(Boolean)
      : [];
  return {
    ...(id === undefined ? {} : { id }),
    ...(address ? { address } : {}),
    ...(interfaceName ? { interfaceName } : {}),
    flags,
  };
}

/**
 * Collects the host's real MPTCP state without changing it. The kernel's own path manager and
 * packet scheduler remain authoritative; this provider only makes their current configuration
 * visible to the runtime and the read-only topology endpoint.
 */
export class LinuxMptcpObservationProvider implements ObservationProvider {
  readonly id = 'linux-mptcp';
  private readonly timeoutMs: number;
  private readonly commandRunner: LinuxMptcpCommandRunner;
  private readonly sysctlReader: (name: string) => Promise<string>;
  private readonly platform: NodeJS.Platform;
  private pending: Promise<LinuxMptcpStatus> | undefined;

  constructor(
    options: {
      readonly timeoutMs?: number;
      readonly commandRunner?: LinuxMptcpCommandRunner;
      readonly sysctlReader?: (name: string) => Promise<string>;
      readonly platform?: NodeJS.Platform;
    } = {},
  ) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!Number.isInteger(this.timeoutMs) || this.timeoutMs < 100 || this.timeoutMs > 30_000)
      throw new RangeError('MPTCP observation timeout must be between 100 and 30000 ms');
    this.commandRunner = options.commandRunner ?? {
      run: async (binary, args, commandOptions) => {
        try {
          const result = await execFileAsync(binary, [...args], {
            timeout: commandOptions.timeoutMs,
            maxBuffer: 256 * 1024,
            windowsHide: true,
          });
          return { stdout: result.stdout, stderr: result.stderr, exitCode: 0 };
        } catch (error) {
          const failure = error as NodeJS.ErrnoException & {
            stdout?: string;
            stderr?: string;
            code?: number | string;
          };
          return {
            stdout: failure.stdout ?? '',
            stderr: failure.stderr ?? failure.message ?? 'command failed',
            exitCode: typeof failure.code === 'number' ? failure.code : 1,
          };
        }
      },
    };
    this.sysctlReader =
      options.sysctlReader ?? ((name) => readFile(`${SYSCTL_ROOT}/${name}`, 'utf8'));
    this.platform = options.platform ?? process.platform;
  }

  /** Fresh read-only snapshot for operator diagnostics. Concurrent reads share one bounded probe. */
  async status(): Promise<LinuxMptcpStatus> {
    const pending =
      this.pending ??
      (this.pending = this.readStatus().finally(() => {
        this.pending = undefined;
      }));
    const result = await pending;
    return structuredClone(result);
  }

  async collect(context: RuntimeContext): Promise<ObservationProviderResult> {
    const collectedAt = new Date().toISOString();
    if (this.platform !== 'linux') {
      return {
        providerId: this.id,
        observations: [],
        collectedAt,
        errors: ['MPTCP host observation is available only on Linux'],
      };
    }

    const status = await this.status();
    const observations: Observation[] = [];
    const add = (
      metric: string,
      value: unknown,
      state: 'healthy' | 'degraded' | 'unknown',
      confidence = 0.95,
    ) => {
      observations.push({
        id: `mptcp-${metric}-${context.correlationId}`,
        schemaVersion: 1,
        createdAt: status.observedAt,
        correlationId: context.correlationId,
        source: this.id,
        metadata: {
          pathManager: status.pathManager,
          scheduler: status.scheduler,
        },
        category: 'network',
        metric: `mptcp_${metric}`,
        value,
        timestamp: status.observedAt,
        freshnessMs: 0,
        confidence,
        severity: state === 'healthy' ? 'info' : 'warning',
        status: state,
      });
    };

    add('kernel_available', status.supported ? 1 : 0, status.supported ? 'healthy' : 'unknown');
    if (status.enabled !== null)
      add('enabled', status.enabled ? 1 : 0, status.enabled ? 'healthy' : 'degraded');
    if (status.pathManager) add('path_manager', status.pathManager, 'healthy');
    if (status.scheduler) add('scheduler', status.scheduler, 'healthy');
    if (status.endpointDiscoveryAvailable)
      add('endpoint_count', status.endpoints.length, 'healthy');
    if (status.subflowsLimit !== undefined) add('subflows_limit', status.subflowsLimit, 'healthy');
    if (status.addAddressLimit !== undefined)
      add('add_addr_limit', status.addAddressLimit, 'healthy');

    return {
      providerId: this.id,
      observations,
      collectedAt: status.observedAt,
      errors: [...status.errors],
    };
  }

  private async runIp(args: readonly string[]): Promise<CommandResult> {
    try {
      return await this.commandRunner.run(IP_BINARY, args, { timeoutMs: this.timeoutMs });
    } catch (error) {
      return { stdout: '', stderr: errorMessage(error), exitCode: 1 };
    }
  }

  private async readStatus(): Promise<LinuxMptcpStatus> {
    const observedAt = new Date().toISOString();
    if (this.platform !== 'linux') {
      return {
        supported: false,
        enabled: null,
        availablePathManagers: [],
        availableSchedulers: [],
        endpoints: [],
        endpointDiscoveryAvailable: false,
        observedAt,
        errors: ['MPTCP host observation is available only on Linux'],
      };
    }

    const errors: string[] = [];
    const readOptional = async (name: string): Promise<string | undefined> => {
      try {
        return (await this.sysctlReader(name)).trim();
      } catch (error) {
        if (errorCode(error) !== 'ENOENT') errors.push(`sysctl ${name}: ${errorMessage(error)}`);
        return undefined;
      }
    };

    const [
      enabledRaw,
      pathManagerRaw,
      legacyPathManagerRaw,
      schedulerRaw,
      availablePathManagersRaw,
      availableSchedulersRaw,
    ] = await Promise.all([
      readOptional('enabled'),
      readOptional('path_manager'),
      readOptional('pm_type'),
      readOptional('scheduler'),
      readOptional('available_path_managers'),
      readOptional('available_schedulers'),
    ]);

    const supported =
      enabledRaw !== undefined ||
      pathManagerRaw !== undefined ||
      legacyPathManagerRaw !== undefined;
    const enabled = enabledRaw === undefined ? null : enabledRaw === '1';
    const pathManager =
      pathManagerRaw ||
      (legacyPathManagerRaw === '0'
        ? 'kernel'
        : legacyPathManagerRaw === '1'
          ? 'userspace'
          : undefined);

    let endpoints: LinuxMptcpEndpoint[] = [];
    let endpointDiscoveryAvailable = false;
    let subflowsLimit: number | undefined;
    let addAddressLimit: number | undefined;

    if (supported) {
      const [endpointResult, limitsResult] = await Promise.all([
        this.runIp(['-j', 'mptcp', 'endpoint', 'show']),
        this.runIp(['-j', 'mptcp', 'limits', 'show']),
      ]);

      if (endpointResult.exitCode === 0) {
        try {
          endpoints = parseCollection(endpointResult.stdout).map(parseEndpoint);
          endpointDiscoveryAvailable = true;
        } catch (error) {
          errors.push(`ip mptcp endpoint show: invalid JSON (${errorMessage(error)})`);
        }
      } else {
        errors.push(
          `ip mptcp endpoint show: ${endpointResult.stderr || `exit ${endpointResult.exitCode}`}`,
        );
      }

      if (limitsResult.exitCode === 0) {
        try {
          const limits = parseCollection(limitsResult.stdout)[0];
          subflowsLimit = readNumber(limits?.subflows);
          addAddressLimit = readNumber(limits?.add_addr_accepted);
        } catch {
          // Some iproute2 versions ignore `-j` for `mptcp limits show` and print
          // plain `key value` pairs ("add_addr_accepted 0 subflows 2"). Parse that
          // shape instead of recording a JSON error on every cycle.
          const plain: Record<string, number> = {};
          for (const match of limitsResult.stdout.matchAll(/([a-z_]+)\s+(\d+)/gi)) {
            plain[match[1]!] = Number(match[2]);
          }
          if (plain['subflows'] !== undefined || plain['add_addr_accepted'] !== undefined) {
            subflowsLimit = readNumber(plain['subflows']);
            addAddressLimit = readNumber(plain['add_addr_accepted']);
          } else {
            errors.push('ip mptcp limits show: unrecognized output format');
          }
        }
      } else {
        errors.push(
          `ip mptcp limits show: ${limitsResult.stderr || `exit ${limitsResult.exitCode}`}`,
        );
      }
    }

    return {
      supported,
      enabled,
      ...(pathManager ? { pathManager } : {}),
      ...(schedulerRaw ? { scheduler: schedulerRaw } : {}),
      availablePathManagers: readStrings(availablePathManagersRaw),
      availableSchedulers: readStrings(availableSchedulersRaw),
      endpoints,
      endpointDiscoveryAvailable,
      ...(subflowsLimit === undefined ? {} : { subflowsLimit }),
      ...(addAddressLimit === undefined ? {} : { addAddressLimit }),
      observedAt,
      errors,
    };
  }
}
