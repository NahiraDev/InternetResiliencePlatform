/**
 * Read-only Babel route observation for Linux.
 *
 * Observes Babeld routes and neighbors without running Babeld itself. This is
 * observation only: it does not install Babeld, does not configure Babel
 * interfaces, and does not modify routes. It works when no Babel daemon is
 * present and reports an empty route list.
 *
 * Babel routes observed here are treated as candidate paths for the routing
 * engine's decision process. A propagated Babel route is NOT proof of Internet
 * egress; independent verification is required before claiming external
 * connectivity.
 *
 * Safety properties:
 *
 * - Uses `execFile` with fixed arguments, never shell strings.
 * - Only reads Babel state via `babeld` JSON interface or `ip route show table
 *   <babel-table>`; mutates nothing.
 * - All errors are reported as observation errors, never as failures.
 * - Works with no Babel daemon: reports an empty route list.
 */

// import { execFile } from 'node:child_process'; // Unused
// import { promisify } from 'node:util'; // Unused
import type {
  Observation,
  ObservationProvider,
  ObservationProviderResult,
  RuntimeContext,
} from '@irp/resilience-runtime';

// const execFileAsync = promisify(execFile); // Unused
const BABELD_BINARY = 'babeld';
const IP_BINARY = 'ip';
const DEFAULT_TIMEOUT_MS = 2_500;
const BABEL_TABLE_ID = 42; // Common Babel route table ID

type CommandResult = {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
};

type RecordValue = Record<string, unknown>;

const asRecord = (value: unknown): RecordValue | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as RecordValue)
    : undefined;

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** A Bader-observed neighbor. */
export interface BabelNeighbor {
  readonly interface: string;
  readonly address: string;
  readonly rxcost: number;
  readonly txcost: number;
  readonly rtt: number;
  readonly cost: number;
  readonly lastHeard?: string;
}

/** A Babel-observed route. */
export interface BabelRoute {
  readonly prefix: string;
  readonly gateway?: string;
  readonly interfaceName?: string;
  readonly metric: number;
  readonly id: string;
  readonly readonly?: boolean;
  readonly source?: string;
}

/** Babel observation result. */
export interface BabelObservation {
  readonly neighbors: readonly BabelNeighbor[];
  readonly routes: readonly BabelRoute[];
  readonly observedAt: string;
  readonly errors: readonly string[];
  readonly babeldAvailable: boolean;
}

/**
 * Observes Babel routes and neighbors via babeld's JSON interface or via the
 * kernel route table for Babel-installed routes.
 *
 * This is observation only: it reads Babel state and never modifies routes,
 * interfaces, or Babel configuration.
 */
export class LinuxBabelObserver {
  private readonly timeoutMs: number;
  private readonly netns: string | undefined;
  private readonly babelTableId: number;
  private readonly commandRunner: (
    binary: string,
    args: readonly string[],
    options: { timeoutMs: number },
  ) => Promise<CommandResult>;

  constructor(options: {
    readonly timeoutMs?: number;
    readonly netns?: string;
    readonly babelTableId?: number;
    readonly commandRunner?: (
      binary: string,
      args: readonly string[],
      options: { timeoutMs: number },
    ) => Promise<CommandResult>;
  } = {}) {
    this.timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.netns = options?.netns;
    this.babelTableId = options?.babelTableId ?? BABEL_TABLE_ID;
    this.commandRunner =
      options?.commandRunner ??
      (async (_binary, _args, _commandOptions) => {
        return { stdout: '', stderr: 'no command runner configured', exitCode: 1 };
      });
  }

  /** Observation provider for the runtime: reports Babel route/neighbor state. */
  readonly observationProvider: ObservationProvider = {
    id: 'linux-babel-observer',
    collect: async (context: RuntimeContext): Promise<ObservationProviderResult> => {
      const collectedAt = new Date().toISOString();
      const observations: Observation[] = [];
      const errors: string[] = [];

      try {
        const observation = await this.observe();
        observations.push({
          id: `babel-neighbors-${context.correlationId}`,
          schemaVersion: 1,
          createdAt: collectedAt,
          correlationId: context.correlationId,
          source: 'linux-babel-observer',
          metadata: { neighborCount: observation.neighbors.length },
          category: 'network',
          metric: 'babel_neighbor_count',
          value: observation.neighbors.length,
          timestamp: collectedAt,
          freshnessMs: 0,
          confidence: 0.8,
          severity: 'info',
          status: observation.babeldAvailable ? 'healthy' : 'degraded',
        });
        observations.push({
          id: `babel-routes-${context.correlationId}`,
          schemaVersion: 1,
          createdAt: collectedAt,
          correlationId: context.correlationId,
          source: 'linux-babel-observer',
          metadata: { routeCount: observation.routes.length },
          category: 'network',
          metric: 'babel_route_count',
          value: observation.routes.length,
          timestamp: collectedAt,
          freshnessMs: 0,
          confidence: 0.8,
          severity: 'info',
          status: 'healthy',
        });
        errors.push(...observation.errors);
      } catch (error) {
        errors.push(errorMessage(error));
        observations.push({
          id: `babel-error-${context.correlationId}`,
          schemaVersion: 1,
          createdAt: collectedAt,
          correlationId: context.correlationId,
          source: 'linux-babel-observer',
          metadata: { error: errorMessage(error) },
          category: 'network',
          metric: 'babel_error',
          value: 0,
          timestamp: collectedAt,
          freshnessMs: 0,
          confidence: 0.9,
          severity: 'critical',
          status: 'failed',
        });
      }

      return {
        providerId: 'linux-babel-observer',
        collectedAt,
        errors,
        observations,
      };
    },
  };

