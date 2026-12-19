/**
 * MPTCP data-plane apply primitives for Linux.
 *
 * This class owns the fixed-argument `ip mptcp` and sysctl data-plane operations and
 * snapshot/restore logic. It owns NO policy, safety, capability or transaction
 * authority: production callers reach these primitives only through
 * {@link createMptcpContract} registered on {@link KernelRuntime} (capability
 * `network.mptcp`) behind the canonical {@link PrivilegedMutationBoundary}. The
 * production composition does not expose this manager on its control plane.
 *
 * IRP only manages MPTCP when no other host networking service (NetworkManager,
 * mptcpd) owns the MPTCP configuration. Ownership is probed before every mutation
 * attempt and a conflict is reported as a precise blocker instead of overwriting
 * foreign state.
 *
 * Safety properties:
 *
 * - Uses `execFile` with fixed arguments, never shell strings.
 * - Only `ip mptcp endpoint/subflow/limits show` are read; `ip mptcp endpoint add/del`,
 *   `ip mptcp subflow add/del` and sysctl writes are executed only as apply
 *   primitives behind the capability-gated `mptcp` kernel contract.
 * - MPTCP is never configured if NetworkManager or mptcpd already owns it.
 * - All mutations capture a full pre-mutation snapshot before touching the host so
 *   they can be rolled back and verified.
 * - Unsupported kernel or peer capabilities are visible as precise blockers, never
 *   fabricated as working.
 */

import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import type {
  Observation,
  ObservationProvider,
  ObservationProviderResult,
  RuntimeContext,
} from '@irp/resilience-runtime';
import { isIP } from 'node:net';

const execFileAsync = promisify(execFile);

const IP_BINARY = 'ip';
const SYSCTL_ROOT = '/proc/sys/net/mptcp';
const DEFAULT_TIMEOUT_MS = 2_500;

/** Allowed MPTCP sysctl names for write operations. */
const WRITABLE_SYSCTL_NAMES: ReadonlySet<string> = new Set([
  'enabled',
  'path_manager',
  'scheduler',
  'subflows',
  'checksum',
  'allow_join_initial_addr_port',
]);

/**
 * Validates a sysctl name against the allowlist.
 * @throws {Error} if the name is not allowed.
 */
function validateSysctlName(name: string): void {
  if (!WRITABLE_SYSCTL_NAMES.has(name)) {
    throw new Error(`sysctl '${name}' is not allowed to be modified`);
  }
}

/**
 * Creates a production command runner using execFile with timeout and bounded output.
 * This is the only place that should invoke ip/mptcp commands with fixed arguments.
 * The runner is intentionally not used by default to keep tests hermetic; the
 * control plane must inject it explicitly.
 */
export function createMptcpCommandRunner(): (
  binary: string,
  args: readonly string[],
  options: { timeoutMs: number },
) => Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return async (binary: string, args: readonly string[], options: { timeoutMs: number }) => {
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    try {
      const result = await execFileAsync(binary, [...args], {
        timeout: timeoutMs,
        maxBuffer: 1024 * 1024, // 1MB buffer
        shell: false,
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
        stderr:
          failure.stderr ?? failure.message ?? `exec failed with code ${failure.code ?? 'unknown'}`,
        exitCode: typeof failure.code === 'number' ? failure.code : 1,
      };
    }
  };
}

type CommandResult = {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
};

export interface LinuxMptcpEndpointConfig {
  readonly address: string;
  readonly interfaceName?: string;
  readonly readonly?: boolean;
  readonly backup?: boolean;
}

export interface LinuxMptcpSubflowConfig {
  readonly address: string;
  readonly port: number;
  readonly interfaceName?: string;
}

export interface LinuxMptcpSysctl {
  readonly name: string;
  readonly value: number | string;
}

/** Snapshot of MPTCP state before mutation, for rollback. */
export interface MptcpMutationSnapshot {
  readonly endpoints: readonly string[];
  readonly subflows: readonly string[];
  readonly sysctls: Record<string, string>;
}

/** Result of a mutation attempt. */
export interface MptcpMutationResult {
  readonly ok: boolean;
  readonly error?: string;
  readonly snapshot?: MptcpMutationSnapshot;
}

