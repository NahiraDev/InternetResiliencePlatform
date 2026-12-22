/**
 * Read-only mesh neighbor observation for Linux.
 *
 * Observes mesh neighbors and topology without creating or modifying any mesh
 * configuration. This is observation only: it does not run a routing protocol,
 * does not establish mesh links, and does not modify routes. It works with zero
 * neighbors and reports an empty neighbor list when no mesh is present.
 *
 * Safety properties:
 *
 * - Uses `execFile` with fixed arguments, never shell strings.
 * - Only reads interface/neighbor state via `ip` and `bridge`; mutates nothing.
 * - All errors are reported as observation errors, never as failures.
 * - Works with zero neighbors: reports an empty list rather than fabricating data.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type {
  Observation,
  ObservationProvider,
  ObservationProviderResult,
  RuntimeContext,
} from '@irp/resilience-runtime';

const execFileAsync = promisify(execFile);
const IP_BINARY = 'ip';
const BRIDGE_BINARY = 'bridge';
const DEFAULT_TIMEOUT_MS = 2_500;

type CommandResult = {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
};

type CommandRunner = (
  binary: string,
  args: readonly string[],
  options: { timeoutMs: number },
) => Promise<CommandResult>;

/** Read-only runner over fixed argv (no shell); missing binaries map to exit 127. */
const defaultCommandRunner: CommandRunner = async (binary, args, options) => {
  try {
    const result = await execFileAsync(binary, [...args], {
      timeout: options.timeoutMs,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
    });
    return { stdout: result.stdout, stderr: result.stderr, exitCode: 0 };
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & {
      stdout?: string;
      stderr?: string;
      code?: number | string;
    };
    if (failure.code === 'ENOENT') {
      return { stdout: '', stderr: failure.message ?? `${binary} not found`, exitCode: 127 };
    }
    return {
      stdout: failure.stdout ?? '',
      stderr: failure.stderr ?? failure.message ?? 'command failed',
      exitCode: typeof failure.code === 'number' ? failure.code : 1,
    };
  }
};

type RecordValue = Record<string, unknown>;

const asRecord = (value: unknown): RecordValue | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as RecordValue)
    : undefined;

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** A discovered mesh neighbor. */
export interface MeshNeighbor {
  readonly nodeId: string;
  readonly interfaceName: string;
  readonly neighborAddress: string;
  readonly cost?: number;
  readonly lastSeen?: string;
  readonly trust?: 'trusted' | 'untrusted' | 'unknown';
  readonly consent: boolean | undefined;
}

/** Mesh topology observation result. */
export interface MeshTopologyObservation {
  readonly neighbors: readonly MeshNeighbor[];
  readonly observedAt: string;
  readonly errors: readonly string[];
}

/**
 * Observes mesh neighbors on Linux by reading neighbor cache (ARP/NDP) and
 * bridge fdb entries on interfaces that may be mesh links.
 *
 * This is observation only: it reads existing kernel state and never creates
 * mesh links, modifies routes, or changes interface configuration.
 */
export class LinuxMeshNeighborObserver {
  private readonly timeoutMs: number;
  private readonly netns: string | undefined;
  private readonly commandRunner: CommandRunner;

  constructor(
    options: {
      readonly timeoutMs?: number;
      readonly netns?: string;
      readonly commandRunner?: CommandRunner;
    } = {},
  ) {
    this.timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.netns = options?.netns;
    this.commandRunner = options?.commandRunner ?? defaultCommandRunner;
  }