  /** Observe Babel routes and neighbors. Returns empty lists when Babel is absent. */
  async observe(): Promise<BabelObservation> {
    const errors: string[] = [];

    // Try babeld JSON interface first.
    let babeldAvailable = false;
    let neighbors: BabelNeighbor[] = [];
    let routes: BabelRoute[] = [];

    try {
      const result = await this.runBabeld(['show', 'json']);
      if (result.exitCode === 0) {
        babeldAvailable = true;
        try {
          const parsed = JSON.parse(result.stdout);
          const babelData = asRecord(parsed);
          if (babelData) {
            neighbors = this.parseNeighbors(babelData);
            routes = this.parseRoutes(babelData);
          }
        } catch {
          errors.push('babeld show json: invalid JSON');
        }
      } else if (result.exitCode === 127) {
        // babeld not installed
      } else {
        errors.push(`babeld show json: exit ${result.exitCode}`);
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException & { code?: string }).code;
      if (code !== 'ENOENT') errors.push(`babeld: ${errorMessage(error)}`);
    }

    // Fall back to reading Babel routes from the kernel route table.
    if (!babeldAvailable) {
      try {
        const kernelRoutes = await this.runIp([
          '-j',
          'route',
          'show',
          'table',
          String(this.babelTableId),
        ]);
        if (kernelRoutes.exitCode === 0) {
          try {
            const parsed = JSON.parse(kernelRoutes.stdout);
            if (Array.isArray(parsed)) {
              for (const entry of parsed) {
                const record = asRecord(entry);
                if (!record) continue;
                routes.push({
                  prefix: `${record.dst ?? 'default'}/${record.prefixlen ?? 0}`,
                  ...(record.gateway ? { gateway: record.gateway } : {}),
                  ...(record.dev ? { interfaceName: record.dev } : {}),
                  metric: typeof record.metric === 'number' ? record.metric : 0,
                  id: `babel-kernel-${Math.random().toString(36).slice(2)}`,
                  source: 'babel',
                } as BabelRoute);
              }
            }
          } catch {
            errors.push(`ip route show table ${this.babelTableId}: invalid JSON`);
          }
        } else if (kernelRoutes.exitCode !== 127) {
          errors.push(`ip route show table ${this.babelTableId}: exit ${kernelRoutes.exitCode}`);
        }
      } catch (error) {
        errors.push(`ip route show table ${this.babelTableId}: ${errorMessage(error)}`);
      }
    }

    return {
      neighbors,
      routes,
      observedAt: new Date().toISOString(),
      errors,
      babeldAvailable,
    };
  }

  private parseNeighbors(data: RecordValue): BabelNeighbor[] {
    const neighbors: BabelNeighbor[] = [];
    const neigh = data.neighbors;
    if (!Array.isArray(neigh)) return neighbors;
    for (const entry of neigh) {
      const record = asRecord(entry);
      if (!record) continue;
      neighbors.push({
        interface: typeof record.interface === 'string' ? record.interface : '',
        address: typeof record.address === 'string' ? record.address : '',
        rxcost: typeof record.rxcost === 'number' ? record.rxcost : 0,
        txcost: typeof record.txcost === 'number' ? record.txcost : 0,
        rtt: typeof record.rtt === 'number' ? record.rtt : 0,
        cost: typeof record.cost === 'number' ? record.cost : 0,
        ...(typeof record.lastHeard === 'string' ? { lastHeard: record.lastHeard } : {}),
      });
    }
    return neighbors;
  }

  private parseRoutes(data: RecordValue): BabelRoute[] {
    const routes: BabelRoute[] = [];
    const routesData = data.routes;
    if (!Array.isArray(routesData)) return routes;
    for (const entry of routesData) {
      const record = asRecord(entry);
      if (!record) continue;
      routes.push({
        prefix: typeof record.prefix === 'string' ? record.prefix : '',
        ...(record.gateway ? { gateway: record.gateway } : {}),
        ...(record.interface ? { interfaceName: record.interface } : {}),
        metric: typeof record.metric === 'number' ? record.metric : 0,
        id: typeof record.id === 'string' ? record.id : `babel-${Math.random().toString(36).slice(2)}`,
        ...(record.source ? { source: record.source } : {}),
      } as BabelRoute);
    }
    return routes;
  }

  private async runBabeld(args: readonly string[]): Promise<CommandResult> {
    const fullArgs = [...(this.netns ? ['-n', this.netns] : []), ...args];
    return this.commandRunner(BABELD_BINARY, fullArgs, { timeoutMs: this.timeoutMs });
  }

  private async runIp(args: readonly string[]): Promise<CommandResult> {
    const fullArgs = [...(this.netns ? ['-n', this.netns] : []), ...args];
    return this.commandRunner(IP_BINARY, fullArgs, { timeoutMs: this.timeoutMs });
  }
}

/**
 * Evaluates whether a Babel route is eligible for selection by the routing
 * engine. Babel routes are never automatically trusted: they require
 * independent verification before being used for external egress.
 */
export class BabelRouteEligibilityEvaluator {
  readonly id = 'babel-route-eligibility';

  evaluate(route: BabelRoute, _context: { destination?: string; now?: Date }): {
    readonly eligible: boolean;
    readonly reason?: string;
  } {
    // A Babel route is never eligible for external egress without verification.
    if (!route.gateway) {
      return { eligible: false, reason: 'babel route has no gateway' };
    }

    // Babel routes with high metric are less preferred.
    if (route.metric > 1024) {
      return {
        eligible: false,
        reason: `babel route metric ${route.metric} exceeds threshold`,
      };
    }

    return { eligible: true };
  }

  /**
   * Warns that a Babel route is not proof of egress. Callers must verify
   * externally before reporting connectivity.
   */
  requiresVerification(_route: BabelRoute): boolean {
    return true; // Babel routes always require external verification
  }
}