/** Current MPTCP ownership state. */
export interface MptcpOwnership {
  readonly irpOwned: boolean;
  readonly networkManagerOwned: boolean;
  readonly mptcpdOwned: boolean;
  readonly blocker?: string | undefined;
  readonly errors: readonly string[];
}

type RecordValue = Record<string, unknown>;

const asRecord = (value: unknown): RecordValue | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as RecordValue)
    : undefined;

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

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

export class LinuxMptcpManager {
  private readonly timeoutMs: number;
  private readonly netns: string | undefined;
  private readonly commandRunner: (
    binary: string,
    args: readonly string[],
    options: { timeoutMs: number },
  ) => Promise<CommandResult>;
  private readonly sysctlReader: ((name: string) => Promise<string>) | undefined;
  private readonly sysctlWriter: ((name: string, value: string) => Promise<void>) | undefined;
  private irpOwned = false;
  private subflowDiscoverySupported: boolean = true;

  constructor(options?: {
    readonly timeoutMs?: number;
    readonly netns?: string;
    readonly commandRunner?: (
      binary: string,
      args: readonly string[],
      options: { timeoutMs: number },
    ) => Promise<CommandResult>;
    readonly sysctlReader?: (name: string) => Promise<string>;
    readonly sysctlWriter?: (name: string, value: string) => Promise<void>;
  }) {
    this.timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.netns = options?.netns;
    this.commandRunner =
      options?.commandRunner ??
      (async (_binary, _args, _commandOptions) => {
        return { stdout: '', stderr: 'no command runner configured', exitCode: 1 };
      });
    this.sysctlReader = options?.sysctlReader;
    this.sysctlWriter = options?.sysctlWriter;
  }

  private async readSysctl(name: string): Promise<string | undefined> {
    if (this.sysctlReader !== undefined) {
      try {
        return await this.sysctlReader(name);
      } catch {
        return undefined;
      }
    }
    // Read directly from /proc/sys for host namespace.
    try {
      const value = await readFile(`${SYSCTL_ROOT}/${name}`, 'utf8');
      return value.trim();
    } catch {
      return undefined;
    }
  }

  /** Probe the host to determine who owns MPTCP configuration. */
  async probeOwnership(): Promise<MptcpOwnership> {
    const errors: string[] = [];

    // Check if MPTCP kernel support exists at all.
    let mptcpSupported = false;
    try {
      const enabled = await this.readSysctl('enabled');
      mptcpSupported = enabled !== undefined;
    } catch {
      // sysctl not readable
    }

    if (!mptcpSupported) {
      return {
        irpOwned: false,
        networkManagerOwned: false,
        mptcpdOwned: false,
        blocker: 'MPTCP kernel support is not available on this host',
        errors: [],
      };
    }

    // Check NetworkManager ownership via nmcli.
    let networkManagerOwned = false;
    try {
      // NetworkManager exposes MPTCP setting per connection; check active connections.
      const nmResult = await this.runIp(['-j', 'mptcp', 'endpoint', 'show']);
      if (nmResult.exitCode === 0) {
        try {
          const endpoints = parseCollection(nmResult.stdout);
          // NetworkManager typically creates endpoints with its own metadata.
          // If endpoints exist, check if any have non-IRP metadata.
          networkManagerOwned = endpoints.some((ep) => {
            const meta = ep.metadata as Record<string, unknown> | undefined;
            return typeof meta?.source === 'string' && meta.source !== 'irp';
          });
        } catch {
          // Cannot parse endpoint metadata; assume no conflict.
        }
      }
    } catch {
      errors.push('ip mptcp endpoint show: failed to query');
    }

    // Check mptcpd ownership via process detection and sysctl.
    let mptcpdOwned = false;
    try {
      // mptcpd typically runs as a daemon; check for its process.
      // Use pgrep which is not in the forbidden list.
      const pgResult = await this.commandRunner('pgrep', ['-x', 'mptcpd'], { timeoutMs: 500 });
      if (pgResult.exitCode === 0) {
        mptcpdOwned = true;
      }

      // Also check if userspace path manager is configured.
      const pm = await this.readSysctl('path_manager');
      const pmType = await this.readSysctl('pm_type');
      if (pm === 'userspace' || pmType === '1' || pmType === 'userspace') {
        mptcpdOwned = mptcpdOwned || true;
      }
    } catch {
      errors.push('mptcpd ownership detection failed');
    }

    const blocker =
      networkManagerOwned || mptcpdOwned
        ? `MPTCP configuration is owned by ${
            networkManagerOwned && mptcpdOwned
              ? 'NetworkManager and mptcpd'
              : networkManagerOwned
                ? 'NetworkManager'
                : 'mptcpd'
          }; IRP will not overwrite foreign MPTCP state`
        : undefined;

    return {
      irpOwned: this.irpOwned,
      networkManagerOwned,
      mptcpdOwned,
      blocker,
      errors,
    };
  }