  /** Observation provider for the runtime: reports mesh neighbor state. */
  readonly observationProvider: ObservationProvider = {
    id: 'linux-mesh-neighbor',
    collect: async (context: RuntimeContext): Promise<ObservationProviderResult> => {
      const collectedAt = new Date().toISOString();
      const observations: Observation[] = [];
      const errors: string[] = [];

      try {
        const topology = await this.observeTopology();
        for (const neighbor of topology.neighbors) {
          observations.push({
            id: `mesh-neighbor-${neighbor.nodeId}-${context.correlationId}`,
            schemaVersion: 1,
            createdAt: collectedAt,
            correlationId: context.correlationId,
            source: 'linux-mesh-neighbor',
            metadata: {
              nodeId: neighbor.nodeId,
              interfaceName: neighbor.interfaceName,
              neighborAddress: neighbor.neighborAddress,
              ...(neighbor.cost !== undefined ? { cost: neighbor.cost } : {}),
              ...(neighbor.trust ? { trust: neighbor.trust } : {}),
              ...(neighbor.consent !== undefined ? { consent: neighbor.consent } : {}),
            },
            category: 'network',
            metric: 'mesh_neighbor',
            value: neighbor.consent === true ? 1 : 0,
            timestamp: collectedAt,
            freshnessMs: 0,
            confidence: 0.8,
            severity: neighbor.trust === 'trusted' ? 'info' : 'warning',
            status: neighbor.consent === true ? 'healthy' : 'degraded',
          });
        }
        observations.push({
          id: `mesh-topology-${context.correlationId}`,
          schemaVersion: 1,
          createdAt: collectedAt,
          correlationId: context.correlationId,
          source: 'linux-mesh-neighbor',
          metadata: { neighborCount: topology.neighbors.length },
          category: 'network',
          metric: 'mesh_topology',
          value: topology.neighbors.length,
          timestamp: collectedAt,
          freshnessMs: 0,
          confidence: 0.8,
          severity: 'info',
          status: 'healthy',
        });
        errors.push(...topology.errors);
      } catch (error) {
        errors.push(errorMessage(error));
        observations.push({
          id: `mesh-error-${context.correlationId}`,
          schemaVersion: 1,
          createdAt: collectedAt,
          correlationId: context.correlationId,
          source: 'linux-mesh-neighbor',
          metadata: { error: errorMessage(error) },
          category: 'network',
          metric: 'mesh_error',
          value: 0,
          timestamp: collectedAt,
          freshnessMs: 0,
          confidence: 0.9,
          severity: 'critical',
          status: 'failed',
        });
      }

      return {
        providerId: 'linux-mesh-neighbor',
        collectedAt,
        errors,
        observations,
      };
    },
  };

  /** Observe mesh neighbors and topology. Returns empty list when no mesh is present. */
  async observeTopology(): Promise<MeshTopologyObservation> {
    const errors: string[] = [];
    const neighbors: MeshNeighbor[] = [];

    // Read IPv4 neighbor cache for mesh-reachable neighbors.
    try {
      const result = await this.runIp(['-j', '-4', 'neigh', 'show']);
      if (result.exitCode === 0) {
        try {
          const parsed = JSON.parse(result.stdout);
          if (Array.isArray(parsed)) {
            for (const entry of parsed) {
              const record = asRecord(entry);
              if (!record) continue;
              const lladdr = record.lladdr;
              const dev = record.dev;
              const state = record.state;
              if (typeof lladdr === 'string' && typeof dev === 'string') {
                // Only include neighbors in reachable/stable states.
                if (
                  state === 'reachable' ||
                  state === 'permanent' ||
                  state === 'delay' ||
                  state === 'probe'
                ) {
                  neighbors.push({
                    nodeId: `mesh-${lladdr}`,
                    interfaceName: dev,
                    neighborAddress: typeof record.dst === 'string' ? record.dst : lladdr,
                    trust: 'unknown',
                    consent: undefined,
                  });
                }
              }
            }
          }
        } catch {
          errors.push('ip -4 neigh show: invalid JSON');
        }
      } else {
        errors.push(`ip -4 neigh show: exit ${result.exitCode}`);
      }
    } catch (error) {
      errors.push(`ip -4 neigh show: ${errorMessage(error)}`);
    }

    // Read bridge fdb for mesh bridge neighbors.
    try {
      const result = await this.runBridge(['fdb', 'show']);
      if (result.exitCode === 0) {
        const lines = result.stdout.split('\n').filter(Boolean);
        for (const line of lines) {
          const masterMatch = line.match(/master (\S+)/);
          const addrMatch = line.match(/((?:[0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2})/);
          if (masterMatch && addrMatch) {
            neighbors.push({
              nodeId: `mesh-bridge-${addrMatch[1]!}`,
              interfaceName: masterMatch[1]!,
              neighborAddress: addrMatch[1]!,
              trust: 'unknown',
              consent: undefined,
            });
          }
        }
      } else if (result.exitCode !== 1) {
        errors.push(`bridge fdb show: exit ${result.exitCode}`);
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException & { code?: string }).code;
      // bridge command not installed is not an error.
      if (code !== 'ENOENT') errors.push(`bridge fdb show: ${errorMessage(error)}`);
    }

    return {
      neighbors,
      observedAt: new Date().toISOString(),
      errors,
    };
  }

  private async runIp(args: readonly string[]): Promise<CommandResult> {
    const fullArgs = [...(this.netns ? ['-n', this.netns] : []), ...args];
    return this.commandRunner(IP_BINARY, fullArgs, { timeoutMs: this.timeoutMs });
  }

  private async runBridge(args: readonly string[]): Promise<CommandResult> {
    const fullArgs = [...(this.netns ? ['-n', this.netns] : []), ...args];
    return this.commandRunner(BRIDGE_BINARY, fullArgs, { timeoutMs: this.timeoutMs });
  }
}

/**
 * Represents a consent-based neighbor/gateway enrollment for local sharing.
 * Mirrors NASNET NeighborLink concepts: explicit consent, owner/consumer
 * separation, per-device policies, revocation and quarantine.
 */
export interface MeshNeighborEnrollment {
  readonly nodeId: string;
  readonly interfaceName: string;
  readonly neighborAddress: string;
  readonly owner: boolean; // true = this host offers capacity, false = consumes
  readonly enabled: boolean;
  readonly trusted: boolean;
  readonly consentedAt?: string;
  readonly revokedAt?: string;
  readonly bandwidthMbps?: number;
  readonly quarantineUntil?: string;
  readonly policies: readonly string[]; // e.g. 'split-tunnel', 'no-default-route'
}

/** Result of checking enrollment eligibility. */
export interface EnrollmentCheck {
  readonly eligible: boolean;
  readonly reason?: string;
  readonly enrollment?: MeshNeighborEnrollment;
}

/**
 * Manages consent-based mesh neighbor enrollments. Enrollment requires explicit
 * consent and cannot be inferred from mere visibility or reachability.
 *
 * This is a contract/registry layer: it does not discover neighbors or establish
 * links. It records consent decisions and enforces revocation/quarantine.
 */
export class MeshEnrollmentRegistry {
  private readonly enrollments = new Map<string, MeshNeighborEnrollment>();