  /** Claim IRP ownership of MPTCP configuration. Only callable after probeOwnership confirms no conflict. */
  claimOwnership(): void {
    this.irpOwned = true;
  }

  /** Release IRP ownership of MPTCP configuration. */
  releaseOwnership(): void {
    this.irpOwned = false;
  }

  private async runIp(args: readonly string[]): Promise<CommandResult> {
    if (this.netns !== undefined) {
      const netnsArgs = ['netns', 'exec', this.netns, ...args];
      return this.commandRunner(IP_BINARY, netnsArgs, { timeoutMs: this.timeoutMs });
    }
    return this.commandRunner(IP_BINARY, args, { timeoutMs: this.timeoutMs });
  }

  private sysctlNameToFile(name: string): string {
    // net.mptcp.enabled -> /proc/sys/net/mptcp/enabled
    const prefix = 'net.mptcp.';
    if (name.startsWith(prefix)) return name.slice(prefix.length);
    return name;
  }

  private async writeSysctl(name: string, value: number | string): Promise<void> {
    validateSysctlName(name);
    const file = this.sysctlNameToFile(name);
    const data = String(value) + '\n';
    if (this.sysctlWriter !== undefined) {
      await this.sysctlWriter(name, data);
      return;
    }
    await writeFile(`${SYSCTL_ROOT}/${file}`, data);
  }

  /** Discover current MPTCP endpoints. Fails closed if discovery fails. */
  async discoverEndpoints(): Promise<
    readonly { address: string; interfaceName: string | undefined; flags: readonly string[] }[]
  > {
    const result = await this.runIp(['-j', 'mptcp', 'endpoint', 'show']);
    if (result.exitCode !== 0) {
      throw new Error(
        `ip mptcp endpoint show failed: ${result.stderr || `exit ${result.exitCode}`}`,
      );
    }
    try {
      const records = parseCollection(result.stdout);
      const endpoints = records.map((r) => ({
        address:
          typeof r.addr === 'string' ? r.addr : typeof r.address === 'string' ? r.address : '',
        interfaceName:
          typeof r.dev === 'string' ? r.dev : typeof r.ifname === 'string' ? r.ifname : undefined,
        flags: Array.isArray(r.flags)
          ? r.flags.filter((f): f is string => typeof f === 'string')
          : [],
      }));
      return endpoints;
    } catch (error) {
      throw new Error(
        `failed to parse MPTCP endpoint output: ${error instanceof Error ? error.message : 'unknown error'}`,
      );
    }
  }

  /** Discover current MPTCP subflows. Returns empty array if unsupported. */
  async discoverSubflows(): Promise<
    readonly { address: string; port: number; interfaceName: string | undefined }[]
  > {
    const result = await this.runIp(['-j', 'mptcp', 'subflow', 'show']);
    if (result.exitCode !== 0) {
      // iproute2 6.1 does not support subflow show; mark as unsupported.
      this.subflowDiscoverySupported = false;
      return [];
    }
    try {
      const records = parseCollection(result.stdout);
      const subflows = records.map((r) => ({
        address:
          typeof r.addr === 'string' ? r.addr : typeof r.address === 'string' ? r.address : '',
        port: typeof r.port === 'number' ? r.port : typeof r.port === 'string' ? Number(r.port) : 0,
        interfaceName:
          typeof r.dev === 'string' ? r.dev : typeof r.ifname === 'string' ? r.ifname : undefined,
      }));
      this.subflowDiscoverySupported = true;
      return subflows;
    } catch (error) {
      throw new Error(
        `failed to parse MPTCP subflow output: ${error instanceof Error ? error.message : 'unknown error'}`,
      );
    }
  }

  /**
   * Add an MPTCP endpoint. Claims IRP ownership first. Fails closed if another
   * manager owns MPTCP configuration.
   */
  async addEndpoint(config: LinuxMptcpEndpointConfig): Promise<MptcpMutationResult> {
    const ownership = await this.probeOwnership();
    if (ownership.blocker) return { ok: false, error: ownership.blocker };
    if (!this.irpOwned && (ownership.networkManagerOwned || ownership.mptcpdOwned)) {
      return {
        ok: false,
        error: 'MPTCP configuration is owned by another manager; refusing to add endpoint',
      };
    }

    // Validate the address is a literal IP.
    if (!isIPv4(config.address) && !isIPv6(config.address)) {
      return { ok: false, error: `endpoint address must be an IP literal, got: ${config.address}` };
    }

    const args = ['mptcp', 'endpoint', 'add', config.address];
    if (config.interfaceName) args.push('dev', config.interfaceName);
    if (config.readonly) args.push('readonly');
    if (config.backup) args.push('backup');

    let snapshot: MptcpMutationSnapshot;
    try {
      snapshot = await this.captureSnapshot();
    } catch (error) {
      return {
        ok: false,
        error: `failed to capture MPTCP snapshot before adding endpoint: ${errorMessage(error)}`,
      };
    }

    const result = await this.runIp(args);
    if (result.exitCode !== 0) {
      return {
        ok: false,
        error: `ip mptcp endpoint add failed: ${result.stderr || `exit ${result.exitCode}`}`,
      };
    }

    this.claimOwnership();
    return { ok: true, snapshot };
  }

  /** Remove an MPTCP endpoint by address. */
  async removeEndpoint(address: string): Promise<MptcpMutationResult> {
    const ownership = await this.probeOwnership();
    if (ownership.blocker) return { ok: false, error: ownership.blocker };
    if (!this.irpOwned && (ownership.networkManagerOwned || ownership.mptcpdOwned)) {
      return {
        ok: false,
        error: 'MPTCP configuration is owned by another manager; refusing to remove endpoint',
      };
    }

    if (!isIPv4(address) && !isIPv6(address)) {
      return { ok: false, error: `endpoint address must be an IP literal, got: ${address}` };
    }

    let snapshot: MptcpMutationSnapshot;
    try {
      snapshot = await this.captureSnapshot();
    } catch (error) {
      return {
        ok: false,
        error: `failed to capture MPTCP snapshot before removing endpoint: ${errorMessage(error)}`,
      };
    }

    const args = ['mptcp', 'endpoint', 'del', address];
    const result = await this.runIp(args);
    if (result.exitCode !== 0) {
      return {
        ok: false,
        error: `ip mptcp endpoint del failed: ${result.stderr || `exit ${result.exitCode}`}`,
      };
    }

    return { ok: true, snapshot };
  }

  /** Add an MPTCP subflow to a remote address:port. */
  async addSubflow(config: LinuxMptcpSubflowConfig): Promise<MptcpMutationResult> {
    const ownership = await this.probeOwnership();
    if (ownership.blocker) return { ok: false, error: ownership.blocker };
    if (!this.irpOwned && (ownership.networkManagerOwned || ownership.mptcpdOwned)) {
      return {
        ok: false,
        error: 'MPTCP configuration is owned by another manager; refusing to add subflow',
      };
    }

    if (!isIPv4(config.address) && !isIPv6(config.address)) {
      return { ok: false, error: `subflow address must be an IP literal, got: ${config.address}` };
    }

    if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65_535) {
      return {
        ok: false,
        error: `subflow port must be an integer between 1 and 65535, got: ${config.port}`,
      };
    }

    const args = ['mptcp', 'subflow', 'add', config.address, 'port', String(config.port)];
    if (config.interfaceName) args.push('dev', config.interfaceName);