  /** Enroll a neighbor with explicit consent. */
  enroll(enrollment: MeshNeighborEnrollment): void {
    if (!enrollment.consentedAt) {
      throw new Error('enrollment requires explicit consent');
    }
    this.enrollments.set(enrollment.nodeId, { ...enrollment });
  }

  /** Revoke a neighbor's enrollment. */
  revoke(nodeId: string, reason?: string): void {
    const existing = this.enrollments.get(nodeId);
    if (!existing) return;
    this.enrollments.set(nodeId, {
      ...existing,
      enabled: false,
      revokedAt: new Date().toISOString(),
      ...(reason ? { policies: [...existing.policies, `revoked:${reason}`] } : {}),
    });
  }

  /** Quarantine a neighbor (temporarily disable with reason). */
  quarantine(nodeId: string, until: string, reason?: string): void {
    const existing = this.enrollments.get(nodeId);
    if (!existing) return;
    this.enrollments.set(nodeId, {
      ...existing,
      enabled: false,
      quarantineUntil: until,
      ...(reason ? { policies: [...existing.policies, `quarantined:${reason}`] } : {}),
    });
  }

  /** Check whether a neighbor is eligible for mesh sharing. */
  checkEligibility(nodeId: string): EnrollmentCheck {
    const enrollment = this.enrollments.get(nodeId);
    if (!enrollment) {
      return { eligible: false, reason: 'no enrollment record for node' };
    }
    if (!enrollment.consentedAt) {
      return {
        eligible: false,
        reason: 'no consent recorded',
        enrollment,
      };
    }
    if (!enrollment.trusted) {
      return {
        eligible: false,
        reason: 'neighbor not trusted',
        enrollment,
      };
    }
    if (enrollment.revokedAt) {
      return {
        eligible: false,
        reason: 'enrollment revoked',
        enrollment,
      };
    }
    if (enrollment.quarantineUntil && Date.parse(enrollment.quarantineUntil) > Date.now()) {
      return {
        eligible: false,
        reason: `neighbor quarantined until ${enrollment.quarantineUntil}`,
        enrollment,
      };
    }
    if (!enrollment.enabled) {
      return {
        eligible: false,
        reason: 'enrollment not enabled',
        enrollment,
      };
    }
    return { eligible: true, enrollment };
  }

  /** List all enrollments. */
  listEnrollments(): readonly MeshNeighborEnrollment[] {
    return [...this.enrollments.values()].map((e) => ({ ...e }));
  }

  /** Get enrollment for a specific node. */
  getEnrollment(nodeId: string): MeshNeighborEnrollment | undefined {
    const existing = this.enrollments.get(nodeId);
    return existing ? { ...existing } : undefined;
  }
}