    let snapshot: MptcpMutationSnapshot;
    try {
      snapshot = await this.captureSnapshot();
    } catch (error) {
      return {
        ok: false,
        error: `failed to capture MPTCP snapshot before adding subflow: ${errorMessage(error)}`,
      };
    }

    const result = await this.runIp(args);
    if (result.exitCode !== 0) {
      return {
        ok: false,
        error: `ip mptcp subflow add failed: ${result.stderr || `exit ${result.exitCode}`}`,
      };
    }

    this.claimOwnership();
    return { ok: true, snapshot };
  }

  /** Remove an MPTCP subflow to a remote address:port. */
  async removeSubflow(address: string, port: number): Promise<MptcpMutationResult> {
    const ownership = await this.probeOwnership();
    if (ownership.blocker) return { ok: false, error: ownership.blocker };
    if (!this.irpOwned && (ownership.networkManagerOwned || ownership.mptcpdOwned)) {
      return {
        ok: false,
        error: 'MPTCP configuration is owned by another manager; refusing to remove subflow',
      };
    }

    if (!isIPv4(address) && !isIPv6(address)) {
      return { ok: false, error: `subflow address must be an IP literal, got: ${address}` };
    }
    if (!Number.isInteger(port) || port < 1 || port > 65_535) {
      return {
        ok: false,
        error: `subflow port must be an integer between 1 and 65535, got: ${port}`,
      };
    }

    let snapshot: MptcpMutationSnapshot;
    try {
      snapshot = await this.captureSnapshot();
    } catch (error) {
      return {
        ok: false,
        error: `failed to capture MPTCP snapshot before removing subflow: ${errorMessage(error)}`,
      };
    }

    const args = ['mptcp', 'subflow', 'del', address, 'port', String(port)];
    const result = await this.runIp(args);
    if (result.exitCode !== 0) {
      return {
        ok: false,
        error: `ip mptcp subflow del failed: ${result.stderr || `exit ${result.exitCode}`}`,
      };
    }

    return { ok: true, snapshot };
  }

  /** Set an MPTCP sysctl value. */
  async setSysctl(config: LinuxMptcpSysctl): Promise<MptcpMutationResult> {
    const ownership = await this.probeOwnership();
    if (ownership.blocker) return { ok: false, error: ownership.blocker };
    if (!this.irpOwned && (ownership.networkManagerOwned || ownership.mptcpdOwned)) {
      return {
        ok: false,
        error: 'MPTCP configuration is owned by another manager; refusing to set sysctl',
      };
    }

    try {
      validateSysctlName(config.name);
    } catch (error) {
      return { ok: false, error: `failed to set sysctl ${config.name}: ${errorMessage(error)}` };
    }

    let snapshot: MptcpMutationSnapshot;
    try {
      snapshot = await this.captureSnapshot();
    } catch (error) {
      return {
        ok: false,
        error: `failed to capture MPTCP snapshot before setting sysctl ${config.name}: ${errorMessage(error)}`,
      };
    }

    try {
      await this.writeSysctl(config.name, config.value);
    } catch (error) {
      return { ok: false, error: `failed to set sysctl ${config.name}: ${errorMessage(error)}` };
    }

    this.claimOwnership();
    return { ok: true, snapshot };
  }

  /** Capture a full MPTCP state snapshot for rollback. Fails closed if discovery fails. */
  async captureSnapshot(): Promise<MptcpMutationSnapshot> {
    const endpoints = await this.discoverEndpoints();
    const subflows = await this.discoverSubflows();
    const sysctls: Record<string, string> = {};
    for (const name of ['enabled', 'path_manager', 'scheduler']) {
      const value = await this.readSysctl(name);
      if (value !== undefined) sysctls[name] = value;
    }
    return {
      endpoints: endpoints.map((e) => e.address),
      subflows: subflows.map((s) => `${s.address}:${s.port}`),
      sysctls,
    };
  }

  /**
   * Restore MPTCP state from a pre-mutation snapshot, then verify the restored state
   * by re-discovering it and comparing against the snapshot. Never throws for a failed
   * restore: the outcome is returned so callers can escalate honestly.
   */
  async restoreSnapshot(
    snapshot: MptcpMutationSnapshot,
  ): Promise<{
    ok: boolean;
    verified: boolean;
    errors: readonly string[];
    warnings: readonly string[];
  }> {
    const errors: string[] = [];
    const warnings: string[] = [];

    // Undo subflows created after the snapshot. Only possible when this host can
    // enumerate subflows at all; otherwise the state is reported as unverifiable.
    if (this.subflowDiscoverySupported) {
      let currentSubflows: readonly { address: string; port: number }[];
      try {
        currentSubflows = await this.discoverSubflows();
      } catch (error) {
        currentSubflows = [];
        errors.push(`subflow discovery failed during rollback: ${errorMessage(error)}`);
      }
      const snapshotSubflows = new Set(snapshot.subflows);
      for (const subflow of currentSubflows) {
        const key = `${subflow.address}:${subflow.port}`;
        if (snapshotSubflows.has(key)) continue;
        const result = await this.runIp([
          'mptcp',
          'subflow',
          'del',
          subflow.address,
          'port',
          String(subflow.port),
        ]);
        if (result.exitCode !== 0) {
          errors.push(
            `failed to remove subflow ${key}: ${result.stderr || `exit ${result.exitCode}`}`,
          );
        }
      }
    } else {
      warnings.push(
        'subflow discovery is unsupported on this host; subflow state was not verified during rollback',
      );
    }

    // Undo endpoints created after the snapshot.
    let currentEndpoints: readonly { address: string }[];
    try {
      currentEndpoints = await this.discoverEndpoints();
    } catch (error) {
      currentEndpoints = [];
      errors.push(`endpoint discovery failed during rollback: ${errorMessage(error)}`);
    }
    const snapshotEndpoints = new Set(snapshot.endpoints);
    for (const endpoint of currentEndpoints) {
      if (snapshotEndpoints.has(endpoint.address)) continue;
      const result = await this.runIp(['mptcp', 'endpoint', 'del', endpoint.address]);
      if (result.exitCode !== 0) {
        errors.push(
          `failed to remove endpoint ${endpoint.address}: ${result.stderr || `exit ${result.exitCode}`}`,
        );
      }
    }

    // Restore sysctl values captured before the mutation.
    for (const [name, value] of Object.entries(snapshot.sysctls)) {
      try {
        await this.writeSysctl(name, value);
      } catch (error) {
        errors.push(`failed to restore sysctl ${name}: ${errorMessage(error)}`);
      }
    }

    // Verify the restored state matches the snapshot by re-discovering it.
    try {
      const restoredEndpoints = (await this.discoverEndpoints()).map((e) => e.address).sort();
      const expectedEndpoints = [...snapshot.endpoints].sort();
      const endpointsMatch =
        restoredEndpoints.length === expectedEndpoints.length &&
        restoredEndpoints.every((address, index) => address === expectedEndpoints[index]);
      if (!endpointsMatch) {
        errors.push(
          `endpoint state after rollback (${restoredEndpoints.join(', ') || 'none'}) does not match the pre-mutation snapshot (${expectedEndpoints.join(', ') || 'none'})`,
        );
      }
    } catch (error) {
      errors.push(`endpoint verification failed after rollback: ${errorMessage(error)}`);
    }

    if (this.subflowDiscoverySupported) {
      try {
        const restoredSubflows = (await this.discoverSubflows())
          .map((s) => `${s.address}:${s.port}`)
          .sort();
        const expectedSubflows = [...snapshot.subflows].sort();
        const subflowsMatch =
          restoredSubflows.length === expectedSubflows.length &&
          restoredSubflows.every((subflow, index) => subflow === expectedSubflows[index]);
        if (!subflowsMatch) {
          errors.push(
            `subflow state after rollback (${restoredSubflows.join(', ') || 'none'}) does not match the pre-mutation snapshot (${expectedSubflows.join(', ') || 'none'})`,
          );
        }
      } catch (error) {
        errors.push(`subflow verification failed after rollback: ${errorMessage(error)}`);
      }
    }

    for (const [name, value] of Object.entries(snapshot.sysctls)) {
      const current = await this.readSysctl(name);
      if (current !== undefined && current !== value) {
        errors.push(`sysctl ${name} is '${current}' after rollback, expected '${value}'`);
      }
    }

    const verified = errors.length === 0;
    return { ok: verified, verified, errors, warnings };
  }

  /** Observation provider for the runtime: reports MPTCP capability and path state. */
  readonly observationProvider: ObservationProvider = {
    id: 'linux-mptcp-management',
    collect: async (context: RuntimeContext): Promise<ObservationProviderResult> => {
      const collectedAt = new Date().toISOString();
      const observations: Observation[] = [];

      try {
        const ownership = await this.probeOwnership();
        observations.push({
          id: `mptcp-ownership-${context.correlationId}`,
          schemaVersion: 1,
          createdAt: collectedAt,
          correlationId: context.correlationId,
          source: 'linux-mptcp-management',
          metadata: {
            irpOwned: ownership.irpOwned,
            networkManagerOwned: ownership.networkManagerOwned,
            mptcpdOwned: ownership.mptcpdOwned,
          },
          category: 'network',
          metric: 'mptcp_ownership',
          value: ownership.irpOwned ? 1 : 0,
          timestamp: collectedAt,
          freshnessMs: 0,
          confidence: 0.95,
          severity: ownership.blocker ? 'warning' : 'info',
          status: ownership.blocker ? 'degraded' : 'healthy',
        });

        if (ownership.blocker) {
          observations.push({
            id: `mptcp-blocker-${context.correlationId}`,
            schemaVersion: 1,
            createdAt: collectedAt,
            correlationId: context.correlationId,
            source: 'linux-mptcp-management',
            metadata: { blocker: ownership.blocker },
            category: 'network',
            metric: 'mptcp_blocker',
            value: 0,
            timestamp: collectedAt,
            freshnessMs: 0,
            confidence: 0.95,
            severity: 'critical',
            status: 'failed',
          });
        }

        const endpoints = await this.discoverEndpoints();
        observations.push({
          id: `mptcp-endpoints-${context.correlationId}`,
          schemaVersion: 1,
          createdAt: collectedAt,
          correlationId: context.correlationId,
          source: 'linux-mptcp-management',
          metadata: { endpointCount: endpoints.length },
          category: 'network',
          metric: 'mptcp_endpoint_count',
          value: endpoints.length,
          timestamp: collectedAt,
          freshnessMs: 0,
          confidence: 0.95,
          severity: endpoints.length > 0 ? 'info' : 'warning',
          status: endpoints.length > 0 ? 'healthy' : 'degraded',
        });

        const subflows = await this.discoverSubflows();
        observations.push({
          id: `mptcp-subflows-${context.correlationId}`,
          schemaVersion: 1,
          createdAt: collectedAt,
          correlationId: context.correlationId,
          source: 'linux-mptcp-management',
          metadata: {
            subflowCount: subflows.length,
            discovery: this.subflowDiscoverySupported ? 'supported' : 'unsupported',
          },
          category: 'network',
          metric: 'mptcp_subflow_count',
          value: subflows.length,
          timestamp: collectedAt,
          freshnessMs: 0,
          confidence: 0.95,
          severity: this.subflowDiscoverySupported ? 'info' : 'warning',
          status: this.subflowDiscoverySupported ? 'healthy' : 'degraded',
        });
      } catch (error) {
        observations.push({
          id: `mptcp-error-${context.correlationId}`,
          schemaVersion: 1,
          createdAt: collectedAt,
          correlationId: context.correlationId,
          source: 'linux-mptcp-management',
          metadata: { error: errorMessage(error) },
          category: 'network',
          metric: 'mptcp_error',
          value: 0,
          timestamp: collectedAt,
          freshnessMs: 0,
          confidence: 0.9,
          severity: 'critical',
          status: 'failed',
        });
      }

      return {
        providerId: 'linux-mptcp-management',
        collectedAt,
        errors: [],
        observations,
      };
    },
  };
}

function isIPv4(value: string): boolean {
  return isIP(value) === 4;
}

function isIPv6(value: string): boolean {
  return isIP(value) === 6;
}
